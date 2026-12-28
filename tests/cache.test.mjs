import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, stat, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { openRecentCache } from '../source/cache.mjs';
import { createImsgReader } from '../source/imsg.mjs';

const created = '2026-11-01T12:00:00Z';
const edited = '2026-11-01T13:00:00Z';
const unsent = '2026-11-01T14:00:00Z';

async function setup(t, maxRows = 5) {
  const directory = await mkdtemp(join(tmpdir(), 'mess-cache-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const options = { path: join(directory, 'recent.sqlite'), source: 'fixture', generation: 'instance-1', maxRows };
  const reader = createImsgReader({ binary: fileURLToPath(new URL('./fixtures/imsg', import.meta.url)), source: options.source });
  const [chat] = await reader.listConversations();
  const decode = (row = {}) => reader.decodeWatchLine(chat, JSON.stringify({
    id: 19, guid: 'message-guid', chat_id: 7, chat_guid: chat.nativeGuid, created_at: created,
    is_from_me: false, text: '日本語 👩🏽‍💻', attachments: [], ...row,
  }));
  return { options, decode, reader, chat };
}

test('reconnect reconciles overlapping history, edits, and retractions without resurrecting text', async t => {
  const { options, decode, reader, chat } = await setup(t);
  let cache = openRecentCache(options);
  try {
    const original = decode();
    const other = decode({ id: 20, guid: 'other-guid', text: 'still visible' });
    const edit = decode({ type: 'edited', edited_at: edited, text: 'new phrase' });
    const retract = decode({ type: 'unsent', unsent_at: unsent, text: 'stale upstream text',
      attachments: [{ mime_type: 'image/png' }] });
    const initial = cache.ingestEvents([original, other], 0);
    assert.equal(initial.providerCursor, 20);
    assert.equal(initial.lastHistoryAt, null);
    assert.ok(initial.lastEventAt);
    cache.close();
    cache = openRecentCache(options); // offline: no provider invocation on reopen
    assert.equal(cache.searchText('👩🏽‍💻').length, 1);
    const [history] = await reader.readHistory(chat, { limit: 1 });
    const snapshot = cache.reconcileHistory([history], initial.revision);
    assert.equal(snapshot.providerCursor, 20);
    assert.ok(snapshot.lastHistoryAt);
    assert.equal(snapshot.retainedRows, 2); // omission is not deletion
    assert.equal(cache.listRecent().find(row => row.nativeId === 19).editedAt, edited);
    const current = cache.ingestEvents([retract, edit, other], snapshot.revision);
    assert.equal(current.providerCursor, 20);
    const replay = cache.reconcileHistory([original.message, edit.message], current.revision);
    assert.equal(replay.retainedRows, 2);
    assert.deepEqual(cache.listRecent().map(row => [row.nativeId, row.text, row.unsentAt]), [
      [20, 'still visible', null], [19, '', unsent],
    ]);
    assert.deepEqual(cache.listRecent()[1].attachments, []);
    assert.deepEqual(cache.searchText('new phrase'), []);
  } finally {
    cache.close();
  }
});

test('failed event batch rolls back records and checkpoint together across restart', async t => {
  const { options, decode } = await setup(t);
  const insert = decode();
  const second = decode({ id: 100, guid: 'newer-row', text: 'same transaction' });
  let cache = openRecentCache(options);
  try {
    const committed = cache.ingestEvents([insert], 0);
    assert.throws(() => cache.ingestEvents([second, { kind: 'unknown' }], committed.revision),
      { code: 'unsupported-event' });
    cache.close();
    cache = openRecentCache(options);
    assert.deepEqual(cache.status(), committed);
    assert.equal(cache.listRecent().length, 1);
    const retried = cache.ingestEvents([second], committed.revision);
    assert.equal(retried.providerCursor, 100);
    assert.equal(retried.retainedRows, 2);
    assert.throws(() => cache.reconcileHistory([], committed.revision), { code: 'stale-revision' });
  } finally {
    cache.close();
  }
});

test('a replaced source or conflicting retained GUID cannot reuse a checkpoint', async t => {
  const { options, decode } = await setup(t);
  const cache = openRecentCache(options);
  try {
    const state = cache.ingestEvents([decode()], 0);
    assert.throws(() => cache.ingestEvents([decode({ guid: 'different-source-row' })], state.revision),
      { code: 'source-reset-required' });
    assert.deepEqual(cache.status(), state);
    assert.throws(() => openRecentCache({ ...options, generation: 'restored-instance' }),
      { code: 'source-reset-required' });
  } finally {
    cache.close();
  }
});

test('recent view is bounded and eviction does not look like a provider retraction', async t => {
  const { options, decode } = await setup(t, 2);
  const cache = openRecentCache(options);
  try {
    const state = cache.reconcileHistory([
      decode().message,
      decode({ id: 20, guid: 'guid-20', created_at: '2026-11-01T15:00:00Z', text: 'middle' }).message,
      decode({ id: 21, guid: 'guid-21', created_at: '2026-11-01T16:00:00Z', text: 'newest' }).message,
    ], 0);
    assert.equal(state.coverage, 'retained-window-only');
    assert.equal(state.providerCursor, 0);
    assert.equal(state.retainedRows, 2);
    assert.deepEqual(cache.listRecent().map(row => [row.nativeId, row.unsentAt]), [[21, null], [20, null]]);
    assert.deepEqual(cache.searchText('日本語'), []);
    assert.throws(() => cache.reconcileHistory([decode({ text: 'x'.repeat(65536) }).message], state.revision),
      { code: 'cache-record-too-large' });
    assert.deepEqual(cache.status(), state);
  } finally {
    cache.close();
  }
});

test('watch decoder rejects unknown event kinds, reactions and wrong-chat data', async t => {
  const { decode } = await setup(t);
  for (const row of [{ type: 'future-event' }, { type: 'edited' }, { is_reaction: true }]) {
    assert.throws(() => decode(row), { code: 'invalid-output' });
  }
  assert.throws(() => decode({ chat_id: 8 }), { code: 'conversation-mismatch' });
});

// @relation(RF-SW-TEST-MESS-DOC-005, scope=line, role=Test)
test('warm iMessage cache projects legacy plain offline without changing identity or checkpoint', async t => {
  const sources = JSON.parse(await readFile(new URL('../../refAInery-spec/fixtures/document-read/sources.json', import.meta.url)));
  const {options, decode, reader, chat} = await setup(t);
  let cache = openRecentCache(options);
  const original = decode({text:sources.chat.plain});
  const committed = cache.ingestEvents([original],0);
  cache.close();
  cache = openRecentCache(options);
  try {
    const [offline] = cache.listRecent({format:'doc-v1'});
    assert.equal(offline.nativeGuid, original.message.nativeGuid);
    assert.equal(offline.stale, true);
    assert.deepEqual(offline.document, sources.literal.exactDocument);
    assert.deepEqual(cache.status(), committed);
    assert.equal((await reader.readHistory(chat, {limit:1,format:'doc-v1'}))[0].document.profile, 'rf-md-1');
    assert.throws(()=>openRecentCache({...options,source:'other'}), {code:'source-reset-required'});
    cache.ingestEvents([decode({type:'unsent',unsent_at:unsent,text:'discard me'})],committed.revision);
    const [removed] = cache.listRecent({format:'doc-v1'});
    assert.equal(removed.document.markdown,'[Removed message]');
    assert.deepEqual(removed.attachments,[]);
    assert.equal(cache.searchText('literal',{format:'doc-v1'}).length,0);
  } finally { cache.close(); }
});

test('cache requires a private directory and regular, private cache file', async t => {
  const { options } = await setup(t);
  const cache = openRecentCache(options);
  cache.close();
  assert.equal((await stat(options.path)).mode & 0o777, 0o600);
  await chmod(options.path, 0o644);
  assert.throws(() => openRecentCache(options), { code: 'cache-file-not-private' });
  await rm(options.path);
  await symlink('provider.db', options.path);
  assert.throws(() => openRecentCache(options), { code: 'cache-file-not-private' });
  await chmod(join(options.path, '..'), 0o755);
  assert.throws(() => openRecentCache(options), { code: 'cache-directory-not-private' });
});
