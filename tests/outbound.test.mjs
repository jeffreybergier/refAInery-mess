import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openOutbox } from '../source/outbox.mjs';

const id = time => `${time}-${randomUUID()}`;
const route = { id: '!room:matrix.test', provider: 'line', account: 'primary', sender: '@bridge:matrix.test' };
const user = '@reader:matrix.test';

async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), 'mess-outbox-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return join(dir, 'outbox.db');
}

test('durable idempotency binds exact text and route; never redrives an ambiguous dispatch', async t => {
  const path = await setup(t);
  const operationId = id(Date.now());
  const input = { id: route.id, provider: route.provider, account: route.account, text: ' hello\nこんにちは 🌈 ', operationId };
  let writes = 0;
  const open = session => openOutbox(path, { session, user, getTarget: () => route, dispatch: async (target, text, txn) => {
    writes++;
    assert.deepEqual(target, route);
    assert.equal(text, input.text);
    assert.equal(txn, operationId);
    throw Error('response lost after Matrix accepted');
  } });
  let ledger = open('original');
  assert.equal((await ledger.send(input)).status, 'unknown');
  ledger.close();
  ledger = open('replacement');
  assert.equal((await ledger.send(input)).status, 'unknown');
  assert.equal(writes, 1);
  await assert.rejects(ledger.send({ ...input, text: 'changed' }), { status: 409 });
  await assert.rejects(ledger.send({ ...input, id: '!wrong:matrix.test' }), { status: 409 });
  await assert.rejects(ledger.send({ ...input, operationId: id(Date.now()), account: 'secondary' }), { status: 409 });
  assert.equal(writes, 1);
  ledger.observe(route, [{ type: 'm.room.message', event_id: '$foreign-session', sender: user, unsigned: { transaction_id: operationId } }]);
  assert.equal(ledger.status(operationId).status, 'unknown');
  ledger.close();
});

test('an in-flight duplicate does not dispatch and a restart leaves the pending operation unknown', async t => {
  const path = await setup(t);
  const operationId = id(Date.now());
  const intent = { id: route.id, provider: route.provider, account: route.account, text: 'one attempt', operationId };
  let dispatched = 0;
  const open = () => openOutbox(path, { session: 'same', user, getTarget: () => route, dispatch: () => {
    dispatched++;
    return new Promise(() => {});
  } });
  const before = open();
  void before.send(intent);
  assert.equal((await before.send(intent)).status, 'pending');
  assert.equal(dispatched, 1);
  before.close();
  const after = open();
  assert.equal((await after.send(intent)).status, 'unknown');
  assert.equal(dispatched, 1);
  after.close();
});

test('Matrix success is distinct from authoritative provider success and trusted echo matches by transaction', async t => {
  const path = await setup(t), now = Date.now(), operationId = id(now), ambiguousId = id(now);
  const ledger = openOutbox(path, { session: 'same', user, getTarget: () => route,
    dispatch: async (_, __, txn) => { if (txn === ambiguousId) throw Error('timeout'); return '$accepted'; } });
  t.after(() => ledger.close());
  const details = { id: route.id, provider: route.provider, account: route.account };
  const send = operationId => ledger.send({ ...details, text: 'test', operationId });
  assert.deepEqual(await send(operationId), { operationId, id: route.id, status: 'matrix-accepted', eventId: '$accepted' });
  assert.equal((await send(ambiguousId)).status, 'unknown');
  const receipt = (sender, eventId) => ({ type: 'com.beeper.message_send_status', sender,
    content: { status: 'SUCCESS', 'm.relates_to': { rel_type: 'm.reference', event_id: eventId } } });
  ledger.observe(route, [receipt('@untrusted:matrix.test', '$accepted')]);
  assert.equal(ledger.status(operationId).status, 'matrix-accepted');
  ledger.observe(route, [receipt(route.sender, '$ambiguous'),
    { type: 'm.room.message', event_id: '$ambiguous', sender: user, unsigned: { transaction_id: ambiguousId } },
    receipt(route.sender, '$accepted')]);
  assert.equal(ledger.status(operationId).status, 'provider-accepted');
  assert.equal(ledger.status(ambiguousId).status, 'provider-accepted');
  await assert.rejects(send(id(now - 8 * 24 * 3600000)), { status: 400 });
  await assert.rejects(ledger.send({ ...details, text: '  ', operationId: id(now) }), { status: 400 });
});
