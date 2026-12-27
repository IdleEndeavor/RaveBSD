// Torrents across a restart, against a stand-in qBittorrent on a spare local port: jobs caught mid-hand-over
// or mid-filing carry on, and the watcher never runs two rounds at once. Then what real torrents do: lie loose among
// others, be moved by qBittorrent, hold several books, or belong to the owner.
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rbsd-torrents-'));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const hash = c => c.repeat(40);
const seeded = path.join(root, 'seeded');
fs.mkdirSync(seeded);
for (const n of ['Slow', 'Filing']) fs.writeFileSync(path.join(seeded, n + '.epub'), n.repeat(100));
const torrents = {
    [hash('a')]: { name: 'Slow.epub', progress: 1, state: 'uploading', delay: 3500 }, // slower than one round
    [hash('b')]: { name: 'Filing.epub', progress: 1, state: 'uploading' },
    [hash('c')]: { name: 'Handed.epub', progress: 0.5, state: 'downloading' },
};
let trouble = 0, login = 'Ok.', logins = 0;
let inFlight = 0, most = 0, added = 0, slow = 0, asked = 0;
const removed = [];
const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/api/v2/auth/login') { logins++; if (login === 'Ok.') res.setHeader('Set-Cookie', 'SID=t'); return res.end(login); }
    let body = ''; for await (const c of req) body += c;
    if (slow) await sleep(slow);
    if (url.pathname === '/api/v2/torrents/add') { added++; return res.end('Ok.'); }
    if (url.pathname === '/api/v2/torrents/delete') { removed.push(new URLSearchParams(body).get('hashes')[0]); return res.end(''); }
    if (url.pathname === '/api/v2/torrents/files') return res.end(JSON.stringify(torrents[url.searchParams.get('hash')].files.map(name => ({ name }))));
    if (url.pathname.startsWith('/api/jobs/')) { asked++; if (trouble) return res.writeHead(502).end('busy'); const c = (torrents[url.pathname.slice(10)] || {}).cloud; if (!c) res.statusCode = 404; return res.end(JSON.stringify(c || {})); }
    if (url.pathname !== '/api/v2/torrents/info') return res.end('');
    const t = torrents[url.searchParams.get('hashes')];
    inFlight++; most = Math.max(most, inFlight);
    if (t && t.delay) await sleep(t.delay);
    inFlight--;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(t ? [{ save_path: seeded, content_path: path.join(seeded, t.name), size: 400, category: 'ravebsd', ...t }] : []));
});
await new Promise(r => server.listen(0, '127.0.0.1', r));

process.env.DATA_DIR = path.join(root, 'data');
fs.mkdirSync(path.join(process.env.DATA_DIR, 'books'), { recursive: true });
fs.writeFileSync(path.join(process.env.DATA_DIR, 'settings.json'), JSON.stringify({
    setupDone: true, qbit: { enabled: true, url: 'http://127.0.0.1:' + server.address().port }, shelves: { duplicate: 'both' } }));
const job = (c, title, state) => ({ id: 'job' + c, how: 'qbit', hash: hash(c), link: 'magnet:?xt=urn:btih:' + hash(c), kind: 'ebook', title, author: 'Q',
    state, progress: 0, bytes: 0, total: 400, owners: [], owner: { type: 'admin' }, addedToQbit: Date.now() });
// As a restart left them: one downloading, one being filed, one being handed to qBittorrent (already there).
fs.writeFileSync(path.join(process.env.DATA_DIR, 'shelf.json'), JSON.stringify({ items: [], jobs: [
    job('a', 'Slow', 'downloading'), job('b', 'Filing', 'renaming'), job('c', 'Handed', 'queued'), { ...job('d', 'Half', 'downloading'), how: 'direct', kind: 'audiobook', at: 'Q/Half/' }] }));
// Killed while the tracks of a direct download were being placed.
const half = path.join(process.env.DATA_DIR, 'audiobooks', 'Q', 'Half.incoming'); fs.mkdirSync(half, { recursive: true }); fs.writeFileSync(path.join(half, '01.mp3'), 'x');

const jobs = await import('../src/jobs.js');
await sleep(8000);
const admin = { role: 'admin' };
const titles = jobs.listShelf(admin).map(i => i.title).sort();
assert.deepEqual(titles, ['Filing', 'Slow'], 'both finished torrents are on the shelf, once each: ' + titles);
const cut = jobs.listJobs(admin).find(j => j.title === 'Half');
assert.match(cut.error, /restarted/); assert.ok(!fs.existsSync(path.dirname(half)), 'nothing half built stays on the shelf'); await jobs.cancel(cut.id, admin);
const left = jobs.listJobs(admin);
assert.equal(left.length, 1);
assert.equal(left[0].state, 'downloading', 'the job caught being handed over is watched again');
assert.equal(added, 0, 'a torrent qBittorrent already has is not added twice');
assert.equal(most, 1, 'the watcher never runs two rounds at once');
const filed = fs.readdirSync(path.join(process.env.DATA_DIR, 'books'), { recursive: true }).filter(f => /\.epub$/.test(f));
assert.equal(filed.length, 2, 'no second copy of a book: ' + filed);
console.log('torrents carry on after a restart: ok');

// As they come. Made here: { name: { file: size } }.
const put = (c, name, files, more = {}) => {
    for (const [f, n] of Object.entries(files)) { const to = path.join(seeded, f); fs.mkdirSync(path.dirname(to), { recursive: true }); fs.writeFileSync(to, Buffer.alloc(n, c)); }
    torrents[hash(c)] = { name, progress: 1, state: 'uploading', files: Object.keys(files), ...more };
};
const { registerResult } = await import('../src/sources.js'), { settings } = await import('../src/config.js');
const start = (c, title, mode, more = {}) => { const r = { title, author: 'Q', source: 'Test', magnet: 'magnet:?xt=urn:btih:' + hash(c), infoHash: hash(c), ...more }; registerResult(r, mode); return jobs.startDownload(r.id, '', admin); };
const shelved = t => jobs.listShelf(admin).filter(i => i.title === t), until = async (f, what) => { for (let i = 0; i < 150; i++) { if (f()) return; await sleep(100); } throw new Error('never happened: ' + what + ' ' + JSON.stringify(jobs.listJobs(admin))); };
put('d', 'Loose', { 'CD1/01.mp3': 300, 'CD2/01.mp3': 300 }, { content_path: seeded }); // no folder of its own: qBittorrent names its whole download folder
put('e', 'Formats', { 'Formats/x.epub': 300, 'Formats/x.pdf': 900, 'Formats/cover.jpg': 5000 });
put('f', 'Pack', { 'Pack/First Book.epub': 300, 'Pack/Second Book.epub': 310, 'Pack/Second Book.mobi': 900 });
put('1', 'Moving', { 'Moving/1.mp3': 300, 'Moving/2.mp3': 300 }, { state: 'moving', content_path: path.join(seeded, 'elsewhere/Moving') });
put('2', 'Mine', { 'Mine/1.mp3': 300, 'Mine/2.mp3': 300 }, { category: 'my own', progress: 0.5, state: 'downloading' });
settings.qbit.onFinish = 'move';
await Promise.all([start('d', 'Loose', 'audiobooks'), start('e', 'Formats', 'ebooks', { format: 'epub' }), start('f', 'Pack', 'ebooks', { format: 'epub' }), start('1', 'Moving', 'audiobooks')]);
const mine = await start('2', 'Mine', 'audiobooks');
await until(() => shelved('Loose')[0] && shelved('Formats')[0] && shelved('First Book')[0] && shelved('Second Book')[0], 'filed');
assert.equal(shelved('Loose')[0].tracks, 2, 'only its own files, not the whole download folder');
assert.equal(shelved('Formats')[0].format, 'epub', 'the book asked for, not the biggest file');
assert.deepEqual(['Pack', 'First Book', 'Second Book'].map(t => shelved(t).length), [0, 1, 1], 'each book in a pack is on the shelf');
assert.deepEqual(jobs.listJobs(admin).map(j => [j.title, j.state]).sort(), [['Handed', 'downloading'], ['Mine', 'downloading'], ['Moving', 'downloading']], 'files on the move are waited for');
Object.assign(torrents[hash('1')], { state: 'uploading', content_path: path.join(seeded, 'Moving') });
await until(() => shelved('Moving')[0], 'filed once moved');
// One that was in qBittorrent already is the owner's: a cancel leaves it there. One cancelled on its way there goes.
await jobs.cancel(mine.id, admin);
slow = 300;
const late = await start('3', 'Late', 'audiobooks'), before = added;
await sleep(100); await jobs.cancel(late.id, admin);
await until(() => removed.includes('3'), 'taken out again');
assert.equal(added, before + 1);
assert.deepEqual(removed.sort(), ['1', '3', 'd', 'e', 'f'], '"move" takes the finished ones, nothing takes the owner\'s');
await assert.rejects(start('4', 'No hash', 'audiobooks', { magnet: 'magnet:?dn=x', infoHash: '' }), /which torrent/, 'never the first torrent qBittorrent has');
console.log('loose, moving, packed and the owner\'s own torrents: ok');

// Only an archive: the book in it is filed. No book at all, or a .rar in pieces: it says so, and the torrent stays.
const { zipFolder } = await import('../src/zip.js');
const zipped = async (to, files) => { const d = path.join(root, 'tozip', path.basename(to)); for (const [f, n] of Object.entries(files)) { fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, f), Buffer.alloc(n, 'z')); } const out = fs.createWriteStream(to); await zipFolder(d, out, 'x'); await new Promise(ok => out.end(ok)); };
put('6', 'Boxed', { 'Boxed/readme.nfo': 9 }); await zipped(path.join(seeded, 'Boxed/boxed.zip'), { '01.mp3': 300, '02.mp3': 300 });
put('7', 'Film', { 'Film/film.mkv': 5000, 'Film/cover.jpg': 50, 'Film/readme.txt': 90 });
put('8', 'Pieces', { 'Pieces/b.part1.rar': 300, 'Pieces/b.part2.rar': 300 });
await Promise.all([start('6', 'Boxed', 'audiobooks'), start('7', 'Film', 'ebooks'), start('8', 'Pieces', 'ebooks')]);
const failed = t => jobs.listJobs(admin).find(j => j.title === t && j.state === 'failed');
await until(() => shelved('Boxed')[0] && failed('Film') && failed('Pieces'), 'archives');
assert.equal(shelved('Boxed')[0].tracks, 2);
assert.match(failed('Film').error, /no book in this torrent/); assert.match(failed('Pieces').error, /several pieces/);
assert.ok(!shelved('Film').length && fs.existsSync(path.join(seeded, 'Film/film.mkv')) && !removed.includes('7'), 'left as it was');
await until(() => !fs.readdirSync(path.join(process.env.DATA_DIR), { recursive: true }).some(f => /incoming/.test(f)), 'nothing unpacked is left behind, nor its folder');

// The book is in the archive, not in the note beside it. Volumes that share a file name or a title are each kept, also with
// "Replace it", and again when fetched again. Endings not on the list are filed, the films beside them not.
put('9', 'Noted', { 'Noted/Downloaded from a site.txt': 20 }); await zipped(path.join(seeded, 'Noted/noted.zip'), { 'noted.epub': 300 });
put('a', 'Volumes', { 'Volumes/Vol 1/001.cbz': 300, 'Volumes/Vol 2/001.cbz': 310, 'Volumes/Vol 3/001.cbz': 320 });
put('b', 'Letters', { 'Letters/First Letters.rtf': 300, 'Letters/Second Letters.rtf': 310 });
put('c', 'Odd', { 'Odd/odd.cb7': 300, 'Odd/trailer.mp4': 9000 });
put('0', 'Twins', { 'Twins/1/Twin Tale.epub': 300, 'Twins/2/Twin Tale.epub': 310 });
settings.shelves.duplicate = 'replace';
await Promise.all([start('9', 'Noted', 'ebooks', { format: 'zip' }), start('a', 'Volumes', 'ebooks'), start('b', 'Letters', 'ebooks'), start('0', 'Twins', 'ebooks')]);
if (!jobs.listJobs(admin).some(j => j.title === 'Odd')) await start('c', 'Odd', 'ebooks');
const sizes = t => shelved(t).map(i => i.size).sort();
await until(() => shelved('Noted')[0] && shelved('Second Letters')[0] && sizes('Twin Tale').length === 2 && shelved('Odd')[0] && jobs.listShelf(admin).filter(i => /^Volumes/.test(i.title)).length === 3, 'several books');
assert.equal(shelved('Noted')[0].format, 'epub'); assert.equal(shelved('Odd')[0].format, 'cb7'); assert.equal(shelved('First Letters').length, 1);
assert.deepEqual(sizes('Twin Tale'), [300, 310]);
const places = () => shelved('Twin Tale').map(i => i.path).sort(), had = places();
await start('0', 'Twins', 'ebooks'); await until(() => !jobs.listJobs(admin).some(j => j.title === 'Twins' || j.title === 'Twin Tale'), 'fetched again');
assert.deepEqual([places(), sizes('Twin Tale')], [had, [300, 310]], 'each replaces itself');
// A visitor's archive counts by what is in it.
Object.assign(settings.visitors, { downloads: true, quotaMB: 0.001, totalMB: 10 });
put('4', 'Bulky', { 'Bulky/x.nfo': 1 }, { size: 400 }); await zipped(path.join(seeded, 'Bulky/bulky.zip'), { 'bulky.epub': 5000 });
{ const r = { title: 'Bulky', author: 'Q', source: 'Test', magnet: 'magnet:?xt=urn:btih:' + hash('4'), infoHash: hash('4') }; registerResult(r, 'ebooks'); await jobs.startDownload(r.id, '', { role: 'visitor', vid: 'v1', ip: '1.2.3.4' }); }
await until(() => failed('Bulky'), 'too much for a visitor');
assert.match(failed('Bulky').error, /more than there is room for/); assert.ok(!shelved('Bulky').length);
// Torboxed says 0% while TorBox still fetches the torrent; its own interface knows how far that is. All of it there is
// not the book here yet, and a real qBittorrent, which has no such page, is asked once.
{
    const { torrentInfo, forgetSession, isComplete } = await import('../src/qbit.js'), h = hash('9');
    torrents[h] = { name: 'Cloud.epub', progress: 0, state: 'downloading', hash: h };
    forgetSession(); asked = 0;
    for (let i = 0; i < 3; i++) assert.equal((await torrentInfo(h)).cloud, null);
    assert.equal(asked, 1, 'qBittorrent is asked once');
    forgetSession();
    trouble = 1; await torrentInfo(h); trouble = 0; // Torboxed with trouble for a moment is still Torboxed
    torrents[h].cloud = { status: 'torbox', torboxProgress: 0.42, torboxSpeed: 1000 };
    await start('9', 'Cloud', 'ebooks');
    const cloudJob = () => jobs.listJobs(admin).find(j => j.title === 'Cloud') || {};
    await until(() => cloudJob().progress === 0.42, 'the percentage of TorBox');
    assert.deepEqual([cloudJob().step, cloudJob().speed, cloudJob().bytes], [{ what: 'cloud', pct: 42 }, 1000, 0]);
    torrents[h].cloud.torboxProgress = 1; assert.equal(isComplete(await torrentInfo(h)), false);
    torrents[h].cloud.status = 'downloading'; torrents[h].progress = 0.1;
    await until(() => cloudJob().progress === 0.1, 'the download to the server');
    assert.equal(cloudJob().step, undefined);
}
console.log('archives and packs in torrents: ok');

// A big copy holds up no other torrent, and one cancelled while it waits for that copy is never filed. What qBittorrent says is
// wrong is said, and a login it refused is not tried over and over: after five it lets nobody in for an hour.
{
    const { forgetSession } = await import('../src/qbit.js'), copy = fs.promises.copyFile, now = t => jobs.listJobs(admin).find(j => j.title === t) || {};
    let go; const held = new Promise(ok => { go = ok; }); fs.promises.copyFile = async (...a) => { await held; return copy(...a); };
    put('1', 'Big', { 'Big/big.mp3': 300 }); put('5', 'Next', { 'Next/next.mp3': 300 }); put('6', 'Going', { 'Going/x.nfo': 1 }, { progress: 0.1, state: 'downloading' });
    const [, next] = await Promise.all([start('1', 'Big', 'audiobooks'), start('5', 'Next', 'audiobooks'), start('6', 'Going', 'audiobooks')]);
    await until(() => now('Big').state === 'renaming' && now('Next').state === 'renaming', 'both finished');
    torrents[hash('6')].progress = 0.7; await until(() => now('Going').progress === 0.7, 'followed on during the copy');
    await jobs.cancel(next.id, admin); go(); await until(() => shelved('Big')[0], 'filed'); fs.promises.copyFile = copy;
    torrents[hash('6')].state = 'error'; await until(() => /with an error/.test(now('Going').qbitError), 'says so');
    login = 'Fails.'; forgetSession(); settings.qbit.password = 'x'; logins = 0;
    await until(() => /password/.test(now('Going').qbitError), 'the login is wrong, not the address'); await sleep(3500); assert.equal(logins, 1);
    login = 'Ok.'; await start('7', 'Asked again', 'audiobooks'); await until(() => /with an error/.test(now('Going').qbitError), 'let in again');
    assert.ok(!shelved('Next').length); await jobs.cancel(now('Going').id, admin); await until(() => now('Asked again').id && now('Asked again').state !== 'queued', 'handed over'); await jobs.cancel(now('Asked again').id, admin);
}
console.log('a copy, an error and a wrong login hold nothing up: ok');

// "Replace it": a visitor's download goes beside the owner's book. A folder that is not on the shelf's list is never cleared.
Object.assign(settings.visitors, { quotaMB: 100, totalMB: 1000 });
const visit = async (c, title, author) => { const r = { title, author, source: 'Test', magnet: 'magnet:?xt=urn:btih:' + hash(c), infoHash: hash(c) }; registerResult(r, 'ebooks'); return jobs.startDownload(r.id, '', { role: 'visitor', vid: 'v1', ip: '1.2.3.4' }); };
put('f', 'Visit', { 'Visit/visit.epub': 777 }); await visit('f', 'Noted', 'Q');
await until(() => shelved('Noted').length === 2, 'beside it');
assert.deepEqual(sizes('Noted'), [300, 777]); assert.equal(new Set(shelved('Noted').map(i => i.path)).size, 2);
const theirs = path.join(process.env.DATA_DIR, 'audiobooks', 'Q', 'Own Notes'); fs.mkdirSync(theirs, { recursive: true }); fs.writeFileSync(path.join(theirs, 'keep.txt'), 'x');
put('e', 'Blank', { 'Blank/1.mp3': 300, 'Blank/2.mp3': 300 }); await start('e', '()', 'audiobooks');
await until(() => shelved('()')[0], 'a title of nothing'); assert.ok(fs.existsSync(path.join(theirs, 'keep.txt')), 'the author\'s folder stays');
// A torrent RaveBSD fetched for somebody else, or that another download still needs, is not a visitor's to delete.
put('d', 'Shared', { 'Shared/a.epub': 300 }, { progress: 0.5, state: 'downloading' }); removed.length = 0;
const shared = await visit('d', 'Shared', 'Q'); await sleep(700); await jobs.cancel(shared.id, { role: 'visitor', vid: 'v1' });
await sleep(300); assert.ok(!removed.includes('d'), 'not deleted');
settings.shelves.duplicate = 'both';

// Renaming off: one file in a folder is named after the folder, and keeps its extension.
settings.shelves.rename = false;
put('5', 'Dune_64kb', { 'Dune_64kb/dune.m4b': 300, 'Dune_64kb/cover.jpg': 5000 });
await start('5', 'One', 'audiobooks');
await until(() => shelved('One')[0], 'one file in a folder');
assert.equal(path.basename(shelved('One')[0].path), 'Dune 64kb.m4b');

server.close();
fs.rmSync(root, { recursive: true, force: true });
process.exit(0);
