// Fetches a file the way a person would: opens the page, waits out its timer, presses the right button, and stops when
// a file arrives. Rules choose the button (links.js); the local model (ai.js) is asked only when they cannot.
//
// It never types, signs in, pays or solves a check for people: it says it needs a person (onNeed) and carries on from
// the same page once they have passed it. What arrives counts only if its own first bytes are a book, audio or an
// archive, since adverts dress up as downloads.
import fs from 'node:fs';
import path from 'node:path';
import { DATA, readJson, writeJson } from './config.js';
import { agentPage, allowed, downloading } from './browser.js';
import { pageItems, filesOn, rankButtons, sureButton, buttonKey, waitOn, fileGone, needsAccount, usedUp, hostOf, plainFile, sniff, fits, siteOf as siteName } from './links.js';
import * as ai from './ai.js';

const MAX_CLICKS = 8, MAX_MS = 5 * 60e3, PERSON_MS = 15 * 60e3;
const sleep = ms => new Promise(ok => setTimeout(ok, ms));

// What each site did before: which buttons led to a file, and how often it worked, failed or needed a person.
const SITES_FILE = path.join(DATA, 'sites.json');
let sites = null;
const siteOf = host => { sites ||= readJson(SITES_FILE, {}) || {}; return sites[host] ||= { ok: 0, bad: 0, person: 0, keys: [] }; };
function learn(host, how, keys) {
    if (!host) return;
    const s = siteOf(host);
    // Old results fade, so a site that recovers is tried again.
    if (s.ok + s.bad > 20) { s.ok /= 2; s.bad /= 2; s.person /= 2; }
    s[how]++;
    if (how === 'ok') s.keys = [...new Set(keys)].slice(0, MAX_CLICKS);
    if (how === 'bad') s.keys = [];
    const names = Object.keys(sites);
    if (names.length > 300) delete sites[names[0]];
    writeJson(SITES_FILE, sites);
}
// Best mirror first: the ones that worked, then new ones, then those that need a person or failed.
export function orderMirrors(urls) {
    const score = u => { const s = siteOf(hostOf(u)); return (s.ok + 1) / (s.ok + s.bad * 1.5 + 2) - (s.person > s.ok / 2 ? 0.3 : 0); };
    return urls.map((u, i) => ({ u, i, s: score(u) })).sort((a, b) => b.s - a.s || a.i - b.i).map(x => x.u);
}

export const headOf = async file => { const fd = await fs.promises.open(file, 'r'); try { const b = Buffer.alloc(8192); const { bytesRead } = await fd.read(b, 0, 8192, 0); return b.subarray(0, bytesRead); } finally { await fd.close(); } };
export async function typeOf(file, name, kind) { const t = sniff(await headOf(file), name); return t && fits(t, kind) ? t : ''; }

async function look(page, root = '') {
    // The page may be on its way elsewhere: a moment later it can be read again.
    for (let i = 0; i < 3; i++) { try { return await page.evaluate(pageItems, root); } catch (e) { if (page.isClosed()) throw e; await sleep(400); } }
    return { url: page.url(), title: '', text: '', items: [], check: false };
}

// A page that is slow to finish is read as it is, and a link that is the file itself starts a download instead of a page.
async function goTo(page, url) {
    await allowed(url);
    const why = await page.goto(url, { waitUntil: 'commit', timeout: 25000 }).then(() => '', e => e.message);
    // Some never say they are done: whoever called looks again as it fills in.
    if (!why) await page.waitForLoadState('domcontentloaded', { timeout: 8000 }).catch(() => {});
    if (/ERR_(NAME|CONNECTION|ADDRESS|SSL|CERT|INTERNET|TIMED)/.test(why)) throw new Error('the site could not be reached');
    // A redirect is not seen by the page's own guard: nothing is read from a page it should not have come to.
    if (/^https?:/i.test(page.url())) await allowed(page.url());
}
const aborted = signal => { if (signal && signal.aborted) throw signal.reason || new Error('Cancelled'); };

// Reads the page a result leads to: [{ label, mirrors }], empty when the page has no files or hosts of its own, and
// `page`, what it said. post: a forum post, where every outside link counts. gate: the word its library asks for first.
export async function findParts(url, { kind, format, title = '', root = '', post = false, gate, signal, onNeed }) {
    return onPage(url, signal, async tab => {
        let page, parts = [];
        const box = gate && hostOf(tab.page.url()) === gate.host && tab.page.locator(gate.box).first();
        if (box && await box.count()) {
            await box.fill(gate.word, { timeout: 5000 });
            await Promise.all([tab.page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {}), box.press('Enter')]);
        }
        // Some pages put their links in with a script, a moment later.
        for (let i = 0; i < 6; i++) {
            aborted(signal);
            page = await look(tab.page, root);
            if (page.check) { await person(tab.page, onNeed, signal); i = 0; continue; }
            parts = filesOn(page, { kind, format, post });
            if (parts.length || (i > 1 && sureButton(rankButtons(page, { kind, format, title }), page) >= 0)) break;
            await sleep(700);
        }
        if (page && !parts.length && fileGone(page)) throw Object.assign(new Error('The file is gone from this page'), { gone: true });
        // The chapters, for when the whole book in one file does not come.
        const alt = kind === 'audiobook' && parts.length === 1 ? filesOn(page, { kind, format, post, whole: false }) : [];
        return { parts, page, alt: alt.length > 1 ? alt : null };
    });
}

async function onPage(url, signal, read) {
    const tab = await agentPage();
    if (!tab) throw new Error('This needs the background browser, which is not available');
    const stop = () => tab.close();
    if (signal) signal.addEventListener('abort', stop, { once: true });
    try {
        await goTo(tab.page, url);
        return await read(tab);
    } finally { if (signal) signal.removeEventListener('abort', stop); await tab.close(); }
}

// Waits for a person to pass the check on this page.
async function person(page, onNeed, signal) {
    if (!onNeed) throw Object.assign(new Error('The site wants proof you are a person'), { person: true });
    onNeed(page);
    try {
        for (const until = Date.now() + PERSON_MS; Date.now() < until;) {
            await sleep(1500);
            aborted(signal);
            if (page.isClosed()) throw new Error('The page was closed');
            if (!(await look(page)).check) return;
        }
    } finally { onNeed(null); }
    throw Object.assign(new Error('Nobody passed the check for people in time'), { person: true });
}

// Presses its way from `url` to a file. Resolves { wait, done, remove }: wait(meter) gives { file, name, type }, done(ok)
// remembers how it went. For a file the page links plainly, { link, headers, remove } for the caller to fetch. onStep('wait', seconds) and the like say what it is doing.
// press: go through the page even for a plain link, for sites that refuse a direct fetch. want: the file's link on that page, when it is known.
export async function clickThrough(url, { kind, format, title = '', signal, onStep = () => {}, onNeed, press = false, want = '' }) {
    if (!press && plainFile(url, kind)) return { link: url, headers: {}, remove: async () => {} };
    const tab = await agentPage();
    if (!tab) throw new Error('This needs the background browser, which is not available');
    const { page } = tab, host = hostOf(url), known = siteOf(host).keys.slice(), pressed = new Map(), keys = [];
    let dl = null, helped = false;
    const sent = [], got = d => { dl ||= d; sent.push(d); };
    page.on('download', got);
    page.on('dialog', d => d.dismiss().catch(() => {}));
    // Adverts open tabs of their own. Some sites send the file from one, so it gets a moment.
    page.on('popup', async p => { p.on('download', got); tab.guard(p).catch(() => {}); await sleep(6000); if (!dl) p.close().catch(() => {}); });
    const stop = () => { for (const d of sent) d.cancel().catch(() => {}); tab.close(); };
    if (signal) signal.addEventListener('abort', stop, { once: true });
    const plain = async link => {
        const cookies = await page.context().cookies(link).catch(() => []);
        return { link, headers: { Referer: page.url(), ...(cookies.length ? { Cookie: cookies.map(c => `${c.name}=${c.value}`).join('; ') } : {}) }, remove: async () => {} };
    };
    const failed = msg => Object.assign(new Error(msg), { host });
    try {
        onStep('open');
        await goTo(page, url);
        let end = Date.now() + MAX_MS, idle = 0, clicks = 0, asked = '', timer = { n: 0, at: 0 };
        while (!dl) {
            aborted(signal);
            if (Date.now() > end) throw failed('The site took too long');
            // A redirect is not seen by the page's own guard, so where it ended up is checked before anything is read or pressed.
            if (/^https?:/i.test(page.url())) await allowed(page.url());
            const snap = await look(page);
            if (dl) break;
            if (snap.check) { helped = true; const t = Date.now(); await person(page, onNeed, signal); end += Date.now() - t; idle = 0; continue; }
            if (fileGone(snap)) throw failed('The file is gone from this site');
            const open = { ...snap, items: snap.items.map(i => (i.off || (pressed.get(snap.url + buttonKey(i)) || 0) >= 2 ? { ...i, text: '', href: '', file: false } : i)) };
            // The page has the one file, however often it links it (a player and a download link, say).
            const files = filesOn(snap, { kind, format });
            if (!press && !clicks && files.length === 1 && plainFile(files[0].mirrors[0], kind)) return await plain(files[0].mirrors[0]);
            const ranked = rankButtons(open, { kind, format, title });
            // A number that stands still is no timer. Once one has run out, the page gets its time to go on.
            let wait = waitOn(snap.text);
            if (wait !== timer.n) { if (!wait) idle = 0; timer = { n: wait, at: Date.now() }; } else if (Date.now() - timer.at > 4000) wait = 0;
            // What worked here last time, then the rules, then the model for a page that has settled.
            let n = ranked.filter(r => r.score > -20 && known.includes(buttonKey(open.items[r.n])) && !keys.includes(buttonKey(open.items[r.n])) && (open.items[r.n].text || open.items[r.n].href)).map(r => r.n)[0] ?? sureButton(ranked, open);
            if (press && !clicks && files.length === 1) { const f = open.items.findIndex(i => i.href === files[0].mirrors[0]); if (f >= 0) n = f; }
            if (want && !clicks) { const f = open.items.findIndex(i => i.href === want); if (f >= 0) n = f; }
            // A button pressed already gets its time to work before it is pressed again.
            if (n >= 0 && pressed.has(snap.url + buttonKey(open.items[n])) && idle < Math.max(6, Math.min(wait + 2, 90))) n = -1;
            const state = snap.url + '|' + snap.items.filter(i => !i.off).map(i => i.text).join('|');
            if (n < 0 && !wait && idle >= 2 && asked !== state) { asked = state; if (ai.aiStatus().state === 'ready') onStep('think'); n = await ai.pickButton(open, ranked).catch(() => -1); }
            if (n < 0) {
                idle++;
                if (wait) onStep('wait', wait); else if (idle > 2) onStep('look');
                if (usedUp(snap) && idle > 3) throw Object.assign(failed('This site gives no more files for now. Try again in a few hours'), { later: true });
                if (needsAccount(snap) && idle > 3) throw failed('This site only gives the file to members');
                if (idle > (wait ? 100 : 15)) throw failed('No download was found on the page');
                await sleep(1000);
                continue;
            }
            if (++clicks > MAX_CLICKS) throw failed('The site kept asking for more clicks');
            const it = open.items[n], key = buttonKey(it);
            // A plain link to the file, not another page about it: fetched directly, which also saves PDFs the browser would open.
            if (!press && it.href && plainFile(it.href, kind) && !pressed.has(snap.url + key)) return await plain(it.href);
            onStep('press', it.text);
            pressed.set(snap.url + key, (pressed.get(snap.url + key) || 0) + 1);
            keys.push(key);
            idle = 0;
            const el = page.locator(`[data-rbsd="${n}"]`).first();
            // Something lying over the button (a banner) does not stop a click sent to it.
            await el.click({ timeout: 4000 }).catch(() => el.evaluate(e => e.click()).catch(() => {}));
            for (let i = 0; i < 8 && !dl; i++) { await sleep(250); if (page.url() !== snap.url && i > 2) break; }
        }
        const started = Date.now() - 5000;
        onStep('receive');
        // An advert may have sent a file along with it, even first: the site's own is tried before one from elsewhere.
        await sleep(1200);
        const site = siteName(host), rank = d => (siteName(hostOf(d.url())) === site ? 0 : /\.(exe|msi|apk|dmg|scr|js|crx)$/i.test(d.suggestedFilename()) ? 2 : 1);
        sent.sort((a, b) => rank(a) - rank(b));
        // Waits for the first that is a book. The browser says nothing on the way, so its folder is watched for how much is there.
        const wait = async meter => {
            let over = false, size = 0, moved = Date.now();
            const watch = setInterval(() => {
                const now = downloading(started);
                if (now > size) { size = now; moved = Date.now(); meter(size); } else if (Date.now() - moved > 90e3 && !over) { over = true; for (const d of sent) d.cancel().catch(() => {}); }
            }, 1000);
            try {
                let arrived = false;
                for (const d of sent) {
                    if (/^https?:/i.test(d.url())) await allowed(d.url());
                    const file = await d.path().catch(() => ''), name = d.suggestedFilename();
                    const type = file && await typeOf(file, name, kind);
                    if (type) return { file, name, type };
                    arrived ||= !!file;
                }
                throw failed(over ? 'the site stopped sending' : arrived ? 'it sent something that is not a book' : 'the download broke off');
            } finally { clearInterval(watch); }
        };
        return { wait, done: async ok => { learn(host, ok ? 'ok' : 'bad', keys); if (helped) learn(host, 'person', keys); }, remove: async () => { for (const d of sent) await d.delete().catch(() => {}); await tab.close(); } };
    } catch (e) {
        if (!e.later && !(signal && signal.aborted)) learn(host, e.person ? 'person' : 'bad', keys);
        throw signal && signal.aborted ? signal.reason || e : e;
    } finally {
        if (signal) signal.removeEventListener('abort', stop);
        if (!dl) await tab.close();
    }
}
