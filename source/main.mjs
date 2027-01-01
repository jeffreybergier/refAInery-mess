import { constants } from 'node:fs';
import { mkdir, open, lstat, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket from 'ws';
import { MatrixIdentityError, openMatrixReader } from './matrix.mjs';
import { createMail } from './mail.mjs';

const env = process.env;
const config = env.REFAINERY_MESS_CONFIG_DIR || join(env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'refainery', 'mess');
const state = env.REFAINERY_MESS_STATE_DIR || join(env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'refainery', 'mess');
const port = Number(env.REFAINERY_NOC_MODULE_PORT ?? 8001);
const uid = process.getuid();
const chatReadKeys = {
  'mess.history':['id','from','format'],
  'mess.event':['id','event','format','part','revision','offset'],
  'mess.relations':['id','event','kind','from','format'],
};
const startup = new AbortController();
let stopping = false, socket;
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => {
  stopping = true;
  startup.abort();
  socket?.terminate();
});

async function secret(path) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.uid !== uid || (info.mode & 0o077) || info.size > 64 * 1024) throw new Error('Unsafe MESS configuration.');
    return (await handle.readFile('utf8')).trim();
  } finally { await handle.close(); }
}

async function privateDirectory(path, create = false) {
  if (create) await mkdir(path, { recursive: true, mode: 0o700 });
  const info = await lstat(path);
  if (!info.isDirectory() || info.uid !== uid || (info.mode & 0o077)) throw new Error('Unsafe MESS directory.');
}

let publishChange, imagesInFlight = 0;
function serve(reader, key, mail) {
  return new Promise(resolve => {
    const peer = socket = new WebSocket(`ws://127.0.0.1:${port}/modules/mess`, 'refainery.module.v2', {
      headers: { Authorization: `Bearer ${key}` }, maxPayload: 12 * 1024 * 1024, handshakeTimeout: 3000,
    });
    let registered = false, inFlight = 0, mailInFlight = 0;
    const send = (id, data) => {
      if (peer.readyState === WebSocket.OPEN) peer.send(JSON.stringify({ jsonrpc: '2.0', id, ...data }), error => { if (error) peer.terminate(); });
    };
    const failure = status => ({ error: { code: -32000, message: 'MESS request unavailable.', data: { status } } });
    peer.on('open', () => peer.send(JSON.stringify({ jsonrpc: '2.0', id: 'register', method: 'noc.register', imageSend: 1 })));
    peer.on('error', () => peer.terminate());
    peer.on('close', () => { publishChange = undefined; resolve(); });
    peer.on('message', async (raw, binary) => {
      let message;
      try { if (!binary) message = JSON.parse(raw.toString()); } catch { /* Close on protocol error. */ }
      if (message?.jsonrpc !== '2.0' || typeof message.id !== 'string') return peer.terminate();
      if (raw.length > 16 * 1024 && (!registered || message.method !== 'mess.sendImage')) return send(message.id, failure(413));
      if (!registered) {
        if (message.id !== 'register' || message.result?.registered !== true) return peer.terminate();
        registered = true;
        publishChange = params => {
          if (peer.readyState === WebSocket.OPEN) peer.send(JSON.stringify({ jsonrpc: '2.0', method: 'mess.changed', params }),
            error => { if (error) peer.terminate(); });
        };
        return;
      }
      // @relation(RF-SW-MESS-022, scope=range_start, role=Implementation)
      if (message.method === 'mess.sendImage') {
        if (imagesInFlight >= 2) return send(message.id, failure(503));
        imagesInFlight++;
        try { send(message.id, { result: await reader.sendImage(message.params) }); }
        catch (error) { send(message.id, failure(error.status ?? 503)); }
        finally { imagesInFlight--; }
        return;
      }
      // @relation(RF-SW-MESS-022, scope=range_end)
      if (message.method === 'mess.mail') {
        if (!mail || mailInFlight >= 4) return send(message.id, failure(503));
        mailInFlight++;
        try { send(message.id, { result: await mail(message.params?.action, message.params?.input) }); }
        catch (error) { send(message.id, failure(error.status ?? 503)); }
        finally { mailInFlight--; }
        return;
      }
      if (inFlight >= 8) return send(message.id, failure(503));
      inFlight++;
      try {
        const p = message.params ?? {};
        if (Object.hasOwn(chatReadKeys,message.method) && (typeof p !== 'object' || Array.isArray(p) ||
            Object.keys(p).some(key=>!chatReadKeys[message.method].includes(key)))) return send(message.id,failure(400));
        if (message.method === 'mess.conversations') send(message.id, { result: reader.list(p.after) });
        else if (message.method === 'mess.history') send(message.id, { result: await reader.history(p.id, p.from, p) });
        else if (message.method === 'mess.event') send(message.id, { result: await reader.event(p.id, p.event, p) });
        else if (message.method === 'mess.relations') send(message.id, { result: await reader.relations(p.id, p.event, p.kind, p.from, p) });
        else if (message.method === 'mess.media') send(message.id, { result: await reader.media(p.id, p.event, p.part, p.rendition) });
        else if (message.method === 'mess.packs') send(message.id, { result: await reader.pack(p.action, p) });
        else if (message.method === 'mess.read') send(message.id, { result: await reader.markRead(p.id, p.event) });
        else if (message.method === 'mess.send') send(message.id, { result: await reader.send(p) });
        else if (message.method === 'mess.sendStatus') send(message.id, { result: reader.sendStatus(p.operationId) });
        else send(message.id, failure(404));
      } catch (error) { send(message.id, failure(error.status ?? 503)); }
      finally { inFlight--; }
    });
  });
}

try {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid NOC module port.');
  await privateDirectory(config);
  await privateDirectory(state, true);
  const key = await secret(join(config, 'module.key'));
  if (!/^[a-f0-9]{64}$/u.test(key)) throw new Error('Invalid module credential.');
  // The private state root belongs to this service. Discard interrupted codec scratch only.
  const imageScratch = join(state, 'outbound-image-scratch');
  await rm(imageScratch, { recursive:true, force:true });
  await privateDirectory(imageScratch, true);
  let retryMs = 1000;
  const reader = await openMatrixReader({ ...JSON.parse(await secret(join(config, 'matrix.json'))),
    imageScratch, token: await secret(join(config, 'matrix.token')), stateFile: join(state, 'matrix-state.json'), packsFile: join(state, 'line-packs.json'),
    outboxFile: join(state, 'matrix-outbox.sqlite'), displayFile: join(state, 'display.sqlite'),
    waitForMatrix: async () => {
      if (retryMs === 1000) console.error('MESS waiting for Matrix to verify the send identity; retrying.');
      await delay(retryMs, undefined, { signal: startup.signal });
      retryMs = Math.min(30000, retryMs * 2);
    } });
  if (retryMs > 1000) console.error('MESS Matrix identity verified; continuing startup.');
  let mail;
  try {
    const settings = JSON.parse(await secret(join(config, 'mail.json')));
    const attachmentDirectory = env.RUNTIME_DIRECTORY || undefined;
    if (attachmentDirectory !== undefined) {
      if (!isAbsolute(attachmentDirectory)) throw new Error('Invalid MESS runtime directory.');
      await privateDirectory(attachmentDirectory);
    }
    mail = createMail(settings, undefined, { attachmentDirectory });
  } catch (error) { if (error.code !== 'ENOENT') console.error('MESS mail configuration is unavailable.'); }
  await Promise.all([(async () => {
    while (!stopping) {
      await serve(reader, key, mail);
      if (!stopping) await delay(1000);
    }
  })(), (async () => {
    let failed = false;
    while (!stopping) {
      try {
        const change = await reader.sync();
        if (change) publishChange?.(change);
        failed = false;
      } catch {
        if (!failed) { console.error('MESS Matrix sync is unavailable; retrying.'); publishChange?.({}); }
        failed = true;
      }
      if (!stopping) await delay(3000);
    }
  })(), (async () => {
    // Provisioning can take much longer than a Matrix poll. It must never
    // block message sync, module RPCs, or the independent send outbox.
    while (!stopping) {
      try {
        if (await reader.provisionPacks()) publishChange?.({});
      } catch { console.error('MESS LINE pack progress could not be saved; retrying.'); }
      if (!stopping) await delay(3000);
    }
  })()]);
  reader.close();
} catch (error) {
  if (error instanceof MatrixIdentityError) {
    console.error('MESS could not verify the Matrix send identity. Check the account and token.');
    process.exitCode = 78;
  } else if (!stopping) {
    console.error('MESS could not start. Check private configuration and state paths.');
    process.exitCode = 1;
  }
}
