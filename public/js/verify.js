// The verification view: the RaveBSD server's own browser, shown as pictures, so a person can pass
// a site's human check (Anna's Archive, Z-Library or WeLib) from any device (clicks and keys go back to it). RaveBSD never solves it.
import { $, esc, isPhone, trapTab } from './ui.js';

const post = (path, body) => fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}), credentials: 'same-origin' });

export const CHECK_NAMES = { annas: "Anna's Archive", zlibrary: 'Z-Library', welib: 'WeLib', mobilism: 'Mobilism' };
// limited: for anyone but an admin, who only ever sees the check itself (the server enforces it too).
// site: a library, or "job:<id>" for the page a download is waiting on (name says which site that is).
export function openVerify(onDone, site = 'annas', { limited = false, name = CHECK_NAMES[site] } = {}) {
    let running = true, pending = null, full = false, held = false, asking = false;
    // Where the picture sits on the server's page (it is usually zoomed in on the check).
    let area = { x: 0, y: 0, width: 1, height: 1 };
    const back = document.activeElement;
    const ov = document.createElement('div');
    ov.className = 'verify';
    ov.innerHTML = `<div class="verify-box" role="dialog" aria-modal="true" aria-label="${name} check">
        <div class="verify-h"><b>${name} check</b><span class="btnrow" style="gap:8px"><button type="button" class="btn outline xs" id="v-reload">Reload</button>${limited ? '' : '<button type="button" class="btn outline xs" id="v-full" aria-pressed="false">Whole page</button>'}<button type="button" class="btn outline xs" id="v-close">Close</button></span></div>
        <p class="desc" style="margin:0">This is the browser running on your RaveBSD server, zoomed in on the check. Tap the box. If it asks for more, do it in the picture: tap, drag pieces with a finger or the mouse, or tap the text field, type the characters below and press Verify. It closes by itself once you are through, and the pass is remembered.</p>
        <div class="v-stage"><img id="v-frame" alt="The server's browser" tabindex="0" draggable="false"></div>
        <form id="v-type" class="btnrow" style="flex-wrap:nowrap"><input class="input" id="v-text" placeholder="Type the characters here" aria-label="Text to type into the check" autocomplete="off"><button type="submit" class="btn yellow sm">Send</button></form>
        <p class="inline-msg" id="v-status" aria-live="polite">Starting the browser…</p></div>`;
    document.body.appendChild(ov);
    const frame = $('#v-frame', ov), status = $('#v-status', ov);
    // One request at a time, with all that happened meanwhile in it: a press, its moves and its release arrive in order.
    const queue = []; let sending = false;
    const send = async ev => {
        queue.push(ev);
        if (sending) return;
        sending = true;
        while (queue.length) await post('/browser/input', queue.splice(0, 100)).catch(() => {});
        sending = false;
    };
    const close = solved => { running = false; clearTimeout(pending); ov.remove(); if (back) back.focus(); onDone && onDone(!!solved); };
    const finish = async () => {
        running = false;
        status.textContent = 'Checking…';
        const r = await post('/browser/verify', { action: 'stop' }).then(x => x.json()).catch(() => ({}));
        if (r.solved) close(true); else status.textContent = 'The check has not been passed yet. Close this and try again.';
    };
    // While something is held, pictures come quickly, so a piece is seen moving.
    const next = ms => { clearTimeout(pending); pending = setTimeout(tick, held ? 80 : ms); };
    const tick = async () => {
        if (!running || asking) return;
        asking = true;
        try {
            const r = await fetch('/browser/frame?t=' + Date.now() + (full ? '&full=1' : ''), { credentials: 'same-origin' });
            if (!r.ok) throw new Error('closed');
            const state = r.headers.get('X-Check-State');
            // No picture: the check is not showing (still loading, or passed). Only limited views get this.
            if (r.status === 204) {
                if (state === 'solved') { status.textContent = 'Check passed.'; return finish(); }
                status.textContent = 'Loading…';
                next(700);
                return;
            }
            const a = (r.headers.get('X-Area') || '').split(',').map(Number);
            if (a.length === 4 && a[2] > 0) {
                area = { x: a[0], y: a[1], width: a[2], height: a[3] };
                // Zoomed: up to 2.4 times the check's size, never wider than the box.
                frame.style.width = full ? '100%' : `min(100%, ${Math.round(area.width * 2.4)}px)`;
            }
            const blob = await r.blob();
            if (!running) return;
            const old = frame.src;
            frame.src = URL.createObjectURL(blob);
            if (old.startsWith('blob:')) URL.revokeObjectURL(old);
            if (state === 'solved') { status.textContent = 'Check passed.'; return finish(); }
            status.textContent = state === 'captcha' ? 'Waiting for you to pass the check.' : 'Loading…';
            next(700);
        } catch (e) { next(1500); } finally { asking = false; }
    };
    // A finger that slides off the picture stays at its edge.
    const part = (v, from, size) => Math.max(0, Math.min(1, (v - from) / size));
    const at = e => { const r = frame.getBoundingClientRect(); return { x: area.x + part(e.clientX, r.left, r.width) * area.width, y: area.y + part(e.clientY, r.top, r.height) * area.height }; };
    frame.addEventListener('pointerdown', e => {
        if (held || !e.isPrimary || e.button) return;
        held = true; frame.setPointerCapture(e.pointerId); frame.focus({ preventScroll: true });
        send({ type: 'down', ...at(e) }); next();
    });
    const letGo = e => { if (held && e.isPrimary) { held = false; send({ type: 'up', ...at(e) }); } };
    for (const t of ['pointerup', 'pointercancel', 'lostpointercapture']) frame.addEventListener(t, letGo);
    // The browser's own picture drag and long-press menu would take the pointer away.
    for (const t of ['dragstart', 'contextmenu']) frame.addEventListener(t, e => e.preventDefault());
    // The person's own pointer movement goes along too; some checks look for it.
    let lastMove = 0;
    frame.addEventListener('pointermove', e => { const now = Date.now(); if (now - lastMove > (held ? 25 : 120)) { lastMove = now; send({ type: 'move', ...at(e) }); } });
    frame.addEventListener('wheel', e => { e.preventDefault(); send({ type: 'scroll', dy: e.deltaY }); }, { passive: false });
    frame.addEventListener('keydown', e => {
        if (e.ctrlKey || e.metaKey || e.altKey || e.key === 'Tab') return;
        e.preventDefault();
        if (e.key === 'Escape') return $('#v-close', ov).click();
        if (e.key.length === 1) send({ type: 'type', text: e.key }); else send({ type: 'key', key: e.key });
    });
    $('#v-type', ov).addEventListener('submit', e => { e.preventDefault(); const t = $('#v-text', ov); if (t.value) send({ type: 'type', text: t.value }); t.value = ''; });
    if (!limited) $('#v-full', ov).addEventListener('click', e => { full = !full; e.currentTarget.setAttribute('aria-pressed', full); e.currentTarget.textContent = full ? 'Zoom in' : 'Whole page'; });
    // Reload the check; if the server's window timed out, open a new one.
    $('#v-reload', ov).addEventListener('click', async () => {
        status.textContent = 'Reloading…';
        const r = await post('/browser/verify', { action: 'reload' }).then(x => x.json()).catch(() => ({}));
        if (!r.ok) await post('/browser/verify', { action: 'start', site, phone: isPhone() }).catch(() => {});
        if (!running) { running = true; tick(); }
    });
    // Closed by hand: gone at once, and whether the check was passed after all comes a moment later.
    $('#v-close', ov).addEventListener('click', () => {
        const tell = onDone;
        onDone = null;
        close();
        post('/browser/verify', { action: 'stop' }).then(x => x.json()).catch(() => ({})).then(r => tell && tell(!!r.solved));
    });
    $('#v-close', ov).focus();
    ov.addEventListener('keydown', e => { if (e.key === 'Escape' && !e.defaultPrevented) $('#v-close', ov).click(); trapTab(e, ov); });
    post('/browser/verify', { action: 'start', site, phone: isPhone() }).then(r => r.json()).then(r => {
        if (!r.ok) { running = false; status.innerHTML = esc(r.reason || 'Could not start the background browser.'); return; }
        tick();
    }).catch(() => { running = false; status.textContent = 'Could not reach RaveBSD.'; });
}
