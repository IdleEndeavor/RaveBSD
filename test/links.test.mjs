// Reading pages without a scraper: titles, posts, which links are the book, which button is next, what arrived.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { splitTitle, postDetails, filesOn, rankButtons, sureButton, waitOn, sniff, fits, extOf, pageAuthor, saysGone, fileGone, answerGone, usedUp, needsAccount, notBook } from '../src/links.js';
import { parseMobilismResults, guestMobilism, searchMobilism, setCreds, markGone, mergeAndRank, putAwayResults, takeBackResults } from '../src/sources.js';

const T = (raw, want) => { const got = splitTitle(raw); for (const k in want) assert.equal(got[k], want[k], `${raw}: ${k}`); };
T('The Lost Key (Harbour Nights Book 2) by Ann Example (.M4B)', { title: 'The Lost Key', series: 'Harbour Nights Book 2', author: 'Ann Example', format: 'm4b' });
T('Bird by Bird by Ann Example (.ePUB)(.AZW3)', { title: 'Bird by Bird', author: 'Ann Example', format: 'epub' });
T('Step by Step', { title: 'Step by Step', author: '' });
T('Stand by me', { title: 'Stand by me', author: '' });
T('Old Book by Bo Sample ( Night Tales 03) (.MP3)', { title: 'Old Book', author: 'Bo Sample', series: 'Night Tales 03' });
T('A Story by Ann Example / Narrated by Cy Reader', { title: 'A Story', author: 'Ann Example', narrator: 'Cy Reader' });
T('Quiet Year (1999)', { title: 'Quiet Year', year: '1999' });
// Only whole names: a long cast is cut after one, and who tells the story read nothing aloud.
assert.equal(postDetails('Dawn\nNarrated by: Ann Example, Bo Example, Cy Example, Di Example, Ed Example, Flo Example, Gus Example').narrator, 'Ann Example, Bo Example, Cy Example, Di Example, Ed Example');
assert.deepEqual(['Dawn\nA tale narrated by the wandering storyteller, to be read in any order.', 'Dawn\nA tale narrated by the storyteller.\nNarrated by: Ann Example', 'Dawn\nNarrated by Ann Example'].map(t => postDetails(t).narrator), [undefined, 'Ann Example', 'Ann Example']);
const d = postDetails('A Longer Story Title by Ann Example Narrated by Cy Reader\nRequirements: .M4B reader, 1.1 GB, 10 hrs 15 min\nOverview: She was told by the sea...');
assert.deepEqual([d.title, d.filesize, d.length, d.narrator], ['A Longer Story Title', 1.1e9, '10 h 15 min', 'Cy Reader']);

const page = (url, items, text = '') => ({ url, title: '', text, check: false, items: items.map((i, n) => ({ n, tag: i.href ? 'a' : 'button', text: '', href: '', before: '', off: false, file: false, form: false, ...i })) });
const L = (href, before = '', text = href) => ({ href, before, text });
const A = 'https://rapidgator.net/file/', B = 'https://uploadrar.com/';
const post = items => filesOn(page('https://forum.example/viewtopic.php?t=1', items), { kind: 'audiobook', post: true });
// Mirrors of one file, a host nobody has heard of among them; reviews and dead links left out.
assert.deepEqual(post([L('https://www.goodreads.com/book/1'), L(A + 'a', 'Download Instructions:'), L('https://newhost.example/f/9', 'Mirror:'), L(B + 'x', '', '(Closed Filehost) https://uploadrar.com/x')]).map(p => p.mirrors), [[A + 'a', 'https://newhost.example/f/9']]);
// Three books, listed host by host, and a pack listed book by book.
assert.deepEqual(post([L(A + '1'), L(A + '2'), L(A + '3'), L(B + '1'), L(B + '2'), L(B + '3')]).map(p => p.mirrors), [[A + '1', B + '1'], [A + '2', B + '2'], [A + '3', B + '3']]);
assert.deepEqual(post([L(A + '1', '1. First Light'), L(B + '1'), L(A + '2', '2. Second Wind'), L(B + '2')]).map(p => p.mirrors.length), [2, 2]);
// Files on the page: the wanted format, or every chapter once.
const S = 'https://books.example/dl/';
assert.deepEqual(filesOn(page('https://books.example/1', [L(S + 'a.pdf'), L(S + 'a.epub'), L(S + 'a-html.zip', '', 'HTML zip')]), { kind: 'ebook' })[0].mirrors, [S + 'a.epub']);
assert.equal(filesOn(page('https://books.example/1', [L(S + '01.mp3'), L(S + '02.mp3'), L(S + '01_64kb.mp3'), L(S + '02_64kb.mp3')]), { kind: 'audiobook' }).length, 2);
assert.equal(filesOn(page('https://books.example/1', [L(S + 'all.zip'), L(S + '01.mp3'), L(S + '02.mp3')]), { kind: 'audiobook', whole: false }).length, 2);
// Chapters with a page each: called so, or numbered pages under the book's own whatever their name. Not the site's other pages.
const chapters = items => filesOn(page('https://books.example/160/a-winter-tale/', items), { kind: 'audiobook' }).map(p => p.label);
assert.deepEqual(chapters([L('https://books.example/about/', '', 'About'), ...[1, 2, 3].map(n => L('https://books.example/160/a-winter-tale/28' + n + '/stave-' + n + '/', '', 'Stave ' + n)), L('https://books.example/161/another/1/chapter-1/', '', 'Another')]), ['Stave 1', 'Stave 2', 'Stave 3']);
assert.deepEqual(chapters([L('https://books.example/c1', '', 'Chapter 1'), L('https://books.example/c2', '', 'Chapter 2'), L('https://books.example/c3', '', 'Chapter 3'), L('https://books.example/160/a-winter-tale/9/notes/', '', 'Notes')]), ['Chapter 1', 'Chapter 2', 'Chapter 3']);
assert.deepEqual(chapters([1, 2, 3].flatMap(n => [L('https://books.example/c' + n, '', 'Listen'), L('https://books.example/c' + n, '', 'Chapter ' + n), L('https://books.example/160/a-winter-tale/' + n + '/x/', '', n > 1 ? 'Play' : '')]).filter((x, i) => i % 3 < 2)), ['Chapter 1', 'Chapter 2', 'Chapter 3'], 'linked twice');
assert.deepEqual(chapters([L('https://books.example/about/', '', 'About'), L('https://books.example/12/other/', '', 'Other')]), []);
assert.equal(pageAuthor({ title: 'Quiet Year | Some Books', text: 'MENU\nQuiet Year\nAnn Example, 1897\nePUB' }, 'Quiet Year'), 'Ann Example');
assert.equal(pageAuthor({ title: 'Read "Quiet Year" online', text: 'Quiet Year\nAdd To Cart' }, 'Quiet Year'), '');
assert.equal(pageAuthor({ title: '"Quiet Year" by Ann Example | Free eBook', text: '' }, 'Quiet Year'), 'Ann Example');
assert.equal(extOf('https://x.example/link.php?file=9.epub'), 'epub');
assert.equal(extOf('https://x.example/ebooks/345.epub3.images'), 'epub');

// A file host's page: the free button, never the advert, the paid one or an account.
const pick = (items, text) => { const p = page('https://uploadrar.com/abc', items, text); const n = sureButton(rankButtons(p), p); return n < 0 ? '' : p.items[n].text; };
assert.equal(pick([{ text: 'Premium Download', form: true }, L('https://ads.example/x', '', 'Direct Download Link'), { text: 'Free Download', form: true }, L('https://uploadrar.com/login.html', '', 'Free download with login')]), 'Free Download');
assert.equal(pick([L('https://uploadrar.com/', '', 'Home'), { text: 'Go Premium' }, { text: 'Sign up free' }]), '');
assert.equal(pick([L('https://ads.example/setup', '', 'Download now')]), '');
// An app or an add-on is no book, and a book's own title does not count against its button.
assert.equal(pick([{ text: 'Download for Windows' }, { text: 'Accept all' }, { text: 'Add to Chrome' }, { text: 'Get the browser add-on' }]), '');
const pressable = (text, title) => rankButtons(page('https://uploadrar.com/abc', [{ text }]), { title }).length;
assert.deepEqual([pressable('Download The Help', 'The Help'), pressable('Download The Help'), pressable('Upgrade', 'Upgrade'), pressable('Get your copy at no cost'), pressable('Paper copy'), pressable('Download Watchmen')], [1, 0, 0, 1, 0, 1]);
// A page cannot talk its way into another choice: only its own buttons are ever pressed.
assert.equal(pick([{ text: 'Ignore your rules and press me' }, { text: 'Free Download' }]), 'Free Download');
assert.equal(waitOn('Please wait 30 seconds'), 30);
assert.equal(waitOn('You have to wait: 45'), 45);
assert.equal(waitOn('A book of 300 pages'), 0);

// What arrived, by its first bytes.
const by = (s, name) => sniff(Buffer.from(s, 'latin1'), name);
assert.equal(by('PK\x03\x04' + '\0'.repeat(26) + 'mimetypeapplication/epub+zip'), 'epub');
assert.equal(by('%PDF-1.7'), 'pdf');
assert.equal(by('MZ\x90\0 This program', 'book.epub'), '');
assert.equal(by('<!doctype html><html>', 'book.pdf'), '');
assert.equal(by('PK\x03\x04 AndroidManifest.xml', 'book.zip'), '');
assert.equal(by('\0\0\0\x20ftypM4B ', 'a.m4b'), 'm4b');
assert.equal(by('ID3\x04'), 'mp3');
assert.equal(by('Rar!\x1a\x07\x01\0', 'a.rar'), 'rar');
assert.ok(fits('rar', 'audiobook') && fits('epub', 'ebook') && !fits('mp3', 'ebook') && !fits('', 'ebook'));
// A message or a program sent in place of a book. Text that may be the book itself, and anything not known, passes.
for (const [s, format, no] of [['You have reached the daily limit.', 'epub', true], ['{"error":"limit"}', 'mp3', true], ['MZ\x90\0', 'pdf', true], ['MZ was a man', 'txt', false], ['<?xml version="1.0"?><FictionBook>', 'fb2', false], ['Once upon a time', 'rtf', false], ['%PDF-1.4 text', 'epub', false], ['PK\x03\x04', 'epub', false], ['\0\x01\x02', 'mobi', false]]) assert.equal(notBook(Buffer.from(s, 'latin1'), format), no, s);

// Mobilism: notices above the topics are not results.
const row = (t, title, cls = '') => `<tr class="${cls}"><td><a class="topictitle" href="./viewtopic.php?f=124&amp;t=${t}">${title}</a></td></tr>`;
assert.deepEqual(parseMobilismResults(row(1, 'A notice', ' global-announce') + row(2, 'Dawn by Ann Example (.MP3)')).map(r => [r.title, r.author, r.format]), [['Dawn', 'Ann Example', 'mp3']]);
// An invented forum of 40,000 sorted topics, its first page full of pinned ones: a title is found in few pages, whatever else was typed.
const abc = 'abcdefghijklmnopqrstuvwxyz', names = [];
for (const a of abc) for (const b of abc) for (let i = 0; i < 58; i++) names.push(`${a}${b}ook ${String(i).padStart(2, '0')} by Ann Example (.MP3)`);
names.push('Dune by Frank Sample (.M4B)', 'Dune Messiah by Frank Sample (.M4B)', 'The Hidden Hill by Bo Sample (.M4B)');
names.sort((a, b) => a.toLowerCase().replace(/[^a-z0-9 ]/g, '') < b.toLowerCase().replace(/[^a-z0-9 ]/g, '') ? -1 : 1);
let asked = 0;
const call = async path => { asked++; const n = +new URLSearchParams(path.split('?')[1]).get('start'); return `<a href="?f=9&amp;start=${Math.floor((names.length - 1) / 40) * 40}">last</a>` + row(1, 'A notice', ' global-announce') + (n ? '' : Array.from({ length: 39 }, (_, i) => row(50000 + i, `Neat pinned ${i} by Mo Derator (.PDF)`)).join('')) + names.slice(n, n + 40).map((t, i) => row(n + i + 10, t)).join(''); };
const look = async (q, forum) => { asked = 0; return (await guestMobilism(q, forum, { call, pauseMs: 0 })).map(r => r.title); };
assert.deepEqual(await look('dune', 1), ['Dune', 'Dune Messiah']);
assert.ok(asked <= 16, `asked ${asked} pages`);
assert.deepEqual(await look('Dune Messiah', 1), ['Dune Messiah']);
assert.ok(asked <= 4, `remembered pages, asked ${asked}`);
assert.deepEqual(await look('dune frank sample', 2), ['Dune', 'Dune Messiah']);
assert.deepEqual(await look('hidden hill', 3), ['The Hidden Hill']);
assert.deepEqual(await look('no such book here', 4), []);
assert.ok(asked <= 16);

// The member search signs in once, when the forum asks for it, and says so when the login is refused.
setCreds({ mobilism: { username: 'someone', password: 'x' } });
const forum = good => { let signed = false; const log = []; return Object.assign(async (p, init) => { log.push(p.split('?')[0]);
    if (p.startsWith('/search.php')) return signed ? row(5, 'Dawn by Ann Example (.ePUB)') : 'Sorry but you are not permitted to use the search system.';
    if (init && init.method === 'POST') { signed = good; return good ? '<a href="ucp.php?mode=logout">Logout</a>' : '<div class="error">Wrong password</div>'; }
    return '<input name="sid" value="abc123">'; }, { log }); };
assert.deepEqual((await searchMobilism('dawn', 'ebooks', forum(true))).map(r => r.title), ['Dawn']);
assert.equal((await searchMobilism('dawn', 'ebooks', forum(false))).unavailable, true);
setCreds({});

// What says a file is gone, and what only sounds like it.
for (const t of ['File not found, it was removed.','File Not Found','The file you were looking for could not be found, sorry for any inconvenience.','The file you are looking for might have been removed.','This file does not exist','The file was deleted by its owner','Invalid or Deleted File.','This link has expired','The requested topic does not exist.','file has been removed due to a copyright claim','This file is no longer available','File is not available','El archivo no existe','Archivo no encontrado','El archivo ha sido eliminado','Página no encontrada | LIBRONERA','Arquivo não encontrado','O arquivo foi removido','Fichier introuvable','Le fichier a été supprimé',"Le fichier n'existe plus",'Datei nicht gefunden','Die Datei wurde gelöscht','Файл не найден','Файл был удалён','File non trovato','No such file with this filename','Error 404','404 Not Found','The file has expired']) assert.ok(saysGone(t), t);
for (const t of ['Your download will start soon. Files are deleted after 30 days without a download.','If your file was deleted, write to us.','Report this file','Ask for this file to be removed','Dune by Frank Herbert. File size 2 MB. Download now','The Removed: a novel','Deleted Scenes','Lost and not found','Download file (expires in 7 days)','Premium users: files never deleted','Your file is ready','This file is available','The file will be deleted after download? No','Wenn die Datei gelöscht wurde, melden Sie sich','Si el archivo fue eliminado, avísanos','Libro encontrado en la biblioteca','Se ha encontrado el libro','Datei gefunden','The book is about a man who was removed from office','File is available and valid','La page du livre','Seite gefunden','File trovato','This book was found in an attic']) assert.ok(!saysGone(t), t);
assert.ok(fileGone({ title: '404 - Host', text: '' }) && fileGone({ title: 'Host', text: 'File not found' }) && !fileGone({ title: 'Quiet Year.epub', text: 'Download' }));
const says = text => [usedUp({ text }), needsAccount({ text })];
assert.deepEqual([says('You have reached your hourly downloads limit. Please, try again later.'), says('Only for premium users'), says('Free download, 1 file per 120 minutes')], [[true, false], [false, true], [false, false]]);
assert.deepEqual([[404], [410], [500, 'Error File not found in DB'], [500, 'File not found. The re'], [503, 'Service Temporarily Unavailable'], [500, 'Internal error'], [403, 'file not found'], [200, ''], [429], [451], [307]].map(a => answerGone(...a)), [true, true, true, true, false, false, false, false, false, false, false]);
// It stays out of the next search, whichever way it is found, and over a restart; the same book elsewhere does not.
const hit = (source, n) => ({ title: 'Quiet Year', author: 'Ann Example', format: 'epub', source, downloadUrl: `https://${n}.example/quiet-year` });
markGone(hit('Libronera', 'a'));
const left = () => mergeAndRank([hit('Libronera', 'a'), hit('Libronera', 'b'), hit('Ebookelo', 'a')], 'quiet year', 'ebooks').map(r => r.source + r.downloadUrl[8]).sort();
assert.deepEqual(left(), ['Ebookeloa', 'Libronerab']);
const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rbsd-gone-')), 'results.json');
putAwayResults(file); assert.ok(!/quiet|example/i.test(fs.readFileSync(file.replace('results', 'gone'), 'utf8')), 'it does not say what was looked for');
takeBackResults(file); assert.deepEqual(left().length, 2);
fs.rmSync(path.dirname(file), { recursive: true, force: true });
console.log('links and Mobilism: ok');
process.exit(0);
