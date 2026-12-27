// Tidies what the libraries send: names as "First Last", one way of writing each author, titles without the author,
// format or bit rate stuck to them. Only text that is there is moved or dropped, nothing is added. No network.
// doubtful() lists the few titles these rules cannot settle, for the local model (ai.js pickAuthor).
import { remember } from './rename.js';

// "LA Ã“RBITA", "aÃ±os", "itâ€™s": UTF-8 that a library read as Latin-1 or Windows-1252. Only pairs that spell a letter or a
// mark in UTF-8 are put right, and not a capital that merely ends its word before a quote or dash ("„SPAß“", "MAÇÃ…").
const WIN = '€\x81‚ƒ„…†‡ˆ‰Š‹Œ\x8dŽ\x8f\x90‘’“”•–—˜™š›œ\x9džŸ', utf8 = new TextDecoder('utf-8', { fatal: true });
const SCRAMBLED = new RegExp(`[Â-ÅÎ-Ñ][\x80-\xbf${WIN}]|â[\x80-\xbf${WIN}]{2}`, 'g');
const unscramble = s => s.replace(SCRAMBLED, (m, i) => {
    if (/[^ÐÑ][…‘’“”–—«»]$/.test(m) && m.length === 2 && !/\p{L}/u.test(s[i + 2] || '')) return m;
    try { return utf8.decode(Uint8Array.from(m, c => (WIN.includes(c) ? 0x80 + WIN.indexOf(c) : c.charCodeAt(0)))); } catch (e) { return m; }
});
const clean = remember(s => unscramble(String(s || '')).replace(/&amp;/g, '&').replace(/&#0?39;|&rsquo;/g, "'").replace(/&quot;/g, '"').replace(/``(.+?)(?:``|'')/g, '"$1"').replace(/\s+/g, ' ').trim());
const fold = remember(s => String(s || '').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim());
const wordsKey = remember(s => fold(s).split(' ').sort().join(' '));
const PARTICLE = /^(de|da|do|dos|del|della|di|du|la|le|van|von|der|den|ten|ter|bin|ibn|al|el|y|e|st\.?)$/i;
const SUFFIX = /^(jr|sr|ii|iii|iv|ph\.?d|m\.?d|esq|dr|prof)\.?$/i;
const NOBODY = /^(unknown( author)?|n\/?a|none|null|anonymous author|author|desconocido|it-?ebooks|storynory|https?:.*|kh[oô]ng r[oõ]|-|\.|(www\.)?[\w-]+(\.[\w-]+)*\.(com|net|org|app|info|vn|ru|io))$/i;
const ORG = /\b(library|office|university|press|books|institute|society|committee|department|ministry|museum|company|inc|ltd|publishing|editors?|staff|team|association|college|school|gutenberg|libretexts)\b/i;
const SUBJECT = /^(physics|mathematics|maths?|science|chemistry|biology|history|philosophy|(non-?)?fiction|classics|poetry|religion|engineering|medicine|economics|psychology|general|literature|computers?)$/i;
const PATRONYM = /^\S+ .*\p{Script=Cyrillic}{2}(?:[оеё]вич|[иь]ич|[оеё]вна|ична)$/u; // "Лев Николаевич"
const count = s => s.split(' ').filter(w => w && !PARTICLE.test(w)).length;
// "FRANK HERBERT" and "frank herbert" as names are written; anything of mixed case is left alone.
const nameCase = s => (s !== s.toUpperCase() && s !== s.toLowerCase()) || !/[a-z]{3}/i.test(s) ? s : s.toLowerCase().replace(/(^|[\s.'’-])(\p{L})/gu, (m, a, b) => a + b.toUpperCase()).replace(/ (De|Da|Do|Dos|Del|Di|Du|La|Le|Van|Von|Der|Den|Y|E)(?= )/g, m => m.toLowerCase());
const flip = (last, first) => /^(of|the) \p{Lu}/u.test(first) ? `${last} ${first}` : `${first} ${last}`; // "William, of Malmesbury"

// The people in an author field, each as "First Last".
export const authorsOf = remember(raw => {
    let s = clean(raw).replace(/\{[^}]*\}/g, ' ').replace(/\s*\|.*$|\s+(?:[-–—]|--)\s.*$|[\s(]*\b(?:translated|edited|narrated|revised|traduit|traducido) (?:by|par|por)\b.*$|[\s,(]+(?:trans|transl|tr)\. .*$/i, '');
    // "Dostoyevsky【陀思妥耶夫斯基】, Fyodor": the same name again in another script.
    if (/[A-Za-z]{3}/.test(s)) s = s.replace(/[(（【[「]\s*[^()（）【】[\]「」]*[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af][^()（）【】[\]「」]*[)）】\]」]?/g, ' ').replace(/\s+,/g, ',').trim();
    if (/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/.test(s)) return [s]; // other scripts have their own order
    if (s.replace(/\[[^\]]*\]?/g, '').trim()) s = s.replace(/\[[^\]]*\]?/g, ' ').trim(); // "George Orwell [Orwell; George]"
    if (!s || NOBODY.test(s)) return [];
    if (/^(varios( autores)?|autores varios|various( authors)?|multiple authors|autori vari|collectifs?|verschiedene( autoren)?|коллектив|vv\.? ?aa\.?|aa\.? ?vv\.?)$|коллектив авторов/i.test(s.trim())) return ['Various authors'];
    s = s.replace(/,\s*(?:(?:sir|dame|lord|lady|saint|baron(?:ess)?|graf|comte)\.?|(?:emperor|empress|king|queen|prince(?:ss)?|duke|duchess|earl|count(?:ess)?|bishop) of [^,;]+)(?=\s*(?:[,;]|$))/gi, ''); // "Doyle, Arthur Conan, Sir, 1859-1930"
    // "Emperor of Rome Hadrian"; "Review by: Ann Example"; "Издатель: ..." is who published it.
    s = s.replace(/(^|;\s*)(?:[Ee]mperor|[Ee]mpress|[Kk]ing|[Qq]ueen) of (?:the )?\p{Lu}\p{L}+ (?=\p{Lu})/gu, '$1').replace(/,\s*\d{2,3}\??\s*-\s*\d{2,3}\??(?:\s*[AB]\.? ?[CD]\.?)?(?=\s*(?:[,;]|$))/g, '').replace(/^review(?:ed)? by:?\s+/i, '').replace(/[,;]\s*(?:издатель|publisher|éditeur|editorial)\s*:.*$/i, '');
    // Subjects filed among the people: "Rome / History / Empire, 30 B.C.-476 A.D;Harper, Kyle", "(Fictitious character) Victor Frankenstein".
    const filed = s.split(/\s*;\s*/), subject = filed.filter(x => / \/ |^\(fictitious|\(fictitious character\)/i.test(x)), places = new Set(subject.map(x => x.split(/ \/ /)[0]));
    if (subject.length && filed.length > 1) { const rest = filed.filter(x => !subject.includes(x) && !places.has(x.replace(/\s*\([^)]*\)$/, ''))); if (rest.length) s = rest.join('; '); }
    // Years of birth and death end a name: "Dostoyevsky, Fyodor, 1821-1881, Garnett, Constance Black, 1862-1946".
    s = s.replace(/(\b1\d{3}\??\s*-\s*(?:[12]\d{3})?\)?)\. [^;]*$/, '$1').replace(/[,(]?\s*\b(?:b\.\s*|d\.\s*)?1\d{3}\??\s*-\s*(?:[12]\d{3})?\??\)?\.?,?/g, ';').replace(/\b(\p{Lu})\.(?=\p{Lu})/gu, '$1. ');
    // "Weir; Andy" and "Dostoyevsky; Fyodor; author; Ready; Oliver; translator": one name in two halves.
    const halves = s.split(/\s*;\s*/).map(x => x.replace(/^[\s.,]+/, '')).filter(x => /\p{L}/u.test(x) && !NOBODY.test(x) && !/^(author|translator|editor|illustrator|writer.*|narrator|auteur|autora?|tradu\w+)\b/i.test(x));
    const bare = halves.map(h => h.replace(/\s*\([^)]*\)/g, ''));
    if (halves.length > 1 && halves.length % 2 === 0 && !s.includes(',') && (bare.every((h, i) => i % 2 || !h.includes(' ')) && bare.some((h, i) => i % 2 && (!h.includes(' ') || /^(\p{Lu}\.?\s*)+$/u.test(h) || count(h) < 4))
        // "Ruiz Zafón; Carlos", "de Saint-Exupéry; Antoine", but not "William Shakespeare; SparkNotes"
        || bare.every((h, i) => (i % 2 ? /^(\p{Lu}[\p{Ll}'’-]+(-\p{Lu}\p{Ll}+)?( \p{Lu}\.?)*|(\p{Lu}\.? ?)+)$/u.test(h) : count(h) <= 2)))) s = halves.map((h, i) => h + (i % 2 ? ';' : ', ')).join('');
    // "Franz Kafka, Spark Publishing": who wrote it, then who published it.
    if ([...s.split(/\s*[,;]\s*/), ...s.split(/\s*;\s*/)].some(x => x.includes(' ') && !ORG.test(x))) s = s.replace(/(^|[,;])[^,;]*\b(?:publish(?:ing|ers?)|publications|press|books|editions?)\s*(?=[,;]|$)/gi, '$1');
    const people = [];
    const add = (name, helper) => {
        if (!/[([]/.test(name)) name = name.replace(/[)\]]/g, '');
        name = nameCase(clean(name).replace(/^[\s,.;:&-]+|[\s,;:&-]+$/g, '').replace(/^(written )?by:?\s+/i, ''));
        // "J R R Tolkien", "J. R. R. Tolkien": J.R.R. Tolkien
        name = name.replace(/(^|\s)(\p{Lu})(?=\s|$)/gu, '$1$2.').replace(/(?<=(?:^|[\s.])\p{Lu}\.)\s+(?=\p{Lu}\.)/gu, '');
        // "Tolkien J.R.R.", "Толстой Л.Н.", "Сологуб Ф.", "Толстой Лев Николаевич": the last name first, as catalogues have it.
        name = name.replace(/^(\p{Lu}[\p{L}'’-]{2,}) ((?:\p{Lu}\.){2,})$/u, '$2 $1').replace(/^(\p{Script=Cyrillic}{3,}) (\p{Lu}\.)$/u, '$2 $1');
        if (PATRONYM.test(name) && !PATRONYM.test(name.replace(/ \S+$/, ''))) name = name.replace(/^(\S+) (\S+ \S+)$/, '$2 $1');
        name = name.replace(/^(?:Sir|Dame) (?=\S+ \S)/, ''); // "Doyle, Arthur Conan, Sir" loses it too
        name = name.replace(/^(\S+ .+) \1$/, '$1'); // "Frank Herbert Frank Herbert"
        if (name && /\p{L}/u.test(name) && !NOBODY.test(name)) people.push({ name, helper });
    };
    // "Office of Film and Literature Classification" is one.
    for (let part of ORG.test(s) && !/[;/&]/.test(s) ? [s] : s.split(/\s*[;/&]\s*|\s+(?:and|y|und|et)\s+(?=\p{Lu})/u)) {
        const role = part.match(/[([]([^)\]]*)[)\]]?/);
        if (role && /^about$/i.test(role[1])) continue; // whom the book is about
        const helper = !!role && /transl|trad|narrat|illustr|edit|compil|introd|foreword|adapt|contrib|colou?r|letter|design|pencil|inker/i.test(role[1]);
        part = clean(part.replace(/\s*[([][^)\]]*[)\]]?/g, ' ')).replace(/^((?:\p{Lu}\.\s*)+),(?=\s*\p{Lu}\p{Ll}+$)/u, '$1'); // "J.R.R., Tolkien"
        let bits = part.split(/\s*,\s*/).filter(Boolean);
        if (bits.length > 1 && bits.some(b => !SUBJECT.test(b))) { bits = bits.filter(b => !SUBJECT.test(b)); part = bits.join(', '); } // "Ludwig Boltzmann, Physics"
        if (bits.length > 2) bits = bits.filter(b => !/^(ph|d|m)\.? ?(d|sc)\.?$/i.test(b)); // "Ann Example, Ph.D., Bo Example"
        const tail = bits.length > 1 && SUFFIX.test(bits[bits.length - 1]) ? bits.pop() : '';
        if (bits.length < 2 || ORG.test(part)) { add(bits.length < 2 ? part.replace(/,\s*/, tail ? ' ' : ', ') : part, helper); continue; }
        // "Herbert, Frank" or "García Márquez, Gabriel", also several in a row; "Brian Herbert, Kevin J. Anderson" is a list.
        const pairs = bits.length % 2 === 0 && bits.every((b, i) => (i % 2 ? count(b) <= 3 : count(b) <= 2)) && bits.some((b, i) => i % 2 === 0 && count(b) === 1 || i % 2 === 1 && count(b) === 1);
        if (pairs) for (let i = 0; i < bits.length; i += 2) add(flip(bits[i], bits[i + 1]) + (tail ? ' ' + tail : ''), helper);
        else for (const b of bits) add(b, helper);
    }
    // Translators and the like only when there is nobody else.
    let main = people.some(p => !p.helper) ? people.filter(p => !p.helper) : people; const seen = new Set();
    if (main.some(p => looksLikeName(p.name))) main = main.filter(p => !/\be-?books?\b/i.test(p.name)); // "Mary Shelley, Standard eBooks"
    main = main.filter(p => p.name.includes(' ') || !main.some(q => q.name.split(' ').slice(1).includes(p.name))); // "Рыбас, ; Рыбас, Святослав"
    return main.map(p => p.name).filter(n => { const k = wordsKey(n); return !seen.has(k) && seen.add(k); });
});

// "es", "spa", "español", "SPANISH": Spanish. '' for what is no language ("htm").
export const english = new Intl.DisplayNames(['en'], { type: 'language', fallback: 'none' });
const LANG_NAMES = new Map([['malaysian', 'Malay'], ['brazilian portuguese', 'Portuguese (Brazil)'], ['traditional chinese', 'Chinese (Traditional)'], ['simplified chinese', 'Chinese (Simplified)'], ['mandarin', 'Chinese'], ['castellano', 'Spanish'], ['castilian', 'Spanish'], ['multiple languages', 'Several languages'], ['multilingual', 'Several languages']]);
const AZ = [...'abcdefghijklmnopqrstuvwxyz'];
for (const code of AZ.flatMap(a => AZ.map(b => a + b))) {
    const name = english.of(code);
    if (!name || /unknown/i.test(name)) continue;
    const own = new Intl.DisplayNames([code], { type: 'language', fallback: 'none' }).of(code);
    for (const n of [name, own]) if (n && !LANG_NAMES.has(fold(n))) LANG_NAMES.set(fold(n), name);
}
const oneLanguage = s => {
    if (LANG_NAMES.has(fold(s))) return LANG_NAMES.get(fold(s));
    let n = ''; if (/^[a-z]{2,3}([-_][a-z]{2,4})?$/i.test(s)) try { n = english.of(s.replace('_', '-')) || ''; } catch (e) { /* no code */ }
    return /unknown|no linguistic/i.test(n) ? '' : LANG_NAMES.get(fold(n)) || n;
};
export const languageOf = remember(raw => {
    const s = clean(raw).replace(/[[\]().]/g, '');
    if (!s || LANG_NAMES.has(fold(s))) return LANG_NAMES.get(fold(s)) || '';
    const all = s.split(/[\s,;/&+|]+/).map(oneLanguage);
    if (all.every(Boolean)) return [...new Set(all)].join(', ');
    return /^\p{L}[\p{L} ]{3,}$/u.test(s) ? s[0].toUpperCase() + s.slice(1) : '';
});
// A series as its bare name and number: "Crónicas de Dune 1", "The Dune Chronicles, Book 01" and "Dune #1" are all "Dune 1".
const KIND = 'chronicles?|cr[oó]nicas?|chroniques?|cronache|chroniken|saga|series?|serien?|cycle|ciclo|trilog(?:y|[ií]a|ie)|(?<!graphic )novels?|books|tetralogy';
export function seriesOf(raw) {
    const s = clean(raw).split(/\s+\/\s+/)[0].replace(/\s*\((?:The|An?)\)/, '').replace(/^[\s([]+/, '').replace(/^([^([]*?)[\s)\]]+$/, '$1')
        .replace(/^(.+?,? book \d{1,3}(?:\.\d)?), .+ \d{1,3}$/i, '$1').replace(/[\s,:-]+(?:book )?part \d+ of \d+\b.*$/i, ''); // "Moons, Book 4, The Tides Saga, Book 7", "Moons Series, Book Part 2 of 3"
    const m = s.match(/^(.*?)[\s,:#([-]*(?:(?<!\p{L})(?:books?|libros?|livre|buch|band|vol(?:ume|umen)?|tom[eo]?|part|t|no|n[º°]?)(?!\p{L})\.?|№)?\s*#?\s*(?<!\d\.?)(\d{1,3}(?:\.\d+)?(?:\s*[-–]\s*\d{1,3})?)[\s)\]]*$/iu);
    let name = clean(m ? m[1] : s), num = m ? m[2].replace(/\s*[-–]\s*/, '-').split('-').map(n => String(+n)).join('-') : '';
    const whole = name;
    name = name.replace(new RegExp(`^(?:(?:the|las?|los|les?|die)\\s+)?(?:${KIND})\\s+(?:of|de|del|di|du|des|von|d['’])\\s*(?:(?:the|la|el|los|las|les?)\\s+)?`, 'i'), '');
    for (let was; was !== name;) { was = name; name = name.replace(new RegExp(`[\\s,:-]+(?:${KIND})$`, 'i'), ''); }
    if (name !== whole) name = name.replace(/^the\s+/i, ''); // "The Dune Chronicles"
    if (!/\p{L}{2}/u.test(name)) name = whole;
    if (num === '0') num = ''; // how some libraries mark the complete set
    return { name, num, key: fold(name).replace(/^(the|el|la|los|las|le|les|der|die|das) /, '') };
}
// Titles in English get one way of using capitals; words with capitals of their own ("eBook", "BBC") are left alone.
const SMALL = /^(an?|and|as|at|but|by|for|from|in|into|nor|of|on|or|the|to|with)$/i;
const FOREIGN = /(^|\s)(le|la|les|et|du|des|avec|dans|el|los|las|der|das|und|il|di|del)(?=\s)/i;
const titleCase = t => FOREIGN.test(t) ? t : t.replace(/[\p{L}\p{M}\p{N}'’]+/gu, (w, i) => {
    const start = !i || /[:.!?([{"“‘/–—·-]\s*$/.test(t.slice(0, i)), end = !/[\p{L}\p{N}]/u.test(t.slice(i + w.length));
    if (/-$/.test(t.slice(0, i)) && !/\s-$/.test(t.slice(0, i))) return w; // the second half of "Half-blood"
    if (w === 'v' || w === 'vs') return w;
    if (/^The$/.test(w) && /[,;]\s*$/.test(t.slice(0, i))) return w; // titles in a row
    if (w === 'of' && /^\s*\d/.test(t.slice(i + 2))) return w; // "(of 2)"
    if (SMALL.test(w) && !start && !end) return /^A$/.test(w) || w === w.toUpperCase() ? w : w.toLowerCase();
    return /^\p{Ll}+(['’]\p{Ll}+)?$/u.test(w) ? w[0].toUpperCase() + w.slice(1) : w;
});
const JUNK = /\s*[-:,|]?\s*[([]?\b\d{2,3}\s?k(?:bp|p|b)s\b[)\]]?(?:\s+(?:stereo|mono))?|\s*[([](?:epub|pdf|mobi|azw3?|mp3|m4b|retail|ebook|audiobook|unabridged|abridged|v\d(?:\.\d)?|z-?lib(?:rary)?(?:\.\w+)?|libgen(?:\.\w+)?|pdfdrive(?:\.com)?|oceanofpdf(?:\.com)?)(?:[\s,/+]+(?:epub|pdf|mobi|azw3?|mp3|m4b))*[)\]]|\.(?:epub|pdf|mobi|azw3?|mp3|m4b|zip|rar)$/gi;
// "- sachnoi.app", "[SachNoi.vn]", "epdf.pub_": where it was copied from.
const SITE = /\s+[-–|]\s+(?:www\.)?[\w-]+(?:\.[\w-]+)*\.(?:com|net|org|app|info|vn|io|pub)$|\s*[([]\s*(?:www\.)?[\w-]+(?:\.[\w-]+)*\.(?:com|net|org|app|info|vn|io|pub)\s*[)\]]|^e?pdf\.(?:pub|com|tips)[\s_-]+/gi;
const looksLikeName = n => /^\p{Lu}[\p{L}.'’-]*(?: (?:[\p{Lu}\p{Lo}][\p{L}.'’-]*|\p{L}\.?|d['’]\p{L}+|al-\p{L}+|de|da|do|dos|das|del|della|di|du|la|le|van|von|vom|zu|der|den|ten|ter|bin|ibn|al|el|of|af|av)){1,4}$/u.test(n) && !ORG.test(n) && !/['’]s( |$)|(^| )(the|and|with|for|from|to|in|on|an?|my) /i.test(n);
// A note about the recording or edition, never a name: "Full Cast Recording", "Part One", "A Tale", "Spanish Edition".
const LABEL = /^(an?|the) [\p{L}-]+$|\d|\b(full|cast|record\w*|audio\w*|mp3|m4b|retail|epub|pdf|part|book|books|volume|vol|series|saga|collection|complete|set|edition|edici\w+|version|novel|novela|roman|stor(y|ies)|tales?|poems?|plays?|guide|unit|workbook|summary|notes|unabridged|abridged|h\w+rbuch|drama\w*|radio|illustrated|annotated|translat\w+|english|spanish|espa\w+ol|french|fran\w+ais|german|deutsch|italian\w*|russian|hindi|portugu\w+|dutch|polish|chinese|japanese)\b/iu;
const sayAs = (name, how) => how.get(wordsKey(name)) || name;
// Tidies a whole answer at once, in place: how most results write a name settles the ones that have it the wrong way round.
export function tidyAll(list) {
    const votes = new Map();
    // What the library wrote, kept off the answers sent to the page.
    for (const r of list) if (!r.raw) {
        if (r.year) r.year = (String(r.year).match(/\b(1\d|20)\d\d\b/) || [''])[0]; // "101" is no year
        // No title is that long, and the patterns below take ages over one made to be.
        for (const k of ['title', 'author', 'series', 'narrator']) if (String(r[k] || '').length > 500) r[k] = String(r[k]).slice(0, 500);
        Object.defineProperty(r, 'raw', { value: { title: r.title, author: r.author, series: r.series || '', language: r.language || '' } });
    }
    const placed = putInPlace(list), said = r => placed.get(r) || r.raw;
    for (const r of list) {
        for (const n of authorsOf(r.byAi ? r.author : said(r).author)) { const k = wordsKey(n), v = votes.get(k) || votes.set(k, new Map()).get(k); v.set(n, (v.get(n) || 0) + (/[,;]/.test(said(r).author) && !said(r).author.includes(n) ? 2 : 1)); }
    }
    // "Emma - Jane Austen", "Persuasion - Jane Austen": a name that ends several titles wrote them, unless titles are
    // more often about it ("The Return of Sherlock Holmes").
    const ends = new Map();
    for (const r of list) {
        const p = clean(said(r).title).split(/\s+[-–—]\s+/), n = p.pop();
        if (p.length && !LABEL.test(n) && looksLikeName(n)) ends.set(n, (ends.get(n) || new Set()).add(fold(p.join(' '))));
    }
    for (const [n, titles] of ends) {
        const about = new Set(list.map(r => fold(clean(said(r).title).replace(/\s+[-–—]\s+[^-–—]*$/, ''))).filter(t => ` ${t} `.includes(` ${fold(n)} `)));
        if (titles.size > 1 && titles.size > about.size && !votes.has(wordsKey(n))) votes.set(wordsKey(n), new Map([[n, 1]]));
    }
    const how = new Map([...votes].filter(([k]) => k.includes(' ')).map(([k, v]) => { const s = [...v].sort((a, b) => b[1] - a[1]); return [k, s.length > 1 && s[0][1] === s[1][1] ? '' : s[0][0]]; }));
    const known = [...votes].filter(([k]) => k.includes(' ')).flatMap(([, v]) => [...v.keys()]).filter(n => n.split(' ').length > 1 && !ORG.test(n) && n !== 'Various authors' && !/^the /i.test(n)).sort((a, b) => b.length - a.length);
    const isKnown = new Set(known.map(wordsKey));
    const titles = new Set(list.map(r => fold(clean(said(r).title))));
    for (const r of list) tidyOne(r, said(r), how, known, n => isKnown.has(wordsKey(n)), titles);
    tidySeries(list);
    dropHeroes(list);
    tidyPeople(list);
    fillAuthors(list);
    return list;
}
// Some records have their fields mixed up. "Stephen King" by "Gerald's Game" is the wrong way round: the title is someone
// who wrote other results, the author no name or the title of another result. A book about a writer has a real name
// there ("Jane Austen" by Carol Shields), so a title that could be a name as well ("Dolores Claiborne") has to be seen elsewhere.
// And "Asimov, Isaac - Foundation's Edge" by "Foundation's Edge" says its title twice.
const UPLOADER = /^[\p{Ll}\d_]+$/u; // "stevenlob": no name, no title either
function putInPlace(list) {
    const rows = list.filter(r => !r.byAi && r.raw.author), out = new Map(), wrote = new Map(), titles = new Set();
    for (const r of rows) { for (const n of authorsOf(r.raw.author)) wrote.set(wordsKey(n), (wrote.get(wordsKey(n)) || 0) + 1); titles.add(fold(clean(r.raw.title))); }
    for (const r of rows) {
        const title = clean(r.raw.title), author = clean(r.raw.author), who = authorsOf(author), names = who.length > 0 && who.every(looksLikeName);
        const parts = title.split(/\s+[-–—]\s+/), has = p => { const w = new Set(fold(p).split(' ')); return fold(author).split(' ').every(x => w.has(x)); };
        if (parts.length > 1 && parts.some(has)) {
            if (!names && who.length || !who.some(n => wrote.get(wordsKey(n)) > 1) && parts.some(p => !has(p) && authorsOf(p).some(n => wrote.get(wordsKey(n)) > 1))) out.set(r, { ...r.raw, author: '' });
            continue;
        }
        // "Example, Ann - Oz 02" by "Ozma of Oz": only the series and its number are left for the title, which is in the author's place.
        const at = parts.length === 2 && who.length === 1 ? parts.findIndex(p => { const [n, more] = authorsOf(p); return n && !more && wrote.get(wordsKey(n)) > 2; }) : -1;
        const row = at >= 0 && /^(\p{L}{3,}).* \d{1,2}$/u.exec(parts[1 - at]);
        if (row && !(wrote.get(wordsKey(who[0])) > 2) && (titles.has(fold(who[0])) || fold(who[0]).split(' ').some(w => w.startsWith(fold(row[1]))))) { out.set(r, { ...r.raw, title: who[0], author: authorsOf(parts[at])[0], series: r.raw.series || parts[1 - at] }); continue; }
        const [n, second] = authorsOf(title);
        if (!n || second || parts.length > 1 || !looksLikeName(n) || !(wrote.get(wordsKey(n)) > 2) || who.some(x => wordsKey(x) === wordsKey(n) || ORG.test(x)) || (fold(n) !== fold(title) && !title.includes(','))) continue;
        const flat = author.split(/\s*,\s*/), real = flat.length === 2 ? flat.reverse().join(' ') : author;
        // "Herbert, Frank" is how a list of people says it, never a title.
        if ((!names && !UPLOADER.test(author)) || titles.has(fold(real)) || (title.includes(',') && !who.some(x => wrote.get(wordsKey(x)) > 1))) out.set(r, { ...r.raw, title: real, author: n });
    }
    return out;
}
// "Dune (Narrated by Ann Example)", "Dune Audiobook Read by Ann Example", "Dune (1965) Audiobook - m4b": what is said about the
// recording goes to its own place.
function recording(t, r) {
    t = t.replace(/\s+-\s+(?:m4b|mp3|flac)$/i, '');
    const told = t.match(/^(.{2,}?)[\s([,:-]+(?:narrated|read|performed) by:?\s+([^()[\]]+?)[)\]]?(?:\s*\([^()]*\))?$/i);
    if (told && looksLikeName(told[2])) { t = told[1]; r.narrator ||= told[2]; }
    t = t.replace(/(?<!\b(?:an?|the|of|your|my|to|for|and))\s+(?:[-–]\s*)?(?:\((?:[^()]* )?audio ?book\)|(?:(?:complete|full|unabridged) )?audio ?book)$/i, '');
    const dated = t.match(/^(.+?)\s*[([]((?:1[5-9]|20)\d\d)[)\]]$/);
    if (dated && (!r.year || String(r.year) === dated[2])) { t = dated[1]; r.year = dated[2]; }
    return t;
}
// Libraries whose titles are typed in with care: a name in one belongs there ("Universo Jane Austen").
const LISTED = new Set(['Project Gutenberg', 'Standard Ebooks', 'Faded Page', 'Planet eBook', 'Wikisource', 'Libronera', 'Ebookelo', 'Lectulandia', 'OpenStax', 'LibriVox', 'Lit2Go',
    'Global Grey', 'Project Gutenberg Australia', 'Thoth', 'textos.info', 'Wolne Lektury', 'Liber Liber', 'Projecto Adamastor', 'Litteraturbanken', 'Storynory']);
function tidyOne(r, raw, how, known, isKnown, titles) {
    let t = clean(r.byAi ? r.title : raw.title).replace(/[\s_]+/g, ' ').replace(/\s#(?=\s*(\(|$))/g, '').replace(/([(\[])\s+|\s+(?=[:;,!?)\]])/g, '$1').replace(JUNK, '').replace(SITE, '').replace(/\(\[([^\]]*)\]\)/g, '($1)').trim();
    // "One-Hundred-Years-Of-Solitude", "One Hundred Years of Solitude 201312": names of files.
    if (/^\S+$/.test(t) && (t.match(/\p{L}-(?=\p{L})/gu) || []).length > 2) t = t.replace(/-+/g, ' ');
    t = t.replace(/(\p{L}) (?:19|20)\d\d(?:0[1-9]|1[0-2])(?:[0-3]\d)?$/u, '$1');
    t = recording(t, r).replace(/^(['’]) (?=\p{Lu})/u, '$1'); // "' Salem's Lot"
    let who = authorsOf(r.byAi ? r.author : raw.author).map(n => sayAs(n, how));
    const isTitle = n => fold(t) === fold(n);
    // "Il Messia Di Dune" by "Dune 2": that is the series.
    if (!r.byAi && !raw.series && who.length === 1 && /^\p{L}[^,;]* \d{1,2}$/u.test(who[0])) { raw = { ...raw, series: who[0] }; who = []; }
    // Half the title there: "Dio di Dune" by "Dune 4 L'imperatore"; "Frank Herbert - Dune" by "Dunei, V5 Ereticii".
    if (!r.byAi && who.length === 1 && / /.test(who[0]) && /(?:^|\s)V?\d{1,2}(?:\s|$)/.test(who[0])) {
        const parts = t.split(/\s+[-–—]\s+/), at = parts.findIndex(p => looksLikeName(p) && isKnown(p));
        if (at >= 0) { t = [...parts.filter((p, i) => i !== at), who[0]].join(' - '); who = [sayAs(parts[at], how)]; }
        else if (/ \S+ /.test(who[0]) && fold(who[0]).split(' ').some(w => w.length > 3 && ` ${fold(t)} `.includes(` ${w} `))) who = [];
    }
    // A piece of the title put in the author's place: "Dune and Philosophy: Minds".
    if (/:/.test(raw.author) && fold(t).includes(fold(raw.author)) || fold(t) === fold(raw.author)) who = [];
    // The two fields swapped: a title made of writers of other results, an author that is no name.
    const inTitle = r.byAi || /\s[-–—]\s/.test(t) ? [] : authorsOf(t);
    if (inTitle.length && inTitle.every(n => looksLikeName(n) && isKnown(n)) && who.length && !who.some(looksLikeName) && !UPLOADER.test(raw.author)) { t = clean(raw.author); who = inTitle.map(n => sayAs(n, how)); }
    // "Dune - Frank Herbert", "Frank Herbert - Dune": the side that is a known name, or names, goes.
    const parts = t.split(/\s+[-–—]\s+/), sure = r.byAi || LISTED.has(r.source);
    if (parts.length > 1 && !sure) {
        const names = s => { const a = authorsOf(s); return a.length && a.every(looksLikeName) && a.some(isKnown) ? a.map(n => sayAs(n, how)) : null; };
        const order = [parts.length - 1, ...parts.keys()], at = order.find(i => names(parts[i])?.some(n => who.some(w => wordsKey(w) === wordsKey(n)))) ?? order.find(i => names(parts[i]));
        if (at !== undefined) {
            const said = names(parts[at]), same = said.some(n => who.some(w => wordsKey(w) === wordsKey(n)));
            // A single-word "author" beside a full name is whoever uploaded it.
            if (!who.length || (same && said.length > who.length) || (!same && who.every(n => !n.includes(' ')))) who = said;
            if ((same || who === said) && !/^(issue|part|book|vol(ume|\.)?|n[ro]\.?|#) ?\d+$/i.test(parts[1 - at])) parts.splice(at, 1); // not "Quiet Magazine - Issue 214"
            if (/^(1[5-9]|20)\d\d$/.test(parts[0]) && parts.length > 1) { const y = parts.shift(); r.year ||= y; }
            t = recording(parts.join(' - '), r);
        } else if (!who.length && titles.has(fold(parts.slice(0, -1).join(' ')))) {
            // "The Quiet House - Marcus Example" beside "The Quiet House" and its Markus Example: the same writer, a letter off.
            const by = known.find(n => samePerson(n, parts.at(-1)));
            if (by) { who = [sayAs(by, how)]; t = parts.slice(0, -1).join(' - '); }
        }
    }
    // "Project Hail Mary Andy Weir 2021", "Crime And Punishment Fyodor Dostoyevsky PDF"
    // and the translator before that: "Solitude Gabriel García Márquez Gregory Rabassa"
    const unsaid = !who.length;
    // "King, Stephen Apocalipsul": only a list of people has a name that way round.
    const listed = unsaid && !sure && t.match(/^(\p{Lu}[\p{L}'’-]+), (\p{Lu}[\p{L}.]+) (?=[\p{L}\d])(.+)$/u);
    if (listed && isKnown(flip(listed[1], listed[2]))) { who = [sayAs(flip(listed[1], listed[2]), how)]; t = listed[3]; }
    for (let more = !sure; more;) { more = false; for (const n of unsaid ? known : who) {
        const m = n.includes(' ') && t.toUpperCase().includes(n.toUpperCase()) && t.match(new RegExp(`^(.{3,}?)[\\s,:-]+(?:by\\s+)?${RegExp.escape(n)}(?:\\s+\\(?((?:1[5-9]|20)\\d\\d)(?:-\\d\\d){0,2}\\)?)?(?:\\s+(?:e?pub|pdf|e?book|mp3|audiobook))*$`, 'i'));
        if (!m || /(?:\b(of|and|y|by|with|de|for|on|about|to|the|&|biblioteca|dossier)|·)$/i.test(m[1])) continue;
        t = m[1].replace(/\s+\/(?:\s+\S+)?$/, ''); // "A Diary / Commander Ann Example"
        if (!r.year && m[2]) r.year = m[2];
        if (unsaid && !who.includes(n)) { who.unshift(n); more = true; }
        break;
    } }
    // "Fyodor Dostoyevsky the Brothers Karamazov", where another result has just the title.
    if (!sure) for (const n of who.length ? who : known) {
        const rest = t.split(' ').slice(n.split(' ').length).join(' ');
        if (fold(t.split(' ').slice(0, n.split(' ').length).join(' ')) === fold(n) && titles.has(fold(rest))) { t = rest; if (!who.length) who = [n]; break; }
    }
    // "1 Dune", where another has "Dune"
    if (!sure && /^0?\d[\s.)-]+\S/.test(t) && titles.has(fold(t.replace(/^0?\d[\s.)-]+/, '')))) t = t.replace(/^0?\d[\s.)-]+/, '');
    // "(Chinese Edition)" says the language, better than the library's own field; "(Ed. ilustrada)" is said one way.
    r.language = languageOf(raw.language);
    t = t.replace(/\s*[([]\s*([\p{L}]+)(?:[ -]language)?(\s+edition|\s+version)?\s*[)\]]/giu, (m, l, ed) => {
        const n = LANG_NAMES.get(fold(l));
        if (!n || !(ed || m.trim().length > 5) || t.trim() === m.trim()) return m;
        r.language = n; return '';
    }).replace(/\s*[([]\s*(?:(?:ed(?:\.|ici[oó]n|ition)?|[ée]dition)\s+(?:ilustrada|illustr[ée]e|illustrated)|illustrated(?:\s+edition)?|ilustrado)\s*[)\]]/giu, ' (Illustrated)').trim();
    // "(Crónicas de Dune 1)" is a series, "(Edición ilustrada)" is not.
    let series = raw.series || (r.byAi && r.series) || '', m2;
    t = t.replace(/\s+[-–]\s+(?=tome \d{1,2}\s*:)/i, ', '); // "Dune - Tome 5 : Les Hérétiques de Dune"
    const s = t.match(/^(.+?)\s*[([]([^()[\]]*\p{L}[^()[\]]*?[\s#]\d{1,3}(?:\.\d)?)[)\]]$/u);
    if (s && !/\b(19|20)\d\d\b|\bed(ition|\.)?\b|\bvol|\b(version|audiobook|episode|part(?:e|ie)?|teil|chapter|disc|cd|full)\b|^(?:t[aậ]p|tom[eo]?|том|band|of|de)\s/i.test(s[2])) { t = s[1]; series ||= s[2]; }
    // "Moving Pictures, Discworld, Book 10", "Dune, Book 1", "Sorceleur, T3: Le Sang", "Foundation Series 20 Second Foundation"
    else if ((m2 = t.match(/^(.+?)(?:\s*[:,]|\s-)\s+([^:,]+?),?\s+(?:book|libro|livre|tome)\s+(\d{1,3})$/i)) || (m2 = t.match(/^(.+?)(),?\s+(?:book|libro)\s+(\d{1,3})$/i))) { t = m2[1].replace(/\.$/, ''); series ||= `${m2[2] || t} ${m2[3]}`; }
    else if ((m2 = t.match(/^([^:]+?)(?:\s*\([^)]*\))?,\s+T(\d{1,2})\s*:\s*(.+)$/)) || (m2 = t.match(/^(.+?)\s+series\s+(\d{1,2})\s+(\p{Lu}.+)$/iu)) || (m2 = t.match(/^\[([^\]\d]+?)\s+(\d{1,2})\]\s*[•·:-]?\s*(.+)$/))) { t = m2[3]; series ||= `${m2[1]} ${m2[2]}`; }
    // "Hobbit, The", "Sombra del viento, La"
    t = t.replace(/^([^(#·]+?)\s*\((The|An?)\)(?=$|[\s:#])/, '$2 $1'); // "Witcher (The) #2"
    t = t.replace(/^([^:(]+), (The|An?|El|La|Los|Las|Les?|Der|Die|Das|Il)(?=\s*(?:$|[:(]))/, '$2 $1');
    t = t.replace(/^[\s\-–:,.]+|[\s\-–:,]+$/g, '').replace(/^([^.]*\p{L}{4})\.$/u, '$1');
    if (t && (t === t.toLowerCase() || (t === t.toUpperCase() && /\p{L}{4}/u.test(t)))) t = t.toLowerCase().replace(/(^|[\s(:-])(\p{L})/gu, (m, a, b, i) => a + (i && !/[(:-]\s*$/.test(t.slice(0, i + a.length)) && /^(of|the|and|a|an|in|on|to|for|by|at|de|la|el|y)$/i.test(t.slice(i + a.length).match(/^\p{L}+/u)[0]) ? b : b.toUpperCase()));
    if (r.language === 'English') t = titleCase(t);
    who = who.filter(n => !isTitle(n));
    r.title = t || clean(raw.title);
    r.author = who.join(', ');
    if (series) r.series = /\p{L}/u.test(series) ? series : '';
    if (r.narrator) r.narrator = clean(r.narrator).replace(/\s*\((?:b\. |d\. )?\d{4}(?:\s*[-–]\s*(?:\d{4})?)?\)/g, ''); // "Kara Shallenberg (1969-2023)"
}
// "Fyodor Dostoevsky", "Fyodor M. Dostoyevsky"; "J.R.R. Tolkien", "John Ronald Reuel Tolkien": the same first letter, and
// a last name at most one letter off. Two writers can still share that, so names are only made one for the same book.
const oneOff = (a, b) => {
    if (a === b) return true;
    if (Math.min(a.length, b.length) < 6 || Math.abs(a.length - b.length) > 1) return false;
    let i = 0, x = a.length, y = b.length;
    while (a[i] === b[i] && i < x) i++;
    while (x > i && y > i && a[x - 1] === b[y - 1]) { x--; y--; }
    return x - i <= 1 && y - i <= 1;
};
const nameParts = remember(s => fold(s).replace(/^(sir|dame|dr|graf|count|comte) /, '').split(' '));
// Its consonants: "Dostoevsky", "Dostoyevskii" and "Dostovyesky" are one Russian name spelled out in letters of ours.
const bones = remember(w => w.replace(/c/g, 'k').replace(/[aeiouyhj]/g, '').replace(/(.)\1+/g, '$1'));
const alike = (a, b) => oneOff(a, b) || (a[0] === b[0] && bones(a).length > 3 && bones(a) === bones(b));
export function samePerson(a, b) {
    const x = nameParts(a), y = nameParts(b);
    const fits = (x, y) => x[0][0] === y[0][0] && (x[0].length < 3 || y[0].length < 3 || x[0].slice(0, 2) === y[0].slice(0, 2) || oneOff(x[0], y[0]) || (bones(x[0]).length > 1 && bones(x[0]) === bones(y[0]))) && alike(x.at(-1), y.at(-1));
    return x.length > 1 && y.length > 1 && (fits(x, y) || (x.length === 2 && fits([x[1], x[0]], y)) || (y.length === 2 && fits(x, [y[1], y[0]]))); // also "Dostoyevsky Fedor"
}
// Names that are one whatever the book, n being the rarer: "JRR Tolkien", "Gabriel Garc?a M?rquez", "Asimov Isak".
const bare = s => s.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
function sameName(n, m, often) {
    if (fold(n).replace(/ /g, '') === fold(m).replace(/ /g, '')) return true;
    if (/\p{L}[?\ufffd]\p{L}/u.test(n)) return new RegExp('^' + [...bare(n)].map(c => (/[?\ufffd]/.test(c) ? '.' : RegExp.escape(c))).join('') + '$', 'u').test(bare(m));
    const x = nameParts(n), y = nameParts(m);
    return often && x.length === 2 && y.length === 2 && x[0] === y[1] && x[0].length > 3 && samePerson(n, m);
}
// "Louise Leo Tolstoy", "Fyodor Dostoyevsky MacAndrew": the translator's name run into the writer's. For the same book only.
const holdsName = (n, m) => { const x = nameParts(n), y = nameParts(m); return y.length > 1 && x.length === y.length + 1 && (y.every((w, i) => w === x[i]) || y.every((w, i) => w === x[i + 1])); };
const bookKey = r => fold(r.title.replace(/\s*[:(].*$/, ''));
function tidyPeople(list) {
    const people = new Map();
    for (const r of list) for (const n of r.author.split(', ')) if (n.includes(' ') && !ORG.test(n)) { const p = people.get(n) || people.set(n, { n: 0, books: new Set() }).get(n); p.n++; p.books.add(bookKey(r)); }
    const broken = n => /[?\ufffd]/.test(n), marks = n => n.normalize('NFKD').length;
    const short = n => /^(\p{Lu}\.|(\p{Script=Cyrillic}\.)+) \p{L}/u.test(n); // "A. Example": the whole name says more, however rare
    const order = [...people].sort((a, b) => broken(a[0]) - broken(b[0]) || short(a[0]) - short(b[0]) || b[1].n - a[1].n || b[0].includes('.') - a[0].includes('.') || a[0].length - b[0].length || marks(b[0]) - marks(a[0]) || (a[0] < b[0] ? -1 : 1)), as = new Map();
    order.forEach(([n, p], i) => {
        const same = order.slice(0, i).find(([m, q]) => !as.has(m) && (sameName(n, m, q.n >= 5 * p.n)
            || ([...p.books].some(b => q.books.has(b)) && (samePerson(m, n) || (q.n >= 5 * p.n && holdsName(n, m))))));
        if (same) as.set(n, same[0]);
    });
    // "Fyodor Dostoyevsky MacAndrew, Andrew R.": what ran into the writer's name belongs to the next one.
    const extra = (n, m) => { const w = n.split(' '); return m && w.length === m.split(' ').length + 1 && nameParts(n).slice(0, -1).join(' ') === nameParts(m).join(' ') ? w.at(-1) : ''; };
    if (as.size) for (const r of list) r.author = [...new Set(r.author.split(', ').map((n, i, all) => {
        const e = i && /^\p{Lu}[\p{L}.]*( \p{Lu}\.)*$/u.test(n) && extra(all[i - 1], as.get(all[i - 1]));
        return e ? `${n} ${e}` : as.get(n) || n;
    }))].join(', ');
}
// "The Adventures of Sherlock Holmes" by "Arthur Conan Doyle, Sherlock Holmes": someone who is in the titles, never wrote one
// alone, and shares the credit with different people.
function dropHeroes(list) {
    const with_ = new Map(), alone = new Set();
    for (const r of list) { const all = r.author.split(', '); if (all.length < 2) alone.add(r.author); else for (const n of all) (with_.get(n) || with_.set(n, new Set()).get(n)).add(all.filter(x => x !== n).join(', ')); }
    const inTitle = (r, n) => ` ${fold(r.title)} `.includes(` ${fold(n).split(' ').at(-1)} `);
    for (const r of list) {
        const all = r.author.split(', ');
        if (all.length < 2) continue;
        const rest = all.filter(n => !(n.includes(' ') && !alone.has(n) && with_.get(n).size > 1 && inTitle(r, n) && all.some(x => x !== n && !inTitle(r, x))));
        if (rest.length) r.author = rest.join(', ');
    }
}
// A book without its author, or with a title in that place ("The Battle of Corrin" by "Dune"): where four in five of the
// others with this very title agree on who wrote it, it is said here too.
function fillAuthors(list) {
    const books = new Map(), wrote = new Map(), key = r => fold(r.title.replace(/\s*\([^)]*\)$/, '')) + '|' + (r.kind || '');
    for (const r of list) { const k = key(r); (books.get(k) || books.set(k, []).get(k)).push(r); for (const n of r.author.split(', ')) wrote.set(n, (wrote.get(n) || 0) + 1); }
    const titles = new Set([...books].filter(([, l]) => l.length > 1).map(([k]) => k.split('|')[0]));
    for (const l of books.values()) {
        for (const r of l) if (r.author && !/[\s,]/.test(r.author) && wrote.get(r.author) < 3 && titles.has(fold(r.author))) r.author = '';
        const none = r => !r.author || r.author === 'Various authors', said = l.filter(r => !none(r)), by = new Map();
        for (const r of said) { const n = r.author.split(', ')[0], v = by.get(n) || by.set(n, []).get(n); v.push(r.author); }
        const [n, v] = [...by].sort((a, b) => b[1].length - a[1].length)[0] || [];
        if (!v || v.length < 3 || v.length < said.length * 0.8) continue;
        const whole = v.filter(a => a !== n && v.filter(x => x === a).length > v.length / 2)[0] || n;
        for (const r of l) if (none(r)) r.author = whole;
    }
}
// One name for each series in an answer, also where a title only mentions it: "Second Foundation (The Foundation Series)".
function tidySeries(list) {
    const names = new Map(), found = new Map();
    const add = (r, s) => { found.set(r, s); const v = names.get(s.key) || names.set(s.key, new Map()).get(s.key); v.set(s.name, (v.get(s.name) || 0) + 1); };
    for (const r of list) if (r.series) { const s = seriesOf(r.series); if (s.key) add(r, s); }
    // "Ozma of Oz, Book 3" is the third of Oz, not of itself.
    for (const [r, s] of found) if (s.num > 1 && s.key === seriesOf(r.title).key) {
        const k = [...names.keys()].find(k => k !== s.key && ` ${s.key} `.includes(` ${k} `));
        if (k) add(r, { ...s, key: k, name: [...names.get(k).keys()][0] });
        else if (!r.raw.series) { found.delete(r); r.series = ''; } // "Half-Blood Prince Book 6": no book six is called what its series is
    }
    // "Oz 02 - The Land of Oz" says so by itself once three different numbers of it are there.
    const NUMBERED = /^([^:,]*\p{L}) (\d{1,2}(?:\.\d)?) [-–] .+$/u, runs = new Map();
    for (const r of list) { const n = r.title.match(NUMBERED), k = n && seriesOf(n[1] + ' ' + n[2]); if (k && k.key) { if (!runs.has(k.key)) runs.set(k.key, { name: k.name, nums: new Set() }); runs.get(k.key).nums.add(k.num); } }
    for (const [key, { name, nums }] of runs) if (nums.size > 2 && !names.has(key)) names.set(key, new Map([[name, nums.size]]));
    for (const r of list) {
        // "Oz 2 - The Land of Oz", "The Oz Saga [02] - The Land of Oz", "Oz - The Land of Oz"
        const e = r.title.match(/^(.+?)\s+-\s+([^-]*\p{L}[^-]*\s\d{1,2}(?:\.\d)?)$/u), l = e && seriesOf(e[2]);
        if (l && names.has(l.key)) { r.title = e[1]; if (!found.get(r)?.num) add(r, l); continue; }
        const n = r.title.match(/^([^:]+?)(?: [[(]?(\d{1,2}(?:\.\d)?)[\])]?)? ?([-–:]) (.+)$/), k = n && (n[2] || n[3] !== ':') && seriesOf(`${n[1]} ${n[2] || ''}`);
        if (k && names.has(k.key) && !/\bvol(ume|\.)?$/i.test(n[1]) && !/^(the )?(complete|all|collection|series|books?|saga|audiobooks?|graphic novel)\b/i.test(n[4]) && !(n[4].includes(',') && authorsOf(n[4]).every(looksLikeName))) { r.title = n[4]; if (!found.has(r)) add(r, k); continue; }
        const m = r.title.match(/^(.+?)(?:\s*\(([^()]+)\)|\s+-\s+([^-]+))$/);
        if (!m) continue;
        const said = m[2] || m[3], s = seriesOf(said);
        if (!s.key || s.num || s.key === fold(m[1]) || !names.has(s.key)) continue;
        r.title = m[1];
        if (!found.has(r)) add(r, s);
    }
    // The commonest spelling; of two as common, the longer ("The Witcher").
    const best = new Map([...names].map(([k, v]) => [k, [...v].sort((a, b) => b[1] - a[1] || b[0].length - a[0].length || (a[0] < b[0] ? -1 : 1))[0][0]]));
    for (const [r, s] of found) r.series = clean(`${r.language === 'English' ? titleCase(best.get(s.key)) : best.get(s.key)} ${s.num}`);
    // The same title in the same language is written the way most write it.
    const same = new Map(), k = r => fold(r.title) + '|' + r.language;
    for (const r of list) { const v = same.get(k(r)) || same.set(k(r), new Map()).get(k(r)); v.set(r.title, (v.get(r.title) || 0) + 1); }
    for (const r of list) r.title = [...same.get(k(r))].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0][0];
}
// Titles that seem to hold their author where the rules cannot tell which part it is: { r, parts, all, at }, parts being
// the pieces worth asking about and at where they stand in all.
export function doubtful(list) {
    return list.filter(r => !r.author && !r.byAi).map(r => {
        const all = r.title.split(/\s+[-–—|]\s+|\s+by\s+(?=\p{Lu})/u).map(clean).filter(Boolean), at = [...all.keys()].filter(i => !LABEL.test(all[i]));
        return { r, all, at, parts: at.map(i => all[i]) };
    }).filter(x => x.all.length > 1 && x.all.length < 6 && x.parts.some(p => authorsOf(p).every(looksLikeName)) && (x.parts.length > 1 || x.at[0] > 0));
}
// The model's answer: parts[n] is who wrote it. Only text that was there is moved. False when it does not look like names.
export function settle({ r, all, at, parts }, n) {
    const who = n >= 0 ? authorsOf(parts[n]) : [];
    if (!who.length || !who.every(looksLikeName)) return false;
    r.author = who.join(', '); r.title = all.filter((_, i) => i !== at[n]).join(' - '); r.byAi = true;
    return true;
}
