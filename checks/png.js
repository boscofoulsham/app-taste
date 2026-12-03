// Minimal PNG decoder for the screenshots Chromium gives Playwright: 8-bit RGB or RGBA,
// not interlaced. Used to compare two screenshots of the same box pixel by pixel.
// PNG format: https://www.w3.org/TR/png-3/ (chunks section 5, filters section 7.3 and 9).

import { inflateSync } from 'node:zlib';

/** Decode a PNG buffer to { width, height, data } with data as RGBA bytes. */
export function decodePng(buf) {
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error('not a PNG');
  let pos = 8;
  let width = 0;
  let height = 0;
  let colorType = 0;
  const idat = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('latin1', pos + 4, pos + 8);
    const body = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      const depth = body[8];
      colorType = body[9];
      if (depth !== 8 || (colorType !== 2 && colorType !== 6) || body[12] !== 0) {
        throw new Error(`unsupported PNG (depth ${depth}, colour type ${colorType}, interlace ${body[12]})`);
      }
    } else if (type === 'IDAT') {
      idat.push(body);
    } else if (type === 'IEND') {
      break;
    }
    pos += 12 + len;
  }
  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const raw = inflateSync(Buffer.concat(idat));
  const px = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? px[dst + x - bpp] : 0;
      const b = y > 0 ? px[dst - stride + x] : 0;
      const c = x >= bpp && y > 0 ? px[dst - stride + x - bpp] : 0;
      let v = raw[src + x];
      if (filter === 1) v += a;
      else if (filter === 2) v += b;
      else if (filter === 3) v += (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      px[dst + x] = v & 0xff;
    }
  }
  if (bpp === 4) return { width, height, data: px };
  const data = Buffer.alloc(width * height * 4);
  for (let i = 0, j = 0; i < px.length; i += 3, j += 4) {
    data[j] = px[i];
    data[j + 1] = px[i + 1];
    data[j + 2] = px[i + 2];
    data[j + 3] = 255;
  }
  return { width, height, data };
}

/**
 * Count pixels that differ visibly between two same-sized screenshots. A pixel counts
 * when any channel moves by `minDelta` or more (8 of 255 is about 3%), so a near-transparent
 * ring doesn't count but a light grey background change (#fff to #f6f8fa) does.
 */
export function changedPixels(a, b, minDelta = 8) {
  const A = decodePng(a);
  const B = decodePng(b);
  if (A.width !== B.width || A.height !== B.height) return A.width * A.height;
  let n = 0;
  for (let i = 0; i < A.data.length; i += 4) {
    if (Math.abs(A.data[i] - B.data[i]) >= minDelta ||
        Math.abs(A.data[i + 1] - B.data[i + 1]) >= minDelta ||
        Math.abs(A.data[i + 2] - B.data[i + 2]) >= minDelta) n++;
  }
  return n;
}

/**
 * Pixels that changed when focus left (a -> b) and came back when focus returned (c ~ a).
 * A focus style does both. What a blur handler draws, such as a validation message, stays
 * after focus comes back, so it is not counted. Without `c` this is changedPixels(a, b).
 */
export function focusPixels(a, b, c, minDelta = 8) {
  if (!c) return changedPixels(a, b, minDelta);
  const A = decodePng(a);
  const B = decodePng(b);
  const C = decodePng(c);
  if (A.width !== B.width || A.height !== B.height || A.width !== C.width || A.height !== C.height) return changedPixels(a, b, minDelta);
  const differs = (X, Y, i) => Math.abs(X.data[i] - Y.data[i]) >= minDelta ||
    Math.abs(X.data[i + 1] - Y.data[i + 1]) >= minDelta || Math.abs(X.data[i + 2] - Y.data[i + 2]) >= minDelta;
  let n = 0;
  for (let i = 0; i < A.data.length; i += 4) if (differs(A, B, i) && !differs(A, C, i)) n++;
  return n;
}
