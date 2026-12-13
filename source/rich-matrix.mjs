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

// @relation(RF-SW-MESS-014, RF-SW-MESS-015, scope=range_start, role=Implementation)
export function mediaInfo(event) {
  if (redacted(event) || Object.hasOwn(event, 'state_key') || relation(event)?.rel_type === 'm.replace') return;
  const content = revision(event) ?? event.content ?? {};
  const kind = event.type === 'm.sticker' ? 'sticker' : event.type === 'm.room.message' ? mediaKinds.get(content.msgtype) : undefined;
  if (!kind) return;
  const name = text(content.filename || content.body, 180) || labels[kind];
  const match = !content.file && typeof content.url === 'string' && content.url.length <= 600 &&
    /^mxc:\/\/((?:[a-zA-Z\d](?:[a-zA-Z\d-]*[a-zA-Z\d])?(?:\.[a-zA-Z\d](?:[a-zA-Z\d-]*[a-zA-Z\d])?)*|\[[a-fA-F\d:]+\])(?::\d{1,5})?)\/([a-zA-Z\d_-]{1,255})$/u.exec(content.url);
  return { kind, name, ref: match ? match.slice(1) : null };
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
  if (attachment) result.media = { kind: attachment.kind, name: attachment.name, available: !!attachment.ref };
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
