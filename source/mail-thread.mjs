import { brief, opt, readMail, valid } from './mail-client.mjs';
import { bounded, docFormat, jsonBytes, nonReady, responseLimit, selectors } from './document-wire.mjs';

// @relation(RF-SW-MESS-DOC-002, scope=line, role=Implementation)
export async function mailThread(run, scope, p) {
  const {format} = selectors(p);
  if (format === docFormat && Object.keys(p).some(key=>!['account','id','format'].includes(key))) throw fail(400);
  const result = await run(['pimdir', 'thread', ...scope, '--', p.id]);
  const messages = result.hits.slice(0, 100).map(row => ({...brief(row), mailbox:row.mailboxes?.[0]}));
  const response = {messages, count:result.count ?? result.hits.length};
  if (format !== docFormat) return response;
  for (const message of messages) message.document = nonReady(valid(message.mailbox) && valid(message.id) ? 'pending' : 'unavailable');
  const deadline = Date.now() + 6000;
  const manifests = new Map();
  let budget = responseLimit;
  for (let i = messages.length; i > 0 && Date.now() < deadline;) {
    // Newest first for acquisition only; wire order remains unchanged.
    const wave = messages.slice(Math.max(0, i - 4), i);
    i -= wave.length;
    await Promise.all(wave.map(async message => {
      if (message.document.state !== 'pending') return;
      try {
        const {document, attachments} = await readMail(run, [...scope, opt('mailbox', message.mailbox)], 'read', {id:message.id, format});
        message.document = document;
        if (attachments) {
          const bytes = jsonBytes({attachments}) - 1; // comma replaces the opening brace, no closing brace
          if (bytes <= budget) {
            manifests.set(message, {attachments, bytes});
            budget -= bytes;
          }
        }
      } catch (error) {
        if (error.status === 404 || error.status === 503) message.document = nonReady('unavailable');
        else throw error;
      }
    }));
  }
  // Documents take precedence. HELM can read a selected placement exactly
  // when a complete manifest did not fit; a partial list would be misleading.
  bounded(response, messages);
  let remaining = responseLimit - jsonBytes(response);
  for (const [message, {attachments, bytes}] of manifests) {
    if (bytes > remaining) continue;
    message.attachments = attachments;
    remaining -= bytes;
  }
  return response;
}
