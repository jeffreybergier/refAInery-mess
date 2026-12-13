import { closeSync, lstatSync, openSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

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
  const append = db.prepare(`INSERT INTO outbound(operation,created,room,provider,account,bridge,text,session,status)
    VALUES (?,?,?,?,?,?,?,?,'pending')`);
  const prune = db.prepare('DELETE FROM outbound WHERE created < ?');
  const count = db.prepare('SELECT count(*) AS total FROM outbound');
  const done = db.prepare(`UPDATE outbound SET status=?, event=COALESCE(?,event)
    WHERE operation=? AND status='pending'`);
  const echo = db.prepare(`UPDATE outbound SET event=?, status='matrix-accepted'
    WHERE operation=? AND room=? AND provider=? AND account=? AND bridge=? AND session=?
      AND status IN ('pending','unknown') AND (event IS NULL OR event=?)`);
  const receipt = db.prepare(`UPDATE outbound SET status=? WHERE room=? AND provider=? AND account=? AND bridge=?
    AND event=? AND status IN ('pending','unknown','matrix-accepted')`);
  const result = row => ({ operationId: row.operation, id: row.room, status: row.status, ...(row.event && { eventId: row.event }) });
  return {
    close: () => db.close(),
    status(operationId) {
      validateId(operationId);
      const saved = get.get(operationId);
      if (!saved) throw fail(404, 'Send operation not found.');
      return result(saved);
    },
    async send({ id, text, operationId, provider, account } = {}) {
      const created = validateId(operationId);
      if (typeof id !== 'string' || !room.test(id) || typeof text !== 'string' || !text.trim() || !text.isWellFormed() ||
          Buffer.byteLength(text) > 3000 || ![provider, account].every(key => typeof key === 'string' && key.length > 0 && key.length <= 256)) {
        throw fail(400, 'Invalid message or conversation.');
      }
      const saved = get.get(operationId);
      if (saved) {
        if (saved.text !== text || saved.room !== id || saved.provider !== provider || saved.account !== account) {
          throw fail(409, 'Send operation already has a different intent.');
        }
        return result(saved);
      }
      const target = getTarget(id);
      if (!target) throw fail(403, 'This conversation is not currently enabled for sending.');
      if (target.provider !== provider || target.account !== account) throw fail(409, 'Conversation routing has changed.');
      prune.run(Date.now() - week);
      if (count.get().total >= 10000) throw fail(503, 'MESS send ledger is full.');
      append.run(operationId, created, id, target.provider, target.account, target.sender, text, session);
      let status = 'unknown', event = null;
      try {
        const answer = await dispatch(target, text, operationId);
        if (validEvent(answer)) { status = 'matrix-accepted'; event = answer; }
      } catch (error) { if (error.definitelyRejected) status = 'failed'; }
      // A trusted sync echo may already have advanced this pending operation.
      done.run(status, event, operationId);
      return result(get.get(operationId));
    },
    observe(target, events) {
      for (const evt of events) {
        const operationId = evt.unsigned?.transaction_id;
        if (evt.type !== 'm.room.message' || evt.sender !== user || !validEvent(evt.event_id) ||
            typeof operationId !== 'string' || !operation.test(operationId)) continue;
        echo.run(evt.event_id, operationId, target.id, target.provider, target.account, target.sender, session, evt.event_id);
      }
      for (const evt of events) {
        const rel = evt.content?.['m.relates_to'];
        if (evt.type !== 'com.beeper.message_send_status' || evt.sender !== target.sender || rel?.rel_type !== 'm.reference' || !validEvent(rel.event_id)) continue;
        const status = evt.content.status === 'SUCCESS' ? 'provider-accepted' : evt.content.status === 'FAIL_PERMANENT' ? 'failed' : null;
        if (status) receipt.run(status, target.id, target.provider, target.account, target.sender, rel.event_id);
      }
    },
  };
}
