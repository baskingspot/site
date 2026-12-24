// An HTTPS GET over a raw TCP socket, for upstreams that reject the
// X-Forwarded-For header Cloudflare adds to every fetch() subrequest.
//
// Codeberg answers 403 "Access denied." when X-Forwarded-For is present, and
// fetch() always sends it. A cloudflare:sockets connection speaks HTTP/1.1
// directly, so the request carries only the headers built here.

import { connect } from "cloudflare:sockets";

const encoder = new TextEncoder();
const decoder = new TextDecoder("latin1");
const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
const MAX_HEADER_BYTES = 64 * 1024;

function findHeaderEnd(bytes) {
  for (let i = 0; i + 3 < bytes.length && i < MAX_HEADER_BYTES; i++) {
    if (
      bytes[i] === 0x0d &&
      bytes[i + 1] === 0x0a &&
      bytes[i + 2] === 0x0d &&
      bytes[i + 3] === 0x0a
    ) {
      return i;
    }
  }
  return -1;
}

function concat(chunks, total) {
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function decodeChunked(bytes) {
  const chunks = [];
  let offset = 0;
  let total = 0;
  while (true) {
    const lineEnd = bytes.indexOf(0x0d, offset);
    if (lineEnd < 0 || lineEnd + 1 >= bytes.length || bytes[lineEnd + 1] !== 0x0a) {
      throw new Error("malformed chunked response");
    }
    const line = decoder.decode(bytes.subarray(offset, lineEnd));
    const size = Number.parseInt(line.split(";")[0].trim(), 16);
    if (!Number.isFinite(size) || size < 0) throw new Error("malformed chunk size");
    offset = lineEnd + 2;
    if (size === 0) break;
    if (offset + size + 2 > bytes.length) throw new Error("truncated chunked response");
    const chunk = bytes.subarray(offset, offset + size);
    chunks.push(chunk);
    total += chunk.byteLength;
    offset += size + 2;
  }
  return concat(chunks, total);
}

export async function socketFetch(input, init = {}) {
  const url = new URL(typeof input === "string" ? input : input.url);
  if (url.protocol !== "https:") throw new TypeError("socket fetch requires https");
  const port = url.port === "" ? 443 : Number(url.port);
  const headers = new Headers(init.headers);
  let request = `GET ${url.pathname}${url.search} HTTP/1.1\r\n`;
  request += `Host: ${url.host}\r\n`;
  for (const [name, value] of headers) {
    const lower = name.toLowerCase();
    if (lower === "host" || lower === "connection" || lower === "accept-encoding") continue;
    request += `${name}: ${value}\r\n`;
  }
  request += "Accept-Encoding: identity\r\nConnection: close\r\n\r\n";

  const socket = connect({ hostname: url.hostname, port }, { secureTransport: "on" });
  const onAbort = () => {
    try {
      socket.close();
    } catch {
      // The socket is already closed.
    }
  };
  if (init.signal) {
    if (init.signal.aborted) onAbort();
    else init.signal.addEventListener("abort", onAbort, { once: true });
  }
  try {
    const writer = socket.writable.getWriter();
    await writer.write(encoder.encode(request));

    const reader = socket.readable.getReader();
    const chunks = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > MAX_RESPONSE_BYTES) throw new Error("upstream response too large");
      chunks.push(value);
    }
    const bytes = concat(chunks, total);
    const headerEnd = findHeaderEnd(bytes);
    if (headerEnd < 0) throw new Error("malformed HTTP response");
    const head = decoder.decode(bytes.subarray(0, headerEnd)).split("\r\n");
    const statusMatch = /^HTTP\/\d\.\d (\d{3})/.exec(head[0] ?? "");
    if (statusMatch === null) throw new Error("malformed HTTP status line");
    const responseHeaders = new Headers();
    for (const line of head.slice(1)) {
      const colon = line.indexOf(":");
      if (colon <= 0) continue;
      responseHeaders.append(line.slice(0, colon).trim(), line.slice(colon + 1).trim());
    }
    let body = bytes.subarray(headerEnd + 4);
    const transfer = responseHeaders.get("transfer-encoding") ?? "";
    if (transfer.toLowerCase().includes("chunked")) {
      body = decodeChunked(body);
      responseHeaders.delete("transfer-encoding");
    }
    return new Response(body, { status: Number(statusMatch[1]), headers: responseHeaders });
  } finally {
    if (init.signal) init.signal.removeEventListener("abort", onAbort);
    try {
      socket.close();
    } catch {
      // Already closed after the peer ended the connection.
    }
  }
}
