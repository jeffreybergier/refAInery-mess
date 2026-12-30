import test from 'node:test';
import assert from 'node:assert/strict';
import { createMail } from '../source/mail.mjs';
import { responseLimit, jsonBytes } from '../source/document-wire.mjs';

function fixture(sync, count = 2, read) {
  const rows = Array.from({length:count}, (_,i) => ({id:String(i),
    date:i === count-1 ? '2000-01-01T00:00:00Z' : new Date().toISOString(), subject:'Subject', flags:[]}));
  const requests = [];
  const mail = createMail({sync}, async args => {
    requests.push(args);
    if (args[0]==='account') return {accounts:[{name:'work',backends:['pimdir']}]};
    assert(args.includes('--account=work') && args.includes('--backend=pimdir'));
    if (args[0]==='pimdir') return {mailboxes:[{id:'A/B',name:'Inbox',role:'inbox'}]};
    assert(args.includes('--mailbox=A/B'));
    if (args[0]==='envelope') return {envelopes:rows,total:rows.length};
    assert.equal(args[0],'message');
    return read ? read(args.at(-1),rows) : {id:args.at(-1),text:'body',html:'<b>body</b>',parts:[{data:'never'}]};
  });
  return {mail,rows,requests};
}
test('doc-v1 distinguishes temporary provider failures from missing messages in one batch',async()=>{
  const format = 'doc-v1';
  const {mail} = fixture(undefined,4,id=>{
    if (id==='2') return {id,text:'ok'};
    throw Object.assign(new Error(),{status:id==='0' ? 503 : 404});
  });
  const manifest = await mail('sync',{format});
  const page = manifest.accounts[0].folders[0].pages[0].key;
  const {messages} = await mail('sync',{format,page});
  const refs = messages.slice(0,3).map(m=>m.ref);
  const {bodies} = await mail('sync',{format,bodies:refs.join(',')});
  assert.deepEqual(bodies.map(b=>b.ref),refs);
  assert.deepEqual(bodies.map(b=>b.document.state),['pending','unavailable','ready']);
});

test('a renamed account retains its placement keys and uses the new CLI name', async()=>{
  let names=['work'];
  const run=async args=>{
    if (args[0]==='account') return {accounts:names.map(name=>({name,backends:['pimdir']}))};
    assert.ok(args.includes(`--account=${names[0]}`));
    if (args[0]==='pimdir') return {mailboxes:[{id:'f',name:'Inbox',role:'inbox'}]};
    return {envelopes:[{id:'1',subject:'Letter',flags:[]}], total:1};
  };
  const format='doc-v1';
  const before=await createMail({},run)('sync',{format});
  names=['Work'];
  const mail=createMail({accountIds:{Work:'work'}},run);
  const after=await mail('sync',{format});
  assert.equal(after.accounts[0].name,'work');
  assert.equal(after.accounts[0].displayName,'Work');
  assert.notEqual(after.revision,before.revision);
  assert.deepEqual(after.accounts[0].folders,before.accounts[0].folders);
  await mail('list',{account:'work',mailbox:'f'});
  await assert.rejects(mail('list',{account:'Work',mailbox:'f'}),{status:404});
  names.push('work');
  await assert.rejects(mail('accounts'),{status:503});
  names=['work']; // The ID is still reserved even if the renamed account disappears.
  await assert.rejects(mail('list',{account:'work',mailbox:'f'}),{status:503});
});

test('doc-v1 counts unread placements across current and historical pages without reading bodies',async()=>{
  const {mail,rows,requests}=fixture({metadataMonths:24,bodyMonths:6},102);
  rows[0].flags=[{iana:'seen'}];
  const {accounts}=await mail('sync',{format:'doc-v1'});
  const folder=accounts[0].folders[0];
  assert.equal(folder.pages.length,3);
  assert.equal(folder.unread,101);
  assert(!requests.some(a=>a[0]==='message'));
  const empty=fixture(undefined,0);
  assert.equal((await empty.mail('sync',{format:'doc-v1'})).accounts[0].folders[0].unread,0);
});

test('mail sync separates catalog, immutable metadata pages and scoped body batches',async()=>{
  const {mail,requests}=fixture();
  const m=await mail('sync');
  assert.deepEqual(m.policy,{metadataMonths:null,bodyMonths:24});
  assert.deepEqual(await mail('sync',{since:m.revision}),{unchanged:true});
  const page=m.accounts[0].folders[0].pages[0].key;
  const {messages}=await mail('sync',{page});
  assert.deepEqual(messages.map(x=>x.hydrate),[true,false]);
  assert(!requests.some(a=>a[0]==='message'));
  const {bodies}=await mail('sync',{bodies:messages.map(x=>x.ref).join(',')});
  assert.deepEqual(bodies.map(x=>x.text),['body','body']);
  assert.equal(bodies[0].html,undefined);
  assert(!JSON.stringify(bodies).includes('never'));
  await assert.rejects(mail('sync',{page:'a'.repeat(64)}),{status:409});
  await assert.rejects(mail('sync',{bodies:'invalid'}),{status:400});
});
// @relation(RF-SW-TEST-MESS-DOC-002, RF-SW-TEST-MAIL-DOC-001, scope=line, role=Test)
test('doc-v1 keeps every ref in a JSON-bounded batch and rotates all unhinted current bodies',async()=>{
  const payload = '\\'.repeat(70000), format = 'doc-v1';
  const {mail} = fixture(undefined,21, id => ({id,text:payload}));
  const manifest = await mail('sync',{format});
  const legacy = await mail('sync');
  const page = manifest.accounts[0].folders[0].pages[0].key;
  const {messages} = await mail('sync',{format,page});
  await assert.rejects(mail('sync',{format,page:legacy.accounts[0].folders[0].pages[0].key}),{status:409});
  const refs = messages.slice(0,16).map(m=>m.ref);
  const batch = await mail('sync',{format,bodies:refs.join(',')});
  assert.ok(jsonBytes(batch) <= responseLimit);
  assert.deepEqual(batch.bodies.map(b=>b.ref),refs);
  assert.ok(batch.bodies.some(b=>b.document.markdown !== undefined));
  assert.ok(batch.bodies.some(b=>b.document.markdown === undefined && b.document.state === 'ready'));
  const seen = new Set(manifest.revalidate);
  for (let i=0; i<3; i++) {
    const response = await mail('sync',{format,since:manifest.revision});
    assert.equal(response.unchanged,true);
    assert.ok(response.revalidate.length<=8);
    response.revalidate.forEach(ref=>seen.add(ref));
  }
  assert.deepEqual(seen,new Set(messages.filter(m=>m.hydrate).map(m=>m.ref)));
});

test('large metadata pages retain all ordered rows in both sync modes', async()=>{
  const {mail,rows,requests}=fixture({metadataMonths:24,bodyMonths:6},101);
  for (const row of rows) row.subject='"京都\\'.repeat(1800);
  const legacy=await mail('sync');
  const format='doc-v1', manifest=await mail('sync',{format});
  const folder=m=>m.accounts[0].folders[0];
  const read=async (m,p,limit)=>{
    const messages=[];
    for (const {key:page,archive} of folder(m).pages) {
      const response=await mail('sync',{...p,page});
      assert.ok(jsonBytes(response)<=limit);
      assert.ok(response.messages.length>0 && response.messages.length<=100);
      assert.ok(response.messages.every(row=>archive === (row.id==='100')));
      messages.push(...response.messages);
    }
    assert.deepEqual(messages.map(({id,subject})=>({id,subject})),rows.map(({id,subject})=>({id,subject})));
  };
  assert.deepEqual(folder(legacy).pages.map(p=>p.archive),[false,true]);
  assert.ok(folder(manifest).pages.length>folder(legacy).pages.length);
  await read(legacy,{},4*1024*1024);
  await read(manifest,{format},responseLimit);
  await assert.rejects(mail('sync',{format,page:folder(legacy).pages[0].key}),{status:409});
  assert.equal(requests.filter(a=>a[0]==='envelope').length,1);
  assert.ok(!requests.some(a=>a[0]==='message'));
});

test('a single row that cannot fit doc-v1 does not invalidate the legacy view', async()=>{
  const {mail,rows}=fixture();
  rows[0].subject='"'.repeat(responseLimit/2);
  const format='doc-v1';
  await assert.rejects(mail('sync',{format}),{status:413});
  const legacy=await mail('sync');
  const page=legacy.accounts[0].folders[0].pages[0].key;
  const {messages}=await mail('sync',{page});
  assert.equal(messages[0].subject,rows[0].subject);
  await assert.rejects(mail('sync',{format}),{status:413});
  await assert.rejects(mail('sync',{format,page}),{status:409});
  await assert.rejects(mail('sync',{format,bodies:messages[0].ref}),{status:409});
  assert.deepEqual(await mail('sync',{since:legacy.revision}),{unchanged:true});
  assert.deepEqual(await mail('sync',{bodies:messages[0].ref}),{bodies:[{ref:messages[0].ref,text:'body'}]});
});

test('provider freshness evidence supersedes an old ref without changing the envelope id', async()=>{
  let etag = 'v1';
  const format = 'doc-v1', {mail,rows} = fixture(undefined,2,id=>({id,etag,text:etag}));
  rows[0].etag = etag;
  const first = await mail('sync',{format});
  const target = async manifest => (await mail('sync',{format,page:manifest.accounts[0].folders[0].pages[0].key})).messages[0];
  const old = await target(first);
  assert.ok(!first.revalidate?.includes(old.ref));
  assert.equal((await mail('sync',{format,bodies:old.ref})).bodies[0].document.markdown,'v1');
  rows[0].etag = etag = 'v2';
  await assert.rejects(mail('sync',{format,bodies:old.ref}),{status:409});
  const second = await mail('sync',{format,since:first.revision});
  const current = await target(second);
  assert.equal(old.id,current.id);
  assert.notEqual(old.ref,current.ref);
  await assert.rejects(mail('sync',{format,bodies:old.ref}),{status:409});
  assert.equal((await mail('sync',{format,bodies:current.ref})).bodies[0].document.markdown,'v2');
});

test('mail sync honors windows and rejects partial or duplicate scans',async()=>{
  const {mail}=fixture({bodyMonths:6,metadataMonths:24});
  assert.deepEqual((await mail('sync')).accounts[0].folders[0].pages.map(p=>p.archive),[false,true]);
  const broken=fixture(); broken.rows[1].id='0';
  await assert.rejects(broken.mail('sync'),{status:503});
  await assert.rejects(fixture({bodyMonths:-1}).mail('sync'),{status:400});
});
