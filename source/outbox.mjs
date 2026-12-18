import { closeSync, lstatSync, openSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { validateArtwork } from './line-packs.mjs';

const week = 7 * 24 * 60 * 60_000;
const operation = /^([0-9]{13})-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const room = /^![^\s/]{1,500}$/u;
const validEvent = id => typeof id === 'string' && /^\$\S{1,499}$/u.test(id);
const fail = (status, message) => Object.assign(new Error(message), { status });

function validateId(value) {
  const match = typeof value === 'string' && operation.exec(value);
  const now = Date.now();
  if (!match || Number(match[1]) < now - week || Number(match[1]) > now + 120_000) throw fail(400, 'Invalid or expired send operation.');
  return Number(match[1]);
}

export function openOutbox(path, { session, user, getTarget, dispatch }) {
  try { closeSync(openSync(path, 'wx', 0o600)); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  const file = lstatSync(path);
  if (!file.isFile() || file.uid !== process.getuid() || (file.mode & 0o077)) throw new Error('Unsafe MESS outbox.');
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA synchronous=FULL;
    PRAGMA secure_delete=ON;
    CREATE TABLE IF NOT EXISTS outbound (
      operation TEXT PRIMARY KEY, created INTEGER NOT NULL, room TEXT NOT NULL,
      provider TEXT NOT NULL, account TEXT NOT NULL, bridge TEXT NOT NULL,
      text TEXT NOT NULL, session TEXT NOT NULL, status TEXT NOT NULL, event TEXT
    ) STRICT;
    CREATE INDEX IF NOT EXISTS outbound_event ON outbound(room, event);
    UPDATE outbound SET status='unknown' WHERE status='pending';`);
  const get = db.prepare('SELECT * FROM outbound WHERE operation=?');
  // Retain the old columns on disk so pending operations survive upgrading or rolling back.
  const append = db.prepare(`INSERT INTO outbound(operation,created,room,provider,account,bridge,text,session,status)
    VALUES (?,?,?,?,'primary','',?,?,'pending')`);
  const prune = db.prepare('DELETE FROM outbound WHERE created < ?');
  const count = db.prepare('SELECT count(*) AS total FROM outbound');
  const done = db.prepare(`UPDATE outbound SET status=?, event=COALESCE(?,event)
    WHERE operation=? AND status='pending'`);
  const echo = db.prepare(`UPDATE outbound SET event=?, status='matrix-accepted'
    WHERE operation=? AND room=? AND session=? AND status IN ('pending','unknown') AND (event IS NULL OR event=?)`);
  const result = row => ({ operationId: row.operation, id: row.room,
    status: row.status === 'provider-accepted' ? 'matrix-accepted' : row.status, ...(row.event && { eventId: row.event }) });
  return {
    close: () => db.close(),
    status(operationId) {
      validateId(operationId);
      const saved = get.get(operationId);
      if (!saved) throw fail(404, 'Send operation not found.');
      return result(saved);
    },
    async send({ id, text, operationId, artwork } = {}) {
      const created = validateId(operationId);
      if (typeof id !== 'string' || !room.test(id) || typeof text !== 'string' || !text.isWellFormed() ||
          Buffer.byteLength(text) > 3000 || (!text.trim() && artwork === undefined)) {
        throw fail(400, 'Invalid message or conversation.');
      }
      const selection = validateArtwork(artwork, text);
      const format = selection ? 'matrix-artwork' : 'matrix';
      const intent = selection ? JSON.stringify([text, selection]) : text;
      const saved = get.get(operationId);
      if (saved) {
        if (saved.text !== intent || saved.room !== id || (saved.provider === 'matrix-artwork') !== !!selection) {
          throw fail(409, 'Send operation already has a different intent.');
        }
        return result(saved);
      }
      const target = getTarget(id, selection);
      if (!target) throw fail(403, 'This conversation is not currently enabled for sending.');
      prune.run(Date.now() - week);
      if (count.get().total >= 10000) throw fail(503, 'MESS send ledger is full.');
      append.run(operationId, created, id, format, intent, session);
      let status = 'unknown', event = null;
      try {
        const answer = await dispatch(target, text, operationId, selection);
        if (validEvent(answer)) { status = 'matrix-accepted'; event = answer; }
      } catch (error) { if (error.definitelyRejected) status = 'failed'; }
      // The Matrix sync echo may already have advanced this pending operation.
      done.run(status, event, operationId);
      return result(get.get(operationId));
    },
    // @relation(RF-SW-MESS-019, scope=line, role=Implementation)
    observe(roomId, events) {
      for (const evt of events) {
        const operationId = evt.unsigned?.transaction_id;
        if (!['m.room.message', 'm.sticker'].includes(evt.type) || evt.sender !== user || !validEvent(evt.event_id) ||
            typeof operationId !== 'string' || !operation.test(operationId)) continue;
        echo.run(evt.event_id, operationId, roomId, session, evt.event_id);
      }
    },
  };
}
