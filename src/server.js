// Node entry point. Serves public/ (one page app), the search routes from sources.js, and the app API.
//
//   /health                     Docker healthcheck (always open)
//   /api/session, /api/login, /api/logout, /api/setup   who is signed in, first-run setup
//   /api/settings, /api/status  settings (secrets never returned) and live status for badges
//   /api/downloads, /api/jobs/*, /api/shelf/*, /files/<id>   downloads, the shelf, saving to a device
//   /api/stats, /api/backup, /api/restore, /api/keys, /api/password, /api/creds, /api/qbit/*, /api/vpn/*
//   /events                     server-sent events: jobs, shelf changes, notices
//   /search/*, /resolve, /torrent, /dl/*, /api/v1/search   search (sources.js)
//   /browser/*                  the Verify view (Anna's Archive, Z-Library, WeLib)
// With a password on, everything except /health, the session routes and the page files needs a session
// cookie; /api/v1/search takes an X-API-Key instead.
// Environment: PORT (8080), DATA_DIR (./data), BOOKS_DIR, AUDIOBOOKS_DIR, API_KEY, USER_AGENT_MODE, ZLIB_*, MOBILISM_*.
import http from 'node:http';
import zlib from 'node:zlib';
import net from 'node:net';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pipeline } from 'node:stream';
import core, { setUserAgentMode, setCreds, tryZlibLogin, tryMobilismLogin, fetchCover, annasStatus, zlibStatus, welibStatus, mobilismStatus, MOBILISM_CATEGORIES, guestMobilism, asResults, creds, CHECKS, recheck,
    setResultDecorator, setSourcesOff, setSearchGate, sourceHealth, getResult, putAwayResults, takeBackResults, forgetHealth, withDeadline, SOURCES } from './sources.js';
import { setProfileDir, ensureBrowser, browserAvailable, restartBrowser, closeBrowser, startVerification, verificationFrame, verificationHtml, verificationInput, stopVerification, reloadVerification, browserSandboxed, verifyOwner, verifyWindowOpen } from './browser.js';
import { DATA, settings, saveSettings, patchSettings, badSetting, publicSettings, isPublic, publicForced, accessMode, MODES, statsFor, clearStats, stats, restoreStats } from './config.js';
import * as auth from './auth.js';
import * as jobs from './jobs.js';
import * as qbit from './qbit.js';
import { aiStatus, fetchModel, removeModel, renewModel, switchOff as stopAi } from './ai.js';
import { vpn, checkVpn, switchExit, vpnBlocks, onVpnChange, onNewExit } from './vpn.js';
import { zipFolder, zipSize } from './zip.js';
import { refreshSlum, slumSummary } from './slum.js';
import { v6Groups } from './netguard.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const RENAME_JS = path.join(path.dirname(fileURLToPath(import.meta.url)), 'rename.js');
const PORT = Number(process.env.PORT) || 8080;

let VERSION = '';
try { VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version; } catch (e) { /* no package.json */ }
const BUILD = (process.env.BUILD_ID || '').slice(0, 7);
setProfileDir(DATA);

// ── Wiring settings into the search core ─────────────────────────────────────
const SECRET_FIELDS = { annas: ['cookie', 'ua', 'mirror'], zlib: ['email', 'password', 'domain'], mobilism: ['username', 'password'] };
const ENV_CREDS = {
    zlib: { email: process.env.ZLIB_EMAIL, password: process.env.ZLIB_PASSWORD, domain: process.env.ZLIB_DOMAIN },
    mobilism: { username: process.env.MOBILISM_USER, password: process.env.MOBILISM_PASS },
};
const clean = o => Object.fromEntries(Object.entries(o || {}).filter(([, v]) => typeof v === 'string' && v.trim()).map(([k, v]) => [k, v.trim()]));
const savedCreds = src => ({ ...clean(ENV_CREDS[src]), ...clean(settings.credentials[src]) });
// Mobilism is off, asked without an account (ai.guest) or asked through one. A saved login stays unused while it is asked without.
const mobilismMode = () => (settings.sources.off.includes('mobilism') ? 'off' : settings.ai.guest ? 'guest' : creds.mobilism && creds.mobilism.username && creds.mobilism.password ? 'login' : 'off');
function applyCreds() {
    const out = {};
    for (const src of Object.keys(SECRET_FIELDS)) {
        const c = savedCreds(src);
        if (Object.keys(c).length && !(src === 'mobilism' && settings.ai.guest)) out[src] = c;
    }
    setCreds(out);
    return out;
}
function applySettings() {
    setUserAgentMode(settings.userAgentMode);
    setSourcesOff(settings.sources.off);
    applyCreds();
}
applySettings();
setResultDecorator(jobs.decorateResult);
const withMarks = (me, r) => Object.assign(r, jobs.liveMarks(me, getResult(r.id) || r));
setSearchGate(() => (vpnBlocks() ? 'The VPN tunnel is down, so searching is paused until it is back' : ''));

// ── Libraries ────────────────────────────────────────────────────────────────
// The sources RaveBSD asks itself (the registry in sources.js). kinds says which searches each one answers.
const LIBRARIES = SOURCES.map(({ id, name, kinds, info = '', colour = '' }) => ({ id, name, kinds, info, colour }));
// Their names, for the page's loading bar and "did not answer" line.
const LIBRARY_NAMES = Object.fromEntries(SOURCES.map(s => [s.id, s.name]));

async function libraryStatus() {
    const c = applyCreds();
    const annas = await annasStatus();
    const zlib = zlibStatus(), mob = mobilismStatus();
    const zlibLogin = !!(c.zlib && c.zlib.email && c.zlib.password);
    const mode = mobilismMode(), mobSaved = savedCreds('mobilism');
    const off = new Set(settings.sources.off);
    const waits = { annas: annas.needsVerify, zlibrary: zlib.needsVerify, welib: welibStatus().needsVerify, mobilism: mob.needsVerify };
    const list = LIBRARIES.map(l => {
        const h = sourceHealth[l.id];
        // needsHuman and refused (a login) wait for a person. Everything else gets better, or is left alone, by itself.
        const state = off.has(l.id) || (l.id === 'mobilism' && mode === 'off') ? 'off'
            : waits[l.id] ? 'needsHuman'
            : (l.id === 'zlibrary' && zlibLogin && zlib.error) || (l.id === 'mobilism' && mob.error) ? 'refused'
            : h && h.status !== 'ok' ? (h.status === 'timeout' ? 'slow' : 'error')
            : (l.id === 'zlibrary' && !zlibLogin) || (l.id === 'mobilism' && mode === 'guest') ? 'guest' : 'ok';
        return { ...l, state, ms: h ? h.ms : null };
    });
    return {
        list,
        annas: { needsVerify: annas.needsVerify, browser: annas.browser, cookie: annas.configured, expired: annas.expired, mirror: (c.annas && c.annas.mirror) || '' },
        zlib: { login: zlibLogin, email: (c.zlib && c.zlib.email) || '', error: zlib.error || '', needsVerify: zlib.needsVerify },
        mobilism: { mode, saved: !!(mobSaved.username && mobSaved.password), username: mobSaved.username || '', error: mob.error || '', needsVerify: mob.needsVerify },
        ai: aiStatus(),
    };
}

// "Anyone can pass a library's bot check" (admin panel): the libraries waiting for one, and nothing else about them.
async function checksForAll() {
    if (!settings.visitors.verify) return [];
    const zlib = zlibStatus(), annas = await annasStatus(), off = new Set(settings.sources.off);
    return [['annas', "Anna's Archive", annas.needsVerify], ['zlibrary', 'Z-Library', zlib.needsVerify], ['welib', 'WeLib', welibStatus().needsVerify]]
        .filter(([id, , needs]) => needs && !off.has(id)).map(([id, name]) => ({ id, name, state: 'needsHuman' }));
}

// Everything the nav badges and banners need, in one small object.
// Non-admins get what their page needs and nothing about the server's libraries, folders or network.
async function status(me) {
    if (me && me.role !== 'admin') return {
        version: VERSION, mode: accessMode(), active: jobs.activeCount(me), attention: 0, needs: await checksForAll(), lowSpace: false,
        vpn: { enabled: settings.vpn.enabled, blocking: vpnBlocks() }, passwordOn: auth.passwordOn(), mirrors: slumSummary(),
    };
    const libs = await libraryStatus();
    // Only what a person can do something about, a check or a login that fails: each of those has its own card in the admin
    // panel. A site that is down shows in the list of libraries there and gets better by itself.
    const needs = libs.list.filter(l => l.state === 'needsHuman' || l.state === 'refused');
    return {
        version: VERSION + (BUILD ? ' (' + BUILD + ')' : ''), mode: accessMode(),
        active: jobs.activeCount(me),
        attention: needs.length + (settings.vpn.enabled && settings.vpn.tellOnDrop && vpn.up === false ? 1 : 0),
        needs: needs.map(l => ({ id: l.id, name: l.name, state: l.state })),
        lowSpace: jobs.lowSpace,
        vpn: { enabled: settings.vpn.enabled, ...vpn, blocking: vpnBlocks() },
        passwordOn: auth.passwordOn(),
        mirrors: slumSummary(),
    };
}

// ── HTTP helpers ─────────────────────────────────────────────────────────────
const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.png': 'image/png', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.json': 'application/json', '.txt': 'text/plain; charset=utf-8' };
const SECURITY = { 'X-Robots-Tag': 'noindex, nofollow', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY' };
const SEARCH = /^\/(search|resolve|dl|torrent)(\/|$)|^\/api\/v1\//;
const isStaticPage = (p, req) => (req.method === 'GET' || req.method === 'HEAD') && !SEARCH.test(p) && !p.startsWith('/api/') && !p.startsWith('/files/') && !p.startsWith('/browser/') && p !== '/events' && p !== '/cover';
// What visitors and family users may reach. Everything else (settings changes, logins to libraries, folders,
// qBittorrent, VPN, backups, the server's browser, Z-Library's own download route) is for admins.
const OPEN = [
    [/^\/api\/(settings|status)$/, 'GET'], [/^\/api\/downloads$/, 'POST'], [/^\/api\/jobs\/[a-f0-9]+$/, 'DELETE'],
    [/^\/api\/jobs\/[a-f0-9]+\/retry$/, 'POST'], [/^\/api\/shelf$/, 'GET'], [/^\/api\/shelf\/delete$/, 'POST'],
    [/^\/api\/shelf\/[a-f0-9]+\/forget$/, 'POST'], [/^\/api\/me\/password$/, 'POST'], [/^\/api\/logout$/, 'POST'],
    [/^\/events$/, 'GET'], [/^\/files\/[a-f0-9]+$/, 'GET'], [/^\/files\/[a-f0-9]+$/, 'HEAD'], [/^\/cover$/, 'GET'],
    [/^\/search\/[a-z]+$/, 'GET'], [/^\/resolve$/, 'GET'], [/^\/torrent$/, 'GET'],
];
// Before setup whoever is here is the admin, so only what the setup page calls answers. An upgraded 1.x
// install's logins, backups and libraries stay out of reach until "Let's go".
const SETUP_OPEN = [[/^\/api\/settings$/, 'GET'], [/^\/api\/folders$/, 'POST'], [/^\/api\/qbit\/test$/, 'POST']];
// Scripts on other websites may call /api/v1 with a key.
const API_CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type, X-API-Key', 'Access-Control-Allow-Methods': 'GET, OPTIONS' };

// CSP: a second wall behind esc(). Were a title from a book site ever put into a page as it is, no script in it would run:
// only the page's own files may, and the handlers written in them (a cover's onerror), known by their hash.
const handlers = new Set();
// Changes whenever the page's own files do. An open page compares it as it reconnects, and loads itself anew.
const PAGE = (() => {
    const h = crypto.createHash('sha1'), dir = new URL('../public/', import.meta.url);
    for (const f of fs.readdirSync(dir, { recursive: true }).sort()) if (/\.(js|css|html)$/.test(f)) {
        const code = fs.readFileSync(new URL(f, dir));
        h.update(f).update(code);
        for (const [, js] of code.toString().matchAll(/<[^<>]*? on[a-z]+="([^"$]+)"/g)) handlers.add(js);
    }
    h.update(fs.readFileSync(RENAME_JS));
    return h.digest('base64url').slice(0, 12);
})();
const PAGE_CSP = `default-src 'self'; script-src 'self' 'unsafe-hashes' ${[...handlers].map(js => `'sha256-${crypto.createHash('sha256').update(js).digest('base64')}'`).join(' ')}; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; media-src data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`;
function serveStatic(urlPath, res, req) {
    if (urlPath === '/js/rename.js') return sendFile(RENAME_JS, res, req);
    let rel = decodeURIComponent(urlPath).replace(/^\/+/, '');
    // Page routes (/shelf, /settings, ...) all load the one page; it reads the address itself.
    if (!rel || !path.extname(rel)) rel = 'index.html';
    const file = path.resolve(ROOT, rel);
    if (!file.startsWith(ROOT + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404, SECURITY).end('Not found'); return; }
    sendFile(file, res, req);
}
// Page files are small: kept in memory with an ETag and a gzipped copy. Code and pages are revalidated on each
// load (cheap 304s, so updates show at once); fonts and images are cached for a week.
const fileCache = new Map();
function sendFile(file, res, req) {
    const st = fs.statSync(file);
    let hit = fileCache.get(file);
    if (!hit || hit.mtime !== st.mtimeMs) {
        const buf = fs.readFileSync(file);
        const type = TYPES[path.extname(file)] || 'application/octet-stream';
        const text = /^(text|application\/json)|javascript|svg/.test(type);
        hit = { mtime: st.mtimeMs, buf, gz: text && buf.length > 1024 ? zlib.gzipSync(buf) : null, type,
            etag: '"' + crypto.createHash('sha1').update(buf).digest('base64url').slice(0, 20) + '"' };
        fileCache.set(file, hit);
    }
    const long = /\.(woff2|png|jpe?g|svg|ico)$/.test(file);
    const headers = { 'Content-Type': hit.type, ETag: hit.etag, 'Cache-Control': long ? 'public, max-age=604800' : 'no-cache', Vary: 'Accept-Encoding', ...SECURITY, 'Content-Security-Policy': PAGE_CSP };
    if (req && req.headers['if-none-match'] === hit.etag) { res.writeHead(304, headers).end(); return; }
    const gzip = hit.gz && req && /\bgzip\b/.test(req.headers['accept-encoding'] || '');
    res.writeHead(200, { ...headers, ...(gzip ? { 'Content-Encoding': 'gzip' } : {}), 'Content-Length': (gzip ? hit.gz : hit.buf).length });
    res.end(gzip ? hit.gz : hit.buf);
}
const body = (req, max = 65536) => new Promise((resolve, reject) => {
    let b = '';
    req.setEncoding('utf8'); // a character split between two chunks stays whole
    // Past the limit the rest is read and dropped, so the sender gets to see the answer.
    req.on('data', c => { if (b.length > max) return; b += c; if (b.length > max) reject(new Error('too big')); });
    req.on('end', () => resolve(b));
    req.on('error', reject);
});
const json = async (req, max) => {
    const o = JSON.parse((await body(req, max)) || '{}');
    if (!o || typeof o !== 'object') throw new SyntaxError('not an object');
    return o;
};
const send = (res, code, obj, headers = {}) => {
    const body = JSON.stringify(obj);
    const gzip = body.length > 2048 && res.req && /\bgzip\b/.test(res.req.headers['accept-encoding'] || '');
    res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', Vary: 'Accept-Encoding', ...SECURITY, ...headers, ...(gzip ? { 'Content-Encoding': 'gzip' } : {}) }).end(gzip ? zlib.gzipSync(body) : body);
};
// Behind a reverse proxy every client shares the proxy's address; TRUST_PROXY=1 reads the client's from X-Forwarded-For.
// The last entry is the one the proxy added; earlier ones come from the client and can say anything.
// An IPv6 connection has a whole /64 of addresses to pick from, which count as one, or limits per address would limit nobody.
const ipOf = req => {
    const ip = (process.env.TRUST_PROXY === '1' && String(req.headers['x-forwarded-for'] || '').split(',').pop().trim()) || req.socket.remoteAddress || '';
    return net.isIPv6(ip) && !ip.startsWith('::') ? v6Groups(ip).slice(0, 4).map(g => g.toString(16)).join(':') + '::/64' : ip;
};
// Counts per key in a sliding window; true once the key went over its allowance.
const windows = new Map();
// Per visitor address and 5 minutes, beside the 30 searches.
// A download may look its author up in every library (nameBook), as a search does.
const VISITOR_FETCHES = new Map([['/resolve', 1500], ['/cover', 3000], ['/torrent', 30], ['/api/downloads', 30]]);
function limited(key, max, ms) {
    const now = Date.now(), w = windows.get(key);
    if (!w || w.until < now) { if (windows.size > 20000) for (const [k, v] of windows) if (v.until < now) windows.delete(k); windows.set(key, { n: 1, until: now + ms }); return false; }
    return ++w.n > max;
}
// DNS rebinding: a website points its own name at this server's address, and the browser then treats it as the
// same site. Where nobody signs in (private mode without a password, or before setup) only names a person would
// use here count: IP addresses, localhost, one-word and local names, and ALLOWED_HOSTS.
function hostTrusted(req) {
    const h = String(req.headers.host || '').toLowerCase().replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
    if (!h || net.isIP(h) || h === 'localhost' || !h.includes('.')) return true;
    if (/\.(local|lan|home|home\.arpa|internal|localdomain|localhost|ts\.net)$/.test(h)) return true;
    return String(process.env.ALLOWED_HOSTS || '').toLowerCase().split(',').map(x => x.trim()).includes(h);
}
const secure = req => req.headers['x-forwarded-proto'] === 'https';
const fail = (res, e, code = 400) => send(res, code, { error: (e && e.message) || String(e) });

// ── Server-sent events ───────────────────────────────────────────────────────
// Each open page gets the events meant for it: its own jobs and finished downloads (visitors), and server
// warnings only for admins.
const clients = new Map(); // response -> { me, req }
const EVENTS_WAITING_MAX = 1e6;
// A page keeps its stream only while it is still the same person: a removed account, a new password, "sign out
// everywhere", an expired session or a mode change ends it, and the page reconnects as whoever it is now.
const sameAs = (req, me) => { const now = auth.who(req); return now.role === me.role && (now.user || {}).id === (me.user || {}).id && (now.vid || '') === (me.vid || ''); };
function dropStale() { for (const [c, { me, req }] of clients) if (!sameAs(req, me)) { clients.delete(c); c.end(); } }
jobs.events.on('event', ev => {
    for (const [c, { me }] of clients) {
        let out = ev;
        if (ev.type === 'jobs') out = { type: 'jobs', jobs: jobsFor(me), active: jobs.activeCount(me) };
        else if (me.role === 'visitor' && (ev.type === 'done' || ev.type === 'failed') && !(ev.owners || []).includes(me.vid)) continue;
        else if (me.role !== 'admin' && (ev.type === 'lowSpace' || ev.type === 'need')) continue;
        const { owners, ...rest } = out.job ? { ...out, job: viewJob(out.job, me) } : out;
        // A page that stopped reading (a phone asleep, a dead connection) is let go rather than its events piling up here.
        // It reconnects and gets the whole list again.
        if (c.writableLength > EVENTS_WAITING_MAX) { clients.delete(c); c.destroy(); continue; }
        c.write(`data: ${JSON.stringify(rest)}\n\n`);
    }
});
// Downloads queued while the tunnel was down start once it is back.
onNewExit(forgetHealth);
onVpnChange(v => { jobs.events.emit('event', { type: 'vpn', up: v.up }); jobs.pump(); });
// An event and not a comment, so the page can tell a quiet stream from a dead one.
setInterval(() => { dropStale(); for (const c of clients.keys()) c.write('data: {"type":"ping"}\n\n'); }, 25e3).unref();

// What a non-admin's page may know of the settings: how searching and saving behave, never folders,
// addresses, logins or keys.
function viewSettings(me) {
    const all = publicSettings();
    // Setup only needs the folders, templates and qBittorrent's address.
    if (!settings.setupDone) {
        const { ebookDir, audioDir, ebookTemplate, audioTemplate } = all.shelves;
        return { access: { mode: all.access.mode, publicForced: all.access.publicForced }, shelves: { ebookDir, audioDir, ebookTemplate, audioTemplate }, qbit: { url: all.qbit.url } };
    }
    if (me.role === 'admin') return { ...all, libraries: LIBRARY_NAMES, mobilismCategories: MOBILISM_CATEGORIES, mobilismLogin: !!(creds.mobilism && creds.mobilism.username && creds.mobilism.password) };
    const { ebookTemplate, audioTemplate, rename, tidy } = all.shelves;
    return {
        access: { mode: all.access.mode }, searching: all.searching, saving: all.saving, notify: all.notify, justLinks: all.justLinks,
        visitors: all.visitors, qbit: { enabled: all.qbit.enabled, directSlots: all.qbit.directSlots }, sources: { slum: all.sources.slum },
        system: { badges: all.system.badges }, vpn: { enabled: all.vpn.enabled, tellOnDrop: all.vpn.tellOnDrop }, storage: { lowSpaceGB: all.storage.lowSpaceGB },
        shelves: { ebookTemplate, audioTemplate, rename, tidy }, libraries: LIBRARY_NAMES,
    };
}
// Family users see who added a book; visitors never see account names.
const viewOwner = (o, me) => (me.role === 'visitor' ? { type: o.type } : { type: o.type, name: o.name || '' });
// A download as a non-admin sees it: a reason it failed that names a folder on the server is for the admin.
function viewJob(j, me) {
    if (me.role === 'admin') return j;
    return { ...j, ...(j.owner ? { owner: viewOwner(j.owner, me) } : {}), ...(/(^|[\s'"(])(\/|[a-z]:\\)[^\s/]/i.test(j.error || '') ? { error: 'The server could not file it. The admin can see why.' } : {}) };
}
const jobsFor = me => jobs.listJobs(me).map(j => viewJob(j, me));
// A shelf item as a non-admin sees it: its place inside the shelf, not on the disk.
function viewItem(i, me) {
    const { owners, fp, ...rest } = i;
    const out = { ...rest, fileAs: jobs.readableAt(i) };
    if (me.role !== 'admin') {
        out.path = out.fileAs.replace(/\/$/, '');
        if (out.addedBy) out.addedBy = viewOwner(out.addedBy, me);
        if (me.role === 'visitor') { const o = (owners || []).find(x => x.id === me.vid); out.savedAt = o ? o.savedAt : 0; out.heldSince = o ? o.at : 0; }
    }
    return out;
}

// ── Routes ───────────────────────────────────────────────────────────────────
async function api(req, res, url, me) {
    const p = url.pathname, m = req.method;
    let mm;

    if (p === '/api/settings') {
        if (m === 'POST') {
            const b = await json(req), bad = badSetting(b);
            if (bad) return fail(res, bad);
            const changed = patchSettings(b);
            applySettings();
            if (changed.some(c => c.startsWith('qbit.'))) qbit.forgetSession();
            // More slots, or the VPN no longer holding them back, start waiting downloads now.
            if (changed.includes('qbit.directSlots') || changed.some(c => c.startsWith('vpn.'))) jobs.pump();
            if (changed.includes('statsEnabled') && !settings.statsEnabled) clearStats(); // "deletes what was counted"
            if (changed.includes('ai.enabled') || changed.includes('ai.model')) { stopAi(); if (settings.ai.enabled && aiStatus().state !== 'noEngine') fetchModel(); }
            if (changed.includes('vpn.enabled') && settings.vpn.enabled) checkVpn();
            if (changed.includes('sources.slum') && settings.sources.slum) await refreshSlum();
            if (changed.some(c => c === 'storage.lowSpaceGB' || c.endsWith('Dir'))) await jobs.checkSpace();
        }
        return send(res, 200, viewSettings(me));
    }
    if (p === '/api/status') return send(res, 200, await status(me));
    if (p === '/api/libraries') return send(res, 200, await libraryStatus());
    if (p === '/api/slum' && m === 'POST') { await refreshSlum(); return send(res, 200, slumSummary()); }

    // Private mode's single login ("Ask for a password"). The other modes manage accounts below.
    if (p === '/api/password' && m === 'POST') {
        const b = await json(req);
        if (b.on === false && accessMode() !== 'private') return fail(res, 'Public and friends and family modes need an admin account');
        if (b.on === false) { auth.clearPassword(); return send(res, 200, { ok: true }, { 'Set-Cookie': auth.clearCookie() }); }
        try { const u = auth.setPassword(b.username, b.password, me.user); return send(res, 200, { ok: true }, { 'Set-Cookie': auth.sessionCookie(u, secure(req)) }); }
        catch (e) { return fail(res, e); }
    }
    if (p === '/api/mode' && m === 'POST') {
        const b = await json(req);
        if (publicForced()) return fail(res, 'PUBLIC_INSTANCE=1 is set on the server, so it stays public');
        if (!MODES.includes(b.mode)) return fail(res, 'Unknown mode');
        if (b.mode !== 'private' && !auth.hasAdmin()) return fail(res, 'Make an admin account first');
        settings.access.mode = b.mode; saveSettings();
        return send(res, 200, viewSettings(me));
    }
    if (p === '/api/users' && m === 'POST') {
        const b = await json(req);
        try { auth.addUser(b.username, b.password, b.role); return send(res, 200, viewSettings(me)); } catch (e) { return fail(res, e); }
    }
    if ((mm = p.match(/^\/api\/users\/([a-z0-9]+)$/)) && m === 'DELETE') {
        try { auth.removeUser(mm[1]); return send(res, 200, viewSettings(me)); } catch (e) { return fail(res, e); }
    }
    if ((mm = p.match(/^\/api\/users\/([a-z0-9]+)\/password$/)) && m === 'POST') {
        const b = await json(req);
        // An admin's own: this browser carries on, as with "Your password".
        try { const u = auth.setUserPassword(mm[1], b.password); return send(res, 200, viewSettings(me), me.user && me.user.id === u.id ? { 'Set-Cookie': auth.sessionCookie(u, secure(req)) } : {}); } catch (e) { return fail(res, e); }
    }
    // Anyone with an account changes their own password; their other sessions end, this one carries on.
    if (p === '/api/me/password' && m === 'POST') {
        if (!me.user) return fail(res, 'Sign in first', 401);
        const b = await json(req), key = 'me|' + me.user.id;
        // Limited like signing in: a session somebody left open must not be a way to find out the password.
        if (!auth.loginAllowed(key)) return fail(res, 'Too many tries. Wait a few minutes.', 429);
        auth.noteFailedLogin(key);
        if (!(await auth.checkLogin(me.user.username, b.current))) return fail(res, 'The current password is not right', 403);
        auth.loginWorked(key);
        try { const u = auth.setUserPassword(me.user.id, b.password); return send(res, 200, { ok: true }, { 'Set-Cookie': auth.sessionCookie(u, secure(req)) }); }
        catch (e) { return fail(res, e); }
    }
    // Admins only (not in OPEN). This browser gets a fresh session so the admin who asked stays signed in.
    if (p === '/api/sessions/end' && m === 'POST') {
        auth.signOutEverywhere();
        const u = me.user && settings.secrets.users.find(x => x.id === me.user.id);
        return send(res, 200, { ok: true }, u ? { 'Set-Cookie': auth.sessionCookie(u, secure(req)) } : {});
    }
    if (p === '/api/keys' && m === 'POST' && isPublic()) return fail(res, 'API keys are off on a public instance', 403);
    if (p === '/api/keys' && m === 'POST') { const b = await json(req); return send(res, 200, auth.makeApiKey(b.label)); }
    if (p.startsWith('/api/keys/') && m === 'DELETE') { auth.revokeApiKey(p.slice(10)); return send(res, 200, { ok: true }); }

    // Per-source logins. Blank fields keep their stored value, null removes the login.
    if (p === '/api/creds' && m === 'POST') {
        const b = await json(req);
        for (const src of Object.keys(SECRET_FIELDS)) {
            if (!(src in b)) continue;
            // Mobilism's login is there to be used; without one it is asked as a guest.
            if (src === 'mobilism') { settings.ai.guest = b[src] === null; settings.sources.off = settings.sources.off.filter(id => id !== src); }
            if (b[src] === null) { delete settings.credentials[src]; continue; }
            const next = { ...(settings.credentials[src] || {}) };
            for (const f of SECRET_FIELDS[src]) if (typeof b[src][f] === 'string' && b[src][f].trim()) next[f] = b[src][f].trim().slice(0, 8000);
            settings.credentials[src] = next;
        }
        saveSettings(); applySettings();
        const silent = (!!b.zlib && !(await tryZlibLogin()) && !zlibStatus().error) || (!!b.mobilism && (await tryMobilismLogin()) === undefined);
        return send(res, 200, { ...await libraryStatus(), silent });
    }

    if (p === '/api/folders' && m === 'POST') {
        const b = await json(req);
        const out = {};
        for (const k of ['ebookDir', 'audioDir']) out[k] = await jobs.freeSpace(path.resolve(String(b[k] || settings.shelves[k])));
        return send(res, 200, out);
    }

    if (p === '/api/qbit/test' && m === 'POST') {
        const b = await json(req);
        // Setup tests the values it was given without saving them; an empty body tests the saved ones.
        // The saved login is only sent to the saved address.
        let over = null;
        if (b && typeof b === 'object' && Object.keys(b).length) {
            const q = settings.qbit, str = v => (typeof v === 'string' ? v.trim() : '');
            const url = str(b.url) || q.url, same = url === q.url;
            over = { url, username: str(b.username) || (same ? q.username : ''), password: str(b.password) || (same ? q.password : '') };
        }
        try { return send(res, 200, { ok: true, ...(await qbit.testConnection(over)) }); }
        catch (e) { return send(res, 200, { ok: false, error: e.cause || e.name === 'TimeoutError' ? 'Could not reach it' : e.message }); }
    }
    if (p === '/api/vpn/check' && m === 'POST') return send(res, 200, await checkVpn());
    if (p === '/api/vpn/switch' && m === 'POST') { try { return send(res, 200, await switchExit()); } catch (e) { return fail(res, e, 502); } }

    // Admins only: Mobilism without an account, one category at a time.
    if (p === '/api/sites/search' && m === 'POST') {
        const b = await json(req), mode = b.mode === 'audiobooks' ? 'audiobooks' : 'ebooks', q = String(b.q || '').trim().slice(0, 300);
        if (!q) return fail(res, 'Type something to search for');
        if (vpnBlocks()) return fail(res, 'The VPN tunnel is down, so searching is paused until it is back');
        try {
            if (mobilismMode() !== 'guest') return fail(res, 'Looking Mobilism up without an account is switched off');
            const forum = mode === 'audiobooks' ? 124 : MOBILISM_CATEGORIES[b.mobilism] ? Number(b.mobilism) : 1293;
            return send(res, 200, { results: asResults(await guestMobilism(q, forum), mode).map(r => withMarks(me, r)) });
        } catch (e) { return fail(res, e, 502); }
    }
    if (p === '/api/ai' && m === 'POST') {
        const b = await json(req);
        if (b.action === 'fetch') fetchModel(); else if (b.action === 'remove') removeModel();
        return send(res, 200, aiStatus());
    }
    if (p === '/api/downloads' && m === 'POST') {
        const b = await json(req);
        try { return send(res, 200, viewJob(await jobs.startDownload(String(b.resultId || ''), b.clientId, me), me)); } catch (e) { return fail(res, e); }
    }
    if ((mm = p.match(/^\/api\/jobs\/([a-f0-9]+)$/)) && m === 'DELETE') { await jobs.cancel(mm[1], me); return send(res, 200, { ok: true }); }
    if ((mm = p.match(/^\/api\/jobs\/([a-f0-9]+)\/retry$/)) && m === 'POST') { try { return send(res, 200, viewJob(jobs.retry(mm[1], me), me)); } catch (e) { return fail(res, e); } }

    if (p === '/api/shelf') {
        jobs.checkMoved();
        const items = jobs.listShelf(me).map(i => {
            const f = jobs.fileFor(i);
            return { ...viewItem(i, me), available: !!f, saveSize: f && f.isDir ? zipSize(f.path, path.basename(f.path)) : i.size };
        });
        // Visitors see their own room; everyone else the disk's.
        if (me.role === 'visitor') return send(res, 200, { items, jobs: jobsFor(me), mine: { used: jobs.visitorUsage(me.vid), quota: settings.visitors.quotaMB * 1e6, keepDays: settings.visitors.keepDays } });
        const [e, a] = await jobs.shelfSpace();
        return send(res, 200, { items, jobs: jobsFor(me), space: { ebook: e, audiobook: a }, lowSpace: me.role === 'admin' && jobs.lowSpace });
    }
    if (p === '/api/shelf/delete' && m === 'POST') { const b = await json(req); return send(res, 200, { deleted: await jobs.deleteItems([].concat(b.ids || []).map(String), me) }); }
    if ((mm = p.match(/^\/api\/shelf\/([a-f0-9]+)\/forget$/)) && m === 'POST') { jobs.forget(mm[1], me); return send(res, 200, { ok: true }); }

    if (p === '/api/stats') {
        if (m === 'DELETE') { clearStats(); return send(res, 200, { ok: true }); }
        const period = ['all', 'year', '30d'].includes(url.searchParams.get('period')) ? url.searchParams.get('period') : 'all';
        const [e, a] = await jobs.shelfSpace();
        return send(res, 200, { enabled: settings.statsEnabled, period, ...statsFor(period), shelf: jobs.shelfBytes(), disk: e.total >= a.total ? e : a, sameDisk: e.total === a.total && Math.abs(e.free - a.free) < 1e9 });
    }

    if (p === '/api/backup' && m === 'GET') {
        const data = { app: 'RaveBSD', version: VERSION, at: new Date().toISOString(), settings, stats, shelf: jobs.shelfBackup() };
        // It holds every secret: never kept by a browser or proxy cache.
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Content-Disposition': `attachment; filename="ravebsd-backup-${new Date().toISOString().slice(0, 10)}.json"`, ...SECURITY });
        return res.end(JSON.stringify(data, null, 1));
    }
    if (p === '/api/restore' && m === 'POST') {
        const b = await json(req, 20e6);
        if (b.app !== 'RaveBSD' || !b.settings) return fail(res, 'That is not a RaveBSD backup');
        const { secrets, credentials, ...rest } = b.settings;
        // The shelf list is checked against the folders as they were before this restore, so a backup cannot
        // point the shelf (and so downloads and deletes) at a folder of its own choosing.
        const listed = b.shelf && Array.isArray(b.shelf.items) ? b.shelf.items.length : 0;
        jobs.shelfRestore(b.shelf);
        const left = listed && listed - jobs.listShelf(me).length;
        patchSettings(rest);
        if (credentials && typeof credentials === 'object') settings.credentials = credentials;
        const accounts = settings.secrets.users;
        if (secrets && typeof secrets === 'object') auth.restoreSecrets(secrets);
        // The access mode is not a plain setting (patchSettings skips it). Public and family need an admin.
        const mode = rest.access && rest.access.mode;
        if (!publicForced() && MODES.includes(mode) && (mode === 'private' || auth.hasAdmin())) settings.access.mode = mode;
        // Nobody could sign in to run it otherwise: the accounts from before stay.
        if (accessMode() !== 'private' && !auth.hasAdmin()) settings.secrets.users = accounts;
        settings.setupDone = true;
        saveSettings(); applySettings();
        restoreStats(b.stats);
        return send(res, 200, { ok: true, left });
    }

    if (p === '/api/update') {
        const num = (a, b) => a.localeCompare(b, undefined, { numeric: true });
        try {
            const gh = async p => { const r = await fetch('https://api.github.com/repos/IdleEndeavor/RaveBSD/' + p, { headers: { Accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(8000) }); return r.ok ? r.json() : null; };
            // No releases yet (404): the highest version tag says it instead.
            let tag = String(((await gh('releases/latest')) || {}).tag_name || '');
            if (!tag) tag = ((await gh('tags')) || []).map(t => String(t.name || '')).filter(n => /^v?\d+(\.\d+)*$/.test(n)).sort((a, b) => num(b.replace(/^v/, ''), a.replace(/^v/, '')))[0] || '';
            const latest = tag.replace(/^v/, '');
            if (!latest) return send(res, 200, { current: VERSION, error: 'Could not tell which version is the latest' });
            return send(res, 200, { current: VERSION, latest, newer: latest !== VERSION && num(latest, VERSION) > 0 });
        } catch (e) { return send(res, 200, { current: VERSION, error: 'Could not reach GitHub' }); }
    }
    if (p === '/api/connection') {
        const t0 = Date.now();
        try { await fetch('https://www.gutenberg.org/robots.txt', { method: 'HEAD', signal: AbortSignal.timeout(6000) }); return send(res, 200, { online: true, ms: Date.now() - t0 }); }
        catch (e) { return send(res, 200, { online: false }); }
    }
    if (p === '/api/browser' && m === 'GET') return send(res, 200, { ready: await browserAvailable(), sandboxed: browserSandboxed() });
    if (p === '/api/browser/restart' && m === 'POST') return send(res, 200, { ready: await restartBrowser() });

    return send(res, 404, { error: 'Unknown endpoint' });
}

// A download held up by a site's check ("job:<id>"): the same window, on the page the download is waiting on.
const jobCheck = id => ({ url: () => '', state: () => (jobs.needs(id) ? 'captcha' : 'solved'), passed: () => {} });
let checkSite = CHECKS.annas; // what the one verification view shows
// Admins always. Anyone else only with "Anyone can pass a library's bot check" on (the gate in the request
// handler), only while a library waits for one, and only in the window they opened, which shows nothing but the check.
const VERIFY_MAX_MS_OTHERS = 3 * 60e3;
async function browserRoutes(req, res, url, me) {
    const admin = me.role === 'admin';
    const who = admin ? 'admin' : me.vid ? 'v:' + me.vid : me.user ? 'u:' + me.user.id : 'ip:' + me.ip;
    const mine = admin || verifyOwner() === who;
    if (url.pathname === '/browser/verify' && req.method === 'POST') {
        if (!admin && limited(`v|${me.ip}`, 15, 600e3)) return fail(res, 'That is a lot of tries. Wait a few minutes.', 429);
        let b = {}; try { b = await json(req); } catch (e) { /* default */ }
        if (b.action === 'reload') return send(res, 200, { ok: mine && await reloadVerification() });
        if (b.action === 'stop') {
            if (!mine) return send(res, 200, { ok: true, solved: false });
            // The page the person sees is past the check: that settles it. Asking the site once more could only go wrong.
            const site = checkSite, id = Object.keys(CHECKS).find(k => CHECKS[k] === site);
            const seen = verifyWindowOpen() && site.state(await verificationHtml()) === 'solved';
            if (seen) site.passed();
            stopVerification();
            const solved = seen || (id ? await recheck(site) : site.state('') === 'solved');
            // Its last search failed on the check, which no longer counts. Other open pages hear of it too.
            if (solved && id) { delete sourceHealth[id]; jobs.events.emit('event', { type: 'status' }); }
            return send(res, 200, { ok: true, solved });
        }
        if (admin && /^job:[a-f0-9]+$/.test(b.site || '')) {
            const id = b.site.slice(4), out = await jobs.showNeed(id);
            if (out.ok) checkSite = jobCheck(id);
            return send(res, out.ok ? 200 : 409, out);
        }
        const site = Object.hasOwn(CHECKS, b.site) ? b.site : 'annas';
        if (!admin) {
            if (verifyWindowOpen() && !mine) return send(res, 409, { ok: false, reason: 'Someone else is passing this check right now. Try again in a few minutes.' });
            if (!(await checksForAll()).some(l => l.id === site)) return send(res, 409, { ok: false, reason: 'That library does not need a check right now.' });
        }
        // Joining an open window keeps the site it was opened for.
        if (!verifyWindowOpen()) checkSite = CHECKS[site];
        const out = await startVerification(await checkSite.url(), { phone: !!b.phone, owner: who, ...(admin ? {} : { maxMs: VERIFY_MAX_MS_OTHERS }) });
        return send(res, out.ok ? 200 : 409, out);
    }
    if (url.pathname === '/browser/frame') {
        const f = mine && await verificationFrame({ full: url.searchParams.get('full') === '1', clipOnly: !admin });
        if (!f) { res.writeHead(404).end(); return; }
        const state = checkSite.state(await verificationHtml());
        if (!f.img) { res.writeHead(204, { 'Cache-Control': 'no-store', 'X-Check-State': state }).end(); return; }
        const a = f.area;
        res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store', 'X-Check-State': state, 'X-Area': `${a.x},${a.y},${a.width},${a.height}` }).end(f.img);
        return;
    }
    if (url.pathname === '/browser/input' && req.method === 'POST') {
        let ok = false;
        try { for (const ev of mine ? [].concat(await json(req)).slice(0, 100) : []) ok = await verificationInput(ev || {}, { limited: !admin }); } catch (e) { /* bad json */ }
        res.writeHead(ok ? 200 : 400).end();
        return;
    }
    res.writeHead(404).end();
}

// Covers are fetched by the server and passed on, so the page can read their colours and the sites never
// see who is browsing. Only result or shelf ids come in, never a URL. Kept in memory, a few hundred at most.
const covers = new Map();
let coverBytes = 0;
const COVER_BYTES_MAX = 40e6;
async function sendCover(res, url, me) {
    const id = url.searchParams.get('id') || '', sid = url.searchParams.get('shelf') || '';
    const item = sid && jobs.getItem(sid);
    if (item && !jobs.canSee(me, item)) { res.writeHead(404).end(); return; }
    const src = sid ? (item || {}).coverUrl : (getResult(id) || {}).coverUrl;
    if (!src || !/^https?:\/\//i.test(src)) { res.writeHead(404).end(); return; }
    let hit = covers.get(src);
    if (!hit) {
        try {
            hit = await fetchCover(src, 3e6) || { missing: true };
            if (hit.buf && !hit.buf.length) { res.writeHead(404, { 'Cache-Control': 'private, max-age=600' }).end(); return; } // it may be there in a while
        } catch (e) { res.writeHead(404, { 'Cache-Control': 'no-store' }).end(); return; } // slow just now is not the same as no cover
        covers.set(src, hit);
        coverBytes += hit.buf ? hit.buf.length : 0;
        // Oldest first, until under the size limit (about 40 MB) and 300 covers.
        while (covers.size > 300 || coverBytes > COVER_BYTES_MAX) {
            const [k, v] = covers.entries().next().value;
            covers.delete(k); coverBytes -= v.buf ? v.buf.length : 0;
        }
    }
    // Kept by the browser too, so a redrawn list does not ask again for covers that are not there.
    if (hit.missing) { res.writeHead(404, { 'Cache-Control': 'private, max-age=3600' }).end(); return; }
    // OpenStax's covers are SVG, which could hold a script if somebody opened one as a page.
    res.writeHead(200, { 'Content-Type': hit.type, 'Cache-Control': 'private, max-age=3600', ...SECURITY, 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox" }).end(hit.buf);
}

// Sends a shelf item to the device: the file itself, or a zip for an audiobook folder.
function sendShelfFile(req, res, id, url, me) {
    if (!settings.saving.allow) return fail(res, 'Saving to devices is switched off in the admin panel', 403);
    const item = jobs.getItem(id);
    if (item && !jobs.canSee(me, item)) return fail(res, 'That file is not on the server any more', 404);
    const f = jobs.fileFor(item);
    if (!f) return fail(res, 'That file is not on the server any more', 404);
    const base = path.basename(f.path);
    const name = f.isDir ? base + '.zip' : base;
    const disp = `attachment; filename="${name.replace(/[^\x20-\x7e]|"/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name)}`;
    // Asking about a file (HEAD) is not saving it.
    const done = () => { if (req.method !== 'HEAD' && (!res.destroyed || res.writableFinished)) jobs.markSaved(item, me); };
    if (f.isDir) {
        res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': zipSize(f.path, base), 'Content-Disposition': disp, ...SECURITY });
        zipFolder(f.path, res, base).then(() => { res.end(); done(); }, () => res.destroy());
        return;
    }
    const size = fs.statSync(f.path).size;
    // Ranges let a phone resume a big download instead of starting over.
    const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    if (m && (m[1] || m[2])) {
        let start = m[1] ? +m[1] : Math.max(0, size - +m[2]), end = m[1] && m[2] ? Math.min(+m[2], size - 1) : size - 1;
        if (start >= size || start > end) { res.writeHead(416, { 'Content-Range': `bytes */${size}`, ...SECURITY }).end(); return; }
        res.writeHead(206, { 'Content-Type': 'application/octet-stream', 'Content-Length': end - start + 1, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Accept-Ranges': 'bytes', 'Content-Disposition': disp, ...SECURITY });
        // pipeline: a file removed or unreadable mid-send ends this answer, not the server.
        pipeline(fs.createReadStream(f.path, { start, end }).on('end', () => { if (end === size - 1) done(); }), res, () => {});
        return;
    }
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': size, 'Accept-Ranges': 'bytes', 'Content-Disposition': disp, ...SECURITY });
    pipeline(fs.createReadStream(f.path).on('end', done), res, () => {});
}

// Without a password, the only thing stopping another website from changing settings or deleting books is
// that browsers say where a request comes from. Anything that changes something must come from this page.
function crossSite(req) {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return false;
    const site = req.headers['sec-fetch-site'];
    if (site && site !== 'same-origin' && site !== 'none') return true;
    const origin = req.headers.origin;
    if (!origin) return false;
    let host; try { host = new URL(origin).host; } catch (e) { return true; }
    const own = [req.headers.host, process.env.TRUST_PROXY === '1' && req.headers['x-forwarded-host']].filter(Boolean).map(h => String(h).split(',')[0].trim());
    return !own.includes(host);
}

const server = http.createServer(async (req, res) => {
    try {
        // Inside the try: "GET //" is not an address, and an error out here would stop the whole server.
        const url = new URL(req.url, 'http://localhost');
        const p = url.pathname;
        if (p === '/health') { res.writeHead(200).end('ok'); return; }
        if (crossSite(req)) return fail(res, 'Requests from other sites are not allowed', 403);

        const me = auth.who(req);
        if (me.role === 'visitor') me.ip = ipOf(req);
        if (me.role === 'admin' && !me.user && !hostTrusted(req) && !isStaticPage(p, req))
            return fail(res, `RaveBSD only answers to "${String(req.headers.host).replace(/:\d+$/, '')}" once a password is on. Open it by its IP address or local name, or add the name to ALLOWED_HOSTS.`, 403);
        // Who is here, and is setup done. Always open so the page can show setup or the sign-in box.
        // A visitor on a public instance gets their id here, on their first visit.
        if (p === '/api/session') {
            const headers = {};
            // At most 10 new visitor ids per address an hour, so a fresh cookie is not a fresh space allowance.
            if (me.role === 'visitor' && !me.vid && limited(`id|${me.ip}`, 10, 3600e3)) return fail(res, 'Too many new visits from this address. Try again later.', 429);
            if (me.role === 'visitor' && !me.vid) headers['Set-Cookie'] = auth.newVisitorCookie(secure(req)).cookie;
            return send(res, 200, { setupDone: settings.setupDone, mode: accessMode(), role: me.role, signedIn: me.role !== 'none',
                passwordOn: auth.passwordOn(), username: me.user ? me.user.username : '' }, headers);
        }
        if (p === '/api/login' && req.method === 'POST') {
            const ip = ipOf(req);
            const b = await json(req);
            const who = ip + '|' + String(b.username || '').trim().toLowerCase();
            if (!auth.loginAllowed(who) || !auth.loginAllowed('ip|' + ip, 30)) return fail(res, 'Too many tries. Wait a few minutes.', 429);
            // Counted before the password is checked, which takes a moment: tries sent all at once would each find the limit not reached.
            auth.noteFailedLogin(who); auth.noteFailedLogin('ip|' + ip);
            const u = await auth.checkLogin(b.username, b.password);
            if (!u) return fail(res, 'That username and password do not match', 401);
            auth.loginWorked(who); auth.loginWorked('ip|' + ip);
            if (u.role !== 'admin' && accessMode() !== 'family') return fail(res, 'That account is for friends and family mode, which is off right now', 403);
            return send(res, 200, { ok: true }, { 'Set-Cookie': auth.sessionCookie(u, secure(req)) });
        }
        if (p === '/api/logout' && req.method === 'POST') return send(res, 200, { ok: true }, { 'Set-Cookie': auth.clearCookie() });

        // First run: only possible while setup has not been done, so nobody can redo it later to take over.
        if (p === '/api/setup' && req.method === 'POST') {
            const b = await json(req);
            // After the body has arrived, which can take as long as the sender likes.
            if (settings.setupDone) return fail(res, 'Setup is already done', 409);
            const headers = {};
            const mode = publicForced() ? 'public' : MODES.includes(b.mode) ? b.mode : 'private';
            const admin = b.admin || (b.password && b.password.on ? b.password : null);
            if (mode !== 'private' && !admin) return fail(res, 'This mode needs an admin account');
            const bad = badSetting(b);
            if (bad) return fail(res, bad);
            if (admin) {
                try { headers['Set-Cookie'] = auth.sessionCookie(auth.setPassword(admin.username, admin.password), secure(req)); } catch (e) { return fail(res, e); }
            } else auth.clearPassword();
            patchSettings({ shelves: b.shelves || {}, qbit: b.qbit || {} });
            settings.access.mode = mode;
            settings.setupDone = true;
            saveSettings(); applySettings();
            dropStale();
            return send(res, 200, { ok: true }, headers);
        }
        if (!settings.setupDone && !isStaticPage(p, req) && !SETUP_OPEN.some(([re, meth]) => re.test(p) && meth === req.method)) return fail(res, 'Finish setting up RaveBSD first', 403);

        if (p.startsWith('/api/v1/')) {
            if (isPublic()) return fail(res, 'The API is off on a public instance', 404);
            // The browser's check before a script on another website sends its key.
            if (req.method === 'OPTIONS') { res.writeHead(204, { ...API_CORS, ...SECURITY }).end(); return; }
            // A key is needed whenever keys are in use, unless someone is signed in. Private mode without a
            // password makes everyone an admin, so the role alone does not say a key was given.
            if (auth.apiNeedsKey() && !me.user && !auth.apiKeyOk(req)) return send(res, 401, { error: 'Missing or invalid X-API-Key' }, API_CORS);
        }
        if (isStaticPage(p, req)) { serveStatic(p, res, req); return; }
        if (!p.startsWith('/api/v1/') && me.role === 'none') return fail(res, 'Sign in first', 401);
        if (me.role !== 'admin' && !p.startsWith('/api/v1/') && !(p.startsWith('/browser/') && settings.visitors.verify) && !OPEN.some(([re, meth]) => re.test(p) && (!meth || meth === req.method))) return fail(res, 'Only an admin can do that', 403);

        // Visitors share the server's libraries and its address's standing with them: 30 searches per 5 minutes each.
        if (me.role === 'visitor' && p.startsWith('/search/') && limited(`s|${me.ip}`, 30, 300e3)) return fail(res, 'That is a lot of searching. Wait a few minutes.', 429);
        // Links, covers and torrent files are fetched from other websites too. A results page asks for one link and
        // one cover per result (at most 80 covers ahead), so these sit far above what browsing results needs.
        if (me.role === 'visitor' && VISITOR_FETCHES.has(p) && limited(`${p}|${me.ip}`, VISITOR_FETCHES.get(p), 300e3)) return fail(res, 'That is a lot of requests. Wait a few minutes.', 429);
        if ((p === '/events' && req.method !== 'GET') || (p.startsWith('/files/') && req.method !== 'GET' && req.method !== 'HEAD')) return fail(res, 'Wrong method', 405);
        if (p === '/events') {
            if (me.role === 'visitor' && [...clients.values()].filter(c => c.me.vid === me.vid).length >= 4) return fail(res, 'Too many open pages', 429);
            res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no', ...SECURITY });
            res.write(`data: ${JSON.stringify({ type: 'hello', page: PAGE, jobs: jobsFor(me), active: jobs.activeCount(me) })}\n\n`);
            clients.set(res, { me, req });
            req.on('close', () => clients.delete(res));
            return;
        }
        if (p.startsWith('/files/')) return sendShelfFile(req, res, p.slice(7), url, me);
        if (p === '/cover') return sendCover(res, url, me);
        if (p.startsWith('/browser/')) return browserRoutes(req, res, url, me);
        if (p.startsWith('/api/') && !p.startsWith('/api/v1/')) {
            // Changes to accounts, sessions or the mode come through here; open pages catch up at once, even when
            // the change failed halfway (a restore).
            try { await api(req, res, url, me); } finally { if (req.method !== 'GET') dropStale(); }
            return;
        }

        if (p !== '/search/all' || me.role !== 'admin' || mobilismMode() !== 'guest') url.searchParams.delete('guest');
        // Visitors never have posts read in the server's browser (Mobilism), nor start the model.
        if (me.role === 'visitor') url.searchParams.set('visitor', '1'); else url.searchParams.delete('visitor');
        if (p === '/search/all' && me.role !== 'visitor' && aiStatus().state === 'ready') url.searchParams.set('ai', '1'); else url.searchParams.delete('ai');
        const r = await core.fetch(new Request(url, { method: req.method, headers: req.headers }));
        // Other websites may read the scripting API (/api/v1) when they send a valid key, never the page's own search
        // routes. Without a key (private mode with no password needs none) its answers carry this server's shelf
        // marks, so they stay unreadable to other websites the owner happens to visit.
        const hdrs = Object.fromEntries(r.headers);
        if (!p.startsWith('/api/v1/') || !auth.apiKeyOk(req)) for (const k of Object.keys(hdrs)) if (k.startsWith('access-control-')) delete hdrs[k];
        // Each library that answers sends the whole list again, so a search is about ten times smaller zipped. Every line
        // leaves at once (SYNC_FLUSH).
        const gzip = !!r.body && /json/.test(hdrs['content-type'] || '') && p !== '/resolve' && /\bgzip\b/.test(req.headers['accept-encoding'] || '');
        res.writeHead(r.status, { ...hdrs, ...SECURITY, Vary: 'Accept-Encoding', ...(gzip ? { 'Content-Encoding': 'gzip' } : {}) });
        if (!r.body) { res.end(); return; }
        // Streamed so the progress events of /search/all?stream=1 reach the page as they happen. Answers are cached
        // for 10 minutes and for everyone, so "On the shelf" (a visitor's own), running downloads and file names
        // are put right on the way out. Files (/torrent) pass through untouched.
        if (!/json/.test(hdrs['content-type'] || '')) { for await (const chunk of r.body) res.write(chunk); res.end(); return; }
        const fix = line => {
            if (!line.trim()) return line;
            try {
                const o = JSON.parse(line);
                const mark = x => { if (x && x.id) withMarks(me, x); };
                for (const list of [o.results, o.final && o.final.results]) if (Array.isArray(list)) list.forEach(mark);
                if (p === '/resolve') mark(o);
                return JSON.stringify(o);
            } catch (e) { return line; }
        };
        const out = gzip ? zlib.createGzip({ flush: zlib.constants.Z_SYNC_FLUSH }) : res;
        if (gzip) pipeline(out, res, () => {});
        let buf = '';
        const dec = new TextDecoder(); // a character split between two chunks stays whole
        for await (const chunk of r.body) {
            buf += dec.decode(chunk, { stream: true });
            let i;
            while ((i = buf.indexOf('\n')) >= 0) { out.write(fix(buf.slice(0, i)) + '\n'); buf = buf.slice(i + 1); }
        }
        buf += dec.decode();
        if (buf) out.write(fix(buf));
        out.end();
    } catch (e) {
        if (!res.headersSent) fail(res, e.message === 'too big' ? 'Too much data' : e instanceof SyntaxError ? 'Bad JSON' : e, e.message === 'too big' ? 413 : 400);
        else res.end();
    }
});

server.on('error', e => {
    if (e.code === 'EADDRINUSE') console.error(`Port ${PORT} is already in use. Start RaveBSD with a free port, for example: PORT=${PORT + 1} npm start (with Docker, set PORT in .env).`);
    else console.error(e.message);
    process.exit(1);
});

const RESULTS = path.join(DATA, 'results.json');
takeBackResults(RESULTS);
server.listen(PORT, () => {
    console.log(`RaveBSD ${VERSION} listening on :${PORT}`);
    ensureBrowser().catch(() => {});
    if (settings.vpn.enabled) checkVpn().then(renewModel); else { jobs.pump(); renewModel(); } // downloads a restart cut short
    refreshSlum();
    try { fs.mkdirSync(DATA, { recursive: true }); fs.accessSync(DATA, fs.constants.W_OK); }
    catch (e) { console.warn(`WARNING: ${DATA} is not writable, so settings and the shelf will not be saved. Fix the folder's owner (see README).`); }
});

for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, async () => {
    try { putAwayResults(RESULTS); } catch (e) { /* a read-only folder: an open page has to search again */ }
    await withDeadline(closeBrowser(), 5000);
    process.exit(0);
});
