// How downloaded files are named on the shelf. Pure functions, no Node APIs: the server uses them to file
// downloads, and the page imports the same file (served as /js/rename.js) for live previews.
//
// A template like "{author}/{title} ({year}).{ext}" is filled from the book's details. Tokens with no
// value disappear together with their brackets and separators, so "Dune ().epub" becomes "Dune.epub".

export const TOKENS = ['author', 'title', 'series', 'year', 'narrator', 'track', 'ext'];
export const DEFAULT_TEMPLATES = {
    ebook: '{author}/{title} ({year}).{ext}',
    audiobook: '{author}/{title} ({year})/{track} - {title}.{ext}',
};

// Site tags and filler that sources add to names: "(z-lib.org)", "[libgen]", "www.example.com", underscores.
const JUNK = [
    /[([{]\s*(?:z-?lib(?:rary)?(?:\.\w+)?|libgen(?:\.\w+)?|anna'?s[ -]archive|1lib(?:\.\w+)?|b-ok(?:\.\w+)?|ebook3000|epub\.pub|oceanofpdf(?:\.com)?)\s*[)\]}]/gi,
    /\bwww\.[a-z0-9-]+(?:\.[a-z]{2,})+\b/gi,
    /\b(?:z-?lib\.org|libgen\.\w+|oceanofpdf\.com)\b/gi,
];
export function tidyName(s) {
    let out = String(s || '');
    for (const re of JUNK) out = out.replace(re, ' ');
    return out.replace(/_+/g, ' ').replace(/\s+/g, ' ').replace(/\s+([,.;:!?)])/g, '$1').replace(/^[\s\-.,]+|[\s\-,]+$/g, '');
}

// Every library that answers has the whole list tidied again, mostly the same texts: what they came to is remembered
// (not for long texts, which may be a whole page). What fn returns is shared, so callers must not change it.
export const remember = fn => {
    const had = new Map();
    return s => {
        if (had.has(s)) return had.get(s);
        const v = fn(s);
        if (had.size >= 5000) had.clear();
        if (String(s).length < 1000) had.set(s, v);
        return v;
    };
};
// Whether a book is on the shelf already, for the server's marks and the page's: the same title, by the author's letters in
// order ("Shelley, Mary" and "Mary Shelley" are one person).
const plain = remember(s => tidyName(s).toLowerCase()), letters = remember(s => (plain(s).match(/[\p{L}\p{N}]/gu) || []).sort().join(''));
export const shelfKey = (kind, title, author) => plain(kind) + '|' + plain(title) + '|' + letters(author);
// An ebook of the same name in another language, format or edition is not on the shelf yet: the file has to be about as
// big, or, where the library does not say, from the same library.
export const sameEdition = (i, r) => i.kind === 'audiobook' || ((!i.format || !r.format || i.format === r.format)
    && (i.size && r.filesize ? Math.abs(i.size - r.filesize) <= i.size * 0.1 : i.source === r.source));

// Sources list authors in many ways: "Austen, Jane, 1775-1817, Thomson, Hugh, ill." or "Herbert, Frank & Herbert, Brian".
// The folder uses the first author, first name first, without life dates.
export function primaryAuthor(s) {
    const first = String(s || '').split(/\s*(?:;|&|\band\b|\|)\s*/i)[0].replace(/,?\s*\(?\d{3,4}\s*-\s*(?:\d{3,4})?\)?/g, '').replace(/\s*\([^)]*\)/g, '');
    const parts = first.split(',').map(x => x.trim()).filter(Boolean);
    // "Herbert, Frank" flips; "J. R. R. Tolkien, John Ronald Reuel Tolkien" is a list of names, so the first one is kept.
    if (parts.length >= 2 && !/\s/.test(parts[0]) && !/\d|\b(ed|ill|tr|trans)\.?$/i.test(parts[1])) return parts[1] + ' ' + parts[0];
    return parts[0] || '';
}

// File systems limit a name to 255 bytes, not characters: a title in Chinese takes three bytes a character. Names
// are cut to 120 characters and 200 bytes (room for " (2)" and a temporary suffix), never inside a character.
const MAX_CHARS = 120, MAX_BYTES = 200;
const utf8 = cp => (cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4);
const byteLength = s => { let n = 0; for (const ch of s) n += utf8(ch.codePointAt(0)); return n; };
function cut(s, chars, bytes) {
    let out = '', n = 0, k = 0;
    for (const ch of s) { n += utf8(ch.codePointAt(0)); if (++k > chars || n > bytes) break; out += ch; }
    return out;
}

// One path segment from a value scraped off the internet: no slashes (so "../" can never climb out of the
// shelf folder), no characters Windows, macOS or Linux refuse, no leading dots, and not too long.
export function safeSegment(s) {
    const out = String(s == null ? '' : s)
        .replace(/[\u0000-\u001f\u007f]/g, '')
        .replace(/[\\/]+/g, '-')
        .replace(/[<>:"|?*]/g, '')
        .replace(/\s+/g, ' ')
        .trim()
        .replace(/^[.\-\s]+/, '')
        .replace(/[. ]+$/, '');
    return cut(out, MAX_CHARS, MAX_BYTES).replace(/[. ]+$/, '');
}

// Removes what an empty token leaves behind in one segment: "()", "[]", and " - " or "," at either end (of a bracket, too), before the extension or doubled.
function collapse(seg) {
    let s = seg, prev;
    do {
        prev = s;
        s = s.replace(/\(\s*\)|\[\s*\]|\{\s*\}/g, '')
            .replace(/(\s*[-–,])(\s+[-–,])+\s+/g, '$1 ')
            .replace(/([([{])\s*[-–,]\s+/g, '$1').replace(/\s*[-–,]\s+([)\]}])/g, '$1')
            .replace(/^\s*[-–,.]\s+/, '')
            .replace(/(\s+[-–]|\s*,|(?<!\.)\.(?=\s))\s*(\.[A-Za-z0-9]+)?$/, '$2')
            .replace(/\s+(\.[A-Za-z0-9]+)$/, '$1')
            .replace(/\s{2,}/g, ' ');
    } while (s !== prev);
    return s.trim();
}

// Fills a template. `book` holds author, title, series, year, narrator, ext, and for audiobook tracks
// track plus trackCount (track numbers are zero padded to the width of the count).
// Returns a relative path with "/" between segments, or '' if nothing usable is left.
export function applyTemplate(template, book, { tidy = true } = {}) {
    const val = k => {
        let v = book[k];
        if (k === 'track') {
            if (!v) return '';
            const width = Math.max(2, String(book.trackCount || v).length);
            return String(v).padStart(width, '0');
        }
        if (k === 'year') { const m = String(v || '').match(/\d{4}/); return m ? m[0] : ''; }
        if (k === 'author' && tidy) v = primaryAuthor(v);
        if (k === 'ext') return String(v || '').toLowerCase().replace(/^\./, '').replace(/[^a-z0-9]/g, '');
        v = safeSegment(tidy ? tidyName(v) : v);
        // Without one ("???", "()"), a book's folder would be its author's, shared with every other book of theirs.
        return k === 'title' && !collapse(v) ? 'Untitled' : v;
    };
    let tpl = String(template || '');
    // A template that does not end in the extension still gives a file its own.
    if (book.ext && !/\.\{ext\}[\s/]*$/.test(tpl)) tpl += '.{ext}';
    const segs = tpl.split('/').map(seg => {
        const filled = seg.replace(/\{(\w+)\}/g, (m, k) => (TOKENS.includes(k) ? val(k) : ''));
        let c = collapse(filled);
        // A segment that is only ".epub" had nothing but empty tokens: the title names it.
        if (/^\.[a-z0-9]+$/i.test(c)) c = val('title') + c;
        // Long names are cut, but the extension always survives.
        const ext = (c.match(/(\.[a-z0-9]{1,6})$/i) || [''])[0];
        if (ext && ([...c].length > MAX_CHARS || byteLength(c) > MAX_BYTES)) return cut(safeSegment(c.slice(0, -ext.length)), MAX_CHARS - ext.length, MAX_BYTES - ext.length).trim() + ext;
        return safeSegment(c);
    }).filter(Boolean);
    return segs.join('/');
}

// A single-file audiobook (one M4B) is filed in the same folder its tracks would be, named by the last
// segment of the template without a track number. A name that holds nothing else to tell books apart
// ("{track}.{ext}") becomes the title.
export function singleFileAudiobook(template, book, opts) {
    const parts = String(template || DEFAULT_TEMPLATES.audiobook).split('/');
    let name = parts.pop();
    if (!/\{(author|title|series|year|narrator)\}/.test(name)) name = '{title}.{ext}';
    return applyTemplate([...parts, name].join('/'), { ...book, track: '' }, opts);
}

// An audiobook of many files: the folder it goes into and the name of each track. The folder is the template's own when
// that names the book; otherwise ("{author}/{title}.{ext}") books would share it, so the book's name becomes one more.
// Tracks are always numbered, or they would overwrite each other.
export function trackPaths(template, book, opts) {
    const parts = String(template || DEFAULT_TEMPLATES.audiobook).split('/'), last = parts.pop();
    // Tracks are MP3 as far as anyone knows, for a folder named after the format.
    const one = singleFileAudiobook(template, { ...book, ext: /^(zip|rar|7z)?$/i.test(book.ext || '') ? 'mp3' : book.ext }, opts);
    const folder = parts.join('/').includes('{title}') ? one.slice(0, one.lastIndexOf('/')) : one.replace(/\.[a-z0-9]+$/, '');
    const at = (tpl, track, trackCount, ext) => applyTemplate(tpl, { ...book, track, trackCount, ext }, opts);
    // A long title before the number can cut it off, so then it goes in front.
    let tpl;
    const numbered = () => last.includes('{track}') && at(last, 1, 9999, 'flac') !== at(last, 2, 9999, 'flac');
    return { folder, name: (track, trackCount, ext) => at(tpl ??= numbered() ? last : '{track} - ' + last.replace('{track}', ''), track, trackCount, ext) };
}

// With renaming off: the name it came with, or its title when that is no name ("get.php"), always with its own
// extension (ext), however long the name. An archive's own ending goes, as what was in it is filed.
export function ownName({ originalName, title, ext = '' }, { tidy = true } = {}) {
    const clean = s => safeSegment(tidy ? tidyName(s) : s), name = String(originalName || '');
    const end = ext ? (name.match(new RegExp(`\\.${ext}$`, 'i')) || ['.' + ext])[0] : '';
    const stem = /\.(php|aspx?|cgi|html?)$/i.test(name) ? '' : name.slice(0, ext && name.toLowerCase().endsWith(end.toLowerCase()) ? -end.length : undefined).replace(/\.(zip|rar|7z)$/i, '');
    return cut(clean(stem) || clean(title) || 'Untitled', MAX_CHARS - end.length, MAX_BYTES - end.length).replace(/[. ]+$/, '') + end;
}

export const NAME_UNKNOWN = '(the name it comes with)';
// Where a book is filed, under its shelf folder: a file, or for an audiobook of many files its folder ("Dune/").
// "Filed on the server as" shows this and jobs.js files by it, so the two agree. book.tracks: how many files an
// audiobook is, when that is known. Until then its folder is shown, or for an M4B, nearly always one file, that file's
// place where the template gives it no folder.
export function filedAs(shelves, kind, book) {
    const opts = { tidy: shelves.tidy }, ext = String(book.ext || '').toLowerCase().replace(/[^a-z0-9]/g, ''), audio = kind === 'audiobook', n = audio ? book.tracks || 0 : 1;
    const many = n > 1 || (!n && !/^m4[ab]$/.test(ext));
    if (!shelves.rename) return book.originalName === undefined ? NAME_UNKNOWN : many ? ownName({ ...book, ext: '' }, opts) + '/' : ownName({ ...book, ext }, opts);
    if (!audio) return applyTemplate(shelves.ebookTemplate || DEFAULT_TEMPLATES.ebook, book, opts);
    const one = many ? '' : singleFileAudiobook(shelves.audioTemplate, book, opts);
    if (n === 1) return one;
    const folder = trackPaths(shelves.audioTemplate, book, opts).folder + '/';
    return many || one.startsWith(folder) ? folder : one;
}

// "Keep both" naming: "Dune (1965).epub" -> "Dune (1965) (2).epub", counting up until exists() says no.
export function numberedPath(p, exists) {
    if (!exists(p)) return p;
    const m = p.match(/^(.*?)(\.[A-Za-z0-9]{1,6})?$/);
    for (let i = 2; i < 1000; i++) {
        const next = m[1] + ' (' + i + ')' + (m[2] || '');
        if (!exists(next)) return next;
    }
    return m[1] + ' (' + Date.now() + ')' + (m[2] || '');
}
