import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createMail } from '../source/mail.mjs';
import { openMatrixReader } from '../source/matrix.mjs';

const load = name => JSON.parse(readFileSync(new URL(`../../refAInery-spec/fixtures/document-read/${name}.json`, import.meta.url)));
const sources = load('sources'), wire = load('wire');
const { owner } = wire.exchanges.mail;
const format = 'doc-v1';
const otherBox = 'archive-other';
function mailFixture(threadSize=1) {
  const calls = [];
  const from = {email:'sender@example.invalid'};
  const meta = {id:owner.id, subject:'*Literal subject*', from:[from], date:new Date().toISOString()};
  const primary = { ...meta, text:sources.literal.input, parts:[{role:'attachment',id:'p1',filename:'receipt.txt',mime:'text/plain',size:3}] };
  const sameIdOther = {...meta, html:'<b>Different account.</b>', parts:[]};
  const htmlOnly = {...sameIdOther, id:'html-only', html:sources.mail.find(m=>m.id === 'html-only').row.html};
  const mail = createMail({}, async (args, input) => {
    calls.push({args,input});
    const option = name => args.find(arg => arg.startsWith(`--${name}=`))?.slice(name.length+3);
    const account = option('account'), mailbox = option('mailbox'), id = args.at(-1);
    if (args[0] === 'account') return {accounts:[owner.account,'demo-b'].map(name=>({name,backends:['pimdir']}))};
    if (args[0] === 'pimdir' && args[1] === 'mailbox') return {mailboxes:[{id:owner.mailbox},{id:otherBox, role:'sent'}]};
    if (args[0] === 'pimdir' && args[1] === 'thread') return {count:threadSize, hits:Array.from({length:threadSize},()=>({...meta, messageId:'<not-the-read-id>', mailboxes:[owner.mailbox]}))};
    if (args[0] === 'envelope') return {envelopes:[meta],total:1};
    if (args[0] === 'attachment') return {id,size:3,data:'VGVh'};
    if (args[1] === 'read') {
      if (id === htmlOnly.id) return htmlOnly;
      if (id === 'pending') throw Object.assign(new Error(), {status:409});
      if (id !== owner.id || ![owner.mailbox,otherBox].includes(mailbox)) throw Object.assign(new Error(), {status:404});
      return account === owner.account && mailbox === owner.mailbox ? primary : sameIdOther;
    }
    if (args.includes('--send')) return {queued:true};
    if (args[1] === 'forward') return {from, to:option('to') ? [{email:option('to')}] : [], subject:'Fwd: Tea', body:input ?? ''};
    if (args[1] === 'queue') return {};
    assert.fail(String(args));
  });
  return {mail,calls,primary,meta};
}

test('large attachment lists never displace thread documents or imply no attachments', async () => {
  const {mail,primary}=mailFixture(24);
  primary.parts=Array.from({length:100},(_,i)=>({...primary.parts[0],id:String(i),filename:'x'.repeat(480)}));
  const result=await mail('thread',{account:owner.account,id:'thread-fixture',format});
  assert.ok(Buffer.byteLength(JSON.stringify(result))<=1024*1024);
  assert.ok(result.messages.some(m=>m.attachments===undefined));
  assert.ok(result.messages.every(m=>m.document.state==='ready' && (!m.attachments || m.attachments.length===100)));
});

// @relation(RF-SW-TEST-MESS-DOC-002, RF-SW-TEST-MAIL-DOC-001, scope=line, role=Test)
test('read, native thread, sync and exact content agree without exposing raw alternatives', async () => {
  const {mail,calls} = mailFixture();
  const query = {...owner,format};
  const {document} = await mail('read',query);
  assert.deepEqual(document, wire.exchanges.mail.result.document);
  const thread = await mail('thread',{account:owner.account,id:'thread-fixture',format});
  assert.deepEqual([thread.messages[0].id, thread.messages[0].mailbox,thread.messages[0].document],[owner.id,owner.mailbox,document]);
  assert.deepEqual(thread.messages[0].attachments,[{id:'p1',name:'receipt.txt',mime:'text/plain',size:3,tooLarge:false}]);
  assert.ok(!calls.some(({args}) => args[0] === 'attachment'));
  assert.equal((await mail('read',{...query,id:'pending'})).attachments,undefined);
  const legacy = await mail('sync');
  const manifest = await mail('sync',{format,since:legacy.revision});
  assert.notEqual(manifest.revision,legacy.revision);
  const page = manifest.accounts[0].folders[0].pages[0].key;
  const {messages:[{ref}]} = await mail('sync',{format,page});
  assert.deepEqual((await mail('sync',{format,bodies:ref})).bodies,[{ref,document}]);
  assert.deepEqual(await mail('content',query),{document});
  assert.deepEqual((await mail('content',{...query,account:'demo-b'})).document, wire.exchanges.mail.otherAccount.document);
  assert.notEqual((await mail('content',{...query,mailbox:otherBox})).document.revision, document.revision);
  assert.deepEqual(await mail('attachment',{...owner,part:'p1'}),{name:'receipt.txt',data:'VGVh'});
  await assert.rejects(mail('attachment',{...owner,mailbox:otherBox,part:'p1'}),{status:404});
  await assert.rejects(mail('content',{...owner,format:'html'}),{status:400});
  await assert.rejects(mail('content',{...query,account:'not-configured'}),{status:404});
  await assert.rejects(mail('content',{...query,offset:'0'}),{status:400});
  assert.deepEqual(await mail('content',{...query,id:'pending'}),{document:wire.documents.pending});
  assert.ok(!calls.some(c=>c.args.includes('--seen')));
});

test('a warm manifest rotates scoped revalidation refs and exact continuation rechecks current bytes', async () => {
  const {mail,primary} = mailFixture();
  const query = {...owner,format};
  primary.html = '<p>' + '日本語'.repeat(30000) + '</p>';
  const {document:first} = await mail('content',query);
  assert.ok(first.nextOffset > 0);
  const next = await mail('content',{...query,revision:first.revision,offset:String(first.nextOffset)});
  assert.equal(next.document.offset,first.nextOffset);
  await assert.rejects(mail('content',{...query,revision:first.revision,offset:'1'}),{status:400});
  const manifest = await mail('sync',{format});
  const steady = await mail('sync',{format,since:manifest.revision});
  assert.equal(steady.unchanged,true);
  assert.ok(steady.revalidate.length > 0);
  primary.html = '<p>changed</p>';
  await assert.rejects(mail('content',{...query,revision:first.revision,offset:String(first.nextOffset)}),{status:409});
  assert.equal((await mail('content',query)).document.markdown,'changed');
});

// @relation(RF-SW-TEST-MESS-DOC-007, scope=line, role=Test)
test('HTML-only quote is readable outgoing plain, explicitly reviewed and queued once', async () => {
  const {mail,calls} = mailFixture();
  const forward = {id:'html-only',mailbox:owner.mailbox};
  const request = {account:owner.account,forward};
  const draft = await mail('draft',request);
  assert.equal(draft.body,'> Tea costs 500.\n> Terms');
  const body = '*literal author*\n\n' + draft.body;
  const reviewed = await mail('review',{...request,to:'friend@example.invalid',cc:'',bcc:'',subject:'Fwd: Tea',body});
  assert.equal(reviewed.preview.body,body);
  assert.equal(calls.filter(c=>c.args.includes('--send')).length,0);
  await Promise.all([mail('queue',{token:reviewed.token}),mail('queue',{token:reviewed.token})]);
  assert.deepEqual(calls.filter(c=>c.args.includes('--send')).map(c=>c.input),[body]);
});

// @relation(RF-SW-TEST-MESS-DOC-006, scope=line, role=Test)
test('chat readers share revisions and reject wrong slots, revisions and rooms', async t => {
  const id = '!room:example.invalid';
  const root = {...sources.chat.matrixEvent,origin_server_ts:42,room_id:id,sender:'@synthetic:example.invalid'};
  let event = root;
  const thread = {...root,event_id:'$thread',content:{msgtype:'m.text',body:sources.chat.plain,
    'm.relates_to':{rel_type:'m.thread',event_id:root.event_id}}};
  const dir = await mkdtemp(join(tmpdir(),'mess-doc-')); t.after(()=>rm(dir,{recursive:true,force:true}));
  const reader = await openMatrixReader({base:'http://127.0.0.1:12135',token:'synthetic',stateFile:join(dir,'state'),fetch: async url => {
    if (url.pathname.endsWith('/whoami')) return Response.json({});
    if (url.pathname.endsWith('/sync')) return Response.json({next_batch:'cursor',rooms:{join:{[id]:{}}}});
    if (url.pathname.endsWith('/messages')) return Response.json({chunk:[event,thread]});
    if (url.pathname.endsWith('/m.thread')) return Response.json({chunk:[thread]});
    if (url.pathname.endsWith('/event/%24repeat')) return Response.json(event);
    assert.fail(`Unexpected ${url.pathname}`);
  }});
  t.after(()=>reader.close());
  await reader.sync();
  const full = await reader.event(id,root.event_id,{format});
  const {messages} = await reader.history(id,undefined,{format});
  assert.deepEqual(messages.find(m=>m.id===root.event_id).document,full.document);
  const related = await reader.relations(id,root.event_id,'thread',undefined,{format});
  assert.deepEqual(related.items[0].document, sources.literal.exactDocument);
  assert.deepEqual(await reader.event(id,root.event_id,{format,part:0}),{document:full.parts[0].document});
  await assert.rejects(reader.event(id,root.event_id,{format,part:1}),{status:404});
  await assert.rejects(reader.event('!other:example.invalid',root.event_id,{format,revision:full.document.revision,offset:0}),{status:404});
  event = {...root,unsigned:{'m.relations':{'m.replace':{type:root.type,sender:root.sender,content:{'m.relates_to':{rel_type:'m.replace',event_id:root.event_id},'m.new_content':{msgtype:'m.text',body:'Updated.'}}}}}};
  assert.deepEqual((await reader.event(id,root.event_id,{format})).document,wire.exchanges.chat.edit.document);
  await assert.rejects(reader.event(id,root.event_id,{format,revision:full.document.revision,offset:0}),{status:409});
  event = {...root,unsigned:{redacted_because:{}}};
  assert.deepEqual((await reader.event(id,root.event_id,{format})).parts,[]);
  await assert.rejects(reader.event(id,root.event_id,{format,part:0}),{status:404});
});

// @relation(RF-SW-TEST-MESS-DOC-006, scope=line, role=Test)
test('a warm Matrix room cursor survives upgrade and learned redactions outlive stale backend echoes', async t => {
  const dir = await mkdtemp(join(tmpdir(),'mess-doc-state-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const id = '!line:example.invalid', imessage = '!imessage:example.invalid';
  const root = {...sources.chat.matrixEvent,origin_server_ts:42,room_id:id,sender:'@synthetic:example.invalid'};
  const reply = {type:'m.room.redaction', content:{redacts:root.event_id}};
  const sourcesConfig = ['line','imessage'].map(provider=>({provider,account:'fixtures',protocol:provider}));
  let learned = null, current = root;
  const cursors = [];
  const options = {base:'http://127.0.0.1:12135',token:'synthetic',stateFile:join(dir,'state'),sources:sourcesConfig,fetch: async url => {
    if (url.pathname.endsWith('/whoami')) return Response.json({});
    if (url.pathname.endsWith('/sync')) {
      cursors.push(url.searchParams.get('since'));
      const bridge = protocol => ({type:'m.bridge',state_key:'bridge',content:{protocol:{id:protocol},channel:{id:'room'}}});
      return Response.json({next_batch:learned ?? 'before',rooms:{join:{
        [id]:{state:{events:[bridge('line')]}, timeline:{events:learned?[{...reply,content:{redacts:learned}}]:[]}},
        [imessage]:{state:{events:[bridge('imessage')]}, timeline:{events:[]}},
      }}});
    }
    if (url.pathname.endsWith('/messages')) return Response.json({chunk:[current]});
    if (url.pathname.endsWith('/event/%24repeat')) {
      if (url.pathname.includes(encodeURIComponent(id))) return Response.json(current);
      return Response.json({...root,room_id:imessage,content:{msgtype:'m.text',body:sources.chat.plain}});
    }
    assert.fail(`Unexpected ${url.pathname}`);
  }};
  let reader = await openMatrixReader(options);
  t.after(()=>reader.close());
  await reader.sync();
  assert.equal((await reader.event(id,root.event_id)).document,undefined); // warm legacy reader
  reader.close();
  reader = await openMatrixReader(options);
  assert.deepEqual(new Set(reader.list().conversations.map(c=>c.provider)),new Set(['line','imessage']));
  const old = await reader.event(id,root.event_id,{format});
  assert.equal(old.parts[1].emoji,'😀');
  assert.deepEqual((await reader.event(imessage,root.event_id,{format})).document,sources.literal.exactDocument);
  const edit = {type:root.type,event_id:'$edit',sender:root.sender,content:{
    'm.relates_to':{rel_type:'m.replace',event_id:root.event_id},'m.new_content':{msgtype:'m.text',body:'Recorded edit'}}};
  current = {...root,unsigned:{'m.relations':{'m.replace':edit}}};
  assert.equal((await reader.event(id,root.event_id,{format})).document.markdown,'Recorded edit');
  learned = edit.event_id;
  await reader.sync();
  assert.deepEqual((await reader.event(id,root.event_id,{format})).document,wire.documents.pending);
  learned = root.event_id;
  await reader.sync();
  assert.deepEqual(cursors,[null,'before','$edit']);
  reader.close();
  reader = await openMatrixReader(options);
  await assert.rejects(reader.event(id,root.event_id,{format,revision:old.document.revision,offset:0}),{status:409});
  assert.equal((await reader.history(id,undefined,{format})).messages[0].redacted,true);
  await assert.rejects(reader.media(id,root.event_id,1),{status:404});
  assert.equal((await reader.event(imessage,root.event_id,{format})).redacted,undefined);
});
