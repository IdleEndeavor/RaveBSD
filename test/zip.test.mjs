// zipFolder output unpacks with extractZip, and an entry naming a path outside the folder is skipped.
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { zipFolder, zipSize, extractZip, listFiles } from '../src/zip.js';

const d = fs.mkdtempSync(path.join(os.tmpdir(), 'rbsd-zip-'));
fs.mkdirSync(path.join(d, 'src/disc 2'), { recursive: true });
fs.writeFileSync(path.join(d, 'src/01.mp3'), 'A'.repeat(5000));
fs.writeFileSync(path.join(d, 'src/disc 2/02.mp3'), 'B'.repeat(7));
fs.writeFileSync(path.join(d, 'src/empty.txt'), ''); // an empty file must not stop the rest
const out = fs.createWriteStream(path.join(d, 'book.zip'));
await zipFolder(path.join(d, 'src'), out, 'book');
await new Promise(r => out.end(r));
const got = (await extractZip(path.join(d, 'book.zip'), path.join(d, 'x'))).map(p => path.relative(d, p) + ':' + fs.statSync(p).size);
assert.deepEqual(got, ['x/book/01.mp3:5000', 'x/book/disc 2/02.mp3:7', 'x/book/empty.txt:0']);
// The size told beforehand is the size written, also past 4 GB (here: from the first byte, or after the first file).
for (const far of [undefined, 0, 5000]) {
    let n = 0; await zipFolder(path.join(d, 'src'), new Writable({ write(c, e, ok) { n += c.length; ok(); } }), 'book', far);
    assert.equal(n, zipSize(path.join(d, 'src'), 'book', far));
}
// A stored entry named "../evil.mp3": hand-built so the name survives.
const name = Buffer.from('../evil.mp3'), data = Buffer.from('x');
const u16 = n => { const b = Buffer.alloc(2); b.writeUInt16LE(n); return b; }, u32 = n => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const local = Buffer.concat([u32(0x04034b50), u16(20), u16(0), u16(0), u32(0), u32(0), u32(1), u32(1), u16(name.length), u16(0), name, data]);
const cd = Buffer.concat([u32(0x02014b50), u16(20), u16(20), u16(0), u16(0), u32(0), u32(0), u32(1), u32(1), u16(name.length), u16(0), u16(0), u16(0), u16(0), u32(0), u32(0), name]);
fs.writeFileSync(path.join(d, 'evil.zip'), Buffer.concat([local, cd, u32(0x06054b50), u16(0), u16(0), u16(1), u16(1), u32(cd.length), u32(local.length), u16(0)]));
assert.deepEqual(await extractZip(path.join(d, 'evil.zip'), path.join(d, 'y')), []);
// Two names in an old code page differ only in a letter that is no UTF-8: both files are kept. A locked zip says so instead of handing out noise.
const zipOf = (names, flag = 0) => {
    const locals = [], heads = []; let at = 0;
    for (const n of names.map(x => Buffer.from(x, 'latin1'))) {
        const l = Buffer.concat([u32(0x04034b50), u16(20), u16(flag), u16(0), u32(0), u32(0), u32(1), u32(1), u16(n.length), u16(0), n, data]);
        heads.push(Buffer.concat([u32(0x02014b50), u16(20), u16(20), u16(flag), u16(0), u32(0), u32(0), u32(1), u32(1), u16(n.length), u16(0), u16(0), u16(0), u16(0), u32(0), u32(at), n]));
        locals.push(l); at += l.length;
    }
    const h = Buffer.concat(heads), to = path.join(d, 'made.zip');
    fs.writeFileSync(to, Buffer.concat([...locals, h, u32(0x06054b50), u16(0), u16(0), u16(names.length), u16(names.length), u32(h.length), u32(at), u16(0)]));
    return to;
};
assert.equal(new Set(await extractZip(zipOf(['Teil \x84.mp3', 'Teil \x94.mp3']), path.join(d, 'z'))).size, 2);
await assert.rejects(extractZip(zipOf(['a.mp3'], 1), path.join(d, 'w')), /password/);
await assert.rejects(extractZip(path.join(d, 'book.zip'), path.join(d, 'v'), 1), /more than there is room for/);
// Names longer than a disk takes (they are UTF-8 in the zip) are cut, and still told apart. A track that arrived damaged is not filed as if it were whole.
const long = [1, 2, 10].map(n => Buffer.from('\u0416'.repeat(70) + n + '\u0416'.repeat(70) + '.mp3').toString('latin1')), cutNames = await extractZip(zipOf(long), path.join(d, 'u'));
assert.deepEqual(listFiles(path.join(d, 'u')).map(f => +f.rel.match(/\d+/)[0]), [1, 2, 10]); assert.ok(cutNames.every(f => f.endsWith('.mp3') && Buffer.byteLength(path.basename(f)) < 256));
{ const b = fs.readFileSync(path.join(d, 'book.zip')); b[30 + b.readUInt16LE(26)] ^= 1; fs.writeFileSync(path.join(d, 'hurt.zip'), b); await assert.rejects(extractZip(path.join(d, 'hurt.zip'), path.join(d, 't')), /damaged/); }
// An archive whose folder nobody may read (as bsdtar leaves it) is unpacked all the same; one whose folder goes away meanwhile
// fails, and the server goes on. An EPUB made to be slow to read is not.
const { unpackArchive, epubDetails } = await import('../src/unpack.js');
fs.mkdirSync(path.join(d, 'bin')); fs.writeFileSync(path.join(d, 'a.rar'), 'x'); const was = process.env.PATH; process.env.PATH = path.join(d, 'bin') + path.delimiter + was;
const bsdtar = sh => fs.writeFileSync(path.join(d, 'bin', 'bsdtar'), '#!/bin/sh\n' + sh, { mode: 0o755 });
bsdtar('mkdir in && echo hello > in/a.epub && chmod 000 in/a.epub in');
assert.deepEqual((await unpackArchive(path.join(d, 'a.rar'), path.join(d, 'r1'))).map(f => fs.readFileSync(f, 'utf8')), ['hello\n']);
bsdtar(`rm -r '${path.join(d, 'r2')}'`);
await assert.rejects(unpackArchive(path.join(d, 'a.rar'), path.join(d, 'r2')), /could not be unpacked/);
process.env.PATH = was;
fs.mkdirSync(path.join(d, 'e')); fs.writeFileSync(path.join(d, 'e', 'c.opf'), '<dc:title>Emma</dc:title>' + '<meta '.repeat(50000) + '<dc:creator'.repeat(20000));
{ const w = fs.createWriteStream(path.join(d, 'e.epub')); await zipFolder(path.join(d, 'e'), w, ''); await new Promise(ok => w.end(ok)); const t = Date.now(); assert.equal((await epubDetails(path.join(d, 'e.epub'))).title, 'Emma'); assert.ok(Date.now() - t < 1500, `${Date.now() - t} ms`); }
// A title that is nothing but "<" holds the server up no more than any other.
fs.writeFileSync(path.join(d, 'e', 'c.opf'), '<dc:title>' + '<'.repeat(99000) + '</dc:title><dc:creator>B</dc:creator>');
{ const w = fs.createWriteStream(path.join(d, 'e2.epub')); await zipFolder(path.join(d, 'e'), w, ''); await new Promise(ok => w.end(ok)); const t = Date.now(); await epubDetails(path.join(d, 'e2.epub')); assert.ok(Date.now() - t < 2000, 'a made-up title takes no time'); }
// Tracks in number order (2 before 10), as players expect.
fs.mkdirSync(path.join(d, 'n'));
for (const f of ['10.mp3', '2.mp3']) fs.writeFileSync(path.join(d, 'n', f), '');
assert.deepEqual(listFiles(path.join(d, 'n')).map(f => f.rel), ['2.mp3', '10.mp3']);
fs.rmSync(d, { recursive: true, force: true });
console.log('zip: ok');
