import { brief, discoverMailboxes, exactMail, fail, opt, valid } from './mail-client.mjs';
import { selectMail } from './mail-document.mjs';
import { bounded, digest, docFormat, jsonBytes, nonReady, profile, responseLimit, selectors } from './document-wire.mjs';

const key = s => typeof s === 'string' && /^[a-f0-9]{64}$/u.test(s);
const legacyLimit = 4 * 1024 * 1024, refreshCount = 8;
function cutoff(now, months) {
  if (months === null) return -Infinity;
  if (!Number.isInteger(months) || months < 1 || months > 1200) throw fail(400);
  const start = new Date(now);
  start.setUTCMonth(start.getUTCMonth() - months, 1);
  const last = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth()+1, 0));
  start.setUTCDate(Math.min(now.getUTCDate(),last.getUTCDate()));
  return start.getTime();
}

function projection(policy, documents) {
  const accounts = [], pages = new Map(), targets = new Map(), unhinted = [];
  const limit = documents ? responseLimit : legacyLimit;
  let oversized = false;
  function folder(account, mailbox, rows, history) {
    if (oversized) return;
    const folder = {...mailbox, pages:[]};
    // The device may never fetch historical envelope pages. Count each
    // placement once in the complete scan, before splitting into pages.
    if (documents) folder.unread = 0;
    const overhead = jsonBytes({messages:[]});
    for (const group of [rows,history]) {
      const refs = [];
      // Pack from the old end so arrivals usually change only the head page.
      for (let end=group.length; end>0;) {
        let start=end, bytes=overhead;
        while (start>0 && end-start<100) {
          const extra=jsonBytes(group[start-1]) + (start<end ? 1 : 0);
          if (documents && bytes+extra>limit) break;
          bytes+=extra;
          start--;
          if (documents && !group[start].seen) folder.unread++;
        }
        if (start===end || bytes>limit) { oversized=true; return; }
        const messages=group.slice(start,end), id=digest(messages);
        refs.push({key:id,archive:group===history});
        pages.set(id,messages);
        end=start;
      }
      for (const ref of refs.reverse()) folder.pages.push(ref);
    }
    account.folders.push(folder);
  }
  function finish() {
    if (oversized) return;
    const catalog = {policy, accounts, ...(documents ? {profile} : {}), revision:digest(documents ? [profile,policy,accounts] : [policy,accounts])};
    if (jsonBytes(catalog) > limit - (documents ? 1024 : 0)) return;
    return {catalog,pages,targets,unhinted};
  }
  return {accounts,targets,unhinted,folder,finish};
}

// A complete scan is published atomically. Never infer a removal from partial CLI output.
async function snapshot(run, discover, {metadataMonths=null, bodyMonths=24}, now) {
  const policy = {metadataMonths,bodyMonths};
  const metadata = cutoff(now,metadataMonths), body = cutoff(now,bodyMonths);
  if (body < metadata) throw fail(400);
  const legacy = projection(policy,false), doc = projection(policy,true);
  for (const account of await discover()) {
    if (!account.local) { legacy.accounts.push(account); doc.accounts.push(account); continue; }
    const legacyAccount = {...account, folders:[]}, docAccount = {...account, folders:[]};
    legacy.accounts.push(legacyAccount); doc.accounts.push(docAccount);
    const scope = [opt('account',account.displayName ?? account.name),'--backend=pimdir'];
    for (const folder of await discoverMailboxes(run,scope,true)) {
      const target = [...scope,opt('mailbox',folder.id)];
      const ids = new Set(), rows = [], history = [], docRows = [], docHistory = [];
      let token, total;
      do {
        const result = await run(['envelope','list',...target,'--page-size=250',...(token ? [opt('page-token',token)] : [])]);
        total ??= result.total;
        if (result.errors?.length || result.total !== total || (result.nextPage && !result.envelopes.length)) throw fail(503);
        for (const row of result.envelopes) {
          if (!valid(row.id) || ids.has(row.id) || legacy.targets.size >= 250000) throw fail(503);
          ids.add(row.id);
          const date = Date.parse(row.date), hydrate = date >= body;
          const identity = [account.name,folder.id,row.id,row.messageId,row.date,row.size,row.subject];
          const ref = digest(identity);
          legacy.targets.set(ref,{target,id:row.id});
          (date < metadata ? history : rows).push({...brief(row),ref,hydrate});
          // ETag is optional: a stable envelope does not establish body freshness.
          const hint = valid(row.etag,256) ? row.etag : null;
          const docRef = digest([profile,identity,hint]);
          doc.targets.set(docRef,{target,id:row.id,hint});
          if (!hint && hydrate) doc.unhinted.push(docRef);
          (date < metadata ? docHistory : docRows).push({...brief(row),ref:docRef,hydrate});
        }
        token = result.nextPage;
      } while (token);
      if (ids.size !== total) throw fail(503);
      legacy.folder(legacyAccount,folder,rows,history);
      doc.folder(docAccount,folder,docRows,docHistory);
    }
  }
  // A size failure invalidates only its own wire projection, not the scan.
  return {legacy:legacy.finish(), doc:doc.finish()};
}

async function batch(run, targets, refs, documents) {
  const pending = ref => documents ? {ref,document:nonReady('pending')} : {ref,pending:true};
  const bodies = refs.map(pending);
  let remaining = legacyLimit - jsonBytes({bodies}), start = Date.now(), stale = false;
  for (const [i,ref] of refs.entries()) {
    const {target,id,hint} = targets.get(ref);
    try {
      const row = await exactMail(run,target,id);
      if (hint && valid(row.etag,256) && row.etag !== hint) stale = true;
      else if (documents) bodies[i] = {ref,document:selectMail(row).document};
      else {
        const item = {ref,text:typeof row.text === 'string' ? row.text : ''};
        const extra = jsonBytes(item) - jsonBytes(bodies[i]);
        if (extra <= remaining) { remaining -= extra; bodies[i] = item; }
      }
    } catch (error) {
      // Keep the initial pending row for a transient 503, just as for a
      // deferred read. Only a missing owner is authoritative here.
      if (documents && error.status === 404) bodies[i] = {ref,document:nonReady('unavailable')};
      if (documents && error.status === 413) bodies[i] = {ref,document:nonReady('oversized')};
      if (![404,409,413,503].includes(error.status)) throw error;
    }
    if (Date.now()-start > 6000) break;
  }
  return {stale, response:documents ? bounded({bodies},bodies) : {bodies}};
}

// @relation(RF-SW-HELM-006, RF-SW-MESS-DOC-002, scope=line, role=Implementation)
export function mailSync(run,discover,settings) {
  let current, scanning, expires=0, rotation=0;
  return async function sync(p) {
    if (Object.keys(p).some(k=>!['format','page','bodies','since'].includes(k)) ||
        Object.keys(p).filter(k=>k !== 'format').length > 1) throw fail(400);
    const documents = selectors(p).format === docFormat;
    const view = documents ? 'doc' : 'legacy';
    if (p.page !== undefined) {
      if (!key(p.page)) throw fail(400);
      const messages = current?.[view]?.pages.get(p.page);
      if (!messages) throw fail(409);
      return {messages};
    }
    if (p.bodies !== undefined) {
      if (typeof p.bodies !== 'string') throw fail(400);
      const refs = p.bodies.split(',');
      if (refs.length>16 || !refs.every(key) || new Set(refs).size!==refs.length) throw fail(400);
      const targets = current?.[view]?.targets;
      if (!refs.every(ref=>targets?.has(ref))) throw fail(409);
      const {stale,response} = await batch(run,targets,refs,documents);
      if (stale) { expires = 0; throw fail(409); }
      const latest = current[view]?.targets;
      if (latest !== targets && refs.some(ref=>!latest?.has(ref))) throw fail(409);
      return response;
    }
    if (p.since !== undefined && !key(p.since)) throw fail(400);
    if (Date.now()>=expires) {
      scanning ??= snapshot(run,discover,settings ?? {},new Date()).then(value=>{
        current=value; expires=Date.now()+120000;
      }).finally(()=>{scanning=undefined;});
      await scanning;
    }
    if (!current[view]) throw fail(413);
    const {catalog,unhinted} = current[view];
    const response = catalog.revision===p.since ? {unchanged:true} : catalog;
    if (!documents || !unhinted.length) return response;
    // Rotate over current body-window refs, including across unchanged catalogs
    // and restarts (no dependence on which client originally hydrated the ref).
    const count = Math.min(refreshCount,unhinted.length);
    const revalidate = Array.from({length:count}, (_,i)=>unhinted[(rotation+i)%unhinted.length]);
    rotation = (rotation+count)%unhinted.length;
    return {...response,revalidate};
  };
}
