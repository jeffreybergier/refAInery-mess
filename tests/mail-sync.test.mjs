import test from 'node:test';
import assert from 'node:assert/strict';
import { createMail } from '../source/mail.mjs';

function fixture(sync) {
  const rows = [new Date().toISOString(), '2000-01-01T00:00:00Z'].map((date,i) => ({id:String(i),date,subject:'Subject',flags:[]}));
  const requests = [];
  const mail = createMail({sync}, async args => {
    requests.push(args);
    if (args[0]==='account') return {accounts:[{name:'work',backends:['pimdir']}]};
    assert(args.includes('--account=work') && args.includes('--backend=pimdir'));
    if (args[0]==='pimdir') return {mailboxes:[{id:'A/B',name:'Inbox',role:'inbox'}]};
    assert(args.includes('--mailbox=A/B'));
    if (args[0]==='envelope') return {envelopes:rows,total:rows.length};
    assert.equal(args[0],'message');
    return {id:args.at(-1),text:'body',html:'<b>body</b>',parts:[{data:'never'}]};
  });
  return {mail,rows,requests};
}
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
  assert.equal(bodies[0].html,'<b>body</b>');
  assert(!JSON.stringify(bodies).includes('never'));
  await assert.rejects(mail('sync',{page:'a'.repeat(64)}),{status:409});
  await assert.rejects(mail('sync',{bodies:'invalid'}),{status:400});
});
test('mail sync honors windows and rejects partial or duplicate scans',async()=>{
  const {mail}=fixture({bodyMonths:6,metadataMonths:24});
  assert.deepEqual((await mail('sync')).accounts[0].folders[0].pages.map(p=>p.archive),[false,true]);
  const broken=fixture(); broken.rows[1].id='0';
  await assert.rejects(broken.mail('sync'),{status:503});
  await assert.rejects(fixture({bodyMonths:-1}).mail('sync'),{status:400});
});
