// qBittorrent Web API (v2) client: log in, add a magnet with RaveBSD's category, read progress, remove.
// The Web UI wants Referer/Origin to match its own address, so both are sent.
import { settings } from './config.js';

let sid = '', sidFor = '';
// A login it refused is not tried again every few seconds: after five, qBittorrent shuts this address out for an hour.
const REFUSED_MS = 15 * 60e3;
let refused = { until: 0 };
export const tryAgain = () => { refused = { until: 0 }; }; // somebody asked for it
const base = (q = settings.qbit) => String(q.url || '').replace(/\/+$/, '');

async function login(q = settings.qbit) {
    const url = base(q), as = [url, q.username, q.password].join('\n');
    if (refused.as === as && refused.until > Date.now()) throw new Error(refused.why);
    const no = why => { refused = { as, why, until: Date.now() + REFUSED_MS }; return new Error(why); };
    const res = await fetch(url + '/api/v2/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Referer: url, Origin: url },
        body: new URLSearchParams({ username: q.username || '', password: q.password || '' }),
        signal: AbortSignal.timeout(8000),
    });
    const text = (await res.text()).trim();
    if (res.status === 403) throw no('qBittorrent refused the login (too many failed tries, wait a while)');
    if (text === 'Fails.' || res.status === 401) throw no('Wrong qBittorrent username or password');
    if (!res.ok) throw new Error('qBittorrent login failed (' + res.status + ')');
    // qBittorrent 4 calls the cookie SID, 5 calls it QBT_SID_<port>. With "bypass authentication" there is none.
    const m = (res.headers.get('set-cookie') || '').match(/((?:QBT_)?SID(?:_\d+)?)=([^;]+)/);
    sid = m ? m[1] + '=' + m[2] : ''; sidFor = url;
}

async function call(p, { form, method = form ? 'POST' : 'GET' } = {}, retry = true, q = settings.qbit) {
    const url = base(q);
    if (!url) throw new Error('No qBittorrent address set');
    if (sidFor !== url) await login(q);
    const res = await fetch(url + p, {
        method,
        headers: { Referer: url, Origin: url, ...(sid ? { Cookie: sid } : {}), ...(form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}) },
        body: form ? new URLSearchParams(form) : undefined,
        signal: AbortSignal.timeout(10000),
    });
    if (res.status === 403 && retry) { sidFor = ''; await login(q); return call(p, { form, method }, false, q); }
    if (!res.ok) throw new Error('qBittorrent answered ' + res.status);
    const t = await res.text();
    try { return JSON.parse(t); } catch (e) { return t; }
}

export const forgetSession = () => { sidFor = ''; sid = ''; noCloud = ''; tryAgain(); };

// "Found qBittorrent 4.6.5" or throws. over: { url, username, password } to try instead of the saved ones.
export async function testConnection(over) {
    forgetSession();
    try {
        const v = await call('/api/v2/app/version', {}, true, over || settings.qbit);
        return { version: String(v).replace(/^v/, '').trim() };
    } finally { if (over) forgetSession(); } // later calls log in with the saved values again
}

export async function addMagnet(magnet) {
    const category = settings.qbit.category || 'ravebsd';
    // Creating a category that exists answers 409; that is fine.
    await call('/api/v2/torrents/createCategory', { form: { category, savePath: '' } }).catch(() => {});
    let r;
    // 409: qBittorrent already has this torrent. That is fine, RaveBSD will follow it.
    try { r = await call('/api/v2/torrents/add', { form: { urls: magnet, category } }); }
    catch (e) { if (/ 409$/.test(e.message)) return; throw e; }
    if (typeof r === 'string' && /fail/i.test(r)) throw new Error('qBittorrent did not accept the magnet');
}

export async function torrentInfo(hash) {
    const list = await call('/api/v2/torrents/info?hashes=' + encodeURIComponent(hash));
    const t = Array.isArray(list) ? list[0] || null : null;
    if (t) t.cloud = !t.progress && !isComplete(t) ? await cloudOf(hash) : null;
    return t;
}

// Torboxed answers as qBittorrent does, but TorBox fetches the torrent first, and until that is done it says 0% here.
// Its own interface knows how far that is. qBittorrent has no such page: it is asked once, then not again.
let noCloud = '';
async function cloudOf(hash) {
    const url = base(settings.qbit);
    if (noCloud === url) return null;
    try {
        const r = await fetch(url + '/api/jobs/' + encodeURIComponent(hash), { signal: AbortSignal.timeout(5000), headers: sid ? { Cookie: sid } : {} });
        const j = r.ok ? await r.json().catch(() => null) : null;
        if (r.status >= 500) return null; // it has the page, and trouble just now
        if (!j || typeof j.torboxProgress !== 'number') { noCloud = url; return null; }
        return /^(queued|submitting|torbox)$/.test(j.status) ? { progress: Math.min(1, Math.max(0, j.torboxProgress)), speed: Number(j.torboxSpeed) || 0 } : null;
    } catch (e) { return null; } // no answer this time: the next round asks again
}

// Its files, as paths under the torrent's save folder.
export async function torrentFiles(hash) {
    const list = await call('/api/v2/torrents/files?hash=' + encodeURIComponent(hash));
    return Array.isArray(list) ? list.map(f => f.name) : [];
}

export const removeTorrent = (hash, deleteFiles) =>
    call('/api/v2/torrents/delete', { form: { hashes: hash, deleteFiles: deleteFiles ? 'true' : 'false' } });

// States where every piece is there (qBittorrent 4 says paused, 5 says stopped). While it moves the files from its
// folder for unfinished ones, they are in neither place whole.
export const isComplete = t => !!t && t.state !== 'moving' && (t.progress >= 1 || /^(uploading|stalledUP|pausedUP|stoppedUP|queuedUP|forcedUP|checkingUP)$/.test(t.state));

// qBittorrent's path for the files, as RaveBSD sees it (the two containers may mount the disk differently).
export function mapPath(p) {
    const from = String(settings.qbit.mapFrom || '').replace(/\/+$/, ''), to = String(settings.qbit.mapTo || '').replace(/\/+$/, '');
    if (from && (p === from || p.startsWith(from + '/'))) return to + p.slice(from.length);
    return p;
}
