// Libraries that ask for proof of a person: who is called, when, and what being let through changes. A made-up Z-Library
// with a wall on its pages, its API or both. Needs the background browser; says so and passes without it.
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rbsd-checks-'));
process.env.DATA_DIR = dir;
const B = await import('../src/browser.js');
if (!(await B.browserAvailable())) { console.log('checks: skipped, no background browser here'); process.exit(0); }
B.setProfileDir(dir);
if (!process.env.UBLOCK_ZIP) process.env.UBLOCK_ZIP = path.join(dir, 'none');
const { SOURCES, CHECKS, recheck, setCreds, zlibStatus, tryZlibLogin, zlibFileLink } = await import('../src/sources.js');

let wall = { page: false, api: false }, goodLogin = true, logins = 0;
const site = http.createServer((req, res) => {
    const api = req.url.startsWith('/eapi/');
    if (wall[api ? 'api' : 'page']) return res.writeHead(200, { 'Content-Type': 'text/html' }).end('<title>DiamWall</title>DiamWall');
    if (!api) return res.writeHead(200, { 'Content-Type': 'text/html' }).end('<z-bookcard id="1" href="/book/1" extension="epub"><div slot="title">Quiet Year</div><div slot="author">Ann Example</div></z-bookcard>');
    const say = o => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(o));
    if (/login/.test(req.url)) { logins++; return say(goodLogin ? { success: 1, user: { id: 1, remix_userkey: 'k' } } : { error: 'Incorrect email or password' }); }
    say({ success: 1, books: [{ id: 2, hash: 'ab', title: 'Quiet Year', author: 'Ann Example', extension: 'epub', href: '/book/2' }] });
});
await new Promise(ok => site.listen(0, '127.0.0.1', ok));
// The waits for a wall that lifts by itself pass eight times as fast.
const real = Date.now, t0 = real(); Date.now = () => t0 + (real() - t0) * 8;

const domain = `http://127.0.0.1:${site.address().port}`, creds = { zlib: { email: 'a@example.org', password: 'x', domain } };
const zlib = SOURCES.find(s => s.id === 'zlibrary'), search = () => zlib.search('quiet year', 'ebooks');
const viaApi = rs => rs.length === 1 && /^\/dl\/zlib/.test(rs[0].directUrl), asGuest = rs => rs.length === 1 && !rs[0].directUrl;
const is = (needsVerify, error, why) => assert.deepEqual(zlibStatus(), { needsVerify, error }, why);

setCreds(creds);
assert.ok(viaApi(await search())); is(false, '', 'no wall');
// The wall is on everything: a person is called, and it is not called a refused login.
wall = { page: true, api: true }; setCreds({}); setCreds(creds);
let rs = await search();
assert.ok(rs.unavailable); is(true, '', 'walled');
await assert.rejects(zlibFileLink('2', 'ab'), /wants proof/);
assert.equal(await recheck(CHECKS.zlibrary), false, 'not passed yet');
is(true, '', 'still walled');
// Let through: nothing of it is left, and the login is tried at once.
wall = { page: false, api: false }; logins = 0;
assert.equal(await recheck(CHECKS.zlibrary), true);
is(false, '', 'passed');
for (let i = 0; i < 40 && !logins; i++) await new Promise(ok => setTimeout(ok, 50));
assert.equal(logins, 1, 'logs in by itself');
assert.ok(viaApi(await search()));
// It lifts by itself.
wall = { page: true, api: true }; setCreds({}); setCreds(creds); await search(); is(true, '');
wall = { page: true, api: false };
assert.ok(viaApi(await search())); is(false, '', 'the API answers again, whatever the pages do');
// Only the API is walled: the person would see a page without a check, so nobody is called and the page is searched.
wall = { page: false, api: true }; setCreds({}); setCreds(creds);
assert.ok(asGuest(await search())); is(false, '', 'nothing to pass');
// A refused login is one, with and without a wall in between; the results come as for a guest.
wall = { page: false, api: false }; goodLogin = false; setCreds({}); setCreds(creds);
assert.ok(asGuest(await search())); is(false, 'Incorrect email or password');
CHECKS.zlibrary.passed(); await tryZlibLogin(); is(false, 'Incorrect email or password');
await assert.rejects(zlibFileLink('2', 'ab'), /refused the login: Incorrect/);
setCreds({}); is(false, '', 'forgotten with the login');
// Opening the view when nothing is wrong calls nobody.
setCreds({ zlib: { domain } }); assert.equal(await CHECKS.zlibrary.url(), domain + '/s/dune'); is(false, '');
assert.ok(asGuest(await search()));
// As a guest, walled and let through.
wall = { page: true, api: true }; assert.ok((await search()).unavailable); is(true, '');
wall.page = false; assert.ok(asGuest(await search())); is(false, '');
// The site is down: nobody can do anything about it.
goodLogin = true; setCreds(creds); site.closeAllConnections(); await new Promise(ok => site.close(ok));
rs = await search();
assert.ok(rs.unavailable); is(false, '', 'down is not a check');
await assert.rejects(zlibFileLink('2', 'ab'), /not answering/);
assert.equal(await tryZlibLogin(), null, 'no answer is not a login'); is(false, '');
console.log('checks: ok');
await B.restartBrowser().catch(() => {});
fs.rmSync(dir, { recursive: true, force: true });
process.exit(0);
