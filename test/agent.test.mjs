// Downloads from a page: a made-up file host with a timer, adverts, a fake file, a check for people, and mirrors that are
// gone; and a book in chapters from a site that fails now and then. Needs the background browser; says so and passes without it.
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rbsd-agent-'));
Object.assign(process.env, { DATA_DIR: dir, BOOKS_DIR: path.join(dir, 'books'), AUDIOBOOKS_DIR: path.join(dir, 'audio'), LLAMA_SERVER: '' });
const B = await import('../src/browser.js');
if (!(await B.browserAvailable())) { console.log('agent: skipped, no background browser here'); process.exit(0); }
B.setProfileDir(dir);
if (!process.env.UBLOCK_ZIP) process.env.UBLOCK_ZIP = path.join(dir, 'none'); // no download from a test
const { clickThrough, findParts } = await import('../src/agent.js');
const jobs = await import('../src/jobs.js');
const { registerResult } = await import('../src/sources.js');
const { settings } = await import('../src/config.js');

// The minute a silent site gets is a second here.
const later = globalThis.setTimeout; globalThis.setTimeout = (f, ms, ...a) => later(f, /stopped sending/.test(f) ? 1000 : ms, ...a);
const mp3 = n => Buffer.concat([Buffer.from('ID3\x04'), Buffer.alloc(3000, n)]);
const epub = n => Buffer.concat([Buffer.from('PK\x03\x04' + '\0'.repeat(26) + 'mimetypeapplication/epub+zip', 'latin1'), Buffer.alloc(3000, n)]);
const file = (res, buf, name) => res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': `attachment; filename="${name}"` }).end(buf);
const page = (res, body) => res.writeHead(200, { 'Content-Type': 'text/html' }).end('<!doctype html><title>Files</title><body>' + body);
let passed = false, open = 0, most = 0; const hits = [], drops = [];
const web = http.createServer((req, res) => {
    const host = req.headers.host.split(':')[0], u = new URL(req.url, 'http://x'), p = u.pathname, at = h => `http://${h}.localhost:${web.address().port}`;
    hits.push(host + p);
    if (host.startsWith('ads')) return file(res, Buffer.concat([Buffer.from('MZ'), Buffer.alloc(3000)]), 'book.epub');
    if (host.startsWith('keep')) return res.writeHead(200, p === '/set' ? { 'Set-Cookie': ['cf_clearance', 'phpbb3_ab_sid', 'phpbb3_ab_u'].map(n => n + '=1; Max-Age=9999; Path=/') } : {}).end(req.headers.cookie || 'none');
    // Slow to answer; how many it has open at once is counted. Its pass (a cookie) lasts one second and comes with the front page.
    if (host.startsWith('lag')) { most = Math.max(most, ++open); return void setTimeout(() => { open--; if (/mp3$/.test(p)) file(res, mp3(+p[1]), p.slice(1)); else page(res, 'here'); }, 500); }
    if (host.startsWith('wall')) return p === '/' ? res.writeHead(200, { 'Set-Cookie': 'pass=1; Max-Age=1; Path=/', 'Content-Type': 'text/html' }).end('front') : res.end(/pass=1/.test(req.headers.cookie || '') ? 'books' : 'WALL');
    if (host.startsWith('gone404')) return res.writeHead(404, { 'Content-Type': 'text/html' }).end('<h1>Nothing here</h1>');
    if (host.startsWith('dead500')) return res.writeHead(500, { 'Content-Type': 'text/html' }).end('<b>Error</b> File not found in DB');
    if (host.startsWith('other')) return file(res, epub(3), 'z.epub');
    if (host.startsWith('gone')) return page(res, '<p>File not found, it was removed.');
    // Free button, then a timer, then the real button; an advert dressed as a download beside it, and one in a new tab.
    if (host.startsWith('slow')) {
        if (p === '/get') return file(res, /mp3/.test(u.search) ? mp3(+u.searchParams.get('n')) : epub(1), u.searchParams.get('f'));
        if (u.searchParams.has('free')) return page(res, `<p id=w>Please wait <b id=s>2</b> seconds</p><a href="${at('ads')}/setup">Direct Download Link</a><button id=b disabled>Create download link</button>
            <script>let n=2;const t=setInterval(()=>{s.textContent=--n;if(!n){clearInterval(t);w.remove();b.disabled=false}},1000);b.onclick=()=>{window.open('${at('ads')}/pop');location.href='/get?n=${p.slice(2) || 1}&f=${p.includes('e') ? 'x.epub' : 'track.mp3'}'}</script>`);
        return page(res, `<a href="/premium">Premium Download</a><form method=get><input type=hidden name=free value=1><input type=submit value="Free Download"></form><a href="${at('ads')}/x">Download Now</a>`);
    }
    if (host.startsWith('fake')) return p === '/f' ? file(res, Buffer.concat([Buffer.from('MZ'), Buffer.alloc(3000)]), 'book.epub') : page(res, '<a href="/f">Download</a>');
    if (host.startsWith('check')) {
        if (p === '/slide') return page(res, `<div class="dw-captcha-root" style="width:380px;height:150px;position:relative"><div id=k style="position:absolute;left:10px;top:40px;width:40px;height:40px;background:#07f"></div></div>
            <script>let on=0,n=0;k.onmousedown=e=>{on=e.clientX-k.offsetLeft;n=0};onmousemove=e=>{if(on){n++;k.style.left=e.clientX-on+'px'}};onmouseup=()=>{if(on)fetch('/dropped?at='+k.offsetLeft+'&moves='+n);on=0}</script>`);
        if (p === '/dropped') { drops.push([+u.searchParams.get('at'), +u.searchParams.get('moves')]); return res.end(); }
        if (p === '/f') return file(res, epub(2), 'y.epub');
        if (p === '/passed') { passed = true; return res.end(); }
        // Rapidgator's way: a timer longer than the page's patience, then a check in a form with a button that only says "Send".
        if (p === '/rapid') return page(res, '<p id=w>Please wait <b id=s>18</b> seconds</p><script>let n=18;const t=setInterval(()=>{s.textContent=--n;if(!n){clearInterval(t);w.remove();setTimeout(()=>location.href="/send",1500)}},1000)</script>');
        if (p === '/send') return page(res, '<form id=c action="/f"><div class="cf-turnstile" style="width:300px;height:65px">I am a person</div><input type=hidden name="cf-turnstile-response" id=r><a href="#" onclick="c.submit()">Send</a></form><a href="/">Upload file</a><script>setTimeout(()=>{r.value="ok"},2500)</script>');
        return page(res, `<div class="g-recaptcha" style="width:300px;height:80px">I am a person</div><input type=hidden name="g-recaptcha-response" id=r><a href="/f">Download file</a><script>setInterval(()=>fetch('/ok').then(x=>x.text()).then(x=>{if(x==='yes')r.value='1'}),300)</script>`.replace('type=hidden', 'style="display:none"'));
    }
    // Five chapters, each on a page of its own. The second file breaks off the first time, the fourth goes silent.
    if (p === '/chapters') return page(res, [1, 2, 3, 4, 5].map(n => `<p><a href="/ch/${n}">Chapter ${n}: Some name</a></p>`).join(''));
    if (p.startsWith('/ch/')) return page(res, `<a href="/story-0${p.slice(4)}.mp3">Download MP3</a>`);
    if (p.startsWith('/story-')) {
        const n = +p.slice(8, 9), buf = mp3(n);
        if (n % 2 || hits.filter(h => h === host + p).length > 1) return res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Content-Length': buf.length }).end(buf);
        res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Content-Length': buf.length }).write(buf.subarray(0, 1000));
        return n === 2 && void setTimeout(() => res.destroy(), 100);
    }
    // Gives the file only to someone who comes from its page.
    if (p === '/own') return page(res, '<a href="/own.epub">20120519.epub</a>');
    if (p === '/own.epub') return /\/own$/.test(req.headers.referer || '') ? file(res, epub(3), 'own.epub') : page(res, 'Your download has started');
    // A check that wants a piece dragged into its gap, in a frame as the real ones are.
    if (p === '/puzzle') return page(res, `<iframe id="verification" src="${at('check')}/slide" style="width:400px;height:200px;border:0"></iframe>`);
    if (p === '/blog') return page(res, '<a href="/book.epub">ePUB</a><form><textarea name=comment></textarea><div class="g-recaptcha" style="width:300px;height:80px">I am a person</div><input type=submit value="Post comment"></form>');
    if (p === '/gate') return req.method === 'POST' ? page(res, '<a href="/open.epub">ePUB</a>') : page(res, '<form method=post><input id=w name=w type=password required><button>Desbloquear</button></form>');
    if (p === '/away') return res.writeHead(302, { Location: at('home') + '/plain' }).end();
    if (p === '/plain') return page(res, '<a href="/book.pdf">PDF</a> <a href="/book.epub">ePUB</a> <a href="/login">Log in</a>');
    if (p === '/post') return page(res, `<div class=postbody><div class=content>The Whole Story by Ann Example / Narrated by Cy Reader<br>Requirements: .MP3 reader, 3 MB<br>Download Instructions:<br>
        <a href="${at('gone')}/1">one</a><br>Mirror: <a href="${at('slow')}/a1">two</a><p>Part Two</p><a href="${at('fake')}/2">three</a> <a href="${at('slow')}/a2">four</a></div></div>`);
    if (p === '/pack') return page(res, `<div class=postbody><div class=content>Night Tales by Ann Example<br><p>1. First Light</p><a href="${at('slow')}/e1">a</a><p>2. Second Wind</p><a href="${at('slow')}/e2">b</a></div></div>`);
    page(res, '<a href="/about">About</a>');
});
// "/ok" is asked by the check page.
const base = web.listeners('request')[0]; web.removeAllListeners('request');
web.on('request', (req, res) => (req.url === '/ok' ? res.end(passed ? 'yes' : 'no') : base(req, res)));
await new Promise(ok => web.listen(0, '127.0.0.1', ok));
const at = h => `http://${h}.localhost:${web.address().port}`;

// Nothing on this computer or its network is opened.
await assert.rejects(clickThrough(at('slow') + '/e1', { kind: 'ebook' }), /private network/);
assert.equal(hits.length, 0);
// Nor read, when a page outside leads there.
B.setAllowUrl(async u => { if (/\/\/home\./.test(u)) throw new Error('private network'); });
await assert.rejects(findParts(at('site') + '/away', { kind: 'ebook', format: 'epub' }), /private network/);
B.setAllowUrl(async () => {});

const fetched = async (u, opts) => { const g = await clickThrough(u, { kind: 'ebook', ...opts }); const f = g.link ? {} : await g.wait(() => {}); if (g.done) await g.done(true); await g.remove(); return { ...g, ...f }; };
const steps = [];
let t = Date.now();
assert.equal((await fetched(at('slow') + '/e1', { onStep: (w, x) => steps.push(w + (w === 'wait' ? x : '')) })).name, 'x.epub');
const first = Date.now() - t;
assert.ok(steps.some(s => /^wait[12]$/.test(s)), 'the timer is reported: ' + steps);
assert.ok(!hits.some(h => h.startsWith('ads') && !h.endsWith('/pop')) && !hits.some(h => /premium/.test(h)), 'only the real buttons are pressed: ' + hits);
const saved = JSON.parse(fs.readFileSync(path.join(dir, 'sites.json'), 'utf8'));
assert.equal(saved[new URL(at('slow')).hostname].keys.length, 2, 'the way is remembered');
await assert.rejects(clickThrough(at('gone') + '/1', { kind: 'ebook' }), /gone/);
// A plain link comes back for the server to fetch; the wanted format first.
assert.match((await fetched(at('site') + '/plain', { format: 'epub' })).link, /book\.epub$/);

// The check of a comment form is not in the file's way.
assert.match((await findParts(at('site') + '/blog', { kind: 'ebook', format: 'epub', onNeed: () => assert.fail('nobody is needed for a comment form') })).parts[0].mirrors[0], /book\.epub$/);

// Signing out of a site leaves the check a person passed there, also after the browser was closed.
const has = async p => ((await B.browserFetch(at('keep'), p, { credentials: 'include' }, () => false)) || {}).text;
await has('/set'); assert.match(await has('/'), /clearance.*sid.*_u=/);
await B.signOut('keep.localhost', /_(u|k|sid)$/); assert.equal(await has('/'), 'cf_clearance=1');
await B.closeBrowser(); assert.equal(await has('/'), 'cf_clearance=1');

// A pass that ran out while the page stood open is renewed.
for (let i = 0; i < 2; i++) { assert.equal((await B.browserFetch(at('wall'), '/api', {}, t => /WALL/.test(t))).text, 'books'); await new Promise(ok => setTimeout(ok, 1300)); }
// Several pages at once, and nothing for a search that has given up.
await Promise.all([1, 2, 3].map(n => B.browserGet(at('lag') + '/' + n, { isReady: t => /here/.test(t) }))); assert.ok(most > 1, 'one page at a time');
assert.equal(await B.givenUp.run(AbortSignal.abort(), () => B.browserGet(at('lag') + '/late')), null); assert.ok(!hits.some(h => h.endsWith('/late')));

// The check for people: it asks, waits, and goes on from the same page.
let asked = 0;
const g = await fetched(at('check') + '/1', { onNeed: p => { if (p) { asked++; setTimeout(() => fetch(at('check').replace('check.localhost', '127.0.0.1') + '/passed', { headers: { Host: 'check.localhost' } }).catch(() => { passed = true; }), 500); setTimeout(() => { passed = true; }, 800); } } });
assert.equal(g.name, 'y.epub'); assert.equal(asked, 1);
let needed = 0;
assert.equal((await fetched(at('check') + '/rapid', { onNeed: p => { needed += !!p; } })).name, 'y.epub'); assert.equal(needed, 1);

// Whole jobs: a two-part audiobook whose first mirrors are gone and fake, and a pack of two eBooks.
const until = async f => { for (let i = 0; i < 300; i++) { const v = f(); if (v) return v; await new Promise(ok => setTimeout(ok, 200)); } throw new Error('never happened: ' + JSON.stringify(jobs.listJobs())); };
const start = async (r, mode) => { registerResult(r, mode); return jobs.startDownload(r.id, 'c', { role: 'admin' }); };
await start({ title: 'The Whole', author: '', source: 'Mobilism', topicUrl: at('forum') + '/post', downloadUrl: at('forum') + '/post' }, 'audiobooks');
await start({ title: 'Night Tales', author: 'Ann Example', source: 'Mobilism', format: 'epub', topicUrl: at('forum') + '/pack', downloadUrl: at('forum') + '/pack' }, 'ebooks');
assert.ok(!JSON.stringify(jobs.listJobs()).includes('slow.localhost/a'), 'the page never sees the links');
// The bar moves while a page is opened, waited on and worked out, before any file arrives, and never goes back.
const bars = new Map(); let early = 0;
await until(() => { const j = jobs.listJobs(); if (j.some(x => x.state === 'failed')) throw new Error(JSON.stringify(j));
    for (const x of j) { assert.ok(x.progress >= (bars.get(x.id) || 0), 'the bar went back'); bars.set(x.id, x.progress); if (x.step && x.step.n === 1 && x.step.what !== 'receive') early = Math.max(early, x.progress); }
    return !j.length; });
assert.ok(early > 0.03 && early <= 0.3, `the bar while waiting: ${early}`);
const shelf = jobs.listShelf().map(i => [i.kind, i.title, i.author, i.narrator, i.tracks]).sort((a, b) => (a[1] < b[1] ? -1 : 1));
assert.deepEqual(shelf, [['ebook', 'First Light', 'Ann Example', '', 1], ['ebook', 'Second Wind', 'Ann Example', '', 1], ['audiobook', 'The Whole Story', 'Ann Example', 'Cy Reader', 2]]);
// A job is off the list a moment before its temp folder is gone.
for (let i = 0; i < 50 && fs.existsSync(path.join(dir, 'audio', '.incoming')); i++) await new Promise(ok => setTimeout(ok, 100));
assert.ok(!fs.existsSync(path.join(dir, 'audio', '.incoming')), 'nothing is left behind');
await start({ title: 'Own Page', author: 'x', source: 'Some Site', downloadUrl: at('site') + '/own' }, 'ebooks');
await until(() => { const j = jobs.listJobs(); if (j.some(x => x.state === 'failed')) throw new Error(JSON.stringify(j)); return !j.length; });
// One that waits for a person does not hold up the next, also with room for only one at a time.
passed = false; const slots = settings.qbit.directSlots; settings.qbit.directSlots = 1;
await start({ title: 'Asks', author: 'x', source: 'Some Site', downloadUrl: at('check') + '/1' }, 'ebooks');
await until(() => jobs.listJobs().find(j => j.need));
await start({ title: 'Next', author: 'x', source: 'Some Site', downloadUrl: at('slow') + '/e9' }, 'ebooks');
await until(() => jobs.listShelf().find(i => i.title === 'Next'));
assert.ok(jobs.listJobs()[0].need, 'the first still waits'); passed = true;
await until(() => { const j = jobs.listJobs(); if (j.some(x => x.state === 'failed')) throw new Error(JSON.stringify(j)); return !j.length; });
settings.qbit.directSlots = slots;
// A book in chapters comes through the hiccups, each file asked for no more than needed; with renaming off it keeps the site's names.
// Its links are plain, so the server fetches them: these made-up hosts are let past its check for private addresses, for this book only.
const real = http.request, from = hits.length, amounts = [];
http.request = (u, o, cb) => real(u, String(u.hostname).endsWith('.localhost') ? { ...o, lookup: (n, x, done) => (x.all ? done(null, [{ address: '127.0.0.1', family: 4 }]) : done(null, '127.0.0.1', 4)) } : o, cb);
const watch = () => { for (const j of jobs.listJobs()) amounts.push(j.bytes); };
jobs.events.on('event', watch);
settings.shelves.rename = false;
await start({ title: 'Five Chapters', author: 'x', source: 'Lit2Go', downloadUrl: at('site') + '/chapters' }, 'audiobooks');
await until(() => { const j = jobs.listJobs(); if (j.some(x => x.state === 'failed')) throw new Error(JSON.stringify(j)); return !j.length; });
settings.shelves.rename = true; jobs.events.off('event', watch);
// Parts that are plain files come several at a time, and land in their own order.
most = 0; bars.clear();
const goes = () => { for (const x of jobs.listJobs()) { assert.ok(x.progress >= (bars.get(x.id) || 0), 'the bar went back'); bars.set(x.id, x.progress); } };
jobs.events.on('event', goes);
await start({ title: 'Seven Parts', author: 'x', source: 'Storynory', downloadUrl: at('lag'), directUrl: '', format: 'mp3', pieces: [1, 2, 3, 4, 5, 6, 7].map(n => ({ label: 'Part ' + n, mirrors: [`${at('lag')}/${n}.mp3`] })) }, 'audiobooks');
await until(() => { const j = jobs.listJobs(); if (j.some(x => x.state === 'failed')) throw new Error(JSON.stringify(j)); return !j.length; });
jobs.events.off('event', goes);
assert.equal(most, 3);
const seven = path.join(dir, 'audio', 'x', 'Seven Parts');
assert.deepEqual(fs.readdirSync(seven).sort().map(f => fs.readFileSync(path.join(seven, f))[3000]), [1, 2, 3, 4, 5, 6, 7]);
// A file its library removed: said plainly, off the list, and never fetched from another library that lists the same book.
const pair = [['LibreTexts', 'gone404'], ['OpenStax', 'other'], ['Library Genesis', 'dead500']].map(([source, h]) => ({ title: 'Twice Told', author: 'Ann Example', format: 'epub', source, downloadUrl: at(h) + '/book', directUrl: at(h) + '/book.epub' }));
for (const r of pair) registerResult(r, 'ebooks');
for (const n of [0, 2]) {
    await jobs.startDownload(pair[n].id, 'c', { role: 'admin' });
    const j = await until(() => jobs.listJobs().find(x => x.state === 'failed'));
    assert.deepEqual([j.error, j.gone, j.source, pair[n].gone], [`The file is gone from ${pair[n].source}`, true, pair[n].source, true]);
    await jobs.cancel(j.id, { role: 'admin' });
}
assert.ok(!hits.some(h => h.startsWith('other')), 'another library is the person\'s choice');
assert.ok(!pair[1].gone);
http.request = real;
assert.deepEqual(fs.readdirSync(path.join(dir, 'audio', 'Five Chapters')).sort(), [1, 2, 3, 4, 5].map(n => `story-0${n}.mp3`));
assert.deepEqual(hits.slice(from).filter(h => /story/.test(h)).map(h => h.slice(-5, -4)).join(''), '1223445');
assert.ok(amounts.at(-1) >= 5 * 3000, 'the amount is the whole book\'s, not the last part\'s: ' + amounts.at(-1));
// Every mirror a dud: it fails and says why. Visitors cannot start one; switched off, nobody can.
await start({ title: 'Dud', author: 'x', source: 'Some Site', downloadUrl: at('fake') + '/' }, 'ebooks');
assert.match((await until(() => jobs.listJobs().find(j => j.state === 'failed'))).error, /not a book/);
const v = { title: 'V', source: 'Some Site', downloadUrl: at('slow') + '/e1' }; registerResult(v, 'ebooks');
await assert.rejects(jobs.startDownload(v.id, 'c', { role: 'visitor', vid: 'v1' }), /no file link/);
{ // A library's own word opens its links, and is typed nowhere else.
    const gate = { host: new URL(at('site')).hostname, box: '#w', word: 'x' }, links = async g => (await findParts(at('site') + '/gate', { kind: 'ebook', format: 'epub', gate: g })).parts.flatMap(p => p.mirrors);
    assert.deepEqual([await links(gate), await links({ ...gate, host: 'elsewhere.example' })], [[at('site') + '/open.epub'], []]);
}
settings.ai.clicks = false;
await assert.rejects(jobs.startDownload(v.id, 'c', { role: 'admin' }), /no file link/);
// A piece is dragged as the person drags it, by an admin or a visitor. A visitor's stray moves are left out, and letting go always counts.
for (const limited of [false, true]) {
    assert.ok((await B.startVerification(at('site') + '/puzzle')).ok);
    let area; for (let i = 0; i < 30 && !area; i++) { area = (await B.verificationFrame({ clipOnly: true }))?.area; if (!area) await new Promise(ok => setTimeout(ok, 100)); }
    const y = area.y + 20 + 60, x = area.x + 20 + 30, say = (type, x) => B.verificationInput({ type, x, y }, { limited });
    assert.ok(await say('down', x)); for (let i = 1; i <= 10; i++) assert.ok(await say('move', x + i * 20));
    if (limited) assert.equal(await say('move', 3000), false);
    await say('up', limited ? 3000 : x + 200);
    for (let i = 0; i < 20 && drops.length < 1 + limited; i++) await new Promise(ok => setTimeout(ok, 50));
    assert.deepEqual([drops.length, drops.at(-1)[0]], [1 + limited, 210], 'the piece lands where it was let go'); assert.ok(drops.at(-1)[1] >= 10);
    B.stopVerification();
}
// The browser is let go when idle, also when the window for a check was still open as its time came (minutes made short here).
const timer = globalThis.setTimeout, pause = ms => new Promise(ok => timer(ok, ms));
globalThis.setTimeout = (f, ms, ...a) => timer(f, ms === 300e3 ? 300 : ms, ...a);
const isOpen = () => { try { return !!fs.lstatSync(path.join(dir, 'browser-profile', 'SingletonLock')); } catch (e) { return false; } };
assert.ok((await B.startVerification(at('site') + '/')).ok);
await pause(800); assert.ok(isOpen() && B.verifyWindowOpen(), 'an open window keeps the browser');
B.stopVerification();
for (let i = 0; i < 25 && isOpen(); i++) await pause(200);
assert.ok(!isOpen(), 'the browser closes after the window has');
globalThis.setTimeout = timer;
web.closeAllConnections(); web.close();
console.log(`agent: ok (first page to file ${first} ms, with a 2 s timer)`);
await B.restartBrowser();
fs.rmSync(dir, { recursive: true, force: true });
process.exit(0);
