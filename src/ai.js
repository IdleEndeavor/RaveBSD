// A small language model on this server (llama.cpp's llama-server as a child process, on a private socket). It answers one kind
// of question: which button on a page saves the file, when the rules in links.js cannot tell (an unusual label, another
// language). It only ever picks a number from the list it is given, and a second question checks the pick, so neither
// it nor a page's text can bring in anything new. Nothing leaves the server.
//
// Off until the admin switches it on; the model is downloaded then. Every failure answers "don't know".
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { DATA, settings } from './config.js';
import { vpnBlocks } from './vpn.js';

// Tested at 0.8B, 2B, 4B and 9B: the 2B is clearly better than the smallest, and the bigger two hardly better than it for
// 3 to 4 times the wait. Both Apache 2.0. needs: what each holds while it works (1.0 and 2.0 GB measured).
export const MODELS = {
    low: { name: 'Qwen 3.5 0.8B', file: 'qwen3.5-0.8b-q4.gguf', bytes: 532517120, needs: 1.1e9, sha256: 'bd258782e35f7f458f8aced1adc053e6e92e89bc735ba3be89d38a06121dc517',
        url: 'https://huggingface.co/unsloth/Qwen3.5-0.8B-GGUF/resolve/6ab461498e2023f6e3c1baea90a8f0fe38ab64d0/Qwen3.5-0.8B-Q4_K_M.gguf' },
    high: { name: 'Qwen 3.5 2B', file: 'qwen3.5-2b-q4.gguf', bytes: 1280835840, needs: 2.1e9, sha256: 'aaf42c8b7c3cab2bf3d69c355048d4a0ee9973d48f16c731c0520ee914699223',
        url: 'https://huggingface.co/unsloth/Qwen3.5-2B-GGUF/resolve/f6d5376be1edb4d416d56da11e5397a961aca8ae/Qwen3.5-2B-Q4_K_M.gguf' },
};
// By what the machine has, not by what is free right now, so the choice stays the same. A container's own limit is all for
// RaveBSD; a whole machine has more to do.
export const autoSize = (total = os.totalmem(), limit = process.constrainedMemory(), cores = os.availableParallelism()) =>
    (cores >= 4 && (limit > 0 && limit < total ? limit >= 3e9 : total >= 6e9) ? 'high' : 'low');
const size = () => (MODELS[settings.ai.model] ? settings.ai.model : autoSize());
const IDLE_MS = 5 * 60e3, ASK_MS = 45e3;
const DIR = path.join(DATA, 'models'), modelFile = () => path.join(DIR, MODELS[size()].file);
const files = () => { try { return fs.readdirSync(DIR).filter(f => /^qwen.*\.(gguf|part)$/.test(f)); } catch (e) { return []; } };
const clear = (which = () => true) => { for (const f of files()) if (which(f)) fs.rmSync(path.join(DIR, f), { force: true }); };

// In the image; elsewhere the LLAMA_SERVER setting says where it is.
const engine = () => { const p = process.env.LLAMA_SERVER || ''; return p && fs.existsSync(p) ? p : ''; };
const hasModel = () => { try { return fs.statSync(modelFile()).size === MODELS[size()].bytes; } catch (e) { return false; } };
// Inside a container Node counts files kept in memory as used, though the system gives that room up when asked.
function freeMemory() {
    let cache = 0;
    if (process.constrainedMemory() < os.totalmem()) try { for (const m of fs.readFileSync('/sys/fs/cgroup/memory.stat', 'utf8').matchAll(/^(?:in)?active_file (\d+)/gm)) cache += Number(m[1]); } catch (e) { /* not a container, or an older system */ }
    return Math.min(process.availableMemory() + cache, os.totalmem());
}
let fetching = null, error = '', lastMs = 0;

export function aiStatus() {
    const state = !engine() ? 'noEngine' : fetching ? 'downloading' : !settings.ai.enabled ? 'off' : !hasModel() ? 'missing' : !child && freeMemory() < MODELS[size()].needs ? 'noRoom' : 'ready';
    return { state, enabled: settings.ai.enabled, model: MODELS[size()].name, bytes: MODELS[size()].bytes, needs: MODELS[size()].needs, auto: autoSize(), got: fetching ? fetching.got : 0, hasModel: hasModel(), error, lastMs };
}

export function fetchModel() {
    if (fetching || hasModel()) return;
    const job = fetching = { got: 0, ctrl: new AbortController() }, model = MODELS[size()];
    error = '';
    (async () => {
        const part = path.join(DIR, `${model.file}.${Date.now()}.part`);
        try {
            if (vpnBlocks()) throw new Error('The VPN tunnel is down, so downloads are paused');
            fs.mkdirSync(DIR, { recursive: true });
            clear(f => f.endsWith('.part')); // what a restart cut short
            const disk = fs.statfsSync(DIR);
            if (disk.bavail * disk.bsize < model.bytes * 1.2) throw new Error('Not enough disk space for the model');
            const res = await fetch(model.url, { signal: job.ctrl.signal });
            if (!res.ok) throw new Error('The model site answered ' + res.status);
            const hash = crypto.createHash('sha256');
            await fs.promises.writeFile(part, (async function* () { for await (const c of res.body) { hash.update(c); job.got += c.length; yield c; } })(), { signal: job.ctrl.signal });
            if (hash.digest('hex') !== model.sha256) throw new Error('The model arrived damaged. Try again.');
            fs.renameSync(part, path.join(DIR, model.file));
            clear(f => f !== model.file); // one at a time: the one before made place
        } catch (e) { fs.rmSync(part, { force: true }); if (!job.ctrl.signal.aborted) error = e.cause ? 'Could not reach the model site' : e.message; }
        finally { if (fetching === job) fetching = null; }
    })();
}
// Switched off: a download still going stops too.
export function switchOff() { if (fetching) fetching.ctrl.abort(); fetching = null; stop(); }
export function removeModel() { switchOff(); clear(); }
// Another one was chosen, or an update or more memory changed what Auto takes: whoever had one gets the other by itself.
export function renewModel() { if (settings.ai.enabled && engine() && !hasModel() && files().some(f => f.endsWith('.gguf'))) { stop(); fetchModel(); } }

// ── The process ──────────────────────────────────────────────────────────────
let child = null, sock = '', starting = null, idle = null;
export function stop() { clearTimeout(idle); if (child) child.kill(); child = null; starting = null; }
process.on('exit', stop);
function call(route, body, ms) {
    return new Promise((ok, no) => {
        const req = http.request({ socketPath: sock, path: route, method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(ms) }, res => {
            let t = '';
            res.on('data', c => { t += c; }).on('error', no).on('end', () => { try { res.statusCode === 200 ? ok(JSON.parse(t)) : no(new Error('engine ' + res.statusCode)); } catch (e) { no(e); } });
        });
        req.on('error', no);
        req.end(body ? JSON.stringify(body) : undefined);
    });
}
// Starts it if needed. Also called ahead of time when a download begins, so it is ready by the time it is asked.
export function warmUp() {
    if (aiStatus().state !== 'ready') return Promise.resolve(false);
    clearTimeout(idle);
    idle = setTimeout(stop, IDLE_MS); idle.unref();
    return starting ||= (async () => {
        const bin = engine(), dir = path.dirname(bin);
        sock ||= path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ravebsd-ai-')), 's.sock');
        fs.rmSync(sock, { force: true });
        // Half the threads the server may use, at most 4: the rest stays free for everything else. No prompt cache (it may grow to 8 GB).
        const threads = Math.max(1, Math.min(4, os.availableParallelism() >> 1));
        const p = child = spawn(bin, ['-m', modelFile(), '--host', sock, '--offline', '--no-webui', '--parallel', '1', '--cache-ram', '0', '-c', '4096', '-t', String(threads), '--reasoning-budget', '0'],
            { env: { PATH: process.env.PATH, HOME: os.tmpdir(), LD_LIBRARY_PATH: dir }, stdio: 'ignore' });
        p.on('error', () => {}).on('exit', () => { if (child === p) { child = null; starting = null; } });
        for (const until = Date.now() + 60e3; Date.now() < until && child === p;) {
            if (await call('/health', null, 2000).catch(() => null)) return true;
            await new Promise(ok => setTimeout(ok, 150));
        }
        if (child === p) stop();
        error = 'The AI engine did not start';
        return false;
    })();
}
let turn = Promise.resolve(); // one question at a time
const ask = (system, user, extra) => call('/v1/chat/completions', { temperature: 0, max_tokens: 12, chat_template_kwargs: { enable_thinking: false }, ...extra, messages: [{ role: 'system', content: system }, { role: 'user', content: user }] }, ASK_MS);

// The number of the button that saves the file, or -1. ranked: what the rules left standing (links.js rankButtons).
export function pickButton(page, ranked) {
    const p = turn.then(() => pick(page, ranked)).catch(e => { if (e.code) stop(); return -1; }); // gone or stuck: a fresh one next time
    turn = p;
    return p;
}
// Which part of a book's title is who wrote it ("Quiet Year - Ann Example"), or -1: a wrong author is worse than none.
// null when the model could not be asked.
export function pickAuthor(parts) {
    const p = turn.then(() => author(parts)).catch(e => { if (e.code) stop(); return null; });
    turn = p;
    return p;
}
async function author(parts) {
    if (!(await warmUp())) return null;
    const t0 = Date.now(), sure = [];
    for (const t of parts) sure.push(await sureOf(`Is "${t.slice(0, 80).replace(/"/g, "'")}" the name of a person?`));
    const [best, next = { v: 0 }] = sure.map((v, i) => ({ v, i })).sort((a, b) => b.v - a.v);
    let n = -1;
    if (best.i > 0 && best.v > 0.7 && best.v - next.v > 0.2) n = best.i;
    // Titles are people too ("Emma - Jane Austen", "Rob Roy - Scottish Classics"): then it also has to pick the same one out of the whole.
    else if (best.v > (best.i ? 0.85 : 0.7)) {
        const none = parts.length + 1;
        const r = await ask('You sort the parts of a book listing. A listing has a book title and often the name of its author. Answer with the number of the part that is the author.',
            'Example:\n1. Quiet Year\n2. Ann Example\n3. No author here\n{"line": 2}\n\nExample:\n1. Quiet Year\n2. A Novel\n3. No author here\n{"line": 3}\n\n' + parts.map((t, i) => `${i + 1}. ${t.slice(0, 100)}`).join('\n') + `\n${none}. No author here`,
            { max_tokens: 24, response_format: { type: 'json_schema', json_schema: { schema: { type: 'object', properties: { line: { enum: Array.from({ length: none }, (_, k) => k + 1) } }, required: ['line'] } } } });
        if (Number(JSON.parse(r.choices[0].message.content).line) - 1 === best.i) n = best.i;
    }
    lastMs = Date.now() - t0;
    return n;
}
// How sure it is of a yes, 0 to 1.
async function sureOf(question) {
    const q = await ask('Answer with one word, yes or no.', question, { logprobs: true, top_logprobs: 10 });
    const p = re => q.choices[0].logprobs.content[0].top_logprobs.filter(x => re.test(x.token.trim())).reduce((sum, x) => sum + Math.exp(x.logprob), 0);
    const yes = p(/^yes$/i), no = p(/^no$/i);
    return yes / (yes + no || 1);
}
const SURE = 0.3; // chosen on one set of labels, then held on another
async function pick(page, ranked) {
    const seen = new Set();
    const list = ranked.filter(r => r.score > -20).map(r => page.items[r.n]).filter(i => { const t = i.text.toLowerCase(); if (!t || seen.has(t)) return false; seen.add(t); return true; }).sort((a, b) => a.n - b.n).slice(0, 25);
    if (!list.length || !(await warmUp())) return -1;
    const t0 = Date.now(), none = list.length + 1;
    const r = await ask('A person wants to save a free book file from a web page. The page may be in any language. Pick the line that starts saving the file. Menus, accounts, paid plans, shops, adverts and reading online do not. If no line starts saving the file, pick the last line.',
        list.map((i, k) => `${k + 1}. ${i.text.slice(0, 80)}`).join('\n') + `\n${none}. None of these`,
        { response_format: { type: 'json_schema', json_schema: { schema: { type: 'object', properties: { line: { enum: Array.from({ length: none }, (_, k) => k + 1) } }, required: ['line'] } } } });
    const it = list[Number(JSON.parse(r.choices[0].message.content).line) - 1];
    if (!it) { lastMs = Date.now() - t0; return -1; }
    const yes = await sureOf(`On a web page about a book there is a button labelled "${it.text.slice(0, 80).replace(/"/g, "'")}". Does the label mean "download"?`);
    lastMs = Date.now() - t0;
    return yes >= SURE ? it.n : -1;
}
