// Reading pages nobody wrote a scraper for: which links lead to the book, which button to press next, what the
// book is called, and whether what arrived really is a book. Rules only; src/ai.js is asked where they are unsure.
//
// Everything works on a snapshot of a page (pageItems, run inside the browser): a numbered list of what a person
// could click. Choices are made by number, so neither a rule nor the model can come up with a link the page
// does not have.

export const BOOK_EXT = ['epub', 'pdf', 'mobi', 'azw3', 'azw', 'fb2', 'djvu', 'cbz', 'cbr'];
export const AUDIO_EXT = ['m4b', 'mp3', 'm4a', 'flac', 'ogg', 'opus', 'aac'];
const PACK_EXT = ['zip', 'rar', '7z'];
const extsFor = kind => (kind === 'audiobook' ? AUDIO_EXT : BOOK_EXT);

// Runs inside the page, so it may use nothing from this file. root: the part of the page to read ('' for all).
export function pageItems(root) {
    const top = (root && document.querySelector(root)) || document.body;
    if (!top) return { url: location.href, title: document.title, text: '', items: [], check: false };
    const shown = el => { const r = el.getBoundingClientRect(), s = getComputedStyle(el); return r.width > 1 && r.height > 1 && s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity) > 0.05; };
    const squash = s => String(s || '').replace(/\s+/g, ' ').trim();
    const answered = [...document.querySelectorAll('[name=h-captcha-response], [name=g-recaptcha-response], [name=cf-turnstile-response]')];
    // A form whose check has been answered: its own button, whatever it says, is the way on.
    const done = new Set(answered.filter(e => e.value).map(e => e.closest('form')));
    const items = [];
    let before = '';
    document.querySelectorAll('[data-rbsd]').forEach(e => e.removeAttribute('data-rbsd'));
    const walk = document.createTreeWalker(top, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
    let skip = null;
    for (let n = walk.currentNode; n; n = walk.nextNode()) {
        if (skip && skip.contains(n)) continue;
        skip = null;
        if (n.nodeType === 3) { if (n.data.trim() && !/^(SCRIPT|STYLE|NOSCRIPT)$/.test(n.parentNode.nodeName) && n.parentNode.checkVisibility()) before = (before + ' ' + n.data).slice(-160); continue; }
        if (!n.matches('a[href], button, input[type=submit], input[type=button], input[type=image], [role=button], audio[src], source[src]')) continue;
        const media = n.matches('audio, source');
        if (!media && !shown(n)) { skip = n; continue; }
        const img = n.querySelector && n.querySelector('img[alt]');
        const href = media ? n.src : n.tagName === 'A' ? n.href : '';
        n.setAttribute('data-rbsd', items.length);
        items.push({
            n: items.length, tag: n.tagName.toLowerCase(), text: squash(n.innerText || n.value || n.getAttribute('aria-label') || n.title || (img && img.alt)).slice(0, 120),
            href: /^https?:/i.test(href) && href.replace(/#.*$/, '') !== location.href.replace(/#.*$/, '') ? href : '', before: squash(before).slice(-120),
            off: !!n.disabled || n.getAttribute('aria-disabled') === 'true' || /(^|\s)disabled(\s|$)/.test(n.className || ''), file: n.hasAttribute('download'), form: !!n.form, sends: !!n.closest('form') && done.has(n.closest('form')),
        });
        before = '';
        skip = n;
        if (items.length >= 600) break;
    }
    // A check for people: its box is on show and not answered yet. One in a form to write something in (a comment, a
    // newsletter) guards that form, not the file.
    const writes = e => { const f = e.closest('form'); return !!f && [...f.querySelectorAll('textarea, input[type=email]')].some(shown); };
    const box = [...document.querySelectorAll('iframe[src*="hcaptcha.com"], iframe[src*="recaptcha/"], iframe[src*="challenges.cloudflare.com"], .h-captcha, .g-recaptcha, .cf-turnstile, img[src*="captcha" i], input[name*="captcha" i]:not([type=hidden])')]
        .some(e => shown(e) && !writes(e) && !/size=invisible/.test(e.src || '') && e.getAttribute('data-size') !== 'invisible');
    const check = (box && !(answered.length && answered.some(e => e.value))) || /^(just a moment|attention required|ddos-guard)/i.test(document.title);
    const text = String(top.innerText || '').replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();
    return { url: location.href, title: document.title, text: text.slice(0, 6000), items, check };
}

// A link to the file itself, which needs no page and no buttons.
export const plainFile = (u, kind) => [...extsFor(kind), ...PACK_EXT].includes(extOf(u)) && !/\.html?($|\?)/i.test(u) && !isFileHost(u);
export const hostOf = u => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch (e) { return ''; } };
export const siteOf = h => h.split('.').slice(-2).join('.');
export function extOf(u) {
    try {
        const url = new URL(u);
        // "link.php?file=book.epub" names its file in the query.
        const p = (/\.(php|aspx?|cgi)$/i.test(url.pathname) && [...url.searchParams.values()].find(v => /\.[a-z0-9]{2,4}$/i.test(v))) || decodeURIComponent(url.pathname).replace(/\.html?$/i, '');
        // Project Gutenberg writes "345.epub3.images" and "345.epub.noimages".
        const m = p.match(/\.(epub|kf8|mobi)\d?\.(?:no)?images$/i) || p.match(/\.([a-z0-9]{2,4})$/i);
        return m ? m[1].toLowerCase().replace('kf8', 'azw3') : '';
    } catch (e) { return ''; }
}

// Pages that hold files for others. A link to one is the file's own page, never an advert.
const HOSTS = /^(rapidgator\.(net|asia)|rg\.to|nitroflare\.com|katfile\.(com|cloud|online)|uploadrar\.(com|net)|devuploads\.com|filedot\.(sc|to|top)|cloudfam\.io|mega4upload\.(net|com)|up-?4ever\.(net|com|org)|upfilesgo\.com|upfiles\.(com|app)|zdrive\.to|zincdrive\.com|drop\.download|dropgalaxy\.com|fikper\.com|frdl\.(my|io|to)|vikingfile\.com|send\.now|sendit\.cloud|10drives\.com|zipyshare\.com|mediafire\.com|mega\.nz|mega\.co\.nz|pixeldrain\.com|gofile\.io|krakenfiles\.com|upload\.ee|megaup\.net|workupload\.com|turbobit\.net|hitfile\.net|ddownload\.com|1fichier\.com|uploadhaven\.com|bowfile\.com|dailyuploads\.net|usersdrive\.com|userupload\.net|clicknupload\.\w+|dbree\.\w+|filefactory\.com|antupload\.com|userscloud\.com|drive\.google\.com|dropbox\.com|4shared\.com|solidfiles\.com|sendspace\.com|zippyshare\.com)$/i;
export const isFileHost = u => HOSTS.test(hostOf(u));
// Shops, reviews and pictures that posts link beside the book.
const NOT_FILES = /(^|\.)(goodreads|amazon|audible|librarything|barnesandnoble|kobo|bookbub|wikipedia|imgur|imgbb|postimg|imagebam|ibb|youtube|youtu|facebook|twitter|x|instagram|reddit|telegram|t|pinterest|discord|patreon|paypal|adobe|play\.google|apps\.apple|google|apple|microsoft)\.(com|org|cc|co|co\.uk|me|be|gg|net)$/i;
// Zips that hold something else.
const NOT_BOOK = /\bhtml\b|cover|insert|artwork|images only|source code|subtitles?/i;
const DEAD = /closed file ?host|dead link|expired|removed/i;

const MIRROR = /^[\s\-–|:•*·.,/()\[\]]*((alternat\w*|alt|mirrors?|or|and|link|server|option|download|here|instructions?|links?|via|from|on|host|use|\d{1,2}|[a-z0-9-]+\.(com|net|io|to|sc|org))[\s\-–|:•*·.,/()\[\]]*)*$/i;

// The first part's heading comes after the whole description: what follows "Download Instructions:", or a numbered line.
const firstHeading = s => (s.match(/(?:instructions?|links?)\s*:\s*(.+)$/i) || s.match(/(?:^|\s)(#?\d{1,3}[.):] .{2,80})$/) || ['', ''])[1].trim();

// The files a page or post offers: [{ label, mirrors: [url] }], one entry per part of the book. Links with nothing
// but "Mirror:" between them are the same file on other hosts; a heading, or a host coming round again, starts the
// next part. post: every outside link counts (a forum post holds nothing else); otherwise only files and known hosts.
// whole: false gives an audiobook's chapters even when the page has it as one file too.
export function filesOn(page, { kind = 'ebook', format = '', post = false, whole: one = true } = {}) {
    const site = siteOf(hostOf(page.url)), want = extsFor(kind);
    const seen = new Set();
    const links = page.items.filter(i => {
        if (!i.href || seen.has(i.href)) return false;
        const host = hostOf(i.href), ext = extOf(i.href);
        if (/\/wiki\//.test(i.href) || NOT_FILES.test(host) || DEAD.test(i.text) || NOT_BOOK.test(i.text)) return false;
        if (isFileHost(page.url) && siteOf(host) === site) return false; // the host's own menu
        const file = want.includes(ext) || (PACK_EXT.includes(ext) && /download|zip|rar|m4b|mp3|epub|all|complete/i.test(i.text + i.href));
        if (!(isFileHost(i.href) || file || (post && siteOf(host) !== site))) return false;
        seen.add(i.href);
        return true;
    });
    if (!links.length) {
        // An audiobook whose chapters each have a page of their own.
        const own = kind === 'audiobook' ? page.items.filter(i => i.href && siteOf(hostOf(i.href)) === site) : [];
        // A page may be linked twice, by a picture or "Listen" and by its name: the longer text is the name.
        const once = list => [...Map.groupBy(list, i => i.href).values()].map(l => l.reduce((a, b) => (b.text.length > a.text.length ? b : a)));
        const chapters = once(own.filter(i => /^(chapter|part|section|track|episode|book)\s+([ivxlc]+|\d+)\b/i.test(i.text)));
        // Or whatever they are called ("Stave I", a story's name), numbered pages under the book's own: /160/a-christmas-carol/2824/stave-i/
        const under = page.url.replace(/[?#].*$/, '').replace(/\/*$/, '/'), below = once(own.filter(i => i.href.startsWith(under) && /^\d+\/[\w-]+\/?$/.test(i.href.slice(under.length))));
        const parts = below.length >= chapters.length ? below : chapters.length > 2 ? chapters : [];
        return parts.map(c => ({ label: c.text, mirrors: [c.href] }));
    }
    // Files on the page itself, the easy case.
    const direct = links.filter(l => !isFileHost(l.href) && (want.includes(extOf(l.href)) || PACK_EXT.includes(extOf(l.href))));
    if (direct.length && !links.some(l => isFileHost(l.href))) {
        if (kind !== 'audiobook') {
            const order = [format, 'epub', 'azw3', 'mobi', 'pdf', ...BOOK_EXT, ...PACK_EXT];
            const best = direct.slice().sort((a, b) => order.indexOf(extOf(a.href)) - order.indexOf(extOf(b.href)));
            return [{ label: '', mirrors: [best[0].href] }];
        }
        // One file with the whole book beats its chapters.
        const whole = one && (direct.find(l => extOf(l.href) === 'm4b') || direct.find(l => PACK_EXT.includes(extOf(l.href))));
        if (whole && direct.filter(l => extOf(l.href) === extOf(whole.href)).length === 1) return [{ label: '', mirrors: [whole.href] }];
        const type = whole ? extOf(whole.href) : ['m4b', 'mp3', 'm4a', 'ogg', 'flac', 'opus', 'aac'].find(e => direct.some(l => extOf(l.href) === e));
        // 64 and 128 kbps versions of the same chapters: one set only.
        const set = direct.filter(l => extOf(l.href) === type), low = set.filter(l => /64kb|_64/i.test(l.href)), rest = set.filter(l => !low.includes(l));
        return (rest.length ? rest : low).map(l => ({ label: /^(download|mp3|play)?$/i.test(l.text) ? l.before.slice(-80) : l.text, mirrors: [l.href] }));
    }
    const parts = [];
    let label = '', cur = null;
    for (const l of links) {
        const between = l.before.replace(/\S*…|\S+\.{3}/g, '');
        const heading = !MIRROR.test(between);
        const again = cur && cur.mirrors.some(m => hostOf(m) === hostOf(l.href));
        if (!cur || heading || again) { cur = { label: cur || !post ? between.trim() : firstHeading(between), mirrors: [] }; parts.push(cur); }
        cur.mirrors.push(l.href);
    }
    // "Host A: part 1, part 2. Host B: part 1, part 2": the same number of links per host, one host after another.
    const runs = [];
    for (const l of links) { const h = hostOf(l.href), last = runs[runs.length - 1]; if (last && last.h === h) last.l.push(l.href); else runs.push({ h, l: [l.href] }); }
    if (runs.length > 1 && runs[0].l.length > 1 && new Set(runs.map(r => r.h)).size === runs.length && runs.every(r => r.l.length === runs[0].l.length))
        return runs[0].l.map((_, i) => ({ label: `Part ${i + 1}`, mirrors: runs.map(r => r.l[i]) }));
    return parts;
}

// ── Which button next ────────────────────────────────────────────────────────
const NEVER = /premium|sign ?up|sign ?in|log ?in|register|upgrade|high.?speed|fast(er)? download|vip|install|extension|report|dmca|abuse|upload(?!ed)|convert|watch\b|trailer|sample|preview|donate|subscri|buy|cart|price|checkout|advert|remove ads|telegram|vpn|player|manager|winrar|7-?zip|earn|make money|affiliate|language|cookie polic|privacy|terms|contact|faq|help|skip to|close|cancel|back to|(?<!your |free )copy|\border\b|accept (all|cookies)|add-?ons?\b|add to (chrome|firefox|edge)|(for|on) (windows|android|ios|mac|iphone)\b|desktop client|share|embed|print|rate|review|comment|app\b|audible|amazon|kindle unlimited/i;
const GOOD = [
    [/^(slow|free|regular|normal|standard|low speed|basic)[\s-]*(speed )?download\b|^download( \w+)? (for )?free\b|\bfree download\b/i, 60],
    [/^(create|generate|get|start|request|prepare)\b.*\b(download|link|file)\b/i, 55],
    [/^click here to (download|start|continue)|^download (now|file|link|here|audiobook|e?book|your file|the file|anyway|epub|pdf|mobi|mp3|zip|all)\b/i, 55],
    [/^download$/i, 50], [/^(continue|proceed|next step|next|i agree|agree|skip|skip ad)\b/i, 30], [/\bdownload\b/i, 40],
];
// What may be pressed on this page, best first: { n, score }. Things that lead to accounts, shops or apps never are.
export function rankButtons(page, { kind = 'ebook', format = '', title = '' } = {}) {
    // "Download The Help" is no help page: the book's own title does not count against a button that says what it does.
    const name = title && new RegExp(`(?<![\\p{L}\\p{N}])${RegExp.escape(title)}(?![\\p{L}\\p{N}])`, 'giu');
    const never = t => { const rest = name ? t.replace(name, ' ') : t; return NEVER.test(/\b(download|get|epub|pdf|mobi|mp3|m4b)\b/i.test(rest) ? rest : t); };
    const site = siteOf(hostOf(page.url)), want = extsFor(kind);
    return page.items.map(i => {
        const ext = i.href ? extOf(i.href) : '', outside = i.href && siteOf(hostOf(i.href)) !== site;
        const book = want.includes(ext) || PACK_EXT.includes(ext);
        if (never(i.text) || (PACK_EXT.includes(ext) && NOT_BOOK.test(i.text)) || (i.href && (/\/([\w-]*(premium|login|regist(er|ration)|sign-?up|upgrade)[\w-]*|contact|tos|dmca|faq|api|news|wiki)\b/i.test(i.href) || NOT_FILES.test(hostOf(i.href))))) return null;
        let score = 0;
        for (const [re, pts] of GOOD) if (re.test(i.text)) { score = pts; break; }
        if (book) score = Math.max(score, 40) + 30 + (ext === format ? 8 : 0);
        else if (i.file) score += 25;
        // A link off the site with no file in it is how adverts dress up as a download.
        else if (outside && !isFileHost(i.href)) score -= 45;
        if (i.form && score > 0) score += 8;
        if (i.sends) score = Math.max(score, 60);
        if (/\d(\.\d+)? ?(kb|mb|gb)\b/i.test(i.text)) score += 6;
        return { n: i.n, score };
    }).filter(Boolean).sort((a, b) => b.score - a.score);
}
// The rules' own answer, or -1 when two choices look alike or nothing looks right.
export function sureButton(ranked, page) {
    const [a, ...rest] = ranked;
    if (!a || a.score < 40) return -1;
    const same = (x, y) => { const p = page.items[x], q = page.items[y]; return p.href ? p.href === q.href : p.text.toLowerCase() === q.text.toLowerCase(); };
    const b = rest.find(x => !same(a.n, x.n));
    return !b || a.score - b.score >= 8 ? a.n : -1;
}
// How a button is recognised next time: its words, or where its link points, without what changes per file.
export const buttonKey = i => (i.text ? 't:' + i.text.toLowerCase().replace(/[\d.,]+ ?(kb|mb|gb|s|sec\w*)?\b/g, '#').slice(0, 60) : 'h:' + i.href.replace(/^https?:\/\/[^/]+/, '').replace(/[a-z0-9_-]{8,}/gi, '*').slice(0, 60));
// "Please wait 30 seconds": how long the page says it still wants, 0 when it does not.
export function waitOn(text) {
    const m = String(text || '').match(/(?:wait|seconds?|remaining|ready in|starts? in|timer)\D{0,25}?(\d{1,3})\b|\b(\d{1,3})\s*(?:s|secs?|seconds?)\b/i);
    const n = m ? Number(m[1] || m[2]) : 0;
    return n > 0 && n <= 300 ? n : 0;
}
// The page says the file is gone, so waiting or pressing on is no use. In the words hosts use, each language by itself;
// "if a file was deleted, ..." is advice, not news.
const GONE = new RegExp([
    /\b(file|book|link|topic|item)( (that )?you('re| are| were)? (looking for|requested|trying to \w+))?( (could|can|may|might|does|do|was|were|is|are|has|have|had|been|be|already|cannot|can't|couldn't|doesn't|isn't|not))* ?(not found|be found|deleted|removed|expired|no longer (available|exists?|here)|exist\b(?<=(not|n't) exist)|(?<=(not|n't) )available|(?<=(not|n't) )valid)/,
    /\b(no such file|invalid or deleted file|(page|file) not found|error 404|404 not found)\b/,
    /\b(archivo|fichero|libro|enlace|página)( solicitad[oa])?( (no|ha|sido|fue|está|se|ya|existe))* ?(encontrad[oa](?<=\bno( (ha|sido|fue|está|se))* encontrad[oa])|eliminad[oa]|borrad[oa]|caducado|(?<=no )existe\b)/,
    /\b(arquivo|ficheiro|livro|página)( (não|foi|está|ser))* ?(encontrad[oa](?<=\bnão( (foi|está|ser))* encontrad[oa])|removid[oa]|excluíd[oa]|apagad[oa]|(?<=não )existe\b)/,
    /\b(fichier|livre|lien|page)( (a|été|n'a|pas|est))* ?(introuvable|supprimée?|trouvée?|expiré|n'existe (pas|plus))/,
    /\b(datei|seite|buch)( (wurde|ist|nicht|leider|mehr))* ?(gefunden(?<=nicht gefunden)|gelöscht|entfernt|existiert nicht)/,
    /\b(file|pagina)( (è|stato|stata|non))* ?(trovat[oa](?<=non trovat[oa])|eliminat[oa]|rimoss[oa]|cancellat[oa]|non esiste)/,
    /(файл|страница|книга)( (был|была|не))* ?(не найден[ао]?|удал[её]н[ао]?|не существует)/,
].map(r => r.source).join('|'), 'i');
const NOT_NEWS = /\b(if|when|once|unless|until|whether|why|si|cuando|se|quando|wenn|falls)\b|если|когда/i;
export const saysGone = text => { const t = String(text || '').replace(/\s+/g, ' '), m = GONE.exec(t); return !!m && !NOT_NEWS.test(t.slice(0, m.index).split(/[.!?:;|]/).pop()); };
export const fileGone = page => /^\W*(error )?404\b/i.test(page.title) || saysGone(page.title) || saysGone(page.text.slice(0, 1500));
// The same for an answer fetched plainly. A busy site, a bot check and a login page say nothing about the file; LibGen's
// server error does ("File not found in DB").
export const answerGone = (status, body = '') => status === 404 || status === 410 || (status === 500 && /\bfile not found\b/i.test(body));
export const needsAccount = page => /only (for )?premium|premium (users|members|account)s? only|you (must|need to) (be )?(log|sign|register|upgrade)|available (only )?(for|to) (premium|registered)/i.test(page.text.slice(0, 3000));
// So many files a day, or one every two hours: later it works again.
export const usedUp = page => /reached (the|your) ((daily|hourly) )?(downloads? )?limit|daily downloads? limit/i.test(page.text.slice(0, 3000));

// ── Titles and details ───────────────────────────────────────────────────────
const clean = s => String(s || '').replace(/\s+/g, ' ').replace(/\s+([,;:)])/g, '$1').replace(/\(\s+/g, '(').replace(/^[\s\-–,:|]+|[\s\-–,:|]+$/g, '');
const UNIT = { kb: 1e3, mb: 1e6, gb: 1e9 };

// "Title (Series Book 2) by Author (.M4B)", as uploaders write it. Only fills in what is there.
export function splitTitle(raw) {
    let t = clean(raw);
    const out = { title: t, author: '', series: '', format: '', narrator: '', year: '' };
    let m;
    const formats = [];
    while ((m = t.match(/\s*[([]\s*((?:\.?(?:epub|pdf|mobi|azw3?|fb2|djvu|cbz|cbr|m4b|m4a|mp3|flac|zip|rar)\s*[/,+&]?\s*)+)[)\]]\s*\+?\s*$/i))) { formats.unshift(...m[1].toLowerCase().match(/[a-z0-9]+/g)); t = t.slice(0, m.index).trim(); }
    out.format = formats[0] || '';
    if ((m = t.match(/[\s,(/-]*\b(?:narrated|read) by:?\s+([^()]+?)\)?$/i))) { out.narrator = clean(m[1]); t = t.slice(0, m.index).trim(); }
    // The last "by" is the author's: titles may hold one of their own ("Bird by Bird by Anne Lamott").
    const by = t.toLowerCase().lastIndexOf(' by ');
    if (by > 0) {
        let a = t.slice(by + 4);
        // Whatever follows the name in brackets belongs to the book: "by Jenna Black ( Nikki Glass 03)".
        const tail = a.match(/\s*\(([^)]*)\)\s*$/);
        if (tail) { a = a.slice(0, tail.index); if (/\d/.test(tail[1]) && !/^(19|20)\d\d$/.test(tail[1].trim())) out.series = clean(tail[1]); }
        const more = a.match(/^(.+?),\s+(.+\bseries\b.*|.*\bbook \d.*)$/i);
        if (more) { a = more[1]; out.series = out.series || clean(more[2]); }
        // "Step by Step" has no author.
        if (a && a.length < 90 && !t.slice(0, by).toLowerCase().endsWith(a.trim().toLowerCase()) && /[A-Z\u00C0-\uFFFF]/.test(a)) { out.author = clean(a); t = t.slice(0, by).trim(); }
    }
    if ((m = t.match(/\s*[([]((?:19|20)\d\d)[)\]]\s*$/))) { out.year = m[1]; t = t.slice(0, m.index).trim(); }
    if ((m = t.match(/\s*[([]([^()[\]]*(?:\bbooks?\b|\bvol(?:ume)?\b|#|\bseries\b|\b\d+(?:\.\d)?(?=[)\]]))[^()[\]]*)[)\]]\s*$/i))) { out.series = out.series || clean(m[1]); t = t.slice(0, m.index).trim(); }
    out.title = clean(t) || clean(raw);
    return out;
}

// Who wrote it, on a book's own page: "Dracula" by Bram Stoker in its title, or the line under the book's name.
export function pageAuthor(page, title) {
    const same = s => clean(s.replace(/["“”]/g, '')).toLowerCase() === clean(title).toLowerCase();
    const t = splitTitle(page.title.replace(/["“”]/g, '').replace(/\s+([-–—|•]|free at)\s.*$/i, ''));
    if (t.author && same(t.title)) return t.author;
    const lines = page.text.split('\n').map(l => l.trim()), i = lines.findIndex((l, n) => same(l) && lines[n + 1]);
    const m = i >= 0 && lines[i + 1].match(/^(?:by:? )?(\p{Lu}[\p{L}.'’-]*(?: (?:\p{Lu}[\p{L}.'’-]*|de|van|von|der|la|le|du|da)){1,4})(?:, \d{4})?$/u);
    return m && !/\b(add|read|download|free|buy|share|books?|home|the|more|now|online|e?pub|pdf|search|about|chapter|part|menu|sign|log)\b/i.test(m[1]) ? m[1] : '';
}

// What a post says about its file: "Requirements: .M4B reader, 762 MB, 10 hrs 15 min", "Narrated by ...", "Year: 2019".
export function postDetails(text) {
    const s = String(text || ''), head = s.slice(0, 1500), out = {};
    // The first line repeats the title, often in full where the topic's own was cut short.
    const first = splitTitle(s.split('\n')[0].slice(0, 300));
    if (first.author) for (const k of ['title', 'author', 'series', 'narrator', 'year']) if (first[k]) out[k] = first[k];
    const line = (head.match(/(?:requirements?|size|file ?size|format)\s*:?[^\n]*/i) || [''])[0] || '';
    let m = (line + '\n' + head).match(/\b(\d+(?:[.,]\d+)?)\s*(kb|mb|gb)\b/i);
    if (m) out.filesize = Math.round(Number(m[1].replace(',', '.')) * UNIT[m[2].toLowerCase()]);
    if ((m = head.match(/\b(\d{1,3})\s*(?:hrs?|hours?|h)\b(?:\s*(?:and|,)?\s*(\d{1,2})\s*(?:mins?|minutes?|m)\b)?/i))) out.length = `${m[1]} h${m[2] ? ` ${m[2]} min` : ''}`;
    if ((m = head.match(/\b(\d{2,3})\s*kbps\b/i))) out.bitrate = `${m[1]} kbps`;
    // "narrated by the storyteller of the last one, and can be" is about the story; a long cast is cut after a whole name.
    if ((m = head.match(/\b(?:narrated by|read by|narrators?)\s*:\s*([^\n()/|]{3,70})/i) || head.match(/\b(?:[Nn]arrated|[Rr]ead|NARRATED|READ) (?:[Bb]y|BY)\s+(\p{Lu}[^\n()/|]{2,69})/u))) out.narrator = clean((m[1].length < 70 ? m[1] : m[1].replace(/,[^,]*$/, '')).replace(/\s+(requirements?|overview|length|format|size)\b.*$/i, ''));
    if ((m = head.match(/\b(?:published|release(?:d| date)?|publication date|year)\s*:?[^\n\d]{0,20}(?:\w+ \d{1,2},? )?((?:19|20)\d\d)\b/i))) out.year = m[1];
    if ((m = head.match(/\bseries\s*:\s*([^\n]{2,80})/i))) out.series = clean(m[1]);
    if (/\babridged\b/i.test(head)) out.abridged = !/\bunabridged\b/i.test(head);
    return out;
}

// ── What arrived ─────────────────────────────────────────────────────────────
// The type a file's own first bytes say it is, whatever it is called. '' for anything that is no book, audio or
// archive (a program, a web page), which is thrown away. head: a Buffer of at least 80 bytes, better 4 KB.
export function sniff(head, name = '') {
    const b = Buffer.from(head), ascii = b.toString('latin1'), ext = (String(name).match(/\.([a-z0-9]{2,4})$/i) || ['', ''])[1].toLowerCase();
    if (ascii.startsWith('PK\x03\x04')) {
        if (ascii.includes('application/epub+zip')) return 'epub';
        // An Office file or an app is a zip too.
        if (/AndroidManifest|META-INF\/MANIFEST|\[Content_Types\]|\.exe|\.scr|\.msi/i.test(ascii.slice(0, 4096)) || /^(apk|jar|exe|msi)$/.test(ext)) return ext === 'docx' ? 'docx' : '';
        return ext === 'cbz' || ext === 'epub' ? ext : 'zip';
    }
    if (ascii.startsWith('%PDF-') || /%PDF-/.test(ascii.slice(0, 1024))) return 'pdf';
    if (ascii.startsWith('Rar!\x1a\x07')) return ext === 'cbr' ? 'cbr' : 'rar';
    if (ascii.startsWith('7z\xbc\xaf\x27\x1c')) return '7z';
    if (ascii.slice(60, 68) === 'BOOKMOBI') return ['azw3', 'azw', 'mobi'].includes(ext) ? ext : 'mobi';
    if (ascii.slice(0, 8) === 'AT&TFORM') return 'djvu';
    if (/^\ufeff?\s*<\?xml/.test(b.toString('utf8').slice(0, 100)) && /<FictionBook/i.test(ascii)) return 'fb2';
    if (ascii.slice(4, 8) === 'ftyp') return /M4B|M4A|mp4|isom|dash|qt/i.test(ascii.slice(8, 40)) ? (ext === 'm4a' ? 'm4a' : ext === 'mp4' ? '' : 'm4b') : '';
    if (ascii.startsWith('ID3')) return 'mp3';
    if (ascii.startsWith('fLaC')) return 'flac';
    if (ascii.startsWith('OggS')) return ext === 'opus' ? 'opus' : 'ogg';
    if (b[0] === 0xff && (b[1] & 0xe0) === 0xe0 && (b[1] & 0x06)) return 'mp3';
    if (b[0] === 0xff && (b[1] & 0xf6) === 0xf0) return 'aac';
    return '';
}
// What a site sent in place of the file ("You have reached your daily limit"), or a program. Only for formats that never look like
// that: a book is not refused on a doubt.
export const notBook = (head, format) => {
    const text = Buffer.from(head).toString('latin1');
    return [...BOOK_EXT, ...AUDIO_EXT, ...PACK_EXT].includes(format) && format !== 'fb2' && !sniff(head) && (/^(MZ|\x7fELF)/.test(text) || !/[\0-\x08\x0e-\x1a\x1c-\x1f]/.test(text));
};
// Is that a file this kind of book comes in?
export const fits = (type, kind) => PACK_EXT.includes(type) || extsFor(kind).includes(type) || (kind !== 'audiobook' && type === 'docx');
