import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { crc32 } from 'node:zlib';
import { join } from 'node:path';
import { openDisplayCache, renderDisplay } from '../source/display.mjs';

const magick = (args,input) => execFileSync('magick',['-limit','thread','1',...args],{input});
for (const format of ['HEIC','AVIF','JPEG','WEBP','PNG','GIF']) {
  test(`bounded ${format} still for HELM`, async () => {
    const sticker = ['WEBP','PNG','GIF'].includes(format);
    const input = magick(['-size','1800x900',sticker ? 'xc:none' : 'xc:red','-fill','blue','-draw','circle 128,128 128,16',`${format}:-`]);
    const { mime, bytes } = await renderDisplay(input,sticker ? 'sticker' : 'image');
    assert.equal(mime,sticker ? 'image/png' : 'image/jpeg');
    assert.equal(magick(['-','-format','%w %h %[opaque]','info:'],bytes).toString().toLowerCase(),`1024 512 ${!sticker}`);
  });
}

test('a palette APNG yields a single transparent RGBA poster, not an animation', async () => {
  const still = magick(['-size','480x480','xc:none','-fill','blue','-draw','rectangle 30,30 120,120','PNG8:-']);
  function chunk(tag,...values) {
    const b = Buffer.alloc(values.length * 4 + 12);
    b.writeUInt32BE(b.length-12);
    b.write(tag,4);
    values.forEach((n,i)=>b.writeUInt32BE(n,8+i*4));
    b.writeUInt32BE(crc32(b.subarray(4,-4)),b.length-4);
    return b;
  }
  const frame = Buffer.alloc(38);
  frame.writeUInt32BE(26); frame.write('fcTL',4);
  frame.writeUInt32BE(480,12); frame.writeUInt32BE(480,16);
  frame.writeUInt32BE(crc32(frame.subarray(4,-4)),34);
  const at = still.indexOf('IDAT')-4;
  const apng = Buffer.concat([still.subarray(0,33),chunk('acTL',1,0),still.subarray(33,at),frame,still.subarray(at)]);
  const { bytes } = await renderDisplay(apng,'sticker');
  assert.equal(bytes[25],6);
  assert.equal(bytes.includes('acTL'),false);
  assert.equal(magick(['-','-format','%[opaque]','info:'],bytes).toString().toLowerCase(),'false');
});

test('invalid raster input is not prepared; new grants are checked even on persistent hits', async t => {
  await assert.rejects(renderDisplay(Buffer.from('<svg/>'),'image'),{status:422});
  await assert.rejects(renderDisplay(Buffer.from('ffd8ff00','hex'),'image'),{status:422});
  const root = await mkdtemp(join(tmpdir(),'mess-display-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const path = join(root,'cache.sqlite');
  const input = magick(['-size','12x12','xc:green','JPEG:-']);
  const no = () => { throw Object.assign(new Error('revoked'),{status:404}); };
  let cache = await openDisplayCache(path);
  await assert.rejects(cache.get('one','image',async()=>input,no),{status:404});
  const hit = await cache.get('one','image',async()=>input,()=>{});
  cache.close();
  cache = await openDisplayCache(path);
  t.after(()=>cache.close());
  assert.deepEqual(await cache.get('one','image',no,()=>{}),hit);
  await assert.rejects(cache.get('one','image',no,no),{status:404});
  await assert.rejects(cache.get('two','image',no,()=>{}),{status:404});
});
