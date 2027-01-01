import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openLinePacks, artworkPayload, validateArtwork } from '../source/line-packs.mjs';
import { openMatrixReader } from '../source/matrix.mjs';

const room = '!private:matrix.test', url = 'https://store.line.me/emojishop/product/abcd1234';
const user = '@user:matrix.test', bot = '@linebot:matrix.test';
const meta = { display_name: 'Bears', usage: ['emoticon'], 'fi.mau.bridged_pack': { network: 'line', url } };

test('imports only owned packs, saves a private state receipt and resolves only known Matrix assets', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mess-packs-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let imported = 0, visibility = 'invite';
  const args = { file: join(dir, 'packs.json'), scope: 'session', user, bot,
    async bridge(action, pack) {
      if (action === 'list') return [meta, { ...meta, 'fi.mau.bridged_pack': { network: 'line', url: 'https://other.test/asset' } }];
      assert.equal(action, 'import'); assert.equal(pack, url); imported++;
      return { room_id: room, state_keys: ['line_abcd1234'] };
    },
    async query(path) {
      if (path.endsWith('/joined_members')) return { joined: { [user]: {}, [bot]: {} } };
      assert.ok(path.startsWith(`/rooms/${encodeURIComponent(room)}/state/`));
      if (path.endsWith('/m.room.join_rules/')) return { join_rule: visibility };
      if (path.endsWith('/m.room.create/')) return { type: 'm.space' };
      assert.ok(path.endsWith('/m.room.image_pack/line_abcd1234'));
      return { pack: meta, images: { bear: { url: 'mxc://matrix.test/bear', body: '<bear>' }, invalid: { url: 'https://other.test/file' } } };
    },
  };
  const packs = await openLinePacks(args);
  const { packs: owned } = await packs.list();
  assert.deepEqual(owned, [{ id: 'emoji-abcd1234', name: 'Bears', kind: 'emoji', imported: false }]);
  await assert.rejects(packs.import('emoji-unknown'), { status: 404 });
  await packs.import(owned[0].id);
  await packs.import(owned[0].id);
  assert.equal(imported, 1);
  const reopened = await openLinePacks(args);
  assert.deepEqual((await reopened.assets(owned[0].id)).assets, [{ id: 'bear', name: '<bear>' }]);
  assert.equal((await reopened.resolve(owned[0].id, 'bear', 'emoji')).url, 'mxc://matrix.test/bear');
  await assert.rejects(reopened.resolve(owned[0].id, 'bear', 'sticker'), { status: 400 });
  await assert.rejects(reopened.resolve(owned[0].id, 'invalid'), { status: 404 });
  visibility = 'public';
  await assert.rejects(reopened.assets(owned[0].id), { status: 403 });
});

test('background provisioning resumes an uncertain import and discovers both pack kinds', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mess-pack-auto-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sticker = { ...meta, usage: ['sticker'], 'fi.mau.bridged_pack': { network: 'line', url: 'https://store.line.me/stickershop/product/12' } };
  const path = `/rooms/${encodeURIComponent(room)}/state`;
  const images = { bear: { url: 'mxc://matrix.test/bear' } };
  let now = 1000, inventory = [sticker], state = [], attempted = [];
  const options = { file: join(dir, 'packs.json'), scope: 'account', user, bot, now: () => now, spaces: () => [room],
    async bridge(action, url) {
      if (action === 'list') return inventory;
      attempted.push(url);
      const pack = url.endsWith('/12') ? sticker : meta, state_key = url.endsWith('/12') ? 'line_12' : 'line_abcd1234';
      state.push({ type: 'm.room.image_pack', sender: bot, state_key, content: { pack, images } });
      if (pack === sticker) throw new Error('response lost after the bridge wrote state');
      return { room_id: room, state_keys: [state_key] };
    },
    async query(route) {
      if (route.endsWith('/joined_members')) return { joined: { [user]: {}, [bot]: {} } };
      if (route.endsWith('/m.room.create/')) return { type: 'm.space' };
      if (route.endsWith('/m.room.join_rules/')) return { join_rule: 'invite' };
      if (route === path) return state;
      return state.find(event => route.endsWith('/' + event.state_key))?.content;
    },
  };
  let packs = await openLinePacks(options);
  await packs.provision();
  assert.deepEqual((await packs.list()).packs.map(p => p.imported), [false]);
  now += 600_000;
  inventory = [sticker, meta];
  packs = await openLinePacks(options);
  await packs.provision();
  await packs.provision();
  assert.deepEqual((await packs.list()).packs.map(p => [p.id, p.imported]).sort(),
    [['emoji-abcd1234', true], ['sticker-12', true]]);
  assert.deepEqual(attempted.sort(), [url, sticker['fi.mau.bridged_pack'].url].sort());
  assert.deepEqual((await packs.assets('emoji-abcd1234')).assets.map(p => p.id), ['bear']);
});

test('automatic import refuses to write into a non-private bridge destination', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mess-pack-destination-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let now = 1000, isPrivate = false, writes = 0;
  const packs = await openLinePacks({ file: join(dir, 'packs.json'), scope: 'account', user, bot, verifyLogin: true, now: () => now,
    async bridge(action, pack, login) {
      if (action === 'whoami') return { bridge_bot: bot, logins: [{ id: 'exact-login', space_room: room }] };
      assert.equal(login, 'exact-login');
      if (action === 'list') return [meta];
      writes++;
      return { room_id: room, state_keys: ['line_abcd1234'] };
    },
    async query(path) {
      if (path.endsWith('/joined_members')) return { joined: { [user]: {}, [bot]: {} } };
      if (path.endsWith('/m.room.create/')) return { type: 'm.space' };
      if (path.endsWith('/m.room.join_rules/')) return { join_rule: isPrivate ? 'invite' : 'public' };
      if (path.endsWith('/state')) return [];
      return { pack: meta, images: { bear: { url: 'mxc://matrix.test/bear' } } };
    },
  });
  assert.equal(await packs.provision(), false);
  assert.equal(writes, 0);
  assert.equal(packs.catalog().packs[0].imported, false);
  isPrivate = true;
  now += 10_000;
  assert.equal(await packs.provision(), true);
  assert.equal(writes, 1);
});

test('rich send keeps text in order and only emits HTML escaped assets from the pack resolver', async () => {
  const asset = { pack: 'emoji-abcd1234', asset: 'bear' };
  const resolve = async (pack, id, kind) => {
    assert.deepEqual([pack, id, kind], ['emoji-abcd1234', 'bear', 'emoji']);
    return { name: '<bear>', url: 'mxc://matrix.test/bear' };
  };
  const artwork = validateArtwork([{ ...asset, at: 1 }], '< &\nB');
  const payload = await artworkPayload('< &\nB', artwork, resolve);
  assert.equal(payload.type, 'm.room.message');
  assert.equal(payload.content.body, '<<bear> &\nB');
  assert.equal(payload.content.formatted_body, '&lt;<img data-mx-emoticon src="mxc://matrix.test/bear" alt="&lt;bear&gt;" /> &amp;<br>B');
  assert.throws(() => validateArtwork([{ ...asset, at: 1 }], '🐻'), { status: 400 });
  assert.throws(() => validateArtwork([{ ...asset, at: 0, url: 'https://bad.test/a' }], 'A'), { status: 400 });
  const sticker = await artworkPayload('', validateArtwork([{ pack: 'sticker-123', asset: 'bear' }], ''), async () =>
    ({ name: 'Bear', url: 'mxc://matrix.test/bear' }));
  assert.equal(sticker.type, 'm.sticker');
  assert.equal(sticker.content.url, 'mxc://matrix.test/bear');
});

test('only a verified LINE portal treats the login ghost as self across all message reads', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mess-line-owner-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const line = '!line:test', fake = '!fake:test', apple = '!apple:test';
  const ghost = '@line__a__b-1=2f=3d:matrix.test';
  const portal = (sender, protocol = 'line') => ({ state: { events: [{ type: 'm.bridge', state_key: 'bridge', sender,
    content: { protocol: { id: protocol }, channel: { id: 'target' } } }] } });
  const senders = [ghost, '@line_other:matrix.test', user, ghost.replace('matrix.test', 'other.test')];
  const chunk = senders.map((sender, i) => ({ type: 'm.room.message', event_id: `$msg${i}`, sender, origin_server_ts: 1,
    content: { msgtype: 'm.text', body: 'hello', 'm.relates_to': { rel_type: 'm.thread', event_id: '$root' } } }));
  const reader = await openMatrixReader({ base: 'http://127.0.0.1:18000', token: 'private', sendUser: user, sendText: true,
    stateFile: join(dir, 'state.json'), outboxFile: join(dir, 'outbox.db'), packsFile: join(dir, 'packs.json'),
    linePacks: { bot }, sources: [{ provider: 'line', account: 'primary', protocol: 'line' }],
    packBridge: async action => action === 'whoami' ? { bridge_bot: bot, logins: [{ id: 'A_b-1/=' }] } : [],
    async fetch(url) {
      const path = decodeURIComponent(url.pathname);
      if (path.endsWith('/whoami')) return Response.json({ user_id: user });
      if (path.endsWith('/sync')) return Response.json({ next_batch: '1', rooms: { join: {
        [line]: {...portal(bot),ephemeral:{events:[{type:'m.receipt',content:{'$msg0':{'m.read':{
          [ghost]:{},[bot]:{},[user]:{},[senders[1]]:{} }}}}]}}, [fake]: portal(user), [apple]: portal(bot, 'imessage') } } });
      if (path.endsWith('/event/$msg0')) return Response.json(chunk[0]);
      return Response.json({ chunk, state: senders.map(state_key => ({ type: 'm.room.member', state_key, content: { displayname: 'Same' } })) });
    },
  });
  t.after(() => reader.close());
  await reader.sync();
  assert.equal((await reader.event(line, '$msg0')).fromMe, false);
  const revision = id => reader.list().conversations.find(c => c.id === id).historyRevision;
  const before = revision(line), unrelated = revision(fake);
  const positions = () => reader.list().conversations.find(c => c.id === line).receipts;
  assert.equal(positions(),undefined,'unverified identity cannot certify an empty snapshot');
  await reader.provisionPacks();
  assert.equal((await reader.event(line, '$msg0')).fromMe, true);
  await reader.sync();
  const after = revision(line);
  assert.deepEqual(positions().map(r=>r.reader),[senders[1]]);
  assert.ok(after > before);
  assert.equal(revision(fake), unrelated);
  await reader.sync();
  assert.equal(revision(line), after);
  for (const id of [line, fake, apple]) {
    const expected = [id === line, false, true, false];
    const history = await reader.history(id, undefined, { format: 'doc-v1' });
    assert.deepEqual(history.messages.reverse().map(m => m.fromMe), expected);
    assert.deepEqual((await reader.relations(id, '$root', 'thread')).items.map(m => m.fromMe), expected);
  }
});

test('Matrix sends native LINE artwork or standalone iMessage images, never to a LINE lookalike', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mess-artwork-send-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const line = '!line:matrix.test', fake = '!fake:matrix.test';
  const sticker = { display_name: 'Stamps', usage: ['sticker'], 'fi.mau.bridged_pack': { network: 'line', url: 'https://store.line.me/stickershop/product/12' } };
  const sends = [];
  const apple = '!apple:matrix.test';
  const bridge = (sender, protocol = 'line') => ({ state: { events: [{ type: 'm.bridge', state_key: 'line', sender,
    content: { protocol: { id: protocol }, channel: { id: 'target' } } }] } });
  const reader = await openMatrixReader({ base: 'http://127.0.0.1:18000', token: 'private', sendUser: user, sendText: true,
    stateFile: join(dir, 'state.json'), outboxFile: join(dir, 'outbox.db'), packsFile: join(dir, 'packs.json'),
    linePacks: { bot }, sources: [{ provider: 'line', account: 'primary', protocol: 'line' },
      { provider: 'imessage', account: 'primary', protocol: 'imessage' }],
    packBridge: async (action, url) => action === 'whoami' ? { bridge_bot: bot, logins: [{ id: 'mine', space_room: room }] } :
      action === 'list' ? [sticker, meta] : { room_id: room, state_keys: [url.endsWith('/12') ? 'line_12' : 'line_abcd1234'] },
    async fetch(url, options) {
      const path = decodeURIComponent(url.pathname);
      if (path.endsWith('/whoami')) return Response.json({ user_id: user });
      if (path.endsWith('/sync')) return Response.json({ next_batch: '1', rooms: { join: { [line]: bridge(bot), [fake]: bridge(user), [apple]: bridge('@apple:matrix.test', 'imessage') } } });
      if (options.method === 'PUT') {
        sends.push([path, JSON.parse(options.body)]);
        return Response.json({ event_id: '$sent' });
      }
      assert.ok(path.includes(`/rooms/${room}/`));
      if (path.endsWith('/joined_members')) return Response.json({ joined: { [user]: {}, [bot]: {} } });
      if (path.endsWith('/m.room.create/')) return Response.json({ type: 'm.space' });
      if (path.endsWith('/m.room.join_rules/')) return Response.json({ join_rule: 'invite' });
      return Response.json({ pack: path.endsWith('/line_12') ? sticker : meta,
        images: { bear: { url: 'mxc://matrix.test/bear', body: 'Bear' } } });
    },
  });
  t.after(() => reader.close());
  await reader.sync();
  assert.equal(await reader.provisionPacks(), true);
  const scope = reader.list().conversations.find(row => row.id === line).packScope;
  assert.match(scope, /^line-[a-f0-9]{64}$/);
  assert.equal(await reader.provisionPacks(), true);
  const list = await reader.pack('list', { id: scope });
  assert.equal(list.packs.filter(pack => pack.imported).length, 2);
  await assert.rejects(reader.pack('list', { id: fake }), { status: 403 });
  await assert.rejects(reader.pack('list', { id: `line-${'f'.repeat(64)}` }), { status: 403 });
  await assert.rejects(reader.pack('import', { id: scope, pack: 'sticker-12' }), { status: 403 });
  const request = { id: line, text: '', operationId: `${Date.now()}-${randomUUID()}`, artwork: [{ pack: 'sticker-12', asset: 'bear' }] };
  assert.equal((await reader.send(request)).status, 'matrix-accepted');
  await reader.send(request);
  await assert.rejects(reader.send({ ...request, artwork: [{ pack: 'sticker-12', asset: 'other' }] }), { status: 409 });
  const emoji = { ...request, text: 'before after', operationId: `${Date.now()}-${randomUUID()}`,
    artwork: [{ pack: 'emoji-abcd1234', asset: 'bear', at: 7 }] };
  await assert.rejects(reader.send({ ...emoji, id: fake }), { status: 403 });
  assert.equal((await reader.send(emoji)).status, 'matrix-accepted');
  const dest = reader.list().conversations.find(row => row.id === apple);
  assert.equal(dest.provider, 'imessage');
  assert.equal(dest.packScope, scope);
  await assert.rejects(reader.send({ ...request, id: fake, operationId: `${Date.now()}-${randomUUID()}` }), { status: 403 });
  await assert.rejects(reader.send({ ...request, artwork: [{ pack: 'emoji-abcd1234', asset: 'bear' }],
    operationId: `${Date.now()}-${randomUUID()}` }), { status: 403 });
  assert.equal(dest.artworkMode, 'image');
  await assert.rejects(reader.send({ ...emoji, id: apple, operationId: `${Date.now()}-${randomUUID()}` }), { status: 403 });
  for (const pack of ['sticker-12', 'emoji-abcd1234']) {
    const image = { id: apple, text: '', operationId: `${Date.now()}-${randomUUID()}`, artwork: [{ pack, asset: 'bear' }] };
    await reader.send(image);
    await reader.send(image);
    const [path, body] = sends.at(-1);
    assert.ok(path.includes(`/rooms/${apple}/send/m.room.message/`));
    assert.equal(body.msgtype, 'm.image');
    assert.equal(body.url, 'mxc://matrix.test/bear');
    assert.equal(body.info.mimetype, 'image/png');
  }
  assert.equal(sends.length, 4);
  assert.match(sends[0][0], /\/rooms\/!line:matrix.test\/send\/m.sticker\//u);
  assert.equal(sends[0][1].url, 'mxc://matrix.test/bear');
  assert.match(sends[1][0], /\/rooms\/!line:matrix.test\/send\/m.room.message\//u);
  assert.equal(sends[1][1].body, 'before Bearafter');
  assert.match(sends[1][1].formatted_body, /^before <img data-mx-emoticon .*\/>after$/u);
});
