import test from 'node:test';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openMatrixReader } from '../source/matrix.mjs';

const source = provider => ({ provider, account: 'primary', protocol: provider });
const state = (sender, protocol, title = 'Same title') => [
  { type: 'm.room.name', state_key: '', content: { name: title } },
  { type: 'm.bridge', sender, state_key: 'bridge', content: { protocol: { id: protocol }, channel: { id: 'overlap' } } },
];
const room = events => ({ state: { events } });
const space = { type: 'm.room.create', state_key: '', content: { type: 'm.space' } };
const line = '!line:matrix.test', apple = '!apple:matrix.test', other = '!unknown:matrix.test';

test('read-only sync invalidates only visible rooms and does not expose event data', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mess-live-sync-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let n = 0;
  const timeline = { timeline: { events: [{ type: 'm.room.message', content: { body: 'private' } }] } };
  const reader = await openMatrixReader({ base: 'http://127.0.0.1:18008', token: 'fixture', stateFile: join(dir, 'state.json'),
    sources: [source('line')], fetch: async url => {
      assert.ok(JSON.parse(url.searchParams.get('filter')).room.timeline.types.includes('m.room.message'));
      const join = [{ [line]: room(state('@linebot:matrix.test', 'line')), [other]: room([space]) },
        { [other]: timeline }, { [line]: timeline }, {}][n++];
      return Response.json({ next_batch: `batch-${n}`, rooms: { join } });
    } });
  assert.deepEqual(await reader.sync(), {});
  assert.equal(reader.list().conversations[0].sendText, false);
  assert.equal(await reader.sync(), null);
  const original = reader.list().conversations[0].historyRevision;
  assert.deepEqual(await reader.sync(), { id: line });
  const revision = reader.list().conversations[0].historyRevision;
  assert.ok(Number.isSafeInteger(revision) && revision > original);
  assert.equal(await reader.sync(), null);
  assert.equal(reader.list().conversations[0].historyRevision, revision);
  assert.doesNotMatch(JSON.stringify(reader.list()), /private/);
  const reopened = await openMatrixReader({ base: 'http://127.0.0.1:18008', token: 'fixture',
    stateFile: join(dir, 'state.json'), sources: [source('line')] });
  assert.equal(reopened.list().conversations[0].historyRevision, revision);
});

test('Matrix discovery, restart, attribution, leave and paginated read-only history', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mess-matrix-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const calls = [];
  const options = { base: 'http://127.0.0.1:18008', token: 'fixture', stateFile: join(dir, 'state.json'),
    sources: [source('line'), source('imessage')],
    fetch: async (url, options) => {
      calls.push(url);
      assert.equal(options.headers.Authorization, 'Bearer fixture');
      assert.equal(options.method, 'GET');
      let result;
      if (url.pathname.endsWith('/sync')) {
        result = url.searchParams.has('since') ? { next_batch: 'next', rooms: { leave: { [apple]: {} },
          join: { [line]: { timeline: { events: [{ type: 'm.room.name', state_key: '', content: { name: 'New name' } }] } } } } } :
          { next_batch: 'first', rooms: { join: {
            [line]: room(state('@linebot:matrix.test', 'line')), [apple]: room(state('@applebot:matrix.test', 'imessage')),
            [other]: room(state('@untrusted:matrix.test', 'line')), '!bot:matrix.test': room([]),
            '!space:matrix.test': room([...state('@linebot:matrix.test', 'line'),
              { type: 'm.room.create', state_key: '', content: { type: 'm.space' } }]),
            '!ambiguous:matrix.test': room([...state('@linebot:matrix.test', 'line'),
              { ...state('@applebot:matrix.test', 'imessage')[1], state_key: 'second' }]),
          } } };
      } else {
        const msg = { type: 'm.room.message', event_id: '$same', sender: '@linebot:matrix.test', origin_server_ts: 42,
          content: { body: '<img src=x>', formatted_body: '<img src=x>', msgtype: 'm.text' } };
        result = { chunk: [msg, msg, { type: 'm.room.encrypted', event_id: '$encrypted', sender: '@a:matrix.test', origin_server_ts: 40 }], end: 'older' };
      }
      return Response.json(result);
    } };
  let reader = await openMatrixReader(options);
  assert.throws(() => reader.list(), /unavailable/i);
  await reader.sync();
  const first = reader.list();
  assert.deepEqual(first.conversations.map(x => [x.id, x.provider, x.account]), [
    ['!ambiguous:matrix.test', 'matrix', 'primary'], [apple, 'imessage', 'primary'], ['!bot:matrix.test', 'matrix', 'primary'],
    [line, 'line', 'primary'], [other, 'line', 'primary'],
  ]);
  await assert.rejects(reader.history('!space:matrix.test'), { status: 404 });
  const history = await reader.history(line);
  assert.deepEqual(history.messages.map(message => [message.id, message.text]), [['$encrypted', '[Encrypted message]'], ['$same', '<img src=x>']]);
  assert.equal(history.next, 'older');
  assert.equal(history.coverage, 'partial');
  await reader.history(line, 'older');
  assert.equal(calls.at(-1).searchParams.get('from'), 'older');
  reader = await openMatrixReader(options);
  assert.equal(reader.list().conversations.length, 5);
  await reader.sync();
  assert.equal(calls.at(-1).searchParams.get('since'), 'first');
  assert.equal(reader.list().conversations.find(x => x.id === line).title, 'New name');
  await assert.rejects(reader.history(apple), { status: 404 });
});

test('joins any invitation, retries a rate limit, and ignores knocks and withdrawn invites', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mess-invites-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let round = 0;
  const joined = [];
  const reader = await openMatrixReader({ base: 'http://127.0.0.1:18008', token: 'fixture', stateFile: join(dir, 'state.json'),
    sources: [], fetch: async (url, options) => {
      if (url.pathname.endsWith('/whoami')) return Response.json({ user_id: '@reader:matrix.test' });
      if (options.method === 'POST') {
        const id = decodeURIComponent(url.pathname.split('/').at(-1));
        joined.push(id);
        return round === 1 && id !== line ? Response.json({}, { status: 429 }) : Response.json({ room_id: id });
      }
      if (++round === 2) return Response.json({ next_batch: 'next', rooms: { join: { [line]: room([]) }, leave: { [other]: {} } } });
      if (round > 2) return Response.json({ next_batch: 'empty-response' });
      const invite = sender => ({ invite_state: { events: [{ type: 'm.room.member', sender,
        state_key: '@reader:matrix.test', content: { membership: 'invite' } }] } });
      return Response.json({ next_batch: 'first', rooms: { invite: {
        [line]: invite('@line_ghost:matrix.test'), [apple]: {}, [other]: invite('@untrusted:matrix.test'),
      }, knock: { '!knock:matrix.test': {} } } });
    } });
  await reader.sync();
  assert.deepEqual(joined, [line, apple, other]);
  await reader.sync();
  await reader.sync();
  assert.equal(reader.list().stale, false);
  assert.deepEqual(reader.list().conversations.map(x => [x.id, x.provider]), [[line, 'matrix']]);
  assert.deepEqual(joined, [line, apple, other, apple]);
});

test('sending uses the selected joined Matrix room regardless of label, and Synapse enforces permissions', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mess-text-send-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const writes = [];
  const user = '@reader:matrix.test';
  const reader = await openMatrixReader({ base: 'http://127.0.0.1:18008', token: 'fixture', sendUser: user, sendText: true,
    stateFile: join(dir, 'state.json'), outboxFile: join(dir, 'send.db'),
    sources: [source('line')], fetch: async (url, options) => {
      if (url.pathname.endsWith('/account/whoami')) return Response.json({ user_id: user });
      if (url.pathname.endsWith('/messages')) return Response.json({
        state: [user, '@other:test'].map(state_key => ({ type: 'm.room.member', state_key, content: { displayname: 'Same' } })),
        chunk: [user, '@other:test'].map((sender, i) => ({ sender, event_id: `$msg${i}`, type: 'm.room.message',
          origin_server_ts: 123 + i, content: { msgtype: 'm.text', body: 'hi' } })) });
      if (options.method === 'PUT') {
        writes.push([url.pathname, JSON.parse(options.body)]);
        if (decodeURIComponent(url.pathname).includes(other)) return Response.json({}, { status: 403 });
        return Response.json({ event_id: '$sent' });
      }
      return Response.json({ next_batch: 'first', rooms: { join: {
        [line]: room([]),
        [apple]: room([{ type: 'm.room.encryption', state_key: '', content: {} }]),
        [other]: room(state('@somebody:matrix.test', 'line')),
      } } });
    } });
  t.after(() => reader.close());
  await reader.sync();
  assert.equal(reader.list().conversations.find(row => row.id === line).sendText, true);
  const id = () => `${Date.now()}-${randomUUID()}`;
  assert.deepEqual((await reader.history(line)).messages.map(m => [m.sender, m.fromMe]), [['Same', false], ['Same', true]]);
  const operationId = id(), text = 'line one\n二行目 👍';
  const intent = { text, provider: 'matrix', account: 'primary' };
  const result = await reader.send({ ...intent, operationId, id: line });
  assert.equal(result.status, 'matrix-accepted');
  await assert.rejects(reader.send({ ...intent, operationId: id(), id: apple }), { status: 403 });
  await assert.rejects(reader.send({ ...intent, operationId: id(), id: '!unjoined:matrix.test' }), { status: 403 });
  const rejected = id();
  assert.equal((await reader.send({ ...intent, operationId: rejected, id: other })).status, 'failed');
  assert.deepEqual(writes, [[`/_matrix/client/v3/rooms/${encodeURIComponent(line)}/send/m.room.message/${operationId}`, { msgtype: 'm.text', body: text }],
    [`/_matrix/client/v3/rooms/${encodeURIComponent(other)}/send/m.room.message/${rejected}`, { msgtype: 'm.text', body: text }]]);
});
