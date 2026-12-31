import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdtemp, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { problem } from './rich-matrix.mjs';

const limit = 8 * 1024 * 1024;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const png = Buffer.from('89504e470d0a1a0a','hex');

// Never let a filename, reported MIME or an embedded URL select a delegate.
function codec(b) {
  if (b.subarray(0,8).equals(png)) return 'PNG';
  if (b[0] === 255 && b[1] === 216 && b[2] === 255) return 'JPEG';
  const tag = at => b.toString('latin1',at,at+4);
  if (tag(0) === 'RIFF' && tag(8) === 'WEBP') return 'WEBP';
  if (/^GIF8[79]a$/.test(b.toString('latin1',0,6))) return 'GIF';
  if (tag(4) === 'ftyp' && ['heic','heix','hevc','hevx','mif1','msf1','avif','avis'].includes(tag(8))) return 'HEIC';
  throw problem(422);
}

// @relation(RF-SW-MESS-014, scope=range_start, role=Implementation)
export async function renderDisplay(input,kind) {
  if (input.length > limit) throw problem(413);
  const format = codec(input);
  const alpha = kind === 'sticker' || ['PNG','GIF','WEBP'].includes(format);
  const dir = await mkdtemp(join(tmpdir(),'mess-image-'));
  try {
    const bytes = await new Promise((resolve,reject) => {
      // Decode one still, in a short-lived process. Bound native allocations
      // (including codec allocations outside ImageMagick) and spill files.
      const child = execFile('/usr/bin/prlimit', [
        '--as=1610612736','--cpu=4','--fsize=16777216','--core=0','--','/usr/bin/magick',
        '-limit','thread','1','-limit','memory','512MiB','-limit','map','0','-limit','disk','0',
        '-limit','width','16384','-limit','height','16384',`${format}:-[0]`,
        '-auto-orient','-resize','1024x1024>','-colorspace','sRGB','-strip','-depth','8',
        ...(alpha ? ['-define','png:exclude-chunks=all','PNG32:-'] : ['-quality','90','JPEG:-']),
      ], { cwd:dir, env:{PATH:'/usr/bin',HOME:dir,TMPDIR:dir,MAGICK_TEMPORARY_PATH:dir},
        timeout:5000, killSignal:'SIGKILL', maxBuffer:limit, encoding:'buffer' }, (err,out,stderr) => {
        if (!err) return resolve(out);
        // A missing tool/codec, resource exhaustion or timeout is not proof
        // that the source is bad. Never log the child's private diagnostics.
        const bad = err.code === 1 && /corrupt|invalid|insufficient image data|improper image header|not a jpeg|not a png|unexpected end|premature|exceeds user limit/i.test(stderr.toString());
        reject(problem(bad ? 422 : 503));
      });
      child.stdin.on('error',()=>{}); // early decoder exit; handled by callback
      child.stdin.end(input);
    });
    if (!bytes.length || bytes.length > limit || codec(bytes) !== (alpha ? 'PNG' : 'JPEG')) throw problem(422);
    return {bytes,mime:alpha ? 'image/png' : 'image/jpeg'};
  } finally { await rm(dir,{recursive:true,force:true}); }
}

export async function openDisplayCache(path) {
  const fd = await open(path,constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK,0o600);
  try {
    const file = await fd.stat();
    if (!file.isFile() || file.uid !== process.getuid() || (file.mode & 0o077)) throw new Error('Unsafe display cache.');
  } finally { await fd.close(); }
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE IF NOT EXISTS display(id TEXT PRIMARY KEY, mime TEXT NOT NULL, checksum TEXT NOT NULL, bytes BLOB NOT NULL)`);
  const lookup = db.prepare('SELECT mime,checksum,bytes FROM display WHERE id=? AND length(bytes) BETWEEN 1 AND 8388608');
  const save = db.prepare('INSERT OR REPLACE INTO display VALUES (?,?,?,?)');
  const pending = new Map();
  return {
    async get(source,kind,fetchBytes,recheck) {
      const id = digest(JSON.stringify(['helm-v1',kind,source]));
      const hit = lookup.get(id);
      if (hit && digest(hit.bytes) === hit.checksum) {
        recheck();
        return {mime:hit.mime,bytes:Buffer.from(hit.bytes)};
      }
      // Share work, never grants. No database transaction spans network or codec I/O.
      if (!pending.has(id)) pending.set(id,(async () => {
        const input = await fetchBytes();
        recheck();
        const image = await renderDisplay(input,kind);
        recheck();
        save.run(id,image.mime,digest(image.bytes),image.bytes);
        return image;
      })().finally(()=>pending.delete(id)));
      const image = await pending.get(id);
      recheck();
      return image;
    },
    close: () => db.close(),
  };
}
// @relation(RF-SW-MESS-014, scope=range_end)
