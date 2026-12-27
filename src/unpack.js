// Unpacks a downloaded .zip, .rar or .7z. Zip is done here; the others by bsdtar (in the image) or 7z.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { extractZip, listFiles } from './zip.js';

// What an EPUB says it is: { title, author, year, series }, or {} when it does not say.
export async function epubDetails(file) {
    // Not beside the file: that may be qBittorrent's folder, which RaveBSD need not be able to write to.
    let dir = '';
    try {
        dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'opf-'));
        const [opf] = await extractZip(file, dir, 5e6, /\.opf$/i);
        // Its details come first. No [^>]* that can start over at every "<", or a made-up file of those takes hours.
        const xml = opf ? (await fs.promises.readFile(opf, 'utf8')).slice(0, 100e3) : '';
        const text = s => String(s || '').replace(/<[^<>]*>/g, '').replace(/&#(x?)([0-9a-f]+);/gi, (m, x, n) => { const c = parseInt(n, x ? 16 : 10); return c > 31 && c < 0x110000 ? String.fromCodePoint(c) : ''; })
            .replace(/&(amp|lt|gt|quot|apos);/g, (m, e) => ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" })[e]).replace(/\s+/g, ' ').trim().slice(0, 200);
        const tag = n => text((xml.match(new RegExp(`<dc:${n}[^<>]*>([\\s\\S]*?)</dc:${n}>`, 'i')) || [])[1]);
        const meta = n => text((xml.match(new RegExp(`<meta[^<>]*name="${n}"[^<>]*content="([^"]*)"`, 'i')) || xml.match(new RegExp(`<meta[^<>]*content="([^"]*)"[^<>]*name="${n}"`, 'i')) || [])[1]);
        const series = meta('calibre:series'), n = meta('calibre:series_index').replace(/\.0$/, '');
        const author = tag('creator'), title = tag('title');
        return { title: /^(unknown|untitled)$/i.test(title) ? '' : title, author: /^unknown$/i.test(author) ? '' : author.replace(/^([^,]+), ([^,]+)$/, '$2 $1'), year: (tag('date').match(/\b(1[5-9]|20)\d\d\b/) || [''])[0], series: series && n ? `${series} ${n}` : series };
    } catch (e) { return {}; } finally { if (dir) await fs.promises.rm(dir, { recursive: true, force: true }); }
}

const sizeOf = dir => { let n = 0; for (const f of listFiles(dir)) try { n += fs.statSync(f.abs).size; } catch (e) { /* being written */ } return n; };
// An archive can leave folders and files nobody may read, which could then not be filed nor cleared away.
function openUp(dir) {
    fs.chmodSync(dir, 0o755);
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const p = path.join(dir, e.name); if (e.isDirectory()) openUp(p); else if (e.isFile()) fs.chmodSync(p, 0o644); }
}
function run(cmd, args, dir, maxBytes, signal) {
    return new Promise((ok, no) => {
        const p = spawn(cmd, args, { cwd: dir, stdio: ['ignore', 'ignore', 'pipe'], signal });
        let err = '', big = false;
        // A small archive can unpack to something huge, so the folder is watched as it grows.
        const watch = setInterval(() => { try { if (sizeOf(dir) > maxBytes) { big = true; p.kill('SIGKILL'); } } catch (e) { /* looked at again at the end */ } }, 500);
        p.stderr.on('data', d => { err = (err + d).slice(-2000); });
        p.on('error', e => { clearInterval(watch); no(e); });
        p.on('close', code => {
            clearInterval(watch);
            // The folder may be gone: the download was cancelled.
            try { openUp(dir); big ||= sizeOf(dir) > maxBytes; } catch (e) { return no(new Error('The archive could not be unpacked')); }
            if (big) no(new Error('The archive unpacks to more than there is room for'));
            else if (code) no(new Error(/passphrase|password|encrypted/i.test(err) ? 'The archive needs a password' : 'The archive is damaged or incomplete'));
            else ok();
        });
    });
}
// The regular files inside, as full paths under `dir`. Links in the archive are not followed or returned. type: what it is, where its name does not say.
export async function unpackArchive(file, dir, { signal, room = Infinity, type = path.extname(file).slice(1) } = {}) {
    const maxBytes = Math.min(room, fs.statSync(file).size * 20 + 50e6);
    fs.mkdirSync(dir, { recursive: true });
    if (/^zip$/i.test(type)) await extractZip(file, dir, maxBytes);
    else {
        try { await run('bsdtar', ['-xf', path.resolve(file), '--no-same-permissions', '--no-same-owner'], dir, maxBytes, signal); }
        catch (e) {
            if (e.code !== 'ENOENT') throw e;
            await run('7z', ['x', '-y', '-p-', '-bd', path.resolve(file)], dir, maxBytes, signal).catch(e2 => { throw e2.code === 'ENOENT' ? new Error('This came as a .rar or .7z, and this computer has no bsdtar or 7z to unpack it') : e2; });
        }
    }
    return listFiles(dir).map(f => f.abs);
}
