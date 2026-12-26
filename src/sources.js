// RaveBSD search core. Runs on plain Node and is called by src/server.js.
//
// What is in this file, top to bottom:
//   helpers         fetch with a timeout, mirror ranking, result scoring
//   sources         one section each (LibGen, Anna's Archive, ...) with a searchX() and often a resolveX()
//   merge and rank  combines every source's results into one list
//   runFullSearch   runs all sources at once and reports progress
//   router          the HTTP routes (the default export)
//
// HTTP routes:
//   /search/<source>?q=&mode=ebooks|audiobooks   one source
//   /search/all?q=&mode=...                      every source, merged and ranked (stream=1 for live progress)
//   /api/v1/search                               same as /search/all, with an optional X-API-Key
//   /resolve?id=                                 find the direct download link for one result
//   /dl/zlib?id=&hash=                           redirect to a Z-Library file (counts toward the account's daily limit)
//   /torrent?id=                                 the .torrent file for a resolved magnet result, from public torrent caches
//
// Adding a source:
//   1. Write searchX(query, mode) that returns an array of results. Use get() for requests, and catch
//      errors and return [] so one broken site never breaks a search.
//   2. A result has: title, author, year, format, filesize (bytes), language, source (display name),
//      downloadUrl, coverUrl. Optional: directUrl (a real file link), pageUrl (the source's own page, when
//      downloadUrl is the file itself), magnet, infoHash, md5.
//   3. Add one entry to SOURCES (see "Source registry"): its search, and resolve/resolveOne if its real file
//      links need another request. Searches, counts, /search/<id>, /resolve, the admin panel and the page's
//      labels all read it. Add a test for any parsing you wrote.
// Search results never leave this server as links to fetch: downloads go by result id (src/jobs.js).

import { browserGet, browserDownload, browserFetch, browserAvailable, verifyWindowOpen } from './browser.js';
import { slumOrder } from './slum.js';
import { assertPublicUrl } from './netguard.js';
import fs from 'node:fs';

const CORS = {
    'Access-Control-Allow-Origin':  '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    // X-API-Key is a non-simple header, so cross-origin callers need it allowed for the preflight.
    'Access-Control-Allow-Headers': 'Content-Type, X-API-Key',
    'Content-Type':                 'application/json',
    // nosniff blocks a JSON response ever being reinterpreted as HTML/script.
    // no-referrer keeps query text out of any Referer header.
    'X-Content-Type-Options':       'nosniff',
    'Referrer-Policy':              'no-referrer',
};

// ── API key ─────────────────────────────────────────────────────────────────
// Constant-time compare for the optional API key.
function timingSafeEqual(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
    let diff = 0;
    for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
    return diff === 0;
}

// Optional. When API_KEY is set, /api/v1/search requires it as X-API-Key.
const apiKeyOk = (request, env) => !env.API_KEY || timingSafeEqual(request.headers.get('X-API-Key') || '', env.API_KEY);

// Cover images and links scraped from other sites are only used if they are http(s) URLs.
// Otherwise a listing could point a cover at an attacker's host and track the person searching.
function isHttpUrl(u) {
    return typeof u === 'string' && /^https?:\/\//i.test(u);
}

// Mirror lists. Domains change often, so these are fixed lists that rankMirrors() reorders by health.
// Last checked 2026-10-02: every LibGen mirror answered. annas-archive.li is a parked page and the other
// Anna's mirrors show a bot check (see searchAnnas).
const LIBGEN_MIRRORS = ['https://libgen.li', 'https://libgen.bz', 'https://libgen.gl', 'https://libgen.la', 'https://libgen.vg'];
const ANNAS_MIRRORS  = ['https://annas-archive.gl', 'https://annas-archive.pk', 'https://annas-archive.gd'];

// Remembers which hosts have been failing. After 3 failures in a row a host is skipped for 5 minutes.
// avgMs is a running average of response time, so faster hosts are tried first.
const hostHealth = new Map(); // host -> { fails, coolUntil, avgMs }
const HOST_COOLDOWN_MS = 5 * 60 * 1000;
function noteHost(host, ok, ms, reason) {
    const h = hostHealth.get(host) || { fails: 0, coolUntil: 0, avgMs: null };
    if (ok) { h.fails = 0; h.avgMs = h.avgMs == null ? ms : h.avgMs * 0.7 + ms * 0.3; }
    else {
        if (reason) h.lastFailure = reason; // shown by mirrorDebug()
        if (++h.fails >= 3) { h.coolUntil = Date.now() + HOST_COOLDOWN_MS; h.fails = 0; }
    }
    hostHealth.set(host, h);
}

// Takes a mirror list and returns it best first: hosts on cooldown are dropped, hosts with known fast
// responses go first, and ties keep the list order. Never returns an empty list.
export function rankMirrors(staticList, health, now = Date.now()) {
    const ok = staticList
        .map((u, i) => ({ host: u.replace(/^https:\/\//, ''), i }))
        .filter(({ host }) => { const h = health.get(host); return !(h && h.coolUntil > now); });
    if (!ok.length) return staticList.slice();
    ok.sort((a, b) => {
        const la = (health.get(a.host) || {}).avgMs, lb = (health.get(b.host) || {}).avgMs;
        if ((la == null) !== (lb == null)) return la == null ? 1 : -1;
        if (la != null && la !== lb) return la - lb;
        return a.i - b.i;
    });
    return ok.map(({ host }) => 'https://' + host);
}

// SLUM's live status sets the starting order (working mirrors first), then this server's own experience
// with each host (failures, speed) has the last word.
async function orderedMirrors(service, staticList) {
    return rankMirrors(slumOrder(service, staticList), hostHealth);
}

// Asks mirrors for the same page, `hedge` at a time, best first, and returns the first good response.
// validate(text) returns true (good), 'challenged' (a bot check page, not an outage) or false.
// Slower requests are not cancelled, they just time out. Resolves { mirror, text }, or
// { mirror: null, challengedAll } when none worked.
export function fetchFirstValid(mirrors, buildUrl, validate, { ms = 7000, hedge = 2, headers = {} } = {}) {
    const attempt = async m => {
        const t0 = Date.now(), host = m.replace(/^https:\/\//, '');
        try {
            const res = await get(buildUrl(m), ms, headers);
            const text = await res.text();
            const v = validate(text, res);
            if (v === true) noteHost(host, true, Date.now() - t0);
            else if (v !== 'challenged') noteHost(host, false, 0, `HTTP ${res.status}, ${text.length} bytes: ${text.slice(0, 120).replace(/\s+/g, ' ')}`);
            return { v, text };
        } catch (e) { noteHost(host, false, 0, `${e && e.name || 'error'} after ${Date.now() - t0}ms: ${String(e && e.message || e).slice(0, 80)}`); return { v: false }; }
    };
    return new Promise(resolve => {
        let next = 0, active = 0, tried = 0, challenged = 0, done = false;
        const launch = () => {
            if (next >= mirrors.length) return false;
            const m = mirrors[next++];
            active++; tried++;
            attempt(m).then(r => {
                active--;
                if (done) return;
                if (r.v === true) { done = true; return resolve({ mirror: m, text: r.text }); }
                if (r.v === 'challenged') challenged++;
                if (!launch() && active === 0) { done = true; resolve({ mirror: null, challengedAll: tried > 0 && challenged === tried }); }
            });
            return true;
        };
        if (!mirrors.length) return resolve({ mirror: null, challengedAll: false });
        for (let i = 0; i < hedge && launch(); i++);
    });
}

export function mirrorDebug() {
    return {
        health: Object.fromEntries(hostHealth),
        annasBlockedUntil: annasBlockedUntil ? new Date(annasBlockedUntil).toISOString() : null,
    };
}

const FORMAT_SCORE = {
    epub: 40, mobi: 30, fb2: 25, azw3: 25,
    djvu: 15, pdf: 10, cbz: 5, cbr: 5,
    doc: 2, docx: 2, txt: 1,
    m4b: 35, mp3: 20, m4a: 20, flac: 15, aac: 15,
};

// ── Helpers ────────────────────────────────────────────────────────────────

const ok  = d    => new Response(JSON.stringify(d), { headers: CORS });
const err = (m,s)=> new Response(JSON.stringify({ error: m, results: [] }), { status: s||500, headers: CORS });

// Browser User-Agent by default, because many sources refuse unknown ones. USER_AGENT_MODE=rave (or the
// setting on the Backend page) switches every request to an honest RaveBSD identifier.
export const BROWSER_UA = 'Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0';
export const RAVE_UA = 'RaveBSD/2.1 (+https://github.com/IdleEndeavor/RaveBSD)';
let uaMode = 'browser';
export const setUserAgentMode = m => { uaMode = m === 'rave' ? 'rave' : 'browser'; };
export const currentUA = () => (uaMode === 'rave' ? RAVE_UA : BROWSER_UA);

// Per-source access the user supplies in settings or env: { annas: {cookie, ua, mirror},
// zlib: {email, password, domain}, mobilism: {username, password} }. Only ever sent to that source.
export const creds = {};
export const setCreds = c => { for (const k of Object.keys(creds)) delete creds[k]; Object.assign(creds, c || {}); };

export async function get(url, ms = 7000, extra = {}, init = {}) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), ms);
    try {
        const r = await fetch(url, {
            signal: ctrl.signal,
            headers: {
                'User-Agent': currentUA(),
                'Accept': 'text/html,application/xhtml+xml,*/*;q=0.9',
                'Accept-Language': 'en-US,en;q=0.5',
                ...extra,
            },
            ...init,
        });
        // Keep the timer running while the body is read. Clearing it at the headers let a mirror that sends
        // its body slowly hang text()/json() forever.
        ['text', 'json', 'arrayBuffer'].forEach(m => {
            const orig = r[m].bind(r);
            r[m] = () => orig().finally(() => clearTimeout(t));
        });
        return r;
    } catch(e) { clearTimeout(t); throw e; }
}

// Resolves to fallback if p hasn't settled in ms, so one slow source drops
// out of a merged result instead of holding up the rest.
export const withDeadline = (p, ms, fallback) =>
    Promise.race([p, new Promise(r => setTimeout(() => r(fallback), ms))]);

// Cache in front of expensive routes. produce() returns [response, cacheable]. Failed or empty results are
// never cached, so a temporary outage does not stick. edgeGet/edgePut use the caches.default shim that
// src/server.js defines.
const edgeCache = () => (typeof caches !== 'undefined' ? caches.default : null);

async function edgeGet(keyUrl) {
    const cache = edgeCache();
    if (!cache) return null;
    try { return (await cache.match(new Request(keyUrl))) || null; } catch (e) { return null; }
}

function edgePut(keyUrl, ctx, ttlSec, res) {
    const cache = edgeCache();
    if (!cache) return;
    const copy = new Response(res.clone().body, { headers: res.headers });
    copy.headers.set('Cache-Control', 'public, max-age=' + ttlSec);
    ctx.waitUntil(cache.put(new Request(keyUrl), copy).catch(() => {}));
}

export async function withEdgeCache(keyUrl, ctx, ttlSec, produce) {
    const hit = await edgeGet(keyUrl);
    if (hit) return hit;
    const [res, cacheable] = await produce();
    // cacheable can be a number: a shorter lifetime in seconds for a weaker result
    if (cacheable) edgePut(keyUrl, ctx, typeof cacheable === 'number' ? cacheable : ttlSec, res);
    return res;
}

// A code point from a numeric entity, or nothing for one that is not a character (out of range, or half a pair).
const entity = cp => (cp > 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff) ? String.fromCodePoint(cp) : '');
export function strip(s) {
    return (s || '')
        .replace(/<[^>]+>/g, '')
        .replace(/&amp;/g,  '&')
        .replace(/&lt;/g,   '<')
        .replace(/&gt;/g,   '>')
        .replace(/&#39;/g,  "'")
        .replace(/&quot;/g, '"')
        .replace(/&nbsp;/g, ' ')
        .replace(/&#(\d{1,8});/g, (_, n) => entity(+n))
        .replace(/&#x([0-9a-f]{1,6});/gi, (_, h) => entity(parseInt(h, 16)))
        .replace(/\s+/g, ' ')
        .trim();
}

// Turns a number and unit (KB, MB, GB, or k, m, g) into bytes. LibGen, Anna's and AudiobookBay each write
// the unit a little differently. Unknown units are treated as KB.
export function parseFilesizeBytes(numStr, unitStr) {
    const n = parseFloat(numStr);
    const u = (unitStr || '').trim().toLowerCase().charAt(0);
    return u === 'g' ? n * 1e9 : u === 'm' ? n * 1e6 : n * 1e3;
}

// LibGen's title cell packs the series, edition, ISBNs, a format badge and (for comics) image sizes into one
// <td>. This pulls the ISBN out (it is shown in the description line), drops the badge and size noise,
// splits the rest on <br> and removes repeats (the series and the title often say the same thing).
// title="..." attributes are stripped first because they can contain a literal "<br>".
function parseLibgenTitleCell(titleCell) {
    let isbn = '';
    const isbnMatch = titleCell.match(/<font color="green">\s*([^<]+)<\/font>/i);
    if (isbnMatch) isbn = isbnMatch[1].split(';')[0].trim();

    const cleaned = titleCell
        .replace(/\stitle="[^"]*"/gi, '')
        .replace(/<nobr>[\s\S]*?<\/nobr>/gi, '')
        .replace(/<font size=1[^>]*>[\s\S]*?<\/font>/gi, '')
        .replace(/<font color="green">[\s\S]*?<\/font>/gi, '');

    const segments = [];
    cleaned.split(/<br\s*\/?>/i).forEach(seg => {
        const t = strip(seg);
        if (!t) return;
        const lower = t.toLowerCase();
        for (let j = segments.length - 1; j >= 0; j--) {
            const kLower = segments[j].toLowerCase();
            if (lower.includes(kLower))      segments.splice(j, 1); // seg supersedes a shorter kept one
            else if (kLower.includes(lower)) return;                // seg is redundant, skip it
        }
        segments.push(t);
    });

    return { title: segments.join(' · '), isbn };
}

// Lowercase, punctuation stripped, spaces collapsed, so "Hollywood, Ending"
// and "hollywood ending" compare equal.
const normText = t => (t || '').toLowerCase().replace(/[^\p{L}\p{M}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();

// How well a result matches the search, from 0 to 1: the share of the search's meaningful words found in
// the title, author or series. Small words ("the", "for", "is") don't count, accents are ignored and a plural
// matches its singular, so "the word for world is forest" needs word, world and forest.
const STOP = new Set('a an and the of for to in on at by with from is are was be or as it its his her de la le les el los las del der die das und et y du des un une'.split(' '));
// Only the accents of Latin, Greek and Cyrillic letters go: other scripts' marks (Japanese dakuten, Devanagari
// vowel signs) change the word.
const fold = t => normText(String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').normalize('NFC'));
const stem = w => (w.length > 3 ? w.replace(/(?:es|s)$/, '') : w);
function queryWords(q) {
    const all = fold(q).split(' ').filter(w => w.length > 1 || /\d/.test(w));
    const key = all.filter(w => !STOP.has(w));
    return (key.length ? key : all).map(stem);
}
export function relevance(r, q) {
    const words = queryWords(q);
    if (!words.length) return 1;
    const hay = new Set(fold([r.title, r.author, r.series].filter(Boolean).join(' ')).split(' ').map(stem));
    return words.filter(w => hay.has(w)).length / words.length;
}
// 3: every meaningful word, 2: most, 1: a fair share, 0: unrelated (dropped from the results).
export const relevanceBand = (r, q) => { const c = relevance(r, q); return c >= 0.99 ? 3 : c >= 0.6 ? 2 : c >= 0.3 ? 1 : 0; };
// The search minus the words of this result's author's name, when that leaves something: "dune frank herbert"
// against Dune by Frank Herbert is "dune". Words also in the title stay.
function withoutAuthor(r, q) {
    const qw = fold(q).split(' ').filter(Boolean), aw = new Set(fold(r.author).split(' ')), tw = new Set(fold(r.title).split(' '));
    const rest = qw.filter(w => !aw.has(w) || tw.has(w));
    return rest.length && rest.length < qw.length ? rest.join(' ') : '';
}
// The title words of a search that names an author: what most results matching every word agree on once
// their author's name is taken out ('' when the search names no author).
export function titleWordsOf(q, results) {
    const votes = new Map();
    for (const r of results) { const t = r.author && relevanceBand(r, q) === 3 && withoutAuthor(r, q); if (t) votes.set(t, (votes.get(t) || 0) + 1); }
    return [...votes].sort((a, b) => b[1] - a[1])[0]?.[0] || '';
}
// ISBN searches match nothing in titles, so they are never filtered.
const isIsbnQuery = q => /(?:^|\D)(?:97[89])?\d{9}[\dx](?:\D|$)/i.test(String(q || '').replace(/[-\s]/g, ''));

// Share of the query's words found in the title or author. It lets "hollywood ending john green" rank
// the real match above loosely related results.
export function tokenCoverage(r, q) {
    const words = fold(q).split(' ').filter(w => w.length > 1);
    if (!words.length) return 0;
    const hay = ' ' + fold((r.title || '') + ' ' + (r.author || '')) + ' ';
    return words.filter(w => hay.includes(' ' + w + ' ')).length / words.length;
}

export function scoreResult(r, q) {
    let s = 0;
    const fmt  = (r.format   || '').toLowerCase();
    // Accents folded, as relevance() does: "cien anos" is the title "Cien años".
    const ttl  = fold(r.title);
    const qn   = fold(q);
    s += FORMAT_SCORE[fmt] || 0;
    // No language bonus: an English bonus used to push English editions up even for foreign-language
    // searches (for example "storia follia"). Title match, format and year already rank well.
    if (ttl === qn)              s += 60;
    else if (ttl.startsWith(qn)) s += 40;
    else if (ttl.includes(qn))   s += 20;
    else {
        const cov = tokenCoverage(r, q);
        s += Math.round(cov * 50);
        if (cov === 1) s += 15;
    }
    if (parseInt(r.filesize || 0) > 50000) s += 5;
    if (r.year && parseInt(r.year) > 0)    s += 3;
    // +8 makes up for the filesize and year bonuses above, which these sources do not supply.
    // +6 nudges openly licensed sources above shadow libraries when scores tie. It is small next to the
    // 20-60 point title-match bonuses.
    if (r.source === 'Project Gutenberg' || r.source === 'OpenStax' || r.source === 'LibreTexts') s += 14;
    return s;
}

// ── LibGen ──────────────────────────────────────────────────────────────────
// Searches libgen.li's /index.php. Results are in <table id="tablelibgen"> with row cells:
// [cover] title, author, publisher, year, language, pages, size, extension, mirror links.
// The download page is /ads.php?md5=HASH (resolveLibgenLinks reads the real link from it).

// Returns the ISBN-10 or ISBN-13 in a query ("ISBN 978-0-547-92822-7" -> "9780547928227"), or '' when the
// query is not an ISBN. The check digit must be right, so a random 10 or 13 digit number is not taken for one.
export function isbnOf(query) {
    const s = String(query || '').replace(/^\s*isbn(?:-1[03])?:?/i, '').replace(/[\s-]/g, '').toUpperCase();
    if (/^\d{9}[\dX]$/.test(s)) {
        const sum = [...s].reduce((t, c, i) => t + (c === 'X' ? 10 : +c) * (10 - i), 0);
        return sum % 11 === 0 ? s : '';
    }
    if (/^97[89]\d{10}$/.test(s)) {
        const sum = [...s].reduce((t, c, i) => t + +c * (i % 2 ? 3 : 1), 0);
        return sum % 10 === 0 ? s : '';
    }
    return '';
}

// LibGen only finds an ISBN in its ISBN column (a title and author search for one returns nothing).
export function libgenSearchParams(query, mode) {
    const isbn = isbnOf(query);
    const params = new URLSearchParams();
    params.append('req', isbn || query);
    if (isbn) params.append('columns[]', 'i'); // ISBN
    else {
        params.append('columns[]', 't'); // title
        params.append('columns[]', 'a'); // author
    }
    // f=file e=edition s=series a=author p=publisher w=work
    ['f','e','s','a','p','w'].forEach(o => params.append('objects[]', o));
    // l=libgen c=comics f=fiction a=articles m=magazines r=fictionRUS s=standards
    const topics = mode === 'audiobooks' ? ['a','m'] : ['l','c','f','a','m','r','s'];
    topics.forEach(t => params.append('topics[]', t));
    // 50 not 25: a new or common-titled book (e.g. "Hollywood, Ending", 2026) can sit
    // past LibGen's first 25 rows for its own exact title; 50 is one request still.
    params.append('res', '50');
    params.append('filesuns', 'all');
    return params;
}

async function searchLibgen(query, mode) {
    const params = libgenSearchParams(query, mode);
    const found = await fetchFirstValid(
        await orderedMirrors('libgen', LIBGEN_MIRRORS),
        m => `${m}/index.php?${params}`,
        text => text.includes('tablelibgen'),
        { headers: { 'Cookie': 'covers=on' }, hedge: 3, ms: 15000 }
    );
    const html = found.text;
    const mirror = found.mirror;

    if (!html) return [];

    const tStart = html.indexOf('id="tablelibgen"');
    const tEnd   = html.indexOf('</table>', tStart);
    if (tStart === -1 || tEnd === -1) return [];
    const table = html.slice(tStart, tEnd + 8);

    const results = [];

    // rows[0] is the table's own opening tag, rows[1] is the <th> header row
    const rows = table.split(/<tr[\s>]/i);

    for (let i = 2; i < rows.length; i++) {
        const row = rows[i];
        if (!row.includes('<td')) continue;

        // cells[0] is whatever precedes the first <td>, discard it
        const cells = row.split(/<td[^>]*>/i);
        if (cells.length < 9) continue;

        const firstCell = cells[1] || '';
        const hasCover  = /covers/.test(firstCell);
        const o = hasCover ? 1 : 0;

        // Relative thumbnail path, e.g. /covers/0/MD5-s.jpg or
        // /fictioncovers/1234000/MD5.jpg. Made absolute, used as-is.
        let coverUrl = '';
        if (hasCover) {
            const imgMatch = firstCell.match(/src="([^"]+)"/i);
            if (imgMatch) {
                const src = imgMatch[1];
                const absolute = /^https?:\/\//i.test(src) ? src : mirror + src;
                coverUrl = isHttpUrl(absolute) ? absolute : '';
            }
        }

        const titleCell = cells[1 + o] || '';
        const idMatch = titleCell.match(/href="[^"]*\?id=(\d+)/);
        if (!idMatch) continue;
        const bookId = idMatch[1];

        const { title: rawTitle, isbn } = parseLibgenTitleCell(titleCell);
        if (!rawTitle) continue;

        const author    = strip(cells[2 + o] || '');
        const publisher = strip(cells[3 + o] || '');
        const year      = strip(cells[4 + o] || '').replace(/\D/g, '');
        const language  = strip(cells[5 + o] || '');
        const pages     = strip(cells[6 + o] || '').replace(/\D/g, '');
        const size      = strip(cells[7 + o] || '');
        const ext       = strip(cells[8 + o] || '').toLowerCase();

        const mirrorCell = cells[9 + o] || '';
        const md5Match   = mirrorCell.match(/[?&]md5=([a-fA-F0-9]{32})/i);
        const md5 = md5Match ? md5Match[1].toUpperCase() : '';

        let filesize = 0;
        const szM = size.match(/([\d.]+)\s*(k|m|g)b?/i);
        if (szM) filesize = parseFilesizeBytes(szM[1], szM[2]);

        if (!md5 && !bookId) continue;

        // No fallback cover guess: fictioncovers/ vs covers/ path can't be
        // known without extra metadata, so coverUrl only comes from the table.

        results.push({
            title:       rawTitle,
            author:      author.slice(0, 100),
            publisher,
            year:        year.slice(0, 4),
            language,
            pages:       pages === '0' ? '' : pages,
            isbn,
            filesize,
            format:      ext,
            source:      'Library Genesis',
            downloadUrl: md5
                ? `${mirror}/ads.php?md5=${md5}`
                : `${mirror}/index.php?id=${bookId}`,
            md5,
            coverUrl,
        });
    }

    return results;
}

// The ads.php page has a button linking to get.php?md5=HASH&key=KEY. We fetch ads.php for a result, read
// the key and build the direct URL. It tries a few mirrors, separate from the search mirror, because any
// mirror that serves ads.php will do.
async function resolveLibgenLinks(results, topN = 8, skip = []) {
    const adsMirrors = (await orderedMirrors('libgen', LIBGEN_MIRRORS)).filter(m => !skip.includes(m)).slice(0, 3);

    const toResolve = results.slice(0, topN).filter(r => r.md5);
    await Promise.allSettled(toResolve.map(async r => {
        for (const adsMirror of adsMirrors) {
            try {
                const adsUrl = `${adsMirror}/ads.php?md5=${r.md5.toLowerCase()}`;
                const res = await get(adsUrl, 5000);
                if (!res.ok) continue;
                const html = await res.text();
                const keyMatch = html.match(/get\.php\?md5=[a-f0-9]+&(?:amp;)?key=([A-Za-z0-9]+)/i);
                if (keyMatch) {
                    r.directUrl   = `${adsMirror}/get.php?md5=${r.md5.toLowerCase()}&key=${keyMatch[1]}`;
                    r.directReady = true;
                    break;
                }
            } catch(e) { /* try next mirror */ }
        }
    }));
    return results;
}

// ── RoyalLib ────────────────────────────────────────────────────────────────
// The site's live search only matches the start of a title (the query "hobbit" misses "The Hobbit"), so we
// POST the real search page instead. It lists titles and authors but no downloads, so
// resolveRoyalLibLinks() opens each book page for its formats, sizes and cover (same two steps as LibGen).
async function searchRoyalLib(query, mode) {
    if (mode === 'audiobooks') return [];
    try {
        const res = await get('https://royallib.com/search/', 7000, {
            'Content-Type': 'application/x-www-form-urlencoded',
        }, {
            method: 'POST',
            body: `to=result&q=${encodeURIComponent(query)}`,
        });
        if (!res.ok) return [];
        const html = await res.text();

        // Books card: <li> rows of pp-btitle (link) + pp-bauthor (title attr or link text)
        const secStart = html.indexOf('id="pp-books"');
        if (secStart === -1) return [];
        const secEnd = html.indexOf('</ul>', secStart);
        if (secEnd === -1) return [];
        const section = html.slice(secStart, secEnd);

        const results = [];
        const rowRe = /href="(?:\/\/royallib\.com)?(\/book\/[^"]+)\.html"[^>]*data-rl-id="(\d+)"[^>]*>([^<]+)<\/a>[\s\S]*?class="pp-bauthor"[^>]*>(?:<a[^>]*>)?([^<]*)/g;
        let m;
        while ((m = rowRe.exec(section)) && results.length < 20) {
            const [, bookPath, , rawTitle, rawAuthor] = m;
            const title = strip(rawTitle);
            if (!title) continue;
            results.push({
                title,
                author:      strip(rawAuthor),
                format:      '',
                filesize:    0,
                source:      'RoyalLib',
                downloadUrl: `https://royallib.com${bookPath}.html`,
                coverUrl:    '',
                _bookPath:   bookPath,
            });
        }
        return results;
    } catch(e) { return []; }
}

const ROYALLIB_FORMAT_PREFS = ['epub', 'fb2', 'doc', 'rtf', 'txt', 'html'];

// "Кб"/"кб"/"Мб"/"мб" -> parseFilesizeBytes's expected k/m unit char.
export function royallibUnitChar(cyrillic) {
    const c = (cyrillic || '').trim().charAt(0).toLowerCase();
    return c === 'м' ? 'm' : c === 'г' ? 'g' : 'k';
}

// Every format link on a book page answers 200, even for formats that do not exist (the "error" is an
// HTML page). So directUrl is only set from formats actually listed on the book's page, never guessed.
async function resolveRoyalLibLinks(results, topN = 8) {
    const toResolve = results.slice(0, topN).filter(r => r._bookPath);
    await Promise.allSettled(toResolve.map(async r => {
        try {
            const res = await get(`https://royallib.com${r._bookPath}.html`, 7000);
            if (!res.ok) return;
            const html = await res.text();

            // The format spans come after the bv-dl-h label (not inside it), so the block ends at the
            // next section, bv-side, instead of the first </div>.
            const dlStart = html.indexOf('bv-dl-h');
            if (dlStart !== -1) {
                let dlEnd = html.indexOf('bv-side', dlStart);
                if (dlEnd === -1) dlEnd = dlStart + 3000;
                const dlBlock = html.slice(dlStart, dlEnd);
                const found = {};
                const fmtRe = /href="(?:\/\/royallib\.com)?(\/get\/([a-z0-9]+)\/[^"]+\.zip)"[^>]*>[^<]*<\/a><span class="bv-sz">\(([\d.]+)\s*([^)]+)\)/g;
                let fm;
                while ((fm = fmtRe.exec(dlBlock))) {
                    const [, href, fmt, sizeNum, unit] = fm;
                    found[fmt] = { href, sizeNum, unit };
                }
                for (const fmt of ROYALLIB_FORMAT_PREFS) {
                    if (found[fmt]) {
                        r.directUrl   = `https://royallib.com${found[fmt].href}`;
                        r.format      = fmt;
                        r.directReady = true;
                        r.filesize    = parseFilesizeBytes(found[fmt].sizeNum, royallibUnitChar(found[fmt].unit));
                        break;
                    }
                }
            }

            const coverMatch = html.match(/class="bv-cover"[^>]*src="(\/\/[^"]+)"/);
            if (coverMatch) {
                const absolute = 'https:' + coverMatch[1];
                if (isHttpUrl(absolute)) r.coverUrl = absolute;
            }
        } catch(e) { /* leave unresolved, downloadUrl still works */ }
    }));
    return results;
}

// ── Anna's Archive ──────────────────────────────────────────────────────────
// Each result: <div class="flex pt-3 pb-3 border-b ...">, containing a cover
// link, a title link (<a href="/md5/HASH" class="...js-vim-focus...">), an
// author link, and a metadata line "English [en] · EPUB · 0.5MB · 2008 · ...".

// Anna's mirrors show a DDoS-Guard bot check, even from home connections, and it can escalate to a human
// check that RaveBSD never tries to solve. Ways past it, in order: the background browser (it remembers a
// check you passed in the Verify view), or a Cookie header pasted into settings (tied to the mirror, IP
// and User-Agent, and it expires). When nothing works Anna's is skipped for 10 minutes and shown as unavailable.
let annasBlockedUntil = 0;
let annasExpired = false;
const ANNAS_BLOCK_MS = 10 * 60 * 1000;
const ANNAS_PROBE_MS = 30 * 1000;
const isDdosGuard = t => /<title>DDoS-Guard|\/\.well-known\/ddos-guard\//i.test(t);
let annasNeedsVerify = false;
export const annasStatus = async () => ({
    configured: !!(creds.annas && creds.annas.cookie),
    expired: annasExpired && !!(creds.annas && creds.annas.cookie),
    needsVerify: annasNeedsVerify,
    browser: await browserAvailable(),
    verifyOpen: verifyWindowOpen(),
});
// Verification starts on a search page: that is where the site's check appears, the home page is not gated.
export const annasVerifyUrl = () => ((creds.annas && creds.annas.mirror) || slumOrder('annas', ANNAS_MIRRORS)[0]).replace(/\/+$/, '') + '/search?q=dune';
// 'solved' (real results), 'captcha' (a human check is showing), or 'loading'.
export const annasPageState = html =>
    html.includes('ddg-captcha') ? 'captcha'
    : ((html.includes('js-vim-focus') || html.includes('/md5/')) && !isDdosGuard(html)) ? 'solved' : 'loading';

// Called when the user finishes remote verification: did the check actually pass?
export async function annasRecheck() {
    const html = await browserGet(annasVerifyUrl(), {
        timeoutMs: 15000,
        isReady: t => (t.includes('js-vim-focus') || t.includes('/md5/')) && !isDdosGuard(t) || t.includes('ddg-captcha'),
    });
    const solved = !!html && !html.includes('ddg-captcha') && !isDdosGuard(html);
    annasNeedsVerify = !solved;
    if (solved) annasBlockedUntil = 0;
    return solved;
}

async function searchAnnas(query, mode) {
    const unavailable = () => Object.assign([], { unavailable: true });
    if (Date.now() < annasBlockedUntil) return unavailable();
    // Claim the probe slot so concurrent searches don't all probe at once.
    if (annasBlockedUntil) annasBlockedUntil = Date.now() + ANNAS_PROBE_MS;

    const a = creds.annas && creds.annas.cookie ? creds.annas : null;
    const mirrors = a ? [(a.mirror || ANNAS_MIRRORS[0]).replace(/\/+$/, '')] : await orderedMirrors('annas', ANNAS_MIRRORS);
    const headers = a ? { Cookie: a.cookie, ...(a.ua ? { 'User-Agent': a.ua } : {}) } : {};
    const extra = mode === 'audiobooks' ? '&ext=mp3&ext=m4b&ext=aac' : '';
    const found = await fetchFirstValid(
        mirrors,
        m => `${m}/search?q=${encodeURIComponent(query)}${extra}`,
        // Absence of the result markers on a non-challenge page means a parked
        // or error page, not zero results.
        text => (text.includes('js-vim-focus') || text.includes('/md5/')) ? true : (isDdosGuard(text) ? 'challenged' : false),
        { ms: 8000, headers }
    );
    if (found.mirror) { annasBlockedUntil = 0; annasExpired = false; annasNeedsVerify = false; return parseAnnasHtml(found.text, found.mirror); }
    if (found.challengedAll && !verifyWindowOpen()) {
        // Plain fetch is challenged: try the background browser, whose profile remembers a check the user
        // already passed. The code never tries to solve a human check itself.
        const mirror = mirrors[0];
        const html = await browserGet(`${mirror}/search?q=${encodeURIComponent(query)}${extra}`, {
            timeoutMs: 15000,
            isReady: t => (t.includes('js-vim-focus') || t.includes('/md5/')) && !isDdosGuard(t) || t.includes('ddg-captcha'),
        });
        if (html && !html.includes('ddg-captcha') && !isDdosGuard(html)) { annasBlockedUntil = 0; annasExpired = false; annasNeedsVerify = false; return parseAnnasHtml(html, mirror); }
        annasNeedsVerify = !!html;
    }
    if (found.challengedAll) { if (a) annasExpired = true; annasBlockedUntil = Date.now() + ANNAS_BLOCK_MS; return unavailable(); }
    annasBlockedUntil = 0; // plain outage, not a challenge: try again next search
    return [];
}

function parseAnnasHtml(html, mirror) {
    const results = [];

    // Pattern for title anchor:
    // <a href="/md5/HASH" class="...js-vim-focus...">TITLE TEXT</a>
    const titlePattern = /<a\s[^>]*href="(\/md5\/[a-f0-9]+)"[^>]*class="[^"]*js-vim-focus[^"]*"[^>]*>([\s\S]*?)<\/a>/gi;

    let m;
    while ((m = titlePattern.exec(html)) !== null) {
        const href  = m[1]; // /md5/HASH
        const title = strip(m[2]);
        if (!title || title.length < 2) continue;

        const md5 = href.replace('/md5/', '').toUpperCase();

        // Cover <img> sits in an <a href="/md5/HASH"> just before the title
        // link, so look back up to 1200 chars to catch it.
        const preContext = html.slice(Math.max(0, m.index - 1200), m.index);
        let coverUrl = '';
        // libgen.li's fictioncovers CDN is what Anna's Archive actually uses
        const coverImgMatch = preContext.match(/src="(https?:\/\/libgen\.li\/fictioncovers\/[^"]+\.(?:jpg|jpeg|png|webp))"/i);
        if (coverImgMatch) {
            coverUrl = coverImgMatch[1];
        } else {
            const fallbackCover = preContext.match(/src="(https?:\/\/[^"]*(?:covers|thumb)[^"]*\.(?:jpg|jpeg|png|webp))"/i);
            if (fallbackCover) coverUrl = fallbackCover[1];
        }

        const context = html.slice(m.index + m[0].length, m.index + m[0].length + 1200);

        // Author link is tagged with an icon-[mdi--user-edit] span
        let author = '';
        const authorMatch = context.match(/<a[^>]*href="\/search\?q=[^"]*"[^>]*>[\s\S]*?icon-\[mdi--user-edit\][\s\S]*?<\/a>/i);
        if (authorMatch) {
            author = strip(authorMatch[0]);
        } else {
            const fallbackAuthor = context.match(/<a[^>]*href="\/search\?q=([^"]*)"[^>]*>([^<]*)<\/a>/i);
            if (fallbackAuthor) author = strip(fallbackAuthor[2]);
        }

        // "text-gray-800" div holds e.g. "English [en] · EPUB · 0.5MB · 2008 · ..."
        let format = '', language = '', year = '', filesize = 0;
        const metaMatch = context.match(/<div[^>]*text-gray-800[^>]*>([\s\S]*?)<\/div>/i);
        if (metaMatch) {
            const metaText = strip(metaMatch[1]);
            const langM = metaText.match(/([A-Za-z]+)\s*\[([a-z]{2})\]/);
            if (langM) language = langM[1];

            const fmtM = metaText.match(/\b(epub|mobi|fb2|azw3|pdf|djvu|cbz|cbr|doc|docx|txt|mp3|m4b)\b/i);
            if (fmtM) format = fmtM[1].toLowerCase();

            const szM = metaText.match(/([\d.]+)\s*(KB|MB|GB)/i);
            if (szM) filesize = parseFilesizeBytes(szM[1], szM[2]);

            const yearM = metaText.match(/\b(1[89]\d{2}|20[012]\d)\b/);
            if (yearM) year = yearM[1];
        }

        results.push({
            title,
            author,
            year,
            format,
            filesize,
            language,
            source:      "Anna's Archive",
            downloadUrl: `${mirror}${href}`,
            md5,
            coverUrl,
        });
    }

    return results.slice(0, 20);
}

// ── WeLib ───────────────────────────────────────────────────────────────────
// Its search asks for an hCaptcha first (/verify_captcha), which RaveBSD never solves: a person passes it once in
// the Verify view and the background browser remembers. Same manners as Anna's: 10 minutes off when refused.
const WELIB = 'https://welib.gl';
const WELIB_FILE = /^https:\/\/welib\.gl\/slow_download\/([a-f0-9]{32})\/0\/0$/;
let welibBlockedUntil = 0, welibNeedsVerify = false;
export const welibStatus = () => ({ needsVerify: welibNeedsVerify });
export const welibVerifyUrl = () => WELIB + '/search?q=dune';
// The title says so even when a search finds nothing.
export const welibPageState = html => html.includes('id="captcha-form"') ? 'captcha' : /- Search - WeLib\s*<\/title>/.test(html) ? 'solved' : 'loading';
const welibBrowse = url => browserGet(url, { timeoutMs: 15000, isReady: t => welibPageState(t) !== 'loading' });
export async function welibRecheck() {
    const html = await welibBrowse(welibVerifyUrl());
    const solved = !!html && welibPageState(html) === 'solved';
    welibNeedsVerify = !solved;
    if (solved) welibBlockedUntil = 0;
    return solved;
}

async function searchWelib(query) {
    const unavailable = () => Object.assign([], { unavailable: true });
    if (Date.now() < welibBlockedUntil) return unavailable();
    const url = `${WELIB}/search?q=${encodeURIComponent(query)}`;
    let html = '';
    try { html = await (await get(url, 8000)).text(); } catch (e) { return []; } // an outage, not the check
    if (welibPageState(html) === 'captcha') {
        if (verifyWindowOpen()) return unavailable();
        html = await welibBrowse(url);
        if (!html || welibPageState(html) !== 'solved') {
            welibNeedsVerify = !!html;
            welibBlockedUntil = Date.now() + ANNAS_BLOCK_MS;
            return unavailable();
        }
    }
    welibNeedsVerify = false;
    return parseWelib(html);
}

// The free download page shows a timer (about half a minute), then the link. The timer is waited out like anyone else.
export const welibFileUrl = html => {
    const a = (String(html).match(/<a\s[^>]*\bjs-partner-download-link\b[^>]*>/) || [''])[0];
    const href = strip((a.match(/\shref="([^"]+)"/) || [])[1]);
    return isHttpUrl(href) ? href : '';
};
// Guests get a few downloads, then its download page asks for an account.
export const welibWantsLogin = html => /Login required for download/i.test(html);
// The file host only serves browsers, so the server's own one, where a person passed the check, presses the link. Its
// file comes back as a Response, like any other download.
async function welibFile(page, signal) {
    if (verifyWindowOpen()) throw new Error("The server's browser is showing a check right now. Try again once that is closed.");
    const got = await browserDownload(page, { signal, selector: 'a.js-partner-download-link', allow: assertPublicUrl, isReady: t => !!welibFileUrl(t) || welibPageState(t) === 'captcha' || welibWantsLogin(t) });
    if (!got) throw new Error('WeLib downloads need the background browser, which is not available');
    if (got.file) {
        const body = fs.createReadStream(got.file).on('close', got.remove);
        return new Response(ReadableStream.from(body), { headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(got.size),
            'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(got.name)}` } });
    }
    if (welibPageState(got.html) === 'captcha') { welibNeedsVerify = true; throw new Error('WeLib wants proof you are a person. Pass its check, then try again.'); }
    if (welibWantsLogin(got.html)) throw new Error('WeLib allows only a few downloads without an account, and they are used up for now. Try again tomorrow, or pick another library.');
    throw new Error('WeLib did not hand over the file. Try again in a while.');
}

// One "book-card" per book: cover (data-author), title in the <h2>, then spans "epub · PDF", "· English", "· 1936",
// "· 0.3 MB", any of which can be missing.
export function parseWelib(html) {
    const results = [];
    for (const card of String(html).split(/<div class="[^"]*\bbook-card\b[^"]*">/).slice(1)) {
        const md5 = (card.match(/href="\/md5\/([a-f0-9]{32})"/i) || [])[1];
        const title = strip((card.match(/<h2[^>]*>([\s\S]*?)<\/h2>/) || [])[1]);
        if (!md5 || !title) continue;
        const cover = strip((card.match(/<img\s[^>]*src="([^"]+)"/) || [])[1]);
        const meta = [...card.matchAll(/<span class="[^"]*font-semibold text-sm(?: uppercase)?">([^<]*)<\/span>/g)]
            .flatMap(m => strip(m[1]).split('·')).map(x => x.trim()).filter(Boolean);
        const size = meta.map(x => x.match(/^([\d.]+)\s*([KMG]B)$/i)).find(Boolean);
        const format = (meta.find(x => FORMAT_SCORE[x.toLowerCase()]) || '').toLowerCase();
        results.push({
            title,
            author: strip((card.match(/data-author="([^"]*)"/) || [])[1]),
            year: meta.find(x => /^(1[4-9]|20)\d{2}$/.test(x)) || '',
            format,
            filesize: size ? parseFilesizeBytes(size[1], size[2]) : 0,
            language: meta.find(x => /^\p{L}[\p{L} ()-]{2,}$/u.test(x) && !FORMAT_SCORE[x.toLowerCase()]) || '',
            source: 'WeLib',
            downloadUrl: `${WELIB}/md5/${md5}`,
            directUrl: `${WELIB}/slow_download/${md5.toLowerCase()}/0/0`, // the free download page: fileRequest() turns it into the file
            md5: md5.toUpperCase(),
            coverUrl: isHttpUrl(cover) ? cover : '',
        });
    }
    return results.slice(0, 25);
}

// ── Randombook ──────────────────────────────────────────────────────────────
// A LibGen front end with a JSON API and its own copies of the files, no login or check. It gives no MD5 in a search,
// only among the links of one book (the Anna's Archive one).
const RANDOMBOOK_FILE = /^https:\/\/libgen\.download\/api\/download\?id=(\d+)$/;
const RANDOMBOOK_MIRRORS = ['https://randombook.org', 'https://libgen.pw', 'https://libgen.xyz'];
async function searchRandombook(query) {
    // collection is required but does not change the answer.
    const params = new URLSearchParams({ query, collection: 'libgen', from: '0' });
    const found = await fetchFirstValid(await orderedMirrors('randombook', RANDOMBOOK_MIRRORS),
        m => `${m}/api/search/by-params?${params}`, text => text.startsWith('{"result"'), { ms: 12000 });
    return found.mirror ? parseRandombook(found.text, found.mirror) : [];
}
const langNames = new Intl.DisplayNames(['en'], { type: 'language', fallback: 'none' });
export function parseRandombook(text, mirror) {
    let books; try { books = JSON.parse(text).result.books; } catch (e) { return []; }
    if (!Array.isArray(books)) return [];
    const language = code => { try { return langNames.of(code) || code; } catch (e) { return ''; } };
    return books.filter(b => b && /^\d+$/.test(b.id) && strip(b.title)).slice(0, 50).map(b => ({
        title: strip(b.title),
        author: [].concat(b.author || []).map(a => strip(a).replace(/[\s,]+$/, '')).filter(Boolean).join(', '),
        year: b.year ? String(b.year) : '',
        format: String(b.fileExtension || '').toLowerCase(),
        filesize: Number(b.fileSize) || 0,
        language: language(b.language || ''),
        source: 'Randombook',
        downloadUrl: `${mirror}/book/${b.id}`,
        directUrl: `https://libgen.download/api/download?id=${b.id}`,
        coverUrl: '',
    }));
}
export const randombookMd5 = links => ([].concat(links || []).join(' ').match(/\/md5\/([a-f0-9]{32})\b/i) || ['', ''])[1].toUpperCase();

// A WeLib or Randombook file its own site would not hand over, from LibGen instead ('' when it has none, or for
// any other link). Only asked after the site itself failed.
export async function backupLink(link) {
    let md5 = (String(link).match(WELIB_FILE) || [])[1];
    const id = (String(link).match(RANDOMBOOK_FILE) || [])[1];
    if (id) {
        const found = await fetchFirstValid(await orderedMirrors('randombook', RANDOMBOOK_MIRRORS),
            m => `${m}/api/download/links-by-id?id=${id}`, text => text.startsWith('{"result"'));
        try { md5 = randombookMd5(JSON.parse(found.text).result.links); } catch (e) { return ''; }
    }
    return freshLibgenLink(md5);
}

// ── Internet Archive ────────────────────────────────────────────────────────

async function searchArchive(query, mode) {
    const mediaType = mode === 'audiobooks' ? 'audio' : 'texts';
    const url = `https://archive.org/advancedsearch.php?q=${encodeURIComponent(query)}+AND+mediatype:${mediaType}+AND+NOT+collection:(inlibrary+OR+printdisabled)+AND+NOT+access-restricted-item:true&fl[]=identifier,title,creator,year,format,downloads,language&sort[]=downloads+desc&rows=10&page=1&output=json`;
    try {
        const res = await get(url, 6000, { 'Accept': 'application/json' });
        if (!res.ok) return [];
        const data = await res.json();
        const docs = (data.response && data.response.docs) || [];
        // No fallback to formats[0]: the format field lists every file in the item (liner notes,
        // torrents, thumbnails), so the first entry often showed the wrong type. Leave it blank and
        // resolveArchiveLinks() below fills in the real one.
        const preferred = mode === 'audiobooks'
            ? ['MP3', 'VBR MP3', '128Kbps MP3', '64Kbps MP3', 'Ogg Vorbis', 'FLAC']
            : ['EPUB', 'MOBI', 'PDF', 'Text', 'DjVu'];
        return docs.map(doc => {
            const formats = Array.isArray(doc.format) ? doc.format : [doc.format].filter(Boolean);
            const best = preferred.find(f => formats.some(df => df && df.toLowerCase().includes(f.toLowerCase())));
            return {
                title:       doc.title || 'Unknown Title',
                author:      Array.isArray(doc.creator) ? doc.creator.join(', ') : (doc.creator || ''),
                year:        String(doc.year || ''),
                format:      best ? best.toLowerCase() : '',
                filesize:    0,
                language:    Array.isArray(doc.language) ? doc.language[0] : (doc.language || ''),
                source:      'Internet Archive',
                downloadUrl: `https://archive.org/details/${doc.identifier || ''}`,
                // Archive.org provides book covers via their thumbnail API
                coverUrl: doc.identifier ? `https://archive.org/services/img/${doc.identifier}` : '',
                identifier: doc.identifier || '',
            };
        });
    } catch(e) { return []; }
}

// Turns an Internet Archive /details/ item into a direct /download/ file URL. The metadata endpoint
// lists every file in the item, and we pick the best one for the mode (ebook or audio formats).
const IA_EBOOK_EXTS = ['epub', 'pdf', 'mobi', 'azw3', 'djvu', 'txt'];
const IA_AUDIO_EXTS = ['mp3', 'm4b', 'm4a', 'flac'];

// "13 h 6 min" from seconds; also used for LibriVox.
export const lengthText = secs => { const m = Math.round(secs / 60); return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h${m % 60 ? ' ' + (m % 60) + ' min' : ''}`; };
// A track's length in the item metadata: seconds ("1234.5") or a clock ("20:34", "1:02:03").
const iaSecs = v => { const t = String(v || ''); return t.includes(':') ? t.split(':').reduce((a, x) => a * 60 + (+x || 0), 0) : +t || 0; };
// Audio items usually hold the book in several formats (VBR MP3, 64Kbps MP3, Ogg...). One format's tracks
// together are the audiobook: their sizes and lengths add up, and several tracks come as the archive's zip.
const IA_AUDIO_FORMATS = ['VBR MP3', '128Kbps MP3', '64Kbps MP3', 'MP3', 'Apple Lossless Audio', 'M4B', 'Ogg Vorbis', 'Flac'];
function iaAudioBook(identifier, files) {
    const audio = files.filter(f => IA_AUDIO_EXTS.some(e => (f.name || '').toLowerCase().endsWith('.' + e)) && f.source !== 'metadata');
    const fmt = IA_AUDIO_FORMATS.find(x => audio.some(f => f.format === x)) || (audio[0] && audio[0].format);
    const tracks = audio.filter(f => f.format === fmt);
    if (!tracks.length) return null;
    const size = tracks.reduce((a, f) => a + (parseInt(f.size) || 0), 0), secs = tracks.reduce((a, f) => a + iaSecs(f.length), 0);
    const kbps = (String(fmt).match(/(\d+)Kbps/i) || [])[1];
    return {
        url: tracks.length === 1 ? `https://archive.org/download/${identifier}/${encodeURIComponent(tracks[0].name)}`
            : `https://archive.org/compress/${identifier}/formats=${encodeURIComponent(fmt)}&file=/${identifier}.zip`,
        format: tracks.length === 1 ? tracks[0].name.split('.').pop().toLowerCase() : 'zip',
        size, length: secs > 60 ? lengthText(secs) : '', bitrate: kbps ? kbps + ' kbps' : '', tracks: tracks.length,
    };
}

async function resolveArchiveLinks(results, mode, topN = 10) {
    const exts = mode === 'audiobooks' ? IA_AUDIO_EXTS : IA_EBOOK_EXTS;
    const toResolve = results.slice(0, topN).filter(r => r.identifier);
    await Promise.allSettled(toResolve.map(async r => {
        try {
            const res = await get(`https://archive.org/metadata/${r.identifier}`, 7000, { 'Accept': 'application/json' });
            if (!res.ok) return;
            const meta = await res.json();
            const files = Array.isArray(meta.files) ? meta.files : [];
            const book = mode === 'audiobooks' && iaAudioBook(r.identifier, files);
            if (book) {
                Object.assign(r, { directUrl: book.url, directReady: true, format: book.format, tracks: book.tracks });
                if (book.size) r.filesize = book.size;
                if (book.length) r.length = book.length;
                if (book.bitrate) r.bitrate = book.bitrate;
                return;
            }
            let best = null;
            for (const ext of exts) {
                best = files.find(f => (f.name || '').toLowerCase().endsWith('.' + ext));
                if (best) break;
            }
            if (best) {
                r.directUrl   = `https://archive.org/download/${r.identifier}/${encodeURIComponent(best.name)}`;
                r.directReady = true;
                if (!r.format) r.format = best.name.split('.').pop().toLowerCase();
                const size = parseInt(best.size);
                if (size > 0) r.filesize = size;
            }
        } catch(e) { /* leave downloadUrl pointing at the /details/ page */ }
    }));
    return results;
}

// ── Project Gutenberg ─────────────────────────────────────────────────────────
// Public-domain ebooks, searched through gutenberg.org's OPDS feed. The search answer is the direct link.
async function searchGutenberg(query, mode) {
    if (mode === 'audiobooks') return [];
    try {
        // gutenberg.org's own OPDS search feed (Gutendex, the JSON mirror used before, went unreliable). Each
        // entry gives the book number, title and author; file and cover addresses follow from the number.
        const res = await get(`https://www.gutenberg.org/ebooks/search.opds/?query=${encodeURIComponent(query)}`, 8000, { 'Accept': 'application/atom+xml' });
        if (!res.ok) return [];
        const xml = await res.text();
        const out = [];
        for (const e of xml.split('<entry>').slice(1)) {
            const id = (e.match(/<id>[^<]*\/ebooks\/(\d+)\.opds<\/id>/) || [])[1];
            if (!id) continue; // "sort by", "next page" and other navigation entries
            const title = strip((e.match(/<title>([\s\S]*?)<\/title>/) || [])[1] || '');
            const file = `https://www.gutenberg.org/ebooks/${id}.epub3.images`;
            out.push({
                title:       title || 'Unknown Title',
                author:      strip((e.match(/<content type="text">([\s\S]*?)<\/content>/) || [])[1] || ''),
                year:        '',
                format:      'epub',
                filesize:    0,
                language:    '',
                source:      'Project Gutenberg',
                downloadUrl: file,
                directUrl:   file,
                pageUrl:     `https://www.gutenberg.org/ebooks/${id}`,
                coverUrl:    `https://www.gutenberg.org/cache/epub/${id}/pg${id}.cover.medium.jpg`,
            });
            if (out.length >= 10) break;
        }
        return out;
    } catch(e) { return []; }
}

// ── Standard Ebooks ─────────────────────────────────────────────────────────
// Carefully produced public-domain ebooks, all in English. The search page gives each book's address
// (/ebooks/<author>/<title>[/<translator>]) and the EPUB's name follows from it. Without ?source=download
// the file link answers with a thank-you page instead of the file.
export function parseStandardEbooks(html) {
    const out = [];
    for (const li of String(html || '').split('<li typeof="schema:Book"').slice(1)) {
        const book = (li.match(/^\s*about="(\/ebooks\/[^"?#]+)"/) || [])[1];
        // Books not yet in the public domain are listed as placeholders with no files.
        if (!book || /^[^>]*\bnot-pd\b/.test(li)) continue;
        const title = strip((li.match(/<span property="schema:name">([\s\S]*?)<\/span>/) || [])[1]);
        const authors = [...li.matchAll(/property="schema:author"[\s\S]*?<span property="schema:name">([\s\S]*?)<\/span>/g)].map(m => strip(m[1]));
        const name = book.split('/').slice(2).map(s => s.replace(/_/g, '-')).join('_');
        const file = `https://standardebooks.org${book}/downloads/${name}.epub?source=download`;
        const cover = (li.match(/<img src="(\/images\/covers\/[^"]+)"/) || [])[1];
        out.push({
            title:       title || 'Unknown Title',
            author:      authors.join(', '),
            year:        '',
            format:      'epub',
            filesize:    0,
            language:    'en',
            source:      'Standard Ebooks',
            downloadUrl: file,
            directUrl:   file,
            pageUrl:     'https://standardebooks.org' + book,
            coverUrl:    cover ? 'https://standardebooks.org' + cover : '',
        });
    }
    return out;
}

async function searchStandardEbooks(query, mode) {
    if (mode === 'audiobooks') return [];
    try {
        const res = await get(`https://standardebooks.org/ebooks?query=${encodeURIComponent(query)}&per-page=12`, 8000);
        if (!res.ok) return [];
        return parseStandardEbooks(await res.text()).slice(0, 10);
    } catch(e) { return []; }
}

// ── Wikisource ──────────────────────────────────────────────────────────────
// Public-domain texts transcribed by volunteers (English Wikisource). Its search mostly finds chapters
// (Title/Chapter 5) and "versions" lists, so only top-level pages with a {{header}} count, and their wikitext
// gives the author and year: one search, then one request for every candidate's wikitext. Wikisource's export
// service builds the EPUB when it is downloaded, in a few seconds.
const WIKISOURCE_API = 'https://en.wikisource.org/w/api.php';
const wikiText = s => String(s || '').replace(/\[\[(?:[^|\]]*\|)?([^\]]*)\]\]/g, '$1').replace(/\{\{[^{}]*\}\}/g, '').replace(/<[^>]+>/g, '').replace(/'{2,}/g, '').trim().replace(/[\s,;:]+$/, '');

// pages: the API's query.pages (formatversion=2, with each page's wikitext).
export function parseWikisourcePages(pages) {
    const out = [];
    for (const p of pages || []) {
        const text = (p && p.revisions && p.revisions[0] && p.revisions[0].slots && p.revisions[0].slots.main && p.revisions[0].slots.main.content) || '';
        if (!p.title || p.title.includes('/') || !/\{\{\s*header\s*\|/i.test(text) || /\{\{\s*(versions|disambiguation|translations)\b/i.test(text)) continue;
        // A value runs to the next | or line end, links and templates included ([[Author:X|X]]).
        const param = name => wikiText((text.match(new RegExp(`\\|\\s*${name}\\s*=((?:\\[\\[[^\\]]*\\]\\]|\\{\\{[^{}]*\\}\\}|[^|\\n])*)`, 'i')) || [])[1]);
        const page = p.title.replace(/ /g, '_');
        out.push({
            title:       param('title') || p.title,
            author:      param('author') || param('override_author'),
            year:        (param('year').match(/\d{3,4}/) || [''])[0],
            format:      'epub',
            filesize:    0,
            language:    'en',
            source:      'Wikisource',
            downloadUrl: `https://ws-export.wmcloud.org/?format=epub&lang=en&page=${encodeURIComponent(page)}`,
            directUrl:   `https://ws-export.wmcloud.org/?format=epub&lang=en&page=${encodeURIComponent(page)}`,
            pageUrl:     `https://en.wikisource.org/wiki/${encodeURIComponent(page)}`,
            coverUrl:    '',
        });
    }
    return out;
}

async function searchWikisource(query, mode) {
    if (mode === 'audiobooks') return [];
    // Wikimedia asks automated clients to say who they are.
    const headers = { 'User-Agent': RAVE_UA, 'Accept': 'application/json' };
    try {
        const found = await get(`${WIKISOURCE_API}?action=query&list=search&srsearch=${encodeURIComponent(query)}&srnamespace=0&srlimit=30&format=json&formatversion=2`, 6000, headers);
        if (!found.ok) return [];
        const titles = (((await found.json()).query || {}).search || []).map(s => s.title).filter(t => !t.includes('/')).slice(0, 12);
        if (!titles.length) return [];
        const res = await get(`${WIKISOURCE_API}?action=query&prop=revisions&rvprop=content&rvslots=main&titles=${encodeURIComponent(titles.join('|'))}&format=json&formatversion=2`, 8000, headers);
        if (!res.ok) return [];
        // The API answers in its own order; keep the search's.
        const pages = (((await res.json()).query || {}).pages || []).sort((a, b) => titles.indexOf(a.title) - titles.indexOf(b.title));
        return parseWikisourcePages(pages).slice(0, 10);
    } catch(e) { return []; }
}

// ── Libronera ───────────────────────────────────────────────────────────────
// Spanish ebooks (Epubera's library). Search only: the file links sit behind a password the site shows to
// people on each book's page, so results link to that page and the download happens there.
export function parseLibronera(html) {
    const out = [];
    for (const a of String(html || '').split('<article ').slice(1)) {
        const page = (a.match(/<a class="row-thumb" href="(https:\/\/libronera\.com\/[^"]+)"/) || [])[1];
        const alt = strip((a.match(/<img[^>]*\salt="([^"]*)"/) || [])[1]);
        if (!page || !alt) continue;
        const [title, author = ''] = alt.split(' | ');
        const cover = (a.match(/data-src="(https:\/\/libronera\.com\/wp-content\/[^"]+)"/) || [])[1] || '';
        out.push({
            title, author, year: '', format: 'epub', filesize: 0, language: 'es', source: 'Libronera',
            downloadUrl: page, pageUrl: page, coverUrl: cover,
        });
    }
    return out;
}

async function searchLibronera(query, mode) {
    if (mode === 'audiobooks') return [];
    try {
        const res = await get(`https://libronera.com/?s=${encodeURIComponent(query)}`, 8000);
        if (!res.ok) return [];
        return parseLibronera(await res.text()).slice(0, 10);
    } catch(e) { return []; }
}

// ── Ebookelo ────────────────────────────────────────────────────────────────
// Mostly Spanish ebooks (an ePubLibre mirror), shared as torrents. The search lists books; each book's
// magnet is on its download page, found when the page asks for it (/resolve), as with AudiobookBay.
const EBOOKELO = 'https://ww3.ebookelo.com';
const EBOOKELO_LANG = { espa: 'es', ingl: 'en', fran: 'fr', alem: 'de', ital: 'it', port: 'pt', cata: 'ca' };
export function parseEbookelo(html) {
    const out = [];
    for (const c of String(html || '').split('<div class="bookCard">').slice(1)) {
        const m = c.match(/<a href="\/ebook\/(\d+)\/([^"]+)"/);
        if (!m) continue;
        const page = `${EBOOKELO}/ebook/${m[1]}/${m[2]}`;
        out.push({
            title:       strip((c.match(/<h3 class="title">([\s\S]*?)<\/h3>/) || [])[1]) || 'Unknown Title',
            author:      strip((c.match(/<span class="autor">([\s\S]*?)<\/span>/) || [])[1]),
            year:        '',
            format:      'epub',
            filesize:    0,
            language:    EBOOKELO_LANG[(c.match(/<span class="flag (\w+)"/) || [])[1]] || '',
            source:      'Ebookelo',
            downloadUrl: page,
            detailUrl:   `${EBOOKELO}/download/${m[1]}/magnet`,
            pageUrl:     page,
            coverUrl:    `${EBOOKELO}/images/cover/t/${m[1]}.jpg`,
        });
    }
    return out;
}
// The download page's form holds the magnet the countdown would send.
export const ebookeloMagnet = html => {
    const v = (String(html || '').match(/name="magnet" value="(magnet:\?[^"]+)"/) || [])[1];
    return v ? v.replace(/&amp;/g, '&') : '';
};

async function searchEbookelo(query, mode) {
    if (mode === 'audiobooks') return [];
    try {
        // An empty search answers 404.
        const res = await get(`${EBOOKELO}/search/${encodeURIComponent(query)}/page/1`, 8000);
        if (!res.ok) return [];
        return parseEbookelo(await res.text()).slice(0, 10);
    } catch(e) { return []; }
}

async function resolveEbookeloMagnet(r) {
    if (!r.detailUrl || !r.detailUrl.startsWith(EBOOKELO + '/download/')) return;
    try {
        const res = await get(r.detailUrl, 8000);
        if (!res.ok) return;
        const magnet = ebookeloMagnet(await res.text());
        if (!magnet) return;
        r.magnet = magnet;
        r.infoHash = ((magnet.match(/btih:([a-f0-9]{40})/i) || [])[1] || '').toLowerCase();
    } catch(e) { /* no magnet: the result keeps its page link */ }
}

// ── Lectulandia ─────────────────────────────────────────────────────────────
// Spanish ebooks. The search matches titles only; a search for an author lists that author's page instead, so
// those pages are read too. Each book's page links its EPUB through download.php, whose d parameter is the
// antupload.com file code in base64. antupload hands the file over only with the session cookie and referrer
// of its own page, so the download asks for that page first (fileRequest).
const LECTULANDIA = 'https://ww3.lectulandia.com';
export function parseLectulandia(html) {
    const out = [];
    for (const c of String(html || '').split('<article ').slice(1)) {
        const m = c.match(/<a class="title"[^>]*href="(\/book\/[^"]+\/)"[^>]*>([\s\S]*?)<\/a>/);
        if (!m) continue;
        const series = c.match(/href="\/serie\/[^"]+"[^>]*>([^<]*?)\s*-\s*(\d+)<\/a>/);
        out.push({
            title:       strip(m[2]) || 'Unknown Title',
            author:      [...c.matchAll(/href="\/autor\/[^"]+"[^>]*>([^<]+)<\/a>/g)].map(a => strip(a[1])).join(', '),
            series:      series ? `${strip(series[1])} ${series[2]}` : '',
            year:        '',
            format:      'epub',
            filesize:    0,
            language:    'es',
            source:      'Lectulandia',
            downloadUrl: LECTULANDIA + m[1],
            pageUrl:     LECTULANDIA + m[1],
            coverUrl:    (c.match(/<img class="cover" src="(https:\/\/assets\.lectulandia\.com\/[^"]+)"/) || [])[1] || '',
        });
    }
    return out;
}
// The "Autores:" list a search shows: [name, path].
export const lectulandiaAuthors = html => [...String(html || '').matchAll(/<a class="term" href="(\/autor\/[^"]+\/)">([^<]+)<\/a>/g)].map(m => [strip(m[2]), m[1]]);
// The EPUB's antupload page from a book page (PDF when there is no EPUB).
export function lectulandiaFileUrl(html) {
    const links = [...String(html || '').matchAll(/href="\/download\.php\?t=(\d)&(?:amp;)?d=([A-Za-z0-9+/=]+)/g)];
    const pick = links.find(l => l[1] === '1') || links.find(l => l[1] === '2'); // 1 EPUB, 2 PDF
    if (!pick) return null;
    const code = Buffer.from(pick[2], 'base64').toString('latin1').replace(/\/+$/, '');
    return /^[A-Za-z0-9]{4,20}$/.test(code) ? { url: `https://www.antupload.com/file/${code}`, format: pick[1] === '1' ? 'epub' : 'pdf' } : null;
}

async function searchLectulandia(query, mode) {
    if (mode === 'audiobooks') return [];
    try {
        const res = await get(`${LECTULANDIA}/?s=${encodeURIComponent(query)}`, 8000);
        if (!res.ok) return [];
        const html = await res.text();
        const out = parseLectulandia(html);
        // At most two author pages, for names that share a word with the search.
        const words = fold(query).split(/\s+/).filter(w => w.length > 2);
        const authors = lectulandiaAuthors(html).filter(([name]) => words.some(w => fold(name).split(/\s+/).includes(w))).slice(0, 2);
        const pages = await Promise.all(authors.map(([, p]) => get(LECTULANDIA + p, 8000).then(r => r.ok ? r.text() : '', () => '')));
        for (const r of pages.flatMap(parseLectulandia)) if (!out.some(x => x.pageUrl === r.pageUrl)) out.push(r);
        return out.slice(0, 15);
    } catch(e) { return []; }
}

async function resolveLectulandia(r) {
    if (!r.pageUrl || !r.pageUrl.startsWith(LECTULANDIA + '/book/')) return;
    try {
        const res = await get(r.pageUrl, 8000);
        if (!res.ok) return;
        const f = lectulandiaFileUrl(await res.text());
        if (f) { r.directUrl = f.url; r.format = f.format; }
    } catch(e) { /* no file link: the result keeps its page link */ }
}

// What to fetch for a file link. antupload's file page sets a session cookie and links the file, which is
// only handed over with that cookie and the page as referrer. Wikisource's EPUB maker shows browsers a bot check
// and hands the file to clients that say who they are. Other links are fetched as they are.
export async function fileRequest(url, signal) {
    if (/^https:\/\/ws-export\.wmcloud\.org\//.test(String(url))) return { url, headers: { 'User-Agent': RAVE_UA } };
    if (WELIB_FILE.test(String(url))) return { url, headers: {}, res: await welibFile(url, signal) };
    const m = String(url).match(/^https?:\/\/(?:www\.)?antupload\.com\/file\/([A-Za-z0-9]+)\/?$/);
    if (!m) return { url, headers: {} };
    const page = `https://www.antupload.com/file/${m[1]}/`;
    const res = await get(page, 15000, {}, signal ? { signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]) } : {});
    if (!res.ok) { res.body?.cancel().catch(() => {}); throw new Error('antupload answered ' + res.status + '. Try again in a while.'); }
    const href = (String(await res.text()).match(/href="(\/filed\/[A-Za-z0-9]+\/[^"]*)"/) || [])[1];
    const cookie = res.headers.getSetCookie().map(c => c.split(';')[0]).join('; ');
    if (!href) throw new Error('Stale link: the file is no longer on antupload');
    return { url: 'https://www.antupload.com' + href.replace(/&amp;/g, '&'), headers: { Referer: page, ...(cookie ? { Cookie: cookie } : {}) } };
}

// ── OpenStax ──────────────────────────────────────────────────────────────────
// A small list (about 130 titles) of English textbooks. There is no search endpoint, but the whole list is
// one request, so titles are matched locally. Each match needs one more request to its detail page for
// the real PDF link (pdf_url).
async function searchOpenStax(query, mode) {
    if (mode === 'audiobooks') return [];
    try {
        const listRes = await get('https://openstax.org/apps/cms/api/v2/pages/?type=books.Book&limit=250', 6000, { 'Accept': 'application/json' });
        if (!listRes.ok) return [];
        const listData = await listRes.json();
        const books = Array.isArray(listData.items) ? listData.items : [];
        const qn = query.toLowerCase().trim();
        const matches = books.filter(b => (b.title || '').toLowerCase().includes(qn)).slice(0, 5);
        if (!matches.length) return [];

        const details = await Promise.all(matches.map(async b => {
            try {
                const detailUrl = b.meta && b.meta.detail_url;
                if (!detailUrl) return null;
                const res = await get(detailUrl, 6000, { 'Accept': 'application/json' });
                return res.ok ? await res.json() : null;
            } catch(e) { return null; }
        }));

        const out = [];
        for (const d of details) {
            if (!d || !d.pdf_url) continue; // no downloadable file for this title
            out.push({
                title:       d.title || 'Unknown Title',
                author:      Array.isArray(d.authors) ? d.authors.map(a => (a.value && a.value.name) || '').filter(Boolean).join(', ') : '',
                year:        d.publish_date ? String(d.publish_date).slice(0, 4) : '',
                format:      'pdf',
                filesize:    0,
                language:    'en',
                source:      'OpenStax',
                downloadUrl: d.pdf_url,
                directUrl:   d.pdf_url,
                pageUrl:     (d.meta && d.meta.html_url) || '',
                directReady: true,
                coverUrl:    d.cover_url || '',
            });
        }
        return out;
    } catch(e) { return []; }
}

// ── LibreTexts (via the LibreCommons catalog) ─────────────────────────────────
// LibreTexts has no public API, but its catalog site commons.libretexts.org does (found by watching the
// site's own search requests). Use ?searchQuery=; ?search= is silently ignored and returns the whole
// catalog. Each entry links to a ready-made full-book PDF on batch.libretexts.org.
async function searchLibreTexts(query, mode) {
    if (mode === 'audiobooks') return [];
    try {
        const url = `https://commons.libretexts.org/api/v1/search/books-v2?searchQuery=${encodeURIComponent(query)}&limit=10&page=1`;
        const res = await get(url, 7000, { 'Accept': 'application/json' });
        if (!res.ok) return [];
        const data = await res.json();
        const books = Array.isArray(data.results) ? data.results : [];
        const out = [];
        for (const b of books) {
            const pdfUrl = b.links && b.links.pdf;
            if (!pdfUrl) continue; // not yet batch-generated for this title
            out.push({
                title:       b.title || 'Unknown Title',
                author:      b.author || '',
                year:        '',
                format:      'pdf',
                filesize:    0,
                language:    '',
                source:      'LibreTexts',
                downloadUrl: pdfUrl,
                directUrl:   pdfUrl,
                pageUrl:     (b.links && b.links.online) || '',
                directReady: true,
                coverUrl:    b.thumbnail || '',
            });
        }
        return out;
    } catch(e) { return []; }
}

// ── Memory of the World ────────────────────────────────────────────────────
// library.memoryoftheworld.org is a public Calibre library (about 160k books) with a JSON search at
// /search?q=, no login and no bot check. It is mostly modern books, not public domain, so it does not get
// the open-licence score bonus in scoreResult(). File URLs are built from the JSON
// (library_url + dir_path + file_name), so no extra resolve request is needed.
const MOTW_FORMAT_PREFS = ['epub', 'pdf', 'mobi', 'azw3'];

// Encode each path segment separately so the slashes stay as separators.
function motwEncodePath(path) {
    return path.split('/').map(seg => seg ? encodeURIComponent(seg) : '').join('/');
}

async function searchMemoryOfTheWorld(query, mode) {
    if (mode === 'audiobooks') return [];
    try {
        const url = `https://library.memoryoftheworld.org/search?q=${encodeURIComponent(query)}`;
        const res = await get(url, 7000, { 'Accept': 'application/json' });
        if (!res.ok) return [];
        const data = await res.json();
        const books = Array.isArray(data._items) ? data._items : [];
        const out = [];
        for (const b of books.slice(0, 10)) {
            const formats = Array.isArray(b.formats) ? b.formats : [];
            let picked = null;
            for (const pref of MOTW_FORMAT_PREFS) {
                picked = formats.find(f => f.format === pref);
                if (picked) break;
            }
            if (!picked) continue; // nothing in a downloadable format
            const base = 'https://library.memoryoftheworld.org';
            const fileUrl = base + motwEncodePath((b.library_url || '') + (picked.dir_path || '') + picked.file_name);
            const coverUrl = b.cover_url ? base + motwEncodePath((b.library_url || '') + b.cover_url) : '';
            out.push({
                title:       b.title || 'Unknown Title',
                author:      Array.isArray(b.authors) ? b.authors.join(', ') : '',
                year:        b.pubdate ? String(b.pubdate).slice(0, 4) : '',
                format:      picked.format,
                filesize:    picked.size || 0,
                language:    Array.isArray(b.languages) ? b.languages[0] : '',
                source:      'Memory of the World',
                downloadUrl: fileUrl,
                directUrl:   fileUrl,
                directReady: true,
                coverUrl,
            });
        }
        return out;
    } catch(e) { return []; }
}

// ── LibriVox ────────────────────────────────────────────────────────────────
// Public domain audiobooks read by volunteers. It has a JSON API (librivox.org/api/info), but title search
// only matches the START of a title, so we send ^query. Each result's url_zip_file is a real direct
// download (a zip of the chapter MP3s).
async function searchLibriVox(query, mode) {
    if (mode !== 'audiobooks') return [];
    try {
        // Titles match from their start and are kept without a leading article ("Raven", not "The Raven").
        // A search with the author's name in it finds nothing; the title retry in runFullSearch covers that.
        const url = 'https://librivox.org/api/feed/audiobooks/?' + new URLSearchParams({
            title: '^' + query.trim().replace(/^(the|a|an)\s+/i, ''),
            format: 'json',
            extended: '1',
            limit: '10',
        });
        const res = await get(url, 7000, { 'Accept': 'application/json' });
        if (!res.ok) return [];
        const data = await res.json();
        const books = Array.isArray(data.books) ? data.books : [];
        const out = [];
        for (const b of books) {
            if (!b.url_zip_file) continue; // not yet packaged for download
            out.push({
                title:       b.title || 'Unknown Title',
                author:      Array.isArray(b.authors) ? b.authors.map(a => [a.first_name, a.last_name].filter(Boolean).join(' ')).join(', ') : '',
                year:        b.copyright_year && b.copyright_year !== '0' ? b.copyright_year : '',
                format:      'zip',
                // The zip is LibriVox's 64 kbps MP3s, so its size follows from the running time.
                filesize:    b.totaltimesecs > 0 ? b.totaltimesecs * 8000 : 0,
                length:      b.totaltimesecs > 60 ? lengthText(b.totaltimesecs) : '',
                bitrate:     '64 kbps',
                abridged:    false, // LibriVox records whole texts
                // The readers of its sections: one for a solo reading, several for a group one.
                narrator:    [...new Set((b.sections || []).flatMap(s => (s.readers || []).map(x => x.display_name)).filter(Boolean))].slice(0, 3).join(', '),
                language:    b.language || '',
                source:      'LibriVox',
                downloadUrl: b.url_zip_file,
                directUrl:   b.url_zip_file,
                pageUrl:     b.url_librivox || '',
                directReady: true,
                coverUrl:    /archive\.org\/details\/[^/?#]+/.test(b.url_iarchive || '') ? 'https://archive.org/services/img/' + b.url_iarchive.match(/details\/([^/?#]+)/)[1] : '',
            });
        }
        return out;
    } catch(e) { return []; }
}

// ── AudiobookBay (magnet links) ──────────────────────────────────────────────
// A torrent index, not a file host. Detail pages show an Info Hash and tracker URLs but no magnet link,
// so we build one: magnet:?xt=urn:btih:HASH&dn=NAME&tr=TRACKER1&tr=TRACKER2
// audiobookbay.nl does not answer, only .lu does. Add new mirrors to ABB_MIRRORS.
const ABB_MIRRORS = ['https://audiobookbay.lu'];

async function searchAudiobookBay(query) {
    // A query with uppercase letters is redirected to the homepage (the site treats it as a bot).
    // Search is case-insensitive, so lowercase it.
    const lowerQuery = query.toLowerCase();
    let answered = false;
    for (const mirror of ABB_MIRRORS) {
        try {
            // cat=undefined,undefined matches what the site's own search box sends
            const url = `${mirror}/?s=${encodeURIComponent(lowerQuery)}&cat=undefined%2Cundefined`;
            const res = await get(url, 8000);
            answered = true;
            if (!res.ok) continue;
            const html = await res.text();
            // The homepage's "latest uploads" list uses the same class="post" markup as search results, so
            // that cannot tell a real result from a redirect. The archiveTitle heading only appears on
            // real results, so require that.
            if (!html.includes('archiveTitle')) {
                console.warn('[AudiobookBay] response had no archiveTitle heading, likely blocked or redirected');
                continue;
            }
            const results = parseAbbSearchHtml(html, mirror);
            if (results.length > 0) return results;
        } catch(e) {
            console.warn('[AudiobookBay] mirror request failed:', e && e.message ? e.message : e);
        }
    }
    // No mirror answered at all (refused or timed out): an error, not an empty answer, so the title retry
    // does not wait on it a second time and Settings shows it failing.
    if (!answered) throw new Error('AudiobookBay did not answer');
    return [];
}

function parseAbbSearchHtml(html, mirror) {
    const results = [];
    const blocks = html.split('<div class="post">').slice(1);

    for (const block of blocks) {
        const titleMatch = block.match(/<div class="postTitle"><h2><a href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
        if (!titleMatch) continue;

        let href = titleMatch[1];
        if (href.startsWith('/')) href = mirror + href;
        const title = strip(titleMatch[2]);
        if (!title) continue;

        let language = '';
        const categories = [];
        const infoMatch = block.match(/<div class="postInfo">([\s\S]*?)<\/div>/i);
        if (infoMatch) {
            // Matched on the raw HTML: stripping the tags first would run "English" and "Keywords" together.
            const langM = infoMatch[1].match(/Language:\s*([A-Za-z]+)/i);
            if (langM) language = langM[1];

            // Categories are separated by &nbsp;. Split on that, not on spaces, because some names
            // contain a space (for example "Misc. Non-fiction").
            const catMatch = infoMatch[1].match(/Category:\s*([\s\S]*?)<br/i);
            if (catMatch) {
                catMatch[1].split('&nbsp;').map(s => strip(s)).filter(Boolean).forEach(c => {
                    if (!categories.includes(c)) categories.push(c);
                });
            }
        }

        // Unlike LibGen there is no fallback cover here, so this is where the isHttpUrl check matters.
        const coverMatch = block.match(/<img src="([^"]+)"/i);
        const coverUrl = coverMatch && isHttpUrl(coverMatch[1]) ? coverMatch[1] : '';

        results.push({ title, detailUrl: href, language, categories, coverUrl });
    }

    return results.slice(0, 15);
}

// Opens each result's detail page to get the Info Hash and trackers, then builds the magnet link.
// Done in small batches: many requests at once look like abuse to the site and all time out.
const ABB_RESOLVE_BATCH_SIZE = 4;

async function resolveAbbMagnets(results, topN = 8) {
    const toResolve = results.slice(0, topN);

    for (let i = 0; i < toResolve.length; i += ABB_RESOLVE_BATCH_SIZE) {
        const batch = toResolve.slice(i, i + ABB_RESOLVE_BATCH_SIZE);
        await Promise.allSettled(batch.map(async r => {
            try {
                const res = await get(r.detailUrl, 7000);
                if (!res.ok) {
                    console.warn(`[AudiobookBay] detail page returned HTTP ${res.status}`);
                    return;
                }
                const html = await res.text();

                const hashMatch = html.match(/Info Hash:<\/td>\s*<td>([a-fA-F0-9]{40})<\/td>/i);
                if (!hashMatch) {
                    console.warn('[AudiobookBay] no Info Hash found on a detail page');
                    return;
                }
                const hash = hashMatch[1];

                const trackers = [];
                const announceMatch = html.match(/Announce URL:<\/td>\s*<td[^>]*>([^<]+)<\/td>/i);
                if (announceMatch) trackers.push(announceMatch[1].trim());
                const trackerRe = /Tracker:<\/td>\s*<td>([^<]+)<\/td>/gi;
                let tm;
                while ((tm = trackerRe.exec(html)) !== null) trackers.push(tm[1].trim());
                const uniqTrackers = [...new Set(trackers)];

                let magnet = `magnet:?xt=urn:btih:${hash}&dn=${encodeURIComponent(r.title)}`;
                uniqTrackers.forEach(t => { magnet += `&tr=${encodeURIComponent(t)}`; });

                const fmtMatch = html.match(/class=['"]format['"][^>]*>([^<]+)</i);
                const format = fmtMatch ? fmtMatch[1].trim().toLowerCase() : '';

                let filesize = 0;
                const sizeMatch = html.match(/(?:Combined File Size|File Size):<\/td>\s*<td>[\s\S]*?<span[^>]*>([\d.]+)<\/span>\s*(\w+)/i);
                if (sizeMatch) filesize = parseFilesizeBytes(sizeMatch[1], sizeMatch[2]);

                // "Written by", author span
                const authorMatch = html.match(/<span class=['"]author['"][^>]*>([^<]+)<\/span>/i);
                const author = authorMatch ? strip(authorMatch[1]) : '';

                // "Read by", one or more narrator spans
                const narrators = [];
                const narratorRe = /<span class=['"]narrator['"][^>]*>([^<]+)<\/span>/gi;
                let nm;
                while ((nm = narratorRe.exec(html)) !== null) {
                    const n = strip(nm[1]);
                    if (n && !narrators.includes(n)) narrators.push(n);
                }
                const narrator = narrators.join(', ');

                // Bitrate appears in two different template variants across postings:
                // a classed span (e.g. "Mixed") or plain text "Bit Rate: 125 kbps".
                let bitrate = '';
                const bitrateSpanMatch = html.match(/<span class=['"]bitrate['"][^>]*>([^<]+)<\/span>/i);
                if (bitrateSpanMatch) {
                    bitrate = strip(bitrateSpanMatch[1]);
                } else {
                    const bitrateTextMatch = html.match(/Bit Rate:\s*([^<\n]+?)(?:<br|\s*<\/p>)/i);
                    if (bitrateTextMatch) bitrate = strip(bitrateTextMatch[1]);
                }

                const abridgedMatch = html.match(/<span class=['"]is_abridged['"][^>]*>([^<]+)<\/span>/i);
                const abridged = abridgedMatch ? strip(abridgedMatch[1]) : '';

                r.magnet   = magnet;
                r.infoHash = hash;
                r.format   = format;
                r.filesize = filesize;
                r.author   = author;
                r.narrator = narrator;
                r.bitrate  = bitrate;
                // "Unabridged" / "Abridged" on the page; null when it does not say.
                r.abridged = /unabridged/i.test(abridged) ? false : /abridged/i.test(abridged) ? true : null;
            } catch(e) {
                console.warn('[AudiobookBay] detail request failed:', e && e.message ? e.message : e);
            }
        }));
    }

    const resolved = results.filter(r => r.magnet);
    return resolved;
}

function mapAbbResults(results) {
    return results.map(r => ({
        title:       r.title,
        author:      r.author || '',
        year:        '',
        format:      r.format || '',
        filesize:    r.filesize || 0,
        language:    r.language || '',
        source:      'AudiobookBay',
        downloadUrl: r.detailUrl,
        detailUrl:   r.detailUrl,
        magnet:      r.magnet,
        infoHash:    r.infoHash,
        coverUrl:    r.coverUrl || '',
        narrator:    r.narrator || '',
        bitrate:     r.bitrate || '',
        abridged:    typeof r.abridged === 'boolean' ? r.abridged : null,
        categories:  r.categories || [],
    }));
}

// ── AudiobooksBee ────────────────────────────────────────────────────────────
// A WordPress site. ?s= is its built-in search and also matches post text and tags, so some results are
// off-topic; scoreResult() ranks those down. The search page has no download link, so
// resolveAudiobooksBeeLinks() reads each post for its file-host link (usually rg.to, Rapidgator).

async function searchAudiobooksBee(query) {
    const url = `https://audiobooksbee.com/?s=${encodeURIComponent(query)}`;
    const res = await get(url, 8000);
    if (!res.ok) return [];
    const html = await res.text();
    return parseAudiobooksBeeSearchHtml(html);
}

function parseAudiobooksBeeSearchHtml(html) {
    const results = [];
    // Each result is a WordPress post (the theme changed from "col_item" cards to plain post articles).
    const blocks = html.split(/<article\b(?=[^>]*\b(?:id="post-|class="col_item))/).slice(1);

    for (const block of blocks) {
        const titleMatch = block.match(/<h2[^>]*><a href="([^"]+)"[^>]*>([\s\S]*?)<\/a><\/h2>/i);
        if (!titleMatch) continue;

        const href = titleMatch[1];
        let title = strip(titleMatch[2]);
        if (!title) continue;

        // Post titles look like "<Title> By <Author>". Split them so the author gets its own field,
        // like every other source (the dedup in mergeAndRank uses the author too).
        let author = '';
        const byMatch = title.match(/^(.*?)\s+By\s+(.+)$/);
        if (byMatch) { title = byMatch[1].trim(); author = byMatch[2].trim(); }

        const coverMatch = block.match(/<img[^>]*?\b(?:data-src|src)="([^"]+)"/i);
        const coverUrl = coverMatch && isHttpUrl(coverMatch[1]) ? coverMatch[1] : '';

        results.push({ title, author, detailUrl: href, downloadUrl: href, coverUrl });
    }

    return results.slice(0, 15);
}

const ABB_BEE_RESOLVE_BATCH_SIZE = 4;

async function resolveAudiobooksBeeLinks(results, topN = 5) {
    const toResolve = results.slice(0, topN);

    for (let i = 0; i < toResolve.length; i += ABB_BEE_RESOLVE_BATCH_SIZE) {
        const batch = toResolve.slice(i, i + ABB_BEE_RESOLVE_BATCH_SIZE);
        await Promise.allSettled(batch.map(async r => {
            try {
                const res = await get(r.detailUrl, 7000);
                if (!res.ok) return;
                const html = await res.text();

                // rg.to is Rapidgator's short domain: one link per post, after a "Download" label.
                // Rapidgator's free download has its own wait timer, so this is a link to a file page,
                // not a direct file.
                const linkMatch = html.match(/href="(https:\/\/rg\.to\/file\/[^"]+)"/i);
                if (!linkMatch) return;
                r.downloadUrl = linkMatch[1];

                const fmtMatch = r.downloadUrl.match(/\.(m4b|mp3|zip|flac)\.html/i);
                if (fmtMatch) r.format = fmtMatch[1].toLowerCase();
            } catch(e) {
                console.warn('[AudiobooksBee] detail request failed:', e && e.message ? e.message : e);
            }
        }));
    }

    return results;
}

function mapAudiobooksBeeResults(results) {
    return results.map(r => ({
        title:       r.title,
        author:      r.author || '',
        year:        '',
        format:      r.format || '',
        filesize:    0,
        language:    '',
        source:      'AudiobooksBee',
        downloadUrl: r.downloadUrl,
        detailUrl:   r.detailUrl,
        coverUrl:    r.coverUrl || '',
    }));
}

// Per-source routes return their results unchanged.
const okR = async (env, source, results) => ok({ source, results });

// ── Z-Library (your own account, via its app API) ───────────────────────────
// Domains rotate; the first that answers the login wins. Downloads count against the account's daily
// limit, so /dl/zlib resolves a book's file link only when the user clicks it, never for every result.
const ZLIB_DOMAINS = ['https://z-library.sk', 'https://1lib.sk', 'https://z-lib.gd', 'https://z-lib.gl', 'https://libb.la', 'https://zlib.li'];
const ZLIB_SESSION_MS = 6 * 3600 * 1000;
let zlibSession = null; // { domain, cookie, at }
let zlibError = '';
// Z-Library's domains sit behind DiamWall, a bot check with an "I'm not a robot" box. Like Anna's Archive, a
// person passes it once in the server's browser (Settings, verification view); RaveBSD never solves it itself.
const isDiamWall = t => /DiamWall/.test(t);
let zlibWall = ''; // the domain whose check is waiting for a person
export const zlibStatus = () => ({ error: zlibError, needsVerify: !!zlibWall });
// The domain whose wall was seen, else the first that answers at all (some never do).
export async function zlibVerifyUrl() {
    // The wall answers with a 307 to itself, so redirects are not followed (fetch would loop).
    if (!zlibWall) zlibWall = await Promise.any((await orderedMirrors('zlibrary', ZLIB_DOMAINS)).map(d => get(d + '/', 6000, {}, { redirect: 'manual' }).then(() => d))).catch(() => '');
    return (zlibWall || ZLIB_DOMAINS[0]) + '/s/dune';
}
export const zlibPageState = html => isDiamWall(html) ? 'captcha' : html.includes('<z-bookcard') ? 'solved' : 'loading';
export async function zlibRecheck() {
    const t0 = Date.now();
    const html = await browserGet(await zlibVerifyUrl(), { timeoutMs: 15000, isReady: t => t.includes('<z-bookcard') || (isDiamWall(t) && Date.now() - t0 > 8000) });
    const solved = !!html && !isDiamWall(html);
    if (solved) { zlibWall = ''; zlibSession = null; }
    return solved;
}
const wallError = d => { zlibWall = d; zlibError = 'Z-Library wants proof you are a person'; return Object.assign(new Error(zlibError), { wall: true }); };
const zlibConfigured = () => !!(creds.zlib && creds.zlib.email && creds.zlib.password);

async function zlibCall(domain, path, form, cookie, method = 'POST') {
    const type = method === 'POST' ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {};
    const body = method === 'POST' ? { body: form.toString() } : {};
    // The wall answers with a 307 to itself, so redirects are not followed.
    const host = domain.replace(/^https:\/\//, ''), t0 = Date.now();
    let text;
    try {
        const res = await get(domain + path, 15000, { ...type, ...(cookie ? { Cookie: cookie } : {}) }, { method, ...body, redirect: 'manual' });
        text = await res.text();
    } catch (e) { noteHost(host, false, 0, String(e.message).slice(0, 80)); throw e; } // dead domains drop down the list
    noteHost(host, true, Date.now() - t0);
    if (!isDiamWall(text)) return JSON.parse(text);
    // Walled: ask from inside the server's browser, which carries a check the user already passed.
    const b = await browserFetch(domain, path, { method, headers: type, credentials: 'include', ...body }, isDiamWall, cookie);
    if (!b || isDiamWall(b.text)) throw wallError(domain);
    if (zlibWall === domain) zlibWall = '';
    return JSON.parse(b.text);
}

async function zlibLogin() {
    const c = creds.zlib;
    const domains = c.domain ? [c.domain.replace(/\/+$/, '')] : await orderedMirrors('zlibrary', ZLIB_DOMAINS);
    for (const d of domains) {
        try {
            const j = await zlibCall(d, '/eapi/user/login', new URLSearchParams({ email: c.email, password: c.password }));
            if (j && j.success && j.user) {
                zlibError = '';
                return (zlibSession = { domain: d, cookie: `remix_userid=${j.user.id}; remix_userkey=${j.user.remix_userkey}`, at: Date.now() });
            }
            if (j && j.error) { zlibError = String(j.error).slice(0, 120); return null; } // bad login: other domains will say the same
        } catch (e) { if (e.wall) return null; /* else domain down, try the next */ }
    }
    zlibError = 'No Z-Library domain reachable';
    return null;
}

async function zlibEnsureSession() {
    if (zlibSession && Date.now() - zlibSession.at < ZLIB_SESSION_MS) return zlibSession;
    return zlibLogin();
}

// No account: the site's own search page in the background browser (its proof-of-work script runs by
// itself). Same cards a visitor sees; downloads then need the site's guest quota or a login.
export function parseZlibCards(html, domain) {
    const out = [];
    const cardRe = /<z-bookcard\s([^>]*)>([\s\S]*?)<\/z-bookcard>/g;
    let m;
    while ((m = cardRe.exec(html))) {
        const attr = n => ((m[1].match(new RegExp('\\b' + n + '="([^"]*)"')) || [])[1] || '');
        const slot = n => strip((m[2].match(new RegExp('<div slot="' + n + '">([\\s\\S]*?)</div>')) || [])[1] || '');
        const title = slot('title');
        if (!title || !attr('href') || attr('deleted') === '1') continue;
        const size = attr('filesize').match(/([\d.]+)\s*(KB|MB|GB)/i);
        out.push({
            title, author: slot('author'), year: attr('year'), language: attr('language'),
            format: attr('extension').toLowerCase(), filesize: size ? parseFilesizeBytes(size[1], size[2].toUpperCase()) : 0,
            source: 'Z-Library', downloadUrl: domain + attr('href'),
            ...(attr('download') ? { directUrl: domain + attr('download') } : {}),
            coverUrl: (isHttpUrl((m[2].match(/<img data-src="([^"]+)"/) || [])[1]) ? m[2].match(/<img data-src="([^"]+)"/)[1] : ''),
        });
    }
    return out;
}

async function searchZlibraryGuest(query) {
    for (const d of (await orderedMirrors('zlibrary', ZLIB_DOMAINS)).slice(0, 3)) {
        // The wall can also wave a browser through after a few seconds, so it only counts once it has stayed up.
        const t0 = Date.now();
        const html = await browserGet(`${d}/s/${encodeURIComponent(query)}`, { timeoutMs: 15000, isReady: h => h.includes('<z-bookcard') || (isDiamWall(h) && Date.now() - t0 > 8000) });
        if (html && isDiamWall(html)) { wallError(d); break; }
        if (html) { if (zlibWall === d) zlibWall = ''; return parseZlibCards(html, d).slice(0, 50); }
    }
    return Object.assign([], { unavailable: true });
}

async function searchZlibrary(query, mode) {
    if (mode === 'audiobooks') return [];
    if (!zlibConfigured()) return searchZlibraryGuest(query);
    const unavailable = () => Object.assign([], { unavailable: true });
    const run = async s => zlibCall(s.domain, '/eapi/book/search', new URLSearchParams({ message: query, limit: '50', page: '1' }), s.cookie);
    try {
        let s = await zlibEnsureSession();
        if (!s) return zlibWall ? unavailable() : searchZlibraryGuest(query);
        let j = await run(s);
        if (!j || !j.success) { // session expired or revoked: log in once more
            zlibSession = null;
            s = await zlibLogin();
            if (!s) return zlibWall ? unavailable() : searchZlibraryGuest(query);
            j = await run(s);
        }
        if (!j || !Array.isArray(j.books)) return searchZlibraryGuest(query);
        return j.books.map(b => ({
            title:       strip(b.title),
            author:      strip(b.author),
            year:        b.year ? String(b.year) : '',
            language:    b.language || '',
            format:      String(b.extension || '').toLowerCase(),
            filesize:    Number(b.filesize) || 0,
            source:      'Z-Library',
            downloadUrl: s.domain + (b.href || ''),
            directUrl:   `/dl/zlib?id=${encodeURIComponent(b.id)}&hash=${encodeURIComponent(b.hash)}`,
            coverUrl:    isHttpUrl(b.cover) ? b.cover : '',
        })).filter(r => r.title);
    } catch (e) { return searchZlibraryGuest(query); }
}

// The file link for one book; counts against the account's daily limit. Throws with a readable message.
export async function zlibFileLink(id, hash) {
    if (!/^\d+$/.test(id) || !/^[a-z0-9]+$/i.test(hash) || !zlibConfigured()) throw new Error('Z-Library is not set up');
    const s = await zlibEnsureSession();
    if (!s) throw new Error('Z-Library login failed: ' + zlibError);
    const j = await zlibCall(s.domain, `/eapi/book/${id}/${hash}/file`, null, s.cookie, 'GET');
    const link = j && j.file && j.file.downloadLink;
    if (!isHttpUrl(link)) throw new Error((j && j.error) ? String(j.error).slice(0, 160) : 'No download link (daily limit reached?)');
    return link;
}
async function zlibDownload(id, hash) {
    try {
        const link = await zlibFileLink(id, hash);
        return new Response(null, { status: 302, headers: { Location: link, 'Referrer-Policy': 'no-referrer' } });
    } catch (e) { return err(e.message || 'Z-Library request failed', 502); }
}

// ── Torrent files ───────────────────────────────────────────────────────────
// For a resolved magnet result, fetches its .torrent from public torrent caches on request and passes it
// through. RaveBSD does not store it. Not every torrent is cached, so this can answer 404.
const torrentCaches = hash => [`https://itorrents.org/torrent/${hash}.torrent`, `https://itorrents.net/torrent/${hash}.torrent`];

async function torrentFile(id) {
    if (resultStore.has(id) && !resultStore.get(id).infoHash) await resolveOne(id); // AudiobookBay: read when asked
    const r = resultStore.get(id);
    const hash = String((r && r.infoHash) || '').toLowerCase();
    if (!/^[a-f0-9]{40}$/.test(hash)) return err('No torrent information for this result', 404);
    for (const url of torrentCaches(hash)) {
        try {
            const res = await get(url, 20000);
            if (!res.ok) continue;
            const bytes = new Uint8Array(await res.arrayBuffer());
            // A real .torrent is a bencoded dictionary, which starts with "d". Anything else is an error page.
            if (bytes.length < 50 || bytes.length > 5e6 || bytes[0] !== 0x64) continue;
            const name = String(r.title || '').replace(/[^\w .()-]+/g, '').trim().slice(0, 80) || hash;
            return new Response(bytes, { headers: {
                'Content-Type': 'application/x-bittorrent',
                'Content-Disposition': `attachment; filename="${name}.torrent"`,
                'Cache-Control': 'no-store',
                'X-Content-Type-Options': 'nosniff',
            } });
        } catch (e) { /* try the next cache */ }
    }
    return err('No cached torrent file was found for this result. Use the magnet link instead.', 404);
}

// ── Mobilism (your own forum account) ───────────────────────────────────────
// phpBB forum: search is members-only. Results are topic links, no direct file (the Forum badge in the UI).
const MOBILISM_BASE = 'https://forum.mobilism.org';
const MOBILISM_FORUMS = {
    audiobooks: [124],
    ebooks: [1285, 122, 1345, 1328, 545, 1346, 892, 126, 1292, 1340, 1293, 1294, 121, 1295],
};
const MOBILISM_SESSION_MS = 3600 * 1000;
let mobilismSession = null; // { cookie, at }
let mobilismError = '';
export const mobilismStatus = () => ({ error: mobilismError });
const mobilismConfigured = () => !!(creds.mobilism && creds.mobilism.username && creds.mobilism.password);

// Folds a response's Set-Cookie headers into a cookie string.
function mergeCookies(prev, res) {
    const jar = new Map((prev ? prev.split('; ') : []).filter(Boolean).map(p => [p.split('=')[0], p]));
    for (const c of (res.headers.getSetCookie ? res.headers.getSetCookie() : [])) {
        const pair = c.split(';')[0];
        jar.set(pair.split('=')[0], pair);
    }
    return [...jar.values()].join('; ');
}

async function mobilismLogin() {
    const c = creds.mobilism;
    try {
        const page = await get(`${MOBILISM_BASE}/ucp.php?mode=login`, 15000);
        let cookie = mergeCookies('', page);
        const html = await page.text();
        const sid = (html.match(/name="sid" value="([a-f0-9]+)"/) || [])[1];
        // ponytail: Cloudflare's check refuses this server outright; going through the background browser
        // (as Z-Library does) would get past it if Mobilism keeps it on.
        if (!sid) { mobilismError = /Just a moment|cf-chl|challenge-platform/i.test(html) ? 'Mobilism is behind a bot check that refuses this server' : 'Login page not recognised'; return null; }
        const res = await get(`${MOBILISM_BASE}/ucp.php?mode=login&sid=${sid}`, 15000,
            { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookie },
            { method: 'POST', redirect: 'manual', body: new URLSearchParams({ username: c.username, password: c.password, login: 'Login', redirect: 'index.php', sid, autologin: 'on' }).toString() });
        cookie = mergeCookies(cookie, res);
        // phpBB sets the user-id cookie (..._u) to a real id on success, and leaves it at 1 (guest) on failure.
        const uid = (cookie.match(/_u=(\d+)/) || [])[1];
        if (!uid || uid === '1') {
            const err = ((await res.text()).match(/class="error"[^>]*>([\s\S]*?)<\/(?:div|p)>/) || [])[1];
            mobilismError = strip(err || 'Login failed').slice(0, 140);
            return null;
        }
        mobilismError = '';
        return (mobilismSession = { cookie, at: Date.now() });
    } catch (e) { mobilismError = 'Mobilism unreachable'; return null; }
}

export function parseMobilismResults(html) {
    const out = [], seen = new Set();
    const tagRe = /<a\s[^>]*class="topictitle"[^>]*>([^<]+)<\/a>/g;
    let m;
    while ((m = tagRe.exec(html))) {
        const href = (m[0].match(/href="([^"]+)"/) || [])[1] || '';
        const ids = href.match(/[?&;]f=(\d+)(?:&amp;|&)t=(\d+)/) || href.match(/[?&;]t=(\d+)/) && [null, '', href.match(/[?&;]t=(\d+)/)[1]];
        if (!ids || seen.has(ids[2])) continue;
        seen.add(ids[2]);
        const raw = strip(m[1]);
        // Uploaders tag the format at the end of the title, e.g. "... (.M4B)"
        const f = raw.match(/\s*\(\.([A-Za-z0-9/+, ]+)\)\s*$/);
        const topicUrl = `${MOBILISM_BASE}/viewtopic.php?${ids[1] ? `f=${ids[1]}&` : ''}t=${ids[2]}`;
        out.push({
            title: f ? raw.slice(0, f.index).trim() : raw, author: '', year: '',
            format: f ? f[1].trim().toLowerCase() : '', filesize: 0, language: '',
            source: 'Mobilism', topicUrl, downloadUrl: topicUrl, coverUrl: '',
        });
    }
    return out;
}

async function searchMobilism(query, mode) {
    if (!mobilismConfigured()) return [];
    const unavailable = () => Object.assign([], { unavailable: true });
    const forums = MOBILISM_FORUMS[mode];
    if (!forums) return [];
    const run = async s => {
        const qs = new URLSearchParams({ keywords: query, terms: 'all', sr: 'topics', sf: 'titleonly' });
        forums.forEach(f => qs.append('fid[]', String(f)));
        const res = await get(`${MOBILISM_BASE}/search.php?${qs}`, 20000, { Cookie: s.cookie });
        return res.text();
    };
    try {
        let s = mobilismSession && Date.now() - mobilismSession.at < MOBILISM_SESSION_MS ? mobilismSession : await mobilismLogin();
        if (!s) return unavailable();
        let html = await run(s);
        if (/not permitted to use the search system/i.test(html)) { // session expired
            mobilismSession = null;
            s = await mobilismLogin();
            if (!s) return unavailable();
            html = await run(s);
        }
        if (/cannot make another search so soon/i.test(html)) return unavailable(); // phpBB flood control
        return parseMobilismResults(html).slice(0, 25);
    } catch (e) { return unavailable(); }
}

// ── Source registry ─────────────────────────────────────────────────────────
// Every library, once. Searches, counts, per-source routes, /resolve, the admin panel's list and the page's
// labels all come from here.
//   id          route (/search/<id>), settings key (sources.off) and meta key
//   name        as the page shows it; source: the `source` field its results carry
//   kinds       the searches it answers; applies(): false while it needs setting up (a login)
//   info, colour  what it has, for the admin panel's list
//   search(q, mode)        its results
//   resolve(rs, mode, n)   direct links for the first n results, filled in place (may return the ones to keep)
//   resolveOne(r, mode)    the direct link for one result, when the page asks (/resolve)
//   map(rs)                turns its raw results into results, after resolve
export const SOURCES = [
    { id: 'libgen', name: 'LibGen', source: 'Library Genesis', kinds: ['ebooks', 'audiobooks'], info: 'eBooks · mirrors tried in order', colour: '#FF8A65',
        // LibGen has no audiobook section: in audiobook mode only actual audio files it happens to hold count.
        search: (q, mode) => searchLibgen(q, mode).then(rs => mode === 'audiobooks' ? rs.filter(r => IA_AUDIO_EXTS.includes(String(r.format).toLowerCase())) : rs),
        resolve: (rs, mode, n) => resolveLibgenLinks(rs, n),
        resolveOne: r => r.md5 && resolveLibgenLinks([r], 1) },
    { id: 'annas', name: "Anna's Archive", source: "Anna's Archive", kinds: ['ebooks'],
        // Its `ext` filter has no audio values, so an audiobook search would only return ebooks.
        search: async (q, mode) => (mode === 'audiobooks' ? [] : searchAnnas(q, mode)),
        // Most Anna's files are also on LibGen, which has instant links.
        resolveOne: async r => {
            if (!r.md5) return;
            const t = { md5: r.md5 };
            await resolveLibgenLinks([t], 1);
            if (t.directUrl) { r.directUrl = t.directUrl; r.directFrom = 'LibGen'; }
        } },
    { id: 'welib', name: 'WeLib', source: 'WeLib', kinds: ['ebooks'], info: 'eBooks · asks for a one-time human check', colour: '#5EEAB4',
        search: q => searchWelib(q) },
    { id: 'randombook', name: 'Randombook', source: 'Randombook', kinds: ['ebooks'], info: 'eBooks · direct files', colour: '#FFC070',
        search: q => searchRandombook(q) },
    { id: 'archive', name: 'Internet Archive', source: 'Internet Archive', kinds: ['ebooks', 'audiobooks'], info: 'eBooks and audiobooks · lending items left out', colour: '#8FD0FF',
        search: (q, mode) => searchArchive(q, mode),
        resolve: (rs, mode, n) => resolveArchiveLinks(rs, mode, n),
        resolveOne: (r, mode) => resolveArchiveLinks([r], mode, 1) },
    { id: 'gutenberg', name: 'Project Gutenberg', source: 'Project Gutenberg', kinds: ['ebooks'], info: 'eBooks · public domain', colour: '#FFD54A',
        search: (q, mode) => searchGutenberg(q, mode) },
    { id: 'standardebooks', name: 'Standard Ebooks', source: 'Standard Ebooks', kinds: ['ebooks'], info: 'eBooks · public domain, carefully produced', colour: '#5EEAB4',
        search: (q, mode) => searchStandardEbooks(q, mode) },
    { id: 'wikisource', name: 'Wikisource', source: 'Wikisource', kinds: ['ebooks'], info: 'eBooks · public-domain texts, made on request', colour: '#C9C5F2',
        search: (q, mode) => searchWikisource(q, mode) },
    { id: 'libronera', name: 'Libronera', source: 'Libronera', kinds: ['ebooks'], info: 'eBooks in Spanish · source pages only', colour: '#FFB4A2',
        search: (q, mode) => searchLibronera(q, mode) },
    { id: 'ebookelo', name: 'Ebookelo', source: 'Ebookelo', kinds: ['ebooks'], info: 'eBooks, mostly Spanish · magnet links', colour: '#D68FE0',
        search: (q, mode) => searchEbookelo(q, mode),
        resolveOne: r => resolveEbookeloMagnet(r) },
    { id: 'lectulandia', name: 'Lectulandia', source: 'Lectulandia', kinds: ['ebooks'], info: 'eBooks in Spanish · EPUB', colour: '#7FB3E0',
        search: (q, mode) => searchLectulandia(q, mode),
        resolveOne: r => resolveLectulandia(r) },
    { id: 'openstax', name: 'OpenStax', source: 'OpenStax', kinds: ['ebooks'], info: 'Free textbooks', colour: '#B7A4FF',
        search: (q, mode) => searchOpenStax(q, mode) },
    { id: 'libretexts', name: 'LibreTexts', source: 'LibreTexts', kinds: ['ebooks'], info: 'Free textbooks and course pages', colour: '#A8F0FF',
        search: (q, mode) => searchLibreTexts(q, mode) },
    { id: 'memoryoftheworld', name: 'Memory of the World', source: 'Memory of the World', kinds: ['ebooks'], info: 'eBooks', colour: '#FF9FE8',
        search: (q, mode) => searchMemoryOfTheWorld(q, mode) },
    { id: 'royallib', name: 'RoyalLib', source: 'RoyalLib', kinds: ['ebooks'], info: 'eBooks', colour: '#FFC070',
        search: (q, mode) => searchRoyalLib(q, mode),
        resolve: (rs, mode, n) => resolveRoyalLibLinks(rs, n),
        resolveOne: r => resolveRoyalLibLinks([r], 1) },
    { id: 'zlibrary', name: 'Z-Library', source: 'Z-Library', kinds: ['ebooks'],
        search: (q, mode) => searchZlibrary(q, mode) },
    { id: 'mobilism', name: 'Mobilism', source: 'Mobilism', kinds: ['ebooks', 'audiobooks'], applies: () => mobilismConfigured(),
        search: (q, mode) => searchMobilism(q, mode) },
    { id: 'audiobookbay', name: 'AudiobookBay', source: 'AudiobookBay', kinds: ['audiobooks'], info: 'Audiobooks · magnet links', colour: '#2EE6F6',
        search: q => searchAudiobookBay(q),
        // Fills in the raw results' magnets; returns only those that got one.
        resolve: rs => resolveAbbMagnets(rs),
        map: rs => mapAbbResults(rs),
        resolveOne: async r => {
            const raw = { ...r, detailUrl: r.detailUrl || r.downloadUrl };
            await resolveAbbMagnets([raw], 1);
            if (raw.magnet) { r.magnet = raw.magnet; r.infoHash = raw.infoHash; }
        } },
    { id: 'librivox', name: 'LibriVox', source: 'LibriVox', kinds: ['audiobooks'], info: 'Audiobooks · volunteer recordings', colour: '#FFB4A2',
        search: (q, mode) => searchLibriVox(q, mode) },
    { id: 'audiobooksbee', name: 'AudiobooksBee', source: 'AudiobooksBee', kinds: ['audiobooks'], info: 'Audiobooks · download pages', colour: '#8FD0FF',
        search: q => searchAudiobooksBee(q),
        resolve: rs => resolveAudiobooksBeeLinks(rs),
        map: rs => mapAudiobooksBeeResults(rs),
        resolveOne: async r => {
            const raw = { ...r, detailUrl: r.detailUrl };
            if (!raw.detailUrl) return;
            await resolveAudiobooksBeeLinks([raw], 1);
            if (raw.downloadUrl) { r.downloadUrl = raw.downloadUrl; if (raw.format) r.format = raw.format; }
        } },
];
const sourceById = id => SOURCES.find(s => s.id === id);
// One source's search as /search/<id> answers it: its own results, with the first few direct links.
async function searchOne(src, query, mode) {
    let results = await src.search(query, mode);
    if (src.resolve && results.length) { const kept = await src.resolve(results, mode); if (Array.isArray(kept)) results = kept; }
    return src.map ? src.map(results) : results;
}

// ── Merge, rank, deduplicate ────────────────────────────────────────────────

// Result ids and the server-side store let the page ask for one result's direct link later
// (/resolve) without ever sending a URL for the server to fetch.
const resultStore = new Map();
const RESULT_STORE_MAX = 5000;
export const getResult = id => resultStore.get(id);
// server.js adds what it knows about each result (link type, whether it is on the shelf, where it would be filed).
let decorate = r => r;
export const setResultDecorator = fn => { decorate = fn; };
// Sources the owner switched off in Settings never run.
let sourcesOff = new Set();
export const setSourcesOff = list => { sourcesOff = new Set(list || []); };
// While the VPN tunnel is down (and Settings say to stop), searches answer with this message instead.
let searchBlocked = () => '';
export const setSearchGate = fn => { searchBlocked = fn; };
// How each source did in its most recent search: ok, unavailable, error or timeout. Shown in Settings.
export const sourceHealth = {};
// Sources whose real file link is found later through /resolve.
export const RESOLVABLE = new Set(SOURCES.filter(s => s.resolveOne).map(s => s.source));
let idSeq = 0;
export const registerResult = (r, mode) => {
    // Links from a library's page or API become the page's links and the server's downloads: web addresses only.
    for (const k of ['pageUrl', 'downloadUrl', 'detailUrl', 'directUrl', 'coverUrl', 'topicUrl']) if (r[k] && !isHttpUrl(r[k]) && !String(r[k]).startsWith('/dl/')) delete r[k];
    if (!r.id) r.id = Date.now().toString(36) + (idSeq++).toString(36);
    if (mode) r._mode = mode;
    resultStore.delete(r.id);
    resultStore.set(r.id, r);
    if (resultStore.size > RESULT_STORE_MAX) resultStore.delete(resultStore.keys().next().value);
};
// A cached search answer outlives results the store has let go of, so every answer puts its results back. The
// store's own copy wins where it still has one: it may hold a link /resolve found after the search.
const keepResults = (results, mode) => { for (const r of results || []) registerResult(resultStore.get(r.id) || r, mode); };

// Direct downloads first, then magnets, then the rest; score decides within each tier.
const linkTier = r => (r.directUrl ? 2 : r.magnet ? 1 : 0);
// Audiobook searches put AudiobookBay above everything else (its torrents are the best audiobook source).
const rankTier = (r, mode) => (mode === 'audiobooks' && r.source === 'AudiobookBay' ? 3 : linkTier(r));

// Within each group of equally relevant results with the same link tier, take one result per source in turn
// (each source keeps its own score order), so one source cannot fill the first page. Relevance always comes
// first: an unrelated book with a direct link never jumps ahead of a real match.
export function interleaveGroups(sorted, keyOf) {
    const out = [];
    for (let i = 0; i < sorted.length;) {
        const k = keyOf(sorted[i]);
        let j = i;
        while (j < sorted.length && keyOf(sorted[j]) === k) j++;
        const queues = new Map();
        for (const r of sorted.slice(i, j)) { if (!queues.has(r.source)) queues.set(r.source, []); queues.get(r.source).push(r); }
        const lists = [...queues.values()];
        for (let n = 0; lists.some(l => n < l.length); n++) for (const l of lists) if (n < l.length) out.push(l[n]);
        i = j;
    }
    return out;
}

// Advanced search filters. Results with no year or format are kept, they may just not say.
const keepResult = (r, o) =>
    (!o.formats.length || !r.format || o.formats.includes(String(r.format).toLowerCase().replace(/^\./, '')))
    && (!o.yearFrom || !(parseInt(r.year) > 0) || (parseInt(r.year) >= o.yearFrom && parseInt(r.year) <= o.yearTo))
    && (!o.lang || !r.language || langOf(r.language) === langOf(o.lang));
// Sources say a language as "English", "en" or "eng"; all of them mean the same here.
export const LANGS = { en: 'english|eng', es: 'spanish|spa|español|espanol', fr: 'french|fra|fre|français|francais', de: 'german|deu|ger|deutsch',
    it: 'italian|ita|italiano', pt: 'portuguese|por|português|portugues', ru: 'russian|rus|русский', ja: 'japanese|jpn|日本語', zh: 'chinese|zho|chi|中文', nl: 'dutch|nld|dut', pl: 'polish|pol' };
export const langOf = l => { const s = String(l).trim().toLowerCase(); for (const [k, v] of Object.entries(LANGS)) if (s === k || s.startsWith(k + '-') || v.split('|').includes(s)) return k; return s; };

export function parseOpts(url) {
    const list = k => (url.searchParams.get(k) || '').split(',').map(x => x.trim().toLowerCase()).filter(Boolean);
    const y = (url.searchParams.get('year') || '').match(/^\s*(\d{4})(?:\s*-\s*(\d{4}))?\s*$/);
    // Letters in any script ("español", "русский") and the hyphen of regional codes ("pt-br").
    const lang = (url.searchParams.get('lang') || '').trim().toLowerCase().replace(/[^\p{L}\p{M}-]/gu, '').replace(/^-+|-+$/g, '').slice(0, 20);
    const title = (url.searchParams.get('q') && url.searchParams.get('title') || '').trim().slice(0, 300);
    return { formats: list('formats'), sources: list('sources'), yearFrom: y ? +y[1] : 0, yearTo: y ? +(y[2] || y[1]) : 0, lang, title };
}
const optsKey = o => (o && (o.formats.length || o.sources.length || o.yearFrom || o.lang || o.title)) ? JSON.stringify(o) : '';

function mergeAndRank(all, query, mode, opts) {
    if (opts) all = all.filter(r => keepResult(r, opts));
    const isbn = isIsbnQuery(query);
    const phrase = fold(query);
    all.forEach(r => {
        r._score = scoreResult(r, query);
        r._band = isbn ? 3 : relevanceBand(r, query);
        // With the author's name in the search, the title is judged against the rest of it.
        const p = r._band === 3 ? (opts && opts.title ? fold(opts.title) : withoutAuthor(r, query)) || phrase : phrase;
        // The search as a whole phrase in the title beats having all the words scattered about.
        if (r._band === 3 && p && fold(r.title).includes(p)) r._band = 4;
        // And a title that is exactly the search (ignoring a series prefix or subtitle) beats both.
        if (r._band === 4 && fold(String(r.title).replace(/^.*·\s*/, '').replace(/\s*[:(\[].*$/, '')) === p) r._band = 5;
    });
    // Unrelated results go, unless nothing matches at all (then the closest are still better than nothing).
    let pool = all.filter(r => r._band > 0);
    if (!pool.length) pool = all;
    pool.sort((a, b) => b._band - a._band || rankTier(b, mode) - rankTier(a, mode) || b._score - a._score);
    const seen = new Set();
    const out = interleaveGroups(pool, r => r._band + '|' + rankTier(r, mode)).filter(r => {
        // Source and format are part of the key so other sources and formats of the same book stay visible.
        const key = ((r.title||'') + '|' + (r.author||'') + '|' + (r.source||'') + '|' + (r.format||'')).toLowerCase().replace(/\s+/g,' ').trim();
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
    });
    out.forEach(r => { registerResult(r, mode); decorate(r); });
    return out;
}

// LibGen download keys expire, so a download asks for a fresh one just before it starts.
// skip: mirror origins whose link just failed. Their 500s come and go one mirror at a time.
export async function freshLibgenLink(md5, skip = []) {
    if (!/^[a-f0-9]{32}$/i.test(md5 || '')) return '';
    const t = { md5 };
    await resolveLibgenLinks([t], 1, skip);
    return t.directUrl || '';
}

// Finds one result's direct link. The page calls this for each result through /resolve.
const resolving = new Map();
export async function resolveOne(id) {
    const r = resultStore.get(id);
    if (!r) return null;
    if (r.directUrl || r.magnet) return decorate(r); // fresh shelf marks, job and naming, not the search's
    if (!resolving.has(id)) {
        resolving.set(id, (async () => {
            const src = SOURCES.find(s => s.source === r.source);
            if (src && src.resolveOne) await src.resolveOne(r, r._mode || 'ebooks');
            resolving.delete(id);
        })().catch(() => resolving.delete(id)));
    }
    await resolving.get(id);
    r._resolved = true;
    return decorate(r);
}

// resolveTopN limits how many results get a direct link in non-streaming searches (each costs a request).
// The page gives up after 45s, so the deadlines below stay under that. Partial results beat none.
const SEARCH_DEADLINE_MS = 30000;
const RESOLVE_DEADLINE_MS = 12000;
// The retry by title words shares the search's time: what is left of it, or at least a few seconds.
const TITLE_RETRY_MIN_MS = 5000;
export const titleRetryMs = (started, now = Date.now()) => Math.max(TITLE_RETRY_MIN_MS, SEARCH_DEADLINE_MS - (now - started));

// onProgress is optional. The streaming route passes it and receives {sources:[names]} once, then
// {done, count, status, results} each time a source finishes (results is the merged list so far).
async function runFullSearch(query, mode, resolveTopN, env, onProgress, opts) {
    opts = opts || { formats: [], sources: [], yearFrom: 0, yearTo: 0 };
    const started = Date.now();
    // Each source is a named job, so adding or skipping one never shifts positions.
    // With advanced search the user can pick sources, and unchosen ones never run.
    const jobs = [];
    for (const s of SOURCES) {
        if (!s.kinds.includes(mode) || (s.applies && !s.applies()) || sourcesOff.has(s.id) || (opts.sources.length && !opts.sources.includes(s.id))) continue;
        const fn = q => s.search(q, mode);
        jobs.push({ name: s.id, fn, run: fn(query) });
    }

    // Streaming callers (the page) get results as each source finishes and ask for direct links
    // afterwards through /resolve. Plain callers (the JSON API) wait for direct links before the reply.
    const streaming = !!onProgress;
    const norm = (name, v) => { const s = sourceById(name); return s && s.map ? s.map(v) : v; };
    const got = {};
    let finished = false;
    const snapshot = () => mergeAndRank([].concat(...Object.values(got).map(v => v.slice())), query, mode, opts);
    // Plain callers: a source's direct links are looked up as soon as its own search answers, so they no longer
    // wait for the slowest library. resolveAbbMagnets fills in the raw AudiobookBay objects before norm().
    const resolveJobs = [];
    const resolveSoon = (name, v) => { const s = sourceById(name); if (!streaming && v.length && s && s.resolve) resolveJobs.push(s.resolve(v, mode, resolveTopN).catch(() => {})); };

    if (onProgress) onProgress({ sources: jobs.map(j => j.name) });
    const settled = await Promise.allSettled(jobs.map(j => {
        let reported = false;
        const report = (v, count, status) => {
            if (reported) return;
            reported = true;
            sourceHealth[j.name] = { status, at: Date.now(), ms: Date.now() - started };
            if (!streaming || finished) return;
            got[j.name] = norm(j.name, v);
            onProgress({ done: j.name, count, status, results: snapshot() });
        };
        j.run.then(v => report(v, v.length, v.unavailable ? 'unavailable' : 'ok'), () => report([], 0, 'error'));
        return withDeadline(j.run, SEARCH_DEADLINE_MS, []).then(v => { report([], 0, 'timeout'); resolveSoon(j.name, v); return v; });
    }));
    const byName = {};
    jobs.forEach((j, i) => { byName[j.name] = settled[i].status === 'fulfilled' ? settled[i].value : []; });
    // "dune frank herbert": some libraries find nothing once the author's name is in the search. Those that
    // answered empty are asked again with just the title words (advanced search's Title, or the search
    // without the top match's author).
    const titleQ = opts.title || titleWordsOf(query, [].concat(...Object.values(byName)));
    const empty = jobs.filter(j => !byName[j.name].length && sourceHealth[j.name] && sourceHealth[j.name].status === 'ok');
    if (titleQ && fold(titleQ) !== fold(query) && empty.length) {
        const left = titleRetryMs(started);
        await Promise.allSettled(empty.map(j => withDeadline(j.fn(titleQ), left, []).then(v => {
            if (!v.length || finished) return;
            byName[j.name] = v;
            resolveSoon(j.name, v);
            sourceHealth[j.name] = { status: 'ok', at: Date.now(), ms: Date.now() - started };
            if (streaming) { got[j.name] = norm(j.name, v); onProgress({ done: j.name, count: v.length, status: 'ok', results: snapshot() }); }
        }).catch(() => {})));
    }
    const count = n => (byName[n] || []).length;
    const meta = () => Object.fromEntries(SOURCES.map(s => [s.id, count(s.id)]));

    if (streaming) {
        finished = true;
        jobs.forEach(j => { if (!got[j.name]) got[j.name] = norm(j.name, byName[j.name] || []); });
        return { results: snapshot(), meta: meta() };
    }

    // The lookups started by resolveSoon get RESOLVE_DEADLINE_MS more once every search is in, as before.
    await withDeadline(Promise.allSettled(resolveJobs), RESOLVE_DEADLINE_MS, null);
    jobs.forEach(j => { got[j.name] = norm(j.name, byName[j.name] || []); });
    return { results: snapshot(), meta: meta() };
}

// ── Search cache ────────────────────────────────────────────────────────────
// /search/all answers are kept in memory for 10 minutes (see the caches shim in src/server.js).
const SEARCH_EDGE_TTL_S = 600;
// LibGen is the main source and sometimes fails for a moment. If it returned nothing, cache for 1 minute only.
const degradedTtl = meta => (meta && meta.libgen > 0 ? SEARCH_EDGE_TTL_S : 60);
const searchCacheKey = (mode, query, opts) =>
    'https://edge-cache.internal/search/all?mode=' + encodeURIComponent(mode) + '&q=' + encodeURIComponent((query || '').trim().toLowerCase().slice(0, 200))
    + (optsKey(opts) ? '&o=' + encodeURIComponent(optsKey(opts)) : '')
    // Switching a source off must not be hidden by a remembered answer.
    + (sourcesOff.size ? '&off=' + [...sourcesOff].sort().join(',') : '');

// The whole answer (/search/all without stream, and /api/v1/search). The cache holds every result, shared
// with the streamed search; links=direct and the libraries count are applied on the way out.
async function plainSearch(url, mode, query, opts, env, ctx) {
    const res = await withEdgeCache(searchCacheKey(mode, query, opts), ctx, SEARCH_EDGE_TTL_S, async () => {
        const { results, meta } = await runFullSearch(query, mode, undefined, env, undefined, opts);
        return [ok({ source: 'all', results, meta }), results.length > 0 && degradedTtl(meta)];
    });
    const out = await res.json();
    keepResults(out.results, mode);
    // links=direct: only results with a file link (no source pages, no magnets).
    if (url.searchParams.get('links') === 'direct') out.results = out.results.filter(r => r.directUrl);
    const names = Object.keys(out.meta || {});
    out.libraries = { answered: names.filter(n => out.meta[n] > 0).length, total: names.length };
    return ok(out);
}

// ── Router ──────────────────────────────────────────────────────────────────

export default {
    async fetch(request, env, ctx) {
        if (request.method === 'OPTIONS') return new Response(null, { headers: CORS });

        const url   = new URL(request.url);
        const path  = url.pathname;

        if (path === '/torrent') return torrentFile(url.searchParams.get('id') || '');

        if (path === '/resolve') {
            const r = await resolveOne(url.searchParams.get('id') || '');
            if (!r) return err('Unknown or expired result', 404);
            return ok({ id: r.id, directUrl: r.directUrl || '', magnet: r.magnet || '', infoHash: r.infoHash || '', downloadUrl: r.downloadUrl, format: r.format || '', filesize: r.filesize || 0, directFrom: r.directFrom || '', linkType: r.linkType, fileAs: r.fileAs, onShelf: r.onShelf, length: r.length || '', bitrate: r.bitrate || '', tracks: r.tracks || 0, abridged: r.abridged ?? null, narrator: r.narrator || ''});
        }
        if (path === '/dl/zlib') return zlibDownload(url.searchParams.get('id') || '', url.searchParams.get('hash') || '');

        // q, or title and author given separately (advanced search / API callers)
        const query = (url.searchParams.get('q') || [url.searchParams.get('title'), url.searchParams.get('author')].filter(Boolean).join(' ')).trim().slice(0, 300);
        const mode  = url.searchParams.get('mode') === 'audiobooks' || /^audio/.test(url.searchParams.get('kind') || '') ? 'audiobooks' : 'ebooks';
        const opts  = parseOpts(url);

        if (!query) return err('No query provided', 400);
        const blocked = searchBlocked();
        if (blocked) return err(blocked, 503);

        try {
            const one = path.startsWith('/search/') && sourceById(path.slice(8));
            if (one) return okR(env, one.id, await searchOne(one, query, mode));

            if (path === '/search/all') {
                // stream=1 sends one JSON object per line: progress events, then a final {final: {...}} line
                // with the full result. The page uses it to show results as each source finishes.
                // A cached answer is sent as plain JSON instead.
                if (url.searchParams.get('stream') === '1') {
                    const key = searchCacheKey(mode, query, opts);
                    const hit = await edgeGet(key);
                    if (hit) { const out = await hit.json(); keepResults(out.results, mode); return ok(out); }
                    const ts = new TransformStream();
                    const writer = ts.writable.getWriter();
                    const enc = new TextEncoder();
                    const send = o => writer.write(enc.encode(JSON.stringify(o) + '\n')).catch(() => {});
                    ctx.waitUntil((async () => {
                        try {
                            const { results, meta } = await runFullSearch(query, mode, undefined, env, send, opts);
                            await send({ final: { source: 'all', results, meta } });
                            if (results.length > 0) edgePut(key, ctx, degradedTtl(meta), ok({ source: 'all', results, meta }));
                        } catch (e) {
                            await send({ error: String(e && e.message || e) });
                        } finally { writer.close().catch(() => {}); }
                    })());
                    return new Response(ts.readable, { headers: Object.assign({}, CORS, { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store' }) });
                }

                return plainSearch(url, mode, query, opts, env, ctx);
            }

            if (path === '/api/v1/search') {
                if (!apiKeyOk(request, env)) return err('Missing or invalid X-API-Key', 401);
                return plainSearch(url, mode, query, opts, env, ctx);
            }

            return err('Unknown endpoint', 404);
        } catch(e) {
            return err('Search error: ' + e.message);
        }
    },
};
