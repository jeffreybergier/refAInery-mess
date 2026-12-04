import assert from 'node:assert/strict';
import { chmod, copyFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createImsgReader, probeImsg } from '../source/imsg.mjs';

async function fixture(t, mode = 'imsg', executable = 'imsg') {
  const directory = await mkdtemp(join(tmpdir(), 'mess-fixture-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const binary = join(directory, mode);
  await copyFile(new URL(`./fixtures/${executable}`, import.meta.url), binary);
  await chmod(binary, 0o700);
  return binary;
}

test('reads a bounded iMessage chat and history without exposing attachment paths', async t => {
  const reader = createImsgReader({ source: 'store-a', binary: await fixture(t) });
  const chats = await reader.listConversations();
  assert.equal(chats.length, 1);
  const [chat] = chats;
  assert.equal(chat.nativeId, 7);
  assert.equal(chat.nativeAccountId, 'fixture-account');
  assert.equal(chat.source, 'store-a');
  const [message] = await reader.readHistory(chat, { limit: 1 });
  assert.equal(message.conversation, chat);
  assert.equal(message.text, '日本語 👩🏽‍💻\nHello');
  assert.equal(message.replyToGuid, 'older-message');
  assert.equal(message.editedAt, '2026-11-01T13:00:00Z');
  const [image, sticker] = message.attachments;
  assert.match(image.id, /^[0-9a-f]{64}$/);
  assert.notEqual(image.id, sticker.id);
  assert.deepEqual(message.attachments.map(({ kind, bytes }) => [kind, bytes]), [
    ['image', 'not-exposed'], ['sticker', 'missing'],
  ]);
  assert.doesNotMatch(JSON.stringify(message), /fixture-private|original_path|converted_path/);
  const [again] = await reader.readHistory(chat, { limit: 1 });
  assert.equal(again.attachments[0].id, image.id);
});

test('does not accept raw IDs or another reader’s conversation despite native ID overlap', async t => {
  const binary = await fixture(t);
  const first = createImsgReader({ source: 'store-a', binary });
  const second = createImsgReader({ source: 'store-b', binary });
  const [chat] = await first.listConversations();
  await assert.rejects(() => second.readHistory(chat), { code: 'unknown-conversation' });
  await assert.rejects(() => first.readHistory({ ...chat }), { code: 'unknown-conversation' });
  await assert.rejects(() => first.listConversations({ limit: 101 }), { code: 'invalid-limit' });
  const [other] = await second.listConversations();
  assert.equal(chat.nativeId, other.nativeId);
  const [messageA] = await first.readHistory(chat, { limit: 1 });
  const [messageB] = await second.readHistory(other, { limit: 1 });
  assert.notEqual(messageA.attachments[0].id, messageB.attachments[0].id);
});

test('rejects a history row whose chat GUID does not match the selected chat', async t => {
  const reader = createImsgReader({ source: 'store-a', binary: await fixture(t, 'mismatch') });
  const [chat] = await reader.listConversations();
  await assert.rejects(() => reader.readHistory(chat, { limit: 1 }), { code: 'conversation-mismatch' });
});

test('probe reports read capability only; never includes chat or message data', async t => {
  const status = await probeImsg({ platform: 'darwin', binary: await fixture(t) });
  assert.deepEqual(status, {
    chats: 'available', history: 'available', watch: 'unverified', send: 'unverified', react: 'unverified',
  });
});

for (const [mode, chats, history, reason] of [
  ['denied', 'authorization-required', 'unverified', 'access-denied'],
  ['history-denied', 'available', 'authorization-required', 'access-denied'],
  ['db-unavailable', 'unavailable', 'unverified', 'database-unavailable'],
  ['bad-json', 'unavailable', 'unverified', 'invalid-output'],
  ['too-large', 'unavailable', 'unverified', 'output-limit'],
  ['sms-only', 'available', 'unverified', 'no-imessage-chat-in-sample'],
]) {
  test(`probe: ${mode}`, async t => {
    const status = await probeImsg({ platform: 'darwin', binary: await fixture(t, mode) });
    assert.deepEqual(status, { chats, history, reason, watch: 'unverified', send: 'unverified', react: 'unverified' });
  });
}

test('probe distinguishes a missing binary from unsupported host', async t => {
  const binary = `${await fixture(t)}.missing`;
  assert.equal((await probeImsg({ platform: 'darwin', binary })).reason, 'binary-not-found');
  assert.equal((await probeImsg({ platform: 'linux', binary })).reason, 'requires-macos');
});

test('SSH runs only the bounded remote imsg read commands with shell-safe arguments', async t => {
  const status = await probeImsg({
    platform: 'linux', sshHost: 'fixture-mac', sshBinary: await fixture(t, 'ssh', 'ssh'),
    binary: await fixture(t, "imsg's path $(exit 19)"),
  });
  assert.deepEqual(status, {
    chats: 'available', history: 'available', watch: 'unverified', send: 'unverified', react: 'unverified',
  });
});

test('SSH link failure is distinct from remote Messages permission denial', async t => {
  const sshBinary = await fixture(t, 'ssh', 'ssh');
  const binary = await fixture(t, 'denied');
  const offline = await probeImsg({ platform: 'linux', sshHost: 'unavailable', sshBinary, binary });
  assert.equal(offline.chats, 'unavailable');
  assert.equal(offline.reason, 'ssh-unavailable');
  assert.doesNotMatch(JSON.stringify(offline), /fixture-private|publickey/);
  const denied = await probeImsg({ platform: 'linux', sshHost: 'fixture-mac', sshBinary, binary });
  assert.equal(denied.chats, 'authorization-required');
  assert.equal(denied.reason, 'access-denied');
});

test('SSH only accepts an operator-configured hostname or SSH config alias', async () => {
  for (const sshHost of ['-oProxyCommand=foo', 'user@host', 'host name', 'host\n', '']) {
    assert.throws(() => createImsgReader({ source: 'fixture', sshHost }), { code: 'invalid-configuration' });
  }
});
