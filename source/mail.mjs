import { mailSync } from './mail-sync.mjs';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, isAbsolute } from 'node:path';
import { brief, discoverMailboxes, exactMail, fail, maxAttachment, opt, outboxMail, readMail, searchMail, triageMail, valid } from './mail-client.mjs';
import { htmlQuote, needsHtmlQuote } from './mail-document.mjs';
import { mailThread } from './mail-thread.mjs';

const field = (value, max) => value === '' || valid(value, max);
const email = value => valid(value, 254) && /^[^\s@,<>";:()\\]+@[^\s@,<>";:()\\]+$/u.test(value);
const addresses = value => (value ?? []).map(({ email, name }) => ({ email, name }));
const pathOK = value => valid(value, 4096) && isAbsolute(value);
const ttl = 15 * 60 * 1000;
const maxAttachments = 3, maxAttachmentBytes = 2 * 1024 * 1024;

function cli({ executable, config }) {
  if (!pathOK(executable) || !pathOK(config)) throw fail(503);
  return (args, input = '') => new Promise((resolve, reject) => {
    const child = spawn(executable, ['--config', config, '--json', ...args], { stdio: ['pipe', 'pipe', 'ignore'] });
    // Only an explicit part download needs base64 plus JSON envelope space.
    const limit = args[0] === 'attachment' && args[1] === 'download'
      ? 4 * Math.ceil(maxAttachment / 3) + 64 * 1024 : 8 * 1024 * 1024;
    const chunks = [];
    let size = 0, stopped;
    const timer = setTimeout(() => stop(503), 8000);
    function stop(status) { stopped ??= status; child.kill('SIGKILL'); }
    child.stdout.on('data', chunk => {
      size += chunk.length;
      if (size > limit) stop(413);
      else if (!stopped) chunks.push(chunk);
    });
    child.stdin.on('error', () => {}); // An early CLI exit is handled by close.
    child.on('error', () => { clearTimeout(timer); reject(fail(503)); });
    child.on('close', code => {
      clearTimeout(timer);
      if (stopped) return reject(fail(stopped));
      try {
        const result = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const partial = (args[0] === 'envelope' && Array.isArray(result.envelopes)) ||
          (args[0] === 'pimdir' && args[1] === 'search' && Array.isArray(result.hits));
        if (code === 0 || (code === 3 && partial)) return resolve(result);
        const errorCode = result?.code ?? result?.error?.code;
        reject(fail(errorCode === 'body-pending' ? 409 : ['mailbox-not-found', 'message-not-found', 'attachment-not-found'].includes(errorCode) ? 404 :
          ['search-unsupported', 'capability-missing'].includes(errorCode) ? 422 :
          ['attachment-too-large', 'message-too-complex'].includes(errorCode) ? 413 : 503));
      } catch { reject(fail(503)); }
    });
    child.stdin.end(input);
  });
}

function replyArgs(source) {
  if (!source) return [];
  if (!valid(source.mailbox) || !valid(source.id)) throw fail(400);
  return [opt('mailbox', source.mailbox)];
}

function form(p) {
  const clean = {};
  for (const key of ['to', 'cc', 'bcc']) {
    if (!field(p[key], 1500)) throw fail(400);
    const list = p[key].trim() ? p[key].split(',').map(value => value.trim()) : [];
    if (!list.every(email) || (key === 'to' && !list.length)) throw fail(400);
    clean[key] = list.join(',');
  }
  if (!field(p.subject, 500) || typeof p.body !== 'string' || !p.body.isWellFormed() || p.body.includes('\0') ||
      !p.body.trim() || Buffer.byteLength(p.body) > 10000) throw fail(400);
  return { ...clean, subject: p.subject, body: p.body };
}

// @relation(RF-SW-MAIL-008, scope=line, role=Implementation)
// Outbound attachments are validated and written to a private temp directory;
// the directory is deleted when the send completes or the review expires.
async function writeAttachments(p, directory) {
  if (p.attachments === undefined || p.attachments === null) return { paths: [], cleanup: async () => {} };
  if (!Array.isArray(p.attachments)) throw fail(400);
  if (p.attachments.length > maxAttachments) throw fail(400);
  const parts = [];
  let total = 0;
  for (let i = 0; i < p.attachments.length; i++) {
    const part = p.attachments[i];
    if (!part || typeof part !== 'object') throw fail(400);
    const name = part.name, data = part.data;
    if (!valid(name, 512) || /[\\/]/u.test(name) || name === '.' || name === '..' ||
        (part.mime !== undefined && (!valid(part.mime, 128) || !part.mime.includes('/'))) ||
        typeof data !== 'string' || data.length > Math.ceil(maxAttachmentBytes / 3) * 4) throw fail(400);
    const bytes = Buffer.from(data, 'base64');
    if (bytes.length > maxAttachmentBytes || bytes.toString('base64') !== data) throw fail(400);
    total += bytes.length;
    parts.push({ name, mime: part.mime ?? null, size: bytes.length, data: bytes, i });
  }
  if (!parts.length) return { paths: [], cleanup: async () => {} };
  if (!pathOK(directory)) throw fail(503);
  const dir = await mkdtemp(join(directory, 'mess-mail-')).catch(() => { throw fail(503); });
  const cleanup = () => rm(dir, { recursive: true, force: true }).catch(() => {});
  try {
    for (const part of parts) {
      part.path = join(dir, part.name);
      await writeFile(part.path, part.data, { mode: 0o600 });
    }
  } catch {
    await cleanup();
    throw fail(503);
  }
  return { paths: parts.map(part => part.path), cleanup };
}

// @relation(RF-SW-MAIL-001, scope=line, role=Implementation)
export function createMail(settings, run = cli(settings), { attachmentDirectory = tmpdir() } = {}) {
  const drafts = new Map();
  const prune = () => {
    const now = Date.now();
    for (const [key, item] of drafts) if (item.until <= now) { drafts.delete(key); void item.cleanup?.(); }
  };
  // Keep published placement IDs stable across an explicitly configured CLI rename.
  const ids = settings?.accountIds ?? {};
  if (typeof ids !== 'object' || Array.isArray(ids)) throw fail(503);
  const reserved = new Map();
  for (const [cliName, id] of Object.entries(ids)) {
    if (!valid(cliName) || !valid(id) || reserved.has(id)) throw fail(503);
    reserved.set(id, cliName);
  }
  const discover = async () => {
    const used = new Set();
    return (await run(['account', 'list'])).accounts.map(row => {
      const name = Object.hasOwn(ids, row.name) ? ids[row.name] : row.name;
      if (!valid(row.name) || used.has(name) || (reserved.has(name) && reserved.get(name) !== row.name)) throw fail(503);
      used.add(name);
      return { name, ...(name === row.name ? {} : { displayName: row.name }),
        default: row.default === true, local: row.backends.includes('pimdir') && !row.notBuilt?.includes('pimdir') };
    });
  };
  const sync = mailSync(run, discover, settings?.sync);
  return async function mail(action, p = {}) {
    if (!p || typeof p !== 'object' || Array.isArray(p)) throw fail(400);
    if (action === 'sync') return sync(p);
    if (!['read','thread','content','attachment'].includes(action) && p.format !== undefined) throw fail(400);
    if (action === 'accounts') return { accounts: await discover() };
    // @relation(RF-SW-MAIL-002, scope=line, role=Implementation)
    if (action === 'queue') {
      const item = drafts.get(p.token);
      if (!item || item.until <= Date.now()) {
        if (item) { drafts.delete(p.token); void item.cleanup?.(); }
        throw fail(404);
      }
      // Store the promise before dispatch; no second send on a lost response or double click.
      item.outcome ??= Promise.resolve().then(async () => {
        const { args, body, subject, scope, cleanup } = item;
        item.cleanup = undefined;
        delete item.args;
        delete item.body;
        delete item.subject;
        delete item.scope;
        const outcome = { status: 'unknown' };
        try {
          const sentAt = Date.now();
          const queued = (await run(args, body)).queued === true;
          if (queued) {
            outcome.status = 'queued';
            // @relation(RF-SW-MAIL-007, scope=line, role=Implementation)
            // The unified receipt carries no queue handle, so correlate only an
            // unambiguous submit row for this subject at or after the send.
            try {
              const listed = await run(['pimdir', 'queue', 'list', ...scope]);
              const stamp = row => {
                const queuedAt = Date.parse(row?.queuedAt);
                return row?.kind === 'submit' && row?.subject === subject && Number.isFinite(queuedAt) && queuedAt >= sentAt - 5000;
              };
              const matches = [
                ...(listed.actions ?? []).filter(stamp).map(row => ({ row, state: row.unconfirmed === true ? 'unconfirmed' : 'pending' })),
                ...(listed.parked ?? []).filter(stamp).map(row => ({ row, state: 'parked' })),
              ];
              if (matches.length === 1) {
                const { row, state } = matches[0];
                outcome.queue = { id: row.row, handle: row.handle, subject: row.subject, queuedAt: row.queuedAt, state };
              }
            } catch {}
          }
        } catch {}
        try { await cleanup?.(); } catch {}
        return outcome;
      });
      return item.outcome;
    }
    if (!valid(p.account)) throw fail(400);
    const account = (await discover()).find(row => row.name === p.account);
    if (!account) throw fail(404);
    const scope = [opt('account', account.displayName ?? account.name), ...(account.local ? ['--backend=pimdir'] : [])];
    const mailboxes = () => discoverMailboxes(run, scope, account.local);
    if (action === 'mailboxes') return { mailboxes: await mailboxes() };
    if (action === 'thread') {
      if (!account.local || !valid(p.id)) throw fail(400);
      return mailThread(run, scope, p);
    }
    if (action === 'outbox') return outboxMail(run, scope, account.local);
    if (['list', 'read', 'search', 'content', 'attachment', 'flag', 'move'].includes(action)) {
      if (!valid(p.mailbox)) throw fail(400);
      const target = [...scope, opt('mailbox', p.mailbox)];
      if (action === 'list') {
        if (p.page !== undefined && !valid(p.page, 1024)) throw fail(400);
        const result = await run(['envelope', 'list', ...target, '--page-size=25', ...(p.page ? [opt('page-token', p.page)] : [])]);
        return { messages: result.envelopes.map(brief), nextPage: result.nextPage, errorCount: result.errors?.length ?? 0 };
      }
      if (action === 'search') return searchMail(run, scope, account.local, p);
      if (action === 'flag' || action === 'move') return triageMail(run, scope, account.local, action, p);
      return readMail(run, target, action, p);
    }
    if (!['draft', 'review'].includes(action)) throw fail(404);
    if (!account.local) throw fail(403);
    const source = p.forward ?? p.reply;
    const mode = p.forward ? 'forward' : p.reply ? 'reply' : 'compose';
    // Attachments travel as absolute paths; the CLI reads them while building.
    const sourceScope = replyArgs(source);
    const base = ['message', mode, ...scope, ...sourceScope];
    const sourceArgs = source ? ['--', source.id] : [];
    // Himalaya supplies recipients, threading headers and source attachments.
    // For HTML-only mail it cannot supply our readable quote; build the plain
    // draft explicitly and do not let the review/send paths quote it again.
    const readSource = () => exactMail(run, [...scope, ...sourceScope], source.id);
    if (action === 'draft') {
      const sourceQuote = source ? htmlQuote(await readSource()) : null;
      if (p.all === true && p.reply) base.push('--all');
      base.push('--signature=');
      if (sourceQuote !== null) base.push('--posting-style=none');
      if (sourceQuote !== null && Buffer.byteLength(sourceQuote) > 10000) throw fail(413);
      const draft = template(await run([...base, ...sourceArgs]));
      return sourceQuote === null ? draft : {...draft, body:sourceQuote};
    }
    base.push('--signature=');
    const composed = form(p);
    const noAutoQuote = mode === 'reply' || (mode === 'forward' && needsHtmlQuote(await readSource()));
    const { paths: attachPaths, cleanup: cleanupAttachments } = await writeAttachments(p, attachmentDirectory);
    let retained = false;
    try {
      for (const path of attachPaths) base.push(opt('attach', path));
      const sent = (await mailboxes()).filter(row => row.role === 'sent' && valid(row.id));
      if (sent.length !== 1) throw fail(409);
      const explicit = [opt('to', composed.to), ...(composed.cc ? [opt('cc', composed.cc)] : []),
        ...(composed.bcc ? [opt('bcc', composed.bcc)] : []), opt('subject', composed.subject)];
      if (noAutoQuote) explicit.push('--posting-style=none');
      const preview = template(await run([...base, ...explicit, ...sourceArgs], composed.body));
      if (!email(preview.from?.email) || !preview.to.length || ![...preview.to, ...preview.cc, ...preview.bcc].every(row => email(row.email))) {
        throw fail(409);
      }
      // Use only the reviewed, canonical addresses. Reply without --all derives no Cc.
      const recipients = ['to', 'cc', 'bcc'].filter(key => preview[key].length)
        .map(key => opt(key, preview[key].map(row => row.email).join(',')));
      prune();
      if (drafts.size >= 100) throw fail(503);
      const token = randomUUID();
      const args = [...base, opt('from', preview.from.email), ...recipients, opt('subject', preview.subject),
        ...(noAutoQuote ? ['--posting-style=none'] : []), '--send', opt('save', sent[0].id), ...sourceArgs];
      const item = { until: Date.now() + ttl, args, body: preview.body, subject: preview.subject, scope,
        cleanup: cleanupAttachments };
      setTimeout(() => { drafts.delete(token); void item.cleanup?.(); }, ttl).unref();
      drafts.set(token, item);
      retained = true;
      return { token, preview: { ...preview, from: { email: preview.from.email } } };
    } finally {
      // A successful review hands ownership to the queue/expiry paths.
      if (!retained) await cleanupAttachments();
    }
  };
}

function template(value) {
  const attachments = Array.isArray(value?.attachments) ? value.attachments : [];
  return { from: value.from, to: addresses(value.to), cc: addresses(value.cc), bcc: addresses(value.bcc),
    subject: value.subject ?? '', body: value.body ?? '',
    attachments: attachments
      .filter(part => part && valid(part.filename, 512) && Number.isSafeInteger(part.size) && part.size >= 0)
      .map(part => ({ name: part.filename, mime: valid(part.mime, 128) ? part.mime : null, size: part.size })) };
}
