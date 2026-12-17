#!/usr/bin/env node
import { appendFileSync, readFileSync } from 'node:fs';
const [configFlag, config, json, command, subcommand, ...args] = process.argv.slice(2);
if (configFlag !== '--config' || json !== '--json' || !config) process.exit(2);
const log = readFileSync(config, 'utf8');
const value = key => args.find(arg => arg.startsWith(`--${key}=`))?.slice(key.length + 3);
const account = value('account');
const from = { email: 'sender@example.test' }, alice = { email: 'alice@example.test' };
const subject = 'Fixture email';
const row = { id: '17', subject, from: [alice], to: [from], flags: [] };
const mailboxes = [{ id: `${account}/inbox`, role: 'inbox' }, { id: `${account}/sent`, role: 'sent' }];
let data;
switch (`${command} ${subcommand}`) {
  case 'account list': data = { accounts: ['first', 'second'].map(name => ({ name, backends: ['pimdir'] })) }; break;
  case 'mailbox list': data = { mailboxes }; break;
  case 'envelope list': data = { envelopes: value('mailbox') === `${account}/inbox` ? [row] : [], nextPage: null }; break;
  case 'message read': data = { ...row, text: `Body for ${account}`, headers: { to: [from], cc: [] } }; break;
  case 'pimdir thread': data = { count: 1, hits: [{ ...row, mailboxes: [mailboxes[0].id] }] }; break;
  case 'message compose':
  case 'message reply': {
    const body = readFileSync(0, 'utf8');
    if (args.includes('--send')) {
      appendFileSync(log, `${JSON.stringify({ subcommand, account, mailbox: value('mailbox'), save: value('save'),
        to: value('to'), cc: value('cc'), bcc: value('bcc'), id: args.at(-1), body })}\n`);
      data = { saved: true, queued: true, sent: false };
    } else {
      const address = key => value(key)?.split(',').map(email => ({ email })) ?? [];
      data = { from, to: address('to').length ? address('to') : subcommand === 'reply' ? [alice] : [], cc: address('cc'),
        bcc: address('bcc'), subject: value('subject') ?? (subcommand === 'reply' ? `Re: ${subject}` : ''), body };
    }
    break;
  }
  default: process.exit(2);
}
console.log(JSON.stringify(data));
