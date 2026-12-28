import { closeSync, lstatSync, openSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { imessageDocuments } from './imsg.mjs';

const positive = value => Number.isSafeInteger(value) && value > 0;
const label = value => typeof value === 'string' && value.length > 0 && value.length <= 256;
const recentOrder = 'created DESC, row_id DESC, chat_id DESC';
const maxBatch = 100;
const maxRecordBytes = 64 * 1024;

export class CacheError extends Error {
  constructor(code) {
    super(code);
    this.name = 'CacheError';
    this.code = code;
  }
}

function ensurePrivateFile(path) {
  // Never point MESS at Messages/chat.db. Use a dedicated, private directory.
  if (typeof path !== 'string' || !isAbsolute(path) || basename(path) !== 'recent.sqlite') {
    throw new CacheError('invalid-cache-path');
  }
  const isPrivate = stat => stat.uid === process.getuid() && (stat.mode & 0o077) === 0;
  const dir = statSync(dirname(path));
  if (!dir.isDirectory() || !isPrivate(dir)) throw new CacheError('cache-directory-not-private');
  try {
    closeSync(openSync(path, 'wx', 0o600));
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  const file = lstatSync(path);
  if (!file.isFile() || file.nlink !== 1 || !isPrivate(file)) throw new CacheError('cache-file-not-private');
}

function timeValue(value) {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) {
    throw new CacheError('invalid-message-time');
  }
  return Date.parse(value);
}

// Private, one-store cache. `generation` must identify the current source
// instance, not just the machine. Never reopen with an old generation after
// replacing/restoring the provider database or when continuity is uncertain.
export function openRecentCache({ path, source, generation, maxRows = 1000 }) {
  if (!label(source) || !label(generation) || !positive(maxRows) || maxRows > 2000) {
    throw new CacheError('invalid-cache-configuration');
  }
  ensurePrivateFile(path);
  const db = new DatabaseSync(path, { timeout: 2000 });

  function transaction(work) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  }

  let getState, existingChat, existing, store, update, trim, count, list, search;
  try {
    db.exec('PRAGMA secure_delete = ON');
    transaction(() => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS mess_state (
          singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
          source TEXT NOT NULL, generation TEXT NOT NULL,
          revision INTEGER NOT NULL DEFAULT 0, cursor INTEGER NOT NULL DEFAULT 0,
          last_history_at TEXT, last_event_at TEXT
        ) STRICT;
        CREATE TABLE IF NOT EXISTS mess_recent (
          chat_id INTEGER NOT NULL, row_id INTEGER NOT NULL,
          chat_guid TEXT NOT NULL, guid TEXT NOT NULL, created INTEGER NOT NULL,
          mutation INTEGER NOT NULL, retracted INTEGER NOT NULL, body TEXT NOT NULL, payload TEXT NOT NULL,
          PRIMARY KEY (chat_id, row_id)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS mess_recent_order ON mess_recent (${recentOrder});
      `);
      db.prepare('INSERT OR IGNORE INTO mess_state (singleton, source, generation) VALUES (1, ?, ?)')
        .run(source, generation);
      getState = db.prepare(`SELECT source, generation, revision, cursor AS providerCursor,
        last_history_at AS lastHistoryAt, last_event_at AS lastEventAt FROM mess_state WHERE singleton = 1`);
      const state = getState.get();
      if (state.source !== source || state.generation !== generation) throw new CacheError('source-reset-required');
      trim = db.prepare(`DELETE FROM mess_recent WHERE (chat_id, row_id) IN
        (SELECT chat_id, row_id FROM mess_recent ORDER BY ${recentOrder} LIMIT -1 OFFSET ?)`);
      trim.run(maxRows);
    });
    existingChat = db.prepare('SELECT chat_guid FROM mess_recent WHERE chat_id = ? LIMIT 1');
    existing = db.prepare('SELECT guid, mutation, retracted FROM mess_recent WHERE chat_id = ? AND row_id = ?');
    store = db.prepare(`INSERT INTO mess_recent (chat_id, row_id, chat_guid, guid, created, mutation, retracted, body, payload)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (chat_id, row_id) DO UPDATE SET
      created = excluded.created, mutation = excluded.mutation, retracted = excluded.retracted,
      body = excluded.body, payload = excluded.payload`);
    update = db.prepare(`UPDATE mess_state SET revision = revision + 1, cursor = ?,
      last_history_at = COALESCE(?, last_history_at), last_event_at = COALESCE(?, last_event_at) WHERE singleton = 1`);
    count = db.prepare('SELECT count(*) AS retainedRows FROM mess_recent');
    list = db.prepare(`SELECT payload FROM mess_recent ORDER BY ${recentOrder} LIMIT ?`);
    search = db.prepare(`SELECT payload FROM mess_recent WHERE retracted = 0 AND instr(body, ?) > 0
      ORDER BY ${recentOrder} LIMIT ?`);
  } catch (error) {
    db.close();
    throw error;
  }

  function merge(message) {
    const chat = message?.conversation;
    if (chat?.source !== source || chat.provider !== 'imessage' || !positive(chat.nativeId) ||
        !label(chat.nativeGuid) || !positive(message.nativeId) || !label(message.nativeGuid) ||
        typeof message.text !== 'string' || !Array.isArray(message.attachments)) {
      throw new CacheError('invalid-cache-record');
    }
    const created = timeValue(message.createdAt);
    const retracted = message.unsentAt != null ? 1 : 0;
    const mutation = timeValue(message.unsentAt ?? message.editedAt ?? message.createdAt);
    const knownChat = existingChat.get(chat.nativeId);
    const known = existing.get(chat.nativeId, message.nativeId);
    if ((knownChat && knownChat.chat_guid !== chat.nativeGuid) || (known && known.guid !== message.nativeGuid)) {
      throw new CacheError('source-reset-required');
    }
    // An overlapping snapshot or replay cannot restore withdrawn content or
    // overwrite a newer revision. Retractions take precedence over prior edits.
    if (known && (known.retracted > retracted ||
        (known.retracted === retracted && known.mutation >= mutation))) return;
    const text = retracted ? '' : message.text;
    const payload = JSON.stringify({ ...message, text, attachments: retracted ? [] : message.attachments });
    if (Buffer.byteLength(payload) > maxRecordBytes) throw new CacheError('cache-record-too-large');
    store.run(chat.nativeId, message.nativeId, chat.nativeGuid, message.nativeGuid, created, mutation, retracted, text, payload);
  }

  function status() {
    return { ...getState.get(), ...count.get(), maxRows, coverage: 'retained-window-only' };
  }

  function apply(records, expectedRevision, history) {
    if (!Array.isArray(records) || records.length > maxBatch) throw new CacheError('invalid-batch');
    return transaction(() => {
      const state = getState.get();
      if (state.revision !== expectedRevision) throw new CacheError('stale-revision');
      let cursor = state.providerCursor;
      for (const record of records) {
        if (history) {
          merge(record);
          continue;
        }
        const { kind, message } = record ?? {};
        if (kind === 'insert' || (kind === 'edited' && message?.editedAt != null) ||
            (kind === 'unsent' && message?.unsentAt != null)) {
          merge(message);
        } else {
          throw new CacheError('unsupported-event');
        }
        if (kind === 'insert') cursor = Math.max(cursor, message.nativeId);
      }
      trim.run(maxRows);
      const now = new Date().toISOString();
      update.run(cursor, history ? now : null, history ? null : now);
      return status();
    });
  }

  const getRecords = (statement, args, limit) => {
    if (!positive(limit) || limit > 100) throw new CacheError('invalid-limit');
    return statement.all(...args, limit).map(({ payload }) => JSON.parse(payload));
  };

  return Object.freeze({
    status,
    // Capture revision before fetching a window. Omission is never a deletion,
    // and history never advances the new-row cursor.
    reconcileHistory: (messages, expectedRevision) => apply(messages, expectedRevision, true),
    // Pass an ordered, contiguous batch of decoded watch events. A malformed
    // event rolls back the whole batch; don't skip it to advance the cursor.
    ingestEvents: (events, expectedRevision) => apply(events, expectedRevision, false),
    // Legacy rows already retain literal source text. Project on read: no
    // parallel body table, data rewrite or replica/checkpoint migration.
    listRecent: ({ limit = 20, format } = {}) => imessageDocuments(getRecords(list, [], limit), format, true),
    searchText: (text, { limit = 20, format } = {}) => {
      if (!label(text)) throw new CacheError('invalid-search');
      return imessageDocuments(getRecords(search, [text], limit), format, true);
    },
    close: () => db.close(),
  });
}
