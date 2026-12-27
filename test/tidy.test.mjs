// How results are tidied (src/tidy.js). Shapes seen in real answers, with public domain and made-up books.
import assert from 'node:assert/strict';
import { authorsOf, languageOf, seriesOf, samePerson, tidyAll, doubtful, settle } from '../src/tidy.js';
import { remember } from '../src/rename.js';
for (const [raw, want] of [
    ['Shelley, Mary', ['Mary Shelley']], ['Shelley; Mary', ['Mary Shelley']], ['Mary Shelley [Shelley; Mary]', ['Mary Shelley']],
    ['Shelley, Mary & Shelley,Mary', ['Mary Shelley']], ['MARY SHELLEY', ['Mary Shelley']],
    ['Dostoyevsky, Fyodor, 1821-1881, Garnett, Constance Black, 1862-1946', ['Fyodor Dostoyevsky', 'Constance Black Garnett']],
    ['Dostoyevsky; Fyodor; 1821-1881; author; Garnett; Constance; 1862-1946 translator', ['Fyodor Dostoyevsky', 'Constance Garnett']],
    ['Leo Tolstoy; Aylmer Maude (Translator)', ['Leo Tolstoy']], ['Leo Tolstoy Translated by Aylmer Maude', ['Leo Tolstoy']],
    ['Ann Example, Bo C. Example', ['Ann Example', 'Bo C. Example']], ['Ann Example, Bo Example, and Cy Example', ['Ann Example', 'Bo Example', 'Cy Example']],
    ['García Lorca, Federico', ['Federico García Lorca']], ['Wells, H. G.', ['H.G. Wells']], ['Wells, H G', ['H.G. Wells']], ['H.G. Wells', ['H.G. Wells']],
    ['Example, Martin, Jr.', ['Martin Example Jr.']], ['Unknown', []], ['Varios autores', ['Various authors']], ['Example County Library, Oral History Office', ['Example County Library, Oral History Office']],
    ['夏目漱石', ['夏目漱石']],
]) assert.deepEqual(authorsOf(raw), want, raw);

const tidy = rows => tidyAll(rows.map(([title, author = '']) => ({ title, author }))).map(r => [r.title, r.author, ...(r.series ? [r.series] : [])]);
assert.deepEqual(tidy([
    ['Dracula', 'Bram Stoker'], ['Dracula', 'Stoker Bram'], ['Dracula', 'Stoker, Bram'], ['Dracula - Bram Stoker', 'Bram Stoker'], ['Bram Stoker - 1897 - Dracula'], ['Dracula Bram Stoker 1897'],
    ['dracula', 'dracula'], ['DRACULA - A NOVEL', 'BRAM STOKER'], ["Bram Stoker's Dracula", 'Bram Stoker'], ['Dracula : A Novel in Parts : 128kbps - Bram Stoker'], ['Dracula (Vampire Tales 1)', 'Bram Stoker'], ['Drácula (Edición ilustrada)', 'Bram Stoker'],
    ['Dracula - A Novel with Notes', 'Bram Stoker'], ['The Lair and More: Tales, Notes', 'The Lair and More: Tales'],
]), [
    ['Dracula', 'Bram Stoker'], ['Dracula', 'Bram Stoker'], ['Dracula', 'Bram Stoker'], ['Dracula', 'Bram Stoker'], ['Dracula', 'Bram Stoker'], ['Dracula', 'Bram Stoker'],
    ['Dracula', 'Bram Stoker'], ['Dracula - A Novel', 'Bram Stoker'], ["Bram Stoker's Dracula", 'Bram Stoker'], ['Dracula: A Novel in Parts', 'Bram Stoker'], ['Dracula', 'Bram Stoker', 'Vampire Tales 1'], ['Drácula (Illustrated)', 'Bram Stoker'],
    ['Dracula - A Novel with Notes', 'Bram Stoker'], ['The Lair and More: Tales, Notes', ''],
]);
// One writer, however the libraries spell or arrange the name, once enough of them agree; two writers stay two.
{
    const many = (n, title, author) => Array(n).fill([title, author]), after = (rows, from) => tidy(rows).slice(from);
    assert.deepEqual(after([...many(6, 'The Idiot', 'Fyodor Dostoevsky'), ['The Idiot', 'Fyodor Dostovyesky'], ['The Idiot', 'Dostoyevsky Fedor'], ['Idiot', 'Dostoevsky Fedor'], ['The Idiot', 'graf Fyodor Dostoevsky'], ['The Idiot', 'Fyodor Dostoevsky Garnett, Constance'],
        ['The Idiot', 'Dostoevsky【陀思妥耶夫斯基】, Fyodor'], ['The Idiot', 'Aimee Dostoyevskaya'], ['The Idiot', 'Elif Batuman'], ['The Idiot', ''], ['The Idiot (Penguin)', '']], 6).map(x => x[1]),
    [...Array(4).fill('Fyodor Dostoevsky'), 'Fyodor Dostoevsky, Constance Garnett', 'Fyodor Dostoevsky', 'Aimee Dostoyevskaya', 'Elif Batuman', 'Fyodor Dostoevsky', 'Fyodor Dostoevsky']);
    assert.deepEqual(after([...many(5, 'Solitude', 'Gabriel García Márquez'), ['Other', 'Gabriel Garc?a M?rquez'], ['The Hobbit', 'J.R.R. Tolkien'], ['Letters', 'JRR Tolkien'], ['Wuthering Heights', 'Emily Brontë'], ['Wuthering Heights', 'Charlotte Brontë'], ['Camille', 'Alexandre Dumas'], ['Camille', 'Alexandre Dumas fils']], 5).map(x => x[1]),
        ['Gabriel García Márquez', 'J.R.R. Tolkien', 'J.R.R. Tolkien', 'Emily Brontë', 'Charlotte Brontë', 'Alexandre Dumas', 'Alexandre Dumas fils']);
    // No author where fewer than three agree, or where the books of that name have several writers.
    assert.deepEqual(after([['Dawn', 'Ann Example'], ['Dawn', 'Ann Example'], ['Dawn', '']], 2), [['Dawn', '']]);
    assert.deepEqual(after([...many(3, 'Dawn', 'Ann Example'), ['Dawn', 'Bo Sample'], ['Dawn', 'Cy Other'], ['Dawn', '']], 5), [['Dawn', '']]);
    // A title or a series in the author's place, the two swapped, and names of files.
    assert.deepEqual(after([...many(3, 'Dune', 'Frank Herbert'), ['The Battle of Corrin', 'Dune'], ['Il Messia di Dune', 'Dune 2'], ['Herbert, Frank', 'Dune Messiah'], ['Witcher (The) #2', ''], ['One-Hundred-Years-Of-Solitude', ''], ['Solitude 201312', ''], ['Dusk - books.example.com', 'www.books.example.com'], ['Harry Potter Và Hoàng Tử Lai (Tập 6)', '']], 3),
        [['The Battle of Corrin', ''], ['Il Messia di Dune', '', 'Dune 2'], ['Dune Messiah', 'Frank Herbert'], ['The Witcher #2', ''], ['One Hundred Years Of Solitude', ''], ['Solitude', ''], ['Dusk', ''], ['Harry Potter Và Hoàng Tử Lai (Tập 6)', '']]);
}
// Library records: ranks, subjects and characters among the people, readers and years in titles.
assert.deepEqual(tidy([
    ['The Dawn', 'Example, Ann'], ['The Dawn', 'Rome / Civilization;Rome (Empire);Rome / History / Empire, 30 B.C.-476 A.D;Example, Ann'], ['Thoughts', 'Emperor of Rome Marcus Aurelius'], ['Thoughts', 'Marcus Aurelius, Emperor of Rome, 121-180'],
    ['Case of Rex Hero', 'Example, Ann;Hero, Rex'], ['Return of Rex Hero', 'Sample, Bo;Hero, Rex'], ['Rex Hero Unbound', '(Fictitious character) Rex Hero;Sample, Bo'], ['The Dawn', 'Ann Example, Standard eBooks'], ['A Study', 'Review by: Cy Other'],
    ['The Dawn (Narrated by Cy Other)', 'Ann Example'], ['The Dawn Audiobook Read by Cy Other', 'Ann Example'], ['The Dawn (1965) Audiobook - m4b', 'Ann Example'], ['How to Make an Audiobook', 'Cy Other'], ['Ann Example The Dawn', ''], ['``Dawn`` and More', 'Bo Sample'],
]), [
    ['The Dawn', 'Ann Example'], ['The Dawn', 'Ann Example'], ['Thoughts', 'Marcus Aurelius'], ['Thoughts', 'Marcus Aurelius'],
    ['Case of Rex Hero', 'Ann Example'], ['Return of Rex Hero', 'Bo Sample'], ['Rex Hero Unbound', 'Bo Sample'], ['The Dawn', 'Ann Example'], ['A Study', 'Cy Other'],
    ['The Dawn', 'Ann Example'], ['The Dawn', 'Ann Example'], ['The Dawn', 'Ann Example'], ['How to Make an Audiobook', 'Cy Other'], ['The Dawn', 'Ann Example'], ['"Dawn" and More', 'Bo Sample'],
]);
{
    const [a, b, c, d] = tidyAll([{ title: 'Dusk (Read by Cy Other)', author: '' }, { title: 'Dusk (1965)', author: '' }, { title: 'Dusk (1965)', author: '', year: '1980' }, { title: 'Universo Ann Example', author: 'Ann Example', source: 'Libronera', narrator: 'Cy Other (1969-2023), Bo Sample' }]);
    assert.deepEqual([a.narrator, b.title, b.year, c.title, d.title, d.narrator], ['Cy Other', 'Dusk', '1965', 'Dusk (1965)', 'Universo Ann Example', 'Cy Other, Bo Sample']);
}
// Comics credits, companies of authors, half the title in the author's place, numbers of a file.
assert.deepEqual(tidy([
    ['Dawn', 'Ann Example'], ['1 Dawn Ann Example (1965)', 'Ann Example'], ['Ann Example - Dawn', 'Dusky, V5 Later'], ['LATER DAWN', 'Dawn 4 THE LATER,'], ['Dawn', 'Ann Example Ann Example'], ['Kurr', '{N&B}(Colourist); Dusk(Designer); Bo Sample(Screenplay)'],
    ['Gas', 'Ann Example, Physics'], ['Kurr', '{Quadrichromie}'], ['Physics', 'Наука, Коллектив авторов --(Author)'], ['Bo and the Night Prince Book 6 Read by Cy Other', ''], ['By the Lake by Ann Example, Read by Cy Other (Chapter by Chapter Version)', ''], ['The King ([2nd Ed.])', 'Bo Sample'],
]), [
    ['Dawn', 'Ann Example'], ['Dawn', 'Ann Example'], ['Dawn - V5 Later Dusky', 'Ann Example'], ['Later Dawn', ''], ['Dawn', 'Ann Example'], ['Kurr', 'Bo Sample'],
    ['Gas', 'Ann Example'], ['Kurr', ''], ['Physics', 'Various authors'], ['Bo and the Night Prince', ''], ['By the Lake', 'Ann Example'], ['The King (2nd Ed.)', 'Bo Sample'],
]);
// Searching for a writer: the name that ends title after title is theirs. A hero's name that titles are about is not.
assert.deepEqual(tidy([['Emma - Jane Austen'], ['Persuasion - Jane Austen'], ['Jane Austen Collection - Jane Austen']]), [['Emma', 'Jane Austen'], ['Persuasion', 'Jane Austen'], ['Jane Austen Collection', 'Jane Austen']]);
const hero = [['The Blue Lamp - Hugo Hero'], ['The Red Lamp - Hugo Hero'], ['The Return of Hugo Hero'], ['Hugo Hero at Sea']];
assert.deepEqual(tidy(hero), hero.map(([t]) => [t, '']));
// An author the model found helps the rest of the answer.
const more = tidyAll([{ title: 'Quiet Year', author: 'Ann Example', byAi: true }, { title: 'Loud Year - Ann Example, Bo Example', author: '' }]);
assert.deepEqual([more[1].title, more[1].author], ['Loud Year', 'Ann Example, Bo Example']);
// Twice gives the same: results are tidied again as each library answers.
const twice = tidyAll([{ title: 'Emma - Austen, Jane', author: '' }, { title: 'Emma', author: 'Austen, Jane' }]), once = JSON.stringify(twice);
assert.equal(JSON.stringify(tidyAll(twice)), once);
// What the rules leave open goes to the model as numbered pieces, and its answer only moves text that was there.
const open = doubtful(tidyAll([{ title: 'Quiet Year - Ann Example', author: '' }, { title: 'Quiet Year', author: '' }]));
assert.deepEqual(open.map(x => x.parts), [['Quiet Year', 'Ann Example']]);
assert.ok(!settle(open[0], -1) && settle(open[0], 1));
assert.deepEqual([open[0].r.title, open[0].r.author, open[0].r.byAi], ['Quiet Year', 'Ann Example', true]);
// A title that is a person's name beside a label is no question at all; a label stays in the title.
const asks = t => doubtful(tidyAll([{ title: t, author: '' }])).map(x => x.parts);
assert.deepEqual([asks('Adam Bede - Full Cast Recording'), asks('Lord Jim - A Tale'), asks('Emma - Part One')], [[], [], []]);
const l = doubtful(tidyAll([{ title: 'Quiet Year - Ann Example - Unabridged', author: '' }]))[0]; settle(l, 1);
assert.deepEqual([l.r.title, l.r.author], ['Quiet Year - Unabridged', 'Ann Example']);
for (const [raw, want] of [['es', 'Spanish'], ['spa', 'Spanish'], ['español', 'Spanish'], ['english', 'English'], ['eng', 'English'], ['fre', 'French'], ['fra', 'French'], ['Français', 'French'], ['pt-BR', 'Portuguese (Brazil)'], ['Brazilian Portuguese', 'Portuguese (Brazil)'],
    ['English Français', 'English, French'], ['latin', 'Latin'], ['lit', 'Lithuanian'], ['ca', 'Catalan'], ['htm', ''], ['', ''], ['und', ''], ['Toki Pona', 'Toki Pona']]) assert.equal(languageOf(raw), want, raw);
for (const [raw, want] of [['Crónicas de Oz 1', 'Oz 1'], ['The Oz Chronicles, Book 01', 'Oz 1'], ['Oz #1', 'Oz 1'], ['Oz 1', 'Oz 1'], ['The Oz, 5', 'The Oz 5'], ['Oz 3 / The Oz Saga Novels Book 1', 'Oz 3'], ['Oz 0.5', 'Oz 0.5'], ['Oz 0', 'Oz'], ['Oz 1-6', 'Oz 1-6'], ['Saga 2', 'Saga 2'], ['Oz Series', 'Oz'], ['Around the World 80', 'Around the World 80']]) { const s = seriesOf(raw); assert.equal(`${s.name} ${s.num}`.trim(), want, raw); }
assert.deepEqual(tidy([['Oz', 'Ann Example'], ['Ann Example', 'Oz']]), [['Oz', 'Ann Example'], ['Oz', 'Ann Example']]);
for (const [a, b, want] of [['Fyodor Dostoevsky', 'Fyodor Mikhailovich Dostoyevsky', true], ['J.R.R. Tolkien', 'John Ronald Reuel Tolkien', true], ['Arthur Conan Doyle', 'Sir Arthur Conan Doyle', true], ['Arthur Conan Doyle', 'Arhtur Conan Doyle', true], ['Charlotte Brontë', 'Emily Brontë', false], ['Brian Herbert', 'Frank Herbert', false], ['Anne Brontë', 'Arthur Brontë', false], ['Ann Bond', 'Ann Bold', false]]) assert.equal(samePerson(a, b), want, a + ' / ' + b);
assert.deepEqual(tidy([['The Idiot', 'Fyodor Dostoevsky'], ['The Idiot', 'Fyodor Dostoevsky'], ['The Idiot', 'Dostoyevsky, Fyodor Mikhailovich'], ['Garden Birds', 'Fyodor Dostoyevsky']]).map(x => x[1]), ['Fyodor Dostoevsky', 'Fyodor Dostoevsky', 'Fyodor Dostoevsky', 'Fyodor Dostoyevsky']);
const full = rows => tidyAll(rows.map(([title, language = '', series = '']) => ({ title, author: '', language, series }))).map(r => [r.title, r.language, r.series].join(' | '));
assert.deepEqual(full([
    ['Ozma of Oz', 'en', 'The Oz 3'], ['Ozma', 'es', 'Crónicas de Oz 3'], ['The Road to Oz (The Oz Series)', 'eng'], ['Tik-tok of oz, Oz, Book 8', 'english'], ['Rinkitink in Oz - Oz saga'],
    ['Oz - The Tin Man', 'en'], ['The Oz Saga [06] - The Emerald City', 'en'], ['Oz volume 2: The Letters', 'en'], ['Oz - Complete Series', 'en'], ['Le petit Oz', 'fr'], ['Le Petit Oz.', 'fr'], ['Le Petit Oz', 'fr'], ['Emma (Chinese Edition)', 'English'], ['Emma (French)'], ['Emma (Ed. ilustrada)', 'es'], ['Emma (Edición ilustrada)', 'es'], ['Emma # (US)', 'en'], ['Pride And Prejudice', 'en'], ['Pride and prejudice', 'en'], ['Orgullo y prejuicio', 'es'], ['Emma, Book 1', 'en'], ['Emma, a novel in three parts', 'en'],
]), [
    'Ozma of Oz | English | Oz 3', 'Ozma | Spanish | Oz 3', 'The Road to Oz | English | Oz', 'Tik-tok of Oz | English | Oz 8', 'Rinkitink in Oz |  | Oz',
    'The Tin Man | English | Oz', 'The Emerald City | English | Oz 6', 'Oz Volume 2: The Letters | English | ', 'Oz - Complete Series | English | ', 'Le Petit Oz | French | ', 'Le Petit Oz | French | ', 'Le Petit Oz | French | ',
    'Emma | Chinese | ', 'Emma | French | ', 'Emma (Illustrated) | Spanish | ', 'Emma (Illustrated) | Spanish | ', 'Emma (US) | English | ', 'Pride and Prejudice | English | ', 'Pride and Prejudice | English | ', 'Orgullo y prejuicio | Spanish | ', 'Emma | English | Emma 1', 'Emma, a Novel in Three Parts | English | ',
]);
// Text a library read in the wrong character set, whole or cut into names; right text with the same letters stays.
for (const [raw, want] of [['LA Ã\x93RBITA', 'La Órbita'], ['Cien aÃ±os', 'Cien años'], ['Donâ€™t Look', 'Don’t Look'], ['ÐŸÑ€Ð¸Ð²ÐµÑ‚', 'Привет'], ['Ã‰tranger', 'Étranger'],
    ...['São Paulo', 'Âme soeur', 'Der Spaß“', 'L’Étranger', 'Señor œuvre', 'Привет', '罪と罰'].map(t => [t, t]), ['AMANHÃ…', 'Amanhã…'], ['CAFÉ»', 'Café»']]) assert.equal(tidy([[raw]])[0][0], want, raw);
for (const [raw, want] of [['Ann Example, Quiet Publishing', ['Ann Example']], ['Quiet Books; Example, Ann', ['Ann Example']], ['Quiet Academies Press', ['Quiet Academies Press']]]) assert.deepEqual(authorsOf(raw), want, raw);
assert.deepEqual(authorsOf('GarcÃ\xada Lorca, Federico'), ['Federico García Lorca']);
for (const [raw, want] of [
    ['Ruiz Example; Carlos', ['Carlos Ruiz Example']], ['de Saint-Exupéry; Antoine', ['Antoine de Saint-Exupéry']], ['Christie; Agatha (1890-1976). Auteur', ['Agatha Christie']],
    ['Shelley; Mary; 1797-1851. Frankenstein', ['Mary Shelley']], ['Mary Shelley; SparkNotes', ['Mary Shelley', 'SparkNotes']], ['Antoine de Saint-Exupéry; Unknown', ['Antoine de Saint-Exupéry']],
    ['Dostoyevsky, Fyodor, trans. Bo Example', ['Fyodor Dostoyevsky']], ['Doyle, Arthur Conan, Sir, 1859-1930', ['Arthur Conan Doyle']], ['J.R.R., Example', ['J.R.R. Example']],
    ['Office of Film and Book Classification', ['Office of Film and Book Classification']],
]) assert.deepEqual(authorsOf(raw), want, raw);
// Title and author the wrong way round, once the writer is known from the rest; a book about her by somebody else is not.
const hers = [['Emma', 'Jane Austen'], ['Persuasion', 'Jane Austen'], ['Lady Susan', 'Jane Austen']];
assert.deepEqual(tidy([...hers, ['Jane Austen', 'Sanditon'], ['Austen, Jane', 'Emma'], ['Jane Austen', 'Carol Example'], ['Austen, Jane - Emma', 'Emma']]).slice(3),
    [['Sanditon', 'Jane Austen'], ['Emma', 'Jane Austen'], ['Jane Austen', 'Carol Example'], ['Emma', 'Jane Austen']]);
// A title that could be a name has to be another result's title too; "annlover" is neither.
assert.deepEqual(tidy([...hers, ['Jane Austen', 'Mansfield Park'], ['Jane Austen', 'Sense and Sensibility'], ['Jane Austen', 'Pride and Prejudice'], ['JANE AUSTEN', 'annlover']]).slice(3).map(x => x[1]), ['Mansfield Park', 'Jane Austen', 'Jane Austen', 'Annlover']);
assert.deepEqual(tidy([...hers, ['Mansfield Park', 'Jane Austen'], ['Jane Austen', 'Park, Mansfield']]).at(-1), ['Mansfield Park', 'Jane Austen']);
// Three numbers of one name are a series though no library says so.
assert.deepEqual(tidy([['Oz 01 - The Wizard'], ['Oz 02 - The Land'], ['Oz 13 - The Magic'], ['Area 51 - The Truth']]).map(x => [x[0], x[2]]), [['The Wizard', 'Oz 1'], ['The Land', 'Oz 2'], ['The Magic', 'Oz 13'], ['Area 51 - The Truth', undefined]]);
assert.deepEqual(tidy([
    ['Hobbit, The', 'Ann Example'], ['Sombra del Viento, La', 'Ann Example'], ['Emma ( PDFDrive )', 'Ann Example'], ['Emma by Ann Example (2007-10-02)', 'Ann Example'],
]), [['The Hobbit', 'Ann Example'], ['La Sombra del Viento', 'Ann Example'], ['Emma', 'Ann Example'], ['Emma', 'Ann Example']]);
assert.deepEqual([seriesOf('El Talismán 3'), seriesOf('Saga de Oz nº 3')].map(s => [s.name, s.num]), [['El Talismán', '3'], ['Oz', '3']]);
assert.deepEqual(tidy([['Tik-Tok of Oz - Oz 8', 'Ann Example'], ['Oz, Book 1', 'Ann Example'], ['Glinda of Oz, Book 14', 'Ann Example'], ['The Road ( Oz # 5 )', 'Ann Example']]).map(x => x[2]),
    ['Oz 8', 'Oz 1', 'Oz 14', 'Oz 5']);
// Numbers as "№1", in brackets or with a tenth; a long one is no number of a book, and a name keeps both its brackets.
for (const [raw, name, num] of [['Oz Chronicles №1', 'Oz', '1'], ['Folio №3200', 'Folio №3200', ''], ['XY-1838', 'XY-1838', ''], ['Oz (Reading Order)', 'Oz (Reading Order)', ''], ['Oz (Reading Order) 7', 'Oz (Reading Order)', '7'], ['(Oz #6)', 'Oz', '6'], ['Oz (Book 6)', 'Oz', '6'], ['Oz 2.5', 'Oz', '2.5'],
    ['Oz and After, Book 4, The Emerald Saga, Book 7', 'Oz and After', '4'], ['Oz Series, Book Part 2 of 3 Dramatized', 'Oz', '']]) { const s = seriesOf(raw); assert.deepEqual([s.name, s.num], [name, num], raw); }
assert.deepEqual(tidy([['Ozma of Oz - Oz 03.0', 'Ann Example'], ['Oz - Tome 5 : La Route', 'Ann Example'], ['Glinda (Oz 14)', 'Ann Example'], ['Poppen (tom 2)', 'Bo Example']]), [['Ozma of Oz', 'Ann Example', 'Oz 3'], ['La Route', 'Ann Example', 'Oz 5'], ['Glinda', 'Ann Example', 'Oz 14'], ['Poppen (tom 2)', 'Bo Example']]);
// The last name first, as catalogues have it; who a book is about, and an address, wrote nothing.
for (const [raw, want] of [['William, of Exampleby', ['William of Exampleby']], ['Example A.B.', ['A.B. Example']], ['Примеров А.Б.', ['А.Б. Примеров']], ['Примеров А.', ['А. Примеров']], ['Примеров Иван Петрович', ['Иван Петрович Примеров']], ['Иван Петрович Примеров', ['Иван Петрович Примеров']],
    ['Malcolm X', ['Malcolm X.']], ['Примеров, (Author); Примеров, Иван Петрович(Author);[...] Образцов, Пётр Ильич(About)', ['Иван Петрович Примеров']], ['http://www.books.example/', []], ['it-ebooks', []]]) assert.deepEqual(authorsOf(raw), want, raw);
// "Example, Ann" before a title is how a list says who wrote it, if she wrote others here.
assert.deepEqual(tidy([['Example, Ann The Quiet Year', ''], ['Emma', 'Ann Example'], ['Sample, Bo The Loud Year', ''], ["' Twas Night", 'Ann Example']]), [['The Quiet Year', 'Ann Example'], ['Emma', 'Ann Example'], ['Sample, Bo The Loud Year', ''], ["'Twas Night", 'Ann Example']]);
// What only looks like a series in brackets, and a name that is a comic's own title.
assert.deepEqual(tidy([['A Long History, Vol. 2 (of 2)', 'Ann Example'], ['The House (Parte 1)', 'Ann Example'], ['Garden Giveaway #3 · Quiet Zone', 'Quiet Zone'], ['A Sea Diary / Commander Ann Example', 'Ann Example'], ['Oz - Graphic Novel, Book 1', 'Ann Example']]),
    [['A Long History, Vol. 2 (of 2)', 'Ann Example'], ['The House (Parte 1)', 'Ann Example'], ['Garden Giveaway #3 · Quiet Zone', 'Quiet Zone'], ['A Sea Diary', 'Ann Example'], ['Oz', 'Ann Example', 'Graphic Novel 1']]);
// The whole name rather than an initial, the one with its accents, and no degrees among the people.
assert.deepEqual(tidy([['The Quiet Year', 'A. Example'], ['The Quiet Year', 'A. Example'], ['The Quiet Year', 'Ann Example'], ['Dawn', 'Bo Sampler'], ['Dawn', 'Bo Sämpler']]).map(x => x[1]), ['Ann Example', 'Ann Example', 'Ann Example', 'Bo Sämpler', 'Bo Sämpler']);
assert.deepEqual(authorsOf('Ann Example, Ph.D., Bo Example, D.Sc., Cy Example'), ['Ann Example', 'Bo Example', 'Cy Example']);
assert.equal(tidyAll([{ title: 'A long history, vol. 2 (of 2)', author: 'Ann Example', language: 'en' }])[0].title, 'A Long History, Vol. 2 (of 2)');
// The title in the author's place beside "writer - series"; what is no series, and no title either.
assert.deepEqual(tidy([['Example, Ann - Garden 02', 'Garden, Children of'], ['Dawn', 'Ann Example'], ['Dusk', 'Ann Example'], ['Glinda', 'Ann Example'], ['Example, Ann - Garden 03', 'Bo Sample']]).slice(0, 1), [['Children of Garden', 'Ann Example', 'Garden 2']]);
assert.deepEqual(tidy([['Quiet Magazine - Issue 214', 'Quiet Magazine'], ['Rose and Ghosts: The Old Romance - Now with More Ghosts', 'Bo Example'], ['Garden (Rose and Ghosts 2)', 'Bo Example']]),
    [['Quiet Magazine - Issue 214', 'Quiet Magazine'], ['Rose and Ghosts: The Old Romance - Now with More Ghosts', 'Bo Example'], ['Garden', 'Bo Example', 'Rose and Ghosts 2']]);
// Remembered: worked out once per text, and never for a text as long as a page. The same list tidied again comes out the same.
let runs = 0; const up = remember(x => { runs++; return String(x).toUpperCase(); }), page = 'a'.repeat(5000);
assert.deepEqual([up('oz'), up('oz'), up(undefined), up('undefined'), up(page).length, up(page).length, runs], ['OZ', 'OZ', 'UNDEFINED', 'UNDEFINED', 5000, 5000, 5]);
const same = () => tidy([['Emma - Jane Austen', 'Austen, Jane; Example, Ann'], ['Emma', 'Jane Austen & Ann Example'], ['Jane Austen', 'Emma']]);
assert.deepEqual(same(), same());
// A title made to be slow is not.
{ const t = Date.now(); for (const c of ['_', ' - ', '( ', '#1 ', 'a, ']) tidy([[c.repeat(30000), c.repeat(30000)], ['Emma', 'Jane Austen']]); assert.ok(Date.now() - t < 2000, `${Date.now() - t} ms`); }
assert.deepEqual(tidyAll(['101', '2009', '1811-01-01', 1999, ''].map(year => ({ title: 'Emma', author: 'Jane Austen', year }))).map(r => r.year), ['', '2009', '1811', '1999', '']);
// A writer's name a letter off, behind a title that is here under the right one. Another title, or another name, is left alone.
const house = ['The Quiet House', 'Markus Example'];
assert.deepEqual(tidy([['The Quiet House - Marcus Example'], house, house]), [house, house, house]);
assert.deepEqual(tidy([['Dawn - Marcus Example'], ['The Quiet House - Anna Sample'], house, house]).slice(0, 2), [['Dawn - Marcus Example', ''], ['The Quiet House - Anna Sample', '']]);
// A year behind the author's name is kept as the year.
assert.deepEqual(tidyAll([{ title: 'Dawn Ann Example 2009', author: 'Ann Example' }, { title: 'Dusk', author: 'Ann Example' }]).map(r => [r.title, r.year || '']), [['Dawn', '2009'], ['Dusk', '']]);
console.log('tidy: ok');
