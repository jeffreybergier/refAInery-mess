import test from 'node:test';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openMatrixReader } from '../source/matrix.mjs';

const id = '!room:matrix.test', eventId = '$root', sender = '@a:matrix.test';
const event = (event_id, content, extra = {}) => ({ type: 'm.room.message', event_id, sender, origin_server_ts: 42, content, ...extra });
const types = ['m.image', 'm.video', 'm.audio', 'm.file', 'm.sticker'];
const media = (msgtype, extra = {}) => ({ msgtype, body: 'attachment', url: 'mxc://matrix.test/abc', ...extra });
async function fixture(t, respond, account) {
  const dir = await mkdtemp(join(tmpdir(), 'rich-mess-'));
  t.after(() => rm(dir, { force: true, recursive: true }));
  let sync = 0;
  const displayFile = join(dir, 'display.sqlite');
  const reader = await openMatrixReader({ base: 'http://127.0.0.1:18018', token: 'private', stateFile: join(dir, 'state.json'), displayFile,
    sources: [{ provider: 'matrix', account: 'one', sender, protocol: 'matrix' }], async fetch(url, options) {
      assert.equal(url.origin, 'http://127.0.0.1:18018');
      assert.equal(options.headers.Authorization, 'Bearer private');
      assert.equal(options.redirect, 'error');
      if (url.pathname.endsWith('/whoami')) return Response.json({ user_id: account });
      if (!url.pathname.endsWith('/sync')) return respond(url, options);
      assert.ok(JSON.parse(url.searchParams.get('filter')).room.timeline.types.includes('m.room.redaction'));
      return Response.json({ next_batch: `sync-${++sync}`, rooms: { join: { [id]: sync === 1 ? { state: { events: [
        { type: 'm.bridge', state_key: 'a', sender, content: { protocol: { id: 'matrix' }, channel: { id: 'room' } } },
      ] } } : { timeline: { events: [{ type: 'm.reaction' }] } } } } });
    } });
  await reader.sync();
  t.after(() => reader.close());
  return reader;
}

test('read-only accounts identify their own photos and preserve captions', async t => {
  const reader = await fixture(t, url => {
    return Response.json(event(eventId, media('m.image', { filename: 'cat.png', body: 'Our cat' })));
  }, sender);
  const photo = await reader.event(id, eventId);
  assert.equal(photo.fromMe, true);
  assert.equal(photo.text, 'Our cat');
  assert.equal(photo.media.name, 'cat.png');
});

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

test('projects ordered inline emoji and resolves only the indexed Matrix image from the event', async t => {
  const image = '<img data-mx-emoticon src="mxc://matrix.test/abc" alt="&lt;Bear&gt;" />';
  const content = { msgtype: 'm.text', body: 'A & <Bear> B <Bear>', format: 'org.matrix.custom.html',
    formatted_body: `A &amp; ${image} B ${image}` };
  let current = event(eventId, content), downloads = 0;
  const reader = await fixture(t, url => {
    if (url.pathname.endsWith('/event/%24root')) return Response.json(current);
    assert.equal(url.pathname, '/_matrix/client/v1/media/download/matrix.test/abc');
    downloads++;
    return new Response('fixture', { headers: { 'Content-Type': 'image/png' } });
  });
  assert.deepEqual((await reader.event(id, eventId)).parts, [
    { text: 'A & ' }, { emoji: '<Bear>', available: true }, { text: ' B ' }, { emoji: '<Bear>', available: true },
  ]);
  assert.equal((await reader.media(id, eventId, 3)).kind, 'sticker');
  await assert.rejects(reader.media(id, eventId, 2), { status: 404 });
  await assert.rejects(reader.media(id, eventId, 100), { status: 400 });
  await assert.rejects(reader.media('!unrelated:matrix.test', eventId, 1), { status: 404 });
  current = event(eventId, { ...content, formatted_body: image.replace('mxc://matrix.test/abc', 'https://external.test/a') });
  assert.deepEqual((await reader.event(id, eventId)).parts, [{ emoji: '<Bear>', available: false }]);
  await assert.rejects(reader.media(id, eventId, 0), { status: 404 });
  current = event(eventId, { ...content, formatted_body: `<script>${image}</script>` });
  assert.equal((await reader.event(id, eventId)).parts, undefined);
  current = event(eventId, content, { unsigned: { redacted_because: {} } });
  await assert.rejects(reader.media(id, eventId, 1), { status: 404 });
  assert.equal(downloads, 1);
});

test('display renditions coalesce downloads, recheck the event on hits, and leave original reads intact', async t => {
  let downloads = 0, current = media('m.image');
  const original = execFileSync('magick', ['-size','1600x800','xc:red','JPEG:-']);
  const reader = await fixture(t, url => {
    if (url.pathname.endsWith('/event/%24root')) return Response.json(event(eventId, current));
    downloads++;
    return new Response(original, {headers:{'Content-Type':'image/jpeg'}});
  });
  const read = () => reader.media(id,eventId,undefined,'helm-v1');
  const [a,b] = await Promise.all([read(),read()]);
  assert.equal(downloads,1);
  assert.equal(a.mime,'image/jpeg');
  assert.notEqual(a.data,original.toString('base64'));
  assert.deepEqual(a,b);
  assert.deepEqual(await read(),a);
  assert.equal(downloads,1);
  assert.equal((await reader.media(id,eventId)).data,original.toString('base64'));
  await assert.rejects(reader.media(id,eventId,undefined,'future'),{status:400});
  current = media('m.file');
  await assert.rejects(read(),{status:400});
  current = {};
  await assert.rejects(read(),{status:404});
  assert.equal(downloads,2);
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
