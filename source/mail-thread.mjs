import { brief, opt, readMail, valid } from './mail-client.mjs';
import { bounded, docFormat, nonReady, selectors } from './document-wire.mjs';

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
  for (let i = messages.length; i > 0 && Date.now() < deadline;) {
    // Newest first for acquisition only; wire order remains unchanged.
    const wave = messages.slice(Math.max(0, i - 4), i);
    i -= wave.length;
    await Promise.all(wave.map(async message => {
      if (message.document.state !== 'pending') return;
      try {
        const {document} = await readMail(run, [...scope, opt('mailbox', message.mailbox)], 'read', {id:message.id, format});
        message.document = document;
      } catch (error) {
        if (error.status === 404 || error.status === 503) message.document = nonReady('unavailable');
        else throw error;
      }
    }));
  }
  return bounded(response, messages);
}
