// Gluetun's control server: is the tunnel up, which exit and public IP, the forwarded port, switching exit.
// RaveBSD cannot route itself through Gluetun (that is network_mode in compose). When "Send everything
// through Gluetun" is on, RaveBSD checks the tunnel every minute and, if it drops and "Stop if the tunnel
// drops" is on, pauses searching and downloading until it is back.
import tls from 'node:tls';
import { settings } from './config.js';

export const vpn = { up: null, checkedAt: 0, ip: '', country: '', city: '', region: '', org: '', port: 0, error: '' };
let onChange = () => {};
export const onVpnChange = fn => { onChange = fn; };
let onExit = () => {};
export const onNewExit = fn => { onExit = fn; }; // the tunnel comes out somewhere else

async function call(p, init = {}) {
    const url = String(settings.vpn.controlUrl || '').replace(/\/+$/, '');
    if (!url) throw new Error('No control server address set');
    const res = await fetch(url + p, {
        ...init,
        headers: { ...(settings.vpn.apiKey ? { 'X-API-Key': settings.vpn.apiKey } : {}), ...(init.body ? { 'Content-Type': 'application/json' } : {}) },
        signal: AbortSignal.timeout(6000),
    }).catch(() => { throw new Error('Could not reach the control server'); });
    if (res.status === 401) throw new Error(settings.vpn.apiKey ? 'The control server refused the API key' : 'The control server wants an API key');
    if (!res.ok) throw new Error('The control server answered ' + res.status);
    return res.json().catch(() => ({}));
}

// An address says the tunnel is there, not that anything gets through: a provider can accept a key and still hold
// everything back. So a connection is opened to one of two DNS services and closed again; nothing is asked of them.
const reach = (host, servername) => new Promise((ok, no) => {
    const c = tls.connect({ host, port: 443, servername, timeout: 6000 }, () => { c.destroy(); ok(true); });
    c.on('error', no); c.on('timeout', () => c.destroy(new Error('silence')));
});
export const probe = { through: () => Promise.any([reach('1.1.1.1', 'one.one.one.one'), reach('9.9.9.9', 'dns.quad9.net')]).catch(() => false) };

export async function checkVpn() {
    const was = vpn.up, from = vpn.ip;
    try {
        const st = await call('/v1/vpn/status');
        // Decided once everything is known, so a tunnel without an address yet never counts as up in between.
        const running = st.status === 'running';
        const ip = await call('/v1/publicip/ip').catch(() => ({}));
        vpn.ip = ip.public_ip || ''; vpn.country = ip.country || ''; vpn.city = ip.city || ''; vpn.region = ip.region || ''; vpn.org = ip.organization || '';
        // Newer Gluetun uses /v1/portforward, older /v1/openvpn/portforwarded.
        const pf = await call('/v1/portforward').catch(() => call('/v1/openvpn/portforwarded').catch(() => ({})));
        vpn.port = Number(pf.port) || 0;
        // Asked twice, so one lost connection stops nothing.
        const through = running && !!vpn.ip && (await probe.through() || await new Promise(r => setTimeout(r, 2000)).then(probe.through));
        vpn.up = through;
        vpn.error = !running ? 'The tunnel is ' + (st.status || 'down') : !vpn.ip ? 'No public IP yet' : through ? '' : 'Connected, but nothing gets through';
    } catch (e) {
        vpn.up = false;
        vpn.error = e.message;
    }
    vpn.checkedAt = Date.now();
    if (was !== vpn.up) onChange(vpn);
    if (from && vpn.ip && from !== vpn.ip) onExit();
    return vpn;
}

// Asks Gluetun for a new exit by restarting the VPN (it picks a server again from its own settings).
export async function switchExit() {
    await call('/v1/vpn/status', { method: 'PUT', body: JSON.stringify({ status: 'stopped' }) });
    await call('/v1/vpn/status', { method: 'PUT', body: JSON.stringify({ status: 'running' }) });
    await new Promise(r => setTimeout(r, 3000));
    return checkVpn();
}

// Searches and downloads stop only when the owner asked for it and the tunnel is known to be down.
export const vpnBlocks = () => settings.vpn.enabled && settings.vpn.stopOnDrop && vpn.up === false;

setInterval(() => { if (settings.vpn.enabled) checkVpn(); }, 60e3).unref();
