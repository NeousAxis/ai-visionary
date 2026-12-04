// lib/net/safe-fetch.ts — fetch for URLs that come from outside (visitors, agents, chat).
//
// Why this exists: on 04.12.2026 an outside client submitted to the AYO scan
// http://127.0.0.1.nip.io:3000/, http://[::1]:3000/ and http://169.254.169.254.nip.io/...
// isAllowedUrl() only read the hostname as text, so a public name that resolves to a
// private address (nip.io, sslip.io, any DNS the attacker controls) and the bracketed
// IPv6 loopback both got through: the VPS fetched its own app and the cloud metadata
// service on the attacker's behalf.
//
// The rule enforced here is about the ADDRESS actually dialled, not the name:
//   1. every hostname is resolved and EVERY address it returns must be public;
//   2. that check runs inside the socket's own DNS lookup, so the address we vet is the
//      address we connect to (no gap for a DNS answer that changes between check and use);
//   3. redirects are followed by hand and every hop goes through 1 and 2 again;
//   4. a headless Chromium page gets the same check on each request it makes.

import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import zlib from 'node:zlib';
import type { Readable } from 'node:stream';

// Three separate lists on purpose: a single net.BlockList also tests IPv4 addresses
// against its IPv6 rules (as ::ffff:a.b.c.d), so an IPv4-mapped rule would refuse every
// IPv4 address on the Internet.
const BLOCKED_V4 = new net.BlockList();
for (const [addr, prefix] of [
    ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
    ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
    ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) BLOCKED_V4.addSubnet(addr, prefix, 'ipv4');
const BLOCKED_V6 = new net.BlockList();
for (const [addr, prefix] of [
    ['64:ff9b:1::', 48], ['100::', 64], ['2001::', 23], ['2001:db8::', 32], ['2002::', 16],
    ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8],
] as const) BLOCKED_V6.addSubnet(addr, prefix, 'ipv6');
/** IPv6 ranges that carry an IPv4 address in their last 32 bits: judged by that address. */
const EMBEDS_V4 = new net.BlockList();
for (const [addr, prefix] of [['::', 96], ['::ffff:0:0', 96], ['64:ff9b::', 96]] as const) EMBEDS_V4.addSubnet(addr, prefix, 'ipv6');

/** Last 32 bits of an IPv6 address, as dotted IPv4. */
function embeddedV4(ip: string): string {
    let s = ip.toLowerCase();
    const dotted = s.match(/(\d+\.\d+\.\d+\.\d+)$/);
    if (dotted) return dotted[1];
    const [head, tail = ''] = s.split('::');
    const h = head ? head.split(':') : [];
    const t = tail ? tail.split(':') : [];
    const groups = s.includes('::') ? [...h, ...Array(8 - h.length - t.length).fill('0'), ...t] : h;
    const hi = parseInt(groups[6] || '0', 16);
    const lo = parseInt(groups[7] || '0', 16);
    s = [hi >> 8, hi & 255, lo >> 8, lo & 255].join('.');
    return s;
}

const BLOCKED_NAMES = /(^|\.)(localhost|local|internal|localdomain|home\.arpa)$/;

export class BlockedUrlError extends Error {
    constructor(detail: string) {
        super(`url not allowed (${detail})`);
        this.name = 'BlockedUrlError';
    }
}

/** URL.hostname keeps IPv6 brackets and may end with a dot: neither belongs to the address. */
export function bareHost(hostname: string): string {
    return hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
}

/** True only for a routable, public unicast IP. Anything unparseable is refused. */
export function isPublicIp(ip: string): boolean {
    const family = net.isIP(ip);
    if (!family) return false;
    if (family === 4) return !BLOCKED_V4.check(ip, 'ipv4');
    if (EMBEDS_V4.check(ip, 'ipv6')) return !BLOCKED_V4.check(embeddedV4(ip), 'ipv4');
    return !BLOCKED_V6.check(ip, 'ipv6');
}

/** Synchronous part of the policy: scheme, literal IPs and reserved names. */
export function checkUrlShape(url: URL): void {
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new BlockedUrlError(`protocol ${url.protocol}`);
    // Web ports only. The VPS's own public IP is a public address, yet from the VPS it
    // reaches every service bound to 0.0.0.0 (the app on :3000, sshd): 83.228.229.212.nip.io:3000
    // was used that way on 04.12.2026. On 80/443 it only meets nginx, like any visitor.
    if (url.port && url.port !== '80' && url.port !== '443') throw new BlockedUrlError(`port ${url.port}`);
    const host = bareHost(url.hostname);
    if (!host) throw new BlockedUrlError('no host');
    if (net.isIP(host)) {
        if (!isPublicIp(host)) throw new BlockedUrlError(`private address ${host}`);
        return;
    }
    if (BLOCKED_NAMES.test(host) || !host.includes('.')) throw new BlockedUrlError(`reserved name ${host}`);
}

/** Full policy: shape, then every address the name resolves to must be public. */
export async function assertPublicUrl(raw: string | URL): Promise<URL> {
    const url = typeof raw === 'string' ? new URL(raw) : raw;
    checkUrlShape(url);
    const host = bareHost(url.hostname);
    if (net.isIP(host)) return url;
    const addrs = await dns.promises.lookup(host, { all: true, verbatim: true });
    const bad = addrs.find((a) => !isPublicIp(a.address));
    if (!addrs.length || bad) throw new BlockedUrlError(`${host} resolves to ${bad ? bad.address : 'nothing'}`);
    return url;
}

/**
 * Drop-in for the socket's DNS lookup. The connection can only be made to an address that
 * passed isPublicIp, because this is the lookup that produces it.
 */
const guardedLookup = ((hostname: string, options: dns.LookupOptions, callback: (...args: unknown[]) => void) => {
    dns.lookup(hostname, { ...options, all: true, verbatim: true }, (err, addrs) => {
        if (err) return callback(err);
        const list = addrs as dns.LookupAddress[];
        const bad = list.find((a) => !isPublicIp(a.address));
        if (!list.length || bad) return callback(new BlockedUrlError(`${hostname} resolves to ${bad ? bad.address : 'nothing'}`));
        if (options.all) return callback(null, list);
        return callback(null, list[0].address, list[0].family);
    });
}) as unknown as net.LookupFunction;

export interface SafeFetchInit {
    method?: string;
    headers?: Record<string, string>;
    redirect?: 'follow' | 'manual' | 'error';
    signal?: AbortSignal;
    maxRedirects?: number;
    /** Bodies larger than this are cut, not rejected: callers only read text out of them. */
    maxBytes?: number;
}

const REDIRECT = new Set([301, 302, 303, 307, 308]);
const NULL_BODY = new Set([101, 103, 204, 205, 304]);
const DEFAULT_TIMEOUT_MS = 15000;

interface RawResponse { status: number; headers: http.IncomingHttpHeaders; stream: http.IncomingMessage }

function requestOnce(url: URL, method: string, headers: Record<string, string>, signal: AbortSignal): Promise<RawResponse> {
    const mod = url.protocol === 'https:' ? https : http;
    return new Promise((resolve, reject) => {
        const req = mod.request(url, { method, headers, signal, lookup: guardedLookup }, (res) => {
            resolve({ status: res.statusCode || 0, headers: res.headers, stream: res });
        });
        req.on('error', reject);
        req.end();
    });
}

function decoded(raw: RawResponse): Readable {
    const enc = String(raw.headers['content-encoding'] || '').trim().toLowerCase();
    if (enc === 'gzip' || enc === 'x-gzip') return raw.stream.pipe(zlib.createGunzip());
    if (enc === 'deflate') return raw.stream.pipe(zlib.createInflate());
    if (enc === 'br') return raw.stream.pipe(zlib.createBrotliDecompress());
    return raw.stream;
}

async function readCapped(stream: Readable, maxBytes: number): Promise<Buffer> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of stream) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        chunks.push(buf);
        size += buf.length;
        if (size >= maxBytes) {
            stream.destroy();
            break;
        }
    }
    return Buffer.concat(chunks).subarray(0, maxBytes);
}

/**
 * fetch() for outside URLs. Same Response object as fetch, so callers keep using
 * res.ok, res.status, res.text(), res.headers and res.url. Throws BlockedUrlError when
 * the URL, or any redirect hop, points at a non-public address.
 */
export async function safeFetch(input: string | URL, init: SafeFetchInit = {}): Promise<Response> {
    const signal = init.signal ?? AbortSignal.timeout(DEFAULT_TIMEOUT_MS);
    const maxRedirects = init.maxRedirects ?? 5;
    const maxBytes = init.maxBytes ?? 15 * 1024 * 1024;
    const redirect = init.redirect ?? 'follow';
    const headers: Record<string, string> = { 'accept-encoding': 'gzip, deflate, br', ...init.headers };
    let method = (init.method || 'GET').toUpperCase();
    let url = typeof input === 'string' ? new URL(input) : input;

    for (let hop = 0; ; hop++) {
        checkUrlShape(url);
        const raw = await requestOnce(url, method, headers, signal);
        const location = raw.headers.location;

        if (redirect !== 'manual' && REDIRECT.has(raw.status) && location) {
            raw.stream.resume();
            if (redirect === 'error') throw new Error(`redirect to ${location}`);
            if (hop >= maxRedirects) throw new Error('too many redirects');
            url = new URL(location, url);
            if (raw.status === 303 || ((raw.status === 301 || raw.status === 302) && method === 'POST')) method = 'GET';
            continue;
        }

        const noBody = method === 'HEAD' || NULL_BODY.has(raw.status);
        const body = noBody ? null : new Uint8Array(await readCapped(decoded(raw), maxBytes));
        if (noBody) raw.stream.resume();

        const outHeaders = new Headers();
        for (const [k, v] of Object.entries(raw.headers)) {
            if (v === undefined) continue;
            // The body handed back is already decoded and possibly cut.
            if (k === 'content-encoding' || k === 'content-length') continue;
            for (const item of Array.isArray(v) ? v : [v]) outHeaders.append(k, item);
        }
        const status = raw.status >= 200 && raw.status <= 599 ? raw.status : 502;
        const res = new Response(body, { status, headers: outHeaders });
        Object.defineProperty(res, 'url', { value: url.toString() });
        Object.defineProperty(res, 'redirected', { value: hop > 0 });
        return res;
    }
}

interface InterceptableRequest {
    url(): string;
    continue(): Promise<void>;
    abort(errorCode?: string): Promise<void>;
    isInterceptResolutionHandled?(): boolean;
}
interface GuardablePage {
    setRequestInterception(value: boolean): Promise<void>;
    on(event: 'request', handler: (req: InterceptableRequest) => void): unknown;
}

/**
 * Puppeteer page: every request the page makes (navigation, each redirect hop, scripts,
 * fetch/XHR, frames) is let through only if its host resolves to public addresses.
 */
export async function guardPage(page: GuardablePage): Promise<void> {
    const verdicts = new Map<string, Promise<boolean>>();
    await page.setRequestInterception(true);
    page.on('request', (req) => {
        if (req.isInterceptResolutionHandled?.()) return;
        let key: string;
        try {
            const u = new URL(req.url());
            if (u.protocol === 'data:' || u.protocol === 'blob:') { req.continue().catch(() => {}); return; }
            key = `${u.protocol}//${u.host}`;
            if (!verdicts.has(key)) verdicts.set(key, assertPublicUrl(u).then(() => true, () => false));
        } catch {
            req.abort('blockedbyclient').catch(() => {});
            return;
        }
        verdicts.get(key)!.then((ok) => {
            if (!ok) console.warn(`[safe-fetch] browser request blocked: ${key}`);
            return ok ? req.continue() : req.abort('blockedbyclient');
        }).catch(() => {});
    });
}
