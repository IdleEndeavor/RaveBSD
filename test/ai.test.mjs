// The local model (src/ai.js) with a stand-in for its engine: what it answers, and that every failure means "don't know".
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rbsd-ai-')), bin = path.join(dir, 'llama-server'), mode = path.join(dir, 'mode'), log = path.join(dir, 'log');
fs.writeFileSync(bin, `#!${process.execPath}
const http = require('http'), fs = require('fs'), a = process.argv, sock = a[a.indexOf('--host') + 1];
fs.appendFileSync(${JSON.stringify(log)}, 'start ' + a.slice(2).join(' ') + '\\n');
http.createServer((q, s) => { if (q.url === '/health') return s.end('{}'); let t = ''; q.on('data', c => t += c).on('end', () => {
    const how = fs.readFileSync(${JSON.stringify(mode)}, 'utf8'), b = JSON.parse(t); fs.appendFileSync(${JSON.stringify(log)}, b.messages[1].content + '\\n');
    if (how === 'crash') process.exit(1);
    const say = (content, extra) => s.end(JSON.stringify({ choices: [{ message: { content }, ...extra }] }));
    if (how === 'nonsense') return say('hello');
    if (how === 'stuck') return;
    if (how === 'error') { s.statusCode = 500; return s.end('no'); }
    if (b.response_format) return say(JSON.stringify({ line: Number(how.split(' ')[0]) }));
    const yes = Number(how.split(' ')[1]);
    say('x', { logprobs: { content: [{ top_logprobs: [{ token: 'yes', logprob: Math.log(yes) }, { token: 'No', logprob: Math.log(1 - yes) }] }] } });
}); }).listen(sock);
`, { mode: 0o755 });
Object.assign(process.env, { DATA_DIR: dir, LLAMA_SERVER: bin });
const { settings } = await import('../src/config.js');
const ai = await import('../src/ai.js');
const page = { items: ['Home', 'Herunterladen', 'Impressum'].map((text, n) => ({ n, text, href: '' })) }, ranked = [2, 1, 0].map(n => ({ n, score: 0 }));
const ask = how => { fs.writeFileSync(mode, how); return ai.pickButton(page, ranked); };
const starts = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').match(/^start/gm) || [] : []).length;

// Auto: a container's own limit counts, else the whole machine, and few cores mean the small one.
const GB = 1e9;
assert.deepEqual([[16 * GB, 3.5 * GB, 8], [16 * GB, 1.6 * GB, 8], [16 * GB, 1.8e19, 8], [4 * GB, 0, 4], [16 * GB, 0, 2]].map(x => ai.autoSize(...x)), ['high', 'low', 'high', 'low', 'low']);
settings.ai.model = 'high';
// Off, or on without its model: never started.
assert.equal(await ask('2 0.9'), -1);
settings.ai.enabled = true;
assert.equal(ai.aiStatus().state, 'missing');
assert.equal(await ask('2 0.9'), -1);
assert.equal(starts(), 0);

fs.mkdirSync(path.join(dir, 'models'));
fs.writeFileSync(path.join(dir, 'models/qwen3.5-2b-q4.gguf'), '');
fs.truncateSync(path.join(dir, 'models/qwen3.5-2b-q4.gguf'), ai.MODELS.high.bytes);
if (ai.aiStatus().state !== 'noRoom') {
    assert.equal(await ask('2 0.9'), 1);
    assert.equal(await ask('4 0.9'), -1, 'none of these');
    assert.equal(await ask('2 0.1'), -1, 'the second question says no');
    assert.equal(await ask('9 0.9'), -1, 'a number that is not on the list');
    assert.equal(await ask('nonsense'), -1);
    assert.equal(await ask('error'), -1);
    assert.equal(starts(), 1);
    assert.equal(await ask('crash'), -1);
    assert.equal(await ask('2 0.9'), 1, 'it starts again after a crash');
    assert.equal(starts(), 2);
    const said = fs.readFileSync(log, 'utf8');
    assert.match(said, /--offline/); assert.match(said, /--cache-ram 0/); assert.ok(!/--port/.test(said), 'no network port');
    // One that never answers holds up the end of one search, not of the next ones.
    const { SOURCES, default: worker } = await import('../src/sources.js');
    SOURCES.push({ id: 'made-up', source: 'Made Up', kinds: ['ebooks'], search: async q => [{ title: q + ' Garden - Ann Example', author: '', source: 'Made Up', format: 'epub', downloadUrl: 'https://a.example/1' }] });
    const took = async q => { const t = Date.now(), r = await worker.fetch(new Request('http://x/search/all?stream=1&ai=1&sources=made-up&q=' + q)); assert.match(await r.text(), /"final".*Garden/); return Date.now() - t; };
    fs.writeFileSync(mode, 'stuck');
    const waits = [await took('dawn'), await took('dusk')]; assert.ok(waits[0] < 7000 && waits[1] < 1000, waits.join(', '));
    SOURCES.pop();
    ai.removeModel();
    assert.equal(ai.aiStatus().state, 'missing');
}
// Switched off while the model still downloads: the download stops as well.
{
    let stopped = false;
    globalThis.fetch = async (url, { signal }) => new Response(new ReadableStream({ start(c) { c.enqueue(new Uint8Array(10)); signal.addEventListener('abort', () => { stopped = true; c.error(signal.reason); }); } }));
    // An update that brings another model: only an install that had the old one fetches it by itself, and only while the AI is on.
    ai.removeModel(); ai.renewModel();
    assert.equal(ai.aiStatus().state, 'missing');
    fs.writeFileSync(path.join(dir, 'models/qwen3.5-0.8b-q4.gguf'), '');
    settings.ai.enabled = false; ai.renewModel(); settings.ai.enabled = true;
    assert.equal(ai.aiStatus().state, 'missing');
    ai.renewModel();
    await new Promise(r => setTimeout(r, 100));
    if (ai.aiStatus().state === 'downloading') { // not on a disk too full for the model
        ai.switchOff();
        await new Promise(r => setTimeout(r, 100));
        assert.ok(stopped && ai.aiStatus().state !== 'downloading', 'no download goes on in the background');
    }
}
console.log('ai: ok');
fs.rmSync(dir, { recursive: true, force: true });
process.exit(0);
