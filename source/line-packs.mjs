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
  return (action, pack) => new Promise((resolve, reject) => {
    const failed = () => reject(problem(503, 'LINE pack bridge unavailable.'));
    const path = action === 'list' ? 'list' : 'import';
    const query = new URLSearchParams({ user_id: user, ...(pack && { pack_url: pack }) });
    const child = execFile('/usr/bin/podman', ['exec', '-i', container, '/usr/bin/curl', '-q', '--silent', '--fail',
      '--noproxy', '*', '--max-time', '65', '--header', '@-', '--request', action === 'list' ? 'GET' : 'POST',
      `http://127.0.0.1:${port}/_matrix/provision/v3/image_pack/${path}?${query}`],
    { timeout: 68000, maxBuffer: 2 * 1024 * 1024 }, (error, stdout) => {
      if (error) return failed();
      try { resolve(JSON.parse(stdout)); } catch { failed(); }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(`Authorization: Bearer ${token}\n`);
  });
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

export async function openLinePacks({ file, scope, user, bot, bridge, query }) {
  let records = {};
  try {
    const saved = JSON.parse(await readFile(file, 'utf8'));
    if (saved.scope === scope) records = saved.records;
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  let catalog = new Map(), expires = 0, listing, importing;
  const reading = new Map();
  async function owned() {
    if (Date.now() >= expires) {
      listing ??= (async () => {
        const result = await bridge('list');
        if (!Array.isArray(result)) throw problem(503, 'Invalid LINE pack catalog.');
        catalog = new Map(result.slice(0, maxPacks).map(metadata).filter(Boolean).map(pack => [pack.id, pack]));
        expires = Date.now() + 5 * 60_000;
      })().finally(() => { listing = undefined; });
      await listing;
    }
    return catalog;
  }
  async function write(next) {
    const temp = `${file}.${randomUUID()}.tmp`;
    try {
      await writeFile(temp, JSON.stringify({ scope, records: next }), { mode: 0o600, flag: 'wx', flush: true });
      await rename(temp, file);
      records = next;
    } finally { await rm(temp, { force: true }); }
  }
  async function readAssets(id) {
    if (!valid(packId, id)) throw problem(400, 'Invalid LINE pack.');
    const receipt = records[id];
    if (!receipt) throw problem(404, 'Import this LINE pack first.');
    const state = `/rooms/${encodeURIComponent(receipt.room)}/state`;
    const [create, rules, members] = await Promise.all([query(`${state}/m.room.create/`), query(`${state}/m.room.join_rules/`),
      query(`/rooms/${encodeURIComponent(receipt.room)}/joined_members`)]);
    const joined = Object.keys(members?.joined ?? {});
    if (create?.type !== 'm.space' || !privateSpace.has(rules?.join_rule) || joined.length !== 2 ||
        !joined.includes(user) || !joined.includes(bot)) throw problem(403, 'LINE pack space is not private.');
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
    if (!reading.has(id)) reading.set(id, readAssets(id).finally(() => reading.delete(id)));
    return reading.get(id);
  }
  return {
    async list() {
      // Imported packs remain usable if LINE inventory is temporarily unavailable.
      let available = true, packs;
      try { packs = new Map(await owned()); } catch (error) {
        if (!Object.keys(records).length) throw error;
        available = false; packs = new Map();
      }
      for (const [id, { pack }] of Object.entries(records)) if (!packs.has(id)) packs.set(id, pack);
      return { packs: [...packs.values()].sort((a, b) => a.name.localeCompare(b.name)).map(({ id, kind, name }) =>
        ({ id, kind, name, imported: Object.hasOwn(records, id) })), available };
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
        const result = await bridge('import', pack.url);
        const keys = result?.state_keys ?? [result?.state_key];
        if (!valid(spaceId, result?.room_id) || !Array.isArray(keys) || !keys.length || keys.length > 16 ||
            !keys.every(key => typeof key === 'string' && /^line_[a-zA-Z0-9]+(?:\.[0-9]{3})?$/u.test(key) && key.length <= 100)) {
          throw problem(503, 'Invalid LINE pack receipt.');
        }
        await write({ ...records, [id]: { room: result.room_id, keys, pack } });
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
    if (part.pack.startsWith('sticker-')) {
      if (selection.length !== 1 || text !== '' || Object.keys(part).length !== 2) throw problem(400, 'Send stickers separately.');
    } else if (Object.keys(part).length !== 3 || !Number.isInteger(part.at) || part.at < previous || part.at > text.length ||
        !text.slice(0, part.at).isWellFormed()) throw problem(400, 'Invalid emoji position.');
    previous = part.at;
  }
  return selection.map(({ pack, asset, at }) => ({ pack, asset, ...(at === undefined ? {} : { at }) }));
}

const escape = value => value.replace(/[&<>"']/gu, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
const html = value => escape(value).replace(/\n/gu, '<br>');
export async function artworkPayload(text, selection, resolve) {
  if (!selection) return { type: 'm.room.message', content: { msgtype: 'm.text', body: text } };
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
