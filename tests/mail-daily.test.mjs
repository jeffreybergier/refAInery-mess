import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMail } from '../source/mail.mjs';

const target = { account: 'local', mailbox: 'imap/Inbox', id: '-message' };
const text = 'x'.repeat(79999) + '🙂' + 'tail';
const coverage = { complete: false, since: '2026-01-01T00:00:00Z', until: null, bodiless: 3, behind: 1 };
function fixture(size = 3, actual = size) {
  const calls = [];
  const folders = [{ id: target.mailbox, role: 'inbox', coverage: { since: coverage.since, until: null } },
    { id: 'imap/Old Mail', role: 'archive' }, { id: 'imap/Trash', role: 'trash' }];
  const mail = createMail({}, async args => {
    calls.push(args);
    switch (args.slice(0, 2).join(' ')) {
      case 'account list': return { accounts: [{ name: 'local', backends: ['pimdir'] }, { name: 'remote', backends: ['imap'] }] };
      case 'mailbox list': case 'pimdir mailbox': return { mailboxes: folders };
      case 'pimdir search': return args.at(-1).includes('nothing') ? { hits: [], nextPage: null, coverage: { complete: true } } :
        { hits: [{ id: target.id, mailboxes: [target.mailbox] }, { id: 'elsewhere', mailboxes: ['other'] }], nextPage: 'opaque', coverage };
      case 'envelope search': return { envelopes: [{ id: 'remote-hit' }], nextPage: null };
      case 'message read': return { id:args.at(-1), text, html: '<img src="https://example.test/pixel">', flags: [{ iana: 'flagged' }], parts: [
        { id: '1', role: 'body', mime: 'text/plain' }, { id: '2', role: 'attachment', mime: 'text/html', filename: 'doc.html', size },
        { id: '3', role: 'attachment', size: 99_000_000 },
      ] };
      case 'attachment download': return { id: '2', data: actual === 3 ? 'AAEC' : Buffer.alloc(actual).toString('base64'), size: actual };
      case 'flag add': case 'flag remove': case 'message move': return { count: 1, queued: true, errors: [] };
      default: throw new Error('Unexpected CLI call');
    }
  });
  return { mail, calls, folders };
}

// @relation(RF-SW-MAIL-004, scope=line, role=Test)
test('body search stays in scope, preserves cursor and reports incomplete coverage', async () => {
  const { mail, calls } = fixture();
  const box = (await mail('mailboxes', target)).mailboxes[0];
  assert.equal(box.coverage.since, coverage.since);
  const result = await mail('search', { ...target, field: 'body', query: 'weekly report', page: 'first' });
  assert.deepEqual(result.messages.map(row => row.id), [target.id]);
  assert.equal(result.nextPage, 'opaque');
  assert.equal(result.coverage.bodiless, 3);
  assert.equal(result.coverage.behind, 1);
  assert.ok(calls.at(-1).includes('--page-token=first'));
  assert.equal(calls.at(-1).at(-1), 'folder:"imap/Inbox" and body:"weekly report"');
  const remote = { ...target, account: 'remote' };
  await assert.rejects(mail('search', { ...remote, field: 'body', query: 'weekly report' }), { status: 422 });
  assert.equal((await mail('search', { ...remote, field: 'subject', query: 'weekly report' })).coverage, null);
  const empty = p => mail('search', { ...target, field: 'body', query: 'nothing', ...p });
  assert.equal((await empty()).coverage.complete, false);
  assert.equal((await empty({ mailbox: 'imap/Trash' })).coverage.historyUnknown, true);
  const { mail: full, folders } = fixture();
  folders[0].coverage = { since: null, until: null };
  assert.equal((await full('search', { ...target, field: 'body', query: 'nothing' })).coverage.complete, true);
  await assert.rejects(mail('search', { ...target, field: 'body', query: 'x" or folder:"y' }), { status: 400 });
});

test('incoming attachment ceiling checks metadata and actual bytes independently', async () => {
  const limit = 25 * 1024 * 1024, part = { ...target, part: '2' };
  const ok = await fixture(limit).mail('attachment', part);
  assert.equal(Buffer.byteLength(ok.data, 'base64'), limit);
  await assert.rejects(fixture(limit + 1).mail('attachment', part), { status: 413 });
  await assert.rejects(fixture(1, limit + 1).mail('attachment', part), { status: 413 });
});

// @relation(RF-SW-MAIL-005, scope=line, role=Test)
test('legacy read paginates Unicode plain text, rejects HTML retrieval, and downloads scoped attachments', async () => {
  const { mail, calls } = fixture();
  const message = await mail('read', target);
  assert.equal(message.text + (await mail('content', { ...target, format: 'text', offset: String(message.nextOffset) })).text, text);
  assert.ok(message.text.isWellFormed());
  assert.equal(message.html, undefined);
  assert.equal(message.hasHtml, undefined);
  assert.equal(message.htmlOnly, undefined);
  assert.equal(message.flagged, true);
  assert.deepEqual(message.attachments.map(part => part.id), ['2', '3']);
  await assert.rejects(mail('content', { ...target, format: 'html' }), { status: 400 });
  await assert.rejects(mail('attachment', { ...target, part: '1' }), { status: 404 });
  await assert.rejects(mail('attachment', { ...target, part: '3' }), { status: 413 });
  assert.equal(calls.filter(args => args[0] === 'attachment').length, 0);
  assert.deepEqual(await mail('attachment', { ...target, part: '2' }), { name: 'doc.html', data: 'AAEC' });
  assert.deepEqual(calls.at(-1).slice(-3), ['--', target.id, '2']);
});

// @relation(RF-SW-MAIL-006, scope=line, role=Test)
test('triage uses exact native scope, reports queued, and only moves to discovered destinations', async () => {
  const { mail, calls, folders } = fixture();
  assert.deepEqual(await mail('flag', { ...target, flag: 'seen', value: false }), { status: 'queued' });
  assert.deepEqual(calls.at(-1).slice(-4), ['--mailbox=imap/Inbox', '--flag=seen', '--', target.id]);
  await assert.rejects(mail('flag', { ...target, flag: 'deleted', value: true }), { status: 400 });
  await assert.rejects(mail('flag', { ...target, account: 'remote', flag: 'seen', value: true }), { status: 403 });
  await assert.rejects(mail('move', { ...target, destination: 'unknown' }), { status: 404 });
  assert.deepEqual(await mail('move', { ...target, role: 'archive' }), { status: 'queued' });
  assert.deepEqual(calls.at(-1).slice(-4), ['--from=imap/Inbox', '--to=imap/Old Mail', '--', target.id]);
  assert.deepEqual(await mail('move', { ...target, mailbox: 'imap/Trash', destination: target.mailbox }), { status: 'queued' });
  folders.push({ id: 'imap/Other Archive', role: 'archive' });
  await assert.rejects(mail('move', { ...target, role: 'archive' }), { status: 409 });
});
