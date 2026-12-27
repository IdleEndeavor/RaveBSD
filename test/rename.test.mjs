// Checks for the naming templates (src/rename.js). Run: node test/rename.test.mjs
import assert from 'node:assert/strict';
import { applyTemplate, tidyName, safeSegment, numberedPath, singleFileAudiobook, trackPaths, filedAs, ownName, primaryAuthor, shelfKey, sameEdition, DEFAULT_TEMPLATES } from '../src/rename.js';

const dune = { author: 'Frank Herbert', title: 'Dune', year: '1965', ext: 'EPUB' };
assert.equal(applyTemplate(DEFAULT_TEMPLATES.ebook, dune), 'Frank Herbert/Dune (1965).epub');
// On the shelf already: whichever way round the author is written, and only the same format of about the same size.
assert.equal(shelfKey('ebook', 'Dune_ (z-lib.org)', 'Herbert, Frank'), shelfKey('ebook', 'dune', 'Frank Herbert'));
assert.notEqual(shelfKey('ebook', 'Dune', 'Frank Herbert'), shelfKey('audiobook', 'Dune', 'Frank Herbert'));
const had = { kind: 'ebook', format: 'epub', size: 1000, source: 'A' };
assert.deepEqual([{ format: 'epub', filesize: 1090 }, { format: 'epub', filesize: 1200 }, { format: 'pdf', filesize: 1000 }, { format: '', source: 'A' }, { format: 'epub', source: 'B' }].map(r => sameEdition(had, r)), [true, false, false, true, false]);
// Empty tokens collapse with their brackets and separators.
assert.equal(applyTemplate(DEFAULT_TEMPLATES.ebook, { ...dune, year: '' }), 'Frank Herbert/Dune.epub');
assert.equal(applyTemplate('{series} - {title}.{ext}', dune), 'Dune.epub');
assert.equal(applyTemplate('{author}/{series}/{title}.{ext}', dune), 'Frank Herbert/Dune.epub');
assert.equal(applyTemplate('{author}/{title}.{ext}', { title: '', author: '', ext: 'pdf' }), 'Untitled.pdf');
// Audiobook tracks pad to the width of the count.
const ab = { author: 'Frank Herbert', title: 'Dune', year: '1965', ext: 'mp3', track: 3, trackCount: 120 };
assert.equal(applyTemplate(DEFAULT_TEMPLATES.audiobook, ab), 'Frank Herbert/Dune (1965)/003 - Dune.mp3');
assert.equal(applyTemplate(DEFAULT_TEMPLATES.audiobook, { ...ab, trackCount: 9, track: 1 }), 'Frank Herbert/Dune (1965)/01 - Dune.mp3');
// A single file goes in the book's folder too, without a track number.
const one = { ...ab, ext: 'm4b' };
assert.equal(singleFileAudiobook(DEFAULT_TEMPLATES.audiobook, one), 'Frank Herbert/Dune (1965)/Dune.m4b');
assert.equal(singleFileAudiobook('{title} ({year})/{track} - {title}.{ext}', one), 'Dune (1965)/Dune.m4b');
assert.equal(singleFileAudiobook('{title} ({year})/{track} - {title}.{ext}', { ...one, year: '' }), 'Dune/Dune.m4b');
assert.equal(singleFileAudiobook('{title}/{track}.{ext}', one), 'Dune/Dune.m4b');
assert.equal(singleFileAudiobook('{title}/Part {track}.{ext}', one), 'Dune/Dune.m4b');
assert.equal(singleFileAudiobook('{author} - {title}.{ext}', one), 'Frank Herbert - Dune.m4b');
const at = (audioTemplate, more = {}) => filedAs({ rename: true, tidy: true, audioTemplate }, 'audiobook', { ...one, ext: 'mp3', ...more });
assert.equal(at(DEFAULT_TEMPLATES.audiobook), 'Frank Herbert/Dune (1965)/');
assert.equal(at('{title}.{ext}'), 'Dune/');
assert.equal(at('{author} - {title}.{ext}'), 'Frank Herbert - Dune/', 'no folder in the template: the author is kept');
assert.equal(at('{author}/{title}.{ext}'), 'Frank Herbert/Dune/', 'not a folder all books of an author would share');
assert.equal(at('{author}/{track} - {title}.{ext}'), 'Frank Herbert/Dune/');
// One file goes where the template says, which may be no folder. An M4B nearly always is one; a folder that holds either is shown until it is known.
assert.equal(at('{author}/{title}.{ext}', { tracks: 1 }), 'Frank Herbert/Dune.mp3');
assert.equal(at('{author}/{title}.{ext}', { ext: 'm4b' }), 'Frank Herbert/Dune.m4b');
assert.equal(at('{author}/{title}.{ext}', { ext: 'm4b', tracks: 3 }), 'Frank Herbert/Dune/');
assert.equal(at(DEFAULT_TEMPLATES.audiobook, { ext: 'm4b' }), 'Frank Herbert/Dune (1965)/');
assert.equal(at(DEFAULT_TEMPLATES.audiobook, { ext: 'm4b', tracks: 1 }), 'Frank Herbert/Dune (1965)/Dune.m4b');
assert.equal(at('{ext}/{title}/{track}.{ext}', { tracks: 2 }), 'mp3/Dune/');
assert.equal(at(DEFAULT_TEMPLATES.audiobook, { title: '???', year: '' }), 'Frank Herbert/Untitled/', 'never the folder of all the author\'s books');
// A long title never costs the track number, or every track would get one name and only the last be kept.
const wordy = trackPaths('{title}/{title} - {track}.{ext}', { ...one, title: 'A long title '.repeat(12) });
assert.equal(new Set(Array.from({ length: 120 }, (_, i) => wordy.name(i + 1, 120, 'mp3'))).size, 120);
assert.deepEqual([1, 12].map(n => trackPaths('{author}/{title}.{ext}', one).name(n, 12, 'mp3')), ['01 - Dune.mp3', '12 - Dune.mp3'], 'tracks never share a name');
assert.equal(trackPaths(DEFAULT_TEMPLATES.audiobook, one).name(3, 120, 'mp3'), '003 - Dune.mp3');
assert.equal(applyTemplate('{author}/{title}', one), 'Frank Herbert/Dune.m4b', 'a forgotten extension');
assert.equal(filedAs({ rename: false, tidy: true }, 'ebook', { ...dune, originalName: 'dune_(z-lib.org).epub' }), 'dune.epub');
assert.equal(filedAs({ rename: false, tidy: true }, 'ebook', one), '(the name it comes with)');
// What an empty token leaves behind goes, and every file ends in its extension.
const bare = tpl => applyTemplate(tpl, { title: 'Dune', author: 'Frank Herbert', series: '', year: '1965', narrator: '', ext: 'epub' });
assert.deepEqual(['{title} - {narrator}.{ext}', '{title}, {narrator}.{ext}', '{title}. {narrator}.{ext}', '{title} ({series}, {year}).{ext}', '{title} [{year} - {narrator}].{ext}', '{author}, {series}, {title}.{ext}', '{author}/{narrator}.{ext}', '{ext}/{title}', '{ext} - {title}', '{author}/{title}/'].map(bare),
    ['Dune.epub', 'Dune.epub', 'Dune.epub', 'Dune (1965).epub', 'Dune [1965].epub', 'Frank Herbert, Dune.epub', 'Frank Herbert/Dune.epub', 'epub/Dune.epub', 'epub - Dune.epub', 'Frank Herbert/Dune/Dune.epub']);
assert.equal(applyTemplate('{title}.{ext}', { title: 'Me, Myself - and I (1965-)', ext: 'epub' }), 'Me, Myself - and I (1965-).epub');
assert.equal(applyTemplate('{title} {narrator}.{ext}', { title: 'What If...?', ext: 'epub' }), applyTemplate('{title}.{ext}', { title: 'What If...?', ext: 'epub' }));
// With renaming off the name keeps its extension, whatever the site called the file and however long that was.
const own = (originalName, more) => ownName({ originalName, title: 'Dune', ext: 'epub', ...more });
assert.deepEqual([own('Dune.EPUB'), own('get.php'), own(''), own('Dune vol.2'), own('dune_set.zip', { ext: '' }), own('dune.zip', { ext: 'm4b' })],
    ['Dune.EPUB', 'Dune.epub', 'Dune.epub', 'Dune vol.2.epub', 'dune set', 'dune.m4b']);
assert.ok(own('x'.repeat(200) + '.epub').endsWith('x.epub') && own('x'.repeat(200) + '.epub').length <= 120);
assert.equal(filedAs({ rename: false, tidy: true }, 'audiobook', { ...one, originalName: 'dune_[64kb].zip', ext: 'mp3', tracks: 9 }), 'dune [64kb]/');
// Scraped values can never climb out of the folder or carry illegal characters.
assert.equal(applyTemplate(DEFAULT_TEMPLATES.ebook, { author: '../../etc', title: 'a/b:c*?', ext: 'epub' }), 'etc/a-bc.epub');
assert.equal(safeSegment('..'), '');
assert.equal(safeSegment('  .hidden  '), 'hidden');
// Junk from sources.
assert.equal(tidyName('Dune_-_Frank_Herbert_(z-lib.org)'), 'Dune - Frank Herbert');
assert.equal(tidyName('Dune [libgen]  www.ebook3000.com'), 'Dune');
assert.equal(applyTemplate('{title}.{ext}', { title: 'Dune (z-lib.org)', ext: 'epub' }), 'Dune.epub');
assert.equal(applyTemplate('{title}.{ext}', { title: 'Dune (z-lib.org)', ext: 'epub' }, { tidy: false }), 'Dune (z-lib.org).epub');
// Keep both.
const taken = new Set(['a/Dune.epub', 'a/Dune (2).epub']);
assert.equal(numberedPath('a/Dune.epub', p => taken.has(p)), 'a/Dune (3).epub');
assert.equal(numberedPath('a/New.epub', p => taken.has(p)), 'a/New.epub');
assert.equal(primaryAuthor('Austen, Jane, 1775-1817, Thomson, Hugh, 1860-1920, ill'), 'Jane Austen');
assert.equal(primaryAuthor('Austen, Jane & Brown, Em'), 'Jane Austen');
assert.equal(primaryAuthor('Frank Herbert'), 'Frank Herbert');
assert.equal(primaryAuthor('Herbert, Frank; Anderson, Kevin J.'), 'Frank Herbert');
assert.equal(primaryAuthor('Tolkien, J. R. R. (John Ronald Reuel), 1892-1973'), 'J. R. R. Tolkien');
assert.equal(primaryAuthor('J. R. R. Tolkien, John Ronald Reuel Tolkien'), 'J. R. R. Tolkien');
const long = applyTemplate('{title}.{ext}', { title: 'A'.repeat(200), ext: 'epub' });
assert.ok(long.endsWith('.epub') && long.length <= 120);
// File systems count bytes (255 at most), not characters: a long title in Chinese is cut by its bytes, and
// never inside a character.
const bytes = s => new TextEncoder().encode(s).length;
const cjk = applyTemplate('{title}.{ext}', { title: '書'.repeat(150), ext: 'epub' });
assert.ok(cjk.endsWith('.epub') && bytes(cjk) <= 200, 'cut by bytes: ' + bytes(cjk));
const emoji = safeSegment('x' + '😀'.repeat(150));
assert.ok(bytes(emoji) <= 200 && !/[\ud800-\udfff]/u.test(emoji.replace(/\p{Extended_Pictographic}/gu, '')), 'no half emoji');
assert.equal([...emoji].every(c => c === 'x' || c === '😀'), true);
assert.ok(!safeSegment('a'.repeat(119) + '. b').endsWith('.'), 'a cut name never ends in a dot');
assert.equal(applyTemplate('{author}/{title}/{track}.{ext}', { author: 'Ann Example', title: '()', track: 1, ext: 'mp3' }), 'Ann Example/Untitled/01.mp3', 'never the author\'s own folder');
console.log('rename: ok');
