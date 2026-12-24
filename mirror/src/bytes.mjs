// Byte helpers for tar paths and ZON strings. A Latin-1 string holds one byte
// per code unit, so path bytes survive round trips without UTF-8 replacement.

const CHUNK = 0x8000;

export function latin1FromBytes(bytes, start = 0, end = bytes.length) {
  let out = "";
  for (let i = start; i < end; i += CHUNK) {
    const stop = Math.min(i + CHUNK, end);
    out += String.fromCharCode.apply(null, bytes.subarray(i, stop));
  }
  return out;
}

export function bytesFromLatin1(text) {
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i) & 0xff;
  return out;
}

export function compareLatin1(a, b) {
  const shared = Math.min(a.length, b.length);
  for (let i = 0; i < shared; i++) {
    const diff = a.charCodeAt(i) - b.charCodeAt(i);
    if (diff !== 0) return diff;
  }
  return a.length - b.length;
}
