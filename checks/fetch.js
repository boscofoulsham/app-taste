// The one place app-taste opens a network connection for a page: an allowed request (guard.js)
// is fetched here, in Node, and the answer handed to the browser.
//
// Before connecting, the host name is resolved once and every address it resolves to is
// checked. If any of them is local (address.js) the request is refused, unless the user
// typed that host as an IP or `localhost` (the caller says so with `localOk`). The connection
// is then pinned to the addresses that were checked: Node's own lookup is replaced by one
// that hands back exactly those, so a DNS answer that changes between the check and the
// connection (DNS rebinding) can't send it anywhere else. Once connected, the socket's remote
// address is checked again. Redirects are not followed here; the caller checks each hop and
// calls again, so every hop is resolved and checked on its own.
//
// Node docs: https://nodejs.org/api/http.html#httprequesturl-options-callback (`lookup`, `agent`)
//            https://nodejs.org/api/net.html#socketconnectoptions-connectlistener (`lookup`,
//            called with `all: true` when autoSelectFamily is on)
//            https://nodejs.org/api/dns.html#dnspromiseslookuphostname-options

import { request as httpRequest, Agent as HttpAgent } from 'node:http';
import { request as httpsRequest, Agent as HttpsAgent } from 'node:https';
import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import { localKind, isLocalName, v6Words } from './address.js';

export class LocalAddressError extends Error {
  constructor(host, address, kind) {
    super(host === address ? `${host} is a ${kind} address` : `${host} resolves to ${address}, a ${kind} address`);
    this.host = host;
    this.address = address;
    this.kind = kind;
  }
}

const TLS_CODES = /^(ERR_TLS_|ERR_SSL_|CERT_|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_(GET|VERIFY)_|HOSTNAME_MISMATCH)/;

/**
 * Why a fetch failed, in a few plain words, for the report: "connection refused (nothing is
 * listening there)", "the name did not resolve", "timed out after 30s". Node puts the code on
 * the error or, when it tried several addresses (localhost is 127.0.0.1 and ::1), on each
 * error inside an AggregateError.
 */
export function describeFetchError(e) {
  const codes = [e && e.code, ...((e && e.errors) || []).map((x) => x && x.code)].filter(Boolean);
  const has = (c) => codes.includes(c);
  if (has('ECONNREFUSED')) return 'connection refused (nothing is listening there)';
  if (has('ENOTFOUND') || has('EAI_NONAME') || has('EAI_NODATA')) return 'the name did not resolve';
  if (has('EAI_AGAIN')) return 'the name did not resolve (no answer from the name server)';
  if (has('ETIMEDOUT')) return 'connecting timed out';
  if (has('ECONNRESET')) return 'the server closed the connection';
  if (has('EHOSTUNREACH') || has('ENETUNREACH')) return "the address can't be reached from this machine";
  const msg = String((e && e.message) || '').split('\n')[0].slice(0, 200);
  // https:// to a server that speaks plain HTTP (a dev server, most often): OpenSSL reads the
  // HTTP answer as a TLS record and says "wrong version number".
  if (has('ERR_SSL_WRONG_VERSION_NUMBER') || (has('EPROTO') && /wrong version number/i.test(msg))) {
    return "TLS error: the server isn't speaking HTTPS (try http://)";
  }
  const tls = codes.find((c) => TLS_CODES.test(c));
  if (tls) return `TLS error (${tls})`;
  return msg || codes[0] || 'unknown error';
}

/** Biggest response app-taste passes to the browser. */
export const MAX_BODY = 64 * 1024 * 1024;

// Not passed on: hop-by-hop headers, and ones Node sets itself.
const DROP_REQUEST = new Set(['host', 'connection', 'keep-alive', 'proxy-connection', 'proxy-authorization', 'transfer-encoding',
  'te', 'trailer', 'upgrade', 'content-length', 'accept-encoding']);
const DROP_RESPONSE = new Set(['connection', 'keep-alive', 'transfer-encoding', 'content-length', 'content-encoding', 'trailer', 'upgrade']);

/** The system resolver: every address, in the order the system gives them. */
export async function systemResolve(hostname) {
  return dnsLookup(hostname, { all: true });
}

/**
 * Resolve a host once and check every address. Returns [{ address, family }].
 * @param {string} hostname  as in a URL (IPv6 in brackets is fine)
 * @param {object} o
 * @param {boolean} [o.localOk]  the user typed this host as an IP or localhost
 * @param {Function} [o.resolve]  hostname -> Promise<[{address, family}]> (tests pass a stub)
 * @param {Function} [o.kindOf]  address -> local kind or null (tests only)
 */
export async function resolveChecked(hostname, { localOk = false, resolve = systemResolve, kindOf = localKind } = {}) {
  const host = String(hostname).replace(/^\[|\]$/g, '');
  let addrs;
  const v = isIP(host);
  if (v) addrs = [{ address: host, family: v }];
  // localhost is this machine by definition (RFC 6761); it is never looked up, so no resolver
  // can point it at the LAN.
  else if (isLocalName(host)) addrs = [{ address: '127.0.0.1', family: 4 }, { address: '::1', family: 6 }];
  else addrs = (await resolve(host)).map((a) => ({ address: a.address, family: a.family || isIP(a.address) }));
  if (!addrs.length) throw Object.assign(new Error(`${host} did not resolve`), { code: 'ENOTFOUND' });
  if (!localOk) {
    for (const a of addrs) {
      const kind = kindOf(a.address);
      if (kind) throw new LocalAddressError(host, a.address, kind);
    }
  }
  return addrs;
}

/** One spelling per address, so ::ffff:7f00:1 and 127.0.0.1 compare equal. */
export function sameAddressKey(address) {
  const a = String(address).replace(/^\[|\]$/g, '');
  const w = isIP(a) === 4 ? v6Words('::ffff:' + a) : v6Words(a);
  return w ? w.join(':') : a;
}

/** A lookup for net.connect that only ever hands back the addresses already checked. */
export function pinnedLookup(addrs) {
  return (name, opts, cb) => {
    if (typeof opts === 'function') { cb = opts; opts = {}; }
    const fam = opts && (opts.family === 4 || opts.family === 6) ? opts.family : 0;
    const list = fam ? addrs.filter((a) => a.family === fam) : addrs;
    if (!list.length) { cb(Object.assign(new Error(`no IPv${fam} address for ${name}`), { code: 'ENOTFOUND' })); return; }
    if (opts && opts.all) cb(null, list.map((a) => ({ address: a.address, family: a.family })));
    else cb(null, list[0].address, list[0].family);
  };
}

function decoder(encoding) {
  const e = String(encoding || '').trim().toLowerCase();
  if (e === 'gzip' || e === 'x-gzip') return createGunzip();
  if (e === 'deflate') return createInflate();
  if (e === 'br') return createBrotliDecompress();
  return null;
}

/**
 * Fetch one URL (no redirects followed). Resolves to { status, headers, body, address }.
 * headers is a plain object; repeated headers are joined (set-cookie with newlines, as
 * Playwright's route.fulfill expects).
 * @param {string} url
 * @param {object} o  { method, headers, body, timeout, deadline, localOk, resolve, kindOf, onAnswer }
 *   timeout: how long the fetch may take, name lookup included (the error says "timed out
 *   after <timeout>"). deadline: an earlier end, as a Date.now() time, for a caller that
 *   shares one budget across redirect hops. onAnswer(status) is called when the response
 *   headers arrive, before the body.
 */
export async function fetchChecked(url, { method = 'GET', headers = {}, body = null, timeout = 30000, deadline, localOk = false, resolve, kindOf = localKind, onAnswer } = {}) {
  const u = new URL(url);
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error(`can't fetch ${u.protocol} URLs`);
  const end = Math.min(Date.now() + timeout, deadline ?? Infinity);
  // timedOut: this timer, not the network, ended it. answered: the server had already sent
  // its response headers, so it was up and sending (an event stream never stops).
  const timedOut = (answered) => Object.assign(new Error(`timed out after ${Math.round(timeout / 100) / 10}s`), { timedOut: true, answered });
  // The name lookup counts against the same time: a resolver that is slow or never answers
  // can't hold a request (or a run waiting for one) past it.
  let lookupTimer;
  const addrs = await Promise.race([
    resolveChecked(u.hostname, { localOk, resolve, kindOf }),
    new Promise((_, no) => { lookupTimer = setTimeout(() => no(timedOut(false)), Math.max(0, end - Date.now())); }),
  ]).finally(() => clearTimeout(lookupTimer));
  const allowedAddress = new Set(addrs.map((a) => sameAddressKey(a.address)));
  const out = {};
  for (const [k, v] of Object.entries(headers)) if (!DROP_REQUEST.has(k.toLowerCase()) && !k.startsWith(':')) out[k] = v;
  out['accept-encoding'] = 'gzip, deflate, br';
  const secure = u.protocol === 'https:';
  const send = secure ? httpsRequest : httpRequest;
  // A fresh agent: no pooled socket from another request, and none of Node's proxy settings.
  const agent = secure ? new HttpsAgent({ keepAlive: false }) : new HttpAgent({ keepAlive: false });
  return new Promise((ok, fail) => {
    let done = false;
    let answered = false; // the response headers have arrived
    const finish = (err, val) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      agent.destroy();
      if (err) fail(err); else ok(val);
    };
    const req = send(u, { method, headers: out, agent, lookup: pinnedLookup(addrs) }, (res) => {
      answered = true;
      if (onAnswer) { try { onAnswer(res.statusCode); } catch { /* the caller's problem, not the fetch's */ } }
      // A HEAD, 204 or 304 answer has no body to decode, whatever its content-encoding says.
      const empty = method === 'HEAD' || res.statusCode === 204 || res.statusCode === 304;
      const dec = empty ? null : decoder(res.headers['content-encoding']);
      const stream = dec ? res.pipe(dec) : res;
      if (dec) res.on('error', (e) => dec.destroy(e));
      const chunks = [];
      let size = 0;
      stream.on('data', (c) => {
        size += c.length;
        if (size > MAX_BODY) { req.destroy(); finish(new Error(`response over ${MAX_BODY / 1024 / 1024} MB`)); return; }
        chunks.push(c);
      });
      stream.on('error', (e) => finish(e));
      stream.on('end', () => {
        const h = {};
        const raw = res.rawHeaders;
        for (let i = 0; i < raw.length; i += 2) {
          const k = raw[i].toLowerCase();
          if (DROP_RESPONSE.has(k) && !(k === 'content-encoding' && !dec)) continue;
          h[k] = k in h ? h[k] + (k === 'set-cookie' ? '\n' : ', ') + raw[i + 1] : raw[i + 1];
        }
        finish(null, { status: res.statusCode, headers: h, body: Buffer.concat(chunks), address: req.socket && req.socket.remoteAddress });
      });
    });
    // Belt and braces: the socket must have connected to one of the checked addresses.
    req.on('socket', (s) => {
      s.once('connect', () => {
        const at = s.remoteAddress;
        if (!at || !allowedAddress.has(sameAddressKey(at))) {
          const e = new Error(`connected to ${at}, not an address that was checked`);
          req.destroy(e);
          finish(e);
        }
      });
    });
    req.on('error', (e) => finish(e));
    const timer = setTimeout(() => {
      const e = timedOut(answered);
      req.destroy(e);
      finish(e);
    }, Math.max(0, end - Date.now()));
    if (body && body.length) req.end(body); else req.end();
  });
}
