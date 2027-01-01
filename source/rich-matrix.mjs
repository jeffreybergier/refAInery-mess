import { canonical } from './document-text.mts';
import { convertHtml } from './document-html.mts';
import { documentPage, docFormat, nonReady, plainDocument, preview } from './document-wire.mjs';

export const messageTypes = ['m.room.message', 'm.room.encrypted', 'm.sticker'];
export const mediaLimit = 8 * 1024 * 1024;
export const validEvent = id => typeof id === 'string' && /^\$[^\s/\x00-\x1f\x7f]{1,499}$/u.test(id);
const mediaKinds = new Map([['m.image', 'image'], ['m.video', 'video'], ['m.audio', 'audio'], ['m.file', 'file']]);
const labels = { image: 'Image', video: 'Video', audio: 'Audio', file: 'File', sticker: 'Sticker' };
export const text = (value, length) => typeof value === 'string' ? value.slice(0, length) : '';
export const problem = (status, message = 'Matrix content unavailable.') => Object.assign(new Error(message), { status });
export const relation = event => event.content?.['m.relates_to'];
export const redacted = event => Boolean(event.unsigned?.redacted_because);
// Private marker for an upstream response that still bundles a withdrawn edit.
export const staleEdit = Symbol('stale-edit');

function revision(event) {
  const edit = event.unsigned?.['m.relations']?.['m.replace'];
  const content = edit?.content?.['m.new_content'];
  if (event.type === 'm.room.message' && edit && !redacted(edit) && edit.type === event.type && edit.sender === event.sender &&
      !Object.hasOwn(edit, 'state_key') && (!edit.room_id || edit.room_id === event.room_id) &&
      relation(edit)?.rel_type === 'm.replace' && relation(edit).event_id === event.event_id &&
      content && typeof content === 'object' && !Array.isArray(content)) return content;
}

const inlineLimit = 64;
export const inlineIndex = index => Number.isInteger(index) && index >= 0 && index < inlineLimit;
export const refFor = url => typeof url === 'string' && url.length <= 600 ?
  /^mxc:\/\/((?:[a-zA-Z\d](?:[a-zA-Z\d-]*[a-zA-Z\d])?(?:\.[a-zA-Z\d](?:[a-zA-Z\d-]*[a-zA-Z\d])?)*|\[[a-fA-F\d:]+\])(?::\d{1,5})?)\/([a-zA-Z\d_-]{1,255})$/u.exec(url)?.slice(1) : undefined;
const textual = content => ['m.text', 'm.emote', 'm.notice'].includes(content.msgtype);
function replyTarget(event) {
  const rel = relation(event), id = rel?.['m.in_reply_to']?.event_id;
  return rel?.is_falling_back !== true && validEvent(id) && id !== event.event_id ? id : undefined;
}
function richContent(event, content, documents) {
  const html = content.formatted_body;
  if (event.type !== 'm.room.message' || content.format !== 'org.matrix.custom.html' || typeof html !== 'string' ||
      (!documents && !/data-mx-emoticon/iu.test(html))) return;
  return convertHtml(html, {chat:textual(content), omitReply:!!replyTarget(event)});
}

// @relation(RF-SW-MESS-014, RF-SW-MESS-015, scope=range_start, role=Implementation)
export function mediaInfo(event, index) {
  if (redacted(event) || event[staleEdit] || Object.hasOwn(event, 'state_key') || relation(event)?.rel_type === 'm.replace') return;
  const content = revision(event) ?? event.content ?? {};
  if (index !== undefined) {
    const part = richContent(event, content, false)?.parts?.[index];
    const ref = refFor(part?.source);
    if (ref) return { kind: 'sticker', name: part.emoji, ref };
    return;
  }
  const kind = event.type === 'm.sticker' ? 'sticker' : event.type === 'm.room.message' ? mediaKinds.get(content.msgtype) : undefined;
  if (!kind) return;
  const name = text(content.filename || content.body, 180) || labels[kind];
  return { kind, name, ref: !content.file ? refFor(content.url) : undefined };
}

// @relation(RF-SW-MESS-DOC-005, RF-SW-MESS-DOC-006, scope=line, role=Implementation)
export function project(event, members, options = {}) {
  const id = event.event_id, rel = relation(event);
  if (!validEvent(id) || !Number.isFinite(event.origin_server_ts) || !messageTypes.includes(event.type) ||
      Object.hasOwn(event, 'state_key') || rel?.rel_type === 'm.replace') return;
  const documents = options.format === docFormat;
  const result = { id, sender: members?.get(event.sender) || text(event.sender, 200) || 'Unknown sender', timestamp: event.origin_server_ts };
  let source = nonReady('unavailable'), parts;
  const replyTo = replyTarget(event);
  if (documents || !redacted(event)) {
    if (replyTo) result.replyTo = replyTo;
    if (rel?.rel_type === 'm.thread' && validEvent(rel.event_id)) result.threadRoot = rel.event_id;
  }
  if (redacted(event)) {
    result.text = source = '[Removed message]';
    result.redacted = true;
    if (documents) result.parts = [];
  } else if (event[staleEdit]) {
    result.text = '[Message update pending]';
    source = nonReady('pending');
  } else if (event.type === 'm.room.encrypted') result.text = '[Encrypted message]';
  else {
    const revised = revision(event), content = revised ?? event.content ?? {}, attachment = mediaInfo(event);
    if (revised) result.edited = true;
    const caption = attachment && content.filename && content.body !== content.filename;
    let body = (caption || !attachment && textual(content)) && typeof content.body === 'string' ? canonical(content.body) : undefined;
    if (documents && replyTo) body = body?.replace(/^(?:>[^\n]*\n)+\n/u, '');
    const rich = (textual(content) || caption) && richContent(event, content, documents);
    const converted = rich?.state === 'ready' && (rich.markdown.trim() || rich.parts?.length || body === undefined);
    source = converted ? rich.markdown : body !== undefined ? plainDocument(body) :
      nonReady(rich?.state === 'oversized' ? 'oversized' : 'unavailable');
    if (attachment) result.media = {kind:attachment.kind,name:attachment.name,available:!!attachment.ref};
    result.text = body ?? (documents && rich?.quote || (attachment ? `[${labels[attachment.kind]}]` : '[Unavailable message]'));
    parts = rich?.parts;
    if (parts && !documents) result.parts = parts.map(part => part.emoji ?
      {emoji:part.emoji,available:!!refFor(part.source)} : {text:text(part.legacy,3000)});
  }
  if (!documents) { result.text = text(result.text,3000); return result; }
  if (options.part !== undefined) {
    const part = parts?.[options.part];
    if (!part || part.markdown === undefined) throw problem(404);
    return { document:documentPage(part.markdown, options) };
  }
  const document = documentPage(source, options);
  if (options.revision !== undefined) return {document};
  if (parts) result.parts = parts.map(part => part.emoji ?
    {emoji:part.emoji,available:!!refFor(part.source)} : {document:documentPage(part.markdown)});
  return { ...result, text:preview(result.text), document };
}

export async function mediaBytes(response, raw = false, limit = mediaLimit) {
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw problem(response.status === 404 ? 404 : 503);
  }
  if (Number(response.headers.get('content-length')) > limit) {
    await response.body.cancel();
    throw problem(413, 'Matrix media exceeds the preview limit.');
  }
  const reader = response.body.getReader(), parts = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > limit) throw problem(413, 'Matrix media exceeds the preview limit.');
      parts.push(value);
    }
    const bytes = Buffer.concat(parts, length);
    return raw ? bytes : bytes.toString('base64');
  } finally { await reader.cancel().catch(() => {}); }
}
// @relation(RF-SW-MESS-014, RF-SW-MESS-015, scope=range_end)
