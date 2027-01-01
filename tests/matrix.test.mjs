import test from 'node:test';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openMatrixReader } from '../source/matrix.mjs';

test('startup waits for Matrix readiness but never retries rejected or mismatched identities', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mess-startup-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sendUser = '@me:matrix.test';
  const options = { base: 'http://127.0.0.1:18008', token: 'fixture', sendText: true, sendUser,
    stateFile: join(dir, 'state'), outboxFile: join(dir, 'outbox') };
  let waits = 0, calls = 0;
  const reader = await openMatrixReader({ ...options, waitForMatrix: async () => assert.ok(++waits <= 4),
    fetch: async url => {
      assert.ok(url.pathname.endsWith('/whoami'));
      if (++calls <= 2) throw new TypeError('connection refused');
      if (calls <= 4) return new Response(null, { status: calls === 3 ? 503 : 429 });
      return Response.json({ user_id: sendUser });
    } });
  reader.close();
  assert.equal(waits, 4);
  for (const response of [new Response(null, { status: 401 }), new Response(null, { status: 403 }),
    Response.json({ user_id: '@other:matrix.test' })]) {
    await assert.rejects(openMatrixReader({ ...options, fetch: async () => response,
      waitForMatrix: async () => assert.fail('unexpected retry') }), /identity is unverified/);
  }
});

const source = provider => ({ provider, account: 'primary', protocol: provider });
const state = (sender, protocol, title = 'Same title') => [
  { type: 'm.room.name', state_key: '', content: { name: title } },
  { type: 'm.bridge', sender, state_key: 'bridge', content: { protocol: { id: protocol }, channel: { id: 'overlap' } } },
];
const room = events => ({ state: { events } });
const space = { type: 'm.room.create', state_key: '', content: { type: 'm.space' } };
const line = '!line:matrix.test', apple = '!apple:matrix.test', other = '!unknown:matrix.test';

const chatEvent = (event_id, origin_server_ts, type = 'm.room.message', content = { body: 'private' }) =>
  ({ event_id, origin_server_ts, type, content });
const withTimeline = (events, state = [], limited = false) => ({ state: { events: state }, timeline: { events, limited } });

test('conversation activity tracks message time rather than sync time, reactions or edits', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mess-activity-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const base = 1_800_000_000_000;
  const batches = [
    { [line]: withTimeline([chatEvent('$incoming', base + 3000)], state('@line:matrix.test', 'line')),
      [apple]: withTimeline([chatEvent('$earlier', base + 1000)], state('@apple:matrix.test', 'imessage')) },
    { [apple]: withTimeline([{ ...chatEvent('$sent', base + 5000), sender: '@me:matrix.test' }]) },
    { [line]: withTimeline([chatEvent('$reaction', base + 9000, 'm.reaction'),
      chatEvent('$edit', base + 8000, 'm.room.message', { 'm.relates_to': { rel_type: 'm.replace' } }),
      chatEvent('$redaction', base + 7000, 'm.room.redaction'),
      chatEvent('$old', base + 2000), chatEvent('$invalid', Number.MAX_VALUE)]) },
    {},
  ];
  let round = 0;
  const options = { base: 'http://127.0.0.1:18008', token: 'fixture', stateFile: join(dir, 'state'),
    sources: [source('line'), source('imessage')], fetch: async url => {
      assert.ok(url.pathname.endsWith('/sync'));
      return Response.json({ next_batch: `batch-${round}`, rooms: { join: batches[round++] } });
    } };
  const timestamps = reader => Object.fromEntries(reader.list().conversations.map(row => [row.provider, row.timestamp]));
  const reader = await openMatrixReader(options);
  await reader.sync();
  assert.deepEqual(timestamps(reader), { line: base + 3000, imessage: base + 1000 });
  assert.ok(await reader.sync(), 'a newer message invalidates the conversation list');
  assert.deepEqual(timestamps(reader), { line: base + 3000, imessage: base + 5000 });
  await reader.sync();
  const restarted = await openMatrixReader(options);
  await restarted.sync();
  assert.deepEqual(timestamps(restarted), { line: base + 3000, imessage: base + 5000 });
});

test('backfills existing quiet rooms without discarding their sync position', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mess-activity-backfill-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stateFile = join(dir, 'state');
  const options = { base: 'http://127.0.0.1:18008', token: 'fixture', stateFile, sources: [source('line'), source('imessage')] };
  const first = await openMatrixReader({ ...options, fetch: async () => Response.json({ next_batch: 'old-cursor', rooms: { join: {
    [line]: room(state('@line:matrix.test', 'line')), [apple]: room(state('@apple:matrix.test', 'imessage')),
    [other]: room([space]),
  } } }) });
  await first.sync();
  const saved = JSON.parse(await readFile(stateFile, 'utf8'));
  for (const room of Object.values(saved.rooms)) delete room.lastMessageAt;
  await writeFile(stateFile, JSON.stringify(saved));

  let round = 0;
  const historyReads = [];
  const reader = await openMatrixReader({ ...options, fetch: async url => {
    if (url.pathname.endsWith('/sync')) {
      assert.equal(url.searchParams.get('since'), round ? `next-${round}` : 'old-cursor');
      return Response.json({ next_batch: `next-${++round}` });
    }
    assert.equal(url.searchParams.get('dir'), 'b');
    assert.equal(url.searchParams.get('from'), round === 2 ? 'older' : null);
    const id = decodeURIComponent(url.pathname.split('/').at(-2));
    historyReads.push([id, round]);
    if (id === apple && round === 1) return Response.json({ chunk: [], end: 'older' });
    assert.ok(id === line && round === 1 || id === apple && round === 2);
    return Response.json({ chunk: [chatEvent('$existing', id === line ? 1_800_000_001_000 : 1_800_000_002_000)] });
  } });
  await reader.sync();
  assert.equal(reader.list().conversations.find(row => row.id === line).timestamp, 1_800_000_001_000);
  assert.ok(await reader.sync(), 'a timestamp discovered by backfill invalidates the list');
  assert.deepEqual(reader.list().conversations.map(row => [row.provider, row.timestamp]),
    [['imessage', 1_800_000_002_000], ['line', 1_800_000_001_000]]);
  assert.equal(await reader.sync(), null);
  assert.deepEqual(historyReads, [[apple, 1], [line, 1], [apple, 2]]);
});

test('public receipt-only sync moves one reader per scope without changing history', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mess-positions-'));
  t.after(() => rm(dir, { recursive:true, force:true }));
  const me='@me:test', peer='@ken:test', stateFile=join(dir,'state');
  let content = { '$a': { 'm.read': { [me]:{ts:1}, [peer]:{ts:2}, '@linebot:test':{ts:3} },
    'm.read.private': { '@private:test':{ts:4} } } };
  const options={base:'http://127.0.0.1:18008',token:'fixture',stateFile,fetch:async url => {
    if (url.pathname.endsWith('/whoami')) return Response.json({user_id:me});
    assert.deepEqual(JSON.parse(url.searchParams.get('filter')).room.ephemeral.types,['m.receipt']);
    return Response.json({next_batch:'pos',rooms:{join:{[line]:{
      state:{events:[{type:'m.room.member',state_key:peer,content:{membership:'join',displayname:'Ken'}}]},
      ephemeral:{events:[{type:'m.receipt',content}]}}}}});
  }};
  const reader=await openMatrixReader(options);
  await reader.sync();
  const first=reader.list().conversations[0];
  assert.deepEqual(first.receipts,[{reader:peer,name:'Ken',event:'$a',scope:''}]);
  content={'$b':{'m.read':{[peer]:{ts:5}}},'$c':{'m.read':{[peer]:{thread_id:'$root',ts:6}}}};
  assert.ok(await reader.sync());
  const next=reader.list().conversations[0];
  assert.equal(next.historyRevision,first.historyRevision);
  assert.ok(next.receiptRevision>first.receiptRevision);
  assert.deepEqual(next.receipts.map(r=>r.event),['$b','$c']);
  assert.equal(await reader.sync(),null);
  content={'$bad':{'m.read':{[peer]:{thread_id:'invalid'}}}};
  await reader.sync();
  const reopened=await openMatrixReader(options);
  assert.deepEqual(reopened.list().conversations[0].receipts,next.receipts);
  content={'$bad':{'m.read':{[peer]:{ts:'bad'}}}};
  await reopened.sync();
  assert.deepEqual(reopened.list().conversations[0].receipts,next.receipts);
  content={'$d':{'m.read':{[peer]:{ts:8,thread_id:'main'}}}};
  await reopened.sync();
  assert.deepEqual(reopened.list().conversations[0].receipts.map(r=>r.scope),['','$root','main']);
});

test('iMessage metadata may be authored by the peer; only the declared bot is infrastructure', async t => {
  const dir=await mkdtemp(join(tmpdir(),'mess-apple-marker-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const peer='@imessage_contact:test', bot='@apple-service:test';
  const reader=await openMatrixReader({base:'http://127.0.0.1:18008',token:'fixture',stateFile:join(dir,'state'),
    sources:[source('imessage')],fetch:async url=>{
      if (url.pathname.endsWith('/whoami')) return Response.json({user_id:'@me:test'});
      const events=[{type:'m.bridge',state_key:'portal',sender:peer,content:{protocol:{id:'imessage'},
        bridgebot:bot,channel:{id:'direct-message'}}}];
      return Response.json({next_batch:'ok',rooms:{join:{[apple]:{state:{events},ephemeral:{events:[
        {type:'m.receipt',content:{'$outgoing':{'m.read':{[peer]:{ts:12},[bot]:{ts:13}}}}}
      ]}}}}});
    }});
  await reader.sync();
  assert.deepEqual(reader.list().conversations[0].receipts.map(r=>r.reader),[peer]);
});

test('only explicit Read advances both receipts and the synced marker for the exact room event', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mess-receipts-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const writes = [], event = '$first', sendUser = '@me:matrix.test';
  let failure = false;
  const reader = await openMatrixReader({ base:'http://127.0.0.1:18008', token:'fixture', sendText:true, sendUser,
    stateFile:join(dir,'state'), outboxFile:join(dir,'outbox'), fetch:async (url, init) => {
      if (url.pathname.endsWith('/whoami')) return Response.json({user_id:sendUser});
      if (url.pathname.endsWith('/sync')) {
        assert.ok(JSON.parse(url.searchParams.get('filter')).room.account_data.types.includes('m.fully_read'));
        const events = writes.length ? [{type:'m.fully_read', content:{event_id:event}}] : [];
        return Response.json({next_batch:'ok', rooms:{join:{[line]:{account_data:{events}}}}});
      }
      if (url.pathname.includes('/event/')) return Response.json({event_id:event,room_id:line,type:'m.room.message'});
      writes.push([init.method,url.pathname,JSON.parse(init.body)]);
      return Response.json({}, {status:failure ? 503 : 200});
    }});
  t.after(() => reader.close());
  await reader.sync();
  await assert.rejects(reader.markRead(other,event));
  await assert.rejects(reader.markRead(line,'$different'));
  assert.equal(writes.length,0);
  assert.deepEqual(await reader.markRead(line,event),{id:line,event});
  assert.deepEqual(writes,[['POST',`/_matrix/client/v3/rooms/${encodeURIComponent(line)}/read_markers`,
    {'m.read':event,'m.read.private':event,'m.fully_read':event}]]);
  await reader.sync();
  assert.equal(reader.list().conversations[0].readEvent,event);
  failure = true;
  await assert.rejects(reader.markRead(line,event));
  assert.equal(writes.length,2);
});

test('SMS service comes from bridge metadata, not the title or routing provider', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mess-sms-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const reader = await openMatrixReader({ base: 'http://127.0.0.1:18008', token: 'fixture',
    stateFile: join(dir, 'state'), sources: [source('imessage')], fetch: async () => Response.json({
      next_batch: 'first', rooms: { join: {
        [apple]: room(state('@apple:matrix.test', 'imessage-sms', 'A (iMessage)')),
        [other]: room(state('@unknown:matrix.test', 'other', 'B (iMessage)')),
      } },
    }) });
  await reader.sync();
  assert.deepEqual(reader.list().conversations.map(r => [r.id, r.provider, r.service]),
    [[apple, 'matrix', 'sms'], [other, 'matrix', undefined]]);
});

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
  await assert.rejects(reader.markRead(line,'$first'),{status:403});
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
