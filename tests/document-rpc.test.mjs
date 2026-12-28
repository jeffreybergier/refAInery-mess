import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { on, once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocketServer } from 'ws';

// @relation(RF-SW-TEST-MESS-DOC-002, RF-SW-TEST-MESS-DOC-005, scope=line, role=Test)
test('the executable module speaks doc-v1 over its existing registered peer', {timeout:12000}, async () => {
  const dir = await mkdtemp(join(tmpdir(),'mess-doc-rpc-'));
  const config = join(dir,'config');
  const id = '!synthetic:example.invalid', event = '$synthetic';
  const moduleKey = 'a'.repeat(64);
  let child, exit, server, hub, peer, output = '';
  const matrixReads = [];
  try {
    server = createServer((req,res) => {
      matrixReads.push({url:req.url, method:req.method});
      const path = new URL(req.url,'http://localhost').pathname;
      const row = {event_id:event,room_id:id,type:'m.room.message',sender:'@me:example.invalid',origin_server_ts:42,
        content:{msgtype:'m.text',body:'*literal*\n1. Second line'}};
      const body = path.endsWith('/whoami') ? {user_id:'@me:example.invalid'} :
        path.endsWith('/sync') ? {next_batch:'s1',rooms:{join:{[id]:{}}}} :
        path.endsWith('/messages') ? {chunk:[row]} : path.endsWith('/event/%24synthetic') ? row : undefined;
      res.statusCode = body ? 200 : 404;
      res.setHeader('Content-Type','application/json');
      res.end(JSON.stringify(body ?? {}));
    }).listen(0,'127.0.0.1');
    await once(server,'listening');
    const port = server.address().port;
    hub = new WebSocketServer({host:'127.0.0.1',port:0,path:'/modules/mess'});
    await once(hub,'listening');
    await mkdir(config,{mode:0o700});
    const put = (name, value) => writeFile(join(config,name),value,{mode:0o600});
    const log = join(dir,'mail.log'), executable = join(dir,'fixture-himalaya.mjs');
    await writeFile(executable,await readFile(new URL('./fixtures/himalaya-mail.mjs',import.meta.url)),{mode:0o700});
    await Promise.all([
      put('module.key',moduleKey), put('matrix.token','synthetic'), put('matrix.json',JSON.stringify({base:`http://127.0.0.1:${port}`})),
      put('mail.json',JSON.stringify({executable,config:join(dir,'mail.conf')})),
      writeFile(join(dir,'mail.conf'),log),
    ]);
    const signal = AbortSignal.timeout(5000);
    const connection = once(hub,'connection',{signal});
    child = spawn(process.execPath,[fileURLToPath(new URL('../source/main.mjs',import.meta.url))],{env:{...process.env,
      REFAINERY_MESS_CONFIG_DIR:config, REFAINERY_MESS_STATE_DIR:join(dir,'state'), REFAINERY_NOC_MODULE_PORT:String(hub.address().port), RUNTIME_DIRECTORY:dir}});
    child.stderr.on('data',data=>{output+=data;});
    exit = once(child,'exit');
    let req;
    [peer, req] = await connection;
    assert.equal(peer.protocol,'refainery.module.v2');
    assert.equal(req.headers.authorization,`Bearer ${moduleKey}`);
    const receive = async match => {
      for await (const [data] of on(peer,'message',{signal})) {
        const value = JSON.parse(data);
        if (match(value)) return value;
      }
    };
    assert.equal((await receive(x=>x.id === 'register')).method,'noc.register');
    peer.send(JSON.stringify({jsonrpc:'2.0',id:'register',result:{registered:true}}));
    let counter = 0;
    async function call(method,params) {
      const id = `request-${++counter}`;
      const answer = receive(x=>x.id === id);
      peer.send(JSON.stringify({jsonrpc:'2.0',id,method,params}));
      return answer;
    }
    const selector = {format:'doc-v1'};
    let history;
    for (let i=0; i<30 && !history?.result; i++) {
      history = await call('mess.history',{id,...selector});
      if (!history.result) await delay(20);
    }
    assert.equal(history.result.messages[0].document.markdown,'\\*literal\\*  \n1\\. Second line');
    const exact = await call('mess.event',{id,event,...selector,offset:'0',revision:history.result.messages[0].document.revision});
    assert.deepEqual(exact.result,{document:history.result.messages[0].document});
    assert.equal((await call('mess.history',{id,...selector,part:'0'})).error.data.status,400);
    const input = {account:'first',mailbox:'first/inbox',id:'17'};
    const read = await call('mess.mail',{action:'read',input:{...input,...selector}});
    assert.equal(read.error,undefined,JSON.stringify(read.error));
    assert.equal(read.result.document.markdown,'Body for first');
    assert.equal(read.result.text,undefined);
    assert.equal((await call('mess.mail',{action:'content',input:{...input,format:'html'}})).error.data.status,400);
    assert.ok(matrixReads.every(r=>r.method === 'GET'));
  } catch (error) {
    if (output) throw new Error(`MESS fixture stderr: ${output}`,{cause:error});
    throw error;
  } finally {
    peer?.terminate();
    child?.kill('SIGTERM');
    if (exit) await exit;
    if (hub) await new Promise(resolve=>hub.close(resolve));
    if (server) await new Promise(resolve=>server.close(resolve));
    await rm(dir,{recursive:true,force:true});
  }
});
