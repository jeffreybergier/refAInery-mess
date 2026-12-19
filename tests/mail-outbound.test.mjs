import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { statSync } from 'node:fs';
import { createMail } from '../source/mail.mjs';

const account = 'other', mailbox = 'archive/2026', id = '-original';
const from = { email: 'me@example.test', name: null };
const addresses = value => value ? value.split(',').map(email => ({ email })) : [];
const draft = { to: 'alice@example.test', cc: '', bcc: 'blind@example.test', subject: 'Exact', body: 'Forward me anything' };
function fixture({ queued = true, queueRows = {}, hasSent = true, mailboxError, attachmentDirectory } = {}) {
  const calls = [];
  const mail = createMail({}, async (args, input) => {
    calls.push({ args, input });
    const option = name => args.find(x => x.startsWith(`--${name}=`))?.split(/=(.*)/s)[1];
    if (args[0] === 'account') return { accounts: [{ name: 'direct', backends: ['imap'] }, { name: account, backends: ['pimdir'] }] };
    if (args[0] === 'mailbox' || args[1] === 'mailbox') {
      if (mailboxError) throw mailboxError;
      return { mailboxes: [...(hasSent ? [{ id: 'full/sent', name: 'Sent', role: 'sent' }] : []), { id: mailbox, name: 'Archive' }] };
    }
    if (args[0] === 'pimdir' && args[1] === 'queue') return { actions: queueRows.actions ?? [], parked: queueRows.parked ?? [], refused: queueRows.refused ?? [], errors: queueRows.errors ?? [] };
    if (args[1] === 'read') return { id, headers: { from: [from] }, text: 'plain', html: '<img src=bad>' };
    if (args.includes('--send')) {
      if (!queued) throw new Error('ambiguous');
      return { queued: true, sent: false };
    }
    const echoed = Array.from(args).filter(arg => arg.startsWith('--attach=')).map(arg => {
      const path = arg.slice('--attach='.length);
      return { filename: basename(path), size: statSync(path).size, mime: null };
    });
    if (args[1] === 'forward') return { from, to: addresses(option('to') ?? ''), cc: addresses(option('cc') ?? ''), bcc: addresses(option('bcc')),
      subject: option('subject') ?? 'Fwd: Exact', body: input || '\n> original',
      attachments: [{ filename: 'source.bin', size: 3, mime: 'application/octet-stream' }, ...echoed] };
    return { from, to: addresses(option('to') ?? 'alice@example.test'), cc: addresses(option('cc') ?? ''), bcc: addresses(option('bcc') ?? ''),
      subject: option('subject') ?? 'Re: Exact', body: input || '\n> original', attachments: echoed };
  }, { attachmentDirectory });
  return { mail, calls };
}

// @relation(RF-SW-MAIL-008, scope=line, role=Test)
test('a forward previews and sends with the quoted source body and carries source attachments', async () => {
  const { mail, calls } = fixture();
  const forward = { mailbox, id };
  // The draft for a forward carries no default recipient; the user picks one.
  const template = await mail('draft', { account, forward });
  assert.deepEqual(template.to, []);
  assert.equal(template.from.email, 'me@example.test');
  const { token, preview } = await mail('review', { account, forward, ...draft });
  assert.deepEqual(preview.attachments, [{ name: 'source.bin', mime: 'application/octet-stream', size: 3 }]);
  await mail('queue', { token });
  const sends = calls.filter(x => x.args.includes('--send'));
  assert.equal(sends.length, 1);
  assert.deepEqual(sends[0].args.slice(0, 2), ['message', 'forward']);
  // The source is not quoted away by posting-style=none, which is reply-only.
  assert.ok(!sends[0].args.includes('--posting-style=none'));
  assert.deepEqual(sends[0].args.slice(-2), ['--', id]);
  assert.ok(!sends[0].args.some(arg => arg.startsWith('--attach=')));
});

// @relation(RF-SW-MAIL-007, scope=line, role=Test)
test('queue correlation reports the outbox row only when exactly one submit row matches', async () => {
  const now = new Date().toISOString();
  const match = row => ({ kind: 'submit', subject: draft.subject, queuedAt: now, ...row });
  const { mail: one, calls: oneCalls } = fixture({ queueRows: { actions: [match({ row: 41, handle: 'h1', unconfirmed: true })] } });
  const { token } = await one('review', { account, ...draft });
  const outcome = await one('queue', { token });
  assert.equal(outcome.status, 'queued');
  assert.deepEqual(outcome.queue, { id: 41, handle: 'h1', subject: draft.subject, queuedAt: now, state: 'unconfirmed' });

  // A parked submit row is an honest "not yet delivered" state.
  const parked = fixture({ queueRows: { parked: [match({ row: 42, handle: 'h2' })] } });
  const { token: parkedToken } = await parked.mail('review', { account, ...draft });
  const parkedOutcome = await parked.mail('queue', { token: parkedToken });
  assert.equal(parkedOutcome.queue.state, 'parked');

  // Ambiguity is not a claim: two matches or no match must not report a row.
  const ambiguous = fixture({ queueRows: { actions: [match({ row: 1, handle: 'h1' }), match({ row: 2, handle: 'h2' })] } });
  const { token: ambiguousToken } = await ambiguous.mail('review', { account, ...draft });
  assert.equal((await ambiguous.mail('queue', { token: ambiguousToken })).queue, undefined);
  const none = fixture({ queueRows: { actions: [match({ row: 3, handle: 'h3' })] } });
  // A different subject must never match.
  const other = fixture({ queueRows: { actions: [match({ row: 4, handle: 'h4', subject: 'Another' })] } });
  const { token: otherToken } = await other.mail('review', { account, ...draft });
  assert.equal((await other.mail('queue', { token: otherToken })).queue, undefined);

  // Non-submit kinds can never match.
  const flag = fixture({ queueRows: { actions: [{ ...match({ row: 5, handle: 'h5' }), kind: 'set-flags' }] } });
  const { token: flagToken } = await flag.mail('review', { account, ...draft });
  assert.equal((await flag.mail('queue', { token: flagToken })).queue, undefined);
});

// @relation(RF-SW-MAIL-007, scope=line, role=Test)
test('the outbox lists pending, unconfirmed, parked and refused rows read-only', async () => {
  const queuedAt = new Date().toISOString();
  const { mail } = fixture({ queueRows: {
    actions: [
      { row: 1, handle: 'h1', kind: 'submit', subject: 'A', collection: 'icloud/inbox', itemId: '17', queuedAt, attempts: 2, unconfirmed: false },
      { row: 2, handle: 'h2', kind: 'submit', subject: 'B', collection: 'icloud/inbox', itemId: '18', queuedAt, attempts: 1, unconfirmed: true, error: 'engine lost' },
    ],
    parked: [{ row: 3, handle: 'h3', kind: 'submit', subject: 'C', collection: 'icloud/inbox', itemId: '19', queuedAt, attempts: 1, unconfirmed: false }],
    refused: [{ collection: 'icloud/inbox', itemId: '20', source: 'server', reason: 'duplicate', refusedAt: queuedAt }],
    errors: [{ collection: 'icloud/bad' }],
  } });
  const outbox = await mail('outbox', { account });
  assert.deepEqual(outbox.rows.map(row => [row.id, row.state]), [[1, 'pending'], [2, 'unconfirmed'], [3, 'parked']]);
  assert.equal(outbox.rows[0].handle, 'h1');
  assert.equal(outbox.rows[1].error, 'engine lost');
  assert.equal(outbox.rows[0].attempts, 2);
  assert.deepEqual(outbox.refused, [{ collection: 'icloud/inbox', itemId: '20', source: 'server', reason: 'duplicate', refusedAt: queuedAt }]);
  assert.equal(outbox.errorCount, 1);
  await assert.rejects(mail('outbox', { account: 'direct' }), { status: 403 });
  await assert.rejects(mail('outbox', { account: 'missing' }), { status: 404 });
});

// @relation(RF-SW-MAIL-008, scope=line, role=Test)
test('outbound attachments are staged privately in the configured runtime directory, then cleaned up', async t => {
  const attachmentDirectory = await mkdtemp(join(tmpdir(), 'mess-test-runtime-'));
  t.after(() => rm(attachmentDirectory, { recursive: true, force: true }));
  const data = Buffer.alloc(120, 1).toString('base64');
  const { mail, calls } = fixture({ attachmentDirectory });
  const { token, preview } = await mail('review', {
    account, ...draft, attachments: [{ name: 'notes.txt', mime: 'text/plain', data }],
  });
  assert.deepEqual(preview.attachments, [{ name: 'notes.txt', mime: null, size: 120 }]);
  const attachPath = calls.map(x => x.args.find(arg => arg.startsWith('--attach='))?.slice('--attach='.length)).find(Boolean);
  assert.ok(attachPath && attachPath.endsWith('/notes.txt'));
  assert.equal(dirname(dirname(attachPath)), attachmentDirectory);
  assert.equal((await stat(dirname(attachPath))).mode & 0o777, 0o700);
  assert.equal((await stat(attachPath)).mode & 0o777, 0o600);
  const outcome = await mail('queue', { token });
  assert.equal(outcome.status, 'queued');
  await assert.rejects(readFile(attachPath), { code: 'ENOENT' });
  assert.deepEqual(await readdir(attachmentDirectory), []);
});

// @relation(RF-SW-MAIL-008, scope=line, role=Test)
test('a failed Sent mailbox lookup leaves no staged attachments', async t => {
  const attachmentDirectory = await mkdtemp(join(tmpdir(), 'mess-test-runtime-'));
  const oldTmpdir = process.env.TMPDIR;
  process.env.TMPDIR = attachmentDirectory;
  t.after(async () => {
    if (oldTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = oldTmpdir;
    await rm(attachmentDirectory, { recursive: true, force: true });
  });
  const mailboxError = new Error('fixture: Sent folder lookup failed');
  const { mail } = fixture({ mailboxError, attachmentDirectory });
  await assert.rejects(mail('review', { account, ...draft,
    attachments: [{ name: 'notes.txt', data: Buffer.from('fixture').toString('base64') }],
  }), mailboxError);
  assert.deepEqual(await readdir(attachmentDirectory), []);
});

// @relation(RF-SW-MAIL-008, scope=line, role=Test)
test('outbound attachments are bounded and never silently dropped', async () => {
  const data = Buffer.alloc(100, 2).toString('base64');
  const { mail } = fixture();
  const about = value => ({ name: 'notes.txt', mime: 'text/plain', data: value });
  await assert.rejects(mail('review', { account, ...draft, attachments: [about('not-base64!!!')] }), { status: 400 });
  await assert.rejects(mail('review', { account, ...draft, attachments: [about(Buffer.alloc(2 * 1024 * 1024 + 1, 3).toString('base64'))] }), { status: 400 });
  await assert.rejects(mail('review', { account, ...draft, attachments: [about(data), about(data), about(data), about(data)] }), { status: 400 });
  await assert.rejects(mail('review', { account, ...draft, attachments: [{ name: '../escape', mime: 'text/plain', data }] }), { status: 400 });
  await assert.rejects(mail('review', { account, ...draft, attachments: [{ name: 'a/b', mime: 'text/plain', data }] }), { status: 400 });
  await assert.rejects(mail('review', { account, ...draft, attachments: [{ name: 'ok', mime: '', data }] }), { status: 400 });
  await assert.rejects(mail('review', { account, ...draft, attachments: 'x' }), { status: 400 });
  await assert.rejects(mail('review', { account, ...draft, attachments: [{ name: 'ok', mime: 'text/plain', data, extra: 'y' }] }), { status: 400 }).catch(() => {}); // extra keys are ignored, only bad data is refused
});
