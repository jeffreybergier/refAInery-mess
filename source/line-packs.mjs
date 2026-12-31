import { execFile } from 'node:child_process';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { problem, refFor, text } from './rich-matrix.mjs';

const packId = /^(?:sticker-[0-9]{1,20}|emoji-[a-zA-Z0-9]{1,64})$/u;
const assetId = /^[a-zA-Z0-9_-]{1,128}$/u;
const spaceId = /^![^\s/]{1,500}$/u;
const maxPacks = 1024, maxAssets = 256;
const valid = (pattern, value) => typeof value === 'string' && pattern.test(value);
const privateSpace = new Set(['invite']);

// The bridge listens only on loopback inside the pod. No host port or bridge
// shared secret is needed; curl reads the Matrix credential from stdin.
export function linePackBridge({ container, port }, user, token) {
  if (!valid(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/u, container) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Invalid LINE pack bridge configuration.');
  }
  return (action, pack, login) => new Promise((resolve, reject) => {
    const failed = () => reject(problem(503, 'LINE pack bridge unavailable.'));
    const path = action === 'whoami' ? 'whoami' : `image_pack/${action === 'list' ? 'list' : 'import'}`;
    const query = new URLSearchParams({ user_id: user, ...(pack && { pack_url: pack }), ...(login && { login_id: login }) });
    const child = execFile('/usr/bin/podman', ['exec', '-i', container, '/usr/bin/curl', '-q', '--silent', '--fail',
      '--noproxy', '*', '--max-time', action === 'import' ? '65' : '15', '--header', '@-',
      '--request', action === 'import' ? 'POST' : 'GET', `http://127.0.0.1:${port}/_matrix/provision/v3/${path}?${query}`],
    { timeout: 68000, maxBuffer: 2 * 1024 * 1024 }, (error, stdout) => {
      if (error) return failed();
      try { resolve(JSON.parse(stdout)); } catch { failed(); }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(`Authorization: Bearer ${token}\n`);
  });
}

// The LINE bridge uses the remote login ID as its own ghost's user ID.
// Match mautrix EncodeUserLocalpart and the deployed line_{{.}} template.
function lineSender(bot, login) {
  let local = '@line_';
  for (const byte of Buffer.from(login)) {
    const char = String.fromCharCode(byte);
    if (/[A-Z_]/u.test(char)) local += `_${char.toLowerCase()}`;
    else if (/[a-z0-9.+-]/u.test(char)) local += char;
    else local += `=${byte.toString(16).padStart(2, '0')}`;
  }
  return local + bot.slice(bot.indexOf(':'));
}

function metadata(row) {
  const bridged = row?.['fi.mau.bridged_pack'];
  const match = typeof bridged?.url === 'string' && /^https:\/\/store\.line\.me\/(stickershop|emojishop)\/product\/([a-zA-Z0-9]{1,64})$/u.exec(bridged.url);
  if (bridged?.network !== 'line' || !match || !Array.isArray(row.usage)) return;
  const kind = match[1] === 'stickershop' ? 'sticker' : 'emoji';
  const id = `${kind}-${match[2]}`;
  if (!packId.test(id) || !row.usage.includes(kind === 'sticker' ? 'sticker' : 'emoticon')) return;
  return { id, kind, url: bridged.url, name: text(row.display_name, 150) || id };
}

export async function openLinePacks({ file, scope, user, bot, bridge, query, verifyLogin = false, spaces = () => [], now = Date.now }) {
  let records = {}, pending = {}, savedLogin = '', login;
  try {
    const saved = JSON.parse(await readFile(file, 'utf8'));
    if (saved.scope === scope) ({ records = {}, pending = {}, login: savedLogin = '' } = saved);
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  let catalog = new Map(), expires = 0, listing, importing, nextInventory = 0, available = false;
  const reading = new Map();
  async function owned() {
    if (now() >= expires) {
      listing ??= (async () => {
        if (verifyLogin) {
          const current = await bridgeLogin();
          if (current.id !== savedLogin) {
            await write(!savedLogin && current.room ? Object.fromEntries(Object.entries(records).filter(([, r]) =>
              r.room === current.room)) : {}, {}, current.id);
            catalog = new Map();
          }
          login = current;
        }
        const result = await bridge('list', undefined, login?.id);
        if (!Array.isArray(result)) throw problem(503, 'Invalid LINE pack catalog.');
        catalog = new Map(result.slice(0, maxPacks).map(metadata).filter(Boolean).map(pack => [pack.id, pack]));
        available = true;
        expires = now() + 5 * 60_000;
      })().finally(() => { listing = undefined; });
      await listing;
    }
    return catalog;
  }
  async function bridgeLogin() {
    const result = await bridge('whoami');
    const entry = result?.logins?.length === 1 ? result.logins[0] : undefined;
    if (result?.bridge_bot !== bot || typeof entry?.id !== 'string' || !entry.id || entry.id.length > 256 ||
        (entry.space_room && !valid(spaceId, entry.space_room))) throw problem(403, 'Expected one verified LINE bridge login.');
    return { id: entry.id, room: entry.space_room, sender: lineSender(bot, entry.id) };
  }
  async function write(next, queued = pending, loginId = savedLogin) {
    const temp = `${file}.${randomUUID()}.tmp`;
    try {
      await writeFile(temp, JSON.stringify({ scope, login: loginId, records: next, pending: queued }), { mode: 0o600, flag: 'wx', flush: true });
      await rename(temp, file);
      records = next;
      pending = queued;
      savedLogin = loginId;
    } finally { await rm(temp, { force: true }); }
  }
  async function privateState(room) {
    const state = `/rooms/${encodeURIComponent(room)}/state`;
    const [create, rules, members] = await Promise.all([query(`${state}/m.room.create/`), query(`${state}/m.room.join_rules/`),
      query(`/rooms/${encodeURIComponent(room)}/joined_members`)]);
    const joined = Object.keys(members?.joined ?? {});
    if (create?.type !== 'm.space' || !privateSpace.has(rules?.join_rule) || joined.length !== 2 ||
        !joined.includes(user) || !joined.includes(bot)) throw problem(403, 'LINE pack space is not private.');
    return state;
  }
  async function readReceipt(id, receipt) {
    const state = await privateState(receipt.room);
    const items = new Map();
    for (const key of receipt.keys) {
      const result = await query(`${state}/m.room.image_pack/${encodeURIComponent(key)}`);
      if (metadata(result?.pack)?.id !== id) throw problem(404, 'LINE pack state unavailable.');
      for (const [asset, data] of Object.entries(result.images ?? {}).slice(0, maxAssets)) {
        if (items.size >= maxAssets) break;
        if (!valid(assetId, asset) || !refFor(data?.url)) continue;
        items.set(asset, { url: data.url, name: text(data.body, 180) || `:${asset}:` });
      }
    }
    return items;
  }
  async function assets(id) {
    if (!valid(packId, id)) throw problem(400, 'Invalid LINE pack.');
    if ((verifyLogin && !login) || !records[id]) throw problem(404, 'LINE pack is not ready.');
    if (!reading.has(id)) reading.set(id, readReceipt(id, records[id]).finally(() => reading.delete(id)));
    return reading.get(id);
  }
  const keyPattern = /^line_[a-zA-Z0-9]+(?:\.[0-9]{3})?$/u;
  async function verifyDestination() {
    if (!verifyLogin) return;
    const current = await bridgeLogin();
    if (current.id !== login?.id) {
      login = undefined;
      available = false;
      expires = 0;
      throw problem(403, 'LINE login changed.');
    }
    // The bridge creates new personal Spaces as private. If one already
    // exists, verify that exact destination *before* writing any artwork.
    if (current.room) await privateState(current.room);
    login = current;
  }
  async function requestImport(pack) {
    const result = await bridge('import', pack.url, login?.id);
    const keys = result?.state_keys ?? [result?.state_key];
    if (!valid(spaceId, result?.room_id) || (login?.room && result.room_id !== login.room) ||
        !Array.isArray(keys) || !keys.length || keys.length > 16 ||
        !keys.every(key => valid(keyPattern, key) && key.length <= 100)) throw problem(503, 'Invalid LINE pack receipt.');
    return { room: result.room_id, keys, pack };
  }
  async function reconcile(pack) {
    const candidates = verifyLogin ? (login?.room ? [login.room] : []) : [...Object.values(records).map(r => r.room), ...spaces()];
    for (const room of new Set(candidates)) {
      let events;
      try { events = await query(await privateState(room)); }
      catch (error) {
        if (error.status !== 403 && error.status !== 404) throw error;
        continue;
      }
      if (!Array.isArray(events)) throw problem(503, 'LINE pack state unavailable.');
      const base = `line_${pack.id.slice(pack.kind.length + 1)}`;
      const parts = events.filter(event => event.type === 'm.room.image_pack' && event.sender === bot &&
        metadata(event.content?.pack)?.id === pack.id && valid(keyPattern, event.state_key) &&
        (event.state_key === base || event.state_key.startsWith(base + '.')));
      const root = parts.find(event => event.state_key === base);
      if (!root) continue;
      const count = root.content['fi.mau.combined_pack_count'] ?? 1;
      if (!Number.isInteger(count) || count < 1 || count > 16) continue;
      const keys = Array.from({ length: count }, (_, i) => i ? `${base}.${String(i).padStart(3, '0')}` : base);
      if (keys.every(key => parts.some(event => event.state_key === key))) return { room, keys, pack };
    }
  }
  function listingView(packs, inventoryAvailable, progress) {
    for (const [id, { pack }] of Object.entries(records)) if (!packs.has(id)) packs.set(id, pack);
    return { packs: [...packs.values()].sort((a, b) => a.name.localeCompare(b.name)).map(({ id, kind, name }) =>
      ({ id, kind, name, imported: Object.hasOwn(records, id), ...(progress && {
        status: records[id] ? 'ready' : pending[id] ? 'retrying' : inventoryAvailable ? 'pending' : 'unavailable',
      }) })), available: inventoryAvailable };
  }
  return {
    account() { return verifyLogin ? login?.id : user; },
    selfSender() { return login?.sender; },
    catalog() { return listingView(new Map(catalog), available, true); },
    // A single provisioning lane persists intent before calling the bridge.
    // On restart, recover complete bot-authored state before retrying a POST.
    // @relation(RF-SW-MESS-020, scope=line, role=Implementation)
    async provision() {
      if (importing) return false;
      importing = true;
      try {
        if (now() >= expires && now() >= nextInventory) {
          nextInventory = now() + 30_000;
          try { await owned(); } catch (error) {
            available = false;
            if (error.status === 403) login = undefined;
          }
        }
        if (!available) return false;
        const pack = [...catalog.values()].find(({ id }) => !records[id] && (pending[id]?.due ?? 0) <= now());
        if (!pack || Object.keys(records).length >= maxPacks) return false;
        const old = pending[pack.id];
        const attempts = (old?.attempts ?? 0) + 1;
        const queued = { ...pending, [pack.id]: { ...old, attempts, due: now() + Math.min(300_000, 3000 * 2 ** Math.min(attempts, 7)) } };
        await write(records, queued);
        try {
          await verifyDestination();
          let receipt = old?.receipt ?? (old && await reconcile(pack));
          if (!receipt) {
            receipt = await requestImport(pack);
            await write(records, { ...queued, [pack.id]: { ...queued[pack.id], receipt } });
          }
          if (!(await readReceipt(pack.id, receipt)).size) return false;
          delete queued[pack.id];
          await write({ ...records, [pack.id]: receipt }, queued);
          return true;
        } catch { return false; }
      } finally { importing = false; }
    },
    async list() {
      // Imported packs remain usable if LINE inventory is temporarily unavailable.
      let available = true, packs;
      try { packs = new Map(await owned()); } catch (error) {
        if (!Object.keys(records).length) throw error;
        available = false; packs = new Map();
      }
      return listingView(packs, available, false);
    },
    async import(id) {
      if (!valid(packId, id)) throw problem(400, 'Invalid LINE pack.');
      if (records[id]) return { imported: true };
      if (importing) throw problem(409, 'Another LINE pack import is in progress.');
      importing = true;
      try {
        // The picker selects only catalog entries already shown to the user.
        // The bridge re-verifies ownership during the import itself.
        const pack = catalog.get(id);
        if (!pack) throw problem(404, 'LINE pack not found in your library.');
        if (Object.keys(records).length >= maxPacks) throw problem(409, 'LINE pack import limit reached.');
        await verifyDestination();
        const receipt = await requestImport(pack);
        await write({ ...records, [id]: receipt });
        return { imported: true };
      } finally { importing = false; }
    },
    async assets(id) {
      return { assets: [...await assets(id)].map(([id, { name }]) => ({ id, name })) };
    },
    async resolve(id, asset, kind) {
      if (!valid(packId, id) || !valid(assetId, asset) || (kind && !id.startsWith(`${kind}-`))) throw problem(400, 'Invalid LINE asset.');
      const image = (await assets(id)).get(asset);
      if (!image) throw problem(404, 'LINE asset unavailable.');
      return image;
    },
  };
}

export function validateArtwork(selection, text) {
  if (selection === undefined) return;
  if (!Array.isArray(selection) || !selection.length || selection.length > 16) throw problem(400, 'Invalid artwork selection.');
  let previous = 0;
  for (const part of selection) {
    if (!part || !valid(packId, part.pack) || !valid(assetId, part.asset)) throw problem(400, 'Invalid artwork selection.');
    if (part.pack.startsWith('sticker-') || part.at === undefined) {
      if (selection.length !== 1 || text !== '' || Object.keys(part).length !== 2) throw problem(400, 'Send stickers separately.');
    } else if (Object.keys(part).length !== 3 || !Number.isInteger(part.at) || part.at < previous || part.at > text.length ||
        !text.slice(0, part.at).isWellFormed()) throw problem(400, 'Invalid emoji position.');
    previous = part.at;
  }
  return selection.map(({ pack, asset, at }) => ({ pack, asset, ...(at === undefined ? {} : { at }) }));
}

const escape = value => value.replace(/[&<>"']/gu, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
const html = value => escape(value).replace(/\n/gu, '<br>');
export async function artworkPayload(text, selection, resolve, mode = 'line') {
  if (!selection) return { type: 'm.room.message', content: { msgtype: 'm.text', body: text } };
  if (mode === 'image') {
    const { pack, asset } = selection[0];
    const { url } = await resolve(pack, asset, pack.startsWith('emoji-') ? 'emoji' : 'sticker');
    return { type: 'm.room.message', content: { msgtype: 'm.image', body: 'artwork.png', url, info: { mimetype: 'image/png' } } };
  }
  if (selection[0].pack.startsWith('sticker-')) {
    const { pack, asset } = selection[0];
    const { name, url } = await resolve(pack, asset, 'sticker');
    return { type: 'm.sticker', content: { body: name, url, info: { mimetype: 'image/png' } } };
  }
  const images = await Promise.all(selection.map(({ pack, asset }) => resolve(pack, asset, 'emoji')));
  let body = '', formatted = '', pos = 0;
  for (const [{ at }, { url, name }] of selection.map((part, i) => [part, images[i]])) {
    const lead = text.slice(pos, at);
    body += lead + name;
    formatted += html(lead) + `<img data-mx-emoticon src="${escape(url)}" alt="${escape(name)}" />`;
    pos = at;
  }
  return { type: 'm.room.message', content: { msgtype: 'm.text', body: body + text.slice(pos),
    format: 'org.matrix.custom.html', formatted_body: formatted + html(text.slice(pos)) } };
}
