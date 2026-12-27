// Optional background browser (Playwright, Chromium). One persistent profile in the data directory
// so a site's verification, once passed by the user (see Remote verification), is remembered for later
// searches. Fails soft everywhere: without Playwright/Chromium every function returns null/false.
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { AsyncLocalStorage } from 'node:async_hooks';
import { extractZip } from './zip.js';
import { assertPublicUrl } from './netguard.js';

// A desktop browser UA with the installed Chromium's real major version. A fixed older version contradicted
// what the browser itself reports, and bot checks (Z-Library's DiamWall) failed even a person's click for it.
// Sites tie cookies to the UA, so it only changes when Chromium is updated.
const uaFor = version => `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${String(version).split('.')[0]}.0.0.0 Safari/537.36`;
let chromeUa = '';
const IDLE_CLOSE_MS = 5 * 60 * 1000;

let profileDir = path.join(process.cwd(), 'data', 'browser-profile');
export const setProfileDir = d => { profileDir = path.join(d, 'browser-profile'); };

let ctx = null;        // headless context, kept open between searches and closed when idle
let idleTimer = null;
let opening = null;    // a profile can only be opened once, so whoever comes meanwhile waits for the same one

const playwright = () => import('playwright').catch(() => null);
// page.content() waits for a navigation in progress, forever if the page never finishes loading.
const htmlOf = page => Promise.race([page.content().catch(() => ''), new Promise(ok => setTimeout(() => ok(''), 5000).unref())]);
// A job that hangs (a page that never settles) must not block every later one, so each gets at most 60 s
// and then answers with fallback. ponytail: the stuck page stays open until the browser idles out.
// The signal of the search something is asked for, without handing it through every library's code. Once a search has given
// a library up, what it still had waiting here is skipped, so it does not hold up the next one.
export const givenUp = new AsyncLocalStorage();
// A few tabs at once, by the machine's cores; what shares one page (turn: its name) goes one after another.
const TABS = Math.max(2, Math.min(4, os.availableParallelism() >> 1));
let busy = 0;
const waiting = [], turns = new Map();
async function queue(fn, fallback = null, turn = '') {
    const dropped = givenUp.getStore();
    const before = turn && turns.get(turn);
    let done;
    if (turn) { const mine = new Promise(ok => { done = () => { if (turns.get(turn) === mine) turns.delete(turn); ok(); }; }); turns.set(turn, mine); }
    await before;
    if (busy >= TABS) await new Promise(ok => waiting.push(ok)); else busy++;
    let t;
    try {
        if (dropped && dropped.aborted) return fallback;
        const late = new Promise(ok => { t = setTimeout(() => { console.warn('Background browser job took over 60 s, skipped'); ok(fallback); }, 60e3); t.unref(); });
        return await Promise.race([fn(), late]);
    } finally {
        clearTimeout(t);
        if (waiting.length) waiting.shift()(); else busy--;
        if (done) done();
    }
}

// True when Playwright is installed AND its Chromium has been downloaded.
export const browserAvailable = async () => {
    const pw = await playwright();
    try { return !!pw && fs.existsSync(pw.chromium.executablePath()); } catch (e) { return false; }
};

// Downloads Chromium the first time it is missing, so a plain `npm start` install gets the full feature set
// without extra steps. Docker images already contain it, so this does nothing there. Safe to call at startup.
export async function ensureBrowser() {
    const pw = await playwright();
    if (!pw) return false;
    ensureAdblock();
    if (await browserAvailable()) return true;
    console.log('Setting up the background browser (one time, about 150 MB)...');
    try {
        // The CLI file is not an exported subpath, so find it next to package.json.
        const cli = path.join(path.dirname(createRequire(import.meta.url).resolve('playwright/package.json')), 'cli.js');
        await new Promise((done, fail) => spawn(process.execPath, [cli, 'install', 'chromium'], { stdio: 'inherit' }).on('exit', done).on('error', fail));
    } catch (e) {
        console.warn('Could not set up the background browser automatically. Run: npx playwright install chromium');
    }
    return browserAvailable();
}

// uBlock Origin Lite blocks adverts in every page the background browser opens (the original uBlock Origin no longer
// runs in Chromium). Chromium writes an index into the extension's folder, so it is unpacked beside the profile,
// never used from the read-only image. The image brings the zip (UBLOCK_ZIP); elsewhere it is downloaded once.
// GPL-3.0, kept apart from RaveBSD's own code. To update: change all three here and in the Dockerfile.
const UBLOCK = { version: '2026.1223.54', sha256: '23786d6edc047dbb0705bfa23b1abaea564e0569baa8868599f858c35450ebb5',
    url: 'https://github.com/uBlockOrigin/uBOL-home/releases/download/2026.1223.54/uBOLite_2026.1223.54.chromium.zip' };
let adblock = null; // a promise for its folder, '' when there is none
export function ensureAdblock() {
    return adblock ||= (async () => {
        const root = path.join(path.dirname(profileDir), 'ublock'), dir = path.join(root, UBLOCK.version), tmp = path.join(root, 'new');
        if (fs.existsSync(path.join(dir, 'manifest.json'))) return dir;
        fs.rmSync(root, { recursive: true, force: true });
        fs.mkdirSync(tmp, { recursive: true });
        const given = process.env.UBLOCK_ZIP;
        const zip = given ? fs.readFileSync(given) : Buffer.from(await (await fetch(UBLOCK.url, { signal: AbortSignal.timeout(60000) })).arrayBuffer());
        if (crypto.createHash('sha256').update(zip).digest('hex') !== UBLOCK.sha256) throw new Error('the file is not the expected one');
        const file = path.join(root, 'ublock.zip');
        fs.writeFileSync(file, zip);
        await extractZip(file, tmp, 200e6);
        fs.rmSync(file);
        fs.renameSync(tmp, dir); // only a complete copy gets the real name
        return dir;
    })().catch(e => { console.warn('The background browser runs without its advert blocker (uBlock Origin Lite): ' + e.message); return ''; });
}

// Chromium runs sandboxed (a page it opens cannot reach the rest of the server). Some hosts block the kernel
// features the sandbox needs inside containers (user namespaces); there it runs unsandboxed rather than not at
// all, says so in the log, and the admin panel shows it under System.
let sandboxed = null; // null until the first launch
export const browserSandboxed = () => sandboxed;
const sandboxRefused = e => /sandbox|namespace|clone|Operation not permitted|setuid/i.test(String(e && e.message));
// Chromium locks its profile with a SingletonLock symlink. Some folders cannot hold one (a Windows folder shared
// into Docker), and the profile then moves into the container. Checked before sandboxRefused, whose words
// also turn up in the browser log quoted by this error.
const profileRefused = e => /ProcessSingleton|SingletonLock|in use by another/i.test(String(e && e.message));
const openProfile = (pw, opts) => {
    // The profile is only opened once at a time (opening), so a lock found here is left over: from a container that
    // was stopped mid-search, whose hostname the lock names, and Chromium refuses a profile "in use on another computer".
    for (const f of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) fs.rmSync(path.join(profileDir, f), { force: true });
    // Downloads wait beside the profile, not in /tmp, which is small in the container. What a crash left there goes.
    const downloadsPath = path.join(profileDir, 'ravebsd-downloads');
    fs.rmSync(downloadsPath, { recursive: true, force: true });
    return pw.chromium.launchPersistentContext(profileDir, { ...opts, downloadsPath });
};
async function launchBoth(pw, args, sandbox) {
    // The full Chromium build, not Playwright's stripped headless shell, which sites can tell apart from a browser.
    // Playwright turns Chromium's sandbox off unless asked (chromiumSandbox).
    const opts = { headless: true, channel: 'chromium', chromiumSandbox: sandbox, args, ignoreDefaultArgs: ['--enable-automation', '--disable-extensions'] };
    if (!chromeUa) { const b = await pw.chromium.launch(opts); chromeUa = uaFor(b.version()); await b.close(); }
    try { return await openProfile(pw, { ...opts, userAgent: chromeUa }); }
    catch (e) {
        const tmp = path.join(os.tmpdir(), 'ravebsd-browser-profile');
        if (!profileRefused(e) || profileDir === tmp) throw e;
        console.warn(`The background browser cannot lock its profile in ${path.dirname(profileDir)} (a folder it may not write to, or a Windows folder shared into Docker?), so it keeps it inside the container. Passed checks are then forgotten when the container is recreated; the README's Troubleshooting section shows how to keep them.`);
        profileDir = tmp;
        return openProfile(pw, { ...opts, userAgent: chromeUa });
    }
}
let holding = 0; // downloads under way (browserDownload): closing the browser would end them
function closeWhenIdle() {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => { if (holding || verify) return closeWhenIdle(); if (ctx) ctx.close().catch(() => {}); }, IDLE_CLOSE_MS);
    idleTimer.unref();
}
async function headlessContext() {
    if (!ctx) await (opening ||= open().finally(() => { opening = null; }));
    if (ctx) closeWhenIdle();
    return ctx;
}
async function open() {
    const pw = await playwright();
    if (!pw) return;
    // A container's /dev/shm is small. Without the Blink flag the browser reports itself as automated, and bot
    // checks then fail even a real person's click.
    const args = [...(process.env.BROWSER_IN_CONTAINER ? ['--disable-dev-shm-usage'] : []), '--disable-blink-features=AutomationControlled'];
    const ublock = await ensureAdblock();
    if (ublock) args.push(`--disable-extensions-except=${ublock}`, `--load-extension=${ublock}`);
    if (sandboxed !== false) {
        try { ctx = await launchBoth(pw, args, true); sandboxed = true; }
        catch (e) {
            if (!sandboxRefused(e)) throw e;
            sandboxed = false;
            console.warn('The background browser cannot use its sandbox here, so it runs without it. In Docker, run the container with security_opt seccomp=seccomp-chromium.json (as compose.yaml does).');
        }
    }
    if (!ctx) ctx = await launchBoth(pw, args, false);
    const mine = ctx;
    ctx.on('close', () => { if (ctx === mine) ctx = null; });
}

// Loads a page and waits until isReady(html) is true (e.g. a JS challenge or client-side search has
// finished). Returns the HTML, or null if the browser is unavailable or the page never got ready.
export function browserGet(url, { isReady = () => true, timeoutMs = 20000 } = {}) {
    return queue(async () => {
        let page;
        try {
            const c = await headlessContext();
            if (!c) return null;
            page = await c.newPage();
            await page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs }).catch(() => {});
            const deadline = Date.now() + timeoutMs, dropped = givenUp.getStore();
            while (Date.now() < deadline && !(dropped && dropped.aborted)) {
                const html = await htmlOf(page);
                if (isReady(html)) return html;
                await page.waitForTimeout(500);
            }
            return null;
        } catch (e) { return null; } finally { if (page) await page.close().catch(() => {}); }
    });
}

// Downloads a file by pressing its link on a page, for hosts that only serve the browser itself. isReady(html) says when
// the page is done (a download timer is waited out); only opening the page takes a turn in the queue, so searches carry
// on. allow(url) throws when the link may not be followed. Resolves { html } when the page shows no link, else
// { file, name, size, remove }: call remove() when done with the file. Null when the browser is unavailable.
export async function browserDownload(url, { isReady, selector, allow, signal, timeoutMs = 120000 }) {
    const page = await queue(async () => {
        const c = await headlessContext();
        const p = c && await c.newPage();
        if (p) await p.goto(url, { waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {});
        return p;
    }).catch(() => null);
    if (!page) return null;
    let dl = null, released = false;
    const release = async () => { if (released) return; released = true; holding--; if (dl) await dl.delete().catch(() => {}); await page.close().catch(() => {}); };
    const stop = () => { release(); if (dl) dl.cancel().catch(() => {}); };
    holding++;
    if (signal) signal.addEventListener('abort', stop, { once: true });
    try {
        let html = '';
        for (const until = Date.now() + timeoutMs; !isReady(html = await htmlOf(page));) {
            if (Date.now() > until || released) { await release(); return { html }; }
            await page.waitForTimeout(1000);
        }
        const link = await page.$(selector);
        if (!link) { await release(); return { html }; }
        await allow(await link.evaluate(a => a.href));
        const started = page.waitForEvent('download', { timeout: 60000 });
        started.catch(() => {}); // a failed click is reported below
        await link.click();
        dl = await started;
        const file = await dl.path();
        return { file, name: dl.suggestedFilename(), size: fs.statSync(file).size, remove: release };
    } catch (e) { await release(); throw signal && signal.aborted ? signal.reason : e; }
    finally { if (signal) signal.removeEventListener('abort', stop); }
}

// How much of a download that began after `since` has arrived. ponytail: with two at once it is the newer one's size.
export function downloading(since) {
    const dir = path.join(profileDir, 'ravebsd-downloads');
    try { return fs.readdirSync(dir).map(f => fs.statSync(path.join(dir, f))).filter(s => s.birthtimeMs >= since).sort((a, b) => b.birthtimeMs - a.birthtimeMs)[0]?.size || 0; } catch (e) { return 0; }
}

// A page of its own for agent.js, which presses its way to a file there. Only opening it takes a turn in the queue.
// Everything it asks for must be on the public internet, so no page can lead it into the owner's network.
export async function agentPage() {
    const page = await queue(async () => { const c = await headlessContext(); return c && c.newPage(); }).catch(() => null);
    if (!page) return null;
    holding++;
    const hosts = new Map();
    const open = u => { const h = new URL(u).host; if (!hosts.has(h)) hosts.set(h, allowUrl(u).then(() => true, () => false)); return hosts.get(h); };
    const guard = p => p.route('**/*', async route => {
        const u = route.request().url();
        if (/^https?:/i.test(u) && !(await open(u))) return route.abort().catch(() => {});
        return route.continue().catch(() => {});
    });
    await guard(page);
    let done = false;
    return { page, guard, close: async () => { if (done) return; done = true; holding--; if (verify && verify.page === page) stopVerification(); await page.close().catch(() => {}); } };
}
let allowUrl = assertPublicUrl;
export const allowed = u => allowUrl(u); // throws when it is not
export const setAllowUrl = fn => { allowUrl = fn; }; // the tests serve their pages from this computer

// fetch() run inside a page on that site, so it carries the browser's cookies, including a bot check the user
// passed. { walled } when the page itself is still behind the check (blocked(html) says so), null when nothing answered. cookie: "a=1; b=2" to add.
const apiPages = new Map(); // origin -> its page
export function browserFetch(origin, path, init, blocked, cookie = '') {
    return queue(async () => {
        try {
            const c = await headlessContext();
            if (!c) return null;
            let apiPage = apiPages.get(origin);
            if (!apiPage || apiPage.isClosed() || !apiPage.url().startsWith(origin)) {
                if (apiPage && !apiPage.isClosed()) await apiPage.close().catch(() => {});
                apiPages.set(origin, apiPage = await c.newPage());
                await apiPage.goto(origin + '/', { waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {});
            }
            const jar = cookie.split(/;\s*/).map(kv => kv.split('=')).filter(([n, v]) => n && v);
            for (let again = false; ; again = true) {
                // A check that waves browsers through shows itself for a few seconds first.
                const until = Date.now() + 12000;
                while (blocked(await htmlOf(apiPage)) && Date.now() < until) await apiPage.waitForTimeout(500);
                if (blocked(await htmlOf(apiPage))) { await apiPage.close().catch(() => {}); apiPages.delete(origin); return { walled: true, text: '' }; }
                if (jar.length) await c.addCookies(jar.map(([name, value]) => ({ name, value, url: origin })));
                const got = await apiPage.evaluate(([u, i]) => fetch(u, { ...i, signal: AbortSignal.timeout(15000) }).then(async r => ({ status: r.status, text: await r.text() })), [path, init]);
                // The pass ran out while the page stood open (Z-Library's lasts 5 minutes): loading the page again renews it.
                if (again || !blocked(got.text)) return got;
                await apiPage.goto(origin + '/', { waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {});
            }
        } catch (e) { return null; }
    }, null, origin);
}

// Signs the browser out of a site by dropping the login cookies there (login: which ones). A passed check is a cookie too, and stays.
export const signOut = (domain, login) => queue(async () => { const c = await headlessContext(); if (c) await c.clearCookies({ name: login, domain: new RegExp('(^|\\.)' + domain.replace(/\./g, '\\.') + '$') }); }).catch(() => {});

// ── Remote verification ─────────────────────────────────────────────────────
// The browser runs on the server, so the user may be on another device. This exposes one page of it as
// screenshots plus press/move/type/scroll input (no address bar), so a person can pass a site's check
// themselves from any device. Navigation is limited to the starting host.
export const VIEWPORT = { width: 1000, height: 860 };
const VERIFY_MAX_MS = 10 * 60 * 1000;
let verify = null; // { page, timer, owner }
const letGo = page => { if (verify && verify.page === page) { clearTimeout(verify.timer); verify = null; } };
export const verifyWindowOpen = () => !!verify;
// Who opened the window: 'admin', or a visitor's or family user's key (server.js). Only they may use it.
export const verifyOwner = () => (verify ? verify.owner : '');

// phone: the person is on a phone, so the page is laid out for one. Either way it renders at twice the pixels,
// so the zoomed-in picture of the check stays sharp.
// owner: who may use the window (an admin may always join). maxMs: how long it stays open.
export function startVerification(url, { phone = false, owner = 'admin', maxMs = VERIFY_MAX_MS } = {}) {
    return queue(async () => {
        if (verify) return verify.owner === owner || owner === 'admin' ? { ok: true } : { ok: false, reason: 'Someone else is passing this check right now. Try again in a few minutes.' };
        try {
            const c = await headlessContext();
            if (!c) return { ok: false, reason: 'Playwright/Chromium is not installed.' };
            const host = new URL(url).hostname;
            const page = await c.newPage();
            const size = phone ? { width: 420, height: 760 } : VIEWPORT;
            await page.setViewportSize(size);
            try {
                const cdp = await c.newCDPSession(page);
                await cdp.send('Emulation.setDeviceMetricsOverride', { ...size, deviceScaleFactor: 2, mobile: phone });
            } catch (e) { /* fine at 1x */ }
            await page.route('**/*', route => {
                const r = route.request();
                if (r.isNavigationRequest() && r.frame() === page.mainFrame() && new URL(r.url()).hostname !== host) return route.abort();
                return route.continue();
            });
            // A check that opens a new window or tab gets it closed: the view only ever shows this one page.
            if (!c.popupGuard) { c.popupGuard = true; c.on('page', async p => { const from = await p.opener().catch(() => null); if (verify && from === verify.page) p.close().catch(() => {}); }); }
            await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
            const stop = () => { letGo(page); page.close().catch(() => {}); };
            verify = { page, timer: setTimeout(stop, maxMs), owner };
            page.on('close', () => letGo(page));
            return { ok: true };
        } catch (e) { return { ok: false, reason: 'Could not start the browser: ' + String(e.message).split('\n')[0].slice(0, 120) }; }
    }, { ok: false, reason: 'The background browser is busy or stuck. Try again, or restart it in the admin panel, under System.' }, 'check');
}

// The same window on a page agent.js is held up on. The page stays open when the window closes, and goes on from there.
export async function showPage(page, { maxMs = VERIFY_MAX_MS } = {}) {
    if (verify && verify.page === page) return { ok: true };
    if (verify) return { ok: false, reason: 'Another check is open right now. Finish that one first.' };
    if (page.isClosed()) return { ok: false, reason: 'That download has moved on.' };
    await page.setViewportSize(VIEWPORT).catch(() => {});
    verify = { page, keep: true, owner: 'admin', timer: setTimeout(() => { if (verify && verify.page === page) stopVerification(); }, maxMs) };
    page.on('close', () => letGo(page));
    return { ok: true };
}

// Current HTML of the verification page, so the caller can tell whether the check has been passed.
export async function verificationHtml() {
    if (!verify) return '';
    return htmlOf(verify.page);
}

// The part of the page worth looking at: the "I'm not a robot" box, or its challenge (picture, text box, button)
// once that opens inside the box's frame. DDoS-Guard (Anna's Archive), DiamWall (Z-Library) or hCaptcha (WeLib), whose
// challenge is a second frame, waiting out of sight until it is needed. Null means the whole page.
const CHECKS = [['#ddg-captcha iframe', ['#ddg-challenge', '.ddg-captcha']], ['iframe#verification', ['.dw-captcha-root']],
    ['iframe[src*="hcaptcha.com"][src*="frame=challenge"]', ['body']], ['iframe[src*="hcaptcha.com"][src*="frame=checkbox"]', ['#anchor', 'body']],
    ['iframe[src*="recaptcha"][src*="bframe"]', ['body']], ['iframe[src*="recaptcha"][src*="anchor"]', ['body']], ['iframe[src*="challenges.cloudflare.com"]', ['body']]];
async function checkArea(page) {
    try {
        let host = null, sels;
        for (const [h, inner] of CHECKS) {
            host = await page.$(h);
            const box = host && await host.isVisible() && await host.boundingBox();
            if (box && box.y + box.height > 0 && box.height > 1) { sels = inner; break; }
            host = null;
        }
        if (!host) return null;
        const outer = await host.boundingBox();
        const frame = await host.contentFrame();
        if (!outer || !frame) return null;
        const inner = await frame.evaluate(sels => {
            const shown = el => el && getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().height > 0;
            const el = sels.map(q => document.querySelector(q)).find(shown);
            if (!el) return null;
            const r = el.getBoundingClientRect();
            return { x: r.x, y: r.y, width: r.width, height: r.height };
        }, sels);
        if (!inner) return null;
        const vp = page.viewportSize(), pad = 20;
        const x = Math.max(0, outer.x + inner.x - pad), y = Math.max(0, outer.y + inner.y - pad);
        const width = Math.min(vp.width - x, inner.width + pad * 2), height = Math.min(vp.height - y, inner.height + pad * 2);
        return width > 40 && height > 30 ? { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) } : null;
    } catch (e) { return null; }
}

// A picture of the check (zoomed to it when it can be found) and where that picture sits on the page,
// so taps on it can be turned back into page positions. clipOnly (anyone but an admin): only ever the check
// itself, never the site around it, which may show the admin's library account. No check showing: no picture.
export async function verificationFrame({ full = false, clipOnly = false } = {}) {
    if (!verify) return null;
    try {
        const page = verify.page, vp = page.viewportSize();
        const clip = full && !clipOnly ? null : await checkArea(page);
        if (clipOnly && !clip) return { img: null, area: null };
        const img = await page.screenshot({ type: 'jpeg', quality: 70, ...(clip ? { clip } : {}) });
        return { img, area: clip || { x: 0, y: 0, width: vp.width, height: vp.height } };
    } catch (e) { return null; }
}

// Lets go of the mouse button, no sooner than a quick tap would.
async function release() {
    const v = verify; if (!v || !v.held) return;
    await new Promise(ok => setTimeout(ok, Math.max(0, 60 - (Date.now() - v.held))));
    v.held = 0; await v.page.mouse.up().catch(() => {});
}
// limited (anyone but an admin): only while the check is showing, presses only on it, and no keys but the few
// a check needs, so nothing reaches the rest of the site once the check is passed.
export async function verificationInput(ev, { limited = false } = {}) {
    if (!verify) return false;
    const { page } = verify, num = v => Math.max(0, Math.min(5000, Number(v) || 0));
    if (limited) {
        // Where the check is now, not where the last picture showed it: a page that stopped asking for pictures
        // must not keep a way into the site once the check has gone.
        const a = await checkArea(page), on = a && num(ev.x) >= a.x && num(ev.x) <= a.x + a.width && num(ev.y) >= a.y && num(ev.y) <= a.y + a.height;
        // Letting go always counts, where the pointer last was: nothing may stay held.
        if (ev.type === 'up' && !on) { await release(); return false; }
        if (!a || (['down', 'move'].includes(ev.type) && !on)) return false;
        if (ev.type === 'key' && !['Enter', 'Backspace'].includes(ev.key)) return false;
    }
    try {
        if (ev.type === 'down') { await page.mouse.move(num(ev.x), num(ev.y), { steps: 4 }); if (verify) verify.held = Date.now(); await page.mouse.down(); }
        else if (ev.type === 'up') { await page.mouse.move(num(ev.x), num(ev.y)); await release(); }
        else if (ev.type === 'move') await page.mouse.move(num(ev.x), num(ev.y));
        else if (ev.type === 'type') await page.keyboard.type(String(ev.text || '').slice(0, 200));
        else if (ev.type === 'key') await page.keyboard.press(String(ev.key || '').slice(0, 30));
        else if (ev.type === 'scroll') await page.mouse.wheel(0, Math.max(-2000, Math.min(2000, Number(ev.dy) || 0)));
        else return false;
        return true;
    } catch (e) { return false; }
}

// Reload: the check sometimes stalls or times out, and a fresh one is the only way on.
export async function reloadVerification() {
    if (!verify) return false;
    try { await verify.page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 }); return true; } catch (e) { return false; }
}

export function stopVerification() {
    if (!verify) return;
    clearTimeout(verify.timer);
    const { page, keep, held } = verify;
    verify = null;
    if (!keep) page.close().catch(() => {});
    else if (held) page.mouse.up().catch(() => {});
}

// Cookies reach the disk when it closes, or up to half a minute after they came: ended any other way, it can lose a check just passed.
export async function closeBrowser() {
    stopVerification();
    if (ctx) await ctx.close().catch(() => {});
    ctx = null;
}
// Admin panel > System > Advanced > Background browser > Restart.
export async function restartBrowser() {
    await closeBrowser();
    return browserAvailable();
}
