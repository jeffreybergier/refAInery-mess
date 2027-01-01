import { createHash, randomUUID } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { openOutbox } from './outbox.mjs';
import { openDisplayCache, prepareImage } from './display.mjs';
import { artworkPayload, linePackBridge, openLinePacks } from './line-packs.mjs';
import { bounded, docFormat, documentPage, nonReady, selectors } from './document-wire.mjs';
import { inlineIndex, mediaBytes, mediaInfo, messageTypes, project, redacted, refFor, relation, staleEdit, validEvent, text, problem } from './rich-matrix.mjs';

const route = '/_matrix/client/v3';
const stateTypes = ['m.room.member', 'm.bridge', 'm.room.name', 'm.room.create', 'm.room.encryption'];
const roomId = /^![^\s/]{1,500}$/u;
const cursorOK = value => typeof value === 'string' && value.length > 0 && value.length <= 1024 && !/[\x00-\x1f\x7f]/u.test(value);
const values = object => Object.values(object ?? {});
const userId = /^@[^\s:]+:[^\s]+$/u;

const visible = room => !!room && !room.space;

function latestMessageTime(id, events) {
  let latest = 0;
  for (const event of events) {
    if (event && (!event.room_id || event.room_id === id) && validEvent(event.event_id) &&
        messageTypes.includes(event.type) && !Object.hasOwn(event, 'state_key') && !redacted(event) &&
        relation(event)?.rel_type !== 'm.replace' && Number.isSafeInteger(event.origin_server_ts)) {
      latest = Math.max(latest, event.origin_server_ts);
    }
  }
  return latest;
}

export class MatrixIdentityError extends Error {
  constructor() { super('Matrix send identity is unverified.'); }
}

export async function openMatrixReader({ base, token, sources = [], stateFile, outboxFile, sendUser, sendText = false, sendImage = false, imageScratch, waitForMatrix,
  linePacks, packsFile, packBridge, displayFile, fetch: request = globalThis.fetch }) {
  const origin = new URL(base);
  if (origin.origin !== base || origin.protocol !== 'http:' || origin.hostname !== '127.0.0.1') {
    throw new Error('Expected a private IPv4 loopback Matrix origin.');
  }
  if (typeof token !== 'string' || !token || /\s/u.test(token) || typeof sendText !== 'boolean' || typeof sendImage !== 'boolean' || !Array.isArray(sources) ||
      sources.some(source => !source || !['provider', 'account', 'protocol'].every(key =>
        typeof source[key] === 'string' && source[key].length > 0 && source[key].length <= 256))) {
    throw new Error('Invalid Matrix reader configuration.');
  }
  const scope = createHash('sha256').update(JSON.stringify([4, base, token, sources, sendUser, sendText, ...(linePacks ? [linePacks] : [])])).digest('hex');
  // A protocol shared by several configured accounts is not enough to label a room.
  const labels = new Map();
  for (const source of sources) labels.set(source.protocol, labels.has(source.protocol) ? null : source);
  function packScope() {
    const login = packs?.account();
    return login && `line-${createHash('sha256').update(JSON.stringify([base, sendUser, linePacks.bot, login,
      sources.filter(source => source.provider === 'line')])).digest('hex')}`;
  }
  const empty = () => ({ scope, since: null, rooms: {}, invites: {}, updatedAt: null });
  let snapshot = empty(), available = false;
  try {
    const saved = JSON.parse(await readFile(stateFile, 'utf8'));
    // A cursor from the old filter would omit pre-existing read markers.
    if (saved.scope === scope && saved.includesPublicPositions && cursorOK(saved.since) && saved.rooms && Number.isFinite(saved.updatedAt)) {
      snapshot = saved;
      // Clients may have cached an empty position set when the portal creator
      // was also the reader. Republish that projection without replaying history.
      if (!saved.includesPeerAuthors) for (const room of values(saved.rooms)) {
        if (room.positions) room.receiptRevision = Math.max(Date.now(), (room.receiptRevision ?? 0)+1);
      }
    }
  } catch (error) { if (error.code !== 'ENOENT') throw error; }

  async function imageReply(response) {
    try { return JSON.parse((await mediaBytes(response, true, 65536)).toString('utf8')); }
    catch { throw problem(503); }
  }

  async function query(path, params, { timeout = 4000, method = 'GET', body, prefix = route, image = false } = {}) {
    const url = new URL(prefix + path, origin);
    url.search = new URLSearchParams(params);
    try {
      const response = await request(url, { method, headers: { Authorization: `Bearer ${token}`,
        ...(method !== 'GET' ? { 'Content-Type': 'application/json' } : {}) },
        ...(method !== 'GET' ? { body: JSON.stringify(body ?? {}) } : {}), redirect: 'error', signal: AbortSignal.timeout(timeout) });
      if (!response.ok) {
        if (image) await response.body?.cancel().catch(() => {});
        const error = problem(response.status === 404 ? 404 : 503, 'Matrix request unavailable.');
        error.matrixStatus = response.status;
        error.definitelyRejected = [400, 401, 403, 404, 413, 429].includes(response.status);
        throw error;
      }
      return image ? await imageReply(response) : await response.json();
    } catch (error) {
      if (error.status) throw error;
      const failure = problem(503, 'Matrix request unavailable.');
      failure.transportFailure = error instanceof TypeError || error.name === 'TimeoutError';
      throw failure;
    }
  }

  function canSend(room) {
    return !!outbox && visible(room) && available && Date.now() - snapshot.updatedAt < 30_000 && !room.encrypted;
  }

  // @relation(RF-SW-MESS-022, scope=line, role=Implementation)
  const canSendImage = room => sendImage && canSend(room);

  // @relation(RF-SW-MESS-024, RF-SW-MESS-022, scope=range_start, role=Implementation)
  async function imagePayload(id, photo) {
    const {bytes, mime, w, h} = await prepareImage(photo.bytes, imageScratch);
    const config = await query('/media/config', {}, { prefix:'/_matrix/client/v1', timeout:2000, image:true }).catch(() => null);
    const max = config?.['m.upload.size'];
    if (Number.isSafeInteger(max) && bytes.length > max) throw problem(413);
    if (!canSendImage(snapshot.rooms[id])) throw problem(403);
    const response = await request(new URL('/_matrix/media/v3/upload', origin), {
      method:'POST', body:bytes, headers:{ Authorization:`Bearer ${token}`, 'Content-Type':mime },
      redirect:'error', signal:AbortSignal.timeout(15000),
    });
    const url = (await imageReply(response))?.content_uri;
    if (!refFor(url)) throw problem(503);
    return {msgtype:'m.image', url, body:mime === 'image/png' ? 'image.png' : 'image.jpg', info:{mimetype:mime, size:bytes.length, w, h}};
  }
  // @relation(RF-SW-MESS-024, RF-SW-MESS-022, scope=range_end)

  const isLine = room => {
    const bridges = values(room?.bridges);
    return bridges.length === 1 && !!linePacks && bridges[0].sender === linePacks.bot && labels.get(bridges[0].protocol)?.provider === 'line';
  };
  // @relation(RF-SW-MESS-021, scope=line, role=Implementation)
  function artworkMode(room) {
    if (!packs || !packScope() || !canSend(room)) return null;
    if (isLine(room)) return 'line';
    // Never downgrade a room claiming the LINE protocol but lacking its verified bot.
    if (values(room.bridges).some(b => labels.get(b.protocol)?.provider === 'line')) return null;
    return 'image';
  }
  // @relation(RF-SW-MESS-018, scope=line, role=Implementation)
  function remote(room, reader) {
    return identity && reader !== identity && reader !== linePacks?.bot &&
      !/^@(line|imessage)bot:/.test(reader) && !values(room.bridges).some(b => b.bot === reader) &&
      !(isLine(room) && (!packs?.selfSender() || reader === packs.selfSender()));
  }
  function positions(room) {
    return Object.values(room.positions ?? {}).filter(r => remote(room,r.reader)).map(r =>
      ({...r, name:room.members?.[r.reader] || r.reader}));
  }
  function mergePositions(roomKey, room, events) {
    // /sync is serialized. The cursor, not opaque event IDs or wall clocks, orders updates.
    for (const event of Array.isArray(events) ? events : []) {
      if (event?.type !== 'm.receipt' || (event.room_id && event.room_id !== roomKey)) continue;
      for (const [id,types] of Object.entries(event.content ?? {})) {
        if (!validEvent(id) || Buffer.byteLength(id)>1024) continue;
        for (const [reader,meta] of Object.entries(types?.['m.read'] ?? {})) {
          if (!userId.test(reader) || Buffer.byteLength(reader)>255 || reader === identity ||
              !meta || typeof meta !== 'object' || Array.isArray(meta)) continue;
          if (meta.ts !== undefined && (!Number.isSafeInteger(meta.ts) || meta.ts < 0)) continue;
          const scope = meta.thread_id === undefined ? '' : meta.thread_id;
          if (meta.thread_id !== undefined && scope !== 'main' && (!validEvent(scope) || Buffer.byteLength(scope)>1024)) continue;
          (room.positions ??= {})[JSON.stringify([reader,scope])] = {reader,event:id,scope};
        }
      }
    }
  }
  function view(id, room) {
    if (!visible(room)) return null;
    const bridges = values(room.bridges);
    const bridge = bridges.length === 1 ? bridges[0] : null;
    const label = labels.get(bridge?.protocol);
    const mode = artworkMode(room);
    return { id, provider: label?.provider ?? 'matrix', account: label?.account ?? 'primary', sendText: canSend(room),
      sendImage: canSendImage(room),
      // Display service only: preserve the provider/account on queued sends.
      ...(bridge?.protocol === 'imessage-sms' ? { service: 'sms' } : {}),
      historyRevision: room.historyRevision ?? 0,
      // An incomplete identity probe must not erase a client's last confirmed positions.
      ...(identity && (!isLine(room) || packs?.selfSender()) && {
        receiptRevision: room.receiptRevision ?? 0, receipts: positions(room),
        receiptGroup: bridge?.kind === 'group' || (!bridge?.kind && Object.keys(room.members ?? {}).filter(u => remote(room,u)).length > 1),
      }),
      ...(room.lastMessageAt > 0 ? { timestamp: room.lastMessageAt } : {}),
      ...(room.readEvent ? { readEvent: room.readEvent } : {}),
      ...(mode ? { sendArtwork: true, artworkMode: mode, packScope: packScope() } : {}),
      title: room.title || bridge?.title || 'Unnamed conversation', kind: bridge?.kind || 'conversation' };
  }

  let outbox, packs, identity;
  function knownRedaction(room, event) {
    const withdrawn = snapshot.rooms[room]?.redactions;
    if (withdrawn?.includes(event.event_id)) return {...event, unsigned:{...event.unsigned, redacted_because:{}}};
    const edit = event.unsigned?.['m.relations']?.['m.replace'];
    if (withdrawn?.includes(edit?.event_id) && !redacted(edit)) return {...event, [staleEdit]:true};
    return event;
  }
  function messageFor(room, event, members, options) {
    const message = project(event, members, options);
    if (message?.id && identity) {
      const ghost = packs?.selfSender();
      message.fromMe = event.sender === identity || (!!ghost && event.sender === ghost && isLine(snapshot.rooms[room]));
    }
    return message;
  }
  if (!sendText) {
    // Read-only tokens can still own messages. Missing identity must not
    // prevent reading cached rooms or grant any write capability.
    const account = await query('/account/whoami').catch(() => null);
    if (typeof account?.user_id === 'string' && userId.test(account.user_id)) identity = account.user_id;
  }
  if (linePacks && !sendText) throw new Error('LINE packs require a verified Matrix send account.');
  if (sendText) {
    if (typeof sendUser !== 'string' || !userId.test(sendUser) || !outboxFile) throw new MatrixIdentityError();
    // Retry only the read-only identity probe, before opening the outbox.
    let account;
    for (;;) {
      try {
        account = await query('/account/whoami');
        break;
      } catch (error) {
        const status = error.matrixStatus;
        if (!(error.transportFailure || status === 408 || status === 429 || status >= 500)) throw new MatrixIdentityError();
        if (!waitForMatrix) throw error;
        await waitForMatrix();
      }
    }
    if (account?.user_id !== sendUser) throw new MatrixIdentityError();
    identity = sendUser;
    const session = createHash('sha256').update(JSON.stringify([base, token, sendUser])).digest('hex');
    if (linePacks) {
      if (typeof linePacks.bot !== 'string' || !userId.test(linePacks.bot) || linePacks.bot === sendUser) throw new Error('Invalid LINE bridge identity.');
      packs = await openLinePacks({ file: packsFile, scope, user: sendUser, bot: linePacks.bot, query, verifyLogin: true,
        spaces: () => Object.keys(snapshot.rooms).filter(id => snapshot.rooms[id].space),
        bridge: packBridge ?? linePackBridge(linePacks, sendUser, token) });
    }
    outbox = openOutbox(outboxFile, {
      session, user: sendUser,
      getTarget(id, selection, image) {
        const room = snapshot.rooms[id];
        if (image) return canSendImage(room) ? { id } : null;
        if (!selection) return canSend(room) ? { id } : null;
        const mode = artworkMode(room);
        if (!mode) return null;
        const inline = selection[0].at !== undefined;
        if (mode === 'image' && inline) return null;
        if (mode === 'line' && !inline && selection[0].pack.startsWith('emoji-')) return null;
        return { id, mode, scope: packScope() };
      },
      // @relation(RF-SW-MESS-024, RF-SW-MESS-025, scope=range_start, role=Implementation)
      async dispatch(target, text, operationId, selection, photo) {
        let payload;
        if (photo) {
          const content = await imagePayload(target.id, photo);
          if (!canSendImage(snapshot.rooms[target.id])) throw problem(403);
          photo.record(content);
          payload = { type:'m.room.message', content };
        } else {
          try {
            payload = await artworkPayload(text, selection, (...args) => packs.resolve(...args), target.mode);
            if (selection && (artworkMode(snapshot.rooms[target.id]) !== target.mode || packScope() !== target.scope)) throw problem(403);
          } catch (error) { error.definitelyRejected = true; throw error; }
        }
        const event = await query(`/rooms/${encodeURIComponent(target.id)}/send/${payload.type}/${operationId}`, {},
          { method: 'PUT', body: payload.content, image: !!photo });
        return event?.event_id;
      },
      // @relation(RF-SW-MESS-024, RF-SW-MESS-025, scope=range_end)
    });
  }

  // @relation(RF-SW-MESS-015, scope=line, role=Implementation)
  const changeTypes = [...messageTypes, 'm.reaction', 'm.room.redaction'];
  const timelineTypes = [...stateTypes, ...changeTypes];
  const filter = JSON.stringify({ presence: { types: [] }, account_data: { types: [] }, room: {
    account_data: { types: ['m.fully_read'] }, ephemeral: { types: ['m.receipt'] }, state: { types: stateTypes },
    timeline: { types: timelineTypes, limit: 30 },
  } });
  let backfillAfter = '';
  async function backfillActivity(rooms) {
    // A legacy snapshot has no activity times. Fill a bounded batch from
    // newest history without restarting sync or re-fetching complete histories.
    const pending = Object.keys(rooms).filter(id => visible(rooms[id]) && rooms[id].lastMessageAt === undefined).sort();
    if (!pending.length) return false;
    const next = pending.findIndex(id => id > backfillAfter);
    const start = next < 0 ? 0 : next;
    const batch = pending.slice(start, start + 8);
    backfillAfter = batch.at(-1);
    const found = await Promise.all(batch.map(async id => {
      const room = rooms[id], from = room.activityCursor;
      let page;
      try {
        page = await query(`/rooms/${encodeURIComponent(id)}/messages`, { dir: 'b', limit: '30',
          filter: JSON.stringify({ types: messageTypes }), ...(from ? { from } : {}) });
      } catch { return false; } // Retry this room on a later pass without blocking other rooms.
      if (!Array.isArray(page?.chunk)) return false;
      const timestamp = latestMessageTime(id, page.chunk.slice(0, 30));
      if (!timestamp && cursorOK(page.end) && page.end !== from) room.activityCursor = page.end;
      else {
        room.lastMessageAt = timestamp;
        delete room.activityCursor;
      }
      return timestamp > 0;
    }));
    return found.some(Boolean);
  }

  async function update() {
    try {
      const reply = await query('/sync', { filter, timeout: '0', ...(snapshot.since ? { since: snapshot.since } : {}) }, { timeout: 20000 });
      if (!cursorOK(reply?.next_batch) || (reply.rooms !== undefined && (!reply.rooms || typeof reply.rooms !== 'object'))) throw problem(503, 'Invalid Matrix sync.');
      const rooms = structuredClone(snapshot.rooms);
      const invites = { ...snapshot.invites };
      let reset = !available;
      const changed = new Set();
      for (const id of Object.keys(reply.rooms?.leave ?? {})) {
        if (visible(rooms[id])) reset = true;
        delete rooms[id]; delete invites[id];
      }
      // @relation(RF-SW-MESS-017, scope=line, role=Implementation)
      for (const id of Object.keys(reply.rooms?.invite ?? {})) {
        if (roomId.test(id)) invites[id] = true;
      }
      for (const [id, joined] of Object.entries(reply.rooms?.join ?? {})) {
        if (!roomId.test(id)) continue;
        delete invites[id];
        const room = rooms[id] ?? { bridges: {} };
        for (const item of joined.account_data?.events ?? []) {
          if (item.type === 'm.fully_read' && validEvent(item.content?.event_id)) room.readEvent = item.content.event_id;
        }
        for (const event of [...(joined.state?.events ?? []), ...(joined.timeline?.events ?? [])]) {
          const content = event.content ?? {};
          if (event.type === 'm.room.redaction' && (!event.room_id || event.room_id === id)) {
            const target = validEvent(content.redacts) ? content.redacts : event.redacts;
            if (validEvent(target)) room.redactions = [...new Set([...(room.redactions ?? []),target])].slice(-256);
          }
          if (event.type === 'm.room.member' && typeof event.state_key === 'string' && userId.test(event.state_key)) {
            const reader = event.state_key;
            if (content.membership === 'join') {
              const name = text(content.displayname,96).toWellFormed().replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu,' ').trim();
              (room.members ??= {})[reader] = name || reader;
            }
            else if (['leave','ban'].includes(content.membership)) {
              delete room.members?.[reader];
              for (const [key,r] of Object.entries(room.positions ?? {})) if (r.reader === reader) delete room.positions[key];
            }
          }
          if (event.type === 'm.room.name' && event.state_key === '') room.title = text(content.name, 200);
          if (event.type === 'm.room.create' && event.state_key === '') room.space = content.type === 'm.space';
          if (event.type === 'm.room.encryption' && event.state_key === '') room.encrypted = true;
          if (event.type === 'm.bridge' && typeof event.state_key === 'string') {
            const key = `state:${event.state_key}`;
            delete room.bridges[key];
            const protocol = content.protocol?.id;
            if (typeof protocol === 'string' && protocol.length > 0 && protocol.length <= 256 && text(content.channel?.id, 500)) {
              room.bridges[key] = { protocol, sender: event.sender, bot: text(content.bridgebot,255), title: text(content.channel.displayname, 200),
                kind: ['direct', 'group'].includes(content.channel.type) ? content.channel.type : '' };
            }
          }
        }
        mergePositions(id, room, joined.ephemeral?.events);
        const old = snapshot.rooms[id];
        if (!old || room.readEvent !== old.readEvent || JSON.stringify(room.positions) !== JSON.stringify(old.positions) ||
            JSON.stringify(room.members) !== JSON.stringify(old.members) || JSON.stringify(room.bridges) !== JSON.stringify(old.bridges)) {
          room.receiptRevision = Math.max(Date.now(), (old?.receiptRevision ?? 0)+1);
        }
        rooms[id] = room;
        if ((visible(snapshot.rooms[id]) || visible(room)) && JSON.stringify(snapshot.rooms[id]) !== JSON.stringify(room)) reset = true;
        if (visible(room)) {
          const timestamp = latestMessageTime(id, joined.timeline?.events ?? []);
          if (timestamp > (room.lastMessageAt ?? 0)) {
            room.lastMessageAt = timestamp;
            delete room.activityCursor;
          } else if (!snapshot.rooms[id] && !joined.timeline?.limited) room.lastMessageAt = 0;
        }
        if (visible(room) && (joined.timeline?.limited || joined.timeline?.events?.some(event => changeTypes.includes(event.type)))) {
          // Persist with the sync token. A client can miss every live notification
          // and still detect this room's changes without reading any message body.
          room.historyRevision = Math.max(Date.now(), (room.historyRevision ?? 0) + 1);
          changed.add(id);
        }
        outbox?.observe(id, joined.timeline?.events ?? []);
      }
      // Login verification runs independently of /sync. Revisit cached heads
      // even when no new message arrives after the owner becomes known.
      const ownerScope = packScope();
      if (ownerScope) for (const [id, room] of Object.entries(rooms)) {
        if (!visible(room) || !isLine(room) || room.ownerScope === ownerScope) continue;
        room.ownerScope = ownerScope;
        room.receiptRevision = Math.max(Date.now(), (room.receiptRevision ?? 0)+1);
        if (!changed.has(id)) room.historyRevision = Math.max(Date.now(), (room.historyRevision ?? 0) + 1);
        changed.add(id);
      }
      if (await backfillActivity(rooms)) reset = true;
      const next = { scope, includesReadMarkers: true, includesPublicPositions: true, includesPeerAuthors: true, since: reply.next_batch, updatedAt: Date.now(), rooms, invites };
      const temp = `${stateFile}.${randomUUID()}.tmp`;
      try {
        await writeFile(temp, JSON.stringify(next), { mode: 0o600, flag: 'wx', flush: true });
        await rename(temp, stateFile);
      } finally { await rm(temp, { force: true }); }
      snapshot = next;
      available = true;
      await Promise.all(Object.keys(invites).slice(0, 8).map(async id => {
        try {
          // Membership only: this does not send messages or delivery/read receipts.
          await query(`/join/${encodeURIComponent(id)}`, {}, { method: 'POST' });
          delete invites[id];
        } catch (error) {
          delete invites[id];
          // Rotate retryable failures behind untouched invitations.
          if (![400, 403, 404].includes(error.matrixStatus)) invites[id] = true;
        }
      }));
      return reset || changed.size > 1 ? {} : changed.size === 1 ? { id: changed.values().next().value } : null;
    } catch (error) {
      available = false;
      throw error;
    }
  }
  function visibleRoom(id) {
    if (typeof id !== 'string' || !roomId.test(id)) throw problem(400, 'Invalid room.');
    if (!snapshot.updatedAt) throw problem(503, 'Matrix conversations unavailable.');
    if (!visible(snapshot.rooms[id])) throw problem(404, 'Conversation not found.');
    return `/rooms/${encodeURIComponent(id)}`;
  }
  async function fetchEvent(room, id) {
    if (!validEvent(id)) throw problem(400, 'Invalid event ID.');
    const path = visibleRoom(room);
    const event = await query(`${path}/event/${encodeURIComponent(id)}`);
    visibleRoom(room);
    if (event?.event_id !== id || (event.room_id && event.room_id !== room)) throw problem(404);
    return knownRedaction(room, event);
  }
  const slots = messages => messages.flatMap(message => [message, ...(message.parts ?? [])]);
  function unavailable(error) {
    if ([401,403].includes(error.matrixStatus)) throw problem(error.matrixStatus);
    if (error.status !== 503) throw error;
    return nonReady('unavailable');
  }
  const display = displayFile && await openDisplayCache(displayFile);
  let syncing, downloads = 0;
  async function download(getAttachment, recheck, rendition) {
    if (rendition !== undefined && rendition !== 'helm-v1') throw problem(400);
    if (downloads >= 4) throw problem(503, 'Media downloads are busy.');
    downloads++;
    try {
      const attachment = await getAttachment();
      if (!attachment?.ref) throw problem(404);
      const url = new URL(`/_matrix/client/v1/media/download/${attachment.ref.map(encodeURIComponent).join('/')}`, origin);
      const fetchSource = () => request(url, { headers: { Authorization: `Bearer ${token}` }, redirect: 'error', signal: AbortSignal.timeout(8000) });
      const { kind, name } = attachment;
      if (rendition) {
        if (!['image','sticker'].includes(kind)) throw problem(400);
        if (!display) throw problem(503);
        const { bytes, mime } = await display.get([scope,attachment.ref],kind,
          async () => mediaBytes(await fetchSource(),true),recheck);
        recheck();
        return { data:bytes.toString('base64'), kind, mime, name };
      }
      const response = await fetchSource();
      const data = await mediaBytes(response);
      recheck();
      return { data, kind, mime: text(response.headers.get('content-type'), 120), name };
    } catch (error) { throw error.status ? error : problem(503); }
    finally { downloads--; }
  }
  function requirePacks(id) {
    if (typeof id !== 'string' || !roomId.test(id) || !packs?.account() || !canSend(snapshot.rooms[id]) || !isLine(snapshot.rooms[id])) {
      throw problem(403, 'LINE packs unavailable in this conversation.');
    }
  }
  return {
    async markRead(id, event) {
      const path = visibleRoom(id);
      if (!canSend(snapshot.rooms[id])) throw problem(403, 'Receipts unavailable.');
      const target = await fetchEvent(id, event);
      if (!messageTypes.includes(target.type) || !canSend(snapshot.rooms[id])) throw problem(403, 'Receipts unavailable.');
      // One explicit action. Neither opening history nor syncing emits receipts.
      await query(`${path}/read_markers`, {}, { method: 'POST',
        body: { 'm.read': event, 'm.read.private': event, 'm.fully_read': event } });
      return { id, event };
    },
    async provisionPacks() { return !!(packs && available && await packs.provision()); },
    async pack(action, { id, pack, asset, rendition }) {
      const account = typeof id === 'string' && id.startsWith('line-');
      const check = () => {
        if (!account) return requirePacks(id);
        if (!available || id !== packScope() || action === 'import') throw problem(403, 'LINE pack account unavailable.');
      };
      check();
      if (action === 'list') return packs.catalog();
      if (action === 'assets') return packs.assets(pack);
      if (action === 'import') throw problem(403, 'LINE packs are imported automatically.');
      if (action === 'media') return download(async () => {
        const { url, name } = await packs.resolve(pack, asset);
        return { ref: refFor(url), kind: 'sticker', name };
      }, check, rendition);
      throw problem(400, 'Invalid LINE pack operation.');
    },
    // @relation(RF-SW-MESS-015, scope=range_start, role=Implementation)
    async event(room, id, input = {}) {
      const options = selectors(input, ['revision','offset','part']);
      let event;
      try { event = await fetchEvent(room, id); }
      catch (error) {
        if (options.format !== docFormat || !snapshot.updatedAt) throw error;
        visibleRoom(room);
        return {document:documentPage(unavailable(error), options)};
      }
      const message = messageFor(room, event, undefined, options);
      if (!message) throw problem(404);
      return options.format === docFormat ? bounded(message, message.id ? slots([message]) : []) : message;
    },
    async relations(room, id, kind, from, input = {}) {
      const documents = selectors(input).format === docFormat;
      if (!validEvent(id) || !['reactions', 'thread'].includes(kind) || (from !== undefined && !cursorOK(from))) throw problem(400);
      const path = visibleRoom(room);
      const type = kind === 'reactions' ? 'm.annotation' : 'm.thread';
      let result;
      try { result = await query(`${path}/relations/${encodeURIComponent(id)}/${type}`, { limit: '30', ...(from ? { from } : {}) },
        { prefix: '/_matrix/client/v1' }); }
      catch (error) {
        if (!documents) throw error;
        visibleRoom(room);
        return {items:[], next:null, document:unavailable(error)};
      }
      visibleRoom(room);
      if (!Array.isArray(result?.chunk)) throw problem(503);
      const items = new Map();
      for (const child of result.chunk.slice(0, 30)) {
        if (!child || !validEvent(child.event_id) || relation(child)?.rel_type !== type ||
            relation(child).event_id !== id || (child.room_id && child.room_id !== room)) continue;
        const current = knownRedaction(room,child);
        if (redacted(current) && !(documents && kind === 'thread')) continue;
        if (kind === 'thread') {
          const message = messageFor(room, current, undefined, input);
          if (message) items.set(message.id, message);
        } else if (child.type === 'm.reaction' && !Object.hasOwn(child, 'state_key') &&
            typeof child.sender === 'string' && child.sender.length <= 255 && typeof relation(child).key === 'string' && relation(child).key.length <= 255) {
          items.set(child.event_id, { id: child.event_id, sender: child.sender, key: relation(child).key });
        }
      }
      const response = { items:[...items.values()], next:cursorOK(result.next_batch) && from !== result.next_batch ? result.next_batch : null };
      return documents ? bounded(response, slots(response.items)) : response;
    },
    // @relation(RF-SW-MESS-015, scope=range_end)
    // @relation(RF-SW-MESS-014, scope=range_start, role=Implementation)
    async media(room, id, index, rendition) {
      if (index !== undefined && !inlineIndex(index)) throw problem(400, 'Invalid media part index.');
      let version;
      return download(async () => {
        version = snapshot.rooms[room]?.historyRevision;
        return mediaInfo(await fetchEvent(room, id), index);
      }, () => {
        visibleRoom(room);
        if (snapshot.rooms[room].historyRevision !== version || snapshot.rooms[room].redactions?.includes(id)) throw problem(404);
      }, rendition);
    },
    // @relation(RF-SW-MESS-014, scope=range_end)
    close() { display?.close(); outbox?.close(); },
    async send(params) {
      if (!outbox) throw problem(403, 'Sending is disabled.');
      return outbox.send(params);
    },
    async sendImage(params) {
      if (!outbox) throw problem(403, 'Sending is disabled.');
      return outbox.sendImage(params);
    },
    sendStatus(operationId) {
      if (!outbox) throw problem(403, 'Sending is disabled.');
      return outbox.status(operationId);
    },
    sync() { return syncing ??= update().finally(() => { syncing = undefined; }); },
    list(after) {
      if (after !== undefined && !roomId.test(after)) throw problem(400, 'Invalid conversation cursor.');
      if (!snapshot.updatedAt) throw problem(503, 'Matrix conversations unavailable.');
      const page = Object.keys(snapshot.rooms).sort().filter(id => (!after || id > after) && visible(snapshot.rooms[id]))
        .slice(0,101).map(id => view(id,snapshot.rooms[id]));
      const conversations = [];
      let bytes = 0;
      for (const row of page) {
        bytes += Buffer.byteLength(JSON.stringify(row));
        if (conversations.length === 100 || (conversations.length && bytes > 512*1024)) break;
        conversations.push(row);
      }
      return { conversations, next: page.length > conversations.length ? conversations.at(-1).id : null, stale: !available, updatedAt: snapshot.updatedAt };
    },
    async history(id, from, input = {}) {
      const documents = selectors(input).format === docFormat;
      if (typeof id !== 'string' || !roomId.test(id) || (from !== undefined && !cursorOK(from))) throw problem(400, 'Invalid history request.');
      const path = visibleRoom(id);
      let reply;
      try { reply = await query(`${path}/messages`, { dir: 'b', limit: '30',
        filter: JSON.stringify({ lazy_load_members: true, types: messageTypes }), ...(from ? { from } : {}) }); }
      catch (error) {
        if (!documents) throw error;
        visibleRoom(id);
        return {messages:[], next:null, coverage:'unavailable', document:unavailable(error)};
      }
      visibleRoom(id);
      if (!Array.isArray(reply.chunk)) throw problem(503, 'Invalid Matrix history.');
      const members = new Map((reply.state ?? []).filter(event => event.type === 'm.room.member')
        .map(event => [event.state_key, text(event.content?.displayname, 200)]));
      const messages = new Map();
      for (const event of reply.chunk.slice(0, 30)) {
        const message = event && (!event.room_id || event.room_id === id) && messageFor(id, knownRedaction(id,event), members, input);
        if (message && !messages.has(message.id)) messages.set(message.id, message);
      }
      const response = { messages:[...messages.values()].reverse(), next:cursorOK(reply.end) && reply.end !== from ? reply.end : null,
        coverage:'partial' };
      return documents ? bounded(response, slots(response.messages)) : response;
    },
  };
}
