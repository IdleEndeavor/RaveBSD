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
//   1. Write searchX(query, mode) that returns an array of results. Use get() for requests. When the site does not
//      answer, throw or return noAnswer(): [] means it answered and has nothing.
//   2. A result has: title, author, year, format, filesize (bytes), language, source (display name),
//      downloadUrl, coverUrl. Optional: directUrl (a real file link), pageUrl (the source's own page, when
//      downloadUrl is the file itself), magnet, infoHash, md5.
//   3. Add one entry to SOURCES (see "Source registry"): its search, and resolve/resolveOne if its real file
//      links need another request. Searches, counts, /search/<id>, /resolve, the admin panel and the page's
//      labels all read it. Add a test for any parsing you wrote.
// Search results never leave this server as links to fetch: downloads go by result id (src/jobs.js).

import { browserGet, browserDownload, browserFetch, browserAvailable, verifyWindowOpen, signOut, givenUp } from './browser.js';
import { splitTitle, postDetails, isFileHost, fileGone, saysGone, answerGone } from './links.js';
import { tidyAll, doubtful, settle, samePerson, languageOf, english } from './tidy.js';
import { remember } from './rename.js';
import { pickAuthor } from './ai.js';
import { slumOrder } from './slum.js';
import { assertPublicUrl, fetchPublic, pinnedFetch, readCapped, redirectInit } from './netguard.js';
import fs from 'node:fs';
import crypto from 'node:crypto';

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
function noteHost(host, ok, ms) {
    const h = hostHealth.get(host) || { fails: 0, coolUntil: 0, avgMs: null };
    if (ok) { h.fails = 0; h.avgMs = h.avgMs == null ? ms : h.avgMs * 0.7 + ms * 0.3; }
    else if (++h.fails >= 3) { h.coolUntil = Date.now() + HOST_COOLDOWN_MS; h.fails = 0; }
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
export function fetchFirstValid(mirrors, buildUrl, validate, { ms = 7000, hedge = 2, headers = {}, read = res => res.text(), patient = false } = {}) {
    // Every one of them has been failing: still asked, but nobody waits long for it.
    if (!patient && mirrors.every(m => (hostHealth.get(m.replace(/^https:\/\//, '')) || {}).coolUntil > Date.now())) ms = Math.min(ms, 5000);
    const attempt = async m => {
        const t0 = Date.now(), host = m.replace(/^https:\/\//, '');
        try {
            const res = await get(buildUrl(m), ms, headers);
            const text = await read(res);
            const v = validate(text, res);
            if (v === true) noteHost(host, true, Date.now() - t0);
            else if (v !== 'challenged') noteHost(host, false);
            return { v, text };
        } catch (e) { noteHost(host, false); return { v: false }; }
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
export const RAVE_UA = 'RaveBSD/3.0 (+https://github.com/IdleEndeavor/RaveBSD)';
let uaMode = 'browser';
export const setUserAgentMode = m => { uaMode = m === 'rave' ? 'rave' : 'browser'; };
export const currentUA = () => (uaMode === 'rave' ? RAVE_UA : BROWSER_UA);

// Per-source access the user supplies in settings or env: { annas: {cookie, ua, mirror},
// zlib: {email, password, domain}, mobilism: {username, password} }. Only ever sent to that source.
export const creds = {};
export const setCreds = c => {
    // Another Mobilism login, or none: the browser forgets the old one.
    const other = k => JSON.stringify(creds[k]) !== JSON.stringify((c || {})[k]);
    if (creds.mobilism && other('mobilism')) signOut('mobilism.org', /_(u|k|sid)$/); // phpBB's three
    // What the old login led to says nothing about the new one.
    if (other('mobilism')) mobilismError = '';
    if (other('zlib')) { zlibSession = null; zlibError = ''; }
    for (const k of Object.keys(creds)) delete creds[k];
    Object.assign(creds, c || {});
};

export async function get(url, ms = 7000, extra = {}, init = {}) {
    const ctrl = new AbortController(), dropped = givenUp.getStore();
    const t = setTimeout(() => ctrl.abort(), ms);
    try {
        const asked = { signal: dropped ? AbortSignal.any([ctrl.signal, dropped]) : ctrl.signal, headers: { ...asPage(), ...extra }, ...init };
        let r = await fetch(url, { ...asked, redirect: 'manual' });
        // Where a site sends the request on to is its own choice, so that is checked like a scraped link. A form stays behind.
        const to = asked.redirect !== 'manual' && r.status > 300 && r.status < 400 && r.headers.get('location');
        if (to) {
            r.body?.cancel().catch(() => {});
            const next = new URL(to, url).href;
            r = await fetchPublic(next, redirectInit(asked.body ? { ...asked, method: 'GET', body: undefined } : asked, url, next));
        }
        // Keep the timer running while the body is read. Clearing it at the headers let a mirror that sends
        // its body slowly hang text()/json() forever.
        return capped(r, () => clearTimeout(t));
    } catch(e) { clearTimeout(t); throw e; }
}
const asPage = () => ({ 'User-Agent': currentUA(), 'Accept': 'text/html,application/xhtml+xml,*/*;q=0.9', 'Accept-Language': 'en-US,en;q=0.5' });
// An answer is read up to a limit: one that never ends, or unpacks to gigabytes, would fill the server's memory. The
// biggest any library sends is 5 MB (Wolne Lektury's list).
const ANSWER_MAX = 30e6;
function capped(r, done = () => {}) {
    const all = () => readCapped(r, ANSWER_MAX).finally(done), text = () => all().then(b => new TextDecoder().decode(b));
    return Object.assign(r, { arrayBuffer: all, text, json: () => text().then(JSON.parse) });
}

// For an address that a site's own page gave: never one on this network, wherever it redirects to.
export const getPublic = (url, ms, extra = {}, init = {}) => fetchPublic(url, { headers: { ...asPage(), ...extra }, signal: AbortSignal.timeout(ms), ...init }).then(r => capped(r));

// A library that did not answer (down, slow, refusing), as opposed to one that has nothing: it is named as such, and not
// asked a second time with the title alone, which would only make everyone wait again.
const noAnswer = () => Object.assign([], { failed: true });
// One that wants a person first (a check, an account), or is left alone for a while.
const unavailable = () => Object.assign([], { unavailable: true });
// What the answer sets, to send back with the next request.
const cookiesOf = res => res.headers.getSetCookie().map(c => c.split(';')[0]).join('; ');
// For the registry: no answer when it fails, and nothing when asked for audiobooks.
const ebooksOnly = search => async (q, mode) => (mode === 'audiobooks' ? [] : search(q).catch(noAnswer));
const refused = res => (res.status >= 500 || res.status === 403 || res.status === 429 ? noAnswer() : []);

// Resolves to fallback if p hasn't settled in ms, so one slow source drops
// out of a merged result instead of holding up the rest.
export const withDeadline = (p, ms, fallback) => {
    let t; // stopped once it is no longer needed: a waiting timer keeps the whole search in memory
    return Promise.race([p, new Promise(r => { t = setTimeout(() => r(fallback), ms); })]).finally(() => clearTimeout(t));
};

// A code point from a numeric entity, or nothing for one that is not a character (out of range, or half a pair).
const entity = cp => (cp > 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff) ? String.fromCodePoint(cp) : '');
export function strip(s) {
    return (s || '')
        .replace(/<[^<>]+>/g, '')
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

    // "<b>Discworld 26</b><br>Thief of Time <i>1st ed</i>": the series, the title, the edition. A comic's issue is a link of its
    // own in there and stays with the title; a magazine has no other title.
    let series = '';
    const cleaned = titleCell
        .replace(/^\s*<b>((?:(?!<i>|<\/b>)[\s\S])*)<\/b>\s*<br[^>]*>/i, (m, b) => { series = strip(b).split(';')[0].trim(); return ''; })
        .replace(/\stitle="[^"]*"/gi, '')
        .replace(/<nobr>[\s\S]*?<\/nobr>/gi, '')
        .replace(/<font size=1[^>]*>[\s\S]*?<\/font>/gi, '')
        .replace(/<font color="green">[\s\S]*?<\/font>/gi, '')
        .replace(/(<a [^>]*>[^<]*[^<\s])\s*<i>\s*([^<]*[^<\s])\s*<\/i>/gi, (m, t, ed) => /^#|\d{4}-/.test(ed) ? m : t + (/^(e-?book|pb|hb|hc|(paper|hard|soft)(back|cover))\b/i.test(ed) ? '' : ` (${ed.split(',')[0].replace(/^(\d+)\D?$/, '$1 ed.')})`));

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

    const title = segments.join(' · ');
    return { title: title || series, series: title && series.length < 60 ? series : '', isbn };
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
const fold = remember(t => normText(String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').normalize('NFC')));
const stem = w => (w.length > 3 ? w.replace(/(?:es|s)$/, '') : w);
function queryWords(q) {
    const all = fold(q).split(' ').filter(w => w.length > 1 || /\d/.test(w));
    const key = all.filter(w => !STOP.has(w));
    return (key.length ? key : all).map(stem);
}
// One letter wrong, missing, extra or swapped with the next: "hobit", "tolkein". Short words are too alike to tell.
function slip(a, b) {
    if (a.length < 5 || b.length < 5 || a[0] !== b[0] || Math.abs(a.length - b.length) > 1 || /\d/.test(a)) return false;
    let i = 0, x = a.length, y = b.length;
    while (a[i] === b[i] && i < x) i++;
    while (x > i && y > i && a[x - 1] === b[y - 1]) { x--; y--; }
    return (x - i <= 1 && y - i <= 1) || (x - i === 2 && y - i === 2 && a[i] === b[i + 1] && a[i + 1] === b[i]);
}
const near = (words, w) => words.has(w) || [...words].some(x => slip(w, x));
// "harry poter": the results know how it is spelled. Libraries look for the word as typed, so when many answers have it with
// one letter other all the same, theirs is the right one.
export function spelled(q, results) {
    const has = new Map(), of = w => has.get(w) || 0;
    for (const r of results) for (const w of new Set(fold(r.title + ' ' + (r.author || '')).split(' '))) has.set(w, of(w) + 1);
    return fold(q).split(' ').map(w => {
        const best = [...has.keys()].filter(x => slip(w, x) && stem(w) !== stem(x)).reduce((a, x) => (of(x) > of(a) ? x : a), '');
        return of(best) > 4 && of(best) * 2 > of(w) ? best : w;
    }).join(' ');
}
export function relevance(r, q) {
    const words = queryWords(q);
    if (!words.length) return 1;
    const hay = new Set(fold([r.title, r.author, r.series].filter(Boolean).join(' ')).split(' ').map(stem));
    const hit = words.filter(w => hay.has(w)).length, close = words.filter(w => !hay.has(w) && near(hay, w)).length;
    // A near miss counts a little less, so a title with the very word always comes first, and only when most of the search
    // is there: "terry pratchett" is not looking for Terri Brown.
    return (hit + (hit + close > words.length / 2 ? close * 0.9 : 0)) / words.length;
}
// 3: every meaningful word, 2: most, 1: a fair share, 0: unrelated (dropped from the results).
const bandOf = c => (c >= 0.9 ? 3 : c >= 0.6 ? 2 : c >= 0.3 ? 1 : 0);
export const relevanceBand = (r, q) => bandOf(relevance(r, q));
// The search minus the words of this result's author's name, when that leaves something: "dune frank herbert"
// against Dune by Frank Herbert is "dune". Words also in the title stay.
function withoutAuthor(r, q) {
    const qw = fold(q).split(' ').filter(Boolean), aw = new Set(fold(r.author).split(' ')), tw = new Set(fold(r.title).split(' '));
    const rest = qw.filter(w => !near(aw, w) || tw.has(w));
    return rest.length && rest.length < qw.length ? rest.join(' ') : '';
}
// The title words of a search that names an author: what most results matching every word agree on once
// their author's name is taken out ('' when the search names no author: more titles hold all of it by themselves,
// and one record with its fields mixed up is no reason to ask every library again).
export function titleWordsOf(q, results, least = 1) {
    const votes = new Map();
    let alone = 0;
    for (const r of results) {
        const t = r.author && relevanceBand(r, q) === 3 && withoutAuthor(r, q);
        if (relevanceBand({ title: r.title }, q) === 3) alone++;
        else if (t) votes.set(t, (votes.get(t) || 0) + 1);
    }
    const [top] = [...votes].sort((a, b) => b[1] - a[1]);
    return top && top[1] >= least && top[1] > alone ? top[0] : '';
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
export function libgenSearchParams(query) {
    let isbn = isbnOf(query);
    // An ISBN-10 that ends in X finds nothing there, the same book's ISBN-13 does.
    if (/X$/.test(isbn)) { const s = '978' + isbn.slice(0, 9); isbn = s + (10 - [...s].reduce((t, c, i) => t + +c * (i % 2 ? 3 : 1), 0) % 10) % 10; }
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
    ['l','c','f','a','m','r','s'].forEach(t => params.append('topics[]', t));
    // 50 not 25: a new or common-titled book (e.g. "Hollywood, Ending", 2026) can sit
    // past LibGen's first 25 rows for its own exact title; 50 is one request still (some mirrors give 25 all the same).
    params.append('res', '50');
    params.append('filesuns', 'all');
    return params;
}

async function searchLibgen(query) {
    const params = libgenSearchParams(query);
    const found = await fetchFirstValid(
        await orderedMirrors('libgen', LIBGEN_MIRRORS),
        m => `${m}/index.php?${params}`,
        text => text.includes('tablelibgen'),
        { headers: { 'Cookie': 'covers=on' }, hedge: 3, ms: 15000 }
    );
    if (!found.text) throw new Error('LibGen did not answer');
    return parseLibgen(found.text, found.mirror);
}
export function parseLibgen(html, mirror) {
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
        const hasCover  = /<img|covers/.test(firstCell); // a book with no cover has a blank picture there
        const o = hasCover ? 1 : 0;

        // Relative thumbnail path, e.g. /covers/0/MD5-s.jpg or
        // /fictioncovers/1234000/MD5.jpg. Made absolute, used as-is.
        let coverUrl = '';
        if (hasCover) {
            const imgMatch = firstCell.match(/src="([^"]+)"/i);
            if (imgMatch && !/\/blank\./.test(imgMatch[1])) {
                const src = imgMatch[1];
                const absolute = /^https?:\/\//i.test(src) ? src : mirror + src;
                coverUrl = isHttpUrl(absolute) ? absolute : '';
            }
        }

        const titleCell = cells[1 + o] || '';
        const idMatch = titleCell.match(/href="[^"]*\?id=(\d+)/);
        if (!idMatch) continue;
        const bookId = idMatch[1];

        const { title: rawTitle, series, isbn } = parseLibgenTitleCell(titleCell);
        if (!rawTitle) continue;

        const author    = strip(cells[2 + o] || '');
        const publisher = strip(cells[3 + o] || '');
        const year      = strip(cells[4 + o] || '').replace(/\D/g, '');
        const language  = strip(cells[5 + o] || '');
        const pages     = (strip(cells[6 + o] || '').match(/[1-9]\d*/) || [''])[0]; // "276 / 276", "0 / liii, 418 pages"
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
            series,
            author:      author.length > 100 ? author.slice(0, [';', '&', ','].map(c => author.lastIndexOf(c, 99)).find(i => i > 0) || 100).trim() : author, // whole names only
            publisher,
            year:        year.slice(0, 4),
            language,
            pages,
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

// A cover, { type, buf }, or null when what is there is no picture. Throws when nothing answered.
export async function fetchCover(url, max) {
    const read = async r => {
        const type = r.headers.get('content-type') || '';
        if (r.ok && /^image\/(jpeg|png|webp|gif|avif|svg\+xml)/.test(type)) return { type, buf: await readCapped(r, max) };
        if (r.body) r.body.cancel().catch(() => {});
        return null;
    };
    const at = LIBGEN_MIRRORS.find(m => url.startsWith(m + '/'));
    if (!at) return read(await fetchPublic(url, { headers: { 'User-Agent': currentUA(), Accept: 'image/*' }, signal: AbortSignal.timeout(8000) }));
    // LibGen's mirrors have the same covers. They send an empty picture unless told which site asks, as a browser does.
    let empty = null;
    const got = await fetchFirstValid(await orderedMirrors('libgen', LIBGEN_MIRRORS), m => m + url.slice(at.length), c => (c && c.buf.length ? true : (empty ||= c, 'challenged')),
        { ms: 4000, hedge: 1, headers: { Accept: 'image/*', Referer: at + '/' }, read });
    if (!got.mirror && !got.challengedAll) throw new Error('No mirror answered');
    return got.text || empty;
}

// The ads.php page has a button linking to get.php?md5=HASH&key=KEY. We fetch ads.php for a result, read
// the key and build the direct URL. It tries a few mirrors, separate from the search mirror, because any
// mirror that serves ads.php will do.
// The same page is the library's own record of that very file: its cover and what the search leaves out.
export function readLibgenRecord(html, mirror, r = {}) {
    const cell = (String(html).match(/<td[^>]*>\s*(Title: [\s\S]*?)<\/td>/i) || [])[1] || '', out = {};
    const say = name => strip(((cell.match(new RegExp(`(?:^|<br\\s*/?>)\\s*${name}:([^<]*)`, 'i')) || [])[1] || '')).trim();
    const cover = (html.match(/<img[^>]+src="(\/[^"]*covers\/[^"]+\.(?:jpe?g|png|webp|gif))"/i) || [])[1];
    if (cover && !r.coverUrl) out.coverUrl = mirror + cover;
    const found = { series: say('Series'), author: say('Author\\(s\\)').replace(/\s+;/g, ';'), year: (say('Year').match(/\b(1[5-9]|20)\d\d\b/) || [''])[0], pages: (say('Pages').match(/^\d{1,5}/) || [''])[0] };
    for (const k of Object.keys(found)) if (found[k] && !r[k]) out[k] = found[k];
    return out;
}
// Its mirrors are two servers, and each refuses a third page at once (503): four are read at a time, each from another mirror.
const LIBGEN_LANES = Array(4).fill(Promise.resolve());
let libgenLane = 0;
async function resolveLibgenLinks(results, topN = 8, skip = []) {
    const mirrors = (await orderedMirrors('libgen', LIBGEN_MIRRORS)).filter(m => !skip.includes(m));

    const toResolve = results.slice(0, topN).filter(r => r.md5);
    await Promise.all(toResolve.map(r => { const n = libgenLane++ % LIBGEN_LANES.length; return LIBGEN_LANES[n] = LIBGEN_LANES[n].then(async () => {
        for (const adsMirror of [...mirrors.slice(n), ...mirrors.slice(0, n)].slice(0, 3)) {
            try {
                const adsUrl = `${adsMirror}/ads.php?md5=${r.md5.toLowerCase()}`;
                const res = await get(adsUrl, 5000);
                if (!res.ok) continue;
                const html = await res.text();
                Object.assign(r, readLibgenRecord(html, adsMirror, r));
                const keyMatch = html.match(/get\.php\?md5=[a-f0-9]+&(?:amp;)?key=([A-Za-z0-9]+)/i);
                if (keyMatch) {
                    r.directUrl   = `${adsMirror}/get.php?md5=${r.md5.toLowerCase()}&key=${keyMatch[1]}`;
                    r.directReady = true;
                    break;
                }
            } catch(e) { /* try next mirror */ }
        }
    }); }));
    return results;
}

// ── RoyalLib ────────────────────────────────────────────────────────────────
// The site's live search only matches the start of a title (the query "hobbit" misses "The Hobbit"), so we
// POST the real search page instead. It lists titles and authors but no downloads, so
// resolveRoyalLibLinks() opens each book page for its formats, sizes and cover (same two steps as LibGen).
let royalBlockedUntil = 0; // after many searches it shows a CAPTCHA instead, and nobody can pass it here: left alone for ten minutes
async function searchRoyalLib(query) {
    if (Date.now() < royalBlockedUntil) return noAnswer();
    const asked = await get('https://royallib.com/search/', 7000, {
        'Content-Type': 'application/x-www-form-urlencoded',
    }, {
        method: 'POST',
        body: `to=result&q=${encodeURIComponent(query)}`,
        redirect: 'manual',
    });
    if (/captcha/i.test(await asked.text())) { royalBlockedUntil = Date.now() + 600e3; return noAnswer(); }
    // The results are on the page it redirects to, for whoever brings the session cookie of this answer.
    const res = await get('https://royallib.com/search/', 7000, { Cookie: cookiesOf(asked) });
    if (!res.ok) return refused(res);
    return parseRoyalLib(await res.text());
}
export function parseRoyalLib(html) {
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
            // "Кинг Стивен", "де Сент-Экзюпери Антуан": the family name comes first.
            author:      strip(rawAuthor).replace(/^((?:\p{Ll}+ )*\S+) (.+)$/u, '$2 $1'),
            format:      '',
            filesize:    0,
            language:    /[а-яё]/i.test(title) && !/[іїєґў]/i.test(title) ? 'ru' : '',
            source:      'RoyalLib',
            downloadUrl: `https://royallib.com${bookPath}.html`,
            coverUrl:    '',
            _bookPath:   bookPath,
        });
    }
    return results;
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
            if (isGone(r, res) || !res.ok) return;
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
});
// Verification starts on a search page: that is where the site's check appears, the home page is not gated.
export const annasVerifyUrl = () => ((creds.annas && creds.annas.mirror) || slumOrder('annas', ANNAS_MIRRORS)[0]).replace(/\/+$/, '') + '/search?q=dune';
// 'solved' (real results), 'captcha' (a human check is showing), or 'loading'.
export const annasPageState = html =>
    html.includes('ddg-captcha') ? 'captcha'
    : ((html.includes('js-vim-focus') || html.includes('/md5/')) && !isDdosGuard(html)) ? 'solved' : 'loading';

async function searchAnnas(query) {
    if (Date.now() < annasBlockedUntil) return unavailable();
    // Claim the probe slot so concurrent searches don't all probe at once.
    if (annasBlockedUntil) annasBlockedUntil = Date.now() + ANNAS_PROBE_MS;

    const a = creds.annas && creds.annas.cookie ? creds.annas : null;
    const mirrors = a ? [(a.mirror || ANNAS_MIRRORS[0]).replace(/\/+$/, '')] : await orderedMirrors('annas', ANNAS_MIRRORS);
    const headers = a ? { Cookie: a.cookie, ...(a.ua ? { 'User-Agent': a.ua } : {}) } : {};
    const found = await fetchFirstValid(
        mirrors,
        m => `${m}/search?q=${encodeURIComponent(query)}`,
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
        const html = await browserGet(`${mirror}/search?q=${encodeURIComponent(query)}`, {
            timeoutMs: 15000,
            isReady: t => (t.includes('js-vim-focus') || t.includes('/md5/')) && !isDdosGuard(t) || t.includes('ddg-captcha'),
        });
        if (html && !html.includes('ddg-captcha') && !isDdosGuard(html)) { annasBlockedUntil = 0; annasExpired = false; annasNeedsVerify = false; return parseAnnasHtml(html, mirror); }
        if (!html && !a) return noAnswer(); // not there in time, which is no refusal
        annasNeedsVerify = !!html;
    }
    if (found.challengedAll) { if (a) annasExpired = true; annasBlockedUntil = Date.now() + ANNAS_BLOCK_MS; return unavailable(); }
    annasBlockedUntil = 0; // plain outage, not a challenge: try again next search
    return noAnswer();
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
let welibBlockedUntil = 0, welibNeedsVerify = false, welibAsks = false;
let welibPass = null; // { at, searches } since a person passed the check
export const welibStatus = () => ({ needsVerify: welibNeedsVerify });
export const welibVerifyUrl = () => WELIB + '/search?q=dune';
// The title says so even when a search finds nothing.
export const welibPageState = html => html.includes('id="captcha-form"') ? 'captcha' : /- Search - WeLib\s*<\/title>/.test(html) ? 'solved' : 'loading';
const welibBrowse = url => browserGet(url, { timeoutMs: 15000, isReady: t => welibPageState(t) !== 'loading' });

async function searchWelib(query) {
    if (Date.now() < welibBlockedUntil) return unavailable();
    const url = `${WELIB}/search?q=${encodeURIComponent(query)}`;
    let html = '';
    // Once it is known to ask, only the browser, which has the pass: knocking without one first would be a second search.
    if (!welibAsks) try { html = await (await get(url, 8000)).text(); } catch (e) { return noAnswer(); } // an outage, not the check
    if (welibAsks || welibPageState(html) === 'captcha') {
        if (verifyWindowOpen()) return unavailable();
        welibAsks = true;
        html = await welibBrowse(url);
        if (!html) return noAnswer(); // not there in time, which is no refusal
        if (welibPageState(html) !== 'solved') {
            welibNeedsVerify = true;
            if (welibPass) { console.log(`WeLib asks for its check again, ${Math.round((Date.now() - welibPass.at) / 60e3)} min and ${welibPass.searches} searches after it was passed.`); welibPass = null; }
            welibBlockedUntil = Date.now() + ANNAS_BLOCK_MS;
            return unavailable();
        }
    }
    welibNeedsVerify = false;
    if (welibPass) welibPass.searches++;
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

// WeLib shows pictures through a server that only lets browsers in; the address names the picture it passes on. LibGen's
// old addresses there are gone, its mirrors have the same files.
function welibCover(src) {
    let url = src;
    try { url = new URL(src).searchParams.get('url') || src; } catch (e) { /* no address at all */ }
    url = url.replace(/^https?:\/\/libgen\.(?:is|rs|st)(\/\w*covers\/\d+\/[a-f0-9]{32})(?:-[a-z])?\.jpg$/i, LIBGEN_MIRRORS[0] + '$1.jpg');
    return isHttpUrl(url) ? url : '';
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
            coverUrl: welibCover(cover),
        });
    }
    return results.slice(0, 25);
}

// ── Randombook ──────────────────────────────────────────────────────────────
// A LibGen front end with a JSON API and its own copies of the files, no login or check. It gives no MD5 in a search,
// only among the links of one book (the Anna's Archive one).
const RANDOMBOOK_FILE = /^https:\/\/libgen\.download\/api\/download\?id=(\d+)$/;
const RANDOMBOOK_MIRRORS = ['https://randombook.org', 'https://libgen.pw', 'https://libgen.xyz', 'https://libgen.me'];
async function searchRandombook(query) {
    // collection is required but does not change the answer.
    const params = new URLSearchParams({ query, collection: 'libgen', from: '0' });
    const found = await fetchFirstValid(await orderedMirrors('randombook', RANDOMBOOK_MIRRORS),
        m => `${m}/api/search/by-params?${params}`, text => text.startsWith('{"result"'), { ms: 12000 });
    return found.mirror ? parseRandombook(found.text, found.mirror) : noAnswer();
}
export function parseRandombook(text, mirror) {
    let books; try { books = JSON.parse(text).result.books; } catch (e) { return []; }
    if (!Array.isArray(books)) return [];
    const language = code => { try { return english.of(code) || code; } catch (e) { return ''; } };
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

async function randombookFile(id) {
    const found = await fetchFirstValid(await orderedMirrors('randombook', RANDOMBOOK_MIRRORS),
        m => `${m}/api/download/links-by-id?id=${id}`, text => text.startsWith('{"result"'));
    try { return randombookMd5(JSON.parse(found.text).result.links); } catch (e) { return ''; }
}
// Its search has no covers and few details. The file is LibGen's, whose record of that same file has them. Two requests
// a book, so only for the ones on screen, and remembered.
const randombookRecords = new Map();
async function randombookRecord(r) {
    const id = (String(r.directUrl).match(RANDOMBOOK_FILE) || [])[1];
    let said = randombookRecords.get(id);
    if (!said) {
        const t = { md5: await randombookFile(id) };
        await resolveLibgenLinks([t], 1);
        if (!t.directUrl) return; // no answer: not remembered
        const { coverUrl, series, author, year, pages } = t;
        randombookRecords.set(id, said = { coverUrl, series, author, year, pages });
        if (randombookRecords.size > 3000) randombookRecords.delete(randombookRecords.keys().next().value);
    }
    const had = { ...r };
    for (const [k, v] of Object.entries(said)) if (v && !r[k]) r[k] = v;
    // Its series and names are as people typed them.
    if (r.series !== had.series || r.author !== had.author) { const x = { title: r.title, author: r.author, series: r.series, language: r.language, year: r.year }; tidyAll([x]); if (r.series !== had.series) r.series = x.series; if (r.author !== had.author) r.author = x.author; }
}

// ── Internet Archive ────────────────────────────────────────────────────────

// "Audio" there is also podcasts, radio, film music and talk about books. What people upload says it is an audiobook in its
// collection, title, subject or description; what is left of the others gives itself away in its name.
const IA_AUDIOBOOK = ' AND (collection:(librivoxaudio OR audio_bookspoetry OR folksoundomy_audiobooks OR audiocitenet OR audiobook_viet) OR '
    + ['title', 'subject', 'description'].map(f => `${f}:(audiobook OR audiobooks OR "audio book" OR unabridged OR "narrated by" OR "read by" OR audiolibro OR audiolivre OR "livre audio" OR hörbuch OR hoerbuch)`).join(' OR ')
    + ') AND NOT collection:(podcasts OR radioprograms OR hifidelity OR folksoundomy_music OR folksoundomy_gamesoundtracks OR tvtunes OR audio_music OR audio_tech OR audio_news OR etree OR freemusicarchive OR netlabels)';
const NO_AUDIOBOOK = /\b(pod ?casts?|reviews?|reviewed|episodes?|s\d+ ?e\d+|soundtracks?|ost|reactions?|recaps?|theme song|remix|trailer|book ?club)\b/i;
export const isAudiobook = d => [].concat(d.collection || []).includes('librivoxaudio') || ![d.title, d.creator, d.subject].flat().some(t => NO_AUDIOBOOK.test(String(t || '')));

// Libraries list everybody who had to do with a scan: "Austen, Jane, 1775-1817", "Thomson, Hugh, 1860-1920, ill",
// "R. & R. Clark, Ltd. (1896) bkp CU-BANC". The authors, or who else there is when nobody wrote it.
export function archivePeople(creator) {
    const all = [].concat(creator || []).map(c => String(c)).filter(c => c.trim()), wrote = all.filter(c => !/\b(bkp|prt|pbl|bnd|fmo|asn|dnr|ins|engraver|printer|publisher|bookseller|binder|former owner|donor|ill|illus|illustrator|illustrations?|ed|editor|tr|trans|translator)\b\.?(\s+[A-Z-]+)?$/.test(c.replace(/(\s\w+\.?)\1$/, '$1').trim()));
    return (wrote.length ? wrote : all).map(c => c.replace(/[,\s]+\(?(?:b\.|d\.|ca\.|active)?\s*\d{4}\??\s*(?:-\s*(?:\d{4}\??)?)?\)?\.?(?=\s*(?:,|$))/g, '').replace(/,?\s+(?:joint )?(?:author|creator|writer)\.?$/i, '').trim()).filter(Boolean).join('; ');
}

async function searchArchive(query, mode) {
    const mediaType = mode === 'audiobooks' ? 'audio' : 'texts';
    // Every word in the title or the author's name: a plain search also reads descriptions, and sorted by downloads its
    // ten rows were popular recordings with nothing of the search in their names.
    const all = query.toLowerCase().match(/[\p{L}\p{M}\p{N}]+(?:['’]\p{L}+)*/gu) || [], key = all.filter(w => !STOP.has(w) && (w.length > 1 || /\d/.test(w)));
    const words = isIsbnQuery(query) || !all.length ? query : (key.length ? key : all).map(w => `(title:${w} OR creator:${w})`).join(' AND ');
    const url = `https://archive.org/advancedsearch.php?q=${encodeURIComponent(words)}+AND+mediatype:${mediaType}${mode === 'audiobooks' ? encodeURIComponent(IA_AUDIOBOOK) : ''}+AND+NOT+collection:(inlibrary+OR+printdisabled)+AND+NOT+access-restricted-item:true&fl[]=identifier,title,creator,year,date,format,downloads,language,imagecount,collection,subject&sort[]=downloads+desc&rows=${mode === 'audiobooks' ? 15 : 10}&page=1&output=json`;
    const res = await get(url, mode === 'audiobooks' ? 12000 : 6000, { 'Accept': 'application/json' }); // the long question takes it 6 seconds the first time
    if (!res.ok) return refused(res);
    const data = await res.json();
    const docs = ((data.response && data.response.docs) || []).filter(d => mode !== 'audiobooks' || isAudiobook(d));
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
            title:       [].concat(doc.title || [])[0] || 'Unknown Title',
            author:      archivePeople(doc.creator),
            year:        String(doc.year || (String(doc.date || '').match(/^(1[4-9]|20)\d\d/) || [''])[0]),
            format:      best ? ({ Text: 'txt', 'Ogg Vorbis': 'ogg' }[best] || best.toLowerCase()) : '',
            filesize:    0,
            language:    Array.isArray(doc.language) ? doc.language[0] : (doc.language || ''),
            source:      'Internet Archive',
            ...(mode !== 'audiobooks' && doc.imagecount > 0 ? { pages: String(doc.imagecount) } : {}),
            downloadUrl: `https://archive.org/details/${doc.identifier || ''}`,
            // Archive.org provides book covers via their thumbnail API
            coverUrl: doc.identifier ? `https://archive.org/services/img/${doc.identifier}` : '',
            identifier: doc.identifier || '',
        };
    });
}

// Turns an Internet Archive /details/ item into a direct /download/ file URL. The metadata endpoint
// lists every file in the item, and we pick the best one for the mode (ebook or audio formats).
const IA_EBOOK_EXTS = ['epub', 'pdf', 'mobi', 'azw3', 'djvu', 'cbz', 'cbr', 'txt'];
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
        holds: tracks.length > 1 && /mp3/i.test(fmt) ? 'mp3' : '',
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
                Object.assign(r, { directUrl: book.url, directReady: true, format: book.format, holds: book.holds, tracks: book.tracks });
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
            } else markGone(r); // taken down, or nothing in it is a book
        } catch(e) { /* leave downloadUrl pointing at the /details/ page */ }
    }));
    return results;
}

// ── Project Gutenberg ─────────────────────────────────────────────────────────
// Public-domain ebooks, searched through gutenberg.org's OPDS feed. The search answer is the direct link.
async function searchGutenberg(query) {
    // gutenberg.org's own OPDS search feed (Gutendex, the JSON mirror used before, went unreliable). Each
    // entry gives the book number, title and author; file and cover addresses follow from the number.
    const res = await get(`https://www.gutenberg.org/ebooks/search.opds/?query=${encodeURIComponent(query)}`, 8000, { 'Accept': 'application/atom+xml' });
    if (!res.ok) return refused(res);
    const xml = await res.text();
    const out = [];
    for (const e of xml.split('<entry>').slice(1)) {
        const id = (e.match(/<id>[^<]*\/ebooks\/(\d+)\.opds<\/id>/) || [])[1];
        if (!id) continue; // "sort by", "next page" and other navigation entries
        // Recordings and sheet music have no EPUB. Only their icon tells: its picture data starts differently.
        if (/base64,[\w+/]{50,110}AAAAZiS0dEAP8A/.test(e)) continue;
        const title = strip((e.match(/<title>([\s\S]*?)<\/title>/) || [])[1] || '');
        const file = `https://www.gutenberg.org/ebooks/${id}.epub3.images`;
        out.push({
            title:       title || 'Unknown Title',
            // A book without an author has its download count there.
            author:      strip((e.match(/<content type="text">([\s\S]*?)<\/content>/) || [])[1] || '').replace(/^\d+ downloads?$/i, ''),
            year:        '',
            format:      'epub',
            filesize:    0,
            // The feed names the language after the title when it is not English: "Candide (French)".
            language:    /\(\p{L}+\)$/u.test(title) ? '' : 'en',
            source:      'Project Gutenberg',
            downloadUrl: file,
            directUrl:   file,
            pageUrl:     `https://www.gutenberg.org/ebooks/${id}`,
            coverUrl:    `https://www.gutenberg.org/cache/epub/${id}/pg${id}.cover.medium.jpg`,
        });
        if (out.length >= 10) break;
    }
    return out;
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

async function searchStandardEbooks(query) {
    const res = await get(`https://standardebooks.org/ebooks?query=${encodeURIComponent(query)}&per-page=12`, 8000);
    if (!res.ok) return refused(res);
    return parseStandardEbooks(await res.text()).slice(0, 10);
}

// ── Wikisource ──────────────────────────────────────────────────────────────
// Public-domain texts transcribed by volunteers (English Wikisource). Its search mostly finds chapters
// (Title/Chapter 5) and "versions" lists, so only top-level pages with a {{header}} count, and their wikitext
// gives the author and year: one search, then one request for every candidate's wikitext. Wikisource's export
// service builds the EPUB when it is downloaded, in a few seconds.
const WIKISOURCE_API = 'https://en.wikisource.org/w/api.php';
const wikiText = s => String(s || '').replace(/\[\[(?:[^|\]]*\|)?([^\]]*)\]\]/g, '$1').replace(/\{\{[^{}]*\}\}/g, '').replace(/<[^<>]+>/g, '').replace(/'{2,}/g, '').trim().replace(/[\s,;:]+$/, '');

// pages: the API's query.pages (formatversion=2, with each page's wikitext).
// Its picture is a page's first one, mostly a drawing from the text: only one named as the cover or title page counts.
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
            coverUrl:    p.thumbnail && /cover|title/i.test(p.pageimage) ? p.thumbnail.source : '',
        });
    }
    return out;
}

async function searchWikisource(query) {
    // Wikimedia asks automated clients to say who they are.
    const headers = { 'User-Agent': RAVE_UA, 'Accept': 'application/json' };
    const found = await get(`${WIKISOURCE_API}?action=query&list=search&srsearch=${encodeURIComponent(query)}&srnamespace=0&srlimit=30&format=json&formatversion=2`, 6000, headers);
    if (!found.ok) return refused(found);
    const titles = (((await found.json()).query || {}).search || []).map(s => s.title).filter(t => !t.includes('/')).slice(0, 12);
    if (!titles.length) return [];
    const res = await get(`${WIKISOURCE_API}?action=query&prop=revisions|pageimages&rvprop=content&rvslots=main&piprop=thumbnail|name&pithumbsize=400&pilimit=20&titles=${encodeURIComponent(titles.join('|'))}&format=json&formatversion=2`, 8000, headers);
    if (!res.ok) return refused(res);
    // The API answers in its own order; keep the search's.
    const pages = (((await res.json()).query || {}).pages || []).sort((a, b) => titles.indexOf(a.title) - titles.indexOf(b.title));
    return parseWikisourcePages(pages).slice(0, 10);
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

async function searchLibronera(query) {
    const res = await get(`https://libronera.com/?s=${encodeURIComponent(query)}`, 8000);
    if (!res.ok) return refused(res);
    return parseLibronera(await res.text()).slice(0, 10);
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

async function searchEbookelo(query) {
    // An empty search answers 404.
    const res = await get(`${EBOOKELO}/search/${encodeURIComponent(query)}/page/1`, 8000);
    if (!res.ok) return refused(res);
    return parseEbookelo(await res.text()).slice(0, 10);
}

async function resolveEbookeloMagnet(r) {
    if (!r.detailUrl || !r.detailUrl.startsWith(EBOOKELO + '/download/')) return;
    try {
        const res = await get(r.detailUrl, 8000);
        if (isGone(r, res) || !res.ok) return;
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

async function searchLectulandia(query) {
    const res = await get(`${LECTULANDIA}/?s=${encodeURIComponent(query)}`, 8000);
    if (!res.ok) return refused(res);
    const html = await res.text();
    const out = parseLectulandia(html);
    // At most two author pages, for names that share a word with the search.
    const words = fold(query).split(/\s+/).filter(w => w.length > 2);
    const authors = lectulandiaAuthors(html).filter(([name]) => words.some(w => fold(name).split(/\s+/).includes(w))).slice(0, 2);
    const pages = await Promise.all(authors.map(([, p]) => get(LECTULANDIA + p, 8000).then(r => r.ok ? r.text() : '', () => '')));
    for (const r of pages.flatMap(parseLectulandia)) if (!out.some(x => x.pageUrl === r.pageUrl)) out.push(r);
    return out.slice(0, 15);
}

async function resolveLectulandia(r) {
    if (!r.pageUrl || !r.pageUrl.startsWith(LECTULANDIA + '/book/')) return;
    try {
        const res = await get(r.pageUrl, 8000);
        if (isGone(r, res) || !res.ok) return;
        const f = lectulandiaFileUrl(await res.text());
        if (f) { r.directUrl = f.url; r.format = f.format; }
    } catch(e) { /* no file link: the result keeps its page link */ }
}

// What to fetch for a file link. antupload's file page sets a session cookie and links the file, which is
// only handed over with that cookie and the page as referrer. Wikisource's EPUB maker shows browsers a bot check
// and hands the file to clients that say who they are. Other links are fetched as they are.
export async function fileRequest(url, signal) {
    // Standard Ebooks answers with a page that forwards to the file a moment later.
    if (String(url).startsWith('https://standardebooks.org/ebooks/')) {
        const res = await get(url, 15000);
        if (!/html/.test(res.headers.get('content-type') || '')) { res.body?.cancel().catch(() => {}); return { url, headers: {} }; }
        const next = ((await res.text()).match(/http-equiv="refresh" content="\d+; ?url=(\/ebooks\/[^"]+)"/) || [])[1];
        return { url: next ? 'https://standardebooks.org' + next.replace(/&amp;/g, '&') : url, headers: {} };
    }
    // Faded Page hands its files only to someone who has opened a book page (a session cookie).
    if (String(url).startsWith(FADED + '/link.php?')) {
        const page = `${FADED}/showbook.php?pid=${(String(url).match(/file=(\w+)/) || [])[1]}`;
        const res = await get(page, 10000);
        await res.text();
        return { url, headers: { Referer: page, Cookie: cookiesOf(res) } };
    }
    // Liber Liber's download page names the file.
    if (String(url).startsWith(LIBER + '/opere/download/')) {
        const next = ((await pageOf(url, 10000)).match(/https:\/\/www\.liberliber\.eu\/mediateca\/[\w./-]+\.(?:epub|pdf)/) || [])[0];
        if (!next) throw noFile('Liber Liber');
        return { url: next, headers: {} };
    }
    if (/^https:\/\/ws-export\.wmcloud\.org\//.test(String(url))) return { url, headers: { 'User-Agent': RAVE_UA } };
    if (WELIB_FILE.test(String(url))) return { url, headers: {}, res: await welibFile(url, signal) };
    const m = String(url).match(/^https?:\/\/(?:www\.)?antupload\.com\/file\/([A-Za-z0-9]+)\/?$/);
    if (!m) return { url, headers: {} };
    const page = `https://www.antupload.com/file/${m[1]}/`;
    const res = await get(page, 15000, {}, signal ? { signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]) } : {});
    if (!res.ok) { res.body?.cancel().catch(() => {}); throw answerGone(res.status) ? noFile('antupload') : new Error('antupload answered ' + res.status + '. Try again in a while.'); }
    const href = (String(await res.text()).match(/href="(\/filed\/[A-Za-z0-9]+\/[^"]*)"/) || [])[1];
    const cookie = cookiesOf(res);
    if (!href) throw noFile('antupload');
    return { url: 'https://www.antupload.com' + href.replace(/&amp;/g, '&'), headers: { Referer: page, ...(cookie ? { Cookie: cookie } : {}) } };
}

// ── Faded Page, Planet eBook ─────────────────────────────────────────────────
// Every word of the search, small ones aside, is in the text.
const hasWords = (query, text) => {
    const has = new Set(fold(text).split(' ')), want = fold(query).split(' ').filter(w => w && !/^(the|a|an|and|of|by)$/.test(w));
    return want.length > 0 && want.every(w => has.has(w));
};
const FADED = 'https://www.fadedpage.com';
// Looks through titles only; runFullSearch asks again without the author when nothing comes.
async function searchFadedPage(query) {
    const res = await get(FADED + '/csearc2.php', 8000, { 'Content-Type': 'application/x-www-form-urlencoded' }, { method: 'POST', body: new URLSearchParams({ title: query }).toString() });
    if (!res.ok) return refused(res);
    return parseFadedPage(await res.json()).slice(0, 10);
}
export const parseFadedPage = data => ((data && data.rows) || []).filter(b => /^\w+$/.test(b.pid)).map(b => ({
    title:       strip(b.title).replace(/\s*\[AKA [^\]]*\]/i, '') || 'Unknown Title',
    author:      (b.authors || []).filter(a => a.type === 'author').map(a => a.realname).join('; '),
    year:        String(b.first_publication || ''),
    format:      'epub',
    filesize:    0,
    language:    b.lang || '',
    source:      'Faded Page',
    downloadUrl: `${FADED}/showbook.php?pid=${b.pid}`,
    directUrl:   `${FADED}/link.php?file=${b.pid}.epub`,
    pageUrl:     `${FADED}/showbook.php?pid=${b.pid}`,
    coverUrl:    /^books\/[\w/.-]+$/.test(b.cover || '') ? `${FADED}/${b.cover}` : '',
}));

// What a WordPress site's own search finds, whole. art: with each post's picture.
const wordpress = async (site, query, { n = 15, what = 'posts', ms = 10000, art = false } = {}) => JSON.parse(await pageOf(`${site}/wp-json/wp/v2/${what}?${new URLSearchParams({ search: query, per_page: n, orderby: 'relevance',
    _fields: 'title,link,content,date' + (art ? ',_links,_embedded' : ''), ...(art ? { _embed: 'wp:featuredmedia' } : {}) })}`, ms));

const PLANET = 'https://www.planetebook.com';
const searchPlanetEbook = async query => parsePlanetEbook(await wordpress(PLANET, query, { n: 10 }), query);
export const parsePlanetEbook = (posts, query) => (Array.isArray(posts) ? posts : []).map(p => {
    const html = p.content.rendered, title = strip(p.title.rendered), file = (html.match(/href="(\/free-ebooks\/[\w-]+\.epub)"/) || [])[1];
    // The book's box reads "Persuasion Jane Austen, 1818 ePUB PDF MOBI".
    const box = wordsOf(html).split(/\sePUB\b/)[0];
    const by = box.startsWith(title) && box.slice(title.length).match(/^\s*([^\d]{3,60}?)\s*,\s*(\d{4})$/);
    // The first big picture is this book's cover; the one after it advertises another.
    const cover = (html.match(/<img[^>]*?\bwidth="[3-9]\d\d"[^>]*?\bsrc="(https:\/\/www\.planetebook\.com\/[^"]+)"/) || [])[1];
    return file && {
        title, author: by ? by[1] : '', year: by ? by[2] : '', format: 'epub', filesize: 0, language: 'en', source: 'Planet eBook',
        downloadUrl: p.link, directUrl: PLANET + file, pageUrl: p.link, coverUrl: cover || '',
    };
}).filter(r => r && hasWords(query, r.title + ' ' + r.author));

// ── Libraries searched through a list of all their books ─────────────────────
// These have no search of their own, or one that misses too much. Their list is read once a week and searched here,
// shortest title first: a book comes before its volumes and what was written about it.
const LIST_MS = 7 * 864e5, lists = new Map();
async function fromList(name, read, query, n = 10) {
    let l = lists.get(name);
    if (!l || Date.now() - l.at > LIST_MS) lists.set(name, l = { at: Date.now(), books: givenUp.exit(read).then(ownText) }); // read to the end, for the next search
    let books;
    try { books = await l.books; } catch (e) { lists.delete(name); throw e; }
    return books.filter(b => hasWords(query, b.title + ' ' + b.author)).sort((a, b) => a.title.length - b.title.length).slice(0, n).map(b => ({ ...b }));
}
async function pageOf(url, ms = 15000, latin1 = false) {
    const res = await get(url, ms);
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return latin1 ? new TextDecoder('windows-1252').decode(await res.arrayBuffer()) : res.text();
}

const searchLit2Go = query => fromList('lit2go', async () => parseLit2Go(await pageOf('https://etc.usf.edu/lit2go/books/')), query);
export const parseLit2Go = html => String(html || '').split('<figure>').slice(1).map(c => {
    const m = c.match(/class="title">\s*<a href="(https:\/\/etc\.usf\.edu\/lit2go\/\d+\/[^"]+)">([^<]+)</);
    return m && {
        // The link's own text is cut short.
        title: strip((c.match(/\balt="([^"]+)"/) || ['', m[2]])[1]), author: strip((c.match(/class="author">([\s\S]*?)<\/figcaption>/) || [])[1] || '').replace(/^by\s+/i, ''), year: '', format: 'mp3', filesize: 0, language: 'en',
        source: 'Lit2Go', downloadUrl: m[1], pageUrl: m[1], coverUrl: (c.match(/data-src="(https:\/\/etc\.usf\.edu\/[^"]+)"/) || [])[1] || '',
    };
}).filter(Boolean);

// Global Grey: its site map names every book's author and title in the address of the text to read online, listed next to
// the book's page. The pages of those that fit say the rest.
const GREY = 'https://www.globalgreyebooks.com/';
export function parseGreyMap(xml) {
    const texts = [], pages = [];
    for (const [, path] of String(xml || '').matchAll(/<loc>https:\/\/www\.globalgreyebooks\.com\/([\w/.-]+)<\/loc>/g)) {
        const text = path.match(/^online-[\w-]+\/([\w-]+)_complete-text\.html$/), page = path.match(/^(?:book-page\/)?([\w-]+)-ebook\.html$/), at = texts.length + pages.length;
        if (text) texts.push({ name: text[1], at }); else if (page) pages.push({ name: page[1], at, path });
    }
    const pair = (p, t) => { if (t) { p.names = t.name; texts.splice(texts.indexOf(t), 1); } };
    for (const p of pages) pair(p, texts.find(t => t.name.endsWith('_' + p.name)));
    // A page whose title is spelled out more than its text's: the nearest one left.
    for (const p of pages) if (!p.names) pair(p, texts.filter(t => Math.abs(t.at - p.at) < 4).sort((x, y) => Math.abs(x.at - p.at) - Math.abs(y.at - p.at))[0]);
    return pages.map(p => ({ title: p.name.replace(/[-_]/g, ' '), author: (p.names || '').replace(/[-_]/g, ' '), pageUrl: GREY + p.path }));
}
export function parseGreyBook(html, pageUrl) {
    const fact = k => strip((html.match(new RegExp(`<dt>${k}</dt>\\s*<dd>([\\s\\S]*?)</dd>`)) || [])[1]);
    const by = strip((html.match(/class="book-byline"[^>]*>([\s\S]*?)<\/p>/) || [])[1]).replace(/^by\s+/i, '');
    const file = (html.match(/href="(https:\/\/www\.globalgreyebooks\.com\/[^"]+\.epub)"/) || [])[1], title = strip((html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/) || [])[1]);
    return file && title ? {
        title, author: by || fact('Author'), year: (fact('First published').match(/\b\d{4}\b/) || [''])[0], format: 'epub', filesize: 0, language: 'en', source: 'Global Grey',
        ...(/^.+: No\. \d+$/.test(fact('Series')) ? { series: fact('Series').replace(': No. ', ' ') } : {}),
        downloadUrl: file, directUrl: file, pageUrl, coverUrl: (html.match(/<img\s[^>]*?src="(https:\/\/www\.globalgreyebooks\.com\/content\/book-covers[^"]+)"/) || [])[1] || '',
    } : null;
}
async function searchGlobalGrey(query) {
    // "Alice's" is "alices" in an address.
    const plain = query.replace(/['’]/g, ''), found = await fromList('globalgrey', async () => parseGreyMap(await pageOf(GREY + 'sitemap.xml')), plain, 8);
    const books = await Promise.all(found.map(b => pageOf(b.pageUrl, 8000).then(html => parseGreyBook(html, b.pageUrl)).catch(() => null)));
    return found.length && !books.some(Boolean) ? noAnswer() : books.filter((b, i) => b && hasWords(plain, `${b.title} ${b.author} ${found[i].title}`.replace(/['’]/g, '')));
}

// Project Gutenberg Australia: two long pages, the books under their writer's name ("George ORWELL (1903-1950)"). Some
// have an EPUB, many only a plain text.
const PGA = 'https://gutenberg.net.au';
export function parseGutenbergAu(html, page = PGA) {
    const out = [];
    let author = '';
    for (const [, head, item] of String(html || '').replace(/<!--[\s\S]*?-->/g, '').matchAll(/<b>([\s\S]*?)<\/b>|<li>([\s\S]*?)(?=<\/?(?:li|ul)\b)/gi)) {
        if (head) {
            const name = strip(head).replace(/\s*\([^()]*\d{3}.*$/, '').replace(/\s*\([^()]*\)/g, '').replace(/\s*[([].*$/, '');
            // Surnames are in capitals; headings without any ("Novels") stand among one writer's books.
            if (/\p{Lu}{2}/u.test(name)) author = /\b(ANONYMOUS|UNKNOWN|TITLES)\b/.test(name) ? '' : name.replace(/(\p{Lu})(\p{Lu}+)/gu, (_, a, b) => a + b.toLowerCase());
            continue;
        }
        const link = ext => { const m = item.match(new RegExp(`href=\\s*"(/[^"]+\\.${ext})"`, 'i')); return m ? new URL(strip(m[1]), PGA).href : ''; };
        const file = link('epub') || link('txt'), said = strip(item.split(/<br|<a\s[^>]*href=\s*"\/e/i)[0]).replace(/^\d+\.\s+/, '').replace(/[\s\u2013-]+$/, '');
        const [, title, year] = said.match(/^(.+?)\s*\((\d{4})\)$/) || ['', said, ''];
        if (!file || !title) continue;
        out.push({ title, author, year, format: file.endsWith('.txt') ? 'txt' : 'epub', filesize: 0, language: 'en', source: 'Project Gutenberg Australia', downloadUrl: file, directUrl: file, pageUrl: link('html') || page, coverUrl: '' });
    }
    return out;
}
const searchGutenbergAu = query => fromList('gutenbergau', async () => (await Promise.all(['/plusfifty-a-m.html', '/plusfifty-n-z.html'].map(async p => parseGutenbergAu(await pageOf(PGA + p, 20000, true), PGA + p)))).flat(), query);

// Wolne Lektury, Polish classics as eBooks and recordings. Its search knows titles only. The files' addresses follow
// from a book's own; what the list leaves out is asked for with the details.
const WOLNE = 'https://wolnelektury.pl';
export const parseWolne = (list, mode) => (Array.isArray(list) ? list : []).filter(b => /^[\w-]+$/.test(b.slug) && (mode !== 'audiobooks' || b.has_audio)).map(b => {
    const file = mode === 'audiobooks' ? `${WOLNE}/katalog/zip/${b.slug}_mp3.zip` : `${WOLNE}/media/book/epub/${b.slug}.epub`;
    return {
        title: strip(b.title), author: strip(b.author), year: '', format: mode === 'audiobooks' ? 'zip' : 'epub', ...(mode === 'audiobooks' ? { holds: 'mp3' } : {}), filesize: 0, language: 'pl', source: 'Wolne Lektury',
        downloadUrl: file, directUrl: file, pageUrl: `${WOLNE}/katalog/lektura/${b.slug}/`, coverUrl: /^[\w/.-]+$/.test(b.cover || '') ? `${WOLNE}/media/${b.cover}` : '',
    };
});
const searchWolne = async (query, mode) => parseWolne(await fromList('wolnelektury', async () => JSON.parse(await pageOf(WOLNE + '/api/books/', 25000)).map(({ title, author, slug, cover, has_audio }) => ({ title, author, slug, cover, has_audio })), query, mode === 'audiobooks' ? 40 : 10), mode).slice(0, 10);
async function wolneDetails(r) {
    const res = await get(r.pageUrl.replace('/katalog/lektura/', '/api/books/'), 8000);
    if (isGone(r, res) || !res.ok) return;
    const d = await res.json(), mp3 = (d.media || []).filter(m => m.type === 'mp3');
    r.language = languageOf(d.language) || r.language;
    if (r.holds !== 'mp3') return fileSize(r);
    const secs = iaSecs(d.audio_length), read = [...new Set(mp3.map(m => strip(m.artist)).filter(Boolean))];
    Object.assign(r, mp3.length ? { tracks: mp3.length } : {}, secs > 60 ? { length: lengthText(secs) } : {}, read.length ? { narrator: read.slice(0, 3).join(', ') } : {});
}

// ── Libraries with a feed or an API ──────────────────────────────────────────
// Some searches take one word only, or the words as one phrase: the longest one is asked for, the rest is looked for here.
const longestWord = query => fold(query).split(' ').reduce((a, b) => (b.length > a.length ? b : a), '');
const fitting = (list, query) => list.filter(r => r && hasWords(query, r.title + ' ' + r.author)).slice(0, 10);

// OPDS is the feed e-readers browse a library with: an entry for each book, with a link for each of its files.
export const parseOpds = (xml, source) => String(xml || '').split(/<entry[\s>]/).slice(1).map(e => {
    const tag = (t, s = e) => strip((s.match(new RegExp(`<${t}[^>]*>([\\s\\S]*?)</${t}>`)) || [])[1]);
    const links = [...e.matchAll(/<link\b[^>]*>/g)].map(([l]) => Object.fromEntries([...l.matchAll(/([\w:-]+)="([^"]*)"/g)].map(m => [m[1], strip(m[2])]))).filter(l => l.rel && l.type && isHttpUrl(l.href));
    const files = links.filter(l => l.rel.includes('opds-spec.org/acquisition')), format = ['epub', 'pdf', 'mobi'].find(f => files.some(l => l.type.includes(f)));
    const file = format && files.find(l => l.type.includes(format)).href, link = rel => (links.find(l => l.rel === rel) || {}).href || '';
    return file && {
        title: tag('title'), author: e.split('<author>').slice(1).map(a => tag('name', a)).filter(Boolean).join('; '), year: (tag('dcterms:issued').match(/^\d{4}/) || [''])[0], format, filesize: 0, language: tag('dcterms:language'), source,
        downloadUrl: file, directUrl: file, pageUrl: (links.find(l => l.rel === 'alternate' && l.type === 'text/html') || {}).href || '', coverUrl: link('http://opds-spec.org/image') || link('http://opds-spec.org/image/thumbnail'),
    };
}).filter(r => r && r.title);
const searchOpds = async (address, source, query, ms) => fitting(parseOpds(await pageOf(address + encodeURIComponent(longestWord(query)), ms), source), query);

// Liber Liber, Italian: eBooks and recordings are pages of one site, found by any word on them.
const LIBER = 'https://liberliber.it';
export const parseLiber = (pages, query, mode) => fitting((Array.isArray(pages) ? pages : []).map(p => {
    const html = p.content.rendered, facts = Object.fromEntries([...html.matchAll(/ll_metadati_etichetta">([^<:]+):<\/div>\s*<div class="ll_metadati_dato">([\s\S]*?)<\/div>/g)].map(m => [m[1], strip(m[2].replace(/<br\s*\/?>/g, '; '))]));
    const audio = /\[audiolibro\]/i.test(facts.titolo), of = facts['opera di riferimento'] || '', format = ['epub', 'pdf'].find(f => html.includes('type=opera_url_' + f)), op = (html.match(/opere\/download\/\?op=(\d+)/) || [])[1];
    if (!facts.titolo || !facts.autore || audio !== (mode === 'audiobooks') || !(audio ? /href="[^"]+\.mp3"/.test(html) : format && op)) return null;
    const file = audio ? '' : `${LIBER}/opere/download/?op=${op}&type=opera_url_${format}`;
    return {
        title: facts.titolo.replace(/\s*\[audiolibro\]/i, ''), author: facts.autore.replace(/\s*\(alias [^)]*\)/g, ''), year: (of.match(/,\s*[[c]*((?:1[5-9]|20)\d\d)\b/) || [])[1] || '', format: audio ? 'mp3' : format, filesize: 0, language: 'it', source: 'Liber Liber',
        ...(audio ? { tracks: new Set(html.match(/href="[^"]+\.mp3"/g)).size, narrator: [...(facts.artista || '').matchAll(/([^();]+?)\s*\(ruolo: Voce\)/g)].map(m => m[1].trim().replace(/^([^,]+),\s*(.+)$/, '$2 $1')).join(', ') } : { pages: (of.match(/\b(\d{2,4}) p\./) || [])[1] || '' }),
        downloadUrl: file || p.link, ...(file ? { directUrl: file } : {}), pageUrl: p.link, coverUrl: '',
    };
}), query);
const searchLiber = async (query, mode) => parseLiber(await wordpress(LIBER, query, { n: 20, what: 'pages', ms: 15000 }), query, mode);

// Projecto Adamastor, Portuguese. A post without a file is news.
const ADAMASTOR = 'https://projectoadamastor.org';
export const parseAdamastor = (posts, query) => fitting((Array.isArray(posts) ? posts : []).map(p => {
    const html = p.content.rendered, text = strip(html.replace(/<(br|\/p|\/li)\b[^>]*>/g, ' | ')), fact = k => (text.match(new RegExp(`${k}:\\s*([^|]+?)\\s*(?:\\||$)`)) || [])[1] || '';
    const file = [...html.matchAll(/href="(https:\/\/projectoadamastor\.org\/download\/[^"]+wpdmdl=\d+[^"]*)"/g)].map(m => strip(m[1])).find(u => !/-(mobi|pdf)\/\?/.test(u)), [name, by = ''] = strip(p.title.rendered).split(/\s+\u2014\s+/);
    return file && {
        title: fact('Título') || name, author: fact('Autor(?:es|a)?') || by, year: (fact('Data Original de Publicação').match(/\d{4}/) || [''])[0], format: 'epub', filesize: 0, language: 'pt', source: 'Projecto Adamastor',
        downloadUrl: file, directUrl: file, pageUrl: p.link, coverUrl: (html.match(/<img[^>]*\bsrc="(https:\/\/projectoadamastor\.org\/[^"]+)"/) || [])[1] || '',
    };
}), query);
const searchAdamastor = async query => parseAdamastor(await wordpress(ADAMASTOR, query), query);

// Litteraturbanken, Swedish literature. A file is named after its writer and title, or the volume it is part of.
const LITTBANK = 'https://litteraturbanken.se';
export const parseLittbank = data => ((data && data.data) || []).map(b => {
    const epub = (b.export || []).find(x => x.type === 'epub'), who = b.main_author || {}, name = b.work_titleid || String(b.titlepath || '').split('/')[0];
    // "Samlade Verk. Nationalupplaga. 23. Bland franska bönder": a volume of the collected works.
    const [, series, title] = strip(b.title).match(/^(Samlade .+?)\.\s+(\d+\.\s+.+)$/) || ['', '', strip(b.title)], volume = series && title.match(/^\d+/)[0];
    if (!epub || !who.authorid || !name) return null;
    const file = `${LITTBANK}/txt/epub/${encodeURIComponent(who.authorid + '_' + name)}.epub`, by = (b.authors || []).filter(a => !a.type).map(a => a.full_name);
    return {
        title: series ? title.replace(/^\d+\.\s+/, '') : title, author: (by.length ? by : [who.full_name]).join('; '), year: String(b.imprintyear || '').slice(0, 4), format: 'epub', filesize: epub.size || 0, language: b.language || 'sv', source: 'Litteraturbanken',
        ...(series ? { series: `${series} ${volume}` } : {}), ...(b.page_count ? { pages: String(b.page_count) } : {}),
        downloadUrl: file, directUrl: file, pageUrl: b.url ? new URL(b.url, LITTBANK).href : LITTBANK, coverUrl: '',
    };
}).filter(Boolean);
const searchLittbank = async query => parseLittbank(JSON.parse(await pageOf(`${LITTBANK}/api/list_all/etext?${new URLSearchParams({ filter_string: query, to: '20', sort_field: 'popularity|desc', include: 'title,titlepath,work_titleid,main_author,authors,export,imprintyear,language,url,page_count' })}`, 8000))).slice(0, 10);

// Thoth, the catalogue open-access publishers share. A book's file can be in several places; some of the addresses are
// pages about it, editions with a price are for sale, and copies behind a longer address (OAPEN's) are slow or refused.
const thothFile = l => { const u = l.fullTextUrl || ''; return !isHttpUrl(u) || /\/\/thoth-arch\./.test(u) ? '' : /\/catalog\/view\/\d+\/\d+\/\d+$/.test(u) ? u.replace('/catalog/view/', '/catalog/download/') : /\.(pdf|epub)(\?|$)/i.test(u) ? u : ''; };
export const parseThoth = (books, query) => fitting((Array.isArray(books) ? books : []).map(b => {
    const files = (b.publications || []).filter(p => !(p.prices || []).length).flatMap(p => (p.locations || []).map(l => ({ format: p.publicationType.toLowerCase(), url: thothFile(l), slow: /\?/.test(l.fullTextUrl) }))).filter(f => f.url).sort((x, y) => x.slow - y.slow || (x.format === 'epub' ? 0 : 1) - (y.format === 'epub' ? 0 : 1));
    // Whoever wrote it, or put it together: the main ones, where it says who they are.
    const all = b.contributions || [], main = all.filter(c => c.mainContribution), by = [main, all].flatMap(l => ['AUTHOR', 'EDITOR'].map(t => l.filter(c => c.contributionType === t))).find(l => l.length) || [];
    return files[0] && {
        title: strip(b.fullTitle), author: by.map(c => strip(c.fullName)).join('; '), year: String(b.publicationDate || '').slice(0, 4), format: files[0].format, filesize: 0, language: ((b.languages || [])[0] || {}).languageCode || '', source: 'Thoth',
        ...(b.pageCount ? { pages: String(b.pageCount) } : {}), downloadUrl: files[0].url, directUrl: files[0].url, pageUrl: isHttpUrl(b.landingPage) ? b.landingPage : '', coverUrl: isHttpUrl(b.coverUrl) ? b.coverUrl : '',
    };
}), query);
async function searchThoth(query) {
    // It looks for the words as one phrase.
    const ask = async (filter, limit) => {
        const res = await get('https://api.thoth.pub/graphql', 10000, { 'Content-Type': 'application/json', 'Accept': 'application/json' }, { method: 'POST', body: JSON.stringify({ variables: { filter, limit },
            query: 'query($filter:String,$limit:Int){books(filter:$filter,limit:$limit,workStatuses:[ACTIVE]){fullTitle publicationDate pageCount coverUrl landingPage languages{languageCode} contributions{fullName contributionType mainContribution} publications(publicationTypes:[PDF,EPUB]){publicationType prices{unitPrice} locations{fullTextUrl}}}}' }) });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return parseThoth(((await res.json()).data || {}).books, query);
    };
    const found = await ask(query, 30);
    return found.length || !/\s/.test(query.trim()) ? found : ask(longestWord(query), 60);
}

// Storynory, stories for children. A long one comes a chapter a post, and is one book here once none is missing.
function wholeSerials(list) {
    const serials = new Map();
    for (const r of list) {
        const [, name, n] = r.title.match(/^(.+?)[\s,:\u2013-]*\b(?:chapter|part) (\d+|one|two|three|four|five|six)\b/i) || [];
        if (!name) continue;
        const k = fold(name), at = +n || ['one', 'two', 'three', 'four', 'five', 'six'].indexOf(n.toLowerCase()) + 1;
        if (!serials.has(k)) serials.set(k, { name, parts: [] });
        serials.get(k).parts[at - 1] ||= r;
    }
    for (const { name, parts } of serials.values()) {
        if (parts.length < 2 || [...parts].some(p => !p)) continue;
        const { directUrl, ...first } = parts[0];
        list = [{ ...first, title: name, tracks: parts.length, pieces: parts.map(p => ({ label: p.title, mirrors: [p.directUrl] })) }, ...list.filter(r => !parts.includes(r))];
    }
    return list;
}
export const parseStorynory = (posts, query) => fitting(wholeSerials((Array.isArray(posts) ? posts : []).map(p => {
    const file = (p.content.rendered.match(/https:\/\/traffic\.libsyn\.com\/[\w./-]+\.mp3/) || [])[0], art = ((p._embedded || {})['wp:featuredmedia'] || [])[0] || {};
    return file && { title: strip(p.title.rendered), author: 'Storynory', year: String(p.date || '').slice(0, 4), format: 'mp3', filesize: 0, language: 'en', source: 'Storynory', downloadUrl: file, directUrl: file, pageUrl: p.link, coverUrl: isHttpUrl(art.source_url) ? art.source_url : '' };
}).filter(Boolean)), query);
const searchStorynory = async query => parseStorynory(await wordpress('https://www.storynory.com', query, { n: 100, art: true }), query);

// ── Details looked up after the search ───────────────────────────────────────
// A Mobilism post spells out the size, length, reader and more, which its topic's title leaves out.
async function mobilismDetails(r) {
    if (!String(r.topicUrl).startsWith(MOBILISM_BASE + '/viewtopic.php?')) return;
    const html = await mobilismCall(r.topicUrl.slice(MOBILISM_BASE.length)), d = postDetails(postText(html));
    if (!/class="content"/.test(html) && saysGone(wordsOf(html).slice(0, 1500))) return markGone(r); // "The requested topic does not exist."
    r.coverUrl ||= postCover(html);
    for (const k of ['filesize', 'length', 'bitrate', 'narrator', 'year', 'abridged']) if (d[k] !== undefined && !r[k]) r[k] = d[k];
}
// The first picture in a post, not counting the forum's own (smilies, buttons).
export const postCover = html => [...(String(html || '').split(/<div[^>]*class="content"[^>]*>/)[1] || '').slice(0, 20000).matchAll(/<img[^>]+src="(https?:\/\/[^"]+)"/g)].map(m => strip(m[1])).find(u => !/\/\/([\w-]+\.)*mobilism\.|smil(e|ies)|button|banner/i.test(u)) || '';
export const postText = (html, start = /<div[^>]*class="content"[^>]*>/) => (String(html || '').split(start)[1] || '').slice(0, 20000).replace(/\s*\n\s*/g, ' ').replace(/<br\s*\/?>|<\/(p|div|li)>/gi, '\n').split('\n').map(l => strip(l).trim()).filter(Boolean).join('\n');
// How big the file is, from the site that has it.
async function fileSize(r) {
    if (r.filesize || !r.directUrl) return;
    const q = await fileRequest(r.directUrl).catch(e => { if (e.gone) markGone(r); throw e; }), faded = r.source === 'Faded Page';
    const res = await getPublic(q.url, 10000, { ...q.headers, 'Accept-Encoding': 'identity' }, faded ? {} : { method: 'HEAD' });
    if (isGone(r, res)) { await res.text(); return; }
    let n = 0;
    if (res.ok && !/html/.test(res.headers.get('content-type') || '')) n = Number(res.headers.get('content-length')) || 0;
    // Faded Page never says, and its books are a few hundred kB: counted by reading one.
    if (faded && res.ok && !n && !/html/.test(res.headers.get('content-type') || '')) { for await (const c of res.body) if ((n += c.length) > 2e7) { n = 0; break; } }
    else await res.text();
    if (n > 1000) r.filesize = n;
}
// "Páginas: 412", "Publicado en: 1965", "787 páginas aprox.", "Year Published: 1892": what a book's own page says.
async function pageDetails(r) {
    const res = await getPublic(r.pageUrl, 8000);
    if (!isGone(r, res) && res.ok) Object.assign(r, readDetails(await res.text(), r));
}
// "Emma" by Jane Austen is a novel published in 1815: where only the text about a book says when it came out.
function saidYear(html, r) {
    if (!/^(Project Gutenberg|Standard Ebooks)$/.test(r.source)) return '';
    const text = strip(html.replace(/<(script|style)[\s\S]*?(?:<\/\1>|$)/g, ' ').replace(/<[^<>]+>/g, ' ')).replace(/\s+/g, ' '), name = String(r.title || '').split(/[:;(]/)[0];
    const s = text.split(/(?<=[.?!]) /).find(x => hasWords(name, x) && /\bpublished\b[^.,;]{0,25}? in (?:\p{L}+ )?1\d{3}\b/u.test(x));
    return s ? s.match(/\bpublished\b[^.,;]{0,25}? in (?:\p{L}+ )?(1\d{3})\b/u)[1] : '';
}
export function readDetails(html, r = {}) {
    // "Varios autores" on Ebookelo is a book with two; its page names the first.
    const by = /^(varios|various) /i.test(r.author || '') && (html.match(/M[áa]s libros de\s+([^<»&]{3,60}?)\s*(?:<|»|&)/) || [])[1];
    const pages = (html.match(/P[áa]ginas:\s*(\d{1,5})\b/i) || html.match(/\b(\d{1,5}) p[áa]ginas aprox/i) || [])[1], year = (html.match(/(?:Publicado en|Year Published):(?:\s|<[^>]*>)*(\d{4})\b/i) || html.match(/\/category\/anos\/(\d{4})\/" class="ast-button/) || [])[1] || saidYear(html, r);
    return { ...(pages && !r.pages ? { pages } : {}), ...(year && !r.year ? { year } : {}), ...(by ? { author: by } : {}) };
}
// Who wrote a title that comes without its author, by what the other libraries say: at least three books of that very
// name, from two libraries or more, and four in five of them by the same writer. Never a guess.
// A book waits for this to be filed, and on a line where nothing answers a search takes 25 seconds: what is in after ten counts.
const LOOK_MS = 10e3;
const lookUp = title => { let got = []; return withDeadline(runFullSearch(title, 'ebooks', o => { got = o.results || got; }).then(d => d.results), LOOK_MS, null).then(all => all || got); };
async function writerOf(title, find) {
    const name = t => bare(fold(String(t).replace(/\s*[([][^)\]]*[)\]]\s*$/, '')));
    const same = !name(title) ? [] : (await find(title)).filter(r => r.author && r.author !== 'Various authors' && name(r.title) === name(title));
    for (const { author } of same) {
        const his = same.filter(r => wroteIt(r, author.split(', ')[0]));
        if (his.length > 2 && his.length >= same.length * 0.8 && new Set(his.map(r => r.source)).size > 1) return his.filter(r => r.author === author).length > his.length / 2 ? author : author.split(', ')[0];
    }
    return '';
}
// A book that came without its author: the source's own page says it, or its title does, read by the rules and, where
// the caller allows it, the model. Then the other libraries (find).
export async function nameBook(b, { author = '', ask = false, find } = {}) {
    if (b.author) return;
    const x = { title: b.title || '', author, series: b.series || '', language: b.language || '', year: b.year || '' };
    tidyAll([x]);
    const d = x.author ? null : doubtful([x])[0];
    if (d) {
        const n = ask ? await pickAuthor(d.parts) : null;
        // AudiobookBay's posts are named "Title - Author".
        if (n !== null || b.source === 'AudiobookBay') settle(d, n ?? d.parts.length - 1);
    }
    if (!x.author && find) x.author = await writerOf(x.title, find === true ? lookUp : find).catch(() => '');
    if (x.narrator && !b.narrator) Object.assign(b, { title: x.title, narrator: x.narrator });
    if (x.author) Object.assign(b, { title: x.title, author: x.author, ...(x.series ? { series: x.series } : {}), ...(x.year ? { year: x.year } : {}) });
}

// ── OpenStax ──────────────────────────────────────────────────────────────────
// A small list (about 130 titles) of English textbooks. There is no search endpoint, but the whole list is
// one request, so titles are matched locally. Each match needs one more request to its detail page for
// the real PDF link (pdf_url).
async function searchOpenStax(query) {
    const listRes = await get('https://openstax.org/apps/cms/api/v2/pages/?type=books.Book&limit=250', 6000, { 'Accept': 'application/json' });
    if (!listRes.ok) return refused(listRes);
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
}

// ── LibreTexts (via the LibreCommons catalog) ─────────────────────────────────
// LibreTexts has no public API, but its catalog site commons.libretexts.org does (found by watching the
// site's own search requests). Use ?searchQuery=; ?search= is silently ignored and returns the whole
// catalog. Each entry links to a ready-made full-book PDF on batch.libretexts.org.
async function searchLibreTexts(query) {
    const url = `https://commons.libretexts.org/api/v1/search/books-v2?searchQuery=${encodeURIComponent(query)}&limit=10&page=1`;
    const res = await get(url, 7000, { 'Accept': 'application/json' });
    if (!res.ok) return refused(res);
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
            language:    /espanol|\bspanish\b/i.test(b.links.online || '') ? 'es' : 'en',
            source:      'LibreTexts',
            downloadUrl: pdfUrl,
            directUrl:   pdfUrl,
            pageUrl:     (b.links && b.links.online) || '',
            directReady: true,
            coverUrl:    b.thumbnail || '',
        });
    }
    return out;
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

async function searchMemoryOfTheWorld(query) {
    const url = `https://library.memoryoftheworld.org/search?q=${encodeURIComponent(query)}`;
    const res = await get(url, 7000, { 'Accept': 'application/json' });
    if (!res.ok) return refused(res);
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
}

// ── LibriVox ────────────────────────────────────────────────────────────────
// Public domain audiobooks read by volunteers. It has a JSON API (librivox.org/api/info), but title search
// only matches the START of a title, so we send ^query. Each result's url_zip_file is a real direct
// download (a zip of the chapter MP3s).
async function searchLibriVox(query) {
    // Titles match from their start and are kept without a leading article ("Raven", not "The Raven"), authors by
    // last name. Neither finds "pride and prejudice jane austen", so the last word is tried as an author's too and
    // what it brings has to have the rest of the search in its title or author.
    const words = query.trim().replace(/^(the|a|an)\s+/i, ''), last = words.split(/\s+/).pop();
    const ask = async (by, limit) => {
        const res = await get('https://librivox.org/api/feed/audiobooks/?' + new URLSearchParams({ ...by, format: 'json', extended: '1', limit }), 9000, { 'Accept': 'application/json' });
        if (!res.ok) return refused(res); // 404: nothing found
        const { books } = await res.json();
        return Array.isArray(books) ? books : [];
    };
    const [titles, authors] = await Promise.all([ask({ title: '^' + words }, '10'), ask({ author: '^' + last }, '30').catch(() => [])]);
    if (titles.failed) return titles;
    const books = titles.concat(authors.filter(b => !titles.some(t => t.id === b.id) && hasWords(query, [b.title, ...(b.authors || []).flatMap(a => [a.first_name, a.last_name])].join(' ')))).slice(0, 20);
    const out = [];
    for (const b of books) {
        if (!b.url_zip_file) continue; // not yet packaged for download
        out.push({
            title:       b.title || 'Unknown Title',
            author:      Array.isArray(b.authors) ? b.authors.map(a => [a.first_name, a.last_name].filter(Boolean).join(' ')).join(', ') : '',
            year:        b.copyright_year && b.copyright_year !== '0' ? b.copyright_year : '',
            format:      'zip',
            holds:       'mp3',
            tracks:      parseInt(b.num_sections) || 0,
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
}

// ── AudiobookBay (magnet links) ──────────────────────────────────────────────
// A torrent index, not a file host. Detail pages show an Info Hash and tracker URLs but no magnet link,
// so we build one: magnet:?xt=urn:btih:HASH&dn=NAME&tr=TRACKER1&tr=TRACKER2
// Its names all lead to one machine (seen in DNS, December 2026), so they are asked one after the other: two at once
// would only be more work for it. They help where a name is blocked or gone.
const ABB_MIRRORS = ['lu', 'is', 'fi', 'se', 'ws'].map(end => 'https://audiobookbay.' + end);

async function searchAudiobookBay(query) {
    // A query with uppercase letters is redirected to the homepage (the site treats it as a bot).
    // Search is case-insensitive, so lowercase it. cat=undefined,undefined matches what the site's own search box sends.
    const { mirror, text } = await fetchFirstValid(rankMirrors(ABB_MIRRORS, hostHealth), m => `${m}/?s=${encodeURIComponent(query.toLowerCase())}&cat=undefined%2Cundefined`,
        (html, res) => res.ok && /archiveTitle|audio\s?book\s?bay/i.test(html), { ms: 12000, hedge: 1, patient: true });
    // No answer at all is an error, not an empty answer, so the title retry does not wait on it a second time and Settings shows it failing.
    if (!mirror) throw new Error('AudiobookBay did not answer');
    // The homepage's "latest uploads" list uses the same class="post" markup as search results. The archiveTitle heading only appears on real results.
    return text.includes('archiveTitle') ? parseAbbSearchHtml(text, mirror) : [];
}

// "128 Kbps", "64kb/s": one way of writing it; "Mixed" and "?" say nothing.
const bitrateOf = s => { const n = (String(s || '').match(/(?<![\d.])(\d{2,4})(?:\.\d+)?\s*k(?!hz)/i) || [])[1]; return n ? n + ' kbps' : ''; };
export function parseAbbSearchHtml(html, mirror) {
    const results = [];
    const blocks = html.split('<div class="post">').slice(1);

    for (const block of blocks) {
        const titleMatch = block.match(/<div class="postTitle"><h2><a href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
        if (!titleMatch) continue;

        let href = titleMatch[1];
        if (href.startsWith('/')) href = mirror + href;
        const title = strip(titleMatch[2]).replace(/^re-?up(load)?(ed)?\b[\s*:-]*(?=\S)/i, '');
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

        // "Format: M4B / Bitrate: 128 Kbps", "File Size: 1.26 GBs"; "?" where the poster did not say.
        const said = strip((block.match(/Format:[\s\S]*?<\/p>/i) || [''])[0].replace(/<br\s*\/?>/gi, ' | '));
        const size = said.match(/File Size:\s*([\d.]+)\s*(\w+)/i);
        results.push({
            title, detailUrl: href, language, categories, coverUrl,
            format: ((said.match(/Format:\s*(\w+)/i) || [])[1] || '').toLowerCase(),
            bitrate: bitrateOf((said.match(/Bitrate:\s*(\w[^|/]*)/i) || [])[1]),
            filesize: size ? parseFilesizeBytes(size[1], size[2]) : 0,
        });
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
                const res = await getPublic(r.detailUrl, 7000);
                if (!res.ok) {
                    r.gone = answerGone(res.status);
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
                r.format   = format || r.format || '';
                r.filesize = filesize || r.filesize || 0;
                r.author   = author;
                r.narrator = narrator;
                r.bitrate  = bitrateOf(bitrate) || r.bitrate || '';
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
// A WordPress site: each post has the cover and the link to the file at a file host (nearly always Rapidgator).
async function searchAudiobooksBee(query) {
    // It looks through the whole text of a post, and what only mentions the words is another book.
    const found = parseAudiobooksBee(await wordpress('https://audiobooksbee.com', query, { n: 30, ms: 12000, art: true })).filter(r => isIsbnQuery(query) || relevanceBand(r, query) > 0);
    // Many files were removed long ago, so the ones that match are looked at before they are shown; what is not answered
    // in time the page asks for later.
    const queue = found.filter(r => hasWords(query, r.title + ' ' + r.author));
    await withDeadline(Promise.all(Array.from({ length: 8 }, async () => { for (let r; (r = queue.shift());) await checkHost(r); })), 3500);
    return found.filter(r => !r.gone);
}

export const parseAudiobooksBee = posts => (Array.isArray(posts) ? posts : []).map(p => {
    const html = String(p.content?.rendered || ''), file = [...html.matchAll(/href="(https?:\/\/[^"]+)"/g)].map(m => m[1]).find(isFileHost);
    // "<Title> By <Author>", sometimes with "(Read By <Reader>)" after it; older posts are "<Title> | <Author>" or just the title.
    const raw = strip(p.title?.rendered).replace(/\s*[([]?\b(?:link updated\b.*|1 link)$/i, '').replace(/[\s|]*\baudio ?books?( (free|download))+$/i, '');
    if (!file || !raw) return null;
    const piped = raw.match(/^([^|]+?)\s*\|\s*([^|]+)$/), said = piped ? { title: piped[1], author: piped[2] } : / by /i.test(raw) ? splitTitle(raw) : { title: raw };
    // "Written by: ...", "Narrated by: ...", "Series: Dune, Book 5", "Length: 8 hrs and 25 mins", "Release date: 10-03-23"
    const text = postText('<p>' + html, /^<p>/), d = postDetails(text), yy = (text.match(/Release date:\s*\d\d-\d\d-(\d\d)\b/i) || [])[1];
    return {
        title:       said.title,
        author:      said.author || ((text.match(/Written by:\s*([^\n]{3,120})/i) || [])[1] || '').trim(),
        series:      said.series || d.series || '',
        year:        said.year || (yy ? String(yy > new Date().getFullYear() % 100 + 1 ? 1900 + +yy : 2000 + +yy) : ''),
        format:      (file.match(/\.(m4b|mp3|zip|flac)(?:\.html)?$/i) || ['', ''])[1].toLowerCase(),
        filesize:    0,
        language:    '',
        source:      'AudiobooksBee',
        downloadUrl: file,
        detailUrl:   p.link,
        coverUrl:    (p._embedded?.['wp:featuredmedia'] || [])[0]?.source_url || '',
        narrator:    said.narrator || d.narrator || '',
        length:      d.length || '',
    };
}).filter(Boolean);

// Asks the file's host whether it still has it, and how big it is. Rapidgator sends you to its price list with an "fnf"
// (file not found) cookie; others say it in words. Anything else, a busy or changed site too, says nothing.
export function readRapidgator(status, headers, html) {
    if (status === 302 && headers.getSetCookie().some(c => /^fnf=./.test(c)) && /\/article\/premium/.test(headers.get('location') || '')) return { gone: true };
    const size = status === 200 && html.match(/File size:(?:\s|<[^>]*>)*([\d.]+)\s*([KMGT])B/i);
    return size ? { filesize: parseFilesizeBytes(size[1], size[2]) } : {};
}
// "|$": one that is never closed runs to the end, instead of being looked for again from every next one.
const wordsOf = html => strip(String(html).replace(/<(script|style|head)\b[\s\S]*?(?:<\/\1>|$)/gi, ' ').replace(/<[^<>]+>/g, ' '));
async function checkHost(r) {
    const file = (String(r.downloadUrl).match(/^https?:\/\/(?:www\.)?(?:rg\.to|rapidgator\.(?:net|asia))(\/file\/.+)/i) || [])[1];
    const init = { headers: { 'User-Agent': currentUA(), Accept: 'text/html' }, signal: AbortSignal.timeout(6000) };
    try {
        const res = file ? await pinnedFetch('https://rapidgator.net' + file, init) : await fetchPublic(r.downloadUrl, init);
        const page = file || /html/.test(res.headers.get('content-type') || '') ? (await readCapped(res, 1e6)).toString() : (res.body?.cancel().catch(() => {}), '');
        const said = file ? readRapidgator(res.status, res.headers, page) : { gone: answerGone(res.status) || (res.ok && fileGone({ title: strip((page.match(/<title>([^<]*)/i) || [])[1] || ''), text: wordsOf(page) })) };
        if (said.gone) markGone(r); else if (said.filesize) r.filesize = said.filesize;
    } catch (e) { return; }
    r._resolved = true;
}

// Per-source routes return their results unchanged.

// ── Z-Library (your own account, via its app API) ───────────────────────────
// Domains rotate; the first that answers the login wins. Downloads count against the account's daily
// limit, so /dl/zlib resolves a book's file link only when the user clicks it, never for every result.
const ZLIB_DOMAINS = ['https://z-library.sk', 'https://1lib.sk', 'https://z-lib.gd', 'https://z-lib.gl', 'https://libb.la', 'https://zlib.li'];
const ZLIB_SESSION_MS = 6 * 3600 * 1000;
// The admin's own domain (ZLIB_DOMAIN) stands alone.
const zlibDomains = async () => creds.zlib && creds.zlib.domain ? [creds.zlib.domain.replace(/\/+$/, '')] : orderedMirrors('zlibrary', ZLIB_DOMAINS);
let zlibSession = null; // { domain, cookie, at }
let zlibError = ''; // why it refused the login; a check, or a site that is down, is not that
// Z-Library's domains sit behind DiamWall, a bot check with an "I'm not a robot" box. Like Anna's Archive, a
// person passes it once in the server's browser (Settings, verification view); RaveBSD never solves it itself.
const isDiamWall = t => /DiamWall/.test(t);
let zlibWall = ''; // the domain whose check is waiting for a person
export const zlibStatus = () => ({ error: zlibError, needsVerify: !!zlibWall });
// The domain whose wall was seen, else the first that answers at all (some never do).
export async function zlibVerifyUrl() {
    // The wall answers with a 307 to itself, so redirects are not followed (fetch would loop).
    const all = await zlibDomains();
    const up = zlibWall || await Promise.any(all.map(d => get(d + '/', 6000, {}, { redirect: 'manual' }).then(() => d))).catch(() => all[0]);
    return up + '/s/dune';
}
export const zlibPageState = html => isDiamWall(html) ? 'captcha' : html.includes('<z-bookcard') ? 'solved' : 'loading';
const ZLIB_WANTS = 'Z-Library wants proof you are a person';
const wallError = d => { zlibWall = d; return Object.assign(new Error(ZLIB_WANTS), { wall: true }); };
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
    } catch (e) { noteHost(host, false); throw e; } // dead domains drop down the list
    noteHost(host, true, Date.now() - t0);
    if (isDiamWall(text)) {
        // Walled: ask from inside the server's browser, which carries a check the user already passed.
        const b = await browserFetch(domain, path, { method, headers: type, credentials: 'include', ...body }, isDiamWall, cookie);
        // A person is only called for a check they would see: the site's pages show it, not just this address.
        if (b && b.walled) throw wallError(domain);
        if (!b || isDiamWall(b.text)) throw new Error('Z-Library did not answer');
        text = b.text;
    }
    const j = JSON.parse(text);
    zlibWall = ''; // one domain that answers is enough
    return j;
}

async function zlibLogin() {
    const c = creds.zlib;
    for (const d of (await zlibDomains()).slice(0, 3)) {
        try {
            const j = await zlibCall(d, '/eapi/user/login', new URLSearchParams({ email: c.email, password: c.password }));
            if (j && j.success && j.user) {
                zlibError = '';
                return (zlibSession = { domain: d, cookie: `remix_userid=${j.user.id}; remix_userkey=${j.user.remix_userkey}`, at: Date.now() });
            }
            if (j && j.error) { zlibError = String(j.error).slice(0, 120); return null; } // bad login: other domains will say the same
        } catch (e) { if (e.wall) return null; /* else domain down, try the next */ }
    }
    zlibError = '';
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
        // The site plants a made-up book in every answer, with the search as its title, author and publisher.
        if (title === slot('author') && title === strip(attr('publisher'))) continue;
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
    for (const d of (await zlibDomains()).slice(0, 3)) {
        // The wall can also wave a browser through after a few seconds, so it only counts once it has stayed up.
        const t0 = Date.now();
        const html = await browserGet(`${d}/s/${encodeURIComponent(query)}`, { timeoutMs: 15000, isReady: h => h.includes('<z-bookcard') || (isDiamWall(h) && Date.now() - t0 > 8000) });
        if (html && isDiamWall(html)) { wallError(d); break; }
        if (html) { zlibWall = ''; return parseZlibCards(html, d).slice(0, 50); }
    }
    return unavailable();
}

async function searchZlibrary(query, mode) {
    if (mode === 'audiobooks') return [];
    if (!zlibConfigured()) return searchZlibraryGuest(query);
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
    } catch (e) { return e.wall ? unavailable() : searchZlibraryGuest(query); }
}
// A login just saved is tried at once, so its card says how that went.
export const tryZlibLogin = () => withDeadline(zlibConfigured() ? zlibLogin() : Promise.resolve(null), 12000, null);

// The file link for one book; counts against the account's daily limit. Throws with a readable message.
export async function zlibFileLink(id, hash) {
    if (!/^\d+$/.test(id) || !/^[a-z0-9]+$/i.test(hash) || !zlibConfigured()) throw new Error('Z-Library is not set up');
    const s = await zlibEnsureSession();
    if (!s) throw new Error(zlibWall ? ZLIB_WANTS + '. Pass its check in the admin panel, then try again.' : zlibError ? 'Z-Library refused the login: ' + zlibError : 'Z-Library is not answering right now');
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
    if (resultStore.has(id) && !resultStore.get(id).infoHash) await resolveOne(id, { more: false }); // AudiobookBay: read when asked. Mobilism's posts are not for visitors.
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

// ── Mobilism ────────────────────────────────────────────────────────────────
// phpBB forum. It refuses this server's own requests but not its background browser, which also keeps the login.
// Searching is for members (your own account). Without one, guestMobilism looks titles up in the sorted topic list.
// Results are topics: agent.js reads the links in them when one is downloaded.
const MOBILISM_BASE = 'https://forum.mobilism.org';
export const MOBILISM_CATEGORIES = { 1293: 'Sci-Fi, fantasy and horror', 1294: 'Mystery and thriller', 121: 'General fiction and classics', 1292: 'Romance', 1295: 'Children and young adult',
    126: 'General non-fiction', 1285: 'Biographies and memoirs', 1346: 'History', 545: 'Health and self-help', 1345: 'Faith and philosophy', 1328: 'Food and drink', 892: 'Tech and devices', 122: 'Educational', 1340: 'Erotic' };
const MOBILISM_AUDIO = 124;
let mobilismError = '', mobilismWall = false;
export const mobilismStatus = () => ({ error: mobilismError, needsVerify: mobilismWall });
const mobilismConfigured = () => !!(creds.mobilism && creds.mobilism.username && creds.mobilism.password);

const isCloudflareWall = t => /<title>\s*(Just a moment|Attention Required)/i.test(t);
export const mobilismVerifyUrl = async () => `${MOBILISM_BASE}/viewforum.php?f=${MOBILISM_AUDIO}`;
export const mobilismPageState = html => isCloudflareWall(html) ? 'captcha' : /topictitle/.test(html) ? 'solved' : 'loading';
async function mobilismCall(path, init = {}) {
    const r = await browserFetch(MOBILISM_BASE, path, { credentials: 'include', ...init }, isCloudflareWall);
    if (!r || r.walled || isCloudflareWall(r.text)) {
        if (r) mobilismWall = true;
        throw new Error(r ? 'Mobilism wants proof you are a person' : await browserAvailable() ? 'Mobilism did not answer' : 'Mobilism needs the background browser');
    }
    mobilismWall = false;
    return r.text;
}

async function mobilismLogin(call) {
    const c = creds.mobilism;
    const page = await call('/ucp.php?mode=login');
    if (/mode=logout/.test(page)) return true; // the browser is still signed in
    const sid = (page.match(/name="sid" value="([a-f0-9]+)"/) || [])[1];
    if (!sid) { mobilismError = 'Login page not recognised'; return false; }
    const html = await call(`/ucp.php?mode=login&sid=${sid}`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ username: c.username, password: c.password, login: 'Login', redirect: 'index.php', sid, autologin: 'on' }).toString() });
    const why = (html.match(/class="error"[^>]*>([\s\S]*?)<\/(?:div|p|span|dd)>/) || [])[1];
    const ok = /mode=logout/.test(html) || (!why && /mode=logout/.test(await call('/index.php')));
    mobilismError = ok ? '' : strip(why || 'Login failed').slice(0, 140);
    return ok;
}

// Tried as soon as it is saved, so the settings say at once whether it works.
export const tryMobilismLogin = (call = mobilismCall) => (mobilismConfigured() ? withDeadline(mobilismLogin(call).catch(() => {}), 30000) : Promise.resolve());

export function parseMobilismResults(html) {
    const out = [], seen = new Set();
    // Notices stand above the topics on every page.
    const rows = html.split(/<tr\b/).filter(r => !/^[^>]*(announce|sticky)/i.test(r)).join('<tr');
    const tagRe = /<a\s[^>]*class="topictitle"[^>]*>([^<]+)<\/a>/g;
    let m;
    while ((m = tagRe.exec(rows))) {
        const href = (m[0].match(/href="([^"]+)"/) || [])[1] || '';
        const t = (href.match(/[?&;]t=(\d+)/) || [])[1], f = (href.match(/[?&;]f=(\d+)/) || [])[1];
        if (!t || seen.has(t)) continue;
        seen.add(t);
        const raw = strip(m[1]), topicUrl = `${MOBILISM_BASE}/viewtopic.php?${f ? `f=${f}&` : ''}t=${t}`;
        out.push({ ...splitTitle(raw), rawTitle: raw, filesize: 0, language: '', source: 'Mobilism', topicUrl, downloadUrl: topicUrl, coverUrl: '' });
    }
    return out;
}

// call: how a page is fetched (the tests bring their own).
export async function searchMobilism(query, mode, call = mobilismCall) {
    if (!mobilismConfigured()) return [];
    const qs = new URLSearchParams({ keywords: query, terms: 'all', sr: 'topics', sf: 'titleonly' });
    for (const f of mode === 'audiobooks' ? [MOBILISM_AUDIO] : Object.keys(MOBILISM_CATEGORIES)) qs.append('fid[]', String(f));
    const denied = t => /not permitted to use the search system/i.test(t);
    try {
        let html = await call(`/search.php?${qs}`);
        if (denied(html)) {
            if (!(await mobilismLogin(call))) return unavailable();
            html = await call(`/search.php?${qs}`);
        }
        if (denied(html) || /cannot make another search so soon/i.test(html)) return unavailable(); // phpBB flood control
        mobilismError = '';
        return parseMobilismResults(html).slice(0, 25);
    } catch (e) { return unavailable(); }
}

// Without an account: guests may sort a forum by title and open any page of it, so a title is found by halving, as in
// a dictionary. That finds how a title starts, not an author or a word in the middle. Pages seen are remembered for an
// hour, so the next search needs fewer. At most MOBILISM_BUDGET pages each, one search at a time, and none after a bot check.
const MOBILISM_BUDGET = 16, MOBILISM_ROWS = 40;
// A page is judged by its middle row. The first page never is: pinned topics, out of order, can fill most of it.
const middle = rows => rows[rows.length >> 1].key;
const mobilismPages = new Map(); // forum -> { at, last, seen: Map(page -> rows), places: Map(page -> keyPlace of its middle title) }
let mobilismTurn = Promise.resolve();
// Where a key stands between "" (0) and "zzz..." (1). Titles with "The" fill about a fifth of a forum, so they get that room.
const THE = [0.66, 0.86];
const keyPlace = k => {
    if (k.startsWith('the ')) return THE[0] + (THE[1] - THE[0]) * letterPlace(k.slice(4));
    const p = letterPlace(k), t = letterPlace('the ');
    return p < t ? p / t * THE[0] : THE[1] + (p - t) / (1 - t) * (1 - THE[1]);
};
const letterPlace = k => [...k.slice(0, 8)].reduce((sum, c, i) => sum + (c === ' ' ? 0 : c <= '9' ? 1 : c.charCodeAt(0) - 95) / 28 ** (i + 1), 0);
const sortKey = t => String(t).normalize('NFKD').toLowerCase().replace(/[^a-z0-9 ]/g, '').replace(/\s+/g, ' ').trim();
let mobilismAsked = 0;
export function guestMobilism(query, forum, opts) {
    // A newer lookup ends the one before it, which nobody is waiting for any more (a new search from the same page).
    // ponytail: so two admins looking at the same moment cut each other off; count per person if that ever matters.
    const mine = ++mobilismAsked;
    const p = mobilismTurn.then(() => guestLookup(query, forum, { ...opts, replaced: () => mine !== mobilismAsked }));
    mobilismTurn = p.catch(() => {});
    return p;
}
// Search results from outside the usual search (a guest lookup, a site's own search page), as the page expects them.
export const asResults = (list, mode) => tidyAll(list).map(r => { registerResult(r, mode); return decorate(r); });
async function guestLookup(query, forum, { call = mobilismCall, pauseMs = 250, replaced = () => false } = {}) {
    let known = mobilismPages.get(forum);
    if (!known || Date.now() - known.at > 3600e3) mobilismPages.set(forum, known = { at: Date.now(), last: 0, seen: new Map(), places: known ? known.places : new Map() });
    let left = MOBILISM_BUDGET;
    const page = async n => {
        if (known.seen.has(n)) return known.seen.get(n);
        if (replaced()) throw new Error('A newer search took over');
        if (left-- <= 0) return null;
        if (left < MOBILISM_BUDGET - 1) await new Promise(ok => setTimeout(ok, pauseMs));
        const html = await call(`/viewforum.php?f=${forum}&sk=s&sd=a&st=0&start=${n * MOBILISM_ROWS}`);
        for (const m of html.matchAll(/[?&;]start=(\d+)/g)) known.last = Math.max(known.last, Math.floor(m[1] / MOBILISM_ROWS));
        const rows = parseMobilismResults(html).map(r => ({ r, key: sortKey(r.rawTitle) }));
        known.seen.set(n, rows);
        if (n && rows.length) known.places.set(n, keyPlace(middle(rows)));
        return rows;
    };
    if (!known.last && !(await page(0))) return [];
    const words = sortKey(query.replace(/\s+by\s+.*$/i, m => (query.trim().length > m.length + 1 ? '' : m))).split(' ').filter(Boolean);
    const all = sortKey(query).split(' ').filter(w => w && w !== 'by');
    const has = k => { const t = k.split(' '); return all.every(w => t.includes(w)); };
    const find = async prefix => {
        // The first page that may hold it: the last one whose middle comes before the title.
        let lo = 0, hi = known.last;
        for (const [n, rows] of known.seen) if (n && rows.length) { if (middle(rows) < prefix) lo = Math.max(lo, n); else hi = Math.min(hi, n); }
        let side = 0, step = 1; // guesses that keep missing on one side move away from it in growing steps
        for (let turn = 0; hi - lo > 1; turn++) {
            // Two guesses from the letters, between the nearest pages ever seen (roughly right long after), then the middle.
            let a = [lo, 0], b = [hi, 1];
            const at = keyPlace(prefix);
            for (const [n, place] of known.places) if (n >= lo && n <= hi) { if (place < at) { if (place >= a[1]) a = [n, place]; } else if (place < b[1]) b = [n, place]; }
            const guess = turn % 3 < 2 && b[1] > a[1] ? a[0] + (b[0] - a[0]) * (at - a[1]) / (b[1] - a[1]) : (lo + hi) / 2;
            const far = Math.min(step, (hi - lo) >> 1), mid = Math.min(hi - (side < 0 ? far : 1), Math.max(lo + (side > 0 ? far : 1), Math.round(guess))), rows = await page(mid);
            if (!rows) return [...known.seen.values()].flat().filter(x => x.key.startsWith(prefix));
            if (rows.length && !rows[0].key.startsWith(prefix) && rows.some(x => x.key.startsWith(prefix))) { lo = mid; break; } // they begin on this page
            const now = rows.length && middle(rows) < prefix ? 1 : -1;
            if (now > 0) lo = mid; else hi = mid;
            if (turn % 3 < 2) { step = now === side ? step * 8 : 1; side = now; }
        }
        const out = [];
        for (let n = lo; n <= known.last && n < lo + 5; n++) {
            const rows = await page(n);
            if (!rows) break;
            out.push(...rows.filter(x => x.key.startsWith(prefix)));
            if (n && rows.length && rows[rows.length - 1].key > prefix && !rows[rows.length - 1].key.startsWith(prefix)) break;
        }
        return out;
    };
    // As typed, then shorter beginnings ("dune frank herbert"), which are right beside it and cost next to nothing, as long as
    // every word is somewhere in the title. Then the same with "the" in front, or without its article.
    const article = /^(the|an?)$/, other = article.test(words[0]) && words.length > 1 ? words.slice(1) : ['the', ...words];
    for (const t of [words, other]) for (let cut = 0; cut < t.length; cut++) {
        const some = t.slice(0, t.length - cut);
        if (!some.length || (some.length === 1 && article.test(some[0]))) continue;
        const hits = (await find(some.join(' '))).filter(x => has(x.key));
        if (hits.length) return hits.map(x => ({ ...x.r }));
        if (left <= 0) return [];
    }
    return [];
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
// more: details the search answer leaves out (the size of a file, pages), looked up after it, like the links.
// look: a site that refuses a server which reads every page, so only the result someone looks at is read.
export const SOURCES = [
    { id: 'libgen', name: 'LibGen', source: 'Library Genesis', kinds: ['ebooks'], info: 'eBooks · mirrors tried in order', colour: '#FF8A65',
        search: q => searchLibgen(q), // it holds no audiobooks
        resolve: rs => resolveLibgenLinks(rs),
        resolveOne: r => r.md5 && resolveLibgenLinks([r], 1) },
    { id: 'annas', name: "Anna's Archive", source: "Anna's Archive", kinds: ['ebooks'],
        // Its `ext` filter has no audio values, so an audiobook search would only return ebooks.
        search: async (q, mode) => (mode === 'audiobooks' ? [] : searchAnnas(q)),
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
        search: q => searchRandombook(q), more: r => randombookRecord(r), shown: true },
    { id: 'archive', name: 'Internet Archive', source: 'Internet Archive', kinds: ['ebooks', 'audiobooks'], info: 'eBooks and audiobooks · lending items left out', colour: '#8FD0FF',
        search: (q, mode) => searchArchive(q, mode).catch(noAnswer),
        resolve: (rs, mode) => resolveArchiveLinks(rs, mode),
        resolveOne: (r, mode) => resolveArchiveLinks([r], mode, 1) },
    { id: 'gutenberg', name: 'Project Gutenberg', source: 'Project Gutenberg', kinds: ['ebooks'], info: 'eBooks · public domain', colour: '#FFD54A',
        search: ebooksOnly(searchGutenberg), more: r => Promise.all([fileSize(r), pageDetails(r)]) },
    { id: 'standardebooks', name: 'Standard Ebooks', source: 'Standard Ebooks', kinds: ['ebooks'], info: 'eBooks · public domain, carefully produced', colour: '#5EEAB4',
        search: ebooksOnly(searchStandardEbooks), more: r => Promise.all([fileSize(r), pageDetails(r)]) },
    { id: 'fadedpage', name: 'Faded Page', source: 'Faded Page', kinds: ['ebooks'], info: 'eBooks · public domain in Canada', colour: '#A8F0FF',
        search: q => searchFadedPage(q), more: r => fileSize(r) },
    { id: 'planetebook', name: 'Planet eBook', source: 'Planet eBook', kinds: ['ebooks'], info: 'eBooks · about 80 classics', colour: '#8FD0FF',
        search: q => searchPlanetEbook(q), more: r => fileSize(r) },
    { id: 'globalgrey', name: 'Global Grey', source: 'Global Grey', kinds: ['ebooks'], info: 'eBooks · about 700 classics', colour: '#D68FE0',
        search: q => searchGlobalGrey(q), more: r => fileSize(r) },
    { id: 'gutenbergau', name: 'Gutenberg Australia', source: 'Project Gutenberg Australia', kinds: ['ebooks'], info: 'eBooks · public domain in Australia', colour: '#7FB3E0',
        search: q => searchGutenbergAu(q), more: r => fileSize(r) },
    { id: 'thoth', name: 'Thoth', source: 'Thoth', kinds: ['ebooks'], info: 'Open-access academic books', colour: '#FFC070',
        search: q => searchThoth(q), more: r => fileSize(r) },
    { id: 'wikisource', name: 'Wikisource', source: 'Wikisource', kinds: ['ebooks'], info: 'eBooks · public-domain texts, made on request', colour: '#C9C5F2',
        search: ebooksOnly(searchWikisource) },
    { id: 'libronera', name: 'Libronera', source: 'Libronera', kinds: ['ebooks'], info: 'eBooks in Spanish · EPUB', colour: '#FFB4A2', gate: { host: 'libronera.com', box: '#epubera_pass', word: 'libronera.com' },
        search: ebooksOnly(searchLibronera),
        more: r => pageDetails(r) },
    { id: 'ebookelo', name: 'Ebookelo', source: 'Ebookelo', kinds: ['ebooks'], info: 'eBooks, mostly Spanish · magnet links', colour: '#D68FE0',
        search: ebooksOnly(searchEbookelo),
        resolveOne: r => resolveEbookeloMagnet(r), more: r => pageDetails(r) },
    { id: 'lectulandia', name: 'Lectulandia', source: 'Lectulandia', kinds: ['ebooks'], info: 'eBooks in Spanish · EPUB', colour: '#7FB3E0',
        search: ebooksOnly(searchLectulandia),
        resolveOne: r => resolveLectulandia(r), more: r => fileSize(r) },
    { id: 'textosinfo', name: 'textos.info', source: 'textos.info', kinds: ['ebooks'], info: 'eBooks in Spanish · public domain', colour: '#FF8A65',
        search: q => searchOpds('https://www.textos.info/busqueda.atom&query=', 'textos.info', q, 10000) },
    { id: 'wolnelektury', name: 'Wolne Lektury', source: 'Wolne Lektury', kinds: ['ebooks', 'audiobooks'], info: 'Polish classics, to read and to hear', colour: '#A8F0FF',
        search: (q, mode) => searchWolne(q, mode), more: r => wolneDetails(r) },
    { id: 'liberliber', name: 'Liber Liber', source: 'Liber Liber', kinds: ['ebooks', 'audiobooks'], info: 'Italian classics, to read and to hear', colour: '#5EEAB4',
        search: (q, mode) => searchLiber(q, mode), more: r => fileSize(r) },
    { id: 'adamastor', name: 'Projecto Adamastor', source: 'Projecto Adamastor', kinds: ['ebooks'], info: 'eBooks in Portuguese · public domain', colour: '#FFD54A',
        search: q => searchAdamastor(q), more: r => fileSize(r) },
    { id: 'litteraturbanken', name: 'Litteraturbanken', source: 'Litteraturbanken', kinds: ['ebooks'], info: 'eBooks in Swedish', colour: '#C9C5F2',
        search: q => searchLittbank(q) },
    { id: 'openstax', name: 'OpenStax', source: 'OpenStax', kinds: ['ebooks'], info: 'Free textbooks', colour: '#B7A4FF',
        search: ebooksOnly(searchOpenStax), more: r => fileSize(r) },
    { id: 'libretexts', name: 'LibreTexts', source: 'LibreTexts', kinds: ['ebooks'], info: 'Free textbooks and course pages', colour: '#A8F0FF',
        search: ebooksOnly(searchLibreTexts), more: r => fileSize(r) },
    { id: 'memoryoftheworld', name: 'Memory of the World', source: 'Memory of the World', kinds: ['ebooks'], info: 'eBooks', colour: '#FF9FE8',
        search: ebooksOnly(searchMemoryOfTheWorld), more: r => fileSize(r) },
    { id: 'royallib', name: 'RoyalLib', source: 'RoyalLib', kinds: ['ebooks'], info: 'eBooks', colour: '#FFC070',
        search: ebooksOnly(searchRoyalLib),
        resolve: rs => resolveRoyalLibLinks(rs),
        resolveOne: r => resolveRoyalLibLinks([r], 1) },
    { id: 'zlibrary', name: 'Z-Library', source: 'Z-Library', kinds: ['ebooks'],
        search: (q, mode) => searchZlibrary(q, mode) },
    { id: 'mobilism', name: 'Mobilism', source: 'Mobilism', kinds: ['ebooks', 'audiobooks'], applies: () => mobilismConfigured(),
        search: (q, mode) => searchMobilism(q, mode), look: true, more: r => mobilismDetails(r) },
    { id: 'audiobookbay', name: 'AudiobookBay', source: 'AudiobookBay', kinds: ['audiobooks'], info: 'Audiobooks · magnet links', colour: '#2EE6F6', look: true, main: true,
        search: q => searchAudiobookBay(q),
        // Fills in the raw results' magnets; returns only those that got one.
        resolve: rs => resolveAbbMagnets(rs),
        map: rs => mapAbbResults(rs),
        resolveOne: async r => {
            const raw = { ...r, detailUrl: r.detailUrl || r.downloadUrl };
            await resolveAbbMagnets([raw], 1);
            if (raw.gone) markGone(r);
            if (!raw.magnet) return;
            for (const k of ['magnet', 'infoHash', 'format', 'filesize', 'narrator', 'bitrate', 'abridged']) if (raw[k] || raw[k] === false) r[k] = raw[k];
            await nameBook(r, { author: raw.author });
        } },
    { id: 'librivox', name: 'LibriVox', source: 'LibriVox', kinds: ['audiobooks'], info: 'Audiobooks · volunteer recordings', colour: '#FFB4A2',
        search: async (q, mode) => (mode === 'audiobooks' ? searchLibriVox(q).catch(noAnswer) : []) },
    { id: 'littogo', name: 'Lit2Go', source: 'Lit2Go', kinds: ['audiobooks'], info: 'Audiobooks · about 200 classics, by chapter', colour: '#5EEAB4',
        search: q => searchLit2Go(q), more: r => pageDetails(r), shown: true },
    { id: 'storynory', name: 'Storynory', source: 'Storynory', kinds: ['audiobooks'], info: 'Stories for children', colour: '#FFC070',
        search: q => searchStorynory(q), more: r => fileSize(r) },
    { id: 'audiobooksbee', name: 'AudiobooksBee', source: 'AudiobooksBee', kinds: ['audiobooks'], info: 'Audiobooks · download pages', colour: '#8FD0FF',
        search: q => searchAudiobooksBee(q),
        resolveOne: r => checkHost(r) },
];
const sourceById = id => SOURCES.find(s => s.id === id);
// The libraries whose check a person passes in the verification view: where it shows, what a page says about it, and
// what being let through changes here.
export const CHECKS = {
    annas: { url: annasVerifyUrl, state: annasPageState, passed: () => { annasNeedsVerify = false; annasBlockedUntil = 0; } },
    zlibrary: { url: zlibVerifyUrl, state: zlibPageState, passed: () => { zlibWall = ''; zlibSession = null; tryZlibLogin().catch(() => {}); } },
    welib: { url: welibVerifyUrl, state: welibPageState, passed: () => { welibNeedsVerify = false; welibBlockedUntil = 0; welibPass = { at: Date.now(), searches: 0 }; } },
    mobilism: { url: mobilismVerifyUrl, state: mobilismPageState, passed: () => { mobilismWall = false; tryMobilismLogin(); } },
};
// Asked anew when the view was closed before it showed that the check was passed. Some checks wave a browser through
// after a few seconds, so one only counts once it has stayed up.
export async function recheck({ url, state, passed }) {
    const t0 = Date.now();
    const html = await browserGet(await url(), { timeoutMs: 15000, isReady: t => state(t) === 'solved' || (state(t) === 'captcha' && Date.now() - t0 > 8000) });
    if (!html || state(html) !== 'solved') return false;
    passed();
    return true;
}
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
// server.js adds what it knows about each result (its kind and link type).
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
// A library that fails again and again is left alone for a while, longer each time, and nobody waits for it once it is
// asked again. Only failures while others answered count: a server without a connection says nothing about a library.
const REST_AFTER = 3, REST_MS = 10 * 60e3, REST_MAX_MS = 6 * 3600e3;
export function noteFailures(names, health = sourceHealth, now = Date.now()) {
    if (!names.some(n => health[n] && health[n].status === 'ok')) return;
    for (const n of names) {
        const h = health[n];
        if (!h || !/^(error|timeout)$/.test(h.status)) continue;
        h.fails = (h.fails || 0) + 1;
        if (h.fails >= REST_AFTER) h.until = now + Math.min(REST_MAX_MS, REST_MS * 2 ** (h.fails - REST_AFTER));
    }
}
// How long a search waits for a library, learned from how it answers this server: twice what nine in ten of its last answers
// took, but not much longer than nearly all results take to come in here (worthWaiting). What arrives after its time still
// counts, so behind a slow line or tunnel the limits grow by themselves. Measured over 36 searches with 32 libraries: all
// or 99.5% of what waiting for 30 s found, in under 4 s on average.
const LEAST_MS = 3000, FIRST_MS = 10000, MOST_MS = 15000, KEEP_TIMES = 20;
const answerTimes = new Map(); // id -> its last answers, [ms, how many results]
const within = (ms, least) => Math.max(least, Math.min(MOST_MS, ms));
export function waitFor(times = [], failing = false) {
    if (!times.length) return failing ? LEAST_MS : FIRST_MS;
    const most = within(2 * times.map(t => t[0]).sort((a, b) => a - b)[Math.ceil(times.length * 0.9) - 1], LEAST_MS);
    return times.length < 3 ? Math.max(FIRST_MS, most) : most;
}
// Half as long again as it takes for 99% of the results to be there: a slow library with next to nothing holds nobody up.
export function worthWaiting(answers) {
    const found = answers.filter(a => a[1]).sort((a, b) => a[0] - b[0]), all = found.reduce((n, a) => n + a[1], 0);
    let n = 0;
    return all < 200 ? FIRST_MS : within(1.5 * found.find(a => (n += a[1]) >= all * 0.99)[0], 4000);
}
// Judged by the libraries that hold what is looked for: quick ebooks say nothing about audiobooks. A main library, without
// which there is little to find, always gets its time.
export function limitOf(id, mode) {
    const own = waitFor(answerTimes.get(id), (sourceHealth[id] || {}).fails > 0);
    if (sourceById(id).main) return Math.max(FIRST_MS, own);
    return Math.min(own, worthWaiting([...answerTimes].flatMap(([k, v]) => (sourceById(k).kinds.includes(mode) ? v : []))));
}
const noteTime = (name, ms, n) => answerTimes.set(name, [...(answerTimes.get(name) || []), [Math.round(ms), n]].slice(-KEEP_TIMES));
// Another way out to the internet (the VPN's exit changed): what was learned about the libraries is no longer true.
export function forgetHealth() { answerTimes.clear(); for (const h of Object.values(sourceHealth)) { delete h.fails; delete h.until; } }
const noteHealth = (name, status, started) => { const fails = (sourceHealth[name] || {}).fails; sourceHealth[name] = { status, at: Date.now(), ms: Date.now() - started, ...(status !== 'ok' && fails ? { fails } : {}) }; };
// What a library said it no longer has: off the list, and out of the next searches for a few days, after which it is asked
// again. Kept as short hashes, which say nothing about what anyone looked for.
const goneFiles = new Map(), GONE_MS = 3 * 864e5;
const goneKey = r => crypto.createHash('sha1').update(r.source + '|' + (r.md5 || r.identifier || r.downloadUrl || r.directUrl)).digest('base64url').slice(0, 14);
export function markGone(r) {
    r.gone = true;
    goneFiles.set(goneKey(r), Date.now());
    if (goneFiles.size > 5000) goneFiles.delete(goneFiles.keys().next().value);
}
const isGone = (r, res) => { const gone = answerGone(res.status); if (gone) markGone(r); return gone; };
const knownGone = r => goneFiles.size > 0 && goneFiles.get(goneKey(r)) > Date.now() - GONE_MS;
const noFile = who => Object.assign(new Error(`The file is gone from ${who}`), { gone: true });
// Libraries that ask for a word before they show a book's links, the same one for everybody and printed on the page. It is
// the only thing RaveBSD types into a site by itself, and only on that library's own pages.
export const GATES = new Map(SOURCES.filter(s => s.gate).map(s => [s.source, s.gate]));
// Sources whose real file link is found later through /resolve.
export const RESOLVABLE = new Set(SOURCES.filter(s => s.resolveOne).map(s => s.source));
export const registerResult = (r, mode) => {
    // Links from a library's page or API become the page's links and the server's downloads: web addresses only.
    for (const k of ['pageUrl', 'downloadUrl', 'detailUrl', 'directUrl', 'coverUrl', 'topicUrl']) if (r[k] && !isHttpUrl(r[k]) && !String(r[k]).startsWith('/dl/')) delete r[k];
    if (!r.id) r.id = crypto.randomBytes(8).toString('hex'); // not to be guessed: it opens what somebody else looked for
    if (mode) r._mode = mode;
    resultStore.delete(r.id);
    resultStore.set(r.id, r);
    if (resultStore.size > RESULT_STORE_MAX) resultStore.delete(resultStore.keys().next().value);
};
// A restart (an update, say) must not make the results on an open page expire: they are put away as the server stops and
// taken back as it starts. The file is gone again at once, so what people searched for is not kept.
export function putAwayResults(file) {
    if (goneFiles.size) fs.writeFileSync(file.replace(/results/, 'gone'), JSON.stringify([...goneFiles]), { mode: 0o600 });
    if (resultStore.size) fs.writeFileSync(file, JSON.stringify([...resultStore.values()]), { mode: 0o600 });
    if (answerTimes.size) fs.writeFileSync(file.replace(/results/, 'times'), JSON.stringify([...answerTimes]), { mode: 0o600 });
}
export function takeBackResults(file) {
    try { for (const [k, at] of JSON.parse(fs.readFileSync(file.replace(/results/, 'gone'), 'utf8'))) if (typeof k === 'string' && at > Date.now() - GONE_MS) goneFiles.set(k, at); } catch (e) { /* none */ }
    try { for (const [k, v] of JSON.parse(fs.readFileSync(file.replace(/results/, 'times'), 'utf8'))) if (sourceById(k) && Array.isArray(v)) answerTimes.set(k, v.filter(t => Array.isArray(t) && t[0] > 0 && t[1] >= 0).slice(-KEEP_TIMES)); } catch (e) { /* none */ }
    let list; try { if (Date.now() - fs.statSync(file).mtimeMs < 864e5) list = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { /* none */ }
    fs.rmSync(file, { force: true });
    for (const r of Array.isArray(list) ? list : []) if (r && typeof r.id === 'string') registerResult(r);
}
// A cached search answer outlives results the store has let go of, so every answer puts its results back. The
// store's own copy wins where it still has one, there and in the answer: it may hold a link, size or author /resolve
// found after the search, which the page then need not ask for again.
const keepResults = (results, mode) => (results || []).map(r => { const own = resultStore.get(r.id) || r; registerResult(own, mode); return own; }).filter(r => !r.gone);

// Where a result goes among those that match: how closely its title is the search, whether the writer everyone means by
// it wrote it, its language, how soon it downloads, its format. A book about the book comes after the book.
const CLOSE = { 6: 40, 5: 12, 4: 8 };
const ABOUT = /\b(companion|encyclop(a?e|æ)dia|guide|cookbook|handbook|philosophy|psychology|science of|unofficial|summary|analysis|analyse|resumen|cliffs?notes|sparknotes|supersummary|bookrags|york notes|study|workbook|teaching|quiz|trivia|coloring|colouring|crochet|knitting|crafts?|sticker|poster|calendar|art ?book|making of|art of|storyboard|script|screenplay|soundtrack|biography|lego|minecraft|fan ?fic\w*|sampler?|excerpt|preview)\b/i;
// Without its article: "hobbit" is The Hobbit.
const bare = t => t.replace(/^(the|an?|el|la|los|las|le|les|der|die|das|il) (?=.)/, '');
const firstAuthor = r => String(r.author || '').split(', ')[0];
// The writers of the titles that hold the search, commonest first.
export function writersOf(results) {
    const votes = new Map();
    for (const r of results) { const a = firstAuthor(r); if (r._band >= 4 && a && a !== 'Various authors' && !ABOUT.test(r.title)) votes.set(a, (votes.get(a) || 0) + (r._band > 4 ? 2 : 1)); }
    return [...votes].sort((a, b) => b[1] - a[1]);
}
const wroteIt = (r, who) => !!who && String(r.author || '').split(', ').some(n => n === who || samePerson(n, who));
function place(pool, query, mode, opts, theirs) {
    const [top] = writersOf(pool), voted = top && top[1] > 2 ? top[0] : '';
    // "Dune" by somebody else than nearly all others say is another book, or a sequel under the wrong name.
    const exact = pool.filter(r => r._band === 6 && r.author), right = exact.filter(r => wroteIt(r, voted));
    if (right.length > 2 && right.length > exact.length / 2) for (const r of exact) if (!right.includes(r)) r._band = 4;
    // English first, unless advanced search names another language.
    const lang = langOf((opts && opts.lang) || 'en');
    const about = ABOUT.test(query);
    for (const r of pool) {
        r._place = (CLOSE[r._band] || 0) + ((theirs ? theirs.has(r) : wroteIt(r, voted)) ? 25 : 0) - (r.author ? 0 : 10)
            + (!r.language ? 12 : langOf(r.language) === lang ? 30 : 0)
            + (r.directUrl ? 14 : r.magnet ? 12 : RESOLVABLE.has(r.source) && !r._resolved ? 11 : 0)
            + (mode === 'audiobooks' && r.source === 'AudiobookBay' ? 25 : 0) // its torrents are the best audiobook source
            + (FORMAT_SCORE[String(r.format || '').toLowerCase()] || 0) * 0.3 + (parseInt(r.year) > 0 ? 1 : 0)
            + (r.source === 'Project Gutenberg' || r.source === 'OpenStax' || r.source === 'LibreTexts' ? 4 : 0)
            - (!about && ABOUT.test(r.title + ' ' + r.author) ? 30 : 0) + r._score / 100
            - (1 - r._share) * 100; // the more of the search it has the better, a word with a letter off a little less
    }
}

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

// Advanced search filters. Results with no year or format are kept, they may just not say. A zip of tracks counts as
// what it holds.
const keepResult = (r, o) =>
    (!o.formats.length || !r.format || o.formats.includes(String(r.format).toLowerCase().replace(/^\./, '')) || o.formats.includes(r.holds))
    && (!o.yearFrom || !(parseInt(r.year) > 0) || (parseInt(r.year) >= o.yearFrom && parseInt(r.year) <= o.yearTo))
    && (!o.lang || !r.language || r.language.split(', ').some(l => langOf(l) === langOf(o.lang)));
// Sources say a language as "English", "en" or "eng"; all of them mean the same here.
export const LANGS = { en: 'english|eng', es: 'spanish|spa|español|espanol', fr: 'french|fra|fre|français|francais', de: 'german|deu|ger|deutsch',
    it: 'italian|ita|italiano', pt: 'portuguese|por|português|portugues', ru: 'russian|rus|русский', ja: 'japanese|jpn|日本語', zh: 'chinese|zho|chi|中文', nl: 'dutch|nld|dut', pl: 'polish|pol' };
export const langOf = l => { const s = (languageOf(l) || String(l)).trim().toLowerCase().replace(/ \(.*/, ''); for (const [k, v] of Object.entries(LANGS)) if (s === k || s.startsWith(k + '-') || v.split('|').includes(s)) return k; return s; };

export function parseOpts(url) {
    const list = k => (url.searchParams.get(k) || '').split(',').map(x => x.trim().toLowerCase()).filter(Boolean);
    const y = (url.searchParams.get('year') || '').match(/^\s*(\d{4})(?:\s*-\s*(\d{4}))?\s*$/);
    const years = y ? [+y[1], +(y[2] || y[1])].sort() : [0, 0]; // typed the wrong way round, no book would be left
    // Letters in any script ("español", "русский") and the hyphen of regional codes ("pt-br").
    const lang = (url.searchParams.get('lang') || '').trim().toLowerCase().replace(/[^\p{L}\p{M}-]/gu, '').replace(/^-+|-+$/g, '').slice(0, 20);
    const title = (url.searchParams.get('q') && url.searchParams.get('title') || '').trim().slice(0, 300);
    return { ai: url.searchParams.get('ai') === '1', // set by server.js only: the model may be asked
        formats: list('formats'), sources: list('sources'), yearFrom: years[0], yearTo: years[1], lang, title,
        // The Mobilism forum to look in without an account; server.js drops it for anyone but an admin who switched that on.
        guest: [MOBILISM_AUDIO, ...Object.keys(MOBILISM_CATEGORIES).map(Number)].find(f => f === Number(url.searchParams.get('guest'))) || 0 };
}
const optsKey = o => (o && (o.formats.length || o.sources.length || o.yearFrom || o.lang || o.title || o.guest || o.ai)) ? JSON.stringify(o) : '';

// What the model said about titles the rules could not split, for every later search too.
const answers = new Map(), ASK_MAX = 12, ASK_LAST_MS = 5000;
let stuck = false; // it kept a whole search waiting and said nothing: not waited for until it answers again
const partsKey = x => x.parts.join('\n');
export function mergeAndRank(all, query, mode, opts) {
    all = all.filter(r => !r.gone && !knownGone(r)); // its file was removed from the site that had it
    tidyAll(all);
    // A part that is the whole search is as likely the title ("Rob Roy") as the author: left alone.
    if (opts && opts.ai) {
        const read = doubtful(all).filter(x => { const n = answers.get(partsKey(x)); return n >= 0 && fold(x.parts[n]) !== fold(query) && settle(x, n); });
        if (read.length) tidyAll(all); // an author it found settles other titles too
    }
    if (opts) all = all.filter(r => keepResult(r, opts));
    const isbn = isIsbnQuery(query);
    const typed = fold(query);
    if (!isbn) query = spelled(query, all);
    const phrase = fold(query), digits = phrase.replace(/ /g, '');
    // A search for a writer ("stephen king") is for their books: titles with the name in them are mostly about them.
    const words = queryWords(query), names = n => { const by = fold(n).split(' ').map(stem); return words.every(w => near(new Set(words.length > 1 ? by : by.slice(-1)), w)); }; // one word: the last name ("physics" is not "Physics Survey Committee")
    const theirs = new Set(all.filter(r => String(r.author || '').split(', ').some(names)));
    // Of several names with those words ("Stephen King", "Stephen King-Hall") the one with the most books here is meant.
    if (words.length > 1) {
        const by = new Map();
        for (const r of theirs) for (const n of r.author.split(', ').filter(names)) by.set(n, (by.get(n) || 0) + 1);
        const [who, n] = [...by].sort((a, b) => b[1] - a[1])[0] || [];
        if (n > 2) for (const r of theirs) if (!wroteIt(r, who)) theirs.delete(r);
    }
    const writer = !isbn && !(opts && opts.title) && theirs.size > 2 && theirs.size > all.filter(r => !theirs.has(r) && fold(r.title).includes(phrase)).length;
    all.forEach(r => {
        r._score = scoreResult(r, query);
        r._share = isbn ? 1 : relevance(r, query);
        r._band = bandOf(r._share);
        // With the author's name in the search, the title is judged against the rest of it.
        const p = writer || isbn || r._band < 3 ? '' : (opts && opts.title ? fold(opts.title) : withoutAuthor(r, query)) || phrase;
        if (p) {
            const title = String(r.title).replace(/^.*·\s*/, '').replace(/\s*[(\[].*$/, '');
            // A title that is exactly the search comes first, then the search and more after a colon ("murder orient express":
            // or with its small words), then one with the search as a whole phrase in it, then all the words scattered about.
            if (bare(fold(title)) === bare(p)) r._band = 6;
            else if (bare(fold(title.replace(/\s*:.*$/, ''))) === bare(p) || (p.includes(' ') && queryWords(title).join(' ') === queryWords(p).join(' '))) r._band = 5;
            else if (fold(r.title).includes(p)) r._band = 4;
        }
        // Files someone named after a search ("dune", by "dune"), or after an ISBN, say nothing about what they are.
        if (r._band > 1 && (isbn ? fold(r.title).replace(/ /g, '').includes(digits) : fold(r.raw.title) === typed && fold(r.raw.author) === typed)) r._band = 1;
        // For the page: this shares few words with the search or none, so it is not a "best match".
        if (r._band < 2) r.loose = true; else delete r.loose;
    });
    // Unrelated results go, unless nothing matches at all (then the closest are still better than nothing).
    let pool = all.filter(r => r._band > 0);
    if (!pool.length) pool = all;
    place(pool, query, mode, opts, writer && theirs);
    pool.sort((a, b) => Math.min(b._band, 3) - Math.min(a._band, 3) || b._place - a._place);
    const seen = new Set();
    const out = interleaveGroups(pool, r => Math.min(r._band, 3) + '|' + Math.round(r._place / 8)).filter(r => {
        // Source, format and language are part of the key so other sources, formats and translations of the same book stay visible.
        // As the library wrote them: two editions tidied to the same name are still two.
        const key = ((r.raw.title||'') + '|' + (r.raw.series||'') + '|' + (r.raw.author||'') + '|' + (r.source||'') + '|' + (r.format||'') + '|' + (r.language||'')).toLowerCase().replace(/\s+/g,' ').trim();
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
    });
    // For the "(AI)" label (owner's choice: with the AI on it also marks what the rules cleaned up).
    if (opts && opts.ai) for (const r of out) r.tidied = r.title !== r.raw.title || r.author !== (r.raw.author || '') || (r.series || '') !== r.raw.series || (r.language !== r.raw.language && !!r.language && r.language !== 'English');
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
const once = (key, fn) => { if (!resolving.has(key)) resolving.set(key, fn().catch(() => {}).finally(() => resolving.delete(key))); return resolving.get(key); };
// Whether /resolve has details to add to a result whose link is already known.
export const wantsMore = r => { const s = !r._more && SOURCES.find(x => x.source === r.source); return !s || !(s.more || s.look) ? '' : s.look ? 'look' : s.shown ? 'show' : 'now'; };
export async function resolveOne(id, { more = true, look = true } = {}) {
    const r = resultStore.get(id);
    if (!r) return null;
    const src = SOURCES.find(s => s.source === r.source) || {};
    if (!r.directUrl && !r.magnet) {
        if (src.resolveOne) await once(id, async () => src.resolveOne(r, r._mode || 'ebooks'));
        r._resolved = true;
    }
    if (more && !r._more && (look || !src.look || !src.more)) { if (src.more) await once(id + '+', async () => src.more(r)); r._more = true; }
    return decorate(r); // its link is known now
}

const RESOLVE_DEADLINE_MS = 12000;

// onProgress is optional. The streaming route passes it and receives {sources:[names]} once, then
// {done, count, status, results} each time a source finishes (results is the merged list so far).
const GUEST_DEADLINE_MS = 60e3;
// A piece cut out of a page keeps the whole page in memory for as long as it lives, and results live long: copies instead.
const ownText = list => Object.assign(JSON.parse(JSON.stringify(list)), { unavailable: list.unavailable, failed: list.failed });
// As long as the page waits (PATIENCE in search.js).
export const wasSlow = (h, now = Date.now()) => !!h && (h.fails > 1 || (now - h.at < 10 * 60e3 && (h.status !== 'ok' || h.ms > 4500)));
async function runFullSearch(query, mode, onProgress, opts) {
    opts = opts || { formats: [], sources: [], yearFrom: 0, yearTo: 0 };
    const started = Date.now();
    // Someone who picked the libraries wants to hear from them.
    const limit = name => (opts.sources.length ? MOST_MS : limitOf(name, mode));
    // Each source is a named job, so adding or skipping one never shifts positions.
    // With advanced search the user can pick sources, and unchosen ones never run.
    const jobs = [];
    for (const s of SOURCES) {
        if (!s.kinds.includes(mode) || (s.applies && !s.applies()) || sourcesOff.has(s.id) || (opts.sources.length ? !opts.sources.includes(s.id) : (sourceHealth[s.id] || {}).until > started)) continue;
        // Nothing goes on longer than the longest wait, though a search may have given it up before.
        const fn = q => { const t0 = Date.now(); return givenUp.run(AbortSignal.timeout(MOST_MS), () => s.search(q, mode)).then(v => { if (!v.unavailable && !v.failed) noteTime(s.id, Date.now() - t0, v.length); return ownText(v); }); };
        jobs.push({ name: s.id, fn, run: fn(isbnOf(query) || query) }); // an ISBN with its hyphens is five words to some
    }

    // Streaming callers (the page) get results as each source finishes and ask for direct links
    // afterwards through /resolve. Plain callers (the JSON API) wait for direct links before the reply.
    const streaming = !!onProgress;
    const norm = (name, v) => { const s = sourceById(name); return s && s.map ? s.map(v) : v; };
    const got = {};
    let finished = false;
    const snapshot = () => mergeAndRank([].concat(...Object.values(got).map(v => v.slice())), query, mode, opts);
    // The model reads unclear titles while the slower libraries are still answering, best results first.
    let asking = Promise.resolve();
    const asked = new Set();
    let heard = false;
    const askAbout = results => {
        if (opts.ai) for (const x of doubtful(results)) {
            const k = partsKey(x);
            if (answers.has(k) || asked.has(k) || asked.size >= ASK_MAX) continue;
            asked.add(k);
            asking = asking.then(async () => {
                const n = finished ? null : await pickAuthor(x.parts);
                if (n === null) return;
                heard = true; stuck = false;
                answers.set(k, n);
                if (answers.size > 2000) answers.delete(answers.keys().next().value);
            });
        }
        return results;
    };
    // Plain callers: a source's direct links are looked up as soon as its own search answers, so they no longer
    // wait for the slowest library. resolveAbbMagnets fills in the raw AudiobookBay objects before norm().
    const resolveJobs = [];
    const resolveSoon = (name, v) => { const s = sourceById(name); if (streaming || !v.length || !s) return; if (s.resolve) resolveJobs.push(s.resolve(v, mode).catch(() => {})); if (s.more && !s.look) resolveJobs.push(...v.slice(0, 8).map(r => s.more(r).catch(() => {}))); };

    // Mobilism without an account, beside the rest: it takes longer than their deadline, and nothing else waits for it.
    let partial = false, guestHits = [];
    const guest = streaming && opts.guest && !jobs.some(j => j.name === 'mobilism') && withDeadline(guestMobilism(query, opts.guest), GUEST_DEADLINE_MS, null).catch(() => null).then(v => {
        partial = !v;
        guestHits = got.mobilism = v || [];
        onProgress({ done: 'mobilism', count: guestHits.length, status: v ? 'ok' : 'error', results: snapshot() });
    });
    // slow: those that failed or took long a moment ago. Their results still join, but the page does not wait for them.
    if (onProgress) onProgress({ sources: [...jobs.map(j => j.name), ...(guest ? ['mobilism'] : [])], slow: jobs.map(j => j.name).filter(n => wasSlow(sourceHealth[n], started)) });
    // "dune frank herbert": some libraries find nothing once the author's name is in the search. Those that answered
    // empty are asked again with just the title words (advanced search's Title, or the search without the top match's
    // author), as soon as three results agree on them; only when they never do, once every library is in.
    const byName = {};
    let tellTitle;
    const titleKnown = new Promise(ok => { tellTitle = ok; });
    let told = false;
    // A misspelt search ("harry poter") is asked again the way the results have it.
    const titleQ = least => {
        const all = [].concat(...Object.values(byName)), q = isIsbnQuery(query) ? query : spelled(query, all);
        return opts.title || titleWordsOf(q, all, least) || (fold(q) !== fold(query) ? q : '');
    };
    const again = [];
    const retry = j => titleKnown.then(async t => {
        if (!t || fold(t) === fold(query)) return;
        const v = await withDeadline(j.fn(t), limit(j.name), []);
        if (!v.length || finished) return;
        byName[j.name] = v;
        resolveSoon(j.name, v);
        noteHealth(j.name, 'ok', started);
        if (streaming) { got[j.name] = norm(j.name, v); onProgress({ done: j.name, count: v.length, status: 'ok', results: snapshot() }); }
    }).catch(() => {});
    await Promise.allSettled(jobs.map(j => {
        let reported = false;
        const report = (v, count, status) => {
            if (reported) return;
            reported = true;
            noteHealth(j.name, status, started);
            byName[j.name] = v;
            if (status === 'ok' && !v.length) again.push(retry(j));
            if (streaming && !finished) {
                got[j.name] = norm(j.name, v);
                onProgress({ done: j.name, count, status, results: askAbout(snapshot()) });
            }
            const t = !told && titleQ(3);
            if (t) { told = true; tellTitle(t); }
        };
        j.run.then(v => report(v, v.length, v.unavailable ? 'unavailable' : v.failed ? 'error' : 'ok'), () => report([], 0, 'error'));
        const late = [], nothing = () => !Object.values(byName).some(l => l.length);
        // With nothing found yet, the ones still looking get all the time there is.
        return withDeadline(j.run, limit(j.name), late).then(v => (v === late && nothing() ? withDeadline(j.run, MOST_MS - (Date.now() - started), late) : v))
            .then(v => { report([], 0, 'timeout'); resolveSoon(j.name, v); return v; });
    }));
    noteFailures(jobs.map(j => j.name).filter(n => !sourceById(n).main)); // a main library is never left out
    tellTitle(titleQ());
    await Promise.allSettled(again);
    const count = n => (byName[n] || []).length;
    const meta = () => Object.fromEntries(SOURCES.map(s => [s.id, count(s.id)]));

    if (streaming) {
        if (guest) { await guest; byName.mobilism = guestHits; }
        askAbout(snapshot());
        if (!stuck) stuck = await withDeadline(asking.then(() => false), ASK_LAST_MS, true) && !heard;
        finished = true;
        jobs.forEach(j => { if (!got[j.name]) got[j.name] = norm(j.name, byName[j.name] || []); });
        return { results: snapshot(), meta: meta(), partial };
    }

    // The lookups started by resolveSoon get RESOLVE_DEADLINE_MS more once every search is in, as before.
    await withDeadline(Promise.allSettled(resolveJobs), RESOLVE_DEADLINE_MS, null);
    jobs.forEach(j => { got[j.name] = norm(j.name, byName[j.name] || []); });
    return { results: snapshot(), meta: meta() };
}

// ── Search cache ────────────────────────────────────────────────────────────
// /search/all answers are kept in memory for 10 minutes, as text, and then let go whether or not anyone asks again.
// Never on disk. Empty ones are not kept, so a temporary outage does not stick.
const ANSWER_TTL_S = 600, ANSWERS_MAX = 500, ANSWERS_CHARS_MAX = 60e6;
export const keptAnswers = new Map(); // key -> { body, until, timer }
let keptChars = 0;
function dropAnswer(key) {
    const a = keptAnswers.get(key);
    if (a) { clearTimeout(a.timer); keptChars -= a.body.length; keptAnswers.delete(key); }
}
export function keepAnswer(key, body, ttlSec) {
    dropAnswer(key);
    keptAnswers.set(key, { body, until: Date.now() + ttlSec * 1000, timer: setTimeout(dropAnswer, ttlSec * 1000, key).unref() });
    keptChars += body.length;
    while (keptAnswers.size > ANSWERS_MAX || keptChars > ANSWERS_CHARS_MAX) dropAnswer(keptAnswers.keys().next().value);
}
// The time is looked at as well: a computer that slept did not run the timer.
const keptAnswer = key => { const a = keptAnswers.get(key); return a && a.until >= Date.now() ? JSON.parse(a.body) : null; };
// The main source (LibGen, AudiobookBay for audiobooks) sometimes fails for a moment. If it returned nothing, cache for 1 minute only.
const degradedTtl = (meta, mode) => (meta && meta[mode === 'audiobooks' ? 'audiobookbay' : 'libgen'] > 0 ? ANSWER_TTL_S : 60);
const answerKey = (mode, query, opts) => 'mode=' + mode + '&q=' + encodeURIComponent((query || '').trim().toLowerCase())
    + (optsKey(opts) ? '&o=' + encodeURIComponent(optsKey(opts)) : '')
    // Switching a source off must not be hidden by a remembered answer.
    + (sourcesOff.size ? '&off=' + [...sourcesOff].sort().join(',') : '');

// The whole answer (/search/all without stream, and /api/v1/search). The cache holds every result, shared
// with the streamed search; links=direct and the libraries count are applied on the way out.
async function plainSearch(url, mode, query, opts) {
    const key = answerKey(mode, query, opts);
    let out = keptAnswer(key);
    if (!out) {
        const { results, meta } = await runFullSearch(query, mode, undefined, opts), body = JSON.stringify({ source: 'all', results, meta });
        if (results.length) keepAnswer(key, body, degradedTtl(meta, mode));
        out = JSON.parse(body);
    }
    out.results = keepResults(out.results, mode);
    // The page's own search leaves the links to the page: the first of each library are looked up now, as a search from here does.
    if (out.unlinked) {
        const n = {}, first = out.results.filter(r => !r.directUrl && !r.magnet && !r._resolved && RESOLVABLE.has(r.source) && (n[r.source] = (n[r.source] || 0) + 1) <= 8);
        await withDeadline(Promise.allSettled(first.map(r => resolveOne(r.id, { more: false }))), RESOLVE_DEADLINE_MS, null);
        delete out.unlinked;
    }
    // links=direct: only results with a file link (no source pages, no magnets).
    if (url.searchParams.get('links') === 'direct') out.results = out.results.filter(r => r.directUrl);
    const names = Object.keys(out.meta || {});
    out.libraries = { answered: names.filter(n => out.meta[n] > 0).length, total: names.length };
    return ok(out);
}

// ── Router ──────────────────────────────────────────────────────────────────

export default {
    async fetch(request) {
        if (request.method === 'OPTIONS') return new Response(null, { headers: CORS });

        const url   = new URL(request.url);
        const path  = url.pathname;

        if (path === '/torrent') return torrentFile(url.searchParams.get('id') || '');

        if (path === '/resolve') {
            const r = await resolveOne(url.searchParams.get('id') || '', { look: !url.searchParams.has('visitor') });
            if (!r) return err('Unknown or expired result', 404);
            return ok({ id: r.id, gone: !!r.gone, coverUrl: r.coverUrl || '', directUrl: r.directUrl || '', magnet: r.magnet || '', infoHash: r.infoHash || '', downloadUrl: r.downloadUrl, format: r.format || '', holds: r.holds || '', filesize: r.filesize || 0, directFrom: r.directFrom || '', linkType: r.linkType, length: r.length || '', bitrate: r.bitrate || '', tracks: r.tracks || 0, abridged: r.abridged ?? null, narrator: r.narrator || '', title: r.title, author: r.author || '', series: r.series || '', year: r.year || '', pages: r.pages || '' });
        }
        if (path === '/dl/zlib') return zlibDownload(url.searchParams.get('id') || '', url.searchParams.get('hash') || '');

        // q, or title and author given separately (advanced search / API callers)
        const query = (url.searchParams.get('q') || [url.searchParams.get('title'), url.searchParams.get('author')].filter(Boolean).join(' ')).trim().slice(0, 300);
        const mode  = url.searchParams.get('mode') === 'audiobooks' || /^audio/.test(url.searchParams.get('kind') || '') ? 'audiobooks' : 'ebooks';
        const opts  = parseOpts(url);

        if (!/[\p{L}\p{N}]/u.test(query)) return err('No query provided', 400); // "???" finds whatever a library shows by itself
        const blocked = searchBlocked();
        if (blocked) return err(blocked, 503);

        try {
            const one = path.startsWith('/search/') && sourceById(path.slice(8));
            if (one) return ok({ source: one.id, results: await searchOne(one, query, mode) });

            if (path === '/search/all') {
                // stream=1 sends one JSON object per line: progress events, then a final {final: {...}} line
                // with the full result. The page uses it to show results as each source finishes.
                // A cached answer is sent as plain JSON instead.
                if (url.searchParams.get('stream') === '1') {
                    const key = answerKey(mode, query, opts), hit = keptAnswer(key);
                    if (hit) { delete hit.unlinked; hit.results = keepResults(hit.results, mode); return ok(hit); }
                    const ts = new TransformStream();
                    const writer = ts.writable.getWriter();
                    const enc = new TextEncoder();
                    const send = o => writer.write(enc.encode(JSON.stringify(o) + '\n')).catch(() => {});
                    (async () => {
                        try {
                            const { results, meta, partial } = await runFullSearch(query, mode, send, opts);
                            await send({ final: { source: 'all', results, meta } });
                            if (results.length > 0 && !partial) keepAnswer(key, JSON.stringify({ source: 'all', results, meta, unlinked: true }), degradedTtl(meta, mode));
                        } catch (e) {
                            await send({ error: String(e && e.message || e) });
                        } finally { writer.close().catch(() => {}); }
                    })();
                    return new Response(ts.readable, { headers: Object.assign({}, CORS, { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store' }) });
                }

                return plainSearch(url, mode, query, opts);
            }

            if (path === '/api/v1/search') return plainSearch(url, mode, query, opts);

            return err('Unknown endpoint', 404);
        } catch(e) {
            return err('Search error: ' + e.message);
        }
    },
};
