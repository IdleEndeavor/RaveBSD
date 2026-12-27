// Plain Node checks for the pure helpers (parsing, ranking, caching, mirror order). No framework.
// Run: node test/sources.test.mjs
// Each block tests one helper. When you add parsing or ranking code, add a block here.
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import worker, { mergeAndRank, parseFilesizeBytes, royallibUnitChar, get, withDeadline, keepAnswer, keptAnswers, rankMirrors, fetchFirstValid, scoreResult, tokenCoverage, currentUA, setUserAgentMode, BROWSER_UA, RAVE_UA, parseOpts, relevance, relevanceBand, interleaveGroups, isbnOf, libgenSearchParams, getResult, strip, waitFor } from '../src/sources.js';

import fs from 'node:fs';
import { LANGS, langOf } from '../src/sources.js';

// parseFilesizeBytes: LibGen, Anna's and AudiobookBay each write the size unit differently.
{
    // LibGen: single lowercase letter, e.g. '5.2', 'm'
    assert.equal(parseFilesizeBytes('5.2', 'm'), 5.2 * 1e6);
    assert.equal(parseFilesizeBytes('1', 'g'), 1e9);
    assert.equal(parseFilesizeBytes('500', 'k'), 500 * 1e3);

    // Anna's Archive: uppercase 2-letter unit, e.g. '0.5', 'MB'
    assert.equal(parseFilesizeBytes('0.5', 'MB'), 0.5 * 1e6);
    assert.equal(parseFilesizeBytes('2', 'GB'), 2e9);
    assert.equal(parseFilesizeBytes('10', 'KB'), 10 * 1e3);

    // AudiobookBay: lowercased full word, matched via startsWith originally
    assert.equal(parseFilesizeBytes('750', 'mb'), 750 * 1e6);
    assert.equal(parseFilesizeBytes('1.5', 'gb'), 1.5e9);

    // Unknown/missing unit falls back to KB scale, matching all 3 originals'
    // ternary default branch
    assert.equal(parseFilesizeBytes('3', ''), 3 * 1e3);

    console.log('parseFilesizeBytes: ok');
}

// royallibUnitChar: turns RoyalLib's Cyrillic size units into the k/m/g letter parseFilesizeBytes expects.
{
    assert.equal(royallibUnitChar('Кб'), 'k');
    assert.equal(royallibUnitChar('кб'), 'k');
    assert.equal(royallibUnitChar('Мб'), 'm');
    assert.equal(royallibUnitChar('мб'), 'm');
    assert.equal(royallibUnitChar('Гб'), 'g');
    assert.equal(royallibUnitChar(''), 'k'); // unknown/missing falls back to KB scale

    console.log('royallibUnitChar: ok');
}

// Sanity: sources.js still loads as a valid ES module with a fetch handler.
assert.equal(typeof worker.fetch, 'function');
console.log('sources.js module shape: ok');

// get() timeout must cover the body read: a server that sends headers and then no body must not hang text().
{
    const srv = http.createServer((req, res) => { res.writeHead(200); res.write('x'); /* never ends */ });
    await new Promise(r => srv.listen(0, r));
    const started = Date.now();
    const res = await get(`http://127.0.0.1:${srv.address().port}/`, 400);
    await assert.rejects(res.text());
    assert.ok(Date.now() - started < 3000);
    srv.closeAllConnections(); srv.close();
    console.log('get body timeout: ok');
}

// withDeadline: slow job yields fallback, fast job passes through
{
    assert.deepEqual(await withDeadline(new Promise(() => {}), 30, []), []);
    assert.equal(await withDeadline(Promise.resolve(7), 30, 0), 7);
    console.log('withDeadline: ok');
}


// A page without an end is not read to it, and a search needs a letter or a digit.
{
    const real = globalThis.fetch, mb = new Uint8Array(1e6).fill(32); let sent = 0;
    globalThis.fetch = async () => new Response(new ReadableStream({ pull(c) { sent++; c.enqueue(mb); } }));
    await assert.rejects((await get('https://books.example/')).text(), /Too big/); assert.ok(sent < 40, sent + ' MB');
    globalThis.fetch = async () => new Response('{"a":"é"}');
    assert.deepEqual([await (await get('https://books.example/')).json(), new Uint8Array(await (await get('https://books.example/')).arrayBuffer()).length], [{ a: 'é' }, 10]);
    globalThis.fetch = real;
    assert.equal((await worker.fetch(new Request('http://x/search/all?q=%3F%3F%00'), {}, {})).status, 400);
}

// Search answers leave the memory when their time is up, though nobody asks for them again, and the oldest go when there is too much.
{
    keepAnswer('a', 'old', 0.03); keepAnswer('a', 'x', 60); keepAnswer('b', 'x', 0.03);
    await new Promise(r => setTimeout(r, 80));
    assert.deepEqual([...keptAnswers.keys()], ['a'], 'the time of the one before does not count');
    for (const k of ['c', 'd', 'e']) keepAnswer(k, 'x'.repeat(25e6), 60);
    assert.deepEqual([...keptAnswers.keys()], ['d', 'e']);
    for (let i = 0; i < 600; i++) keepAnswer('n' + i, '{}', 0.03);
    assert.equal(keptAnswers.size, 500);
    await new Promise(r => setTimeout(r, 80));
    assert.equal(keptAnswers.size, 0);
    console.log('kept answers: ok');
}

// rankMirrors
{
    const st = ['https://a.li', 'https://b.li', 'https://c.li'];
    const health = new Map();
    // no health data: list order kept
    assert.deepEqual(rankMirrors(st, health), st);
    // observed latency wins, unknown-latency hosts go last
    health.set('c.li', { fails: 0, coolUntil: 0, avgMs: 100 });
    health.set('b.li', { fails: 0, coolUntil: 0, avgMs: 900 });
    assert.deepEqual(rankMirrors(st, health), ['https://c.li', 'https://b.li', 'https://a.li']);
    // cooldown excludes, then readmits after it expires
    health.set('c.li', { fails: 0, coolUntil: Date.now() + 60000, avgMs: 100 });
    assert.ok(!rankMirrors(st, health).includes('https://c.li'));
    assert.ok(rankMirrors(st, health, Date.now() + 120000).includes('https://c.li'));
    // never empty
    st.forEach(u => health.set(u.slice(8), { fails: 0, coolUntil: Date.now() + 60000, avgMs: 1 }));
    assert.deepEqual(rankMirrors(st, health), st);
    console.log('rankMirrors: ok');
}

// fetchFirstValid: slow + challenge-page + good mirror
{
    const mk = handler => new Promise(r => { const sv = http.createServer(handler); sv.listen(0, () => r(sv)); });
    const slow = await mk((q, s) => setTimeout(() => { s.end('tablelibgen slow'); }, 1500));
    const chal = await mk((q, s) => { s.writeHead(403); s.end('<title>DDoS-Guard</title>'); });
    const good = await mk((q, s) => s.end('tablelibgen good'));
    const url = sv => `http://127.0.0.1:${sv.address().port}`;
    const validate = t => t.includes('tablelibgen') ? true : (t.includes('DDoS-Guard') ? 'challenged' : false);
    const t0 = Date.now();
    const r = await fetchFirstValid([url(slow), url(chal), url(good)], m => m + '/x', validate, { ms: 3000 });
    assert.equal(r.mirror, url(good));
    assert.ok(Date.now() - t0 < 1000, 'good mirror wins without waiting for the slow one');
    const allChal = await fetchFirstValid([url(chal)], m => m + '/x', validate, { ms: 3000 });
    assert.equal(allChal.challengedAll, true);
    assert.equal((await fetchFirstValid([], m => m, validate)).mirror, null);
    [slow, chal, good].forEach(sv => { sv.closeAllConnections(); sv.close(); });
    console.log('fetchFirstValid: ok');
}

// Ranking: punctuation-insensitive title match and title+author token coverage
{
    const q = 'Hollywood Ending John Green';
    const jg = { title: 'Hollywood, Ending', author: 'John Green', format: 'epub', source: 'Library Genesis' };
    const junk = { title: 'Pizzagate', author: '', format: 'pdf', source: 'Internet Archive', year: '2020', filesize: 99999 };
    const other = { title: 'Hollywood Ending', author: 'Charles, Kathy', format: 'epub', source: 'Library Genesis' };
    assert.ok(scoreResult(jg, q) > scoreResult(junk, q));
    assert.ok(scoreResult(jg, q) > scoreResult(other, q), 'author match outranks same-title other author');
    assert.equal(tokenCoverage(jg, q), 1);
    // title only query: comma in the stored title must not defeat the exact-match tier
    assert.ok(scoreResult(jg, 'hollywood ending') >= 60);
    console.log('scoreResult token coverage: ok');
}


// User-Agent: browser by default, honest Rave UA on request, unknown values fall back to browser.
{
    assert.equal(currentUA(), BROWSER_UA);
    setUserAgentMode('rave');
    assert.equal(currentUA(), RAVE_UA);
    setUserAgentMode('nonsense');
    assert.equal(currentUA(), BROWSER_UA);
    console.log('user agent mode: ok');
}

// Advanced search options: year or range, formats and sources are lowercased lists, junk is ignored.
{
    const o = parseOpts(new URL('http://x/?year=1990-2000&formats=EPUB, pdf&sources=libgen,,Annas'));
    assert.deepEqual(o, { ai: false, formats: ['epub', 'pdf'], sources: ['libgen', 'annas'], yearFrom: 1990, yearTo: 2000, lang: '', title: '', guest: 0 });
    assert.equal(parseOpts(new URL('http://x/?guest=124')).guest, 124);
    assert.equal(parseOpts(new URL('http://x/?guest=999')).guest, 0, 'only a forum it knows');
    assert.equal(parseOpts(new URL('http://x/?year=2019')).yearTo, 2019);
    assert.equal(parseOpts(new URL('http://x/?year=abc')).yearFrom, 0);
    { const o = parseOpts(new URL('http://x/?year=2000-1990')); assert.deepEqual([o.yearFrom, o.yearTo], [1990, 2000], 'typed the wrong way round'); }
    assert.deepEqual(parseOpts(new URL('http://x/')), { ai: false, formats: [], sources: [], yearFrom: 0, yearTo: 0, lang: '', title: '', guest: 0 });
    console.log('parseOpts: ok');
}

// The Language menu in advanced search offers every language the server's filter knows, and each name it
// sends maps to that language (search.js sends the name in lower case).
{
    const src = fs.readFileSync(new URL('../public/js/search.js', import.meta.url), 'utf8');
    const names = JSON.parse(src.match(/const langs = (\[[^\]]*\]);/)[1].replace(/'/g, '"')).slice(1);
    assert.deepEqual(names.map(n => langOf(n.toLowerCase())).sort(), Object.keys(LANGS).sort());
    console.log('language menu: ok');
}

// Relevance: small words don't count, accents and plurals fold, unrelated results score 0.
{
    const q = 'the word for world is forest';
    assert.equal(relevance({ title: 'The Word for World Is Forest', author: 'Ursula K. Le Guin' }, q), 1);
    assert.equal(relevanceBand({ title: 'Critical Explorations in Science Fiction' }, q), 0);
    assert.equal(relevanceBand({ title: 'Forests of the World' }, q), 2);
    assert.equal(relevance({ title: 'Dune', author: 'Frank Herbert' }, 'dune frank herbert'), 1);
    assert.equal(relevanceBand({ title: 'The Dune Encyclopedia', author: 'Willis McNelly' }, 'dune frank herbert'), 1);
    assert.equal(relevance({ title: 'Les Misérables' }, 'les miserables'), 1);
    // Round-robin by source only inside a group: the second group never comes before the first.
    const list = [{ source: 'A', g: 3 }, { source: 'A', g: 3 }, { source: 'B', g: 3 }, { source: 'C', g: 1 }];
    assert.deepEqual(interleaveGroups(list, r => r.g).map(r => r.source), ['A', 'B', 'A', 'C']);
    // The book in English first, then its other formats and its sequels; books about it and strangers' last.
    const b = (title, author, language, x = {}) => ({ title, author, language, format: 'epub', source: 'Library Genesis', directUrl: 'https://x.example/' + title, ...x });
    const order = opts => mergeAndRank([b('An Oz Companion', 'Cy Other', 'English'), b('Oz: The Far Country', 'Bo Example', 'English'), b('Oz', 'Ann Example', 'Italian'), b('Oz', 'Ann Example', 'en', { format: 'mobi' }), b('Ozone Oz', 'Di Other', 'English'),
        b('Return to Oz', 'Example, Ann', 'English'), b('Queen of Oz', 'Ann Example', 'English'), b('Oz', 'Ann Example', 'eng')], 'oz', 'ebooks', opts).map(r => r.title + ' ' + r.language + (r.format === 'mobi' ? ' mobi' : ''));
    assert.equal(order(parseOpts(new URL('http://x/?lang=italian')))[0], 'Oz Italian', 'advanced search names another language');
    const marks = q => mergeAndRank([b('Oz', 'Example, Ann', 'eng'), b('Oz', 'Ann Example', 'eng', { format: 'pdf' }), b('Oz', 'Ann Example', 'es', { format: 'mobi' })], 'oz', 'ebooks', parseOpts(new URL('http://x/' + q))).map(r => r.format + ' ' + r.tidied).sort();
    assert.deepEqual([marks('?ai=1'), marks('')], [['epub true', 'mobi true', 'pdf false'], ['epub undefined', 'mobi undefined', 'pdf undefined']], 'tidied is marked, only with the AI on');
    const o = order(parseOpts(new URL('http://x/')));
    assert.deepEqual([o.slice(0, 2), o.at(-1)], [['Oz English', 'Oz English mobi'], 'An Oz Companion English']);
    assert.ok(o.indexOf('Return to Oz English') < o.indexOf('Ozone Oz English') && o.indexOf('Queen of Oz English') < o.indexOf('Oz: The Far Country English'), o.join('; '));
    console.log('relevance: ok');
}
console.log('All sources tests passed.');

// Author names in the search: the title is judged without them, and the title words can be worked out.
{
    const { titleWordsOf } = await import('../src/sources.js');
    const novel = { title: 'Dune', author: 'Frank Herbert' }, other = { title: 'Dune Messiah', author: 'Frank Herbert' }, junk = { title: 'Sur la dune', author: 'Anon' };
    assert.equal(titleWordsOf('dune frank herbert', [novel, other, junk]), 'dune');
    assert.equal(titleWordsOf('frank herbert dune', [novel]), 'dune');
    assert.equal(titleWordsOf('dune', [novel]), '');
    console.log('title words: ok');
}

// ISBN queries: hyphens, spaces and an "ISBN" prefix are dropped, the check digit must be right.
{
    assert.equal(isbnOf('9780547928227'), '9780547928227');
    assert.equal(isbnOf(' ISBN 978-0-547-92822-7 '), '9780547928227');
    assert.equal(isbnOf('isbn: 0-261-10221-4'), '0261102214');
    assert.equal(isbnOf('080442957X'), '080442957X');
    assert.equal(isbnOf('080442957x'), '080442957X');
    assert.equal(isbnOf('9780547928228'), '');   // wrong check digit
    assert.equal(isbnOf('1234567890123'), '');   // 13 digits, but not an ISBN
    assert.equal(isbnOf('the hobbit'), '');
    assert.equal(isbnOf('catch 22'), '');
    console.log('isbnOf: ok');
}

// LibGen: an ISBN is looked up in the ISBN column, anything else in title and author.
{
    const isbn = libgenSearchParams('978-0-547-92822-7');
    assert.equal(isbn.get('req'), '9780547928227');
    assert.deepEqual(isbn.getAll('columns[]'), ['i']);
    const text = libgenSearchParams('the hobbit');
    assert.equal(text.get('req'), 'the hobbit');
    assert.deepEqual(text.getAll('columns[]'), ['t', 'a']);
    assert.equal(libgenSearchParams('0-8044-2957-X').get('req'), '9780804429573'); // found by its ISBN-13 only
    console.log('libgenSearchParams: ok');
}

// A cached search answer outlives the result store, which keeps only the newest results: every answer, cached
// or not, puts its results back, so a download from it never says "expired".
{
    for (const [q, extra] of [['cached plain', ''], ['cached stream', '&stream=1']]) {
        const id = 'gone' + extra.length;
        keepAnswer('mode=ebooks&q=' + encodeURIComponent(q), JSON.stringify({ source: 'all', results: [{ id, title: 'T', source: 'Test', directUrl: 'https://files.example/t.epub' }], meta: {} }), 60);
        assert.equal(getResult(id), undefined);
        const res = await worker.fetch(new Request('http://x/search/all?q=' + encodeURIComponent(q) + extra));
        assert.equal((await res.json()).results[0].id, id);
        assert.equal(getResult(id)?.directUrl, 'https://files.example/t.epub', 'a cached result can be downloaded' + extra);
    }
    console.log('cached results stay downloadable: ok');
}

// The source registry: every library once, with what searches, /resolve and the admin panel need.
{
    const { SOURCES, RESOLVABLE } = await import('../src/sources.js');
    const ids = SOURCES.map(s => s.id);
    assert.equal(new Set(ids).size, ids.length, 'ids are unique');
    for (const s of SOURCES) {
        assert.match(s.id, /^[a-z]+$/, `${s.id}: the id is a route segment (/search/<id>)`);
        assert.ok(s.name && s.source, `${s.id}: has a name and a result source`);
        assert.ok(s.kinds.length && s.kinds.every(k => k === 'ebooks' || k === 'audiobooks'), `${s.id}: kinds`);
        assert.equal(typeof s.search, 'function', `${s.id}: search`);
    }
    assert.deepEqual([...RESOLVABLE].sort(), ['AudiobookBay', 'AudiobooksBee', "Anna's Archive", 'Ebookelo', 'Internet Archive', 'Lectulandia', 'Library Genesis', 'RoyalLib'].sort());
    // Asking for an unknown source, or one in a search it does not answer, never reaches a library.
    const res = await worker.fetch(new Request('http://x/search/nosuchlibrary?q=dune'));
    assert.equal(res.status, 404);
    // One that is down says so, and is not taken for one with nothing. For audiobooks it does not hold, nobody is asked.
    const real = globalThis.fetch, find = id => SOURCES.find(s => s.id === id).search; let asked = 0;
    globalThis.fetch = async () => { asked++; throw new Error('refused'); };
    try {
        for (const [id, mode] of [['gutenberg', 'ebooks'], ['openstax', 'ebooks'], ['lectulandia', 'ebooks'], ['archive', 'audiobooks'], ['librivox', 'audiobooks']]) assert.ok((await find(id)('dune', mode)).failed, id);
        await assert.rejects(find('thoth')('dune', 'ebooks'));
        asked = 0;
        for (const [id, mode] of [['gutenberg', 'audiobooks'], ['openstax', 'audiobooks'], ['librivox', 'ebooks']]) { const v = await find(id)('dune', mode); assert.deepEqual([v.length, v.failed, asked], [0, undefined, 0], id); }
    } finally { globalThis.fetch = real; }
    const annas = await (await worker.fetch(new Request('http://x/search/annas?q=dune&mode=audiobooks'))).json();
    assert.deepEqual(annas.results, [], 'Anna\'s answers ebook searches only');
    console.log('source registry: ok');
}

// Standard Ebooks: the search page's schema:Book items, and the EPUB name built from the book's address.
{
    const { parseStandardEbooks } = await import('../src/sources.js');
    const item = (about, title, authors) => `<li typeof="schema:Book" about="${about}"><div class="thumbnail-container"><a href="${about}"><picture><img src="/images/covers/x/cover@2x.jpg" alt=""/></picture></a></div>
        <p><a href="${about}" property="schema:url"><span property="schema:name">${title}</span></a></p>
        ${authors.map(a => `<p class="author" typeof="schema:Person" property="schema:author"><a href="#"><span property="schema:name">${a}</span></a></p>`).join('')}</li>`;
    const rs = parseStandardEbooks(`<ol>${item('/ebooks/jane-austen/pride-and-prejudice', 'Pride and Prejudice', ['Jane Austen'])}${item('/ebooks/leo-tolstoy/war-and-peace/louise-maude_aylmer-maude', 'War and Peace', ['Leo Tolstoy'])}${item('/ebooks/a_b/c', 'Two &amp; One', ['A', 'B'])}</ol>`);
    assert.equal(rs.length, 3);
    assert.equal(rs[0].directUrl, 'https://standardebooks.org/ebooks/jane-austen/pride-and-prejudice/downloads/jane-austen_pride-and-prejudice.epub?source=download');
    assert.equal(rs[0].coverUrl, 'https://standardebooks.org/images/covers/x/cover@2x.jpg');
    assert.equal(rs[1].directUrl, 'https://standardebooks.org/ebooks/leo-tolstoy/war-and-peace/louise-maude_aylmer-maude/downloads/leo-tolstoy_war-and-peace_louise-maude-aylmer-maude.epub?source=download', 'translators: _ inside a segment becomes -');
    assert.deepEqual([rs[2].title, rs[2].author], ['Two & One', 'A, B']);
    assert.deepEqual(parseStandardEbooks('<p>No ebooks found.</p>'), []);
    // Placeholders for books not yet in the public domain have no files.
    assert.deepEqual(parseStandardEbooks(item('/ebooks/j-r-r-tolkien/the-hobbit', 'The Hobbit', ['J. R. R. Tolkien']).replace('about="/ebooks/j-r-r-tolkien/the-hobbit"', 'about="/ebooks/j-r-r-tolkien/the-hobbit" class="ribbon not-pd"')), []);
    console.log('parseStandardEbooks: ok');
}

// Wikisource: only top-level works with a {{header}}; chapters and "versions" lists are left out.
{
    const { parseWikisourcePages } = await import('../src/sources.js');
    const page = (title, content) => ({ title, revisions: [{ slots: { main: { content } } }] });
    const rs = parseWikisourcePages([
        page('Pride and Prejudice', '{{versions\n | title = Pride and Prejudice\n | author = Jane Austen\n}}'),
        page('Pride and Prejudice (1817)', '{{header\n | title    = Pride and Prejudice\n | author   = Jane Austen\n | year = 1817\n | notes = a [[w:Novel|novel]]\n}}'),
        page('Pride and Prejudice (1817)/Chapter 1', '{{header\n | title = [[../]]\n | author = Jane Austen\n}}'),
        page('The Raven (1884)', '{{header\n | title = The Raven\n | author = [[Author:Edgar Allan Poe|Edgar Allan Poe]], {{sc|illustrated}}\n | year = c. 1884\n}}'),
        page('Missing', ''),
    ]);
    assert.deepEqual(rs.map(r => [r.title, r.author, r.year]), [['Pride and Prejudice', 'Jane Austen', '1817'], ['The Raven', 'Edgar Allan Poe', '1884']]);
    assert.equal(rs[0].directUrl, 'https://ws-export.wmcloud.org/?format=epub&lang=en&page=Pride_and_Prejudice_(1817)');
    assert.equal(rs[0].pageUrl, 'https://en.wikisource.org/wiki/Pride_and_Prejudice_(1817)');
    console.log('parseWikisourcePages: ok');
}

// Libronera: title and author from the cover's alt text; results only link to the book's page.
{
    const { parseLibronera } = await import('../src/sources.js');
    const rs = parseLibronera(`<article id="post-1" class="book-row"><a class="row-thumb" href="https://libronera.com/dune-frank-herbert/">
        <img src="//libronera.com/lazy.gif" data-src="https://libronera.com/wp-content/uploads/dune.jpg" alt="Dune (Crónicas de Dune 1) | Frank Herbert" /></a></article>
        <article id="post-2"><p>no link</p></article>`);
    assert.equal(rs.length, 1);
    assert.deepEqual([rs[0].title, rs[0].author, rs[0].language, rs[0].coverUrl], ['Dune (Crónicas de Dune 1)', 'Frank Herbert', 'es', 'https://libronera.com/wp-content/uploads/dune.jpg']);
    assert.ok(!rs[0].directUrl && !rs[0].magnet, 'no file link: the download stays on the site');
    console.log('parseLibronera: ok');
}

// Ebookelo: book cards, and the magnet on a book's download page.
{
    const { parseEbookelo, ebookeloMagnet } = await import('../src/sources.js');
    const card = (id, slug, title, author, flag) => `<div class="bookCard"><div><img src="/images/cover/t/${id}.jpg" />
        <a href="/ebook/${id}/${slug}" v-on:click="routeGo"><h3 class="title">${title}</h3><span class="autor">${author}</span>
        <div class="idioma"><span class="flag ${flag}"></span><span>x</span></div></a></div></div>`;
    const rs = parseEbookelo(card(83316, 'dune', 'Dune', 'Frank Herbert', 'espa') + card(41844, 'dune', 'Dune', 'Frank Herbert', 'ingl'));
    assert.deepEqual(rs.map(r => [r.title, r.author, r.language]), [['Dune', 'Frank Herbert', 'es'], ['Dune', 'Frank Herbert', 'en']]);
    assert.equal(rs[0].detailUrl, 'https://ww3.ebookelo.com/download/83316/magnet');
    assert.equal(rs[0].coverUrl, 'https://ww3.ebookelo.com/images/cover/t/83316.jpg');
    assert.equal(ebookeloMagnet('<input type="hidden" name="magnet" value="magnet:?xt=urn:btih:E8194F2AD106CA49365016CC6B266B6B4E238C23&amp;dn=Dune" />'),
        'magnet:?xt=urn:btih:E8194F2AD106CA49365016CC6B266B6B4E238C23&dn=Dune');
    assert.equal(ebookeloMagnet('<p>countdown</p>'), '');
    console.log('parseEbookelo: ok');
}

// Accents never decide a match: scoring folds them like relevance does.
{
    const r = { title: 'Cien años de soledad', author: 'Gabriel García Márquez', format: 'epub' };
    assert.equal(scoreResult(r, 'cien anos de soledad'), scoreResult(r, 'cien años de soledad'), 'the exact-title bonus ignores accents');
    assert.equal(tokenCoverage(r, 'soledad garcia marquez'), 1);
    // Other scripts keep their marks: ガン is not カン, and Hindi words keep their vowel signs.
    assert.equal(tokenCoverage({ title: 'カン' }, 'ガン'), 0);
    assert.equal(tokenCoverage({ title: 'हिन्दी का इतिहास' }, 'हिन्दी का'), 1);
    console.log('accent-blind scoring: ok');
}

// The language filter keeps letters outside ASCII and regional codes.
{
    assert.equal(parseOpts(new URL('http://x/?q=a&lang=Español')).lang, 'español');
    assert.equal(parseOpts(new URL('http://x/?q=a&lang=pt-BR')).lang, 'pt-br');
    assert.equal(parseOpts(new URL('http://x/?q=a&lang=en<script>')).lang, 'enscript');
    assert.equal(parseOpts(new URL('http://x/?q=a&lang=---')).lang, '', 'no language at all, not one nothing matches');
    console.log('parseOpts lang: ok');
}

// strip(): numeric entities beyond the first 65536 characters, and hex ones.
{
    assert.equal(strip('A &#128512; &#x1F600; &#x41;'), 'A 😀 😀 A');
    assert.equal(strip('bad &#99999999; &#xD800;'), 'bad');
    console.log('strip entities: ok');
}

// How long a library gets: learned from its answers here. Unknown ones get 10 s, or 3 s when they have only failed so far.
{
    const took = (ms, n = 1, times = 20) => Array(times).fill([ms, n]);
    assert.deepEqual([waitFor(), waitFor([], true), waitFor(took(400)), waitFor(took(6000)), waitFor([...took(400, 1, 17), ...took(5000, 1, 3)]), waitFor(took(14000)), waitFor(took(12000, 1, 1)), waitFor(took(200, 1, 2))],
        [10000, 3000, 3000, 12000, 10000, 15000, 15000, 10000]);
    // One that is slow and finds next to nothing holds nobody up; one that is slow and finds a lot does, as does a slow line.
    const { worthWaiting } = await import('../src/sources.js');
    assert.deepEqual([worthWaiting([]), worthWaiting([...took(900, 50), ...took(14000, 0), ...took(14000, 1, 2)]), worthWaiting([...took(900, 50), ...took(6000, 15)]), worthWaiting(took(7000, 50))], [10000, 4000, 9000, 10500]);
    // Quick ebooks say nothing about audiobooks, and AudiobookBay always gets its time, also after failing.
    const { limitOf, takeBackResults, sourceHealth, forgetHealth, SOURCES } = await import('../src/sources.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rbsd-times-'));
    fs.writeFileSync(path.join(dir, 'times.json'), JSON.stringify([['libgen', took(900, 50)], ['librivox', took(5000, 20)]]));
    takeBackResults(path.join(dir, 'results.json')); fs.rmSync(dir, { recursive: true });
    sourceHealth.audiobookbay = { status: 'timeout', fails: 5 };
    assert.deepEqual([limitOf('zlibrary', 'ebooks'), limitOf('librivox', 'audiobooks'), limitOf('audiobookbay', 'audiobooks')], [4000, 7500, 10000]);
    delete sourceHealth.audiobookbay; forgetHealth();
    // Its other names are asked when one does not answer, and a page without results is an answer too.
    const real = globalThis.fetch, asked = [], abb = SOURCES.find(s => s.id === 'audiobookbay');
    let body = '<title>AudioBook Bay</title><h3 class="archiveTitle">x</h3><div class="post"><div class="postTitle"><h2><a href="/abss/dawn/">Dawn</a></h2></div></div>';
    globalThis.fetch = async u => { asked.push(new URL(u).host + new URL(u).searchParams.get('s')); if (/\.lu$/.test(new URL(u).host)) throw new Error('refused'); return new Response(body); };
    try {
        assert.equal((await abb.search('DAWN'))[0].detailUrl, 'https://audiobookbay.is/abss/dawn/');
        assert.deepEqual(asked, ['audiobookbay.ludawn', 'audiobookbay.isdawn']);
        body = '<title>AudioBook Bay</title>'; assert.deepEqual(await abb.search('nothing'), []);
        body = 'parked'; await assert.rejects(abb.search('dawn'), /did not answer/);
    } finally { globalThis.fetch = real; }
    console.log('learned waits: ok');
}
// Lectulandia: book cards (search and author pages), the author list a search shows, and the file code in a book page.
{
    const { parseLectulandia, lectulandiaAuthors, lectulandiaFileUrl, fileRequest, RAVE_UA } = await import('../src/sources.js');
    const card = `<article id="post-123264" class="card">
    <a class="card-click-target" tabindex="-1" aria-hidden="true" href="/book/carl-el-mazmorrero/" title="" ></a>
    <img class="cover" src="https://assets.lectulandia.com/b/ab/Matt%20Dinniman/Carl%20el%20Mazmorrero%20(1)/small.jpg" alt="Carl el Mazmorrero" />
    <div class="details"><h2><a class="title" title="Carl el Mazmorrero" href="/book/carl-el-mazmorrero/">
                Carl el Mazmorrero                <span class="paragraph-end"></span></a></h2>
        <div class="subdetail"><a href="/autor/matt-dinniman/" rel="tag">Matt Dinniman</a>        </div>
        <div class="subdetail"><a href="/serie/carl-el-mazmorrero/" rel="tag" title="Carl el Mazmorrero - Libro: 1">Carl el Mazmorrero - 1</a></div>
    </div></article>`;
    const [r] = parseLectulandia('<main>' + card + '</main>');
    assert.deepEqual([r.title, r.author, r.series, r.language, r.format], ['Carl el Mazmorrero', 'Matt Dinniman', 'Carl el Mazmorrero 1', 'es', 'epub']);
    assert.equal(r.pageUrl, 'https://ww3.lectulandia.com/book/carl-el-mazmorrero/');
    assert.equal(r.coverUrl, 'https://assets.lectulandia.com/b/ab/Matt%20Dinniman/Carl%20el%20Mazmorrero%20(1)/small.jpg');
    assert.deepEqual(parseLectulandia('<section class="no-results not-found"></section>'), []);
    assert.deepEqual(lectulandiaAuthors('<div class="taxs"><ul><li><a class="term" href="/autor/matt-dinniman/">Matt Dinniman</a></li></ul></div>'), [['Matt Dinniman', '/autor/matt-dinniman/']]);
    const book = `<div id="downloadContainer"><a rel="nofollow" target="_blank" href="/download.php?t=1&d=c1l2ZjR6U00v&ti=Carl+el+Mazmorrero"><input value="epub" /></a>
        <a rel="nofollow" target="_blank" href="/download.php?t=2&d=ZUJaN0xRb3gv&ti=Carl+el+Mazmorrero"><input value="pdf" /></a></div>`;
    assert.deepEqual(lectulandiaFileUrl(book), { url: 'https://www.antupload.com/file/sYvf4zSM', format: 'epub' }, 'the EPUB first; d is the code in base64');
    assert.deepEqual(lectulandiaFileUrl(book.replace('t=1', 't=9').replace('t=2', 't=2')), { url: 'https://www.antupload.com/file/eBZ7LQox', format: 'pdf' });
    assert.equal(lectulandiaFileUrl('<p>no links</p>'), null);
    assert.equal(lectulandiaFileUrl('<a href="/download.php?t=1&d=Li4vLi4vZXRj">'), null, 'a code that is not one is refused');
    assert.deepEqual(await fileRequest('https://files.example/a.epub'), { url: 'https://files.example/a.epub', headers: {} }, 'other hosts are fetched as they are');
    // Wikisource's EPUB maker shows a bot check to browser User-Agents, so its downloads say who they are.
    assert.equal((await fileRequest('https://ws-export.wmcloud.org/?format=epub&lang=en&page=X')).headers['User-Agent'], RAVE_UA);
    // The antupload session cookie stays with antupload when the file link redirects elsewhere.
    const { redirectInit } = await import('../src/netguard.js');
    const init = { signal: null, headers: { Cookie: 'laravel_session=x', Referer: 'https://www.antupload.com/file/a/', 'User-Agent': 'ua' } };
    assert.equal(redirectInit(init, 'https://www.antupload.com/filed/a/b', 'https://www.antupload.com/other'), init, 'same site: unchanged');
    assert.deepEqual(redirectInit(init, 'https://www.antupload.com/filed/a/b', 'https://cdn.example/f.epub').headers, { referer: 'https://www.antupload.com/file/a/', 'user-agent': 'ua' });
    const ctrl = new AbortController(); ctrl.abort(new Error('Cancelled'));
    await assert.rejects(fileRequest('https://www.antupload.com/file/abcd', ctrl.signal), /abort|Cancelled/i, 'a cancelled download stops before asking antupload');
    console.log('parseLectulandia: ok');
}


// WeLib: result cards, and telling its captcha page from an answer.
{
    const { parseWelib, welibPageState, welibFileUrl, welibWantsLogin } = await import('../src/sources.js');
    const span = (t, up = '') => `<span class="text-gray-800 font-semibold text-sm${up}">${t}</span>`;
    const card = (md5, title, author, meta) => `<div class="block px-2 book-card rounded-lg border"><a href="/md5/${md5}"><img src="https://img.example/c?a=1&amp;md5=${md5}"
        class="w-full" data-title="x" data-author="${author}" /></a><a href="/md5/${md5}"><h2 class="font-semibold">${title}</h2></a>
        <p class=""><span class="text-gray-800 font-semibold text-sm"><span title="4.2 / 5">★</span> 4.2 ( 1,184 )</span></p><div class="mb-1">${meta}</div></div>`;
    const [one, two, ...rest] = parseWelib('<html><div class="book-list">'
        + card('7d765050a3d1c7a281a904e484ba3885', 'Emma &amp; Co', 'Jane Austen', span('epub · PDF', ' uppercase') + span('· English') + span('· 1936') + span('· 0.3 MB'))
        + card('a'.repeat(32), 'Bare', '', span('· 2.0 MB')) + card('not-an-md5', 'Skipped', '', '') + '</div>');
    assert.deepEqual(one, { title: 'Emma & Co', author: 'Jane Austen', year: '1936', format: 'epub', filesize: 3e5, language: 'English', source: 'WeLib',
        downloadUrl: 'https://welib.gl/md5/7d765050a3d1c7a281a904e484ba3885', directUrl: 'https://welib.gl/slow_download/7d765050a3d1c7a281a904e484ba3885/0/0', md5: '7D765050A3D1C7A281A904E484BA3885', coverUrl: 'https://img.example/c?a=1&md5=7d765050a3d1c7a281a904e484ba3885' });
    assert.deepEqual([two.format, two.year, two.language, two.filesize, rest.length], ['', '', '', 2e6, 0]);
    // The picture behind WeLib's own picture server, also one at a LibGen address that is gone.
    const pic = u => parseWelib(card('b'.repeat(32), 'Dawn', '', '').replace(/src="[^"]+"/, `src="https://img.example/covers/proxy?url=${encodeURIComponent(u)}&amp;key=k"`))[0].coverUrl;
    assert.deepEqual([pic('https://pics.example//covers299/a.jpg'), pic('https://libgen.is/fictioncovers/3063000/' + 'c'.repeat(32) + '-g.jpg'), pic('javascript:1')], ['https://pics.example//covers299/a.jpg', 'https://libgen.li/fictioncovers/3063000/' + 'c'.repeat(32) + '.jpg', '']);
    assert.equal(welibPageState('<form method="POST" id="captcha-form">'), 'captcha');
    assert.equal(welibPageState('<title>dune - Search - WeLib</title>'), 'solved');
    assert.equal(welibPageState('<title>Redirecting...</title>'), 'loading');
    assert.equal(welibFileUrl('<a href="/x">no</a><p><a href="https://files.example/a~/b.epub?k=1&amp;z=2" class="js-partner-download-link">Download</a>'), 'https://files.example/a~/b.epub?k=1&z=2');
    assert.equal(welibFileUrl('<p>Please wait 26 seconds</p>'), '', 'no link while the timer runs');
    assert.equal(welibFileUrl('<a class="js-partner-download-link" href="javascript:x">'), '');
    assert.ok(welibWantsLogin('<h2>Login required for download</h2>') && !welibWantsLogin('<p>Please wait 26 seconds</p>'));
    console.log('parseWelib: ok');
}

// Randombook: its JSON answer, and the MD5 hidden among a book's links.
{
    const { parseRandombook, randombookMd5 } = await import('../src/sources.js');
    const book = { id: '4590450', title: 'Pride &amp; Prejudice', author: ['Austen, Jane '], year: 2010, language: 'eng', fileExtension: 'EPUB', fileSize: 412955 };
    const rs = parseRandombook(JSON.stringify({ result: { books: [book, { ...book, id: '2', author: [''], year: null, language: 'ger' }, { ...book, id: '../x' }] } }), 'https://libgen.pw');
    assert.deepEqual(rs[0], { title: 'Pride & Prejudice', author: 'Austen, Jane', year: '2010', format: 'epub', filesize: 412955, language: 'English', source: 'Randombook',
        downloadUrl: 'https://libgen.pw/book/4590450', directUrl: 'https://libgen.download/api/download?id=4590450', coverUrl: '' });
    assert.deepEqual([rs.length, rs[1].author, rs[1].year, rs[1].language], [2, '', '', 'German']);
    assert.deepEqual(parseRandombook('{"result":["collection_type_is_unknown"],"isError":true}', 'x'), []);
    assert.equal(randombookMd5(['https://a.example?l=x', 'https://annas-archive.gl/md5/' + 'ab'.repeat(16)]), 'AB'.repeat(16));
    assert.equal(randombookMd5(undefined), '');
    console.log('parseRandombook: ok');
}

// What each library says about its files, and a book that comes without its author.
{
    const { parseAbbSearchHtml, parseFadedPage, parsePlanetEbook, parseLit2Go, readDetails, nameBook, postText } = await import('../src/sources.js');
    const post = (t, info) => `<div class="post"><div class="postTitle"><h2><a href="/abss/x/" rel="bookmark">${t}</a></h2></div><div class="postInfo">Language: English<span>Keywords</span></div><div class="postContent"><p>Posted: 1 May 2026<br />${info}</p></div></div>`;
    const span = x => `<span style='color:#a00;'>${x}</span>`;
    const abb = parseAbbSearchHtml(post('Dawn - Ann Example', `Format: ${span('M4B')} / Bitrate: ${span('128 Kbps')}<br />File Size: ${span('1.26')} GBs`) + post('Reup *** Dusk', `Format: ${span('MP3')} / Bitrate: ${span('?')}<br />File Size: ${span('228.5')} MBs`) + post('Noon', ''), 'https://abb.example');
    assert.deepEqual(abb.map(r => [r.format, r.bitrate, r.filesize]), [['m4b', '128 kbps', 1.26e9], ['mp3', '', 228.5e6], ['', '', 0]]);

    assert.equal(abb[1].title, 'Dusk');
    assert.equal(postText('<div>x</div><div class="content" style="a">Dawn by <b>Ann Example</b><br />Requirements: .MP3 reader, 95.5 MB<br>Overview: x</div>'), 'Dawn by Ann Example\nRequirements: .MP3 reader, 95.5 MB\nOverview: x');

    const faded = parseFadedPage({ rows: [{ pid: '20990101', title: 'Dawn (Quiet Years #2)', first_publication: 1931, lang: 'en', cover: 'books/20990101/images/cover.jpg', authors: [{ type: 'author', realname: 'Example, Ann' }, { type: 'illustrator', realname: 'Sample, Bo' }] }, { pid: '../x', title: 'Bad' }] });
    assert.deepEqual(faded.map(r => [r.author, r.year, r.directUrl]), [['Example, Ann', '1931', 'https://www.fadedpage.com/link.php?file=20990101.epub']]);

    const planet = [{ link: 'https://www.planetebook.com/dawn/', title: { rendered: 'Dawn' }, content: { rendered: '<style>x</style><p>Dawn</p><p>Ann Example , 1883</p><a href="/free-ebooks/dawn.epub">ePUB</a>' } }, { link: 'x', title: { rendered: 'Dusk' }, content: { rendered: 'a page about dawn' } }];
    assert.deepEqual(parsePlanetEbook(planet, 'the dawn').map(r => [r.title, r.author, r.year, r.directUrl]), [['Dawn', 'Ann Example', '1883', 'https://www.planetebook.com/free-ebooks/dawn.epub']]);
    assert.equal(parsePlanetEbook(planet, 'noon').length, 0);

    const lit = parseLit2Go('<figure> <a href="#"><img data-src="https://etc.usf.edu/lit2go/static/1.png"></a> <figcaption class="title"> <a href="https://etc.usf.edu/lit2go/1/dawn/">Dawn</a> </figcaption> <figcaption class="author"> by <a href="#">Ann Example</a> </figcaption></figure><figure>nothing</figure>');
    assert.deepEqual(lit.map(r => [r.title, r.author, r.pageUrl]), [['Dawn', 'Ann Example', 'https://etc.usf.edu/lit2go/1/dawn/']]);
    assert.deepEqual([readDetails('<i></i> Páginas: 412</div> Publicado en: 1965</div>'), readDetails('📖 787 páginas aprox.', { year: '1' }), readDetails('nothing')], [{ pages: '412', year: '1965' }, { pages: '787' }, {}]);

    const named = async (b, o) => { await nameBook(b, o); return [b.title, b.author || '']; };
    assert.deepEqual(await named({ title: 'Dawn: A Quiet Year - Ann Example', source: 'AudiobookBay' }), ['Dawn: A Quiet Year', 'Ann Example']);
    assert.deepEqual(await named({ title: 'Ann Example - Dawn', source: 'AudiobookBay' }, { author: 'Ann Example' }), ['Dawn', 'Ann Example'], 'the page names the author');
    assert.deepEqual(await named({ title: 'Ann Example - Bo Sample', source: 'Elsewhere' }), ['Ann Example - Bo Sample', ''], 'nobody to ask: left alone');
    assert.deepEqual(await named({ title: 'Dawn - Ann Example', author: 'Bo Sample' }), ['Dawn - Ann Example', 'Bo Sample']);
    // Nobody names the author: the other libraries do, when enough of them agree.
    const lib = (...l) => async () => l.map(([title, author, source]) => ({ title, author, source })), prince = 'Quiet Prince (Narrated by Cy Other)';
    const agree = [['Quiet Prince', 'Ann Example', 'A'], ['The Quiet-Prince (2005)', 'Ann Example', 'B'], ['Quiet Prince', 'Ann Example, Bo Sample', 'B'], ['Quiet Prince: A Guide', 'Di Else', 'A']];
    const found = { title: prince, source: 'Elsewhere' };
    await nameBook(found, { find: lib(...agree) });
    assert.deepEqual([found.title, found.author, found.narrator], ['Quiet Prince', 'Ann Example', 'Cy Other']);
    assert.deepEqual(await named({ title: prince }, { find: lib(...agree.slice(0, 2)) }), ['Quiet Prince', ''], 'two are too few');
    assert.deepEqual(await named({ title: prince }, { find: lib(...agree, ['Quiet Prince', 'Di Else', 'C']) }), ['Quiet Prince', ''], 'they do not agree');
    assert.deepEqual(await named({ title: prince }, { find: lib(...agree.map(([t, a]) => [t, a, 'A'])) }), ['Quiet Prince', ''], 'one library alone');
    assert.deepEqual(await named({ title: prince }, { find: async () => { throw new Error('down'); } }), ['Quiet Prince', '']);
    // A line on which nothing answers holds a book up for ten seconds at most (here a twentieth), and what did answer counts.
    const { SOURCES } = await import('../src/sources.js'), all = SOURCES.splice(0), real = globalThis.setTimeout, says = source => async () => [1, 2].map(n => ({ title: 'Quiet Prince', author: 'Ann Example', source, year: String(2000 + n), format: n > 1 ? 'pdf' : 'epub' }));
    globalThis.setTimeout = (f, ms, ...a) => real(f, ms > 2000 ? ms / 20 : ms, ...a);
    const made = (id, search) => SOURCES.push({ id, name: id, source: id, kinds: ['ebooks'], search }), t = Date.now();
    made('silent', () => new Promise(() => {}));
    assert.deepEqual(await named({ title: prince }, { find: true }), ['Quiet Prince', '']);
    assert.ok(Date.now() - t < 1000, `held up for ${Date.now() - t} ms`);
    made('one', says('one')); made('two', says('two'));
    assert.deepEqual(await named({ title: prince }, { find: true }), ['Quiet Prince', 'Ann Example']);
    globalThis.setTimeout = real; SOURCES.splice(0, 9, ...all);
    console.log('details and names: ok');
}

// Covers and details from each library itself, and files that are no longer there.
{
    const { parsePlanetEbook, parseWikisourcePages, readLibgenRecord, readDetails, postCover, readRapidgator, isAudiobook, wantsMore, archivePeople } = await import('../src/sources.js');
    const img = (w, f) => `<img decoding="async" width="${w}" height="424" src="https://www.planetebook.com/wp-content/uploads/${f}" alt>`;
    const [planet] = parsePlanetEbook([{ link: 'https://www.planetebook.com/dawn/', title: { rendered: 'Dawn' }, content: { rendered: `<img src="/x/text.png" width="120">${img(350, 'dawn.png')}${img(240, 'other.jpg')}<p>Dawn</p><a href="/free-ebooks/dawn.epub">ePUB</a>` } }], 'dawn');
    assert.equal(planet.coverUrl, 'https://www.planetebook.com/wp-content/uploads/dawn.png');

    const wiki = pageimage => parseWikisourcePages([{ title: 'Dawn', pageimage, thumbnail: { source: 'https://wiki.example/x.jpg' }, revisions: [{ slots: { main: { content: '{{header | title = Dawn | author = Ann Example}}' } } }] }])[0].coverUrl;
    assert.deepEqual([wiki('Dawn_title_1911.jpg'), wiki('Dawn_map.png')], ['https://wiki.example/x.jpg', ''], 'a drawing from the text is no cover');

    const record = '<td rowspan=2><a href="/fictioncovers/1/a.jpg"><img src="/fictioncovers/1/a.jpg" width=300></a></td><td>Title: Dawn<br> Series: Quiet Years 2<br> Author(s): Example, Ann ; Sample, Bo <br> Publisher: Press<br> Year: 2008;1985<br> Pages: 310<br> ISBN: 1<br></td>';
    assert.deepEqual(readLibgenRecord(record, 'https://lib.example'), { coverUrl: 'https://lib.example/fictioncovers/1/a.jpg', series: 'Quiet Years 2', author: 'Example, Ann; Sample, Bo', year: '2008', pages: '310' });
    assert.deepEqual(readLibgenRecord(record, 'https://lib.example', { coverUrl: 'x', series: 'x', author: 'x', year: 'x', pages: 'x' }), {}, 'what the search said stays');
    assert.deepEqual(readLibgenRecord('<p>busy</p>', 'https://lib.example'), {});
    assert.equal(wantsMore({ source: 'Randombook' }), 'show');

    assert.deepEqual(readDetails('<li> <strong>Year Published:</strong> 1892 </li>'), { year: '1892' });
    assert.equal(postCover('<img src="https://x.example/before.png"><div class="content" style="a"><img src="https://forum.mobilism.org/images/smilies/a.gif"> <img src="https://pics.example/a.jpg?a=1&amp;b=2">'), 'https://pics.example/a.jpg?a=1&b=2');

    const said = (status, html, cookie, to) => { const h = new Headers(to ? { location: to } : {}); h.append('set-cookie', 'lang=en; path=/'); if (cookie) h.append('set-cookie', cookie); return readRapidgator(status, h, html); };
    const live = said(200, '<div>Downloading: Dawn.m4b</div> File size: <strong>742.2 MB</strong>');
    assert.deepEqual([live.gone, Math.round(live.filesize / 1e6) > 700], [undefined, true]);
    assert.deepEqual(said(302, '', 'fnf=1; path=/', 'https://rapidgator.net/article/premium'), { gone: true });
    for (const x of [said(302, '', '', 'https://rapidgator.net/article/premium'), said(302, '', 'fnf=1', 'https://rapidgator.net/login'), said(503, 'busy'), said(200, '<title>Just a moment...</title>')]) assert.deepEqual(x, {}, 'anything else is no reason to hide a book');

    assert.equal(archivePeople(['Austen, Jane, 1775-1817', 'Thomson, Hugh, 1860-1920, ill', 'R. & R. Clark, Ltd. (1896) bkp CU-BANC']), 'Austen, Jane');
    assert.equal(archivePeople(['Love, Clyde E. (Clyde Elton), b. 1882', 'Rainville, Earl David, 1907-', 'Doyle, Arthur Conan, Sir, 1859-1930, author']), 'Love, Clyde E. (Clyde Elton); Rainville, Earl David; Doyle, Arthur Conan, Sir');
    assert.equal(archivePeople(['Paget, Sidney, 1861-1908, ill. ill']), 'Paget, Sidney, ill. ill', 'nobody else to name');
    assert.deepEqual(readDetails('Más libros de Ann Example&nbsp;»', { author: 'Varios autores' }), { author: 'Ann Example' });
    const audio = [['Dawn (Audiobook)', ['folksoundomy_audiobooks']], ['Dawn S10E02', ['opensource_audio']], ['Book Review: Dawn', ['opensource_audio']], ['Dawn Podcast', ['opensource_audio']], ['A Review of the Year', ['librivoxaudio']], ['Previewing Dawn, read by the author', []]];
    assert.deepEqual(audio.map(([title, collection]) => isAudiobook({ title, collection })), [true, false, false, false, true, true]);
    console.log('covers, details and gone files: ok');
}

// A whole streamed search against made-up libraries: one answers, some only know the title, two are down, one shows a check.
{
    const real = globalThis.fetch, asked = [];
    const json = x => new Response(JSON.stringify(x));
    const rows = ['epub', 'mobi', 'pdf'].map((x, i) => ({ id: String(i), title: 'Dawn', author: ['Example, Ann'], year: 1900, language: 'eng', fileExtension: x, fileSize: 1e6 }));
    let known, early = false;
    const retried = new Promise(ok => { known = ok; });
    globalThis.fetch = async (url, init = {}) => {
        const u = new URL(String(url)), body = String(init.body || '');
        asked.push(u.host + ' ' + decodeURIComponent((u.search + body).replace(/\+/g, ' ')));
        if (u.pathname === '/api/search/by-params') return json({ result: { books: rows } });
        if (u.host === 'www.fadedpage.com') {
            if (body !== 'title=dawn') return json({ rows: [] });
            known();
            return json({ rows: [{ pid: '20990101', title: 'Dawn', lang: 'en', authors: [{ type: 'author', realname: 'Example, Ann' }] }] });
        }
        // Slow, but the libraries that only know the title are asked again before it answers.
        if (u.host === 'www.planetebook.com' && !/search=dawn(&|$)/.test(u.search)) { early = await Promise.race([retried.then(() => true), new Promise(ok => setTimeout(ok, 1500, false))]); return json([]); }
        if (u.host === 'archive.org') return new Response('', { status: 503 });
        if (/libgen/.test(u.host)) throw new Error('refused');
        if (u.host === 'royallib.com') return new Response('<title>Check</title><noscript>Please enable JavaScript to get a CAPTCHA challenge</noscript>');
        return new Response('', { status: 404 });
    };
    const search = async extra => (await (await worker.fetch(new Request('http://x/search/all?q=dawn+ann+example&sources=libgen,archive,fadedpage,gutenberg,randombook,planetebook,royallib' + extra))).text()).trim().split('\n').map(l => JSON.parse(l));
    const events = await search('&stream=1'), done = Object.fromEntries(events.filter(e => e.done).map(e => [e.done, e.status])), last = events.at(-1).final;
    globalThis.fetch = real;
    assert.deepEqual([done.libgen, done.archive, done.royallib, done.fadedpage, done.gutenberg], ['error', 'error', 'error', 'ok', 'ok'], 'a library that is down is not one with nothing');
    assert.ok(early, 'the title alone is asked for as soon as three results agree on it');
    assert.ok(!asked.some(a => /^archive\.org|libgen.*(req|q)=dawn(&|$)/.test(a) && !/example/.test(a)), 'and not from those that are down');
    assert.deepEqual(last.results.map(r => [r.title, r.author]), Array(4).fill(['Dawn', 'Ann Example']));
    // The same search again: the same results in the same order, with what /resolve found out since.
    getResult(last.results[0].id).pages = '99';
    for (const extra of ['&stream=1', '']) {
        const [again] = await search(extra);
        assert.deepEqual(again.results.map(r => r.id), last.results.map(r => r.id), 'repeated' + extra);
        assert.equal(again.results[0].pages, '99', 'what was found since' + extra);
    }
    console.log('streamed search: ok');
}

// LibGen: the series apart from the title, the edition in brackets, and rows with a blank picture instead of a cover.
{
    const { parseLibgen } = await import('../src/sources.js');
    const row = (n, title, pages, img = `/covers/0/${n}-s.jpg`) => `<tr><td><a href="edition.php?id=${n}"><img src="${img}"></a></td><td>${title} <nobr><span>b</span></nobr></td><td>Example, Ann</td><td>Press</td><td>1901</td><td>English</td><td>${pages}</td><td>1 MB</td><td>epub</td><td><a href="/ads.php?md5=${String(n).repeat(32)}">x</a></td></tr>`;
    const a = (t, i = '') => `<a data-x="1" href="edition.php?id=7">${t} <i>${i}</i></a>`;
    const rs = parseLibgen(`<table id="tablelibgen"><tr><th>Title</th></tr>${row(1, '<b>Quiet Years 02</b><br>' + a('Dawn', '1st ed'), '276 / 276')}${row(2, a('Dusk', 'pb') + '<br><a href="edition.php?id=7"><i><font color="green"> 9780547928227</font></a></i>', '0 / liii, 418 pages', '/img/blank.png')}${row(3, '<b><a href="series.php?id=1">Comic </a>' + a('', '#133 1956-jul') + '</b><br>' + a('Noon'), '0')}${row(4, '<b><a href="series.php?id=1">Magazine </a>' + a('', '2015-2 vol. 312') + '</b>', '9')}</table>`, 'https://libgen.example');
    assert.deepEqual(rs.map(r => [r.title, r.series, r.pages, r.coverUrl, r.isbn]), [
        ['Dawn (1st ed)', 'Quiet Years 02', '276', 'https://libgen.example/covers/0/1-s.jpg', ''], ['Dusk', '', '418', '', '9780547928227'],
        ['Comic #133 1956-jul · Noon', '', '', 'https://libgen.example/covers/0/3-s.jpg', ''], ['Magazine 2015-2 vol. 312', '', '9', 'https://libgen.example/covers/0/4-s.jpg', '']]);
    const crowd = (join, n) => parseLibgen('<table id="tablelibgen"><tr><th>Title</th></tr>' + row(5, a('Noon'), '9').replace('Example, Ann', Array(n).fill('Example, Ann').join(join)) + '</table>', 'https://libgen.example')[0].author;
    assert.deepEqual([crowd('; ', 2), crowd('; ', 12), crowd(' & ', 12)], ['Example, Ann; Example, Ann', Array(7).fill('Example, Ann').join('; '), Array(6).fill('Example, Ann').join(' & ')]);
    console.log('parseLibgen: ok');
}

// RoyalLib's results page and AudiobooksBee's posts.
{
    const { parseRoyalLib, parseAudiobooksBee, parseAbbSearchHtml } = await import('../src/sources.js');
    const li = (id, title, author) => `<li><a class="pp-btitle" href="//royallib.com/book/x/b${id}.html" data-rl-id="${id}">${title}</a> <span class="pp-bauthor"><a href="#">${author}</a></span></li>`;
    assert.deepEqual(parseRoyalLib(`<div id="pp-books"><ul>${li(1, 'Dawn', 'Example Ann')}${li(2, 'Идиот', 'Достоевский Федор Михайлович')}${li(3, 'Le Petit Prince', 'de Saint-Exupéry Antoine')}</ul></div>`).map(r => [r.title, r.author, r.language, r.downloadUrl]), [
        ['Dawn', 'Ann Example', '', 'https://royallib.com/book/x/b1.html'], ['Идиот', 'Федор Михайлович Достоевский', 'ru', 'https://royallib.com/book/x/b2.html'], ['Le Petit Prince', 'Antoine de Saint-Exupéry', '', 'https://royallib.com/book/x/b3.html']]);
    assert.deepEqual(parseRoyalLib('<p>nothing</p>'), []);
    const post = (title, text = '', file = 'https://rg.to/file/a1/Dawn.m4b.html') => ({ title: { rendered: title }, link: 'https://bee.example/a/', content: { rendered: `<p>${text}</p><a href="https://bee.example/other/">x</a><a href="${file}">Download</a>` }, _embedded: { 'wp:featuredmedia': [{ source_url: 'https://bee.example/a.webp' }] } });
    const bee = parseAudiobooksBee([post('Dawn By Ann Example', 'Narrated by: Cy Example<br />Series: Quiet Years, Book 2<br />Length: 8 hrs and 25 mins<br />Release date: 10-03-23'), post('Dusk | Bo Example Audiobook Download'), post('Noon By Ann Example (Read By Cy Example)', 'Release date: 01-01-98'),
        post('Night AudioBook Free Download', 'Night AudioBook Free Download</p><p>Written by: Ann Example, Bo Example</p><p>Narrated by: Cy Example'), post('Dawn By Ann Example Link Updated'), post('Never By Ann Example', '', 'https://bee.example/join/')]);
    assert.deepEqual(bee.map(r => [r.title, r.author, r.narrator, r.length, r.year]), [['Dawn', 'Ann Example', 'Cy Example', '8 h 25 min', '2023'], ['Dusk', 'Bo Example', '', '', ''], ['Noon', 'Ann Example', 'Cy Example', '', '1998'],
        ['Night', 'Ann Example, Bo Example', 'Cy Example', '', ''], ['Dawn', 'Ann Example', '', '', '']], 'a post without a file is no result');
    assert.deepEqual([bee[0].downloadUrl, bee[0].format, bee[0].coverUrl, bee[0].series], ['https://rg.to/file/a1/Dawn.m4b.html', 'm4b', 'https://bee.example/a.webp', 'Quiet Years, Book 2']);
    const abb = rate => parseAbbSearchHtml(`<div class="post"><div class="postTitle"><h2><a href="/abss/x/" rel="bookmark">Dawn</a></h2></div><div class="postContent"><p>Format: <span>MP3</span> / Bitrate: <span>${rate}</span></p></div></div>`)[0].bitrate;
    assert.deepEqual(['Mixed', '64 Kbps', '1411 kbps', '44.1 kHz', '62.8 kbps'].map(abb), ['', '64 kbps', '1411 kbps', '', '62 kbps']);
    console.log('RoyalLib, AudiobooksBee: ok');
}

// A detail page's address comes from the site: nothing on this network is asked.
{
    const { getPublic } = await import('../src/sources.js'); let asked = 0;
    const local = http.createServer((q, a) => { asked++; a.end('x'); }); await new Promise(ok => local.listen(0, '127.0.0.1', ok));
    await assert.rejects(getPublic(`http://127.0.0.1:${local.address().port}/`, 3000)); assert.equal(asked, 0); local.close();
}
// Z-Library plants a made-up book named after the search in every answer.
{
    const { parseZlibCards } = await import('../src/sources.js');
    const card = (title, author, publisher) => `<z-bookcard id="1" href="/book/a/b.html" download="/dl/a" deleted="0" publisher="${publisher}" language="english" year="2001" extension="pdf" filesize="7.75 MB"><img data-src=""><div slot="title">${title}</div><div slot="author">${author}</div></z-bookcard>`;
    assert.deepEqual(parseZlibCards(card('night trains', 'night trains', 'night trains') + card('Night Trains', 'Ann Example', 'Example Press') + card('Ann Example', 'Ann Example', 'Example Press'), 'https://z.example').map(r => r.title), ['Night Trains', 'Ann Example']);
}

// A library that found nothing is asked again the way the others spell it, and an ISBN goes out without its hyphens.
{
    const { SOURCES } = await import('../src/sources.js'), asked = [];
    const book = (title, source) => ({ title, author: 'Ann Example', source, language: 'en', format: 'epub', downloadUrl: 'https://' + source + '.example/' + title, directUrl: 'https://' + source + '.example/' + title });
    SOURCES.push({ id: 'aaa', source: 'aaa', kinds: ['ebooks'], search: async () => [...'abcdef'].map(x => book('Quiet Garden ' + x, 'aaa')) }, { id: 'bbb', source: 'bbb', kinds: ['ebooks'], search: async q => { asked.push(q); return q === 'quiet garden' ? [book('Quiet Garden', 'bbb')] : []; } });
    const search = async q => (await (await worker.fetch(new Request('http://x/search/all?mode=ebooks&sources=aaa,bbb&q=' + encodeURIComponent(q)))).json()).results;
    assert.equal((await search('quiet gardan'))[0].source, 'bbb'); await search('quiet garden f'); await search('978-0-547-92822-7');
    assert.deepEqual(asked, ['quiet gardan', 'quiet garden', 'quiet garden f', '9780547928227']);
    SOURCES.splice(-2);
}

// What an answer is remembered for: the same words, kind and choices. One the page asked for has no links yet: they are looked up for the API.
{
    const { SOURCES, forgetHealth } = await import('../src/sources.js'), had = SOURCES.splice(0); let asked = 0;
    forgetHealth();
    keptAnswers.clear();
    const lib = (id, kinds) => SOURCES.push({ id, source: 'Library Genesis', kinds, search: async q => { asked++; return [{ title: q.slice(-9), author: 'Ann Example', source: 'Library Genesis', language: 'en', format: 'epub', downloadUrl: 'https://a.example/' + asked }]; }, resolve: async l => l.forEach(r => { r.directUrl = r.downloadUrl + '.epub'; }), resolveOne: async r => { r.directUrl = r.downloadUrl + '.epub'; } });
    lib('libgen', ['ebooks']); lib('audiobookbay', ['audiobooks']);
    const ask = async u => { const t = await (await worker.fetch(new Request('http://x/search/all?q=' + u))).text(); const o = JSON.parse(t.trim().split('\n').at(-1)); return [(o.final || o).results.length, asked]; };
    const long = 'quiet '.repeat(40);
    assert.deepEqual([await ask('dawn&stream=1'), await ask('DAWN&stream=1'), await ask('dawn&links=direct'), await ask('dawn'), await ask('dusk'), await ask('dusk&stream=1'), await ask('dawn&mode=audiobooks'), await ask('dawn&lang=fr'), await ask(long + 'one'), await ask(long + 'two')],
        [[1, 1], [1, 1], [1, 1], [1, 1], [1, 2], [1, 2], [1, 3], [0, 4], [1, 5], [1, 6]]);
    assert.ok([...keptAnswers.values()].every(a => a.until > Date.now() + 590e3), 'ten minutes, audiobooks too');
    forgetHealth(); SOURCES.splice(0, SOURCES.length, ...had);
}

// What counts as a match, and what comes first.
{
    const { titleWordsOf, spelled } = await import('../src/sources.js');
    const r = (title, author, more) => ({ title, author, source: 'Test', language: 'en', format: 'epub', directUrl: 'https://files.example/' + Math.random(), ...more });
    const rank = (rows, q, mode = 'ebooks') => mergeAndRank(rows, q, mode).map(x => x.title + (x.loose ? ' ~' : ''));
    // One letter off still finds the book, a little behind the right spelling. Short words and numbers have to be right.
    assert.deepEqual([relevance({ title: 'The Hobbit' }, 'hobit'), relevance({ title: 'Dune' }, 'dume'), relevance({ title: 'Emma 19845' }, '19846'), relevance({ title: 'Trees', author: 'Terri Sample' }, 'terry example')], [0.9, 0, 0, 0]);
    assert.deepEqual(rank([r('Mdidlemarch', 'George Eliot'), r('Middlemarch', 'George Eliot')], 'middlemarch'), ['Middlemarch', 'Mdidlemarch']);
    // Most results spell it another way than the search: theirs counts. Not when nearly all have it as typed, nor for a plural.
    const many = (n, t) => Array.from({ length: n }, (_, i) => r(t + ' ' + 'abcdefgh'[i], 'Ann Example'));
    assert.deepEqual([spelled('harry poter', many(6, 'Harry Potter')), spelled('harry poter', [...many(6, 'Harry Potter'), ...many(8, 'Harry Poter')]), spelled('harry poter', [...many(6, 'Harry Potter'), ...many(8, 'Harry Poter'), ...many(8, 'Harry Poter')]), spelled('dragons', many(8, 'Dragon'))], ['harry potter', 'harry potter', 'harry poter', 'dragons']);
    assert.equal(rank([r('Harry Poter si', 'Ann Example'), ...many(6, 'Harry Potter')], 'harry poter')[0].slice(0, 12), 'Harry Potter');
    // Nothing like the search: the closest are shown, and marked so the page need not call one the best match.
    assert.deepEqual(rank([r('Garden Birds', 'Bo Example'), r('City Birds', 'Bo Example')], 'kitchen confidential', 'audiobooks').filter(t => t.endsWith(' ~')).length, 2);
    assert.deepEqual(rank([r('Kitchen Confidential', 'Ann Example'), r('Garden Birds', 'Bo Example')], 'kitchen confidential'), ['Kitchen Confidential']);
    // A file named after somebody's search is no book by that name.
    assert.deepEqual(rank([r('tolkein hobit', 'tolkein hobit'), r('Hobit', 'J.R.R. Tolkien')], 'tolkein hobit'), ['Hobit', 'Tolkein Hobit ~']);
    assert.deepEqual(rank([r('9780547928227', ''), r('The Hobbit', 'J.R.R. Tolkien')], '9780547928227'), ['The Hobbit', '9780547928227 ~']);
    // A search for a writer brings their books first, then the ones about them.
    assert.deepEqual(rank([r('Jane Austen', 'Bo Example'), r('Emma', 'Jane Austen'), r('Persuasion', 'Jane Austen'), r('Lady Susan', 'Jane Austen')], 'jane austen').at(-1), 'Jane Austen');
    // Somebody whose name only holds the writer's, and a book of that name by another than nearly all others say, come last.
    const kings = [r('Birds', 'Ann Example Brown'), r('Dawn', 'Ann Example'), r('Dusk', 'Ann Example'), r('Noon', 'Ann Example')];
    assert.equal(rank(kings, 'ann example').at(-1), 'Birds');
    assert.equal(rank([...[1, 2, 3].map(i => r('Class ' + i, 'Physics Example')), r('Physics', 'Ann Example')], 'physics')[0], 'Physics', 'a subject, no writer');
    assert.equal(mergeAndRank([r('Dawn', 'Bo Sample'), ...[1, 2, 3].map(i => r('Dawn', 'Ann Example', { language: 'fr', format: ['epub', 'mobi', 'pdf'][i - 1] }))], 'dawn', 'ebooks').at(-1).author, 'Bo Sample');
    // Titles are the same with or without their article and small words.
    assert.deepEqual(rank([r('Murder on the Orient Express Companion Tales', 'Bo Example'), r('Murder on the Orient Express', 'Agatha Christie')], 'murder orient express')[0], 'Murder on the Orient Express');
    // "ender" is part of the title, whatever one mixed-up record says.
    const games = [r("Ender's Game", 'Orson Scott Card'), r("Ender's Game", 'Orson Scott Card'), r('Ender', "Ender's Game")];
    assert.equal(titleWordsOf("ender's game", games), '');
    assert.equal(titleWordsOf('dawn ann example', [r('Dawn', 'Ann Example'), r('Dawn', 'Ann Example')], 3), '', 'not enough of them yet');
    // Advanced search: any way of writing a language, and a zip of MP3s is MP3.
    const pick = (o, x) => mergeAndRank([r('Dawn', 'Ann Example', x)], 'dawn', 'audiobooks', { formats: [], sources: [], yearFrom: 0, yearTo: 0, ...o }).length;
    assert.deepEqual([pick({ lang: 'ca' }, { language: 'Catalan' }), pick({ lang: 'swedish' }, { language: 'sv' }), pick({ lang: 'ca' }, { language: 'Spanish' })], [1, 1, 0]);
    assert.deepEqual([pick({ formats: ['mp3'] }, { holds: 'mp3', format: 'zip' }), pick({ formats: ['mp3'] }, { format: 'zip' }), pick({ formats: ['mp3'] }, { format: 'm4b' })], [1, 0, 0]);
    // The same title in another language is another book.
    assert.equal(mergeAndRank([r('Dune', 'Ann Example'), r('Dune', 'Ann Example', { language: 'fr' }), r('Dune', 'Ann Example')], 'dune', 'ebooks').length, 2);
    // A library that failed or took long a moment ago is not waited for.
    // A library that keeps failing rests, longer each time, but not when nothing answered at all.
    const { noteFailures } = await import('../src/sources.js');
    const h = { a: { status: 'ok' }, b: { status: 'error', at: 0 }, c: { status: 'unavailable' } };
    for (let i = 0; i < 2; i++) noteFailures(['a', 'b', 'c'], h, 1000);
    assert.deepEqual([h.b.fails, h.b.until], [2, undefined]);
    noteFailures(['a', 'b', 'c'], h, 1000); assert.equal(h.b.until, 1000 + 600e3);
    for (let i = 0; i < 9; i++) noteFailures(['a', 'b', 'c'], h, 1000);
    assert.equal(h.b.until, 1000 + 6 * 3600e3); assert.equal(h.c.fails, undefined, 'one that waits for a person does not rest');
    const down = { a: { status: 'error' }, b: { status: 'timeout' } }; for (let i = 0; i < 5; i++) noteFailures(['a', 'b'], down, 1000);
    assert.equal(down.a.fails, undefined, 'the connection of the server itself');
    const { wasSlow } = await import('../src/sources.js');
    assert.deepEqual([undefined, { status: 'ok', ms: 900, at: 1e6 }, { status: 'ok', ms: 9000, at: 1e6 }, { status: 'error', ms: 90, at: 1e6 }, { status: 'error', ms: 90, at: 1e6 - 11 * 60e3 }].map(h => wasSlow(h, 1e6)), [false, false, true, true, false]);
    console.log('ranking: ok');
}

{   // LibGen's covers: asked for as from its own site, and from the next mirror when one sends an empty picture.
    const { fetchCover } = await import('../src/sources.js'), was = globalThis.fetch, asked = [];
    globalThis.fetch = async (u, init) => { const { pathname } = new URL(u); asked.push(new Headers(init.headers).get('referer')); return pathname.endsWith('none.jpg') ? new Response('', { status: 404 }) : new Response(new Uint8Array(asked.length === 1 ? 0 : 9), { headers: { 'content-type': 'image/jpeg' } }); };
    try {
        assert.equal((await fetchCover('https://libgen.gl/covers/1/a.jpg', 1e6)).buf.length, 9);
        assert.deepEqual(asked, ['https://libgen.gl/', 'https://libgen.gl/']);
        assert.equal(await fetchCover('https://libgen.gl/covers/1/none.jpg', 1e6), null);
        globalThis.fetch = async () => { throw new Error('slow'); };
        await assert.rejects(fetchCover('https://libgen.gl/covers/1/a.jpg', 1e6));
    } finally { globalThis.fetch = was; }
    console.log('covers: ok');
}

{   // The open libraries, each in its own shape (invented books).
    const { parseGreyMap, parseGreyBook, parseGutenbergAu, parseWolne, parseOpds, parseLiber, parseAdamastor, parseLittbank, parseThoth, parseStorynory, readDetails } = await import('../src/sources.js');
    const brief = r => r && [r.title, r.author, r.year, r.format, r.language].join(' | ');

    // A year only the text about the book gives, and not another book's.
    const pg = (text, title = 'A Quiet Year; or, Home', source = 'Project Gutenberg') => readDetails(`<style>x{}</style><p>${text}</p>`, { title, source }).year;
    assert.deepEqual([pg('"A Quiet Year; Or, Home" by <a>Ann Example</a> is a Gothic novel published in 1818. More.'), pg('A Quiet Year is a novel published in two parts in 1605 and 1615.'), pg('A Quiet Year is a play. The Long River was published in 1901.'),
        pg('A Quiet Year was published in 1901.', undefined, 'Lectulandia'), readDetails('<a href="https://x.example/category/anos/2024/" class="ast-button ast-badge-tax">2024</a>').year], ['1818', '1605', undefined, undefined, '2024']);

    // Global Grey: a page and its text in either order, the exact name first, else the nearest one left.
    const loc = p => `<url><loc>https://www.globalgreyebooks.com/${p}</loc></url>`;
    const map = parseGreyMap([loc('about.html'), loc('online-ebooks/ann-example_quiet-year_complete-text.html'), loc('quiet-year-ebook.html'), loc('book-page/examples-tales-the-long-river-ebook.html'), loc('online-books-2/bo-sample_long-river_complete-text.html')].join(''));
    assert.deepEqual(map.map(b => [b.title, b.author, b.pageUrl.slice(33)]), [['quiet year', 'ann example quiet year', 'quiet-year-ebook.html'], ['examples tales the long river', 'bo sample long river', 'book-page/examples-tales-the-long-river-ebook.html']]);
    const grey = parseGreyBook(`<h1 class="book-title"> A Quiet Year </h1> <p class="book-byline"> by <a href="x">Ann Example</a> </p><img
        src="https://www.globalgreyebooks.com/content/book-covers/quiet.jpg"><dt>First published</dt> <dd>1909</dd><dt>Series</dt><dd>Garden Tales: No. 3</dd>
        <a href="https://www.globalgreyebooks.com/ebooks/quiet.pdf">PDF</a><a href="https://www.globalgreyebooks.com/ebooks/quiet.epub">EPUB</a><img src="https://www.globalgreyebooks.com/content/book-covers/another.jpg">`, 'https://x/');
    assert.deepEqual([brief(grey), grey.series, grey.coverUrl.slice(-9), grey.directUrl.slice(-10)], ['A Quiet Year | Ann Example | 1909 | epub | en', 'Garden Tales 3', 'quiet.jpg', 'quiet.epub']);
    assert.equal(parseGreyBook('<h1>Gone</h1>', 'https://x/'), null);

    // Gutenberg Australia: books stand under their writer; one without a file to keep is left out.
    const au = parseGutenbergAu(`<b>A -</b><p><b>Ann McEXAMPLE (1871-1950)</b></p><ul><li>A Quiet Year (1933)--<a href="/ebooks01/01.txt">Text</a>--<a href="/ebooks01/01h.html">HTML</a>--<a href= "/epub-ebooks/A Quiet Year - Ann.epub">EPUB</a></li>
        <li>2. The Long River--<a href="/ebooks01/02.txt">Text</a> </li><li>Only a Page--<a href="/ebooks01/03h.html">HTML</a></li></ul><b>Novels</b><ul><li>Dawn<br>and other tales--<a href="/epub-ebooks/Dawn.epub">EPUB</a></li></ul>
        <!-- <li>Hidden--<a href="/epub-ebooks/H.epub">EPUB</a></li> --><b>J S (Jo Sam) SAMPLE (Mrs X) (1900-1960) a.k.a. Y</b><ul><li>Dusk--<a href="/epub-ebooks/Dusk.epub">EPUB</a></li></ul><b>TALES BY UNKNOWN AUTHORS:</b><ul><li>Noon--<a href="/epub-ebooks/Noon.epub">EPUB</a></li></ul>`);
    assert.deepEqual(au.map(brief), ['A Quiet Year | Ann McExample | 1933 | epub | en', 'The Long River | Ann McExample |  | txt | en', 'Dawn | Ann McExample |  | epub | en', 'Dusk | J S Sample |  | epub | en', 'Noon |  |  | epub | en']);
    assert.equal(au[0].directUrl, 'https://gutenberg.net.au/epub-ebooks/A%20Quiet%20Year%20-%20Ann.epub');

    // Wolne Lektury: recordings only where there are some.
    const pl = [{ title: 'Rok', author: 'Anna Przykład', slug: 'rok', cover: 'book/cover/rok.jpg', has_audio: true }, { title: 'Rzeka', author: 'Bo', slug: 'rzeka', cover: '', has_audio: false }, { title: 'x', slug: '../x' }];
    assert.deepEqual([parseWolne(pl, 'ebooks').map(r => r.directUrl.slice(23)), parseWolne(pl, 'audiobooks').map(r => [r.format, r.holds, r.directUrl.slice(23)])], [['/media/book/epub/rok.epub', '/media/book/epub/rzeka.epub'], [['zip', 'mp3', '/katalog/zip/rok_mp3.zip']]]);

    // OPDS: EPUB before PDF, no entry without a file, one author after the other.
    const [opds, none] = parseOpds(`<feed><title>All</title><entry><title>Un a&#241;o</title><author><name>Example, Ann</name></author><author><name>Bo Sample</name></author><dcterms:language>es</dcterms:language><dcterms:issued>1905-01-01</dcterms:issued>
        <link type="text/html" href="https://x.example/book" rel="alternate"/><link type="application/pdf" href="https://x.example/f?id=1&amp;f=pdf" rel="http://opds-spec.org/acquisition"/><link type="application/epub+zip" href="https://x.example/f?id=1&amp;f=epub" rel="http://opds-spec.org/acquisition/open-access"/>
        <link type="image/jpeg" href="https://x.example/c.jpg" rel="http://opds-spec.org/image"/></entry><entry><title>More books</title><link type="application/atom+xml" href="https://x.example/next" rel="subsection"/></entry></feed>`, 'X');
    assert.deepEqual([brief(opds), opds.directUrl, opds.pageUrl, opds.coverUrl, none], ['Un año | Example, Ann; Bo Sample | 1905 | epub | es', 'https://x.example/f?id=1&f=epub', 'https://x.example/book', 'https://x.example/c.jpg', undefined]);

    // Liber Liber: books and recordings are told apart, a writer's own page is neither.
    const fact = (k, v) => `<div class="ll_metadati_etichetta">${k}:</div><div class="ll_metadati_dato">${v}</div>`, page = (content, link = 'https://liberliber.it/x/') => ({ title: { rendered: 't' }, link, content: { rendered: content } });
    const it = [page(`<a href="https://liberliber.it/opere/download/?op=7&type=opera_url_epub">` + fact('titolo', 'Un anno') + fact('autore', '<a href="x">Anna Esempio (alias Momo)</a>') + fact('opera di riferimento', 'Un anno / Anna Esempio. - Livorno : Casa, 1941. - 54 p. ; 23 cm.')),
        page(`<a href="https://liberliber.eu/1.mp3">1</a><a href="https://liberliber.eu/2.mp3">2</a>` + fact('titolo', 'Un anno [audiolibro]') + fact('autore', 'Anna Esempio') + fact('artista', 'Esempio, Anna (ruolo: Autore del testo)<br />Voci, Carla (ruolo: Voce)')), page('Anna Esempio nacque un anno')];
    const [ita, ...rest] = parseLiber(it, 'un anno', 'ebooks'), [heard] = parseLiber(it, 'un anno', 'audiobooks');
    assert.deepEqual([brief(ita), ita.pages, rest.length, heard.title, heard.narrator, heard.tracks, heard.directUrl], ['Un anno | Anna Esempio | 1941 | epub | it', '54', 0, 'Un anno', 'Carla Voci', 2, undefined]);

    const post = (title, content, x) => ({ title: { rendered: title }, link: 'https://x.example/p', content: { rendered: content }, ...x });
    const pt = parseAdamastor([post('Um Ano &#8212; Ana Exemplo', '<img width="1" src="https://projectoadamastor.org/c.jpg"><p>Título: Um Ano</p><p>Autor: Ana Exemplo<br>Data Original de Publicação: 1887</p><a href="https://projectoadamastor.org/download/um-ano-mobi/?wpdmdl=2">MOBI</a><a href="https://projectoadamastor.org/download/um-ano/?wpdmdl=1">EPUB</a>'), post('Um ano de notícias', 'nada')], 'um ano');
    assert.deepEqual([pt.map(brief), pt[0].directUrl.slice(-9)], [['Um Ano | Ana Exemplo | 1887 | epub | pt'], '?wpdmdl=1']);

    // Litteraturbanken: a volume of the collected works says so in its series; a part's file is the whole volume's.
    const who = { full_name: 'Anna Exempel', authorid: 'ExempelA' }, sv = parseLittbank({ data: [{ title: 'Samlade Verk. Nationalupplaga. 23. Ett år', titlepath: 'EttÅr', main_author: who, authors: [who, { full_name: 'Red', type: 'editor' }], export: [{ type: 'epub', size: 9 }], imprintyear: '1982', language: 'swe' }, { title: 'Del', titlepath: 'Helt/Del', work_titleid: 'Helt', main_author: who, export: [{ type: 'epub', size: 9 }] }, { title: 'Bara text', titlepath: 'B', main_author: who, export: [{ type: 'txt' }] }] });
    assert.deepEqual(sv.map(r => [r.title, r.author, r.series, r.filesize, r.directUrl.split('/').pop()]), [['Ett år', 'Anna Exempel', 'Samlade Verk. Nationalupplaga 23', 9, 'ExempelA_Ett%C3%85r.epub'], ['Del', 'Anna Exempel', undefined, 9, 'ExempelA_Helt.epub']]);

    // Thoth: a file, not a page about one; the slow copy only when there is no other; the main writers, not every one.
    const at = (type, ...urls) => ({ publicationType: type, locations: urls.map(fullTextUrl => ({ fullTextUrl })) }), oapen = 'https://library.oapen.org/bitstream/1.pdf?sequence=1';
    const work = (fullTitle, publications, contributions = [{ fullName: 'Ann  Example', contributionType: 'AUTHOR' }]) => ({ fullTitle, publicationDate: '2015-04-20', pageCount: 156, coverUrl: 'https://x.example/c.jpg', landingPage: 'https://x.example/', languages: [{ languageCode: 'ENG' }], contributions, publications });
    const th = parseThoth([work('A Year', [{ ...at('EPUB', 'https://x.example/sold.epub'), prices: [{ unitPrice: 9 }] }, at('PDF', oapen, null, 'https://x.example/catalog/view/3/5/8')]), work('A Year Later', [at('PDF', oapen)], [{ fullName: 'Many One', contributionType: 'EDITOR' }, { fullName: 'Bo Sample', contributionType: 'EDITOR', mainContribution: true }]), work('A Year Sold', [at('PDF', 'https://shop.example/buy')])], 'year');
    assert.deepEqual(th.map(r => [brief(r), r.pages, r.directUrl]), [['A Year | Ann Example | 2015 | pdf | ENG', '156', 'https://x.example/catalog/download/3/5/8'], ['A Year Later | Bo Sample | 2015 | pdf | ENG', '156', oapen]]);

    const kids = parseStorynory([post('The Quiet Fox', 'x [https://traffic.libsyn.com/blogrelations/fox.mp3] y', { date: '2026-02-16T10:00:00', _embedded: { 'wp:featuredmedia': [{ source_url: 'https://x.example/f.jpg' }] } }), post('Fox news', 'nothing to hear')], 'fox');
    assert.deepEqual([kids.map(brief), kids[0].coverUrl], [['The Quiet Fox | Storynory | 2026 | mp3 | en'], 'https://x.example/f.jpg']);
    const told = (title, n) => post(title, `https://traffic.libsyn.com/x/${n}.mp3`, { date: '2013-01-01' });
    const serial = parseStorynory([told('Fox Tales, Chapter 3: Home', 3), told('Fox Tales, Chapter 1: Out', 1), told('Fox Tales Chapter 2', 2), told('The Fox Song', 9), told('Lost Fox Part Two', 5)], 'fox');
    assert.deepEqual(serial.map(r => [r.title, r.tracks, !!r.directUrl, (r.pieces || []).map(p => p.mirrors[0].slice(-5))]), [['Fox Tales', 3, false, ['1.mp3', '2.mp3', '3.mp3']], ['The Fox Song', undefined, true, []], ['Lost Fox Part Two', undefined, true, []]], 'a serial with a part missing stays in parts');
    console.log('open libraries: ok');
}

{   // Results are kept long after a search, the pages they were read from are not.
    const { SOURCES } = await import('../src/sources.js'), v8 = await import('node:v8'), vm = await import('node:vm');
    v8.setFlagsFromString('--expose-gc'); const gc = vm.runInNewContext('gc'), used = () => { gc(); return process.memoryUsage().heapUsed / 1e6; };
    SOURCES.push({ id: 'made-up', source: 'Made Up', kinds: ['ebooks'], search: async q => { const page = (q + ' <b>A Quiet Year in the Garden</b> ').repeat(60000); return [{ title: page.slice(-31, -5), author: '', source: 'Made Up', downloadUrl: 'https://example.org/' + q }]; } });
    const before = used();
    for (let i = 0; i < 20; i++) { const r = await worker.fetch(new Request(`http://x/search/all?mode=ebooks&sources=made-up&q=garden${i}`)); assert.equal((await r.json()).results[0].title, 'A Quiet Year in the Garden'); }
    const kept = used() - before;
    assert.ok(kept < 15, `20 pages of 3 MB leave ${kept.toFixed(0)} MB behind`);
    SOURCES.pop();
    console.log('pages are let go: ok');
}

{   // What a library lists, and where its site sends a request on to, never reaches this network. No answer fills the memory.
    const { registerResult, resolveOne, strip } = await import('../src/sources.js'), zlib = await import('node:zlib');
    const hits = [], site = http.createServer((q, r) => {
        hits.push(q.method + ' ' + q.url);
        if (q.url === '/sent-on') { r.writeHead(302, { Location: `http://127.0.0.1:${site.address().port}/router` }); return r.end(); }
        if (q.url === '/huge') { r.writeHead(200, { 'Content-Encoding': 'gzip' }); return r.end(zlib.gzipSync(Buffer.alloc(31e6))); }
        r.end('{"fine":"é"}');
    });
    await new Promise(ok => site.listen(0, '127.0.0.1', ok));
    const at = `http://127.0.0.1:${site.address().port}`;
    for (const r of [{ source: 'Thoth', directUrl: at + '/router' }, { source: 'Lit2Go', pageUrl: at + '/router' }]) { registerResult(Object.assign(r, { title: 'A', author: 'B' })); await resolveOne(r.id); assert.match(r.id, /^[a-f0-9]{16}$/, 'an id nobody can guess'); }
    await assert.rejects(get(at + '/sent-on'), /private network/);
    assert.deepEqual(hits, ['GET /sent-on'], 'nothing else was asked');
    assert.equal((await get(at + '/sent-on', 7000, {}, { redirect: 'manual' })).status, 302, 'who wants to see the redirect does');
    assert.deepEqual(await (await get(at + '/')).json(), { fine: 'é' });
    await assert.rejects((await get(at + '/huge')).text(), /Too big/);
    site.close(); site.closeAllConnections();
    const t = Date.now(); strip('<'.repeat(200000)); assert.ok(Date.now() - t < 1000, 'a title made of "<" holds nothing up');
    assert.equal(strip('2 < 3 <b class="x">bold</b>'), '2 < 3 bold');
    console.log('scraped addresses, sizes, slow text: ok');
}
