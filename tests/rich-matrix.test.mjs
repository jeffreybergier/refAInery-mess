import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openMatrixReader } from '../source/matrix.mjs';

const id = '!room:matrix.test', eventId = '$root', sender = '@a:matrix.test';
const event = (event_id, content, extra = {}) => ({ type: 'm.room.message', event_id, sender, origin_server_ts: 42, content, ...extra });
const types = ['m.image', 'm.video', 'm.audio', 'm.file', 'm.sticker'];
const media = (msgtype, extra = {}) => ({ msgtype, body: 'attachment', url: 'mxc://matrix.test/abc', ...extra });
async function fixture(t, respond) {
  const dir = await mkdtemp(join(tmpdir(), 'rich-mess-'));
  t.after(() => rm(dir, { force: true, recursive: true }));
  let sync = 0;
  const reader = await openMatrixReader({ base: 'http://127.0.0.1:18018', token: 'private', stateFile: join(dir, 'state.json'),
    sources: [{ provider: 'matrix', account: 'one', sender, protocol: 'matrix' }], async fetch(url, options) {
      assert.equal(url.origin, 'http://127.0.0.1:18018');
      assert.equal(options.headers.Authorization, 'Bearer private');
      assert.equal(options.redirect, 'error');
      if (!url.pathname.endsWith('/sync')) return respond(url, options);
      assert.ok(JSON.parse(url.searchParams.get('filter')).room.timeline.types.includes('m.room.redaction'));
      return Response.json({ next_batch: `sync-${++sync}`, rooms: { join: { [id]: sync === 1 ? { state: { events: [
        { type: 'm.bridge', state_key: 'a', sender, content: { protocol: { id: 'matrix' }, channel: { id: 'room' } } },
      ] } } : { timeline: { events: [{ type: 'm.reaction' }] } } } } });
    } });
  await reader.sync();
  return reader;
}

// @relation(RF-SWT-MESS-014, scope=range_start, role=Test)
test('projects Matrix media and downloads only a visible room event, with bounded bytes', async t => {
  let current = media('m.image'), large = false, downloaded = 0, redirected = false;
  const reader = await fixture(t, url => {
    if (url.pathname.endsWith('/messages')) return Response.json({ chunk: types.map((type, i) => event(`$${i}`, media(type),
      type === 'm.sticker' ? { type } : {})) });
    if (url.pathname.endsWith('/event/%24root')) return Response.json(event(eventId, current));
    assert.equal(url.pathname, '/_matrix/client/v1/media/download/matrix.test/abc');
    downloaded++;
    if (redirected) return Response.redirect('https://not-synapse.test/file');
    return new Response(large ? Buffer.alloc(8 * 1024 * 1024 + 1) : 'fixture', { headers: { 'Content-Type': 'image/png' } });
  });
  const history = await reader.history(id);
  assert.deepEqual(history.messages.map(x => x.media.kind).reverse(), ['image', 'video', 'audio', 'file', 'sticker']);
  assert.ok(!JSON.stringify(history).includes('mxc:'));
  assert.equal(Buffer.from((await reader.media(id, eventId)).data, 'base64').toString(), 'fixture');
  await assert.rejects(reader.media('!unrelated:matrix.test', eventId), { status: 404 });
  for (const invalid of [media('m.image', { file: {} }), media('m.image', { url: 'https://other.test/a' }),
    media('m.image', { url: 'mxc://matrix.test/..' }), media('m.image', { url: 'mxc://../abc' })]) {
    current = invalid;
    await assert.rejects(reader.media(id, eventId), { status: 404 });
  }
  assert.equal(downloaded, 1);
  current = media('m.image'); large = true;
  await assert.rejects(reader.media(id, eventId), { status: 413 });
  redirected = true;
  await assert.rejects(reader.media(id, eventId), { status: 503 });
});

test('limits in-flight media retrievals and releases their slots', async t => {
  const gate = Promise.withResolvers();
  const reader = await fixture(t, async url => {
    if (url.pathname.endsWith('/event/%24root')) return Response.json(event(eventId, media('m.image')));
    await gate.promise;
    return new Response('image');
  });
  const requests = Array.from({ length: 4 }, () => reader.media(id, eventId));
  try { await assert.rejects(reader.media(id, eventId), { status: 503 }); }
  finally { gate.resolve(); await Promise.all(requests); }
  assert.ok((await reader.media(id, eventId)).data);
});
// @relation(RF-SWT-MESS-014, scope=range_end)

// @relation(RF-SWT-MESS-015, scope=range_start, role=Test)
test('projects replies, edits, redactions and exact paginated relations', async t => {
  const body = { msgtype: 'm.text', body: 'root' };
  const edit = event('$edit', { ...body, 'm.relates_to': { rel_type: 'm.replace', event_id: eventId }, 'm.new_content': { ...body, body: 'edited' } });
  const root = event(eventId, body, { unsigned: { 'm.relations': { 'm.replace': edit } } });
  const reply = event('$thread', { ...body, 'm.relates_to': { rel_type: 'm.thread', event_id: eventId, 'm.in_reply_to': { event_id: '$older' }, is_falling_back: false } });
  const redacted = event('$redacted', {}, { unsigned: { redacted_because: {} } });
  const reaction = event('$react', { 'm.relates_to': { rel_type: 'm.annotation', event_id: eventId, key: '👍' } }, { type: 'm.reaction' });
  const reader = await fixture(t, url => {
    if (url.pathname.endsWith('/messages')) return Response.json({ chunk: [redacted, edit, reply, root] });
    if (url.pathname.endsWith('/event/%24older')) return Response.json(event('$older', body));
    if (url.pathname.includes('/event/')) return Response.json(root);
    if (url.pathname.endsWith('/m.thread')) return Response.json({ chunk: [reply, redacted], next_batch: 'next' });
    if (url.pathname.endsWith('/m.annotation')) return Response.json({ chunk: [reaction, reaction, { ...reaction, event_id: '$other', content: { 'm.relates_to': { ...reaction.content['m.relates_to'], event_id: '$wrong' } } }, { ...reaction, event_id: '$removed', unsigned: { redacted_because: {} } }] });
    assert.fail(url.pathname);
  });
  const { messages } = await reader.history(id);
  assert.deepEqual(messages.map(x => x.id), [eventId, '$thread', '$redacted']);
  assert.equal(messages[0].text, 'edited'); assert.equal(messages[0].edited, true);
  assert.equal(messages[1].replyTo, '$older'); assert.equal(messages[1].threadRoot, eventId);
  assert.equal(messages[2].redacted, true);
  assert.equal((await reader.event(id, '$older')).text, 'root');
  assert.deepEqual(await reader.relations(id, eventId, 'reactions'), { items: [{ id: '$react', sender, key: '👍' }], next: null });
  assert.equal((await reader.relations(id, eventId, 'thread')).next, 'next');
  assert.deepEqual((await reader.relations(id, eventId, 'thread', 'next')).items.map(x => x.id), ['$thread']);
  assert.deepEqual(await reader.sync(), { id });
});
// @relation(RF-SWT-MESS-015, scope=range_end)
