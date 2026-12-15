import test from 'node:test';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openMatrixReader } from '../source/matrix.mjs';

const source = (provider, bot) => ({ provider, account: 'primary', sender: `@${bot}:matrix.test`, protocol: provider });
const state = (sender, protocol, title = 'Same title') => [
  { type: 'm.room.name', state_key: '', content: { name: title } },
  { type: 'm.bridge', sender, state_key: 'bridge', content: { protocol: { id: protocol }, channel: { id: 'overlap' } } },
];
const room = events => ({ state: { events } });
const line = '!line:matrix.test', apple = '!apple:matrix.test', other = '!unknown:matrix.test';

test('read-only sync invalidates only visible rooms and does not expose event data', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mess-live-sync-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let n = 0;
  const timeline = { timeline: { events: [{ type: 'm.room.message', content: { body: 'private' } }] } };
  const reader = await openMatrixReader({ base: 'http://127.0.0.1:18008', token: 'fixture', stateFile: join(dir, 'state.json'),
    sources: [source('line', 'linebot')], fetch: async url => {
      assert.ok(JSON.parse(url.searchParams.get('filter')).room.timeline.types.includes('m.room.message'));
      const join = [{ [line]: room(state('@linebot:matrix.test', 'line')), [other]: room([]) },
        { [other]: timeline }, { [line]: timeline }, {}][n++];
      return Response.json({ next_batch: `batch-${n}`, rooms: { join } });
    } });
  assert.deepEqual(await reader.sync(), {});
  assert.equal(reader.list().conversations[0].sendText, false);
  assert.equal(await reader.sync(), null);
  assert.deepEqual(await reader.sync(), { id: line });
  assert.equal(await reader.sync(), null);
});

test('Matrix discovery, restart, attribution, leave and paginated read-only history', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mess-matrix-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const calls = [];
  const options = { base: 'http://127.0.0.1:18008', token: 'fixture', stateFile: join(dir, 'state.json'),
    sources: [source('line', 'linebot'), source('imessage', 'applebot')],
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
  assert.deepEqual(first.conversations.map(x => [x.id, x.provider, x.account]), [[apple, 'imessage', 'primary'], [line, 'line', 'primary']]);
  await assert.rejects(reader.history(other), { status: 404 });
  const history = await reader.history(line);
  assert.deepEqual(history.messages.map(message => [message.id, message.text]), [['$encrypted', '[Encrypted message]'], ['$same', '<img src=x>']]);
  assert.equal(history.next, 'older');
  assert.equal(history.coverage, 'partial');
  await reader.history(line, 'older');
  assert.equal(calls.at(-1).searchParams.get('from'), 'older');
  reader = await openMatrixReader(options);
  assert.equal(reader.list().conversations.length, 2);
  await reader.sync();
  assert.equal(calls.at(-1).searchParams.get('since'), 'first');
  assert.deepEqual(reader.list().conversations.map(x => x.title), ['New name']);
  await assert.rejects(reader.history(apple), { status: 404 });
});

test('incremental sync accepts omitted rooms and only joins invitations from configured bridges', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mess-invites-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let round = 0;
  const joined = [];
  const reader = await openMatrixReader({ base: 'http://127.0.0.1:18008', token: 'fixture', stateFile: join(dir, 'state.json'),
    sources: [{ ...source('line', 'linebot'), invitePrefix: '@line_' }], fetch: async (url, options) => {
      if (options.method === 'POST') { joined.push(decodeURIComponent(url.pathname.split('/').at(-1))); return Response.json({ room_id: line }); }
      if (++round > 1) return Response.json({ next_batch: 'empty-response' });
      const invite = sender => ({ invite_state: { events: [{ type: 'm.room.member', sender,
        state_key: '@reader:matrix.test', content: { membership: 'invite' } }] } });
      return Response.json({ next_batch: 'first', rooms: { invite: {
        [line]: invite('@line_ghost:matrix.test'), [apple]: invite('@line_ghost:untrusted.test'), [other]: invite('@untrusted:matrix.test'),
      } } });
    } });
  await reader.sync();
  assert.deepEqual(joined, [line]);
  await reader.sync();
  assert.equal(reader.list().stale, false);
  assert.deepEqual(joined, [line]);
});

test('reserved bridge puppets require a separate send opt-in and exact status sender', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mess-puppet-state-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const bot = '@applebot:matrix.test', puppet = '@apple_person:matrix.test', user = '@reader:matrix.test';
  const events = (sender, bridgebot, protocol = 'imessage') => {
    const result = state(sender, protocol);
    result[1].content.bridgebot = bridgebot;
    return result;
  };
  const appleSource = { ...source('imessage', 'applebot'), invitePrefix: '@apple_', sendText: true };
  let writes = 0, receiptSender;
  const options = { base: 'http://127.0.0.1:18008', token: 'fixture', sendUser: user,
    stateFile: join(dir, 'state.json'), outboxFile: join(dir, 'send.db'), fetch: async (url, request) => {
      if (request.method === 'PUT') {
        assert.equal(decodeURIComponent(url.pathname.split('/')[5]), apple);
        writes++;
        return Response.json({ event_id: '$sent' });
      }
      assert.equal(request.method, 'GET');
      if (url.pathname.endsWith('/account/whoami')) return Response.json({ user_id: user });
      if (receiptSender) return Response.json({ next_batch: `receipt-${receiptSender}`, rooms: { join: {
        [apple]: { timeline: { events: [{ type: 'com.beeper.message_send_status', sender: receiptSender,
          content: { status: 'SUCCESS', 'm.relates_to': { rel_type: 'm.reference', event_id: '$sent' } } }] } },
      } } });
      assert.equal(url.searchParams.has('since'), false);
      return Response.json({ next_batch: 'first', rooms: { join: {
        [apple]: room(events(puppet, bot)),
        '!bot:matrix.test': room(state(bot, 'imessage')),
        '!forged:matrix.test': room(events('@untrusted:matrix.test', bot)),
        '!remote:matrix.test': room(events('@apple_person:untrusted.test', bot)),
        '!wrong-bot:matrix.test': room(events(puppet, '@anotherbot:matrix.test')),
        '!wrong-protocol:matrix.test': room(events(puppet, bot, 'other')),
      } } });
    } };
  const before = await openMatrixReader({ ...options, sources: [appleSource] });
  try {
    await before.sync();
    assert.deepEqual(before.list().conversations.map(x => x.id), ['!bot:matrix.test']);
  } finally { before.close(); }
  const reader = await openMatrixReader({ ...options, sources: [{ ...appleSource, acceptPuppetBridgeEvents: true }] });
  const intent = { id: apple, provider: 'imessage', account: 'primary',
    operationId: `${Date.now()}-${randomUUID()}`, text: 'fixture text' };
  try {
    await reader.sync();
    assert.deepEqual(reader.list().conversations.map(x => [x.id, x.sendText]), [[apple, false], ['!bot:matrix.test', true]]);
    await assert.rejects(reader.send(intent), { status: 403 });
  } finally { reader.close(); }
  assert.equal(writes, 0);
  const enabled = await openMatrixReader({ ...options,
    sources: [{ ...appleSource, acceptPuppetBridgeEvents: true, sendPuppetText: true }] });
  t.after(() => enabled.close());
  await enabled.sync();
  assert.deepEqual(enabled.list().conversations.map(x => [x.id, x.sendText]), [[apple, true], ['!bot:matrix.test', true]]);
  assert.equal((await enabled.send(intent)).status, 'matrix-accepted');
  receiptSender = '@apple_other:matrix.test';
  await enabled.sync();
  assert.equal(enabled.sendStatus(intent.operationId).status, 'matrix-accepted');
  receiptSender = puppet;
  await enabled.sync();
  assert.equal(enabled.sendStatus(intent.operationId).status, 'provider-accepted');
  assert.equal((await enabled.send(intent)).status, 'provider-accepted');
  assert.equal(writes, 1);
});

test('sending uses exact verified Matrix identity and room; encryption and room power disable it', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mess-text-send-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const writes = [];
  const user = '@reader:matrix.test';
  const reader = await openMatrixReader({ base: 'http://127.0.0.1:18008', token: 'fixture', sendUser: user,
    stateFile: join(dir, 'state.json'), outboxFile: join(dir, 'send.db'),
    sources: [{ ...source('line', 'linebot'), sendText: true }], fetch: async (url, options) => {
      if (url.pathname.endsWith('/account/whoami')) return Response.json({ user_id: user });
      if (options.method === 'PUT') {
        writes.push([url.pathname, JSON.parse(options.body)]);
        return Response.json({ event_id: '$sent' });
      }
      return Response.json({ next_batch: 'first', rooms: { join: {
        [line]: room(state('@linebot:matrix.test', 'line')),
        [apple]: room([...state('@linebot:matrix.test', 'line'), { type: 'm.room.encryption', state_key: '', content: {} }]),
        [other]: room([...state('@linebot:matrix.test', 'line'), { type: 'm.room.power_levels', state_key: '', content: { events_default: 50 } }]),
      } } });
    } });
  t.after(() => reader.close());
  await reader.sync();
  assert.equal(reader.list().conversations.find(row => row.id === line).sendText, true);
  const id = () => `${Date.now()}-${randomUUID()}`;
  const operationId = id(), text = 'line one\n二行目 👍';
  const intent = { text, provider: 'line', account: 'primary' };
  const result = await reader.send({ ...intent, operationId, id: line });
  assert.equal(result.status, 'matrix-accepted');
  await assert.rejects(reader.send({ ...intent, operationId: id(), id: apple }), { status: 403 });
  await assert.rejects(reader.send({ ...intent, operationId: id(), id: other }), { status: 403 });
  assert.deepEqual(writes, [[`/_matrix/client/v3/rooms/${encodeURIComponent(line)}/send/m.room.message/${operationId}`, { msgtype: 'm.text', body: text }]]);
});
