import { createHash } from 'node:crypto';
import { brief, discoverMailboxes, fail, opt, valid } from './mail-client.mjs';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const key = s => typeof s === 'string' && /^[a-f0-9]{64}$/u.test(s);
const bytes = value => Buffer.byteLength(JSON.stringify(value));
const maxResponse = 4 * 1024 * 1024;
function cutoff(now, months) {
  if (months === null) return -Infinity;
  if (!Number.isInteger(months) || months < 1 || months > 1200) throw fail(400);
  const start = new Date(now);
  start.setUTCMonth(start.getUTCMonth() - months, 1);
  const last = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth()+1, 0));
  start.setUTCDate(Math.min(now.getUTCDate(),last.getUTCDate()));
  return start.getTime();
}

// A complete scan is published atomically. Never infer a removal from partial CLI output.
async function snapshot(run, discover, {metadataMonths=null, bodyMonths=24}, now) {
  const policy = {metadataMonths,bodyMonths};
  const metadata = cutoff(now,metadataMonths), body = cutoff(now,bodyMonths);
  if (body < metadata) throw fail(400);
  const accounts = await discover(), pages = new Map(), targets = new Map();
  for (const account of accounts) {
    if (!account.local) continue; // Remote-only backends keep explicit browsing, never bulk-read.
    const scope = [opt('account',account.name),'--backend=pimdir'];
    account.folders = await discoverMailboxes(run,scope,true);
    for (const folder of account.folders) {
      const target = [...scope,opt('mailbox',folder.id)];
      const ids = new Set(), rows = [], history = [];
      let token, total;
      do {
        const result = await run(['envelope','list',...target,'--page-size=250',...(token ? [opt('page-token',token)] : [])]);
        total ??= result.total;
        if (result.errors?.length || result.total !== total || (result.nextPage && !result.envelopes.length)) throw fail(503);
        for (const row of result.envelopes) {
          if (!valid(row.id) || ids.has(row.id) || targets.size >= 250000) throw fail(503);
          ids.add(row.id);
          const date = Date.parse(row.date);
          const ref = digest([account.name,folder.id,row.id,row.messageId,row.date,row.size,row.subject]);
          targets.set(ref,{target,id:row.id});
          (date < metadata ? history : rows).push({...brief(row),ref,hydrate:date >= body});
        }
        token = result.nextPage;
      } while (token);
      if (ids.size !== total) throw fail(503);
      folder.pages = [];
      // Anchor pages at the old end so arrivals usually change only the head page.
      for (const group of [rows,history]) {
        for (let i=0; i<group.length;) {
          const messages = group.slice(i,i+((group.length-i)%100 || 100));
          const id = digest(messages);
          if (bytes(messages) > maxResponse) throw fail(413);
          folder.pages.push({key:id,archive:group===history});
          pages.set(id,messages);
          i += messages.length;
        }
      }
    }
  }
  const manifest = {policy,accounts,revision:digest([policy,accounts])};
  if (bytes(manifest)>maxResponse) throw fail(413);
  return {manifest,pages,targets};
}

async function batch(run,targets,refs) {
  const bodies = [];
  let remaining = maxResponse, start = Date.now();
  for (const ref of refs) {
    const {target,id} = targets.get(ref);
    try {
      const row = await run(['message','read',...target,'--',id]);
      if (row.id !== id) throw fail(409);
      const item = {ref,text:row.text ?? '',html:row.html ?? ''};
      const size = bytes(item);
      if (size > maxResponse) throw fail(413);
      if (size > remaining) break;
      remaining -= size;
      bodies.push(item);
    } catch { bodies.push({ref,pending:true}); }
    if (Date.now()-start > 6000) break;
  }
  return {bodies};
}

// @relation(RF-SW-HELM-006, scope=line, role=Implementation)
export function mailSync(run,discover,settings) {
  let current, scanning, expires=0;
  return async function sync(p) {
    if (Object.keys(p).length>1) throw fail(400);
    if (p.page !== undefined) {
      if (!key(p.page)) throw fail(400);
      const messages = current?.pages.get(p.page);
      if (!messages) throw fail(409);
      return {messages};
    }
    if (p.bodies !== undefined) {
      if (typeof p.bodies !== 'string') throw fail(400);
      const refs = p.bodies.split(',');
      if (refs.length>16 || !refs.every(key) || new Set(refs).size!==refs.length) throw fail(400);
      if (!refs.every(ref=>current?.targets.has(ref))) throw fail(409);
      return batch(run,current.targets,refs);
    }
    if (p.since !== undefined && !key(p.since)) throw fail(400);
    if (Date.now()>=expires) {
      scanning ??= snapshot(run,discover,settings ?? {},new Date()).then(value=>{
        current=value; expires=Date.now()+120000;
      }).finally(()=>{scanning=undefined;});
      await scanning;
    }
    return current.manifest.revision===p.since ? {unchanged:true} : current.manifest;
  };
}
