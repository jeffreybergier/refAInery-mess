import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openMatrixReader } from '../source/matrix.mjs';
import { openOutbox } from '../source/outbox.mjs';
import * as display from '../source/display.mjs';

const magick = (args, input) => execFileSync('magick', ['-limit','thread','1',...args], { input });
const png = magick(['-size','20x10','xc:none','PNG:-']);
const room = '!one:example', other = '!two:example', user = '@sender:example';
const intent = () => ({ id: room, operationId: `${Date.now()}-${randomUUID()}`, image: png.toString('base64') });
async function root(t) {
  const path = await mkdtemp(join(tmpdir(), 'mess-image-test-'));
  t.after(() => rm(path,{recursive:true,force:true}));
  return path;
}
async function setup(t, settings = {}) {
  const dir = await root(t);
  const state = { uploads: [], puts: [], join: { [room]: {}, [other]: {} } };
  const reader = await openMatrixReader({ base:'http://127.0.0.1:18008', token:'fixture', sendUser:user,
    sendText:true, sendImage:true, stateFile:join(dir,'state'), outboxFile:join(dir,'ledger'), ...settings,
    async fetch(url, options) {
      const path = decodeURIComponent(url.pathname);
      if (path.endsWith('/whoami')) return Response.json({user_id:user});
      if (path.endsWith('/sync')) return Response.json({ next_batch:'ok', rooms:{join:state.join, leave:state.leave} });
      if (path.endsWith('/messages')) return Response.json({chunk:[]});
      if (path.endsWith('/media/config')) return Response.json({'m.upload.size':state.max ?? 8388608});
      if (path === '/_matrix/media/v3/upload') {
        state.uploads.push(options);
        return state.upload ? state.upload() : Response.json({content_uri:'mxc://example/photo'});
      }
      if (options.method === 'PUT') {
        state.puts.push({path,content:JSON.parse(options.body)});
        return state.put ? state.put() : Response.json({event_id:'$sent'});
      }
      throw new Error(`Unexpected ${path}`);
    } });
  t.after(() => reader.close());
  await reader.sync();
  return {reader,state};
}

// @relation(RF-SWT-MESS-022, scope=range_start, role=Test)
test('outbound stills retain alpha, apply orientation before stripping EXIF and bound HEIC', async () => {
  const jpeg = magick(['-size','120x60','xc:red','-set','comment','private GPS','JPEG:-']);
  // Little-endian TIFF: orientation 6 and a GPS IFD pointer.
  const exif = Buffer.from('45786966000049492a0008000000020012010300010000000600000025880400010000002600000000000000000000000000','hex');
  const rotated = Buffer.concat([jpeg.subarray(0,2),Buffer.from([255,225,0,exif.length+2]),exif,jpeg.subarray(2)]);
  const heic = magick(['-size','1200x2400','xc:blue','HEIC:-']);
  for (const [input, expected] of [[png,'PNG 20 10 false'],[rotated,'JPEG 60 120 true'],[heic,'JPEG 1024 2048 true']]) {
    const {bytes} = await display.prepareImage(input);
    const info = magick(['-','-format','%m %w %h %[opaque]','info:'],bytes).toString();
    assert.equal(info.toLowerCase(),expected.toLowerCase());
    assert.ok(!bytes.includes('Exif') && !bytes.includes('private GPS'));
  }
  const animation = Buffer.concat([png.subarray(0,33), Buffer.from('000000086163544c000000020000000000000000','hex'),png.subarray(33)]);
  for (const bad of [animation,png.subarray(0,20),Buffer.from('ffd8ff00','hex'),Buffer.from('<svg/>'),magick(['xc:red','AVIF:-'])]) {
    await assert.rejects(display.prepareImage(bad), {status:422});
  }
  await assert.rejects(display.prepareImage(Buffer.alloc(8388609)), {status:413});
});

test('image capability requires opt-in and an eligible room, not packs; rechecked after upload',async t => {
  const disabled = await setup(t,{sendImage:undefined});
  assert.ok(!disabled.reader.list().conversations[0].sendImage);
  await assert.rejects(disabled.reader.sendImage(intent()), {status:403});
  assert.equal(disabled.state.uploads.length,0);
  const {reader,state} = await setup(t);
  assert.equal(reader.list().conversations[0].sendImage,true);
  state.upload = async () => {
    state.join = {[room]:{state:{events:[{type:'m.room.encryption',state_key:'',content:{algorithm:'test'}}]}}};
    await reader.sync();
    return Response.json({content_uri:'mxc://example/image'});
  };
  assert.equal((await reader.sendImage(intent())).status,'failed');
  await assert.rejects(reader.sendImage(intent()), {status:403});
  assert.equal(state.uploads.length,1);
  assert.equal(state.puts.length,0);
});

test('no event on redirect, error, bad upload URI, lost upload reply or invalid input',async t => {
  const {reader,state} = await setup(t);
  await assert.rejects(reader.sendImage({...intent(),image:'AAAA'}),{status:422});
  await assert.rejects(reader.sendImage({...intent(),image:'abc'}),{status:400});
  await assert.rejects(reader.sendImage({...intent(),text:'caption'}),{status:400});
  state.max = 16;
  await assert.rejects(reader.sendImage(intent()),{status:413});
  state.max = null;
  assert.equal(state.uploads.length,0);
  for (const upload of [() => Response.redirect('https://example.invalid'), () => Response.json({}, {status:413}),
    () => Response.json({content_uri:'mxc://example/large',junk:'x'.repeat(65536)}),
    () => Response.json({content_uri:'https://example.invalid'}), () => { throw new TypeError('lost'); }]) {
    state.upload = upload;
    const request = intent();
    assert.equal((await reader.sendImage(request)).status,'failed');
    assert.equal((await reader.sendImage(request)).status,'failed');
  }
  assert.equal(state.uploads.length,5);
  assert.equal(state.puts.length,0);
});

test('wrong-room or expired requests never create an upload and a rejected PUT fails',async t => {
  const {reader,state} = await setup(t);
  await assert.rejects(reader.sendImage({...intent(),id:'!missing:example'}), {status:403});
  await assert.rejects(reader.sendImage({...intent(),operationId:`1000000000000-${randomUUID()}`}), {status:400});
  assert.equal(state.uploads.length,0);
  state.put = () => Response.json({},{status:403});
  const p = intent();
  assert.equal((await reader.sendImage(p)).status,'failed');
  assert.equal((await reader.sendImage(p)).status,'failed');
  assert.equal(state.uploads.length,1);
  assert.equal(state.puts.length,1);
});
// @relation(RF-SWT-MESS-022, scope=range_end, role=Test)

// @relation(RF-SWT-MESS-025, RF-SWT-MESS-022, scope=range_start, role=Test)
test('same intent uploads once, with authenticated bytes, exact room, transaction and media description', async t => {
  const {reader,state} = await setup(t);
  const p = intent();
  const [a,b] = await Promise.all([reader.sendImage(p),reader.sendImage(p)]);
  assert.equal(a.status,'matrix-accepted');
  assert.equal(b.status,'pending');
  assert.deepEqual(await reader.sendImage(p),a);
  await assert.rejects(reader.sendImage({...p,id:other}),{status:409});
  await assert.rejects(reader.sendImage({...p,image:Buffer.from('different').toString('base64')}),{status:409});
  await assert.rejects(reader.send({operationId:p.operationId,id:room,text:'other'}),{status:409});
  assert.equal(state.uploads.length,1);
  const [upload] = state.uploads;
  assert.equal(upload.method,'POST');
  assert.equal(upload.redirect,'error');
  assert.equal(upload.headers.Authorization,'Bearer fixture');
  assert.equal(upload.headers['Content-Type'],'image/png');
  assert.ok(Buffer.isBuffer(upload.body));
  assert.deepEqual(state.puts,[{path:`/_matrix/client/v3/rooms/${room}/send/m.room.message/${p.operationId}`,
    content:{msgtype:'m.image',url:'mxc://example/photo',body:'image.png',info:{mimetype:'image/png',size:upload.body.length,w:20,h:10}}}]);
});
// @relation(RF-SWT-MESS-025, RF-SWT-MESS-022, scope=range_end, role=Test)

// @relation(RF-SWT-MESS-025, scope=range_start, role=Test)
test('restart before dispatch fails closed; after dispatch only the exact session echo resolves uncertainty',async t => {
  const db = join(await root(t),'ledger');
  const before = intent(), after = intent();
  const options = {user, session:'one',getTarget:()=>({id:room}),dispatch:()=>assert.fail('unexpected resend')};
  const ledger = openOutbox(db,{...options, dispatch:async (target,text,op,art,photo) => {
    if (op === after.operationId) photo.record({url:'mxc://example/media',info:{size:123}});
    return new Promise(()=>{});
  }});
  void ledger.sendImage(before);
  void ledger.sendImage(after);
  ledger.close();
  const echo = {type:'m.room.message',sender:user,unsigned:{transaction_id:after.operationId},event_id:'$ok'};
  const changed = openOutbox(db,{...options,session:'two'});
  changed.observe(room,[echo]);
  assert.equal((await changed.sendImage(after)).status,'unknown');
  changed.close();
  const resumed = openOutbox(db,options);
  t.after(()=>resumed.close());
  assert.equal((await resumed.sendImage(before)).status,'failed');
  resumed.observe(other,[echo]);
  assert.equal((await resumed.sendImage(after)).status,'unknown');
  resumed.observe(room,[echo]);
  assert.equal(resumed.status(after.operationId).eventId,'$ok');
  await assert.rejects(resumed.sendImage({...before,operationId:`1000000000000-${randomUUID()}`}),{status:400});
});
// @relation(RF-SWT-MESS-025, scope=range_end, role=Test)
