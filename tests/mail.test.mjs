import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMail } from '../source/mail.mjs';

const account = 'other', mailbox = 'archive/2026', id = '-original';
const from = { email: 'me@example.test', name: null };
const addresses = value => value ? value.split(',').map(email => ({ email })) : [];
const draft = { to: 'alice@example.test', cc: '', bcc: 'blind@example.test', subject: '-Re: Exact', body: '新規\n🙂' };
function fixture(queued = true, hasSent = true) {
  const calls = [];
  const mail = createMail({}, async (args, input) => {
    calls.push({ args, input });
    const option = name => args.find(x => x.startsWith(`--${name}=`))?.split(/=(.*)/s)[1];
    if (args[0] === 'account') return { accounts: [{ name: 'direct', backends: ['imap'] }, { name: account, backends: ['pimdir'] }] };
    if (args[0] === 'mailbox' || args[1] === 'mailbox') return { mailboxes: [...(hasSent ? [{ id: 'full/sent', name: 'Sent', role: 'sent' }] : []), { id: mailbox, name: 'Archive' }] };
    if (args[0] === 'envelope') return { envelopes: [{ id, flags: [{ iana: 'seen' }] }], nextPage: 'opaque', errors: [{}] };
    if (args[0] === 'pimdir') return { hits: [{ id, mailboxes: [mailbox] }] };
    if (args[1] === 'read') return { id, headers: { from: [from] }, text: 'plain', html: '<img src=bad>' };
    if (args.includes('--send')) {
      if (!queued) throw new Error('ambiguous');
      return { queued: true, sent: false };
    }
    return { from, to: addresses(option('to') ?? 'alice@example.test'), cc: addresses(option('cc') ?? (args.includes('--all') ? 'bob@example.test' : '')),
      bcc: addresses(option('bcc')), subject: option('subject') ?? 'Re: Exact', body: input || '\n> original' };
  });
  return { mail, calls };
}

// @relation(RF-SW-MAIL-001, scope=line, role=Test)
test('discovers all accounts, pages from the chosen mailbox, reads plain text and uses CLI thread hits', async () => {
  const { mail, calls } = fixture();
  assert.deepEqual((await mail('accounts')).accounts.map(x => x.name), ['direct', 'other']);
  const page = await mail('list', { account, mailbox, page: 'cursor' });
  assert.equal(page.nextPage, 'opaque');
  assert.equal(page.errorCount, 1);
  assert.ok(calls.at(-1).args.includes('--page-token=cursor'));
  assert.ok(calls.at(-1).args.includes('--mailbox=archive/2026'));
  const message = await mail('read', { account, mailbox, id });
  assert.equal(message.text, 'plain');
  assert.equal(message.html, undefined);
  assert.deepEqual(calls.at(-1).args.slice(-2), ['--', id]);
  assert.equal((await mail('thread', { account, id })).messages[0].mailbox, mailbox);
  await assert.rejects(mail('list', { account: 'unknown', mailbox }), { status: 404 });
});

// @relation(RF-SW-MAIL-002, scope=line, role=Test)
test('previews a reply, edits recipients, and resubmitting confirmation never queues twice', async () => {
  const { mail, calls } = fixture();
  const reply = { mailbox, id };
  assert.deepEqual((await mail('draft', { account, reply })).cc, []);
  assert.equal((await mail('draft', { account, reply, all: true })).cc[0].email, 'bob@example.test');
  const { token, preview } = await mail('review', { account, reply, ...draft });
  assert.equal(preview.body, draft.body);
  assert.equal(preview.bcc[0].email, draft.bcc);
  const [first, retry] = await Promise.all([mail('queue', { token }), mail('queue', { token })]);
  assert.equal(first.status, 'queued');
  assert.deepEqual(first, retry);
  const sends = calls.filter(x => x.args.includes('--send'));
  assert.equal(sends.length, 1);
  const { args, input } = sends[0];
  assert.equal(input, draft.body);
  assert.deepEqual(args.slice(0, 2), ['message', 'reply']);
  assert.deepEqual(args.slice(-2), ['--', id]);
  for (const arg of ['--from=me@example.test', '--to=alice@example.test', '--bcc=blind@example.test', '--mailbox=archive/2026', '--save=full/sent', '--posting-style=none']) assert.ok(args.includes(arg), arg);
  assert.ok(!args.includes('--all'));
  assert.ok(!args.some(arg => arg.startsWith('--cc')));
  await assert.rejects(mail('queue', { token: 'unissued' }), { status: 404 });
});

test('reports unknown on an ambiguous queue result and does not retry; validates headers and backend', async () => {
  const { mail, calls } = fixture(false);
  await assert.rejects(mail('review', { account, ...draft, subject: 'test\nBcc: other@example.test' }), { status: 400 });
  await assert.rejects(mail('review', { account: 'direct', ...draft }), { status: 403 });
  const { token } = await mail('review', { account, ...draft });
  assert.equal((await mail('queue', { token })).status, 'unknown');
  assert.equal((await mail('queue', { token })).status, 'unknown');
  const sends = calls.filter(x => x.args.includes('--send'));
  assert.equal(sends.length, 1);
  assert.deepEqual(sends[0].args.slice(0, 2), ['message', 'compose']);
});

test('does not fall back to sending without a discovered Sent mailbox', async () => {
  const { mail, calls } = fixture(true, false);
  await assert.rejects(mail('review', { account, ...draft }), { status: 409 });
  assert.ok(!calls.some(x => x.args[0] === 'message'));
});
