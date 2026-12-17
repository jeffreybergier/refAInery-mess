import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';

const fail = status => Object.assign(new Error('Mail request unavailable.'), { status });
const valid = (value, max = 512) => typeof value === 'string' && value.length > 0 &&
  value.length <= max && value.isWellFormed() && !/[\x00-\x1f\x7f]/u.test(value);
const field = (value, max) => value === '' || valid(value, max);
const email = value => valid(value, 254) && /^[^\s@,<>";:()\\]+@[^\s@,<>";:()\\]+$/u.test(value);
const addresses = value => (value ?? []).map(({ email, name }) => ({ email, name }));
const brief = row => ({ id: row.id, subject: row.subject, from: row.from, to: row.to, date: row.date,
  seen: row.flags?.some(flag => flag.iana === 'seen') === true });
const opt = (key, value) => `--${key}=${value}`;
const pathOK = value => valid(value, 4096) && isAbsolute(value);
const ttl = 15 * 60 * 1000;

function cli({ executable, config }) {
  if (!pathOK(executable) || !pathOK(config)) throw fail(503);
  return (args, input = '') => new Promise((resolve, reject) => {
    const child = spawn(executable, ['--config', config, '--json', ...args], { stdio: ['pipe', 'pipe', 'ignore'] });
    const chunks = [];
    let size = 0, stopped = false;
    const timer = setTimeout(stop, 8000);
    function stop() { stopped = true; child.kill('SIGKILL'); }
    child.stdout.on('data', chunk => {
      size += chunk.length;
      if (size > 8 * 1024 * 1024) stop();
      else if (!stopped) chunks.push(chunk);
    });
    child.stdin.on('error', () => {}); // An early CLI exit is handled by close.
    child.on('error', () => { clearTimeout(timer); reject(fail(503)); });
    child.on('close', code => {
      clearTimeout(timer);
      try {
        if (stopped) throw fail(503);
        const result = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (code === 0 || (code === 3 && args[0] === 'envelope' && Array.isArray(result.envelopes))) return resolve(result);
        const errorCode = result?.code ?? result?.error?.code;
        reject(fail(errorCode === 'body-pending' ? 409 : ['mailbox-not-found', 'message-not-found'].includes(errorCode) ? 404 : 503));
      } catch { reject(fail(503)); }
    });
    child.stdin.end(input);
  });
}

function replyArgs(reply) {
  if (!reply) return [];
  if (!valid(reply.mailbox) || !valid(reply.id)) throw fail(400);
  return [opt('mailbox', reply.mailbox)];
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

// @relation(RF-SW-MAIL-001, scope=line, role=Implementation)
export function createMail(settings, run = cli(settings)) {
  const drafts = new Map();
  const discover = async () => (await run(['account', 'list'])).accounts.map(row => ({ name: row.name,
    default: row.default === true, local: row.backends.includes('pimdir') && !row.notBuilt?.includes('pimdir') }));
  return async function mail(action, p = {}) {
    if (action === 'accounts') return { accounts: await discover() };
    // @relation(RF-SW-MAIL-002, scope=line, role=Implementation)
    if (action === 'queue') {
      const item = drafts.get(p.token);
      if (!item || item.until <= Date.now()) throw fail(404);
      // Store the promise before dispatch; no second send on a lost response or double click.
      item.outcome ??= Promise.resolve().then(async () => {
        const { args, body } = item;
        delete item.args;
        delete item.body;
        try { return { status: (await run(args, body)).queued === true ? 'queued' : 'unknown' }; }
        catch { return { status: 'unknown' }; }
      });
      return item.outcome;
    }
    if (!valid(p.account)) throw fail(400);
    const account = (await discover()).find(row => row.name === p.account);
    if (!account) throw fail(404);
    const scope = [opt('account', account.name), ...(account.local ? ['--backend=pimdir'] : [])];
    const mailboxes = async () => (await run(['mailbox', 'list', ...scope])).mailboxes.map(({ id, name, role }) => ({ id, name, role }));
    if (action === 'mailboxes') return { mailboxes: await mailboxes() };
    if (action === 'thread') {
      if (!account.local || !valid(p.id)) throw fail(400);
      const result = await run(['pimdir', 'thread', ...scope, '--', p.id]);
      return { messages: result.hits.slice(0, 100).map(row => ({ ...brief(row),
        mailbox: row.mailboxes?.[0] })), count: result.count ?? result.hits.length };
    }
    if (action === 'list' || action === 'read') {
      if (!valid(p.mailbox)) throw fail(400);
      const target = [...scope, opt('mailbox', p.mailbox)];
      if (action === 'list') {
        if (p.page !== undefined && !valid(p.page, 1024)) throw fail(400);
        const result = await run(['envelope', 'list', ...target, '--page-size=25', ...(p.page ? [opt('page-token', p.page)] : [])]);
        return { messages: result.envelopes.map(brief), nextPage: result.nextPage, errorCount: result.errors?.length ?? 0 };
      }
      if (!valid(p.id)) throw fail(400);
      const row = await run(['message', 'read', ...target, '--', p.id]);
      const text = typeof row.text === 'string' ? row.text : '';
      return { ...brief(row), to: row.headers?.to ?? [], cc: row.headers?.cc ?? [], text: text.slice(0, 80000),
        truncated: text.length > 80000, htmlOnly: !text && Boolean(row.html) };
    }
    if (!['draft', 'review'].includes(action)) throw fail(404);
    if (!account.local) throw fail(403);
    const base = ['message', p.reply ? 'reply' : 'compose', ...scope, ...replyArgs(p.reply), '--signature='];
    const source = p.reply ? ['--', p.reply.id] : [];
    if (action === 'draft') {
      if (p.all === true && p.reply) base.push('--all');
      return template(await run([...base, ...source]));
    }
    const composed = form(p);
    const sent = (await mailboxes()).filter(row => row.role === 'sent' && valid(row.id));
    if (sent.length !== 1) throw fail(409);
    const explicit = [opt('to', composed.to), ...(composed.cc ? [opt('cc', composed.cc)] : []),
      ...(composed.bcc ? [opt('bcc', composed.bcc)] : []), opt('subject', composed.subject)];
    if (p.reply) explicit.push('--posting-style=none');
    const preview = template(await run([...base, ...explicit, ...source], composed.body));
    if (!email(preview.from?.email) || !preview.to.length || ![...preview.to, ...preview.cc, ...preview.bcc].every(row => email(row.email))) throw fail(409);
    // Use only the reviewed, canonical addresses. Reply without --all derives no Cc.
    const recipients = ['to', 'cc', 'bcc'].filter(key => preview[key].length)
      .map(key => opt(key, preview[key].map(row => row.email).join(',')));
    for (const [key, item] of drafts) if (item.until <= Date.now()) drafts.delete(key);
    if (drafts.size >= 100) throw fail(503);
    const token = randomUUID();
    const args = [...base, opt('from', preview.from.email), ...recipients, opt('subject', preview.subject),
      ...(p.reply ? ['--posting-style=none'] : []), '--send', opt('save', sent[0].id), ...source];
    drafts.set(token, { until: Date.now() + ttl, args, body: preview.body });
    setTimeout(() => drafts.delete(token), ttl).unref();
    return { token, preview: { ...preview, from: { email: preview.from.email } } };
  };
}

function template(value) {
  return { from: value.from, to: addresses(value.to), cc: addresses(value.cc), bcc: addresses(value.bcc),
    subject: value.subject ?? '', body: value.body ?? '' };
}
