// Access modes: who may reach what, and how visitors share and lose books. Starts throwaway servers on spare
// ports with their own data folders; nothing here touches the network except Gutenberg-free local routes.
import assert from 'node:assert';
import http from 'node:http';
import zlib from 'node:zlib';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rbsd-access-'));
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ── Part 1: visitors in one process (no server): sharing, privacy, expiry ────
{
    process.env.DATA_DIR = path.join(root, 'jobs');
    fs.mkdirSync(path.join(process.env.DATA_DIR, 'books'), { recursive: true });
    const { settings } = await import('../src/config.js');
    const jobs = await import('../src/jobs.js');
    const { registerResult } = await import('../src/sources.js');
    settings.access.mode = 'public';
    const file = path.join(settings.shelves.ebookDir, 'A - Book.epub');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'x'.repeat(1000));
    const A = { role: 'visitor', vid: 'a'.repeat(24) }, B = { role: 'visitor', vid: 'b'.repeat(24) }, C = { role: 'visitor', vid: 'c'.repeat(24) };
    jobs.shelfRestore({ items: [{ id: 'aaaa0001', kind: 'ebook', title: 'Book', author: 'A', format: 'epub', size: 1000, path: file, fp: 'md5:' + 'f'.repeat(32),
        visitorsOnly: true, owners: [{ id: A.vid, at: Date.now(), savedAt: 0 }], addedAt: Date.now(), savedAt: 0, removedAt: 0 }] });
    const r = { title: 'Book', author: 'A', format: 'epub', source: 'Library Genesis', md5: 'F'.repeat(32), directUrl: 'https://libgen.example/get.php?md5=x' };
    registerResult(r, 'ebooks');
    assert.equal(jobs.listShelf(B).length, 0, 'B cannot see A\'s book');
    const got = await jobs.startDownload(r.id, '', B);
    assert.equal(got.shelfId, 'aaaa0001', 'B is handed the copy already on the server');
    assert.equal(jobs.listShelf(B).length, 1);
    assert.equal(jobs.listShelf(C).length, 0, 'C still sees nothing');
    await jobs.deleteItems(['aaaa0001'], A);
    assert.ok(fs.existsSync(file), 'A letting go keeps the file while B holds it');
    await jobs.tidy(Date.now() + (settings.visitors.keepDays + 1) * 864e5);
    assert.ok(!fs.existsSync(file), 'once B\'s copy expires the file goes');
    assert.equal(jobs.listShelf({ role: 'admin' }).length, 0);
    console.log('visitors share and expire: ok');
}
// Saves, "On the shelf" and tidying, in the same process.
{
    const { settings, statsFor, countDownload, stats } = await import('../src/config.js');
    { // The day and the year are both the server's own, where it is already tomorrow or still yesterday.
        const was = process.env.TZ; process.env.TZ = new Date().getUTCHours() < 12 ? 'Etc/GMT+12' : 'Pacific/Kiritimati';
        const d = new Date(), own = [d.getFullYear(), d.getMonth() + 1, d.getDate()].map(n => String(n).padStart(2, '0')).join('-');
        countDownload({ kind: 'ebook', format: 'epub', bytes: 5, author: 'Ann Example' });
        assert.deepEqual([stats.days[own].ebook, statsFor('year').ebook, statsFor('30d').last30Bytes], [1, 1, 5]);
        delete stats.days[own]; if (was === undefined) delete process.env.TZ; else process.env.TZ = was;
    }
    const jobs = await import('../src/jobs.js');
    const saved = () => statsFor('all').saved;
    const file = path.join(settings.shelves.ebookDir, 'B', 'Saved.epub');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'x'.repeat(1000));
    const V = { role: 'visitor', vid: 'd'.repeat(24) }, W = { role: 'visitor', vid: 'e'.repeat(24) }, admin = { role: 'admin' };
    jobs.shelfRestore({ items: [{ id: 'bbbb0001', kind: 'ebook', title: 'Saved', author: 'B', format: 'epub', size: 1000, path: file, addedAt: Date.now(), savedAt: 0, removedAt: 0,
        owners: [{ id: V.vid, at: Date.now(), savedAt: 0 }] }] });
    const item = jobs.getItem('bbbb0001'), n = saved();
    jobs.markSaved(item, admin); jobs.markSaved(item, admin);
    assert.equal(saved(), n + 1, 'saving a book again does not count again');
    jobs.markSaved(item, V); jobs.markSaved(item, V);
    assert.equal(saved(), n + 2, 'a visitor\'s first save of their copy counts once');
    // A cached search answer said "not on the shelf"; the shelf as it is now decides.
    const r = { id: 'stale', kind: 'ebook', title: 'Saved', author: 'B', onShelf: false };
    assert.equal(jobs.liveMarks(admin, r).onShelf, true, 'on the shelf now, whatever the cache said');
    { const i = jobs.listShelf(admin).find(x => x.title === 'Saved'), was = [i.format, i.size]; Object.assign(i, { format: 'epub', size: 1e6 });
        const has = x => jobs.onShelfFor(admin, { ...r, ...x });
        assert.deepEqual([has({ format: 'epub', filesize: 1.05e6 }), has({ format: 'mobi', filesize: 1e6 }), has({ format: 'epub', filesize: 2e6 })], [true, false, false], 'only the same edition counts');
        [i.format, i.size] = was; }
    { // What of a path is not blurred: from the author's folder on, also in a folder that is the shelf's no more.
        const at = (p, more) => jobs.readableAt({ kind: 'ebook', title: 'Dune', author: 'Frank Herbert', year: '1965', format: 'epub', path: p, ...more });
        assert.equal(at(path.join(settings.shelves.ebookDir, 'Any', 'Where.epub')), 'Any/Where.epub');
        assert.equal(at('/home/someone/old/Frank Herbert/Dune (1965).epub'), 'Frank Herbert/Dune (1965).epub');
        assert.equal(at('/home/someone/old/Dune.epub'), 'Dune.epub', 'no folder of ours, so none is shown');
    }
    { const was = { ...settings.shelves }, name = () => jobs.liveMarks(admin, { ...r, id: 'fresh', title: 'Fresh', format: 'epub' }).fileAs; // not on the shelf yet
        settings.shelves.ebookTemplate = '{title} by {author}'; const first = [name(), name()]; settings.shelves.ebookTemplate = '{author} wrote {title}';
        assert.deepEqual([...first, name()], ['Fresh by B.epub', 'Fresh by B.epub', 'B wrote Fresh.epub'], 'a new way of naming files shows at once');
        settings.shelves.rename = false; assert.match(name(), /the name it comes with/); Object.assign(settings.shelves, was); }
    assert.equal(jobs.liveMarks(V, r).onShelf, true, 'the visitor holds it');
    assert.equal(jobs.liveMarks(W, r).onShelf, false, 'another visitor does not');
    fs.rmSync(file); jobs.checkMoved();
    assert.equal(jobs.onShelfFor(admin, { ...r, onShelf: true }), false, 'a moved book is not on the shelf');
    // "Remove from the server once saved" takes the empty author folder with the file, like Delete does.
    const old = path.join(settings.shelves.ebookDir, 'C', 'Gone.epub');
    fs.mkdirSync(path.dirname(old), { recursive: true });
    fs.writeFileSync(old, 'x'.repeat(1000));
    jobs.shelfRestore({ items: [{ id: 'cccc0001', kind: 'ebook', title: 'Gone', author: 'C', format: 'epub', size: 1000, path: old, addedAt: 0, savedAt: Date.now() - 2 * 864e5, removedAt: 0 }] });
    settings.storage.removeAfterSaved = true;
    await jobs.tidy();
    settings.storage.removeAfterSaved = false;
    assert.ok(!fs.existsSync(path.dirname(old)), 'no empty author folder left behind');
    console.log('saves, shelf marks, tidy: ok');
}
// Letting go of a download stops it; only its owner may; Z-Library stays the owner's.
{
    const { settings } = await import('../src/config.js');
    const jobs = await import('../src/jobs.js');
    const { registerResult } = await import('../src/sources.js');
    settings.qbit.directSlots = 0; // nothing starts, so nothing reaches the network
    const admin = { role: 'admin' }, V = { role: 'visitor', vid: 'f'.repeat(24) };
    const U1 = { role: 'user', user: { id: 'u1' } }, U2 = { role: 'user', user: { id: 'u2' } };
    const result = (title, directUrl) => { const r = { title, author: 'T', format: 'epub', filesize: 1000, source: 'Test', directUrl }; registerResult(r, 'ebooks'); return r; };
    const ids = () => jobs.listJobs(admin).map(j => j.id);

    const a = await jobs.startDownload(result('Forgotten', 'https://files.example/a.epub').id, '', V);
    assert.ok(ids().includes(a.id), 'the visitor\'s download is queued');
    jobs.forget(a.id, V);
    assert.ok(!ids().includes(a.id), 'forgetting it stops it instead of leaving it to finish with no owner');

    const shared = result('Shared', 'https://files.example/s.epub');
    const s = await jobs.startDownload(shared.id, '', admin);
    assert.equal((await jobs.startDownload(shared.id, '', V)).id, s.id, 'the visitor joins the admin\'s download');
    jobs.forget(s.id, V);
    assert.ok(ids().includes(s.id), 'a visitor letting go does not stop the admin\'s download');
    jobs.forget(s.id, admin);

    await assert.rejects(jobs.startDownload(result('Zlib','/dl/zlib?id=1&hash=x').id, '', V), /for the owner/, 'visitors cannot spend the owner\'s Z-Library limit');

    const b = await jobs.startDownload(result('Theirs', 'https://files.example/b.epub').id, '', U1);
    jobs.forget(b.id, U2);
    assert.ok(ids().includes(b.id), 'a family user cannot forget someone else\'s download');
    jobs.forget(b.id, U1);
    assert.ok(!ids().includes(b.id), 'its owner can');
    settings.qbit.directSlots = 2;
    console.log('forget stops downloads: ok');
}
// Two downloads at once never land on the same file.
{
    const { settings } = await import('../src/config.js');
    const jobs = await import('../src/jobs.js');
    const { registerResult } = await import('../src/sources.js');
    settings.qbit.directSlots = 0;
    const admin = { role: 'admin' };
    const r = { title: 'Twice', author: 'T', format: 'epub', source: 'Test', directUrl: 'https://files.example/t.epub' };
    registerResult(r, 'ebooks');
    const [x, y] = await Promise.all([jobs.startDownload(r.id, '', admin), jobs.startDownload(r.id, '', admin)]);
    assert.equal(x.id, y.id, 'a double click starts one download');
    jobs.forget(x.id, admin);
    settings.qbit.directSlots = 2;

    const tmp = fs.mkdtempSync(path.join(root, 'filing-'));
    const job = n => ({ id: 'race' + n, kind: 'ebook', title: 'Race', author: 'R', format: 'epub', how: 'direct', owners: [] });
    const part = n => { const f = path.join(tmp, n + '.part'); fs.writeFileSync(f, String(n).repeat(500)); return f; };
    settings.shelves.duplicate = 'both';
    await Promise.all([jobs.fileIt(job(1), [part(1)]), jobs.fileIt(job(2), [part(2)])]);
    const filed = fs.readdirSync(path.join(settings.shelves.ebookDir, 'R')).filter(f => f.startsWith('Race'));
    assert.equal(filed.length, 2, '"keep both" keeps both, not one written over the other: ' + filed);
    settings.shelves.duplicate = 'skip';
    console.log('downloads never share a file: ok');

    // #7: a file an earlier try left behind (same size, on no shelf) is shelved once; a different one stays as it is, with the book beside it.
    const admin2 = { role: 'admin' }, rows = t => jobs.listShelf(admin2).filter(i => i.title === t);
    const book = (id, title) => ({ id, kind: 'ebook', title, author: 'L', format: 'epub', how: 'direct', owners: [] });
    const left = path.join(settings.shelves.ebookDir, 'L', 'Left.epub');
    fs.mkdirSync(path.dirname(left), { recursive: true }); fs.writeFileSync(left, 'x'.repeat(700));
    const p = (n, body) => { const f = path.join(tmp, n + '.part'); fs.writeFileSync(f, body); return f; };
    await Promise.all([jobs.fileIt(book('l1', 'Left'), [p('l1', 'x'.repeat(700))]), jobs.fileIt(book('l2', 'Left'), [p('l2', 'x'.repeat(700))])]);
    assert.equal(rows('Left').length, 1, 'the leftover file is shelved once, even by two downloads at once');
    fs.writeFileSync(path.join(settings.shelves.ebookDir, 'L', 'Other.epub'), 'y'.repeat(10));
    const skipped = book('o1', 'Other');
    await jobs.fileIt(skipped, [p('o1', 'z'.repeat(20))]);
    assert.deepEqual(rows('Other').map(i => path.basename(i.path)), ['Other (2).epub'], 'a different file with that name is not taken for the book');
    assert.equal(fs.readFileSync(path.join(settings.shelves.ebookDir, 'L', 'Other.epub'), 'utf8'), 'y'.repeat(10), 'nor written over');
    // "Skip it" skips the same book, not another edition that happens to get the same name (two translations of one title).
    await jobs.fileIt({ ...book('e1', 'Edition'), fp: 'a' }, [p('e1', '1'.repeat(30))]);
    await jobs.fileIt({ ...book('e2', 'Edition'), fp: 'b' }, [p('e2', '2'.repeat(40))]);
    assert.equal(rows('Edition').length, 2, 'both editions are on the shelf');
    await jobs.fileIt({ ...book('e3', 'Edition'), fp: 'a' }, [p('e3', '1'.repeat(30))]);
    assert.equal(rows('Edition').length, 2, 'the same one again is skipped');
    // A torrent whose post never named the author apart is still filed under them.
    await jobs.fileIt({ ...book('n1', 'Quiet Year - Ann Example'), author: '', source: 'AudiobookBay' }, [p('n1', '3'.repeat(50))]);
    assert.ok(fs.existsSync(path.join(settings.shelves.ebookDir, 'Ann Example', 'Quiet Year.epub')), 'filed under the author in its title');
    console.log('leftover files after a failed try: ok');
}

// Whole downloads from a made-up site: the path shown is the path the file gets, and what goes wrong leaves nothing behind.
{
    const http = (await import('node:http')).default, { zipFolder } = await import('../src/zip.js');
    const { settings } = await import('../src/config.js'), jobs = await import('../src/jobs.js'), { registerResult } = await import('../src/sources.js');
    const mp3 = n => Buffer.concat([Buffer.from('ID3\x04'), Buffer.alloc(3000, n)]), junk = Buffer.alloc(9000);
    const zip = async files => {
        const d = fs.mkdtempSync(path.join(root, 'zip-')), to = d + '.zip', out = fs.createWriteStream(to);
        for (const [n, b] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(d, n)), { recursive: true }); fs.writeFileSync(path.join(d, n), b); }
        await zipFolder(d, out); await new Promise(ok => out.end(ok));
        return fs.readFileSync(to);
    };
    const files = {
        'dune_[x].epub': Buffer.alloc(4000, 1), 'dune2.epub': Buffer.alloc(5000, 2), 'dune.m4b': Buffer.alloc(6000, 3), 'limit.epub': 'You have reached the daily limit. '.repeat(20), 'page.epub': '<!DOCTYPE html><title>Too many downloads</title>' + ' '.repeat(500),
        // Discs that repeat their track names, and what a Mac adds beside each file.
        'dune_tracks.zip': await zip({ 'CD1/01.mp3': mp3(1), 'CD2/01.mp3': mp3(2), 'CD10/01.mp3': mp3(3), '__MACOSX/CD1/._01.mp3': junk, 'cover.jpg': junk }),
        'dune_64kb.zip': await zip({ 'x/dune.m4b': Buffer.alloc(6000, 3) }),
        'scans_epub.zip': await zip({ 'x/1.djvu': junk }),
        'one.zip': await zip({ 'x/dune.mp3': mp3(1), 'x/cover.jpg': junk }),
        'big.zip': await zip(Object.fromEntries(Array.from({ length: 60 }, (_, i) => [i + '.mp3', Buffer.alloc(1e6, i)]))),
    };
    let asked = 0;
    const site = http.createServer((q, r) => { asked++; const n = decodeURIComponent(q.url.slice(1).split('?')[0]); if (q.url.includes('busy')) return r.writeHead(503).end(); r.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': `attachment; filename="${n}"` }); if (q.url.includes('nosize')) r.write(files[n].subarray(0, 100)); r.end(files[n]); });
    await new Promise(ok => site.listen(0, '127.0.0.1', ok));
    // The one way past the check for private addresses: *.fake is this site.
    const real = http.request;
    http.request = (u, o, cb) => real(u, String(u.hostname).endsWith('.fake') ? { ...o, lookup: (n, x, done) => (x.all ? done(null, [{ address: '127.0.0.1', family: 4 }]) : done(null, '127.0.0.1', 4)) } : o, cb);
    const admin = { role: 'admin' }, dirs = { ebooks: settings.shelves.ebookDir, audiobooks: settings.shelves.audioDir }, was = { ...settings.shelves };
    const on = async f => { for (let i = 0; i < 400; i++) { if (f()) return; await sleep(10); } throw new Error('never happened: ' + JSON.stringify(jobs.listJobs(admin))); };
    const start = (file, more = {}) => {
        const mode = /epub/.test(file) ? 'ebooks' : 'audiobooks', r = { title: 'Dune', author: 'Frank Herbert', year: '1965', format: file.split('.').pop(), source: 'Site', directUrl: `http://site.fake:${site.address().port}/${encodeURIComponent(file)}`, ...more };
        registerResult(r, mode); Object.assign(r, jobs.liveMarks(admin, jobs.decorateResult(r)));
        return jobs.startDownload(r.id, '', admin).then(j => ({ r, j, mode }));
    };
    // { before, during, at: where it went, files, error }
    const get = async (file, more) => {
        let done, during = ''; const hear = e => { if (e.type === 'done') done = e; const j = jobs.listJobs(admin)[0]; if (j && j.state === 'renaming') during = j.fileAs; };
        jobs.events.on('event', hear);
        const { r, j, mode } = await start(file, more), before = r.onShelf ? j.fileAs : r.fileAs;
        await on(() => done || jobs.listJobs(admin)[0]?.state === 'failed');
        jobs.events.off('event', hear);
        const error = done ? done.note : jobs.listJobs(admin)[0].error;
        if (!done) await jobs.cancel(j.id, admin);
        const at = done ? done.fileAs : '', full = path.join(dirs[mode], at);
        return { before, during, at, error, files: at.endsWith('/') ? fs.readdirSync(full, { recursive: true }).filter(f => /\.\w{3}$/.test(f)).sort() : at && fs.existsSync(full) ? [path.basename(at)] : [] };
    };
    const clear = async (more = {}) => { await jobs.deleteItems(jobs.listShelf(admin).map(i => i.id), admin); Object.assign(settings.shelves, was, more); };
    await clear();
    for (const [set, file, want] of [
        [{}, 'dune_[x].epub', 'Frank Herbert/Dune (1965).epub'], [{}, 'scans_epub.zip', 'Frank Herbert/Dune (1965).zip'],
        [{}, 'dune.m4b', 'Frank Herbert/Dune (1965)/Dune.m4b'], [{ audioTemplate: '{author}/{title}.{ext}' }, 'dune.m4b', 'Frank Herbert/Dune.m4b'],
        [{}, 'dune_tracks.zip', 'Frank Herbert/Dune (1965)/'], [{ audioTemplate: '{title}.{ext}' }, 'dune_tracks.zip', 'Dune/'],
        [{ rename: false }, 'dune_[x].epub', 'dune [x].epub'], [{ rename: false, tidy: false }, 'dune_[x].epub', 'dune_[x].epub'],
        [{ rename: false }, 'dune_tracks.zip', 'dune tracks/'], [{ rename: false }, 'one.zip', 'one.mp3'], [{ rename: false }, 'dune_64kb.zip', 'dune 64kb.m4b'],
    ]) {
        await clear(set);
        const g = await get(file), note = JSON.stringify([set, file, g]);
        assert.equal(g.at, want, note); assert.equal(g.during, want, note);
        assert.equal(g.before, set.rename === false ? '(the name it comes with)' : want, note);
        if (want.endsWith('/')) assert.deepEqual(g.files, set.rename === false ? ['CD1/01.mp3', 'CD10/01.mp3', 'CD2/01.mp3', 'cover.jpg'] : ['01 - Dune.mp3', '02 - Dune.mp3', '03 - Dune.mp3', 'cover.jpg'], note);
        else assert.equal(g.files.length, 1, note);
    }
    // Already there: the number it gets is shown too. One file never goes inside a folder of tracks, or deleting one book would delete the other.
    await clear();
    await get('dune_tracks.zip');
    const beside = await get('dune.m4b');
    assert.deepEqual([beside.before, beside.at], ['Frank Herbert/Dune (1965).m4b', 'Frank Herbert/Dune (1965).m4b']);
    await jobs.deleteItems(jobs.listShelf(admin).filter(i => i.tracks > 1).map(i => i.id), admin);
    assert.ok(fs.existsSync(path.join(dirs.audiobooks, beside.at)), 'deleting the tracks keeps the other edition');
    await clear();
    await get('dune_[x].epub');
    const second = await get('dune2.epub');
    assert.deepEqual([second.before, second.at], ['Frank Herbert/Dune (1965) (2).epub', 'Frank Herbert/Dune (1965) (2).epub']);
    assert.equal(jobs.liveMarks(admin, { kind: 'ebook', title: 'Dune', author: 'Frank Herbert', format: 'epub', filesize: 5000 }).fileAs, second.at, 'on the shelf: where it is');
    asked = 0; assert.match((await get('dune2.epub')).error, /Already on your shelf/); assert.equal(asked, 0, 'said at once, not after fetching it all again');
    // The same book twice at once is one book, too.
    await clear();
    await Promise.all([start('dune_[x].epub', { md5: 'a'.repeat(32) }), start('dune_[x].epub', { md5: 'a'.repeat(32) })]);
    await on(() => !jobs.listJobs(admin).length);
    assert.equal(jobs.listShelf(admin).length, 1, 'skipped, not kept as a second copy');
    // A page dressed as a file is no book; one cancelled while it unpacks never lands. Neither leaves anything.
    await clear();
    settings.ai.clicks = false;
    assert.match((await get('page.epub')).error, /a page instead of the file/); assert.match((await get('limit.epub')).error, /not a book/);
    // A used-up disk quota is a full disk, though Node has no name for it.
    const write = fs.createWriteStream; fs.createWriteStream = (...a) => { const w = write(...a); w._write = (c, e, cb) => cb(new Error('Unknown system error -122: Unknown system error -122, write')); return w; };
    assert.match((await get('dune2.epub')).error, /The disk is full/); fs.createWriteStream = write;
    settings.ai.clicks = true;
    const { j } = await start('big.zip');
    await on(() => fs.existsSync(path.join(dirs.audiobooks, '.incoming', j.id)));
    await jobs.cancel(j.id, admin);
    await on(() => !fs.existsSync(path.join(dirs.audiobooks, '.incoming')));
    assert.equal(jobs.listShelf(admin).length, 0, 'cancelled is cancelled');
    for (const d of Object.values(dirs)) assert.deepEqual(fs.existsSync(d) ? fs.readdirSync(d, { recursive: true }).filter(f => /Dune|incoming/.test(f)) : [], []);
    // An archive that arrived damaged is fetched again when tried again, not opened again.
    const whole = files['one.zip']; files['one.zip'] = whole.subarray(0, 4000);
    const hurt = await start('one.zip', { directUrl: '', downloadUrl: 'http://site.fake/', pieces: [{ label: '', mirrors: [`http://site.fake:${site.address().port}/one.zip`] }] });
    await on(() => jobs.listJobs(admin)[0]?.state === 'failed'); files['one.zip'] = whole; jobs.retry(hurt.j.id, admin);
    await on(() => !jobs.listJobs(admin).length && !fs.existsSync(path.join(dirs.audiobooks, '.incoming'))); assert.equal(jobs.listShelf(admin).length, 1); await clear();
    // A visitor's limit holds when the site names no size, and says so.
    settings.visitors.downloads = true; settings.visitors.quotaMB = 0.001;
    const guest = { role: 'visitor', vid: 'limit', ip: '192.0.2.9' }, big = { title: 'Big', source: 'Site', format: 'epub', directUrl: `http://site.fake:${site.address().port}/dune2.epub?nosize` };
    registerResult(big, 'ebooks'); await jobs.startDownload(big.id, '', guest);
    await on(() => jobs.listJobs(guest)[0]?.state === 'failed');
    assert.match(jobs.listJobs(guest)[0].error, /over your space/);
    // Trying again counts as a download: two at a time.
    const bigs = [jobs.listJobs(guest)[0].id]; for (const n of [1, 2]) { const r = { ...big, id: '', directUrl: big.directUrl + n }; registerResult(r, 'ebooks'); bigs.push((await jobs.startDownload(r.id, '', guest)).id); await on(() => jobs.listJobs(guest).every(j => j.state === 'failed')); }
    const free = settings.qbit.directSlots; settings.qbit.directSlots = 0; jobs.retry(bigs[0], guest); jobs.retry(bigs[1], guest); assert.throws(() => jobs.retry(bigs[2], guest), /Wait for your 2/);
    for (const id of bigs) await jobs.cancel(id, guest); settings.qbit.directSlots = free;
    // A visitor's book the owner asks for too stays when the visitor's time is up. One whose file cannot be deleted stays on the list, without a word about folders, and does not keep the next.
    settings.visitors.quotaMB = 100; for (const [n, t] of [['dune_[x].epub', 'Asked'], ['dune2.epub', 'Other']]) { const r = { title: t, author: t, source: 'Site', format: 'epub', directUrl: `http://site.fake:${site.address().port}/${encodeURIComponent(n)}` }; registerResult(r, 'ebooks'); await jobs.startDownload(r.id, '', guest); }
    await on(() => jobs.listShelf(guest).length === 2); await start('dune_[x].epub');
    await jobs.tidy(Date.now() + 400 * 864e5); assert.deepEqual(jobs.listShelf(admin).map(i => i.title), ['Asked']);
    await start('dune2.epub', { title: 'Second', author: 'Second' }); await on(() => jobs.listShelf(admin).length === 2);
    const unlink = fs.promises.rm, warn = console.warn; console.warn = () => {}; fs.promises.rm = async (p, o) => { if (/Asked/.test(p)) throw new Error(`EACCES: permission denied, unlink '${p}'`); return unlink(p, o); };
    await assert.rejects(jobs.deleteItems(jobs.listShelf(admin).map(i => i.id).reverse(), admin), e => /could be deleted/.test(e.message) && !e.message.includes(root)); fs.promises.rm = unlink; console.warn = warn;
    assert.deepEqual(jobs.listShelf(admin).map(i => i.title), ['Asked']); await clear(); settings.visitors.quotaMB = 0.001;
    // The owner's download, joined by a visitor, failed: tried again by the visitor it never goes on to the browser.
    const slots = settings.qbit.directSlots; settings.qbit.directSlots = 0; settings.ai.clicks = false;
    const { r: theirs, j: shared } = await start('dune2.epub', { directUrl: `http://site.fake:${site.address().port}/busy.epub`, pageUrl: `http://site.fake:${site.address().port}/page.epub` });
    assert.equal((await jobs.startDownload(theirs.id, '', guest)).id, shared.id);
    const isFailed = () => jobs.listJobs(admin)[0]?.state === 'failed';
    settings.qbit.directSlots = slots; jobs.pump(); await on(isFailed);
    settings.ai.clicks = true; jobs.retry(shared.id, guest); await on(isFailed);
    assert.equal(jobs.listJobs(admin)[0].how, 'direct', 'a visitor started the browser');
    settings.visitors.downloads = false; assert.throws(() => jobs.retry(shared.id, guest), /switched off/); settings.visitors.downloads = true;
    await jobs.cancel(shared.id, admin);
    // A disk that is slow to take the temp folder away does not take it from under the next download.
    const rmdir = fs.rmdir; fs.rmdir = (p, cb) => setTimeout(() => rmdir(p, cb), 1); settings.qbit.directSlots = 1;
    for (let i = 0; i < 80; i++) await start('dune2.epub', { title: 'Queue ' + i, md5: '' });
    await on(() => jobs.listJobs(admin).every(x => x.state === 'failed'));
    assert.deepEqual(jobs.listJobs(admin).map(x => x.error), []);
    fs.rmdir = rmdir; settings.qbit.directSlots = slots;
    // Older versions filed one edition inside another's folder of tracks: deleting that one leaves it.
    const old = path.join(dirs.audiobooks, 'Old/Dune'); fs.mkdirSync(old, { recursive: true });
    for (const f of ['01.mp3', '02.mp3', 'Dune.m4b']) fs.writeFileSync(path.join(old, f), 'x');
    jobs.shelfRestore({ items: [{ id: 'tracks', kind: 'audiobook', title: 'T', path: old, tracks: 2 }, { id: 'one', kind: 'audiobook', title: 'O', path: path.join(old, 'Dune.m4b'), tracks: 1 }] });
    await jobs.deleteItems(['tracks'], admin);
    assert.deepEqual(fs.readdirSync(old), ['Dune.m4b']);
    await jobs.deleteItems(['one'], admin);
    assert.ok(!fs.existsSync(path.dirname(old)), 'and its folders go with the last');
    // A disk that was away: its books are not "moved" for good.
    await get('dune_[x].epub');
    const [book] = jobs.listShelf(admin);
    fs.renameSync(book.path, book.path + '.away'); jobs.checkMoved(); assert.equal(book.moved, true);
    fs.renameSync(book.path + '.away', book.path); jobs.checkMoved(); assert.equal(book.moved, false);
    fs.renameSync(dirs.ebooks, dirs.ebooks + '.away'); jobs.checkMoved(); assert.equal(book.moved, false);
    fs.renameSync(dirs.ebooks + '.away', dirs.ebooks);
    await clear();
    http.request = real; site.closeAllConnections(); site.close();
    console.log('shown path is the real path, failures leave nothing: ok');
}

// Checks run from timers never reject: a rejection nobody catches would stop the server.
{
    const { settings } = await import('../src/config.js');
    const jobs = await import('../src/jobs.js');
    const boom = () => { throw new Error('listener failed'); };
    jobs.events.on('event', boom);
    settings.storage.lowSpaceGB = 1e9; // every disk is "low", so it announces
    const warn = console.warn; console.warn = () => {};
    try { await jobs.checkSpace(); } finally { console.warn = warn; jobs.events.off('event', boom); settings.storage.lowSpaceGB = 5; }
    console.log('timer checks never reject: ok');
}

// ── Part 2: every route, per mode and role ───────────────────────────────────
// seed: a settings.json to start from; setup: false leaves first-run setup undone.
async function start(mode, { name = mode, env: extra = {}, seed, setup: doSetup = true } = {}) {
    const dir = path.join(root, name);
    if (seed) { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify(seed)); }
    const port = 18000 + Math.floor(Math.random() * 2000);
    const env = { ...process.env, DATA_DIR: dir, BOOKS_DIR: path.join(dir, 'books'), AUDIOBOOKS_DIR: path.join(dir, 'audio'), PORT: String(port), ZLIB_EMAIL: '', ZLIB_PASSWORD: '', PUBLIC_INSTANCE: '', TRUST_PROXY: '', API_KEY: '', USER_AGENT_MODE: '', ...extra };
    const proc = spawn(process.execPath, ['src/server.js'], { env, stdio: 'ignore' });
    const base = `http://localhost:${port}`;
    for (let i = 0; i < 50; i++) { try { if ((await fetch(base + '/health')).ok) break; } catch (e) { /* not up */ } await sleep(100); }
    const call = async (method, p, { body, cookie, headers = {} } = {}) => {
        const res = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', Origin: base, ...(cookie ? { Cookie: cookie } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined, redirect: 'manual' });
        return { status: res.status, headers: res.headers, cookie: (res.headers.get('set-cookie') || '').split(';')[0], json: await res.json().catch(() => null) };
    };
    // /events as a page opens it: ended() says whether the server closed it within a second.
    const events = async cookie => {
        const ctrl = new AbortController();
        const res = await fetch(base + '/events', { headers: { Cookie: cookie }, signal: ctrl.signal });
        assert.equal(res.status, 200, 'events open');
        const reader = res.body.getReader();
        await reader.read(); // hello
        const ended = () => Promise.race([reader.read().then(r => r.done, () => true), sleep(1000).then(() => false)]);
        return { ended, close: () => ctrl.abort() };
    };
    if (!doSetup) return { proc, call, port, events };
    const setup = await call('POST', '/api/setup', { body: { mode, admin: { username: 'boss', password: 'secret123' }, shelves: {}, qbit: { enabled: false } } });
    assert.equal(setup.status, 200, mode + ' setup');
    return { proc, call, events, admin: setup.cookie, port };
}

const ADMIN_ONLY = [
    ['POST', '/api/settings', { searching: { view: 'list' } }], ['GET', '/api/libraries'], ['POST', '/api/creds', {}], ['POST', '/api/folders', {}],
    ['POST', '/api/ai', {}], ['POST', '/api/sites/search', {}],
    ['POST', '/api/qbit/test', {}], ['POST', '/api/keys', { label: 'x' }], ['GET', '/api/backup'], ['POST', '/api/restore', {}], ['GET', '/api/stats'],
    ['POST', '/api/mode', { mode: 'private' }], ['POST', '/api/users', { username: 'x', password: 'xxxx' }], ['POST', '/browser/verify', {}],
    ['GET', '/dl/zlib?id=1&hash=a'], ['POST', '/api/slum'], ['GET', '/api/update'], ['GET', '/api/connection'],
];
const OPEN = [['GET', '/api/settings'], ['GET', '/api/status'], ['GET', '/api/shelf'], ['GET', '/resolve?id=nope']];

// The streamed search goes out zipped to a browser, and reads the same as unzipped. No library is asked.
{
    const s = await start('private', { name: 'zipped' });
    try {
        const ask = enc => new Promise((ok, no) => http.get({ port: s.port, path: '/search/all?stream=1&mode=ebooks&q=oz&sources=none', headers: { Cookie: s.admin, 'Accept-Encoding': enc } }, async r => {
            const all = []; for await (const c of r) all.push(c);
            const buf = Buffer.concat(all), zip = r.headers['content-encoding'] === 'gzip';
            ok([zip, (zip ? zlib.gunzipSync(buf) : buf).toString().trim().split('\n').map(l => Object.keys(JSON.parse(l)))]);
        }).on('error', no));
        const zipped = await ask('gzip, deflate'), plain = await ask('identity');
        assert.deepEqual([zipped[0], plain[0]], [true, false]);
        assert.ok(zipped[1].length); assert.deepEqual(zipped[1].at(-1), plain[1].at(-1));
        console.log('zipped search: ok');
    } finally { s.proc.kill(); }
}

for (const mode of ['public', 'family']) {
    const s = await start(mode, { env: mode === 'public' ? { TRUST_PROXY: '1' } : {} });
    try {
        const roles = {};
        if (mode === 'public') roles.visitor = (await s.call('GET', '/api/session')).cookie;
        else {
            await s.call('POST', '/api/users', { body: { username: 'kid', password: 'password1' }, cookie: s.admin });
            roles.user = (await s.call('POST', '/api/login', { body: { username: 'kid', password: 'password1' } })).cookie;
            roles.none = '';
        }
        for (const [role, cookie] of Object.entries(roles)) {
            const denied = role === 'none' ? 401 : 403;
            for (const [m, p, body] of ADMIN_ONLY) assert.equal((await s.call(m, p, { body, cookie })).status, denied, `${mode} ${role} ${m} ${p}`);
            for (const [m, p] of OPEN) {
                const r = await s.call(m, p, { cookie });
                if (role === 'none') assert.equal(r.status, 401, `${mode} none ${p}`);
                else assert.ok(r.status !== 401 && r.status !== 403, `${mode} ${role} ${p} -> ${r.status}`);
            }
            if (role !== 'none') {
                const st = (await s.call('GET', '/api/settings', { cookie })).json;
                assert.ok(!st.shelves.ebookDir && !st.qbit.url && !st.access.apiKeys, `${mode} ${role} sees no folders, addresses or keys`);
            }
        }
        // Admins reach the admin routes.
        assert.equal((await s.call('GET', '/api/libraries', { cookie: s.admin })).status, 200, mode + ' admin');
        assert.ok((await s.call('GET', '/api/settings', { cookie: s.admin })).json.shelves.ebookDir, mode + ' admin sees folders');
        // An open page compares this to know that the server was updated.
        { const c = new AbortController(), r = await fetch(`http://localhost:${s.port}/events`, { headers: { Cookie: s.admin }, signal: c.signal }); let t = ''; for await (const x of r.body) { t += Buffer.from(x); if (t.includes('\n\n')) break; } c.abort(); assert.match(JSON.parse(t.slice(6)).page, /^[\w-]{12}$/); }
        // A settings patch cannot reopen setup (which would make everyone the admin).
        await s.call('POST', '/api/settings', { body: { setupDone: false }, cookie: s.admin });
        assert.equal((await s.call('GET', '/api/session')).json.setupDone, true, mode + ' setupDone is not a setting');
        if (mode === 'public') {
            assert.equal((await s.call('POST', '/api/keys', { body: { label: 'x' }, cookie: s.admin })).status, 403, 'no API keys on a public instance');
            assert.equal((await s.call('GET', '/api/v1/search?q=x')).status, 404, 'no API on a public instance');
            assert.equal((await s.call('POST', '/api/password', { body: { on: false }, cookie: s.admin })).status, 400, 'public keeps its admin');
            // "Visitors can pass a library's bot check": only while a library waits for one, and only their own window.
            await s.call('POST', '/api/settings', { body: { visitors: { verify: true } }, cookie: s.admin });
            const v = { cookie: roles.visitor };
            assert.deepEqual((await s.call('GET', '/api/status', v)).json.needs, [], 'no library waits for a check');
            const st = await s.call('POST', '/browser/verify', { ...v, body: { action: 'start', site: 'zlibrary' } });
            assert.equal((await s.call('POST', '/browser/verify', { ...v, body: { action: 'start', site: 'job:abc123' } })).status, 409, 'a download\'s check is for admins, even with checks open to all');
            assert.equal(st.status, 409, 'a visitor cannot open the browser when no check is needed');
            assert.equal((await s.call('GET', '/browser/frame?full=1', v)).status, 404, 'no window of theirs, no picture');
            assert.equal((await s.call('POST', '/browser/input', { ...v, body: { type: 'down', x: 1, y: 1 } })).status, 400, 'nor input');
            assert.equal((await s.call('POST', '/browser/verify', { ...v, body: { action: 'stop' } })).json.solved, false, 'stop without a window does nothing');
            await s.call('POST', '/api/settings', { body: { visitors: { verify: false } }, cookie: s.admin });
            assert.equal((await s.call('POST', '/browser/verify', { ...v, body: { action: 'stop' } })).status, 403, 'switched off again');
            // Behind a proxy the address is the last X-Forwarded-For entry; the ones before it are the client's to make up.
            const fresh = i => s.call('GET', '/api/session', { headers: { 'X-Forwarded-For': `10.9.${i}.1, 203.0.113.9` } });
            for (let i = 0; i < 10; i++) assert.equal((await fresh(i)).status, 200);
            assert.equal((await fresh(10)).status, 429, 'a made-up first X-Forwarded-For entry is not a new address');
            // Links, covers and torrent files reach other websites, so they have allowances of their own, per address.
            const from = (ip, p) => s.call('GET', p, { cookie: roles.visitor, headers: { 'X-Forwarded-For': ip } }).then(r => r.status);
            for (const [p, max, ip] of [['/torrent?id=nope', 30, '203.0.113.20'], ['/resolve?id=nope', 1500, '203.0.113.21'], ['/cover?id=nope', 3000, '203.0.113.22']]) {
                for (let i = 0; i < max; i += 50) assert.ok((await Promise.all(Array.from({ length: Math.min(50, max - i) }, () => from(ip, p)))).every(x => x === 404), p);
                assert.equal(await from(ip, p), 429, p + ' has an allowance');
                assert.equal(await from('203.0.113.23', p), 404, p + ' is counted per address');
            }
            // Each download may look its author up in every library, so they have one too. IPv6: a whole /64 is one connection.
            const fetchIt = ip => s.call('POST', '/api/downloads', { cookie: roles.visitor, headers: { 'X-Forwarded-For': ip }, body: { resultId: 'nope' } }).then(r => r.status);
            for (let i = 0; i < 30; i++) assert.equal(await fetchIt(`2001:db8:1:2:${i}::${i}`), 400);
            assert.deepEqual([await fetchIt('2001:db8:1:2:ffff::1'), await fetchIt('2001:db8:1:3::1'), await fetchIt('::ffff:203.0.113.5')], [429, 400, 400]);
        } else {
            // API keys: a signed-in account needs none, nobody else gets in without one.
            assert.equal((await s.call('GET', '/api/v1/search')).status, 401, 'family: no key, no session');
            assert.equal((await s.call('GET', '/api/v1/search', { cookie: roles.user })).status, 400, 'family: a signed-in user needs no key');
            // Leftover user accounts gain nothing when the mode changes, even with a session from before.
            await s.call('POST', '/api/mode', { body: { mode: 'private' }, cookie: s.admin });
            assert.equal((await s.call('GET', '/api/libraries', { cookie: roles.user })).status, 401, 'family user is not an admin in private mode');
            assert.equal((await s.call('POST', '/api/login', { body: { username: 'kid', password: 'password1' } })).status, 403, 'user accounts cannot sign in outside family mode');
            await s.call('POST', '/api/mode', { body: { mode: 'public' }, cookie: s.admin });
            assert.equal((await s.call('GET', '/api/libraries', { cookie: roles.user })).status, 403, 'family user is only a visitor in public mode');
            assert.equal((await s.call('GET', '/api/session', { cookie: roles.user })).json.role, 'visitor');
            await s.call('POST', '/api/mode', { body: { mode: 'family' }, cookie: s.admin });
            assert.equal((await s.call('GET', '/api/session', { cookie: roles.user })).json.role, 'user', 'back in family mode the account works again');
            // Sign out everywhere: the kid's session ends, the admin who asked stays in.
            const sw = await s.call('POST', '/api/sessions/end', { cookie: s.admin });
            assert.equal(sw.status, 200);
            assert.equal((await s.call('GET', '/api/shelf', { cookie: roles.user })).status, 401, 'other sessions end');
            assert.equal((await s.call('GET', '/api/shelf', { cookie: s.admin })).status, 401, 'the old admin cookie ends too');
            assert.equal((await s.call('GET', '/api/libraries', { cookie: sw.cookie })).status, 200, 'the fresh cookie works');
            s.admin = sw.cookie;
            roles.user = (await s.call('POST', '/api/login', { body: { username: 'kid', password: 'password1' } })).cookie;
            assert.equal((await s.call('POST', '/api/sessions/end', { cookie: roles.user })).status, 403, 'users cannot');
            // A session left open is no way to find out its password.
            const guess = current => s.call('POST', '/api/me/password', { cookie: roles.user, body: { current, password: 'password1' } });
            roles.user = (await guess('password1')).cookie;
            for (let i = 0; i < 10; i++) assert.equal((await guess('no' + i)).status, 403);
            assert.equal((await guess('password1')).status, 429, 'ten wrong tries, then it waits');
            // Removing an account ends its sessions, and its open page's live events with them.
            const stream = await s.events(roles.user), adminStream = await s.events(s.admin);
            const kid = (await s.call('GET', '/api/settings', { cookie: s.admin })).json.access.users.find(u => u.username === 'kid');
            await s.call('DELETE', '/api/users/' + kid.id, { cookie: s.admin });
            assert.equal((await s.call('GET', '/api/shelf', { cookie: roles.user })).status, 401, 'removed account signed out');
            assert.equal(await stream.ended(), true, 'the removed account\'s events stop');
            assert.equal(await adminStream.ended(), false, 'the admin\'s carry on');
            adminStream.close();
            // A restore brings back the access mode.
            const backup = (await s.call('GET', '/api/backup', { cookie: s.admin })).json;
            await s.call('POST', '/api/mode', { body: { mode: 'private' }, cookie: s.admin });
            assert.equal((await s.call('POST', '/api/restore', { body: backup, cookie: s.admin })).status, 200);
            assert.equal((await s.call('GET', '/api/session', { cookie: s.admin })).json.mode, 'family', 'restore sets the mode from the backup');
        }
        console.log(mode + ' routes: ok');
    } finally { s.proc.kill(); }
}
// Private mode with no password answers only to names a person would use (DNS rebinding).
{
    const http = await import('node:http');
    const s = await start('private');
    try {
        assert.equal((await s.call('POST', '/api/password', { body: { on: false }, cookie: s.admin })).status, 200);
        const asHost = host => new Promise(ok => http.get({ port: s.port, path: '/api/status', headers: { Host: host, Origin: 'http://' + host } }, r => { r.resume(); ok(r.statusCode); }));
        assert.equal(await asHost('evil.example:' + s.port), 403, 'a rebinding name is refused');
        assert.equal(await asHost('localhost:' + s.port), 200);
        assert.equal(await asHost('nas.local'), 200);
        console.log('private host check: ok');
        // No password, no keys: the API is open. Once a key exists, it is needed, though everyone here is the admin.
        const open = await s.call('GET', '/api/v1/search');
        assert.equal(open.status, 400, 'open API (400: no query)');
        assert.equal(open.headers.get('access-control-allow-origin'), null, 'without a key, other websites cannot read the answers');
        const { key } = (await s.call('POST', '/api/keys', { body: { label: 'script' } })).json;
        assert.equal((await s.call('GET', '/api/v1/search')).status, 401, 'key needed once one exists');
        assert.equal((await s.call('GET', '/api/v1/search', { headers: { 'X-API-Key': 'rbsd_wrong' } })).status, 401, 'wrong key');
        const keyed = await s.call('GET', '/api/v1/search', { headers: { 'X-API-Key': key } });
        assert.equal(keyed.status, 400, 'right key');
        assert.equal(keyed.headers.get('access-control-allow-origin'), '*', 'with a key, scripts on other websites can read them');
        // Scripts on other websites: the preflight answers without a key; the page's own routes stay same-site.
        const pre = await s.call('OPTIONS', '/api/v1/search', { headers: { 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'x-api-key' } });
        assert.equal(pre.status, 204, 'preflight');
        assert.equal(pre.headers.get('access-control-allow-origin'), '*');
        assert.match(pre.headers.get('access-control-allow-headers'), /X-API-Key/i);
        assert.equal((await s.call('OPTIONS', '/search/all')).headers.get('access-control-allow-origin'), null, 'no CORS on the page\'s routes');
        // A restore without an admin cannot switch to a mode that needs one.
        await s.call('POST', '/api/restore', { body: { app: 'RaveBSD', settings: { access: { mode: 'family' } } } });
        assert.equal((await s.call('GET', '/api/session')).json.mode, 'private', 'family needs an admin');
        console.log('API keys and restore: ok');
    } finally { s.proc.kill(); }
}
// Password guessing: a new name for every try does not get past the per-address limit.
{
    const s = await start('family', { name: 'login-limit' });
    try {
        const statuses = [];
        for (let i = 0; i < 31; i++) statuses.push((await s.call('POST', '/api/login', { body: { username: 'guess' + i, password: 'x' } })).status);
        assert.deepEqual([...new Set(statuses.slice(0, 30))], [401], 'wrong guesses are refused');
        assert.equal(statuses[30], 429, 'the 31st try from one address waits, whatever the name');
        const b = await s.call('GET', '/api/backup', { cookie: s.admin });
        assert.equal(b.headers.get('cache-control'), 'no-store', 'the backup, with every secret, is never cached');
        assert.notEqual((await s.call('POST', '/api/backup', { cookie: s.admin })).status, 200, 'and only answers GET');
        console.log('login limit and backup: ok');
    } finally { s.proc.kill(); }
}
// Before setup: an upgraded 1.x install's logins and the server's other routes are out of reach; setup's own work.
{
    const s = await start('private', { name: 'v1', setup: false, seed: { statsEnabled: true, credentials: { zlib: { email: 'someone@example.invalid', password: 'hunter22' } } } });
    try {
        for (const [m, p, body] of [['GET', '/api/backup'], ['GET', '/api/libraries'], ['POST', '/api/creds', {}], ['POST', '/api/settings', {}], ['GET', '/api/stats'],
            ['GET', '/api/status'], ['GET', '/search/all?q=x'], ['GET', '/api/v1/search?q=x'], ['POST', '/api/restore', {}]])
            assert.equal((await s.call(m, p, { body })).status, 403, `before setup ${m} ${p}`);
        assert.equal((await s.call('GET', '/')).status, 200, 'the page loads');
        assert.equal((await s.call('GET', '/api/session')).json.setupDone, false);
        const st = (await s.call('GET', '/api/settings')).json;
        assert.ok(st.shelves.ebookDir && !st.credentials && !st.access.users && !st.qbit.username, 'setup sees folders, nothing else');
        assert.equal((await s.call('POST', '/api/folders', { body: {} })).status, 200);
        const t = await s.call('POST', '/api/qbit/test', { body: { url: 'http://127.0.0.1:9', username: 'x', password: 'y' } });
        assert.equal(t.json.ok, false);
        assert.equal((await s.call('GET', '/api/settings')).json.qbit.url, st.qbit.url, 'testing qBittorrent saves nothing');
        assert.equal((await s.call('POST', '/api/setup', { body: { mode: 'private', shelves: {}, qbit: { enabled: false } } })).status, 200);
        assert.equal((await s.call('GET', '/api/libraries')).status, 200, 'after setup the admin gets in');
        console.log('before setup: ok');
    } finally { s.proc.kill(); }
}
// Mobilism has three settings: off, logged out, logged in. A saved login is kept while it is not used.
{
    const s = await start('private', { name: 'mobilism', seed: { credentials: { mobilism: { username: 'someone', password: 'x' } } } });
    try {
        const set = async body => { await s.call('POST', '/api/settings', { body, cookie: s.admin }); return now(); };
        const now = async () => { const { mobilism: m, list } = (await s.call('GET', '/api/libraries', { cookie: s.admin })).json; return [m.mode, m.saved, list.find(l => l.id === 'mobilism').state, (await s.call('GET', '/api/settings', { cookie: s.admin })).json.mobilismLogin].join(); };
        const asks = async () => (await s.call('POST', '/api/sites/search', { body: { q: 'dune', mode: 'ebooks' }, cookie: s.admin })).json.error || '';
        assert.equal(await now(), 'login,true,ok,true');
        assert.match(await asks(), /switched off/, 'no guest look-up through an account');
        assert.equal(await set({ ai: { guest: true } }), 'guest,true,guest,false', 'the login is not used');
        assert.equal(await set({ sources: { off: ['mobilism'] } }), 'off,true,off,false');
        assert.match(await asks(), /switched off/);
        assert.equal(await set({ sources: { off: [] }, ai: { guest: false } }), 'login,true,ok,true');
        await s.call('POST', '/api/creds', { body: { mobilism: null }, cookie: s.admin });
        assert.equal(await now(), 'guest,false,guest,false', 'forgetting the login logs out');
        assert.equal(await set({ ai: { guest: false } }), 'off,false,off,false', 'nothing to log in with');
        console.log('Mobilism off, logged out, logged in: ok');
    } finally { s.proc.kill(); }
}
// Requests no page of ours would send: each gets an answer, and the server stays up.
{
    const net = await import('node:net');
    const s = await start('family', { name: 'rough' });
    // Sends text as it is; resolves to the answer's first line. rest: sent once `after` is done, for a slow sender.
    const raw = (text, after, rest) => new Promise(ok => {
        const k = net.connect(s.port, 'localhost', async () => { k.write(text); if (after) { await after(); k.write(rest); } });
        let got = ''; k.on('data', c => { got += c; if (got.includes('\r\n')) k.destroy(); }).on('error', () => {}).on('close', () => ok(got.split('\r\n')[0]));
    });
    try {
        for (const url of ['//', 'http://[', '/%', '/..%2f..%2fsrc%2fserver.js']) assert.match(await raw(`GET ${url} HTTP/1.1\r\nHost: localhost\r\n\r\n`), /^HTTP\/1\.1 40[04] /, url);
        assert.equal((await s.call('GET', '/health')).status, 200, 'still up after "GET //"');
        const admin = { cookie: s.admin };
        const big = await s.call('POST', '/api/settings', { ...admin, body: { x: 'x'.repeat(200000) } });
        assert.deepEqual([big.status, big.json], [413, { error: 'Too much data' }], 'told what is wrong, not cut off');
        assert.equal((await s.call('POST', '/api/shelf/delete', { ...admin, body: 5 })).json.error, 'Bad JSON');
        const page = await s.call('HEAD', '/');
        assert.equal(page.status, 200, 'a monitor asking HEAD for the page');
        // Only the page's own scripts run in it, and the handlers written in them: every one has its hash in the header.
        const csp = page.headers.get('content-security-policy'), { createHash } = await import('node:crypto');
        assert.match(csp, /default-src 'self'; script-src 'self' 'unsafe-hashes' 'sha256-/); assert.ok(!/script-src[^;]*unsafe-(inline|eval)/.test(csp));
        for (const f of fs.readdirSync('public/js').filter(f => f.endsWith('.js'))) for (const [, js] of fs.readFileSync('public/js/' + f, 'utf8').matchAll(/\son(?:load|error|click|input|change|submit|key\w+)="([^"]+)"/g))
            assert.ok(csp.includes(createHash('sha256').update(js).digest('base64')), `${f}: ${js} would not run`);
        assert.equal((await s.call('HEAD', '/events', admin)).status, 405, 'no stream for HEAD, which would never end');

        // Values that could never work are refused in words; a blank template is the usual one.
        const set = body => s.call('POST', '/api/settings', { ...admin, body });
        const shelves = async () => (await s.call('GET', '/api/settings', admin)).json.shelves, before = await shelves();
        for (const [body, says] of [[{ shelves: { ebookDir: ' ' } }, /full path/], [{ shelves: { audioDir: 'books' } }, /full path/], [{ shelves: { ebookDir: '/' } }, /full path/], [{ shelves: { ebookTemplate: '{titel}.{ext}' } }, /\{titel\}/],
            [{ qbit: { url: 'qbittorrent:8080' } }, /http/], [{ vpn: { controlUrl: 'gluetun:8000' } }, /http/]]) {
            const r = await set(body);
            assert.equal(r.status, 400, JSON.stringify(body)); assert.match(r.json.error, says);
        }
        assert.deepEqual(await shelves(), before, 'and change nothing');
        await set({ shelves: { ebookTemplate: '{title}.{ext}' } });
        assert.equal((await set({ shelves: { ebookTemplate: '' } })).json.shelves.ebookTemplate, before.ebookTemplate, 'a blank template is the usual one');

        // Letters of several bytes, split between chunks on the way in.
        const backup = (await s.call('GET', '/api/backup', admin)).json;
        const names = Array.from({ length: 6000 }, (_, i) => 'é銀河鉄道の夜' + i);
        backup.settings.justLinks.ebooks = [{ name: 'x', url: 'https://x.example/?q={q}' }];
        backup.stats.days = { '2026-01-01': { ebook: 1, audio: 0, saved: 0, bytes: { ebook: 1, audio: 0 }, fmt: {}, authors: Object.fromEntries(names.map(n => [n, 1])) }, '2026-01-02': {} };
        // Shapes that would fail every request from then on, sign-in included, are left out.
        backup.settings.secrets = { ...backup.settings.secrets, users: [null, ...backup.settings.secrets.users], apiKeys: null };
        backup.settings.credentials = 'x';
        const r = await s.call('POST', '/api/restore', { ...admin, body: backup });
        assert.equal(r.status, 200);
        const after = (await s.call('GET', '/api/backup', admin)).json;
        assert.deepEqual(Object.keys(after.stats.days['2026-01-01'].authors), names, 'every letter arrives');
        assert.equal((await s.call('GET', '/api/stats', admin)).status, 200, 'half a day of stats is left out');
        assert.equal((await s.call('POST', '/api/login', { body: { username: 'boss', password: 'secret123' } })).status, 200, 'a broken list of accounts locks nobody out');
        // An admin that lost its password beside an account that is whole: the accounts from before stay, or anyone could walk in.
        const whole = { id: 'u1', username: 'kid', role: 'user', salt: 'a', hash: 'b' };
        backup.settings.secrets.users = [{ id: 'a1', username: 'boss', role: 'admin' }, whole];
        await s.call('POST', '/api/restore', { ...admin, body: backup });
        assert.equal((await s.call('GET', '/api/settings')).status, 401, 'still locked');
        backup.settings.secrets.users = 'x';
        await s.call('POST', '/api/restore', { ...admin, body: backup });
        assert.equal((await s.call('GET', '/api/settings', admin)).status, 200);

        backup.settings.secrets.users = [];
        await s.call('POST', '/api/restore', { ...admin, body: backup });
        assert.equal((await s.call('GET', '/api/settings', admin)).status, 200, 'family mode keeps its admin when the file has none');

        // Tries sent all at once are counted like tries sent one by one.
        const burst = await Promise.all(Array.from({ length: 40 }, (_, i) => s.call('POST', '/api/login', { body: { username: 'boss', password: 'guess' + i } }).then(x => x.status)));
        assert.equal(burst.filter(x => x === 401).length, 10, 'ten guesses, however fast they come');
        console.log('odd requests, bad values, broken backups: ok');
    } finally { s.proc.kill(); }
}
// Setup finished while someone else's setup request was still arriving: that one is too late.
{
    const net = await import('node:net');
    const s = await start('private', { name: 'late', setup: false });
    try {
        const body = JSON.stringify({ mode: 'private', admin: { username: 'thief', password: 'password1' } });
        const answer = await new Promise(ok => {
            const k = net.connect(s.port, 'localhost', async () => {
                k.write(`POST /api/setup HTTP/1.1\r\nHost: localhost\r\nContent-Length: ${body.length}\r\n\r\n`);
                await sleep(200);
                assert.equal((await s.call('POST', '/api/setup', { body: { mode: 'private', admin: { username: 'boss', password: 'secret123' } } })).status, 200);
                k.write(body);
            });
            k.on('data', c => { ok(String(c).split('\r\n')[0]); k.destroy(); });
        });
        assert.match(answer, /409/);
        assert.equal((await s.call('POST', '/api/login', { body: { username: 'boss', password: 'secret123' } })).status, 200, 'the owner keeps the account');
        console.log('late setup: ok');
    } finally { s.proc.kill(); }
}
// Private mode's one login, after friends and family mode left other accounts behind.
{
    const s = await start('family', { name: 'logins' });
    try {
        for (const [username, role] of [['kid', 'user'], ['second', 'admin']]) await s.call('POST', '/api/users', { cookie: s.admin, body: { username, password: 'password1', role } });
        const second = (await s.call('POST', '/api/login', { body: { username: 'second', password: 'password1' } })).cookie;
        await s.call('POST', '/api/mode', { cookie: s.admin, body: { mode: 'private' } });
        assert.equal((await s.call('POST', '/api/password', { cookie: s.admin, body: { username: 'kid', password: 'secret124' } })).status, 400, 'a name somebody has');
        assert.equal((await s.call('POST', '/api/password', { cookie: second, body: { username: 'second', password: 'secret125' } })).status, 200);
        assert.equal((await s.call('POST', '/api/login', { body: { username: 'boss', password: 'secret123' } })).status, 200, 'the second admin changed their own login, not the first one\'s');
        const signIn = await s.call('POST', '/api/login', { body: { username: 'second', password: 'secret125' } });
        assert.equal(signIn.status, 200);
        // An admin's own password, set from the list of accounts: this browser stays signed in.
        const me = (await s.call('GET', '/api/settings', signIn)).json.access.users.find(u => u.username === 'second');
        const own = await s.call('POST', `/api/users/${me.id}/password`, { ...signIn, headers: {}, body: { password: 'secret126' } });
        assert.equal((await s.call('GET', '/api/settings', { cookie: own.cookie })).status, 200);
        // A backup whose accounts are all unusable does not switch the password off.
        assert.equal((await s.call('POST', '/api/restore', { cookie: own.cookie, body: { app: 'RaveBSD', settings: { secrets: { users: [null] } } } })).status, 200);
        assert.equal((await s.call('GET', '/api/libraries')).status, 401, 'a stranger still has to sign in');
        console.log('several admins: ok');
    } finally { s.proc.kill(); }
}
// What a visitor and a family user are told about a download somebody else started, and about files.
{
    const net = await import('node:net');
    let s = await start('public', { name: 'jobs-view' });
    const dir = path.join(root, 'jobs-view'), book = path.join(dir, 'books', 'Ann', 'Book.epub');
    const visitor = (await s.call('GET', '/api/session')).cookie, vid = visitor.match(/=([a-f0-9]+)/)[1];
    s.proc.kill(); await sleep(300);
    fs.mkdirSync(path.dirname(book), { recursive: true }); fs.writeFileSync(book, 'x'.repeat(900));
    const mine = { kind: 'ebook', author: 'Ann', format: 'epub', owners: [vid] }, item = { ...mine, owners: [{ id: vid, at: Date.now(), savedAt: 0 }], size: 900, tracks: 1, addedBy: { type: 'admin', id: 'bossid', name: 'boss' }, addedAt: 1, savedAt: 0, removedAt: 0 };
    fs.writeFileSync(path.join(dir, 'shelf.json'), JSON.stringify({
        items: [{ ...item, id: 'aaaa0001', title: 'Book', path: book }, { ...item, id: 'aaaa0002', title: 'Old', path: '/somewhere/else/Old.epub', removedAt: 5 }],
        jobs: [{ ...mine, id: 'bbbb0001', title: 'T'.repeat(200000), how: 'direct', state: 'failed', link: 'https://files.example/a', owner: { type: 'admin', id: 'bossid', name: 'boss' }, error: `EACCES: permission denied, mkdir '${dir}/books'` }] }));
    s = await start('public', { name: 'jobs-view', setup: false });
    try {
        const seen = JSON.stringify((await s.call('GET', '/api/shelf', { cookie: visitor })).json);
        for (const secret of ['boss', dir, '/somewhere', 'files.example']) assert.ok(!seen.includes(secret), 'a visitor is not told: ' + secret);
        assert.match(seen, /could not file it/);
        const admin = (await s.call('POST', '/api/login', { body: { username: 'boss', password: 'secret123' } })).cookie;
        assert.match((await s.call('GET', '/api/shelf', { cookie: admin })).json.jobs[0].error, /EACCES/, 'the admin sees why');

        // Asking about a file is not saving it (with "Remove once saved", that would delete the book a day later).
        const savedAt = async () => (await s.call('GET', '/api/shelf', { cookie: admin })).json.items[0].savedAt;
        const head = await s.call('HEAD', '/files/aaaa0001', { cookie: visitor });
        assert.deepEqual([head.status, head.headers.get('content-length')], [200, '900']);
        await s.call('HEAD', '/files/aaaa0001', { cookie: admin }); await sleep(100);
        assert.equal(await savedAt(), 0, 'HEAD does not count as saved');
        await s.call('GET', '/files/aaaa0001', { cookie: admin }); await sleep(100);
        assert.ok(await savedAt() > 0, 'a download does');

        // A page that stopped reading its events is let go before they pile up in memory.
        const k = net.connect(s.port, 'localhost', () => k.write(`GET /events HTTP/1.1\r\nHost: localhost\r\nCookie: ${admin}\r\n\r\n`));
        let closed = false; k.on('error', () => {}).on('close', () => { closed = true; });
        await sleep(200); k.pause();
        for (let i = 0; i < 100; i++) await s.call('POST', '/api/shelf/ffff/forget', { cookie: admin }); // each sends the list, 200 kB, to every page
        k.resume(); await sleep(1500);
        assert.ok(closed, 'the stalled stream was closed');
        console.log('downloads as others see them, HEAD, stalled pages: ok');
    } finally { s.proc.kill(); }
}
// A tunnel that runs but has no address yet is not up, not even while its address is being asked for.
{
    const http = await import('node:http');
    const { settings } = await import('../src/config.js');
    const { checkVpn, vpnBlocks, vpn, probe } = await import('../src/vpn.js');
    let ip = '{}';
    const g = http.createServer((q, r) => setTimeout(() => r.end(q.url.endsWith('/status') ? '{"status":"running"}' : q.url.endsWith('/ip') ? ip : '{}'), q.url.endsWith('/ip') ? 200 : 0));
    await new Promise(ok => g.listen(0, '127.0.0.1', ok));
    Object.assign(settings.vpn, { enabled: true, stopOnDrop: true, controlUrl: 'http://127.0.0.1:' + g.address().port });
    vpn.up = false;
    const check = checkVpn(); await sleep(100);
    assert.equal(vpnBlocks(), true, 'still paused while the address is looked up');
    await check; assert.equal(vpn.error, 'No public IP yet');
    // An address alone is not enough: something has to get through. One lost connection is no outage.
    ip = '{"public_ip":"192.0.2.1"}'; let tries = 0;
    probe.through = async () => (tries++, false);
    await checkVpn(); assert.deepEqual([vpn.up, vpnBlocks(), vpn.error, tries], [false, true, 'Connected, but nothing gets through', 2]);
    probe.through = async () => tries++ > 2;
    await checkVpn(); assert.deepEqual([vpn.up, vpnBlocks(), vpn.error], [true, false, '']);
    g.close(); g.closeAllConnections();
    await checkVpn(); assert.equal(vpn.error, 'Could not reach the control server');
    settings.vpn.enabled = false;
    console.log('VPN without an address: ok');
}
fs.rmSync(root, { recursive: true, force: true });
