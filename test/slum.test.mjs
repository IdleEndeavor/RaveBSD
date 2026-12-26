// Checks reading SLUM's status page and ordering mirrors with it. Run: node test/slum.test.mjs
import assert from 'node:assert/strict';
import { parseSlum, slumOrder, slum, refreshSlum } from '../src/slum.js';

const card = (name, doms, heading = name) => `<div class="site-card"><div class="site-card-header"><a href="${name}.html" class="site-card-title">${heading}</a></div><ul>`
    + doms.map(([h, st]) => `<li><a href="https://${h}" class="domain-link" target="_blank" title="https://${h}">${h}</a><div class="status-col"><a href="#" class="status-badge compact ${st}">${st.toUpperCase()}</a></div></li>`).join('') + '</ul></div>';
const html = card('libgen', [['libgen.bz', 'degraded'], ['libgen.vg', 'down'], ['libgen.li', 'up']], 'Library Genesis')
    + card('annas', [['annas-archive.gl', 'protected'], ['yqrii5.org', 'up']], 'Anna&#39;s Archive');
const sites = parseSlum(html);
assert.deepEqual(sites.libgen.map(d => d.status), ['degraded', 'down', 'up']);
assert.equal(sites.annas[1].host, 'yqrii5.org');
slum.sites = sites;
// Up first, then degraded, unknown (not watched by SLUM) before down, ties keep the built-in order.
assert.deepEqual(slumOrder('libgen', ['https://libgen.vg', 'https://libgen.bz', 'https://libgen.xx', 'https://libgen.li']),
    ['https://libgen.li', 'https://libgen.bz', 'https://libgen.xx', 'https://libgen.vg']);
// Anna's download servers are not search mirrors and are left out.
assert.deepEqual(slumOrder('annas', ['https://annas-archive.gl']), ['https://annas-archive.gl']);

// #33: refused under a browser's name, it asks once more as RaveBSD; refused twice, the error shows and the last list stays.
const realFetch = globalThis.fetch, asked = [];
globalThis.fetch = async (u, { headers }) => { const ua = headers['User-Agent']; asked.push(ua); return ua.startsWith('RaveBSD') ? new Response(html) : new Response('', { status: 403 }); };
slum.sites = {};
await refreshSlum();
assert.equal(asked.length, 2);
assert.equal(slum.error, '');
assert.deepEqual(Object.keys(slum.sites), ['libgen', 'annas']);
globalThis.fetch = async () => new Response('', { status: 403 });
await refreshSlum();
assert.equal(slum.error, 'SLUM answered 403');
assert.ok(slum.sites.libgen);
globalThis.fetch = realFetch;
console.log('slum: ok');
