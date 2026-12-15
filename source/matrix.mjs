import { createHash, randomUUID } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { openOutbox } from './outbox.mjs';
import { mediaBytes, mediaInfo, messageTypes, project, redacted, relation, validEvent, text, problem } from './rich-matrix.mjs';

const route = '/_matrix/client/v3';
const stateTypes = ['m.bridge', 'm.room.name', 'm.room.create', 'm.room.encryption', 'm.room.power_levels'];
const roomId = /^![^\s/]{1,500}$/u;
const cursorOK = value => typeof value === 'string' && value.length > 0 && value.length <= 1024 && !/[\x00-\x1f\x7f]/u.test(value);
const values = object => Object.values(object ?? {});
const userId = /^@[^\s:]+:[^\s]+$/u;

function isBridgePuppet(source, sender) {
  if (!source.invitePrefix || typeof sender !== 'string' || !sender.startsWith(source.invitePrefix)) return false;
  const colon = sender.indexOf(':');
  return colon >= source.invitePrefix.length && sender.slice(colon) === source.sender.slice(source.sender.indexOf(':'));
}

export async function openMatrixReader({ base, token, sources, stateFile, outboxFile, sendUser, fetch: request = globalThis.fetch }) {
  const origin = new URL(base);
  if (origin.origin !== base || origin.protocol !== 'http:' || origin.hostname !== '127.0.0.1') {
    throw new Error('Expected a private IPv4 loopback Matrix origin.');
  }
  if (typeof token !== 'string' || !token || /\s/u.test(token) || !Array.isArray(sources) || !sources.length ||
      sources.some(source => !source || !['provider', 'account', 'sender', 'protocol'].every(key =>
        typeof source[key] === 'string' && source[key].length > 0 && source[key].length <= 256) ||
        (source.invitePrefix !== undefined && !/^@[a-z0-9_=-]{4,64}$/u.test(source.invitePrefix)) ||
        (source.acceptPuppetBridgeEvents !== undefined && (typeof source.acceptPuppetBridgeEvents !== 'boolean' ||
          (source.acceptPuppetBridgeEvents && (!source.invitePrefix || !userId.test(source.sender))))) ||
        (source.sendText !== undefined && typeof source.sendText !== 'boolean') ||
        (source.sendPuppetText !== undefined && (typeof source.sendPuppetText !== 'boolean' ||
          (source.sendPuppetText && (!source.acceptPuppetBridgeEvents || !source.sendText))))) ||
      new Set(sources.map(({ sender, protocol }) => JSON.stringify([sender, protocol]))).size !== sources.length) {
    throw new Error('Invalid Matrix reader configuration.');
  }
  const scope = createHash('sha256').update(JSON.stringify([3, base, token, sources, sendUser])).digest('hex');
  const empty = () => ({ scope, since: null, rooms: {}, invites: {}, updatedAt: null });
  let snapshot = empty(), available = false;
  try {
    const saved = JSON.parse(await readFile(stateFile, 'utf8'));
    if (saved.scope === scope && cursorOK(saved.since) && saved.rooms && Number.isFinite(saved.updatedAt)) snapshot = saved;
  } catch (error) { if (error.code !== 'ENOENT') throw error; }

  async function query(path, params, { timeout = 4000, method = 'GET', body, prefix = route } = {}) {
    const url = new URL(prefix + path, origin);
    url.search = new URLSearchParams(params);
    try {
      const response = await request(url, { method, headers: { Authorization: `Bearer ${token}`,
        ...(method !== 'GET' ? { 'Content-Type': 'application/json' } : {}) },
        ...(method !== 'GET' ? { body: JSON.stringify(body ?? {}) } : {}), redirect: 'error', signal: AbortSignal.timeout(timeout) });
      if (!response.ok) {
        const error = problem(response.status === 404 ? 404 : 503, 'Matrix request unavailable.');
        error.definitelyRejected = [400, 401, 403, 404, 413, 429].includes(response.status);
        throw error;
      }
      return await response.json();
    } catch (error) {
      if (error.status) throw error;
      throw problem(503, 'Matrix request unavailable.');
    }
  }

  function sourceFor(room) {
    if (!room || room.space) return null;
    const bindings = values(room.bindings);
    return bindings.length === 1 ? sources[bindings[0].source] ?? null : null;
  }

  function sendStatusActor(room, source) {
    const puppet = values(room.bindings)[0].puppet;
    if (!puppet) return source.sender;
    // An unencrypted DM uses its own puppet, not any other user in the reserved namespace.
    return source.sendPuppetText && isBridgePuppet(source, puppet) ? puppet : null;
  }

  function canSend(room, source) {
    return !!outbox && source?.sendText === true && available && Date.now() - snapshot.updatedAt < 30_000 &&
      !room.encrypted && (room.sendAllowed ?? true) && sendStatusActor(room, source) !== null;
  }

  function view(id, room) {
    if (room.space) return null;
    const bindings = values(room.bindings);
    if (bindings.length !== 1) return null;
    const binding = bindings[0];
    const source = sources[binding.source];
    if (!source) return null;
    return { id, provider: source.provider, account: source.account, sendText: canSend(room, source),
      title: room.title || binding.title || 'Unnamed conversation', kind: binding.kind || 'conversation' };
  }

  let outbox;
  if (sendUser !== undefined) {
    if (typeof sendUser !== 'string' || !userId.test(sendUser) || !outboxFile ||
        (await query('/account/whoami')).user_id !== sendUser) throw new Error('Matrix send identity is unverified.');
    const session = createHash('sha256').update(JSON.stringify([base, token, sendUser])).digest('hex');
    outbox = openOutbox(outboxFile, {
      session, user: sendUser,
      getTarget(id) {
        const room = snapshot.rooms[id], source = sourceFor(room);
        return canSend(room, source) ? { id, provider: source.provider, account: source.account, sender: sendStatusActor(room, source) } : null;
      },
      async dispatch(target, text, operationId) {
        const event = await query(`/rooms/${encodeURIComponent(target.id)}/send/m.room.message/${operationId}`, {},
          { method: 'PUT', body: { msgtype: 'm.text', body: text } });
        return event?.event_id;
      },
    });
  }

  // @relation(RF-SW-MESS-015, scope=line, role=Implementation)
  const changeTypes = [...messageTypes, 'm.reaction', 'm.room.redaction'];
  const timelineTypes = [...stateTypes, ...changeTypes, ...(outbox ? ['com.beeper.message_send_status'] : [])];
  const filter = JSON.stringify({ presence: { types: [] }, account_data: { types: [] }, room: {
    account_data: { types: [] }, ephemeral: { types: [] }, state: { types: stateTypes },
    timeline: { types: timelineTypes, limit: 30 },
  } });
  async function update() {
    try {
      const reply = await query('/sync', { filter, timeout: '0', ...(snapshot.since ? { since: snapshot.since } : {}) }, { timeout: 20000 });
      if (!cursorOK(reply?.next_batch) || (reply.rooms !== undefined && (!reply.rooms || typeof reply.rooms !== 'object'))) throw problem(503, 'Invalid Matrix sync.');
      const rooms = structuredClone(snapshot.rooms);
      const invites = { ...snapshot.invites };
      let reset = !available;
      const changed = new Set();
      for (const id of Object.keys(reply.rooms?.leave ?? {})) {
        if (sourceFor(rooms[id])) reset = true;
        delete rooms[id]; delete invites[id];
      }
      for (const [id, invited] of Object.entries(reply.rooms?.invite ?? {})) {
        if (!roomId.test(id)) continue;
        delete invites[id];
        const event = invited.invite_state?.events?.find(event => event.type === 'm.room.member' && event.content?.membership === 'invite');
        if (event && sources.some(source => event.sender === source.sender || isBridgePuppet(source, event.sender))) invites[id] = true;
      }
      for (const [id, joined] of Object.entries(reply.rooms?.join ?? {})) {
        if (!roomId.test(id)) continue;
        delete invites[id];
        const room = rooms[id] ?? { bindings: {} };
        for (const event of [...(joined.state?.events ?? []), ...(joined.timeline?.events ?? [])]) {
          const content = event.content ?? {};
          if (event.type === 'm.room.name' && event.state_key === '') room.title = text(content.name, 200);
          if (event.type === 'm.room.create' && event.state_key === '') room.space = content.type === 'm.space';
          if (event.type === 'm.room.encryption' && event.state_key === '') room.encrypted = true;
          if (event.type === 'm.room.power_levels' && event.state_key === '') {
            const actual = content.users?.[sendUser] ?? content.users_default ?? 0;
            const required = content.events?.['m.room.message'] ?? content.events_default ?? 0;
            room.sendAllowed = Number.isFinite(actual) && Number.isFinite(required) && actual >= required;
          }
          if (event.type === 'm.bridge' && typeof event.state_key === 'string') {
            const key = `state:${event.state_key}`;
            let index = sources.findIndex(source => source.sender === event.sender && source.protocol === content.protocol?.id);
            const puppet = index === -1;
            if (puppet) index = sources.findIndex(source => source.acceptPuppetBridgeEvents === true &&
              source.sender === content.bridgebot && source.protocol === content.protocol?.id && isBridgePuppet(source, event.sender));
            delete room.bindings[key];
            if (index !== -1 && text(content.channel?.id, 500)) {
              room.bindings[key] = { source: index, ...(puppet ? { puppet: event.sender } : {}), title: text(content.channel.displayname, 200),
                kind: ['direct', 'group'].includes(content.channel.type) ? content.channel.type : '' };
            }
          }
        }
        rooms[id] = room;
        const source = sourceFor(room);
        const before = sourceFor(snapshot.rooms[id]);
        if ((before || source) && JSON.stringify(snapshot.rooms[id]) !== JSON.stringify(room)) reset = true;
        if (source && (joined.timeline?.limited || joined.timeline?.events?.some(event => changeTypes.includes(event.type)))) changed.add(id);
        const sender = outbox && source ? sendStatusActor(room, source) : null;
        if (sender) outbox.observe({ id, provider: source.provider, account: source.account, sender }, joined.timeline?.events ?? []);
      }
      const next = { scope, since: reply.next_batch, updatedAt: Date.now(), rooms, invites };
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
        } catch (error) { if (error.status === 404) delete invites[id]; }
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
    if (!sourceFor(snapshot.rooms[id])) throw problem(404, 'Conversation not found.');
    return `/rooms/${encodeURIComponent(id)}`;
  }
  async function fetchEvent(room, id) {
    if (!validEvent(id)) throw problem(400, 'Invalid event ID.');
    const path = visibleRoom(room);
    const event = await query(`${path}/event/${encodeURIComponent(id)}`);
    visibleRoom(room);
    if (event?.event_id !== id || (event.room_id && event.room_id !== room)) throw problem(404);
    return event;
  }
  let syncing, downloads = 0;
  return {
    // @relation(RF-SW-MESS-015, scope=range_start, role=Implementation)
    async event(room, id) {
      const message = project(await fetchEvent(room, id));
      if (!message) throw problem(404);
      return message;
    },
    async relations(room, id, kind, from) {
      if (!validEvent(id) || !['reactions', 'thread'].includes(kind) || (from !== undefined && !cursorOK(from))) throw problem(400);
      const path = visibleRoom(room);
      const type = kind === 'reactions' ? 'm.annotation' : 'm.thread';
      const result = await query(`${path}/relations/${encodeURIComponent(id)}/${type}`, { limit: '30', ...(from ? { from } : {}) },
        { prefix: '/_matrix/client/v1' });
      visibleRoom(room);
      if (!Array.isArray(result?.chunk)) throw problem(503);
      const items = new Map();
      for (const child of result.chunk.slice(0, 30)) {
        if (!child || !validEvent(child.event_id) || redacted(child) || relation(child)?.rel_type !== type ||
            relation(child).event_id !== id || (child.room_id && child.room_id !== room)) continue;
        if (kind === 'thread') {
          const message = project(child);
          if (message) items.set(message.id, message);
        } else if (child.type === 'm.reaction' && !Object.hasOwn(child, 'state_key') &&
            typeof child.sender === 'string' && child.sender.length <= 255 && typeof relation(child).key === 'string' && relation(child).key.length <= 255) {
          items.set(child.event_id, { id: child.event_id, sender: child.sender, key: relation(child).key });
        }
      }
      return { items: [...items.values()], next: cursorOK(result.next_batch) && from !== result.next_batch ? result.next_batch : null };
    },
    // @relation(RF-SW-MESS-015, scope=range_end)
    // @relation(RF-SW-MESS-014, scope=range_start, role=Implementation)
    async media(room, id) {
      if (downloads >= 4) throw problem(503, 'Media downloads are busy.');
      downloads++;
      try {
        const attachment = mediaInfo(await fetchEvent(room, id));
        if (!attachment?.ref) throw problem(404);
        const url = new URL(`/_matrix/client/v1/media/download/${attachment.ref.map(encodeURIComponent).join('/')}`, origin);
        const response = await request(url, { headers: { Authorization: `Bearer ${token}` }, redirect: 'error', signal: AbortSignal.timeout(8000) });
        const data = await mediaBytes(response);
        visibleRoom(room);
        return { data, kind: attachment.kind, mime: text(response.headers.get('content-type'), 120), name: attachment.name };
      } catch (error) { throw error.status ? error : problem(503); }
      finally { downloads--; }
    },
    // @relation(RF-SW-MESS-014, scope=range_end)
    close() { outbox?.close(); },
    async send(params) {
      if (!outbox) throw problem(403, 'Sending is disabled.');
      return outbox.send(params);
    },
    sendStatus(operationId) {
      if (!outbox) throw problem(403, 'Sending is disabled.');
      return outbox.status(operationId);
    },
    sync() { return syncing ??= update().finally(() => { syncing = undefined; }); },
    list(after) {
      if (after !== undefined && !roomId.test(after)) throw problem(400, 'Invalid conversation cursor.');
      if (!snapshot.updatedAt) throw problem(503, 'Matrix conversations unavailable.');
      const page = Object.keys(snapshot.rooms).sort().filter(id => !after || id > after)
        .map(id => view(id, snapshot.rooms[id])).filter(Boolean).slice(0, 101);
      const conversations = page.slice(0, 100);
      return { conversations, next: page.length > 100 ? conversations.at(-1).id : null, stale: !available, updatedAt: snapshot.updatedAt };
    },
    async history(id, from) {
      if (typeof id !== 'string' || !roomId.test(id) || (from !== undefined && !cursorOK(from))) throw problem(400, 'Invalid history request.');
      const path = visibleRoom(id);
      const reply = await query(`${path}/messages`, { dir: 'b', limit: '30',
        filter: JSON.stringify({ lazy_load_members: true, types: messageTypes }), ...(from ? { from } : {}) });
      visibleRoom(id);
      if (!Array.isArray(reply.chunk)) throw problem(503, 'Invalid Matrix history.');
      const members = new Map((reply.state ?? []).filter(event => event.type === 'm.room.member')
        .map(event => [event.state_key, text(event.content?.displayname, 200)]));
      const messages = new Map();
      for (const event of reply.chunk.slice(0, 30)) {
        const message = event && (!event.room_id || event.room_id === id) && project(event, members);
        if (message && !messages.has(message.id)) messages.set(message.id, message);
      }
      return { messages: [...messages.values()].reverse(), next: cursorOK(reply.end) && reply.end !== from ? reply.end : null,
        coverage: 'partial' };
    },
  };
}
