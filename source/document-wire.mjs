import { createHash } from 'node:crypto';
import { canonical, literal, maxDocumentBytes, profile } from './document-text.mts';

export { profile };
export const docFormat = 'doc-v1';
export const responseLimit = 1024 * 1024;
export const jsonBytes = value => Buffer.byteLength(JSON.stringify(value));
export const nonReady = state => ({ profile, state });
export const problem = status => Object.assign(new Error('Document request unavailable.'), { status });
export const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const preview = value => canonical(value).slice(0,512).toWellFormed();
export const plainDocument = value => typeof value !== 'string' ? nonReady('unavailable') :
  Buffer.byteLength(value) > maxDocumentBytes ? nonReady('oversized') : literal(value);

function uint(value, max) {
  if (typeof value === 'string' && /^(?:0|[1-9]\d{0,7})$/u.test(value)) value = Number(value);
  if (!Number.isSafeInteger(value) || value < 0 || value > max) throw problem(400);
  return value;
}

export function selectors(input, allowed = []) {
  const { format, revision, offset, part } = input;
  if (format !== undefined && format !== docFormat ||
      ['revision', 'offset', 'part'].some(k => input[k] !== undefined && (format !== docFormat || !allowed.includes(k))) ||
      (revision === undefined) !== (offset === undefined) ||
      (revision !== undefined && (typeof revision !== 'string' || !/^[0-9a-f]{64}$/u.test(revision)))) throw problem(400);
  return { format, revision, offset: offset === undefined ? 0 : uint(offset, maxDocumentBytes),
    part: part === undefined ? undefined : uint(part, 63) };
}

// @relation(RF-SW-DOC-007, scope=line, role=Implementation)
export function documentPage(value, { revision: expected, offset = 0 } = {}) {
  if (typeof value !== 'string') {
    if (expected !== undefined) throw problem(409);
    return value ?? nonReady('unavailable');
  }
  const markdown = canonical(value), bytes = Buffer.byteLength(markdown);
  if (bytes > maxDocumentBytes) return documentPage(nonReady('oversized'), {revision: expected});
  const assets = [], revision = digest([profile, markdown, assets]);
  if (expected !== undefined && expected !== revision) throw problem(409);
  const data = Buffer.from(markdown);
  const interior = i => (data[i] & 0xc0) === 0x80;
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > bytes || interior(offset)) throw problem(400);
  let end = Math.min(offset + 65536, bytes);
  while (interior(end)) end--;
  return { profile, state: 'ready', revision, bytes, offset, nextOffset: end < bytes ? end : null,
    markdown: data.toString('utf8', offset, end), assets };
}

// Reserve metadata first. Demote only body slots, keeping order/cursors and
// accounting for the actual JSON escaping overhead, not just decoded bytes.
export function bounded(result, slots = []) {
  const pages = [];
  for (const slot of slots) {
    if (slot.document?.markdown === undefined) continue;
    const page = slot.document;
    const { offset, nextOffset, markdown, ...descriptor } = page;
    slot.document = descriptor;
    pages.push({slot, page, extra: jsonBytes(page) - jsonBytes(descriptor)});
  }
  let remaining = responseLimit - jsonBytes(result);
  if (remaining < 0) throw problem(413);
  for (const {slot, page, extra} of pages) if (extra <= remaining) {
    slot.document = page;
    remaining -= extra;
  }
  return result;
}
