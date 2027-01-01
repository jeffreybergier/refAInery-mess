#!/usr/bin/env node
import { appendFileSync, readFileSync, statSync } from 'node:fs';
import { basename } from 'node:path';
const [configFlag, config, json, command, subcommand, ...args] = process.argv.slice(2);
if (configFlag !== '--config' || json !== '--json' || !config) process.exit(2);
const log = readFileSync(config, 'utf8');
const value = key => args.find(arg => arg.startsWith(`--${key}=`))?.slice(key.length + 3);
const account = value('account');
const from = { email: 'sender@example.test' }, alice = { email: 'alice@example.test' };
const subject = 'Fixture email';
const row = { id: '17', subject, from: [alice], to: [from], flags: [] };
const mailboxes = [{ id: `${account}/inbox`, role: 'inbox', coverage: { since: null, until: null } },
  { id: `${account}/sent`, role: 'sent' }, { id: `${account}/trash`, role: 'trash' }];
let data;
switch (`${command} ${subcommand}`) {
  case 'account list': data = { accounts: ['first', 'second'].map(name => ({ name, backends: ['pimdir'] })) }; break;
  case 'mailbox list': case 'pimdir mailbox': data = { mailboxes }; break;
  case 'envelope list': data = { envelopes: value('mailbox') === `${account}/inbox` ? [row] : [], nextPage: null }; break;
  case 'message read': data = { ...row, text: `Body for ${account}`, html: `<p>Body for ${account}</p>`, headers: { to: [from], cc: [] },
    parts: [{ id: '2', role: 'attachment', filename: 'fixture.bin', size: 3 }, { id: '3', role: 'attachment', size: 25 * 1024 * 1024 + 1 }] }; break;
  case 'pimdir search': data = { hits: [{ ...row, mailboxes: [mailboxes[0].id] }], coverage: { complete: false, bodiless: 1 }, nextPage: null }; break;
  case 'attachment download': data = { id: args.at(-1), data: 'AAEC', size: 3 }; break;
  case 'flag add': case 'message move': data = { count: 1, queued: true, errors: [] }; break;
  case 'pimdir thread': data = { count: 1, hits: [{ ...row, mailboxes: [mailboxes[0].id] }] }; break;
  case 'message compose':
  case 'message reply':
  case 'message forward': {
    const body = readFileSync(0, 'utf8');
    const subjectValue = value('subject') ?? (subcommand === 'reply' ? `Re: ${subject}` : subcommand === 'forward' ? `Fwd: ${subject}` : '');
    if (args.includes('--send')) {
      appendFileSync(log, `${JSON.stringify({ subcommand, account, mailbox: value('mailbox'), save: value('save'),
        to: value('to'), cc: value('cc'), bcc: value('bcc'), subject: subjectValue, id: args.at(-1), body,
        attach: args.filter(arg => arg.startsWith('--attach=')).map(arg => arg.slice('--attach='.length)) })}\n`);
      data = { saved: true, queued: true, sent: false };
    } else {
      const address = key => value(key)?.split(',').map(email => ({ email })) ?? [];
      const attachments = args.filter(arg => arg.startsWith('--attach=')).map(arg => {
        const path = arg.slice('--attach='.length);
        return { filename: basename(path), mime: null, size: statSync(path).size };
      });
      data = { from, to: address('to').length ? address('to') : subcommand === 'reply' ? [alice] : [], cc: address('cc'),
        bcc: address('bcc'), subject: subjectValue, body, attachments };
    }
    break;
  }
  case 'pimdir queue list': {
    data = process.env.MESS_QUEUE ? JSON.parse(process.env.MESS_QUEUE) : { actions: [], parked: [], refused: [], errors: [] };
    break;
  }
  default: process.exit(2);
}
console.log(JSON.stringify(data));
