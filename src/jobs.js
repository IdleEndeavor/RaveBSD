// Downloads to the server, renaming, and the shelf (the list of what is on the server, in shelf.json).
//
// A job goes queued -> downloading -> renaming -> done (or failed). Direct files are fetched here, at most
// "Direct downloads at once" at a time. Magnets go to qBittorrent and are watched until they finish, then
// copied or moved onto the shelf. Every change is announced through `events` (server.js sends them to
// open pages over SSE), so the results page, the Shelf and the nav badge move together.
//
// The page only ever sends a result id (from a search) or a shelf id. Links stay on the server.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { setTimeout as pause } from 'node:timers/promises';
import { DATA, settings, readJson, writeJson, setAside, cannotRead, countDownload, countSaved } from './config.js';
import { trackPaths, filedAs, ownName, numberedPath, tidyName, shelfKey, sameEdition, remember, NAME_UNKNOWN } from './rename.js';
import { getResult, resolveOne, zlibFileLink, freshLibgenLink, currentUA, RESOLVABLE, GATES, wantsMore, nameBook, fileRequest, fetchCover, markGone } from './sources.js';
import * as qbit from './qbit.js';
import { vpnBlocks } from './vpn.js';
import { listFiles } from './zip.js';
import { fetchPublic, readCapped } from './netguard.js';
import { findParts, clickThrough, orderMirrors, typeOf, headOf } from './agent.js';
import { postDetails, splitTitle, pageAuthor, hostOf, plainFile, answerGone, notBook, BOOK_EXT } from './links.js';
import { warmUp } from './ai.js';
import { showPage } from './browser.js';
import { unpackArchive, epubDetails } from './unpack.js';

export const events = new EventEmitter();
events.setMaxListeners(200);
const emit = (type, data) => events.emit('event', { type, ...data });

const SHELF_FILE = path.join(DATA, 'shelf.json');
const AUDIO_EXT = /\.(mp3|m4b|m4a|aac|flac|ogg|opus|wma|wav)$/i;
const IMAGE_EXT = /\.(jpe?g|png|webp)$/i;
const newId = () => crypto.randomBytes(8).toString('hex');

// items: what is on the shelf. jobs: downloads not finished yet (failed ones stay until retried or removed).
let shelf = { items: [], jobs: [] };
// A damaged list with no good copy is set aside (the files on disk are untouched) rather than saved over; one
// that cannot be read at all stops the server, as starting empty would save over it.
try { shelf = { items: [], jobs: [], ...readJson(SHELF_FILE) }; } catch (e) { if (e.damaged) setAside(SHELF_FILE); else cannotRead(SHELF_FILE, e); }
// A direct download cannot continue after a restart (one still waiting its turn can start); a torrent can (qBittorrent kept going).
for (const j of shelf.jobs) if (j.how === 'direct' && !/^(failed|queued)$/.test(j.state)) { j.state = 'failed'; j.error = 'RaveBSD restarted during the download'; }
// One from a source's page can: the parts that arrived are still there. server.js pumps once it is up.
for (const j of shelf.jobs) if (j.how === 'agent' && j.state !== 'failed') { j.state = 'queued'; delete j.need; delete j.step; }
// Older versions saved a job's AbortController, which comes back as {} and cannot abort anything.
for (const j of shelf.jobs) delete j.ctrl;
const save = () => writeJson(SHELF_FILE, shelf);

const dirFor = kind => path.resolve(kind === 'audiobook' ? settings.shelves.audioDir : settings.shelves.ebookDir);
// What a download keeps until it is filed: a direct one's file (.part) and what it unpacks, or a page's parts.
const workDir = j => path.join(dirFor(j.kind), '.incoming', j.id);
for (const j of shelf.jobs) if (j.how === 'direct' && j.state === 'failed') for (const end of ['', '.part']) fs.rm(workDir(j) + end, { recursive: true, force: true }, clearTemp);
// One caught while its files were being placed: what stands half built on the shelf goes.
for (const j of shelf.jobs) if (j.at) {
    const to = path.resolve(dirFor(j.kind), j.at);
    for (const p of [to + '.incoming', path.join(path.dirname(to), j.id + '.incoming')]) try { fs.rmSync(p, { recursive: true, force: true }); } catch (e) { /* not ours to remove any more */ }
    delete j.at; pruneDirs({ kind: j.kind, path: to });
}
const PACK_EXT = /^(zip|rar|7z)$/i;
// direct: whether it comes from a link to the file, which is one file unless it is an archive.
const bookOf = (r, direct) => ({ author: r.author, title: r.title, year: r.year, series: r.series, narrator: r.narrator, originalName: r.originalName,
    ext: r.tracks === 1 && PACK_EXT.test(r.format) ? 'mp3' : r.format, // a zip of one track, MP3 as far as anyone knows
    tracks: r.tracks || (r.pieces && r.pieces.length > 1 ? r.pieces.length : direct && !PACK_EXT.test(r.format) ? 1 : 0) });
// Where the template puts a book, asked for every result each time a library answers.
const nameFor = remember(k => filedAs(...JSON.parse(k)));
const templatePath = (kind, book) => { const { rename, tidy, ebookTemplate, audioTemplate } = settings.shelves; return nameFor(JSON.stringify([{ rename, tidy, ebookTemplate, audioTemplate }, kind, book])); };

// ── Who owns what ────────────────────────────────────────────────────────────
// me = { role: 'admin' | 'user' | 'visitor', user?, vid? } (from auth.who). Visitors (public mode) only see and
// keep what they fetched: jobs list their visitor ids in `owners`, books hold { id, at, savedAt } per visitor and
// go when the last visitor's copy expires. Everyone else shares one shelf.
const isVisitor = me => !!(me && me.role === 'visitor');
const ownerOf = me => isVisitor(me) ? { type: 'visitor' } : me && me.user ? { type: me.role, id: me.user.id, name: me.user.username } : { type: 'admin' };
const holds = (item, vid) => !!(item.owners && item.owners.some(o => o.id === vid));
export const canSee = (me, x) => !isVisitor(me) || (x.owners || []).some(o => (o.id || o) === me.vid);
// Changing a job (cancel, retry, forget): admins any; family users their own; visitors only step away from it.
// Fetched at a visitor's word: their own, or someone else's they had tried again. It never opens pages or asks the model.
const forVisitor = j => !!j.byVisitor || !!(j.owner && j.owner.type === 'visitor');
const canChange = (me, j) => !me || me.role === 'admin' || (me.role === 'user' && j.owner && j.owner.id === me.user.id) || (isVisitor(me) && canSee(me, j));
// The exact file a result points at, so a second request for it is handed the copy already on the server.
const fingerprint = r => r.md5 ? 'md5:' + String(r.md5).toLowerCase() : r.infoHash ? 'bt:' + String(r.infoHash).toLowerCase()
    : r.identifier ? 'ia:' + r.identifier + ':' + (r.format || '') : 'url:' + (r.directUrl || r.downloadUrl || r.id);

// What the page sees of a job (never the link, nor which visitors share it).
const pub = j => { const { link, hash, md5, ctrl, part, owners, fp, ip, pieces, given, want, theirs, at, byVisitor, ...rest } = j; return { ...rest, fileAs: (j.state === 'renaming' && at) || willBe(j.kind, named(j), j.how === 'direct') }; };
export const listJobs = me => shelf.jobs.filter(j => canSee(me, j)).map(pub);
export const listShelf = me => shelf.items.filter(i => canSee(me, i));
export const activeCount = me => shelf.jobs.filter(j => j.state !== 'failed' && canSee(me, j)).length;
const announceJobs = () => emit('jobs', {});
let jobsTimer = null;
const announceJobsSoon = () => { if (!jobsTimer) jobsTimer = setTimeout(() => { jobsTimer = null; announceJobs(); }, 400); };

// Space a visitor holds on the server: their books plus what they are fetching.
export function visitorUsage(vid, except) {
    let n = 0;
    for (const i of shelf.items) if (!i.removedAt && holds(i, vid)) n += i.size || 0;
    for (const j of shelf.jobs) if (j !== except && j.state !== 'failed' && (j.owners || []).includes(vid)) n += Math.max(j.total || 0, j.bytes || 0);
    return n;
}
const quota = () => settings.visitors.quotaMB * 1e6;
// Everything visitors hold together, so many visitors (or one with many cookies) cannot fill the disk.
export function visitorsTotal(except) {
    let n = 0;
    for (const i of shelf.items) if (i.visitorsOnly && !i.removedAt) n += i.size || 0;
    for (const j of shelf.jobs) if (j !== except && j.state !== 'failed' && j.owner && j.owner.type === 'visitor') n += Math.max(j.total || 0, j.bytes || 0);
    return n;
}
const totalCap = () => settings.visitors.totalMB * 1e6;
// How much this download may take: a visitor's, their space and all visitors' together.
const roomFor = j => { const vid = j.owner && j.owner.type === 'visitor' && (j.owners || [])[0]; return vid ? Math.min(quota() - visitorUsage(vid, j), totalCap() - visitorsTotal(j)) : Infinity; };
const VISITOR_JOBS_PER_IP = 2;
const oneMore = me => { if (shelf.jobs.filter(j => j.ip && j.ip === me.ip && j.state !== 'failed').length >= VISITOR_JOBS_PER_IP) throw new Error(`Wait for your ${VISITOR_JOBS_PER_IP} downloads to finish first.`); };
const mb = n => (n / 1e6 >= 1000 ? (n / 1e9).toFixed(1) + ' GB' : Math.round(n / 1e6) + ' MB');
function attach(item, vid) {
    item.owners = item.owners || [];
    const o = item.owners.find(x => x.id === vid);
    if (o) o.at = Date.now(); else item.owners.push({ id: vid, at: Date.now(), savedAt: 0 });
}
const SKIPPED = 'Already on your shelf, so it was skipped';
// A book that is here already, for whoever asked for it: visitors share it, and for anyone else it stays, also when only visitors held it.
const share = (item, vids, visitor) => { if (!visitor) item.visitorsOnly = false; for (const v of vids) attach(item, v); };

// ── Results: what the page needs to know about each search result ────────────
// Where those books are, every folder above them, and where each result went, kept with it.
let shelfPaths = new Set(), shelfDirs = new Set(), shelfFps = new Map();
const onShelfKeys = () => {
    const here = shelf.items.filter(i => !i.removedAt && !i.moved);
    shelfPaths = new Set(here.map(i => path.resolve(i.path)));
    shelfFps = new Map(here.map(i => [i.fp, path.resolve(i.path)]));
    shelfDirs = new Set();
    for (const p of shelfPaths) for (let d = path.dirname(p); !shelfDirs.has(d); d = path.dirname(d)) shelfDirs.add(d);
    return Map.groupBy(here, i => shelfKey(i.kind, i.title, i.author));
};
let shelfKeys = onShelfKeys();
const shelfChanged = () => { shelfKeys = onShelfKeys(); save(); emit('shelf', {}); };
export function decorateResult(r) {
    r.kind = r._mode === 'audiobooks' ? 'audiobook' : 'ebook';
    // AudiobookBay results are always magnets. Their links are read from the post only when used (download,
    // copy, torrent file): reading every post per search got this server's address refused by the site.
    r.linkType = r.magnet || r.source === 'AudiobookBay' ? 'magnet' : r.directUrl ? 'direct' : RESOLVABLE.has(r.source) && !r._resolved ? 'pending' : 'page';
    r.wants = wantsMore(r);
    return r;
}
// What changes after a search is cached, so server.js adds it to every answer on its way out: whether the book is on the
// shelf (for a visitor, their own), a download already running for it, and where today's template files it.
export function liveMarks(me, r) {
    const kind = r.kind || (r._mode === 'audiobooks' ? 'audiobook' : 'ebook');
    const job = shelf.jobs.find(j => j.resultId === r.id && canSee(me, j)), book = named(r), have = shelfItem(me, { ...book, kind });
    return {
        onShelf: !!have,
        // Relative to the shelf folder: the folder itself is the admin's business (their page adds it). A book on the
        // shelf is where it was filed, whatever the template says now.
        // A visitor is not told by a "(2)" what others have.
        fileAs: (have && placeOf(have)) || (isVisitor(me) ? templatePath(kind, bookOf(book, !!r.directUrl)) : willBe(kind, book, !!r.directUrl)),
        jobId: job ? job.id : '',
        canClick: clickable(me, r),
    };
}

// ── Starting a download ──────────────────────────────────────────────────────
// From the shelf as it is now. A visitor sees "On the shelf" only for books they hold.
const shelfItem = (me, r) => (shelfKeys.get(shelfKey(r.kind, r.title, r.author)) || []).find(i => (!isVisitor(me) || holds(i, me.vid)) && sameEdition(i, r));
export const onShelfFor = (me, r) => !!shelfItem(me, r);

// A result with no file link of its own: RaveBSD can go to its page and press its way to the file (agent.js). Not for
// visitors, who would each hold a page of the server's browser.
const clickPage = r => [r.topicUrl, r.pageUrl, r.downloadUrl, r.detailUrl].find(u => /^https?:\/\//i.test(u || '')) || '';
const clickable = (me, r) => settings.ai.clicks && !isVisitor(me) && !!clickPage(r);

export async function startDownload(resultId, clientId, me) {
    if (vpnBlocks()) throw new Error('The VPN tunnel is down, so downloads are paused');
    const visitor = isVisitor(me);
    if (visitor && !settings.visitors.downloads) throw new Error('Downloads to this server are switched off');
    if (visitor && !me.vid) throw new Error('Reload the page and try again');
    const existing = () => shelf.jobs.find(j => j.resultId === resultId && j.state !== 'failed' && canSee(me, j));
    if (existing()) return pub(existing());
    const r = getResult(resultId);
    if (!r) throw new Error('That result has expired. Search again.');
    await resolveOne(resultId, { more: false });
    // Asked twice at once (a double click): the second is handed the job the first just made.
    if (existing()) return pub(existing());
    const fp = fingerprint(r);
    const kind = r._mode === 'audiobooks' ? 'audiobook' : 'ebook';
    // This very file is on the server: a visitor shares it, and with "Skip it" anyone else hears now what they would once all of it had come again.
    const have = shelf.items.find(i => i.fp === fp && !i.removedAt && !i.moved && fileFor(i) && (visitor || (settings.shelves.duplicate === 'skip' && i.kind === kind && placeOf(i))));
    if (have) {
        share(have, visitor ? [me.vid] : [], visitor); save(); emit('shelf', {});
        emit('done', { jobId: '', resultId, clientId: String(clientId || ''), owners: visitor ? [me.vid] : [], kind: have.kind, title: have.title, shelfId: have.id, note: visitor ? '' : SKIPPED, fileAs: placeOf(have), autoSave: false });
        return { shelfId: have.id, title: have.title, resultId, state: 'done' };
    }
    if (visitor) {
        // On its way already: this visitor joins in.
        // The limit is per visitor cookie; the server-wide total, new ids per address (server.js) and running
        // downloads per address keep fresh cookies from adding up.
        const used = visitorUsage(me.vid);
        const going = shelf.jobs.find(j => j.fp === fp && j.state !== 'failed');
        if (used + Math.max(r.filesize || 0, going ? going.total || 0 : 0) > quota()) throw new Error(`That would go over your space here (${mb(used)} of ${mb(quota())} used). Remove something from your shelf first.`);
        if (going) { if (!going.owners.includes(me.vid)) going.owners.push(me.vid); save(); announceJobs(); return pub(going); }
        if (visitorsTotal() + (r.filesize || 0) > totalCap()) throw new Error('This server is full for now. Try again in a few days, when older downloads are cleared.');
        oneMore(me);
    }
    const job = {
        id: newId(), resultId, clientId: String(clientId || '').slice(0, 64), kind,
        title: r.title || 'Untitled', author: r.author || '', year: r.year || '', series: r.series || '', narrator: r.narrator || '',
        format: String(r.format || '').toLowerCase(), size: r.filesize || 0, source: r.source || '', pageUrl: r.pageUrl || r.downloadUrl || r.detailUrl || '',
        coverUrl: r.coverUrl || '', state: 'queued', progress: 0, bytes: 0, total: r.filesize || 0, speed: 0, peers: 0, createdAt: Date.now(),
        fp, ...(r.tracks ? { tracks: r.tracks } : {}), owner: ownerOf(me), owners: visitor ? [me.vid] : [], ...(visitor ? { ip: me.ip || '' } : {}),
    };
    if (r.magnet) {
        if (!settings.qbit.enabled) throw new Error('qBittorrent is switched off in the admin panel');
        job.how = 'qbit'; job.link = r.magnet;
        job.hash = String(r.infoHash || (r.magnet.match(/btih:([a-f0-9]{40})/i) || [])[1] || '').toLowerCase();
        // qBittorrent answers a question about no torrent with all of them, and one of those would be filed as this book.
        if (!job.hash) throw new Error('This magnet does not say which torrent it is. Open the source page instead.');
    } else if (r.directUrl) {
        job.how = 'direct'; job.link = r.directUrl;
        if (r.directFrom) job.via = r.directFrom;
        if (/\/get\.php\?md5=/.test(r.directUrl) && r.md5) job.md5 = String(r.md5).toLowerCase();
    } else if (clickable(me, r)) {
        job.how = 'agent'; job.link = clickPage(r); job.post = r.source === 'Mobilism';
        if (r.pieces) Object.assign(job, { pieces: structuredClone(r.pieces), given: true });
    } else throw new Error('This one has no file link. Open the source page instead.');
    // Z-Library files come through the owner's account and count against its daily limit.
    if (visitor && job.link.startsWith('/dl/zlib')) throw new Error('Z-Library downloads here are for the owner. Open the source page instead.');
    shelf.jobs.push(job);
    save();
    announceJobs();
    if (job.how === 'qbit') addToQbit(job); else pump();
    return pub(job);
}

export function retry(jobId, me) {
    const j = shelf.jobs.find(x => x.id === jobId && x.state === 'failed' && canSee(me, x) && canChange(me, x));
    if (!j) throw new Error('Nothing to retry');
    if (vpnBlocks()) throw new Error('The VPN tunnel is down, so downloads are paused');
    if (isVisitor(me)) {
        if (!settings.visitors.downloads) throw new Error('Downloads to this server are switched off');
        // One they joined, but could not have started: it runs the browser, or uses the owner's Z-Library account.
        if (j.how === 'agent' || j.link.startsWith('/dl/zlib')) throw new Error('Only the owner can try this one again. Open the source page instead.');
        oneMore(me);
    }
    // The search result may still hold a fresher link (LibGen keys expire).
    const r = getResult(j.resultId);
    if (r && j.how === 'direct' && r.directUrl) { j.link = r.directUrl; j.source = r.source || j.source; }
    // Nothing arrived from any mirror: the page is read afresh, it may have new ones.
    if (j.pieces && !j.given && !j.pieces.some(p => p.file)) delete j.pieces;
    delete j.gone;
    Object.assign(j, { state: 'queued', error: '', progress: 0, bytes: 0, createdAt: Date.now(), byVisitor: isVisitor(me) });
    save(); announceJobs();
    if (j.how === 'qbit') addToQbit(j); else pump();
    return pub(j);
}

export async function cancel(jobId, me) {
    const j = shelf.jobs.find(x => x.id === jobId && canSee(me, x) && canChange(me, x));
    if (!j) return;
    // Started by someone else, or shared: a visitor just steps away from it.
    if (isVisitor(me) && (j.owners.length > 1 || !(j.owner && j.owner.type === 'visitor'))) { j.owners = j.owners.filter(v => v !== me.vid); save(); announceJobs(); return; }
    await drop(j);
    pump();
}

// Stops a job for good: off the list first (runDirect and fileIt then give up quietly), then the download, its temp
// file and its torrent, which qBittorrent may take a while over.
async function drop(j) {
    j.dropped = true;
    shelf.jobs = shelf.jobs.filter(x => x !== j);
    save(); announceJobs();
    if (j.ctrl) j.ctrl.abort();
    if (j.part) fs.rm(j.part, { force: true }, clearTemp);
    if (j.how === 'agent') fs.rm(workDir(j), { recursive: true, force: true }, clearTemp);
    // One still being handed over is let go of there, once it is known whose it is.
    if (j.how === 'qbit' && !/^(failed|queued)$/.test(j.state)) await letGo(j);
}
// Takes a torrent out of qBittorrent with its files, unless it was there before RaveBSD asked for it or another download needs it.
const letGo = async j => { if (!j.theirs && !shelf.jobs.some(x => x !== j && x.hash === j.hash && x.state !== 'failed')) await qbit.removeTorrent(j.hash, true).catch(() => {}); };
const stopped = j => { if (j.dropped) throw new Error('Cancelled'); };

// The library no longer has it: off the page's list, and out of the next searches.
function dropResult(j) {
    const r = getResult(j.resultId);
    if (j.via) { if (r) { delete r.directUrl; delete r.directFrom; } return; } // gone from there, not from the library that listed it
    j.gone = true;
    if (r) markGone(r);
}
// A full disk, also as a used-up quota, which Node has no name for.
const noRoom = msg => /ENOSPC|EDQUOT|system error -122\b/.test(msg);
function fail(j, msg) {
    if (!shelf.jobs.includes(j)) return; // already cancelled or forgotten: nobody to tell
    if (noRoom(msg)) msg = 'The disk is full. Make some room on the server and try again.';
    j.state = 'failed'; j.error = msg; delete j.ctrl;
    if (j.part) fs.rm(j.part, { force: true }, clearTemp);
    save(); announceJobs();
    emit('failed', { job: pub(j), owners: j.owners || [] });
}

// ── Direct downloads ─────────────────────────────────────────────────────────
let running = 0;
// The last download out removes the temp folders, when empty. At once: a slow disk could take one away under the next download.
function clearTemp() { if (!running) for (const k of ['ebook', 'audiobook']) try { fs.rmdirSync(path.join(dirFor(k), '.incoming')); } catch (e) { /* not there, or in use */ } }
// Nothing new starts while the VPN tunnel is down; server.js pumps again when it is back.
export function pump() {
    // One that waits for a person (up to 15 minutes) does not hold up the rest, within reason: each keeps a page open.
    while (running - Math.min(needPages.size, settings.qbit.directSlots) < settings.qbit.directSlots && !vpnBlocks()) {
        const j = shelf.jobs.find(x => x.how !== 'qbit' && x.state === 'queued');
        if (!j) break;
        running++;
        (j.how === 'agent' ? runAgent(j) : runDirect(j)).finally(() => {
            running--;
            clearTemp();
            pump();
        });
    }
    // Jobs left waiting say so ("Waiting for a free slot (2 at a time)", or for the tunnel).
    for (const j of shelf.jobs) if (j.how !== 'qbit' && j.state === 'queued') j.wait = vpnBlocks() ? 'vpn' : 'slot';
    announceJobsSoon();
}

export const filenameFrom = (res, url) => {
    // Headers are read as Latin-1, but many sites send the name as UTF-8.
    const raw = res.headers.get('content-disposition') || '', utf = Buffer.from(raw, 'latin1').toString('utf8'), cd = utf.includes('\ufffd') ? raw : utf;
    const m = cd.match(/filename\*=UTF-8''([^;]+)/i) || cd.match(/filename="([^"]+)"/i) || cd.match(/filename=([^";]+)/i);
    let name = '';
    try { name = m ? decodeURIComponent(m[1]) : decodeURIComponent(new URL(url).pathname.split('/').pop() || ''); } catch (e) { name = m ? m[1] : ''; }
    return path.basename(name.replace(/\\/g, '/'));
};

const isPage = res => /text\/html|application\/xhtml/i.test(res.headers.get('content-type') || '');
// A page all the same, whatever the site called it.
const pageBytes = chunk => /^(\xef\xbb\xbf)?\s*(<\?xml[^>]*>\s*)?<(!doctype html|html|head)\b/i.test(Buffer.from(chunk).toString('latin1', 0, 300));
const PAGE = 'Stale link: the site sent a page instead of the file';
// The size a site gives is the compressed one when it compresses on the way.
const sizeSaid = res => (res.headers.get('content-encoding') ? 0 : Number(res.headers.get('content-length')) || 0);
// Downloads end when nothing arrives for a minute; big files may take as long as they need otherwise.
const STALL_MS = 60e3;
// What ends a download under way. Not enumerable, so shelf.json never holds it.
const stopper = j => Object.defineProperty(j, 'ctrl', { value: new AbortController(), writable: true, configurable: true }).ctrl;
async function runDirect(j) {
    Object.assign(j, { state: 'downloading', wait: '', progress: 0, bytes: 0 });
    const ctrl = stopper(j);
    let idle = null;
    const stall = () => { clearTimeout(idle); idle = setTimeout(() => ctrl.abort(new Error('The site stopped sending')), STALL_MS); };
    announceJobs();
    const dir = dirFor(j.kind);
    const incoming = path.join(dir, '.incoming');
    let out = null;
    try {
        let url = j.link, md5 = j.md5;
        if (md5) url = (await freshLibgenLink(md5)) || url;
        // Z-Library's account links are made on demand and count against the daily limit.
        if (url.startsWith('/dl/zlib')) { const u = new URL(url, 'http://x'); url = await zlibFileLink(u.searchParams.get('id') || '', u.searchParams.get('hash') || ''); }
        if (!/^https?:\/\//i.test(url)) throw new Error('Not a web link');
        // Some file hosts hand the file over only after their own page was opened (a session cookie and referrer).
        const ask = async link => {
            clearTimeout(idle); // it may have a timer to wait out, and gives up by itself
            const { url: at, headers, res: ready } = await fileRequest(link, ctrl.signal);
            stall();
            url = at; // the file's own address names it, when the site does not
            if (ready) return ready;
            const r = await fetchPublic(at, { signal: ctrl.signal, headers: { 'User-Agent': currentUA(), Accept: '*/*', ...headers } });
            stall();
            return r;
        };
        // Only ever from the library the person picked: when it fails, whether to try another one is up to them.
        let res = await ask(url); const failed = []; let rounds = 0;
        for (;;) {
            if (res.status < 500 || !md5) break;
            if (res.body) res.body.cancel().catch(() => {});
            // A LibGen mirror erroring: another mirror's link to the same file usually works.
            failed.push(new URL(url).origin);
            let next = await freshLibgenLink(md5, failed);
            // When LibGen's database is overloaded every mirror fails at once: wait, then go round again.
            if (!next && rounds < 2) {
                await new Promise(ok => setTimeout(ok, ++rounds * 8000));
                if (ctrl.signal.aborted) throw ctrl.signal.reason || new Error('Cancelled');
                stall(); failed.length = 0;
                next = await freshLibgenLink(md5);
            }
            if (!next) break;
            url = next;
            res = await ask(url);
        }
        if (!res.ok) {
            const gone = answerGone(res.status, (await readCapped(res, 1e5).catch(() => '')).toString().replace(/<[^<>]+>/g, ' '));
            if (!gone && md5 && res.status >= 500) throw new Error('LibGen is overloaded right now. Try again in a few minutes.');
            throw Object.assign(new Error(gone ? `The file is gone from ${j.via || j.source || 'this site'}` : 'The site answered ' + res.status), { page: !gone, refused: !gone, gone });
        }
        if (isPage(res)) throw Object.assign(new Error(PAGE), { page: true });
        j.total = sizeSaid(res) || j.total || 0;
        const original = filenameFrom(res, res.url || url);
        j.originalName = original;
        // "Dune vol.12" is no 12 file: an ending nobody knows only counts when the result named none.
        const ext = extOf(original);
        if (AUDIO_EXT.test(original) || PACK_EXT.test(ext) || formatOrder(ext).indexOf(ext, 1) > 0 || (!j.format && /^[a-z][a-z0-9]{1,4}$/.test(ext) && !/^(php|html?|aspx?)$/.test(ext))) j.format = ext;
        // A visitor's download stops at their space limit, sizes the site did not say up front included.
        const room = roomFor(j);
        if (j.total > room) throw new Error(`That would go over your space here (${mb(quota())} each)`);
        // Made here, after the site answered, so a temp folder removed as another download ended is back.
        await fsp.mkdir(incoming, { recursive: true });
        j.part = path.join(incoming, j.id + '.part');
        save(); // a restart knows it had begun
        out = fs.createWriteStream(j.part);
        // A full or failing disk ends this download instead of the whole server.
        out.on('error', e => ctrl.abort(e));
        let last = 0, lastBytes = 0, lastT = Date.now();
        for await (const chunk of res.body || []) {
            stall();
            if (!j.bytes && pageBytes(chunk)) throw Object.assign(new Error(PAGE), { page: true });
            if (!out.write(chunk)) await once(out, 'drain', { signal: ctrl.signal }); // rejects if the write fails or the job stops
            j.bytes += chunk.length;
            if (j.bytes > room) throw new Error(`That went over your space here (${mb(quota())} each)`);
            const now = Date.now();
            if (now - last > 500) {
                j.speed = Math.round((j.bytes - lastBytes) / ((now - lastT) / 1000)); lastBytes = j.bytes; lastT = now; last = now;
                j.progress = j.total ? Math.min(0.99, j.bytes / j.total) : 0;
                announceJobsSoon();
            }
        }
        clearTimeout(idle);
        // 'close', not 'finish': the file is moved next, and a file still open cannot be moved properly on a
        // Windows folder shared into Docker (the move lands late and the shelf saw no file).
        out.end(); await once(out, 'close');
        if (j.bytes < 200) throw new Error('Stale link: the file was empty');
        j.size = j.bytes;
        if (notBook(await headOf(j.part), j.format)) throw Object.assign(new Error('The site sent something that is not a book'), { page: true });
        if (j.kind === 'audiobook' && PACK_EXT.test(j.format)) {
            // LibriVox and Internet Archive send a whole audiobook as one zip: file its tracks, not the zip.
            const unpacked = workDir(j);
            try {
                // Unpacked size counts like downloaded size: within a visitor's room.
                const tracks = await unpackArchive(j.part, unpacked, { room, type: j.format, signal: ctrl.signal });
                if (!tracks.some(f => AUDIO_EXT.test(f))) throw new Error('The archive held no audio');
                await fileIt(j, tracks, { srcRoot: unpacked });
            } finally { await fsp.rm(unpacked, { recursive: true, force: true }); await fsp.rm(j.part, { force: true }); }
        } else await fileIt(j, [j.part]);
    } catch (e) {
        clearTimeout(idle);
        const reason = ctrl.signal.aborted && ctrl.signal.reason; // read before the clean-up below stops the stream, which counts as an error too
        if (out) out.destroy();
        if (j.part) await fsp.rm(j.part, { force: true });
        if (!shelf.jobs.includes(j)) return; // cancelled
        // The link led to a page after all (a site that changed, say), or the site only gives the file to a browser
        // (Z-Library's wall answers 307 or 517): the file may still be a few clicks away.
        if (e.page && settings.ai.clicks && !forVisitor(j) && /^https?:/i.test(j.pageUrl)) { Object.assign(j, { how: 'agent', state: 'queued', ...(e.refused && j.pageUrl !== j.link ? { want: j.link } : {}), link: j.pageUrl }); save(); return; }
        if (e.gone) dropResult(j);
        fail(j, (reason && reason.message) || (e.cause && e.cause.code ? (j.bytes ? 'The connection broke off' : 'Could not reach the site') : e.message) || 'Download failed');
    }
}

// ── From a source's page ─────────────────────────────────────────────────────
// j.pieces: the parts of the book, each with its mirrors; a part that arrived keeps its file in the job's work folder, so
// a retry only fetches what is missing. j.step says what is going on ({ what, n, of, wait, host }), j.need that it waits for a person.
const needPages = new Map(); // job id -> the browser page a person has to look at
export const needs = jobId => needPages.has(jobId);
export const showNeed = jobId => needPages.has(jobId) ? showPage(needPages.get(jobId)) : { ok: false, reason: 'That download is not waiting for a check any more.' };
const PREP = 0.3; // the share of a part's bar for opening, waiting and working out its page
async function runAgent(j) {
    Object.assign(j, { state: 'downloading', wait: '', progress: 0, bytes: 0, speed: 0 });
    const ctrl = stopper(j);
    // The bar: each part's share is filled up to PREP by opening, waiting and working out its page, then by its file. It never goes back.
    const bar = { n: 1, at: [] };
    const fill = (at, i = 0) => { bar.at[i] = Math.max(bar.at[i] || 0, at); j.progress = Math.max(j.progress, Math.min(0.99, bar.at.reduce((a, b) => a + (b || 0), 0) / bar.n)); };
    const work = workDir(j), step = (what, more, i = 0) => {
        j.step = { ...j.step, wait: 0, ...more, what };
        const at = bar.at[i] || 0, left = PREP - at;
        // A timer moves it evenly until it runs out, anything else by a share of what is left.
        if (left > 0 && what !== 'receive') fill(at + (j.step.wait ? left / (j.step.wait + 2) : left * 0.15), i);
        announceJobsSoon();
    };
    const onNeed = page => {
        if (page) { needPages.set(j.id, page); j.need = hostOf(page.url()); } else { needPages.delete(j.id); delete j.need; }
        save(); announceJobs();
        if (page) { emit('need', { jobId: j.id, title: j.title, host: j.need }); pump(); }
    };
    const opts = { kind: j.kind, format: j.format, title: j.title, signal: ctrl.signal, onNeed, at: { time: 0, size: 0 } };
    try {
        warmUp().catch(() => {}); // the model is ready by the time it is asked, if it is on
        await fsp.mkdir(work, { recursive: true });
        if (!j.pieces && j.want) j.pieces = [{ label: '', mirrors: [j.link] }];
        if (!j.pieces) {
            step('open', { n: 1, of: 1 });
            const { parts, page, alt } = await findParts(j.link, { ...opts, gate: GATES.get(j.source), post: j.post, root: j.post ? '.postbody .content, .content' : '' });
            if (j.post && page) {
                // The post spells out what the topic's title cut short or left out.
                const d = postDetails(page.text);
                if (d.title && d.title.toLowerCase().startsWith(j.title.toLowerCase().replace(/\W+$/, '').slice(0, 25))) j.title = d.title;
                for (const k of ['author', 'series', 'narrator', 'year']) if (!j[k] && d[k]) j[k] = d[k];
                if (!j.total && d.filesize) j.total = d.filesize;
                if (!parts.length) throw new Error('No download links were found in this post');
            }
            if (!j.author && page) j.author = pageAuthor(page, j.title);
            j.pieces = parts.length ? parts : [{ label: '', mirrors: [j.link] }];
            if (alt) j.pieces.alt = alt; // for this run only
            save();
        }
        for (let alt = j.pieces.alt; ; alt = null) {
            try { await fetchPieces(j, work, opts, { step, fill, bar }); break; }
            catch (e) { if (!alt || ctrl.signal.aborted || noRoom(e.message)) throw e; j.pieces = alt; }
        }
        delete j.step;
        await filePieces(j, work);
        await fsp.rm(work, { recursive: true, force: true });
    } catch (e) {
        delete j.need; needPages.delete(j.id);
        if (!shelf.jobs.includes(j)) return fsp.rm(work, { recursive: true, force: true }); // cancelled
        delete j.step;
        // Kept for a retry: the parts that arrived, not what was unpacked from them.
        for (const f of await fsp.readdir(work, { withFileTypes: true }).catch(() => [])) if (f.isDirectory()) await fsp.rm(path.join(work, f.name), { recursive: true, force: true });
        await fsp.rmdir(work).catch(() => {});
        if (e.gone) dropResult(j);
        fail(j, e.message || 'Download failed');
    }
}

// Every part that is not here yet. Plain files come three at a time; a site with a page or a timer before its files gets
// asked for one at a time, as many allow no more.
async function fetchPieces(j, work, opts, { step, fill, bar }) {
    const all = j.pieces, many = all.length > 1, here = () => all.filter(p => p.file).length;
    for (const p of all) if (!(p.file && exists(p.file))) Object.assign(p, { file: '', size: 0 });
    Object.assign(bar, { n: all.length, at: all.map((p, i) => (p.file ? 1 : many ? 0 : bar.at[i])) });
    const one = async (piece, i) => {
        let why = '', again = true, gone = 0;
        const say = (what, more) => step(what, { n: here() + 1, of: all.length, ...more }, i);
        // One hiccup is no reason to give up a book in many parts: a part gets three goes, unless the site said no.
        for (let go = 0; !piece.file && again && go < (many ? 3 : 1); go++) {
            if (go) { say('wait', { wait: go * 5 }); await pause(go * 5000, null, { signal: opts.signal }); }
            again = false;
            for (const url of orderMirrors(piece.mirrors)) {
                say('open', { host: hostOf(url) });
                try { await fetchPiece(j, piece, url, path.join(work, String(i + 1).padStart(3, '0')), { ...opts, received: share => fill(PREP + (1 - PREP) * Math.min(1, share), i) }, say); break; }
                catch (e) {
                    piece.size = 0;
                    if (opts.signal.aborted || noRoom(e.message)) throw e;
                    why = `${hostOf(url)}: ${reached(e)}`;
                    if (/file is gone/.test(why)) gone++;
                    again ||= !/gone|members|check for people|not a book|too long|private network|answered 4(?!08|29)/.test(why);
                }
            }
        }
        // Gone when every place that had it says so.
        if (!piece.file) throw Object.assign(new Error((many ? `Part ${i + 1} of ${all.length} did not arrive. ` : '') + why), { gone: gone >= piece.mirrors.length });
        fill(1, i);
        save(); announceJobsSoon();
    };
    const todo = [...all.entries()].filter(([, p]) => !p.file);
    let failed = null;
    // One that does not come stops the rest from starting; those under way still arrive, for a retry.
    const lane = async () => { for (let x; !failed && (x = todo.shift());) await one(x[1], x[0]).catch(e => { failed ||= e; }); };
    await Promise.all(Array.from({ length: many && all.every(p => p.mirrors.every(u => plainFile(u, j.kind))) ? 3 : 1 }, lane));
    if (failed) throw failed;
}

const reached = e => (e.cause && e.cause.code ? 'could not be reached' : e.message);
// One part from one mirror into `to` + its extension.
async function fetchPiece(j, piece, url, to, opts, step) {
    const got = await clickThrough(url, { ...opts, want: j.want, press: opts.press || !!j.want, onStep: (what, x) => step(what, what === 'wait' ? { wait: x } : {}) });
    let name = '', type = '', from = to + '.part', ok = false, total = j.pieces.length === 1 ? j.total : 0, idle = null;
    // Ends this mirror's try, not the download. (A file the browser fetches has a limit of its own, in agent.js.)
    const quiet = new AbortController(), signal = AbortSignal.any([opts.signal, quiet.signal]);
    const stall = () => { clearTimeout(idle); idle = setTimeout(() => quiet.abort(new Error('the site stopped sending')), STALL_MS); };
    try {
        step('receive');
        // The amount is the whole book's so far. A size a post gave can be too small, and is dropped then.
        const at = opts.at;
        const meter = size => {
            const now = Date.now();
            piece.size = size;
            j.bytes = j.pieces.reduce((n, p) => n + (p.size || 0), 0);
            if (now - at.time > 400) {
                if (at.time) j.speed = Math.max(0, Math.round((j.bytes - at.size) / (now - at.time) * 1000));
                Object.assign(at, { time: now, size: j.bytes });
            }
            if (j.bytes > j.total) j.total = 0;
            if (total) opts.received(size / total);
            announceJobsSoon();
        };
        if (got.link) {
            const ask = u => { stall(); return fetchPublic(u, { signal, headers: { 'User-Agent': currentUA(), Accept: '*/*', ...got.headers } }); };
            let why = 'the link did not lead to a file';
            const no = e => { if (opts.signal.aborted) throw e; why = reached(e); return null; };
            let res = await ask(got.link).catch(no);
            // A doubled slash in the address (Loyal Books has them) is refused by some servers.
            const tidy = got.link.replace(/([^:/])\/{2,}/g, '$1/');
            if (res && !res.ok && tidy !== got.link) { if (res.body) res.body.cancel().catch(() => {}); res = await ask(tidy).catch(no); }
            if (!res || !res.ok || isPage(res)) {
                if (res && res.body) res.body.cancel().catch(() => {});
                if (res && !res.ok) why = 'the site answered ' + res.status;
                // Some sites only give the file to a browser that presses its link on the page (Faded Page).
                if (j.pieces.length === 1 && !opts.press && j.link) return await fetchPiece(j, piece, j.link, to, { ...opts, press: true }, step);
                throw new Error(why);
            }
            name = filenameFrom(res, res.url || got.link);
            total = sizeSaid(res) || total;
            if (j.pieces.length === 1) j.total = total;
            let size = 0, last = 0;
            await fsp.writeFile(from, (async function* () { for await (const c of res.body) { stall(); size += c.length; if (Date.now() - last > 500) { last = Date.now(); meter(size); } yield c; } })(), { signal });
            clearTimeout(idle);
            type = await typeOf(from, name, j.kind); // its own bytes say what it is
        } else ({ file: from, name, type } = await got.wait(meter));
        if (!type) throw new Error('it sent something that is not a book');
        piece.name = name;
        const file = `${to}.${type}`;
        await place(j, from, file);
        piece.size = (await fsp.stat(file)).size;
        j.bytes = j.pieces.reduce((n, p) => n + (p.size || 0), 0);
        piece.file = file; ok = true;
    } finally {
        clearTimeout(idle);
        if (got.done) await got.done(ok);
        await got.remove();
        await fsp.rm(to + '.part', { force: true });
    }
}

// What a Mac adds to an archive beside every file is no book and no track.
const real = f => !/(^|[\\/])(__MACOSX[\\/]|\._[^\\/]*$)/.test(f);
const extOf = f => path.extname(f).slice(1).toLowerCase();
const formatOrder = format => [PACK_EXT.test(format) ? '' : format, 'epub', 'azw3', 'mobi', 'pdf', ...BOOK_EXT, 'docx', 'doc', 'rtf', 'lit', 'prc', 'chm', 'txt'].filter(Boolean);
// The books among some files, all in the format asked for or else the best there is.
const bestFormat = (files, format) => { const best = formatOrder(format).find(e => files.some(f => extOf(f) === e)); return files.filter(f => extOf(f) === best); };

// The parts that arrived, unpacked where they are archives, onto the shelf: an audiobook as one book, eBooks each as their own.
async function filePieces(j, work) {
    const files = [], packs = j.pieces.filter(p => PACK_EXT.test(extOf(p.file))).length;
    for (const [i, p] of j.pieces.entries()) {
        if (!PACK_EXT.test(extOf(p.file))) { files.push({ file: p.file, p }); continue; }
        const dir = path.join(work, String(i + 1).padStart(3, '0'));
        await fsp.rm(dir, { recursive: true, force: true });
        // A damaged one is no part that arrived: trying again fetches it again.
        const got = await unpackArchive(p.file, dir, { signal: j.ctrl.signal }).catch(async e => { if (/damaged|not a zip/i.test(e.message)) { await fsp.rm(p.file, { force: true }); p.file = ''; } throw e; });
        for (const file of got) files.push({ file, p, dir });
    }
    j.total = 0;
    if (j.kind !== 'audiobook') return fileBooks(j, files);
    if (!files.some(f => AUDIO_EXT.test(f.file))) throw new Error('The archive held no audio');
    j.originalName = j.pieces.length === 1 ? j.pieces[0].name : j.title;
    // What each was called where it came from, for when renaming is off.
    const called = (p, ext) => ownName({ originalName: p.name, title: p.label, ext }, { tidy: false });
    const names = new Map(files.map(({ file, p, dir }) => [file, dir ? path.join(packs > 1 ? called(p, '') : '', path.relative(dir, file)) : called(p, extOf(file))]));
    return fileIt(j, files.map(f => f.file), { srcRoot: work, names });
}

// eBooks that came together ({ file, dir: where it was unpacked, p: the part it was }), each onto the shelf as its own.
// The same book in several formats counts once.
async function fileBooks(j, files, opts) {
    const want = formatOrder(j.format), books = new Map(), are = exts => files.filter(f => real(f.file) && exts.includes(extOf(f.file)));
    // A .txt beside others is a note, not a book.
    for (const f of [are(BOOK_EXT.concat('docx')), are(want.filter(e => e !== 'txt'))].find(l => l.length) || []) {
        let k = f.dir ? path.basename(f.file, path.extname(f.file)).toLowerCase() : f.file, had = books.get(k);
        // "Vol 1/001.cbz" and "Vol 2/001.cbz" are two books, "epub/Dune.epub" and "mobi/Dune.mobi" one.
        if (had && extOf(had.file) === extOf(f.file)) { k = f.file; had = null; }
        if (!had || want.indexOf(extOf(f.file)) < want.indexOf(extOf(had.file))) books.set(k, f);
    }
    // Who wrote the ones that do not say it is looked up for half a minute, not for every book of a big pack.
    const list = [...books.values()], until = Date.now() + 30e3;
    if (!list.length) throw new Error('The archive held no book');
    for (const [i, f] of list.entries()) {
        stopped(j);
        let book = j;
        const name = f.dir ? path.basename(f.file) : f.p.name;
        if (list.length > 1) {
            // A pack: each book says what it is, else its heading in the post does, else its file's name.
            const own = extOf(f.file) === 'epub' ? await epubDetails(f.file) : {};
            const raw = (f.dir ? '' : f.p.label.replace(/^\W*\d{0,3}[.):\s-]+/, '')) || tidyName((name || '').replace(/\.\w+$/, '').replace(/_/g, ' '));
            const t = own.title ? own : splitTitle(raw), title = /\p{L}{2}/u.test(t.title) ? t.title : `${j.title} ${i + 1}`;
            const by = !t.author || t.author.toLowerCase() === j.author.toLowerCase() ? j.author : t.author;
            // Its own copy of the job, the last with the job's id, which takes it off the list. The others' ids are the same after a restart,
            // which then finds what it had half copied. fp: volumes that share a title, or a file name, are not each other.
            book = { ...j, get dropped() { return j.dropped; }, id: i < list.length - 1 ? j.id + i : j.id, title, author: by, fp: `${j.fp}#${i} ${name || ''}` };
        } else if (!j.author && extOf(f.file) === 'epub') j.author = (await epubDetails(f.file)).author || '';
        book.originalName = name;
        await fileIt(book, [f.file], { ...opts, find: Date.now() < until });
    }
}

// ── qBittorrent ──────────────────────────────────────────────────────────────
const qbitSays = e => (e.name === 'TimeoutError' || (e.cause && e.cause.code) ? 'Could not reach qBittorrent' : e.message);
async function addToQbit(j) {
    try {
        qbit.tryAgain();
        // One qBittorrent already has (handed over before a restart, or added by hand) is followed, not added again.
        // One added by hand is the owner's: neither a cancel nor "move" takes it away.
        const had = await qbit.torrentInfo(j.hash);
        // For anyone but the admin so is one fetched for somebody else (theirs is false when this job itself added it).
        j.theirs = !!had && (had.category !== (settings.qbit.category || 'ravebsd') || (j.theirs !== false && !!j.owner && j.owner.type !== 'admin'));
        if (!had) save();
        if (!had) await qbit.addMagnet(j.link);
        if (j.dropped) return letGo(j); // cancelled meanwhile
        j.state = 'downloading'; j.addedToQbit = Date.now();
        save(); announceJobs();
        watchTorrents();
    } catch (e) { fail(j, qbitSays(e)); }
}

// Finished torrents are filed one after another, apart from the watching: the others are followed on during a big copy.
let watching = null, round = false, inLine = Promise.resolve();
function watchTorrents() {
    if (watching) return;
    watching = setInterval(async () => {
        // A round slower than the interval (a slow qBittorrent) is not joined by the next one.
        if (round) return;
        const list = shelf.jobs.filter(j => j.how === 'qbit' && j.state === 'downloading');
        if (!list.length) { clearInterval(watching); watching = null; return; }
        round = true;
        try { for (const j of list) {
            try {
                const t = await qbit.torrentInfo(j.hash);
                if (!shelf.jobs.includes(j) || j.state !== 'downloading') continue; // cancelled or forgotten meanwhile
                delete j.qbitError;
                if (t && /^(error|missingFiles)$/.test(t.state)) j.qbitError = 'qBittorrent stopped this torrent with an error. Look there for the reason.';
                if (!t) { if (Date.now() - (j.addedToQbit || 0) > 120e3) fail(j, 'qBittorrent lost this torrent'); continue; }
                const c = t.cloud, got = Math.min(1, t.progress || 0);
                j.progress = c ? c.progress : got; j.speed = c ? c.speed : t.dlspeed || 0;
                if (c) j.step = { what: 'cloud', pct: Math.round(c.progress * 100) }; else delete j.step;
                j.peers = (t.num_seeds || 0) + (t.num_leechs || 0);
                j.total = [t.size, t.total_size, j.total].find(n => n > 0) || 0; j.bytes = Math.round(j.total * got); j.eta = t.eta;
                if (j.total > roomFor(j)) { await letGo(j); fail(j, `That would go over your space here (${mb(quota())} each)`); continue; }
                if (qbit.isComplete(t)) { j.state = 'renaming'; announceJobs(); inLine = inLine.then(() => finishTorrent(j, t)).catch(e => fail(j, e.message)); }
            } catch (e) { j.qbitError = qbitSays(e); }
        } } finally { round = false; }
        announceJobsSoon();
    }, 3000);
}
// After a restart, torrents carry on: qBittorrent kept going. One caught being handed over is handed over again
// (or found there), and one caught being filed is filed again once the watcher sees it complete.
for (const j of shelf.jobs) if (j.how === 'qbit' && j.state === 'renaming') j.state = 'downloading';
for (const j of shelf.jobs) if (j.how === 'qbit' && j.state === 'queued') addToQbit(j);
if (shelf.jobs.some(j => j.how === 'qbit' && j.state === 'downloading')) watchTorrents();

const NO_BOOK = /\.(mkv|mp4|avi|mov|wmv|webm|exe|msi|iso|dmg|apk|jpe?g|png|gif|webp|nfo|sfv|url|lnk|torrent|zip|rar|7z|r\d\d)$/i;
async function finishTorrent(j, t) {
    const work = workDir(j);
    let src = qbit.mapPath(t.content_path || path.join(t.save_path || '', t.name || ''));
    try {
        stopped(j);
        const st = await fsp.stat(src).catch(() => null);
        if (!st) throw new Error(`RaveBSD cannot see qBittorrent's files at ${src}. Check the folder mapping in the admin panel, under qBittorrent.`);
        // Without a folder of its own a torrent lies among all the others, so only its own files are taken.
        const loose = st.isDirectory() && !!t.save_path && path.resolve(src) === path.resolve(qbit.mapPath(t.save_path));
        let files = !st.isDirectory() ? [src] : loose ? (await qbit.torrentFiles(j.hash)).map(f => path.join(src, f)).filter(exists) : listFiles(src).map(f => f.abs);
        j.originalName = loose ? t.name : path.basename(src);
        // A .txt may be a note about the archive beside it.
        const isBook = f => real(f) && (j.kind === 'audiobook' ? AUDIO_EXT.test(f) : extOf(f) !== 'txt' && formatOrder(j.format).includes(extOf(f)));
        const packs = files.filter(f => real(f) && PACK_EXT.test(extOf(f)));
        let copy = true, root = st.isDirectory() ? src : '';
        if (packs.length && !files.some(isBook)) {
            // Only an archive: what is in it, unpacked beside the shelf, as qBittorrent still shares the archive itself.
            if (files.some(f => /\.part0*[2-9]\d*\.rar$|\.r\d\d$/i.test(f))) throw new Error('This torrent is a .rar in several pieces, which RaveBSD cannot unpack. The files are still in qBittorrent.');
            files = [];
            let room = roomFor(j);
            for (const [i, f] of packs.entries()) {
                const got = await unpackArchive(f, path.join(work, String(i + 1)), { room });
                for (const g of got) room -= (await fsp.stat(g)).size;
                files.push(...got);
            }
            stopped(j);
            copy = false; src = root = work;
        }
        // An ending not known here may still be a book (".cb7"). A film or a picture is none, nor is the note that came with it.
        if (!files.some(isBook)) files = files.filter(f => !NO_BOOK.test(f) && !(files.length > 1 && extOf(f) === 'txt' && fs.statSync(f).size < 10e3));
        if (!files.some(real)) throw new Error(`There was no ${j.kind === 'audiobook' ? 'audio' : 'book'} in this torrent. The files are still in qBittorrent.`);
        const books = j.kind === 'ebook' ? bestFormat(files.filter(real), j.format) : [];
        if (books.length > 1 && extOf(books[0]) !== 'txt') await fileBooks(j, books.map(file => ({ file, dir: src })), { copy });
        else await fileIt(j, files, { copy, srcRoot: root });
        if (settings.qbit.onFinish === 'move') await letGo(j);
    } catch (e) { fail(j, e.message); } finally { await fsp.rm(work, { recursive: true, force: true }).catch(() => {}); clearTemp(); }
}

// ── Renaming and filing ──────────────────────────────────────────────────────
const exists = p => fs.existsSync(p);
// Names being filed right now count as taken, so two downloads of the same book never pick the same one: path -> { fp, size, done }.
const filing = new Map();
const taken = p => filing.has(p) || exists(p);
async function place(j, from, to, copy) {
    await fsp.mkdir(path.dirname(to), { recursive: true });
    if (!copy) try { await fsp.rename(from, to); return; } catch (e) { /* another disk: copy it */ }
    // Under a temporary name until complete, so a copy cut short (a restart) never passes for the book.
    const tmp = path.join(path.dirname(to), j.id + '.incoming');
    try { await fsp.copyFile(from, tmp, fs.constants.COPYFILE_FICLONE); stopped(j); await fsp.rename(tmp, to); } catch (e) { await fsp.rm(tmp, { force: true }); throw e; }
    if (!copy) await fsp.rm(from, { force: true });
}
// Every target must stay inside the shelf folder, whatever the template or the source said.
const inside = (dir, p) => { const r = path.resolve(dir, p); if (r !== dir && !r.startsWith(dir + path.sep)) throw new Error('Bad file name'); return r; };

// What already has the name is this same book: the same result again, or a file of the same size. Another edition or
// translation often gets the same name, and is kept beside it.
const same = (j, size, i) => !!i && ((!!j.fp && i.fp === j.fp) || i.size === size);
const sameBook = (j, at, size) => same(j, size, shelf.items.find(x => !x.removedAt && path.resolve(x.path) === at));
// The download a book came with others in (fileBooks numbers their fp).
const packOf = fp => String(fp || '').replace(/#\d+ .*$/s, '');
// Where a book that belongs at `to` goes with the shelf as it is: there, or beside what has the name already.
function spotFor(j, to, size, used) {
    const dir = dirFor(j.kind), dup = settings.shelves.duplicate, had = j.fp && shelfFps.get(j.fp);
    // The same result again, whatever name it was given then ("Dune (2).epub").
    if (dup === 'skip' && had && had.startsWith(dir + path.sep) && used(had)) return had;
    // A folder of tracks is one book. Another edition in one file goes beside it, or deleting the first would delete both.
    for (let d = path.dirname(to); d.startsWith(dir + path.sep); d = path.dirname(d)) if (shelfPaths.has(d)) to = d + path.extname(to);
    if (!used(to) || (dup === 'skip' && sameBook(j, to, size))) return to;
    // Volumes that came together and share a title do not replace each other, only what each was before.
    if (dup === 'replace' && packOf(j.fp) !== j.fp && shelf.items.some(x => !x.removedAt && x.fp !== j.fp && packOf(x.fp) === packOf(j.fp) && path.resolve(x.path) === to)) return had && had.startsWith(dir + path.sep) && !filing.has(had) ? had : numberedPath(to, used);
    // "Replace it" never replaces a file another download is still writing, nor a folder that holds other books or is not
    // on the shelf. A visitor's download never replaces anything.
    if (dup === 'replace' && !forVisitor(j) && !filing.has(to) && !shelfDirs.has(to) && (shelfPaths.has(to) || !fs.statSync(to, { throwIfNoEntry: false })?.isDirectory())) return to;
    return numberedPath(to, used);
}
// The same before the book is there, from the shelf's list alone (the disk may be slow, and a search shows hundreds).
function willBe(kind, r, direct) {
    const rel = templatePath(kind, bookOf(r, direct)), dir = dirFor(kind);
    if (rel === NAME_UNKNOWN) return rel;
    return path.relative(dir, spotFor({ kind, fp: r.fp || fingerprint(r) }, path.resolve(dir, rel), 0, p => shelfPaths.has(p) || shelfDirs.has(p))) + (rel.endsWith('/') ? '/' : '');
}
// A book without an author, as fileIt will name it. (nameBook is done at once when it may not ask the model.)
const named = r => { if (r.author) return r; const b = { ...r }; nameBook(b).catch(() => {}); return b; };
// Where a book on the shelf is, or '' for one in a folder that is the shelf's no more.
export const placeOf = i => (path.resolve(i.path).startsWith(dirFor(i.kind) + path.sep) ? path.relative(dirFor(i.kind), i.path) + (i.tracks > 1 ? '/' : '') : '');
// What may be read of where it is, when the rest of the server's folders may not: its place on the shelf or, in a folder
// that is the shelf's no more, from the author's folder on.
export const readableAt = i => {
    const at = path.resolve(i.path).lastIndexOf('/' + templatePath(i.kind, bookOf(i, true)).split('/')[0] + '/');
    return placeOf(i) || (at < 0 ? path.basename(i.path) : path.resolve(i.path).slice(at + 1));
};

// Exported for the tests. srcRoot: the folder the files are in. names: what they were called, where that is not their name there.
// find: whether the other libraries may be asked who wrote it.
export async function fileIt(j, files, { copy = false, srcRoot = '', names, find = true } = {}) {
    // Not for visitors' books: they never start the model.
    await nameBook(j, { ask: !forVisitor(j), find: find && !vpnBlocks() }).catch(() => {});
    const dir = dirFor(j.kind), { rename, tidy, duplicate: dup } = settings.shelves;
    files = files.filter(real);
    if (!files.length) throw new Error('There was no book in it');
    // Sizes are read before moving: right after a move some shared folders (Windows, through Docker) do not show the file yet.
    const sizeOf = async f => (await fsp.stat(f)).size;
    const audio = j.kind === 'audiobook' ? files.filter(f => AUDIO_EXT.test(f)).sort((a, b) => a.localeCompare(b, undefined, { numeric: true })) : [];
    const multi = audio.length > 1;
    // One file: the book itself (for torrents and archives, the biggest that is one).
    const pick = multi ? audio[0] : files.length === 1 ? files[0]
        : [audio, j.kind === 'audiobook' ? [] : bestFormat(files, j.format), files].find(l => l.length).sort((a, b) => fs.statSync(b).size - fs.statSync(a).size)[0];
    const ext = !pick.endsWith('.part') && (pick.match(/\.([a-z0-9]{2,5})$/i) || [])[1];
    j.format = (ext || j.format || 'bin').toLowerCase();
    j.tracks = multi ? audio.length : 1;
    let size = 0;
    for (const f of multi ? audio : [pick]) size += await sizeOf(f);

    const rel = filedAs(settings.shelves, j.kind, { ...bookOf(j), ext: j.format, originalName: j.originalName || '' }), home = inside(dir, rel);
    if (!multi && taken(home)) {
        // An earlier try that failed after moving its file (some Windows folders shared into Docker) left it
        // here: the same size, on nobody's shelf and not being filed by another download, so it is shelved as it
        // is rather than skipped. Read first, then checked and shelved with no wait in between.
        const left = await fsp.stat(home).catch(() => ({}));
        if (!shelfPaths.has(home) && !filing.has(home) && left.size === size) return finish(j, { path: home, size, tracks: 1 });
    }
    // The same book being filed by another download this moment: skipped once that one is on the shelf.
    for (let f; dup === 'skip' && same(j, size, f = filing.get(home));) await f.done;
    stopped(j);
    const target = spotFor(j, home, size, taken);
    if (dup === 'skip' && sameBook(j, target, size) && exists(target)) return finish(j, null, SKIPPED, target);
    let filed;
    filing.set(target, { fp: j.fp, size, done: new Promise(ok => { filed = ok; }) });
    // Many tracks are built under a temporary name and renamed when complete, so a folder cut short never passes for the book.
    const building = target + '.incoming';
    try {
        Object.assign(j, { state: 'renaming', progress: 1, at: path.relative(dir, target) + (multi ? '/' : '') });
        save(); announceJobs(); // a restart knows what stands half built
        if (!multi) await place(j, pick, target, copy);
        else {
            // A folder named from the template, tracks numbered in order, cover alongside.
            const paths = trackPaths(settings.shelves.audioTemplate, bookOf(j), { tidy });
            await fsp.rm(building, { recursive: true, force: true });
            for (const [i, f] of audio.entries()) {
                stopped(j);
                const name = rename ? paths.name(i + 1, audio.length, extOf(f)) : (names && names.get(f)) || path.relative(srcRoot, f);
                await place(j, f, numberedPath(inside(building, name), exists), copy);
            }
            const cover = files.find(f => IMAGE_EXT.test(f));
            if (cover) await place(j, cover, path.join(building, 'cover' + path.extname(cover).toLowerCase().replace('jpeg', 'jpg')), copy).catch(() => {});
            else if (/^https?:\/\//.test(j.coverUrl ||= (getResult(j.resultId) || {}).coverUrl || '')) await saveCover(j.coverUrl, path.join(building, 'cover.jpg')).catch(() => {});
            stopped(j);
            if (exists(target)) await fsp.rm(target, { recursive: true, force: true }); // "Replace it"
            await fsp.rename(building, target);
        }
        return finish(j, { path: target, size, tracks: j.tracks });
    } catch (e) {
        if (multi) await fsp.rm(building, { recursive: true, force: true });
        await pruneDirs({ kind: j.kind, path: target });
        throw e;
    } finally { filing.delete(target); filed(); }
}

// The result's cover next to an audiobook's tracks, for players that show folder art. At most 5 MB.
async function saveCover(url, to) {
    const c = await fetchCover(url, 5e6);
    if (c && c.buf.length && !/svg/.test(c.type)) await fsp.writeFile(to, c.buf);
}

// skipped: the path of a book already on disk under the same name (duplicate set to "skip").
function finish(j, filed, note, skipped) {
    // A visitor's job let go of while its files were being placed still lands, but as a visitors' book nobody
    // holds, so tidy() removes it instead of it staying on the shelf with no owner and no quota.
    const guest = !!(j.owner && j.owner.type === 'visitor'), orphan = !!j.dropped && guest;
    shelf.jobs = shelf.jobs.filter(x => x.id !== j.id);
    if (j.part) fs.rm(j.part, { force: true }, clearTemp);
    const owners = j.owners || [];
    let item = null;
    if (filed) {
        item = {
            id: newId(), kind: j.kind, title: j.title, author: j.author, year: j.year, series: j.series, narrator: j.narrator,
            format: j.format, size: filed.size, tracks: filed.tracks, source: j.source, pageUrl: j.pageUrl, coverUrl: j.coverUrl,
            how: j.how, path: filed.path, originalName: j.originalName || '', addedAt: Date.now(), savedAt: 0, removedAt: 0, moved: false,
            fp: j.fp || '', addedBy: j.owner || { type: 'admin' },
            // Fetched for visitors: theirs until it expires, then removed from the server.
            ...(owners.length ? { visitorsOnly: guest, owners: owners.map(id => ({ id, at: Date.now(), savedAt: 0 })) } : {}),
            ...(orphan ? { visitorsOnly: true, owners: [] } : {}),
        };
        // "Replace it": the old row for this file goes, and whoever held it keeps it.
        const old = shelf.items.filter(i => path.resolve(i.path) === path.resolve(filed.path));
        for (const o of old) for (const w of o.owners || []) attach(item, w.id);
        if (old.length) shelf.items = shelf.items.filter(i => !old.includes(i));
        shelf.items.unshift(item);
        if (orphan) setImmediate(() => tidy().catch(() => {}));
        shelfKeys = onShelfKeys();
        countDownload({ kind: j.kind, format: j.format, bytes: filed.size, author: j.author });
    } else if (skipped) {
        // The same book was already on disk: the visitors share that copy.
        const have = shelf.items.find(i => !i.removedAt && path.resolve(i.path) === path.resolve(skipped));
        if (have) share(have, owners, guest);
        if (have && owners.length) { item = have; note = ''; }
    }
    save();
    announceJobs();
    emit('shelf', {});
    emit('done', { jobId: j.id, resultId: j.resultId, clientId: j.clientId, owners, kind: j.kind, title: j.title, shelfId: item ? item.id : '', note: note || '', fileAs: item ? placeOf(item) : '',
        autoSave: !!(item && j.kind === 'ebook' && settings.saving.allow && settings.saving.auto) });
    checkSpace();
}

// ── Shelf actions ────────────────────────────────────────────────────────────
export const getItem = id => shelf.items.find(i => i.id === id);

// The file to send to a device, checked to still be inside a shelf folder.
export function fileFor(item) {
    if (!item || item.removedAt || item.moved) return null;
    const p = path.resolve(item.path);
    const okDir = [dirFor('ebook'), dirFor('audiobook')].some(d => p.startsWith(d + path.sep));
    if (!okDir || !exists(p)) return null;
    return { path: p, isDir: fs.statSync(p).isDirectory() };
}

// Stats count a book's first save (a visitor's: the first save of their copy), not every save after.
export function markSaved(item, me) {
    const o = isVisitor(me) && (item.owners || []).find(x => x.id === me.vid);
    const first = !(o || item).savedAt;
    if (o) o.savedAt = Date.now(); else item.savedAt = Date.now();
    save(); if (first) countSaved(); emit('shelf', {});
}

// Deletes a book's files. Older versions could file one inside another's folder of tracks: that one stays.
async function removeFiles(item) {
    const f = fileFor(item);
    if (!f) return pruneDirs(item);
    const others = shelf.items.filter(i => i !== item && !i.removedAt && path.resolve(i.path).startsWith(f.path + path.sep)).map(i => path.resolve(i.path));
    for (const p of others.length ? listFiles(f.path).map(x => x.abs).filter(p => !others.some(o => p === o || p.startsWith(o + path.sep))) : [f.path]) await fsp.rm(p, { recursive: true, force: true });
    await pruneDirs(item);
}

// Visitors only let go of their own copy (the file goes once nobody holds it). Family users remove what they
// added; admins anything.
export async function deleteItems(ids, me) {
    const gone = []; let kept = null;
    for (const id of ids) {
        const item = getItem(id);
        if (!item || !canSee(me, item)) continue;
        if (isVisitor(me)) {
            item.owners = item.owners.filter(o => o.id !== me.vid);
            if (!item.visitorsOnly || item.owners.length) { save(); emit('shelf', {}); continue; }
        } else if (me && me.role === 'user' && !(item.addedBy && item.addedBy.id === me.user.id)) continue;
        // One that cannot be deleted stays on the list, and does not keep the others.
        try { await removeFiles(item); gone.push(id); } catch (e) { kept = e; console.warn('Could not delete a book: ' + e.message); }
    }
    shelf.items = shelf.items.filter(i => !gone.includes(i.id));
    shelfChanged();
    if (kept && !isVisitor(me)) throw new Error('Not everything could be deleted: RaveBSD may not remove files there. Check who owns the shelf folder on the server.');
    return gone.length;
}
export function forget(id, me) {
    if (isVisitor(me)) {
        const i = getItem(id); if (i && holds(i, me.vid)) i.owners = i.owners.filter(o => o.id !== me.vid);
        const j = shelf.jobs.find(x => x.id === id && (x.owners || []).includes(me.vid));
        // The last visitor to let go of a visitor's job stops it, or it would keep downloading onto the shelf with
        // no owner. One the admin or a family user started keeps going for them.
        if (j) { j.owners = j.owners.filter(v => v !== me.vid); if (!j.owners.length && j.owner && j.owner.type === 'visitor') drop(j).then(pump, () => {}); }
        save(); emit('shelf', {}); announceJobs();
        return;
    }
    const j = shelf.jobs.find(x => x.id === id);
    if (j && !canChange(me, j)) return;
    if (me && me.role === 'user') { const i = getItem(id); if (i && !(i.addedBy && i.addedBy.id === me.user.id)) return; }
    shelf.items = shelf.items.filter(i => i.id !== id);
    if (j) drop(j).then(pump, () => {});
    shelfChanged(); announceJobs();
}

// Removes folders the template made that are now empty (the author folder, for example).
async function pruneDirs(item) {
    let d = path.dirname(path.resolve(item.path));
    const root = dirFor(item.kind);
    while (d.startsWith(root + path.sep)) { try { await fsp.rmdir(d); } catch (e) { break; } d = path.dirname(d); }
}

// Files moved or deleted by another app: mark them "Moved" (or drop them, per the admin panel).
export function checkMoved() {
    let changed = false;
    for (const i of shelf.items) {
        if (i.removedAt) continue;
        const moved = !exists(i.path);
        // Back again (a network disk that was away), or gone with its whole disk, which says nothing about the book.
        if (moved === !!i.moved || (moved && !exists(dirFor(i.kind)))) continue;
        i.moved = moved; changed = true;
    }
    if (changed && !settings.shelves.keepMoved) shelf.items = shelf.items.filter(i => !i.moved);
    if (changed) shelfChanged();
}

// ── Space and tidy-up ────────────────────────────────────────────────────────
// Checking a folder never creates it (the admin panel checks as you type): an unmade folder is measured at its
// nearest existing parent, and counts as writable if that parent is.
export async function freeSpace(dir) {
    try {
        while (!exists(dir) && path.dirname(dir) !== dir) dir = path.dirname(dir);
        const s = await fsp.statfs(dir);
        let writable = true;
        try { await fsp.access(dir, fs.constants.W_OK); } catch (e) { writable = false; }
        return { free: s.bavail * s.bsize, total: s.blocks * s.bsize, writable };
    } catch (e) { return { free: 0, total: 0, writable: false, error: e.code || e.message }; }
}

export const shelfSpace = () => Promise.all([freeSpace(dirFor('ebook')), freeSpace(dirFor('audiobook'))]);

export let lowSpace = false;
export async function checkSpace() {
    try { await measureSpace(); } catch (e) { console.warn('Checking free space failed: ' + e.message); } // called without waiting
}
async function measureSpace() {
    const limit = settings.storage.lowSpaceGB * 1e9;
    const [a, b] = limit ? await shelfSpace() : [{}, {}];
    const low = !!limit && !!((a.total && a.free < limit) || (b.total && b.free < limit));
    if (low && !lowSpace) emit('lowSpace', { free: Math.min(a.free || Infinity, b.free || Infinity), dir: a.free <= b.free ? dirFor('ebook') : dirFor('audiobook') });
    if (low !== lowSpace) { lowSpace = low; emit('status', {}); }
}

// Visitors' copies expire after "keep for" days; a book only visitors held goes from the server with the last.
// "Remove from the server once saved to a device": a day after saving, the server copy goes.
export async function tidy(now = Date.now()) {
    let changed = false;
    const keep = settings.visitors.keepDays * 864e5;
    for (const i of shelf.items) {
        if (!i.owners || !i.owners.length) continue;
        const left = i.owners.filter(o => now - o.at < keep);
        if (left.length !== i.owners.length) { i.owners = left; changed = true; }
    }
    for (const i of shelf.items.filter(x => x.visitorsOnly && !x.owners.length && !x.removedAt)) {
        // Files that cannot be removed now are tried again in an hour, not forgotten on the disk.
        if (!await removeFiles(i).then(() => true, () => false)) continue;
        shelf.items = shelf.items.filter(x => x !== i); changed = true;
    }
    if (settings.storage.removeAfterSaved) for (const i of shelf.items) {
        if (i.visitorsOnly || !i.savedAt || i.removedAt || i.moved || now - i.savedAt < 864e5) continue;
        if (!await removeFiles(i).then(() => true, () => false)) continue;
        i.removedAt = Date.now(); changed = true;
    }
    if (changed) shelfChanged();
}

// A timer's error is logged: thrown or rejected from a timer, it would stop the whole server.
const tidyNow = () => tidy().catch(e => console.warn('Tidying the shelf failed: ' + e.message));
const checkFiles = () => { try { checkMoved(); } catch (e) { console.warn('Checking the shelf files failed: ' + e.message); } checkSpace(); };
setInterval(checkFiles, 60e3).unref();
setInterval(tidyNow, 3600e3).unref();
setTimeout(() => { checkFiles(); tidyNow(); }, 2000).unref();

// What is on the shelf and its size per kind, for the Stats storage card.
export function shelfBytes() {
    const out = { ebook: 0, audiobook: 0, books: 0 };
    for (const i of shelf.items) if (!i.removedAt && !i.moved) { out[i.kind] += i.size || 0; out.books++; }
    return out;
}

// Backup and restore of the shelf list (not the files).
export const shelfBackup = () => JSON.parse(JSON.stringify({ items: shelf.items }));
export function shelfRestore(data) {
    if (!data || !Array.isArray(data.items)) return;
    // A restored list may only point inside the shelf folders, so a crafted backup cannot aim Delete elsewhere.
    const roots = [dirFor('ebook'), dirFor('audiobook')];
    shelf.items = data.items.filter(i => i && typeof i.id === 'string' && typeof i.path === 'string'
        && roots.some(d => path.resolve(i.path).startsWith(d + path.sep)));
    shelfChanged();
}
