export const messageTypes = ['m.room.message', 'm.room.encrypted', 'm.sticker'];
export const mediaLimit = 8 * 1024 * 1024;
export const validEvent = id => typeof id === 'string' && /^\$[^\s/\x00-\x1f\x7f]{1,499}$/u.test(id);
const mediaKinds = new Map([['m.image', 'image'], ['m.video', 'video'], ['m.audio', 'audio'], ['m.file', 'file']]);
const labels = { image: 'Image', video: 'Video', audio: 'Audio', file: 'File', sticker: 'Sticker' };
export const text = (value, length) => typeof value === 'string' ? value.slice(0, length) : '';
export const problem = (status, message = 'Matrix content unavailable.') => Object.assign(new Error(message), { status });
export const relation = event => event.content?.['m.relates_to'];
export const redacted = event => Boolean(event.unsigned?.redacted_because);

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
const entities = new Map(Object.entries({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' }));
const unescape = value => value.replace(/&(#x[\da-f]{1,6}|#\d{1,7}|amp|lt|gt|quot|apos|nbsp);/giu, (raw, code) => {
  if (!code.startsWith('#')) return entities.get(code) ?? raw;
  const hex = code[1].toLowerCase() === 'x';
  const point = Number.parseInt(code.slice(hex ? 2 : 1), hex ? 16 : 10);
  return point > 0 && point <= 0x10ffff && !(point >= 0xd800 && point <= 0xdfff) ? String.fromCodePoint(point) : '\ufffd';
});

// Parse only the text, line breaks and image tags used by inline emotes. Unsupported
// markup falls back to the event's plain body; no parsed HTML crosses the RPC boundary.
function inlineParts(content) {
  const html = content.formatted_body;
  if (!['m.text', 'm.emote', 'm.notice'].includes(content.msgtype) || content.format !== 'org.matrix.custom.html' ||
      typeof html !== 'string' || html.length > 12000 || !html.includes('data-mx-emoticon')) return;
  const tag = /([^<]+)|<br\s*\/?>|<img((?:\s+[a-z][a-z0-9-]*(?:\s*=\s*(?:"[^"<>]*"|'[^'<>]*'))?)*)\s*\/?>/iyu;
  const attr = /\s+([a-z][a-z0-9-]*)(?:\s*=\s*(?:"([^"<>]*)"|'([^'<>]*)'))?/giu;
  const parts = [];
  let pos = 0, hasEmoji = false;
  while (pos < html.length) {
    const token = tag.exec(html);
    if (!token) return;
    pos = tag.lastIndex;
    if (token[2] === undefined) {
      const value = token[1] === undefined ? '\n' : unescape(token[1]);
      const last = parts.at(-1);
      if (last?.text !== undefined) last.text += value;
      else parts.push({ text: value });
    } else {
      const attrs = new Map();
      for (const [, name, double, single] of token[2].matchAll(attr)) {
        const key = name.toLowerCase();
        if (attrs.has(key)) return;
        attrs.set(key, unescape(double ?? single ?? ''));
      }
      if (!attrs.has('data-mx-emoticon')) return;
      parts.push({ emoji: text(attrs.get('alt'), 180) || '[Emoji]', ref: refFor(attrs.get('src')) });
      hasEmoji = true;
    }
    if (parts.length > inlineLimit) return;
  }
  if (hasEmoji) return parts;
}

// @relation(RF-SW-MESS-014, RF-SW-MESS-015, scope=range_start, role=Implementation)
export function mediaInfo(event, index) {
  if (redacted(event) || Object.hasOwn(event, 'state_key') || relation(event)?.rel_type === 'm.replace') return;
  const content = revision(event) ?? event.content ?? {};
  if (index !== undefined) {
    const part = event.type === 'm.room.message' && inlineParts(content)?.[index];
    if (part?.ref) return { kind: 'sticker', name: part.emoji, ref: part.ref };
    return;
  }
  const kind = event.type === 'm.sticker' ? 'sticker' : event.type === 'm.room.message' ? mediaKinds.get(content.msgtype) : undefined;
  if (!kind) return;
  const name = text(content.filename || content.body, 180) || labels[kind];
  return { kind, name, ref: !content.file ? refFor(content.url) : undefined };
}

export function project(event, members) {
  const id = event.event_id, rel = relation(event);
  if (!validEvent(id) || !Number.isFinite(event.origin_server_ts) || !messageTypes.includes(event.type) ||
      Object.hasOwn(event, 'state_key') || rel?.rel_type === 'm.replace') return;
  const result = { id, sender: members?.get(event.sender) || text(event.sender, 200) || 'Unknown sender', timestamp: event.origin_server_ts };
  if (redacted(event)) return { ...result, text: '[Removed message]', redacted: true };
  if (event.type === 'm.room.encrypted') return { ...result, text: '[Encrypted message]' };
  const revised = revision(event);
  const content = revised ?? event.content ?? {};
  const attachment = mediaInfo(event);
  result.text = attachment ? `[${labels[attachment.kind]}]` : ['m.text', 'm.emote', 'm.notice'].includes(content.msgtype) ?
    text(content.body, 3000) : '[Unavailable message]';
  if (attachment) {
    result.media = { kind: attachment.kind, name: attachment.name, available: !!attachment.ref };
    if (attachment.kind === 'image' && content.filename && content.body !== content.filename)
      result.text = text(content.body, 3000) || result.text;
  }
  else if (event.type === 'm.room.message') {
    const parts = inlineParts(content);
    if (parts) result.parts = parts.map(part => part.emoji ? { emoji: part.emoji, available: !!part.ref } : part);
  }
  if (revised) result.edited = true;
  const replyTo = rel?.['m.in_reply_to']?.event_id;
  if (rel?.is_falling_back !== true && validEvent(replyTo)) result.replyTo = replyTo;
  if (rel?.rel_type === 'm.thread' && validEvent(rel.event_id)) result.threadRoot = rel.event_id;
  return result;
}

export async function mediaBytes(response) {
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw problem(response.status === 404 ? 404 : 503);
  }
  if (Number(response.headers.get('content-length')) > mediaLimit) {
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
      if (length > mediaLimit) throw problem(413, 'Matrix media exceeds the preview limit.');
      parts.push(value);
    }
    return Buffer.concat(parts, length).toString('base64');
  } finally { await reader.cancel().catch(() => {}); }
}
// @relation(RF-SW-MESS-014, RF-SW-MESS-015, scope=range_end)
