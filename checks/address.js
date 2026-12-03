// Which IP addresses count as local: this machine, the LAN, link-local (cloud metadata at
// 169.254.169.254), carrier-grade NAT, unique-local IPv6, and the IPv6 forms that carry one of
// those IPv4 addresses inside them. app-taste fetches allowed requests itself (guard.js), and
// refuses to connect to any of these unless the user typed that exact IP or `localhost`.
//
// Ranges: IANA IPv4 Special-Purpose Address Registry,
//   https://www.iana.org/assignments/iana-ipv4-special-registry/
// and IPv6 Special-Purpose Address Registry,
//   https://www.iana.org/assignments/iana-ipv6-special-registry/
// RFC 6598 (100.64/10), RFC 4193 (fc00::/7), RFC 4291 (fe80::/10, ::ffff:0:0/96),
// RFC 6052 (64:ff9b::/96), RFC 8215 (64:ff9b:1::/48), RFC 3056 (2002::/16),
// RFC 6761 section 6.3 (`localhost` and names under it are loopback).

import { isIP } from 'node:net';

const V4 = [
  ['0.0.0.0', 8, 'this-network'],
  ['10.0.0.0', 8, 'private'],
  ['100.64.0.0', 10, 'carrier-grade NAT'],
  ['127.0.0.0', 8, 'loopback'],
  ['169.254.0.0', 16, 'link-local'],
  ['172.16.0.0', 12, 'private'],
  ['192.0.0.0', 24, 'reserved'],
  ['192.168.0.0', 16, 'private'],
  ['198.18.0.0', 15, 'reserved'],
  ['224.0.0.0', 4, 'multicast'],
  ['240.0.0.0', 4, 'reserved'],
];

function v4Number(s) {
  const p = s.split('.');
  if (p.length !== 4) return null;
  let n = 0;
  for (const x of p) {
    if (!/^\d{1,3}$/.test(x) || +x > 255) return null;
    n = n * 256 + +x;
  }
  return n;
}

function v4Kind(s) {
  const n = v4Number(s);
  if (n === null) return 'unreadable';
  for (const [base, bits, kind] of V4) {
    const size = 2 ** (32 - bits);
    const b = v4Number(base);
    if (n >= b && n < b + size) return kind;
  }
  return null;
}

/** An IPv6 address as 8 numbers (16 bits each), or null. Accepts a trailing dotted IPv4. */
export function v6Words(s) {
  let a = s.replace(/^\[|\]$/g, '').toLowerCase();
  if (a.includes('%')) return null; // zone ids never come from a URL
  const tail = /:(\d+\.\d+\.\d+\.\d+)$/.exec(a);
  if (tail) {
    const n = v4Number(tail[1]);
    if (n === null) return null;
    a = a.slice(0, -tail[1].length) + ((n >>> 16) & 0xffff).toString(16) + ':' + (n & 0xffff).toString(16);
  }
  const halves = a.split('::');
  if (halves.length > 2) return null;
  const part = (h) => (h ? h.split(':') : []);
  const head = part(halves[0]);
  const rest = halves.length === 2 ? part(halves[1]) : [];
  const fill = 8 - head.length - rest.length;
  if (halves.length === 2 ? fill < 1 : fill !== 0) return null;
  const words = [...head, ...Array(halves.length === 2 ? fill : 0).fill('0'), ...rest];
  if (words.length !== 8 || words.some((w) => !/^[0-9a-f]{1,4}$/.test(w))) return null;
  return words.map((w) => parseInt(w, 16));
}

const dotted = (hi, lo) => [hi >> 8, hi & 255, lo >> 8, lo & 255].join('.');

function v6Kind(s) {
  const w = v6Words(s);
  if (!w) return 'unreadable';
  const zeroTo = (n) => w.slice(0, n).every((x) => x === 0);
  if (zeroTo(8)) return 'this-network';
  if (zeroTo(7) && w[7] === 1) return 'loopback';
  // IPv4-mapped ::ffff:a.b.c.d, IPv4-translated ::ffff:0:a.b.c.d, IPv4-compatible ::a.b.c.d:
  // judge the IPv4 address inside.
  if (zeroTo(5) && w[5] === 0xffff) return v4Kind(dotted(w[6], w[7]));
  if (zeroTo(4) && w[4] === 0xffff && w[5] === 0) return v4Kind(dotted(w[6], w[7]));
  if (zeroTo(6)) return v4Kind(dotted(w[6], w[7]));
  // NAT64 (64:ff9b::a.b.c.d) and 6to4 (2002:aabb:ccdd::) also carry an IPv4 address.
  if (w[0] === 0x64 && w[1] === 0xff9b && w.slice(2, 6).every((x) => x === 0)) return v4Kind(dotted(w[6], w[7]));
  if (w[0] === 0x64 && w[1] === 0xff9b && w[2] === 1) return 'private';
  if (w[0] === 0x2002) return v4Kind(dotted(w[1], w[2]));
  if (w[0] === 0x100 && w.slice(1, 4).every((x) => x === 0)) return 'reserved'; // discard-only 100::/64
  if ((w[0] & 0xfe00) === 0xfc00) return 'unique-local';
  if ((w[0] & 0xffc0) === 0xfe80) return 'link-local';
  if ((w[0] & 0xffc0) === 0xfec0) return 'private'; // old site-local
  if ((w[0] & 0xff00) === 0xff00) return 'multicast';
  return null;
}

/**
 * What kind of local address this is ('loopback', 'private', 'link-local', ...), or null for
 * an ordinary public address. Anything that can't be read counts as local (fail closed).
 */
export function localKind(address) {
  const a = String(address).replace(/^\[|\]$/g, '');
  const v = isIP(a);
  if (v === 4) return v4Kind(a);
  if (v === 6) return v6Kind(a);
  return 'unreadable';
}

/** `localhost`, or a name under it (RFC 6761): always this machine, never looked up. */
export function isLocalName(hostname) {
  const h = String(hostname).toLowerCase().replace(/\.$/, '');
  return h === 'localhost' || h.endsWith('.localhost');
}

/** A host written as an IP address or a localhost name that points at a local address. */
export function isLocalLiteral(hostname) {
  const h = String(hostname).replace(/^\[|\]$/g, '');
  if (isLocalName(h)) return true;
  return isIP(h) ? localKind(h) !== null : false;
}
