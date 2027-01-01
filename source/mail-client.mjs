import { bounded, docFormat, selectors } from './document-wire.mjs';
import { missingBody, selectMail } from './mail-document.mjs';

export const fail = status => Object.assign(new Error('Mail request unavailable.'), { status });
export const valid = (value, max = 512) => typeof value === 'string' && value.length > 0 &&
  value.length <= max && value.isWellFormed() && !/[\x00-\x1f\x7f]/u.test(value);
export const opt = (key, value) => `--${key}=${value}`;
const hasFlag = (row, name) => row.flags?.some(flag => flag.iana === name) === true;
export const brief = row => ({ id: row.id, subject: row.subject, from: row.from, to: row.to,
  date: row.date, seen: hasFlag(row, 'seen'), flagged: hasFlag(row, 'flagged') });

const textPage = 80000;
export const maxAttachment = 25 * 1024 * 1024;
const date = value => valid(value, 64) && Number.isFinite(Date.parse(value)) ? value : null;
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : 0;
const bounds = row => ({ since: date(row.since), until: date(row.until) });
const pageArgs = page => {
  if (page !== undefined && !valid(page, 1024)) throw fail(400);
  return ['--page-size=25', ...(page ? [opt('page-token', page)] : [])];
};

// @relation(RF-SW-MAIL-004, scope=line, role=Implementation)
export async function discoverMailboxes(run, scope, local) {
  const args = local ? ['pimdir', 'mailbox', 'list'] : ['mailbox', 'list'];
  const { mailboxes } = await run([...args, ...scope]);
  return mailboxes.map(({ id, name, role, coverage, round }) => ({ id, name, role,
    coverage: local && coverage ? { ...bounds(coverage), closedAt: date(coverage.closedAt) } : null,
    syncing: local && Boolean(round) }));
}

function phrase(term) {
  if (!valid(term) || /["\\]/u.test(term) || !term.trim()) throw fail(400);
  return `"${term}"`;
}

export async function searchMail(run, scope, local, p) {
  if (!['from', 'subject', 'body'].includes(p.field)) throw fail(400);
  if (!local && p.field === 'body') throw fail(422);
  const term = phrase(p.query);
  const page = pageArgs(p.page);
  if (!local) {
    const result = await run(['envelope', 'search', ...scope, opt('mailbox', p.mailbox), ...page, '--', `${p.field} ${term}`]);
    return { messages: result.envelopes.map(brief), nextPage: result.nextPage, coverage: null, errorCount: result.errors?.length ?? 0 };
  }
  const folderScope = phrase(p.mailbox);
  const folder = (await discoverMailboxes(run, scope, local)).find(row => row.id === p.mailbox);
  if (!folder) throw fail(404);
  const result = await run(['pimdir', 'search', ...scope, ...page, '--', `folder:${folderScope} and ${p.field}:${term}`]);
  const c = result.coverage;
  // A locally complete answer can still describe a mailbox with no closed sync round.
  const since = date(c?.since) ?? folder.coverage?.since ?? null;
  const until = date(c?.until) ?? folder.coverage?.until ?? null;
  const filling = c?.filling === true || folder.syncing;
  const historyUnknown = !folder.coverage;
  const coverage = c ? { since, until, filling, historyUnknown,
    complete: c.complete === true && !since && !until && !filling && !historyUnknown,
    bodiless: count(c.bodiless), unreadable: count(c.missing) + count(c.encrypted) + count(c.unparseable),
    behind: count(c.behind), unindexed: count(c.unindexed) } : null;
  return { messages: result.hits.filter(row => row.mailboxes?.includes(p.mailbox)).map(brief), nextPage: result.nextPage,
    coverage, errorCount: result.errors?.length ?? 0 };
}

function textChunk(value, offset = 0, limit = textPage) {
  const text = typeof value === 'string' ? value.toWellFormed() : '';
  if (offset > text.length || /[\uDC00-\uDFFF]/u.test(text[offset] ?? '')) throw fail(400);
  let end = offset + limit;
  if (/[\uDC00-\uDFFF]/u.test(text[end] ?? '')) end--;
  return { text: text.slice(offset, end), nextOffset: end < text.length ? end : null };
}

function attachments(row) {
  return (Array.isArray(row.parts) ? row.parts : []).filter(part => ['attachment', 'inline'].includes(part?.role) && valid(part.id, 80))
    .map(({ id, filename, mime, size }) => ({ id, name: valid(filename, 512) ? filename : 'Attachment',
      mime: valid(mime, 128) ? mime : null, size: Number.isSafeInteger(size) && size >= 0 ? size : null,
      tooLarge: size > maxAttachment }));
}

export async function exactMail(run, target, id) {
  if (!valid(id)) throw fail(400);
  const row = await run(['message', 'read', ...target, '--', id]);
  if (row?.id !== id) throw fail(404);
  return row;
}

// @relation(RF-SW-MAIL-005, RF-SW-MESS-DOC-002, RF-SW-MAIL-DOC-001, scope=line, role=Implementation)
export async function readMail(run, target, action, p) {
  if (!valid(p.id)) throw fail(400);
  const read = () => exactMail(run, target, p.id);
  if (action === 'content' && p.format === 'text' && p.revision === undefined && p.part === undefined &&
      typeof p.offset === 'string' && /^\d{1,8}$/u.test(p.offset)) return textChunk((await read()).text, Number(p.offset), 256 * 1024);
  if (action === 'attachment' && (p.format !== undefined || p.revision !== undefined || p.offset !== undefined)) throw fail(400);
  const options = action === 'attachment' ? {} : selectors(p, action === 'content' ? ['revision','offset'] : []);
  if (options.format === docFormat) {
    if (Object.keys(p).some(key => !['id','account','mailbox','format', ...(action === 'content' ? ['revision','offset'] : [])].includes(key))) throw fail(400);
    let row, document;
    try { row = await read(); }
    catch (error) { document = missingBody(error, options); }
    document ??= selectMail(row, options).document;
    if (action === 'content') return {document};
    const result = { ...brief(row ?? {id:p.id}), to: row?.headers?.to ?? [], cc: row?.headers?.cc ?? [],
      ...(row ? {attachments: attachments(row)} : {}), document };
    return bounded(result, [result]);
  }
  if (action === 'attachment') {
    if (!valid(p.part, 80)) throw fail(400);
    const part = attachments(await read()).find(row => row.id === p.part);
    if (!part) throw fail(404);
    if (part.tooLarge) throw fail(413);
    const result = await run(['attachment', 'download', ...target, '--stdout', '--', p.id, part.id]);
    if (result.id !== part.id || typeof result.data !== 'string' || !Number.isSafeInteger(result.size) || result.size < 0) throw fail(503);
    if (result.size > maxAttachment || result.data.length > Math.ceil(maxAttachment / 3) * 4) throw fail(413);
    const bytes = Buffer.from(result.data, 'base64');
    if (bytes.length > maxAttachment) throw fail(413);
    if (bytes.length !== result.size || bytes.toString('base64') !== result.data) throw fail(503);
    return { name: part.name, data: result.data };
  }
  if (action === 'content') throw fail(400);
  const row = await read();
  const chunk = textChunk(row.text);
  return { ...brief(row), to: row.headers?.to ?? [], cc: row.headers?.cc ?? [], ...chunk,
    truncated: chunk.nextOffset !== null, attachments: attachments(row) };
}

// @relation(RF-SW-MAIL-006, scope=line, role=Implementation)
export async function triageMail(run, scope, local, action, p) {
  if (!local) throw fail(403);
  if (!valid(p.id)) throw fail(400);
  let args;
  if (action === 'flag') {
    if (!['seen', 'flagged'].includes(p.flag) || typeof p.value !== 'boolean') throw fail(400);
    args = ['flag', p.value ? 'add' : 'remove', ...scope, opt('mailbox', p.mailbox), opt('flag', p.flag)];
  } else {
    const byRole = p.role !== undefined;
    if (byRole ? !['archive', 'trash'].includes(p.role) || p.destination !== undefined : !valid(p.destination)) throw fail(400);
    const folders = await discoverMailboxes(run, scope, local);
    if (!folders.some(row => row.id === p.mailbox)) throw fail(404);
    const destinations = folders.filter(row => valid(row.id) && (byRole ? row.role === p.role : row.id === p.destination));
    if (destinations.length !== 1) throw fail(byRole ? 409 : 404);
    if (destinations[0].id === p.mailbox) throw fail(400);
    args = ['message', 'move', ...scope, opt('from', p.mailbox), opt('to', destinations[0].id)];
  }
  const result = await run([...args, '--', p.id]);
  if (result.count !== 1 || result.errors?.length || typeof result.queued !== 'boolean') throw fail(503);
  return { status: result.queued ? 'queued' : 'applied' };
}

function rowDate(value) {
  if (!valid(value, 64) || !Number.isFinite(Date.parse(value))) return null;
  return value;
}

// @relation(RF-SW-MAIL-007, scope=line, role=Implementation)
export async function outboxMail(run, scope, local) {
  if (!local) throw fail(403);
  const result = await run(['pimdir', 'queue', 'list', ...scope]);
  const pick = row => ({
    id: Number.isSafeInteger(row?.row) ? row.row : null,
    handle: valid(row?.handle, 256) ? row.handle : null,
    kind: valid(row?.kind, 64) ? row.kind : 'unknown',
    subject: valid(row?.subject, 512) ? row.subject : null,
    collection: valid(row?.collection, 512) ? row.collection : null,
    itemId: valid(row?.itemId, 128) ? row.itemId : null,
    linkId: valid(row?.linkId, 128) ? row.linkId : null,
    queuedAt: rowDate(row?.queuedAt),
    attempts: Number.isSafeInteger(row?.attempts) && row.attempts >= 0 ? row.attempts : 0,
    unconfirmed: row?.unconfirmed === true,
    error: valid(row?.error, 512) ? row.error : null,
  });
  const rows = [];
  for (const row of result?.actions ?? []) rows.push({ ...pick(row), state: row?.unconfirmed === true ? 'unconfirmed' : 'pending' });
  for (const row of result?.parked ?? []) rows.push({ ...pick(row), state: 'parked' });
  const refused = (result?.refused ?? [])
    .filter(row => row && valid(row.collection, 512) && valid(row.source, 128) && valid(row.reason, 512) && valid(row.itemId, 128))
    .map(row => ({ collection: row.collection, itemId: row.itemId, source: row.source, reason: row.reason,
      refusedAt: rowDate(row.refusedAt) }));
  return { rows, refused, errorCount: Array.isArray(result?.errors) ? result.errors.length : 0 };
}
