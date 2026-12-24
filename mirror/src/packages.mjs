// The Zig package pull-through proxy at /v1/pkgs/<hash>.tar.gz.
//
// The path key is the package hash from build.zig.zon. On a cache miss the
// ?url= query names an allowlisted upstream (or a git+https GitHub/Codeberg
// repository mapped to its archive endpoint). The archive is validated with
// the Zig 0.17.1 package hash algorithm before the original .tar.gz bytes are
// cached under the path alone. A hit needs no url argument.

import { bytesFromLatin1, compareLatin1 } from "./bytes.mjs";
import { HttpError } from "./errors.mjs";
import { extractTar } from "./tar.mjs";
import { parseManifest } from "./zon.mjs";

export const ALLOWED_HOSTS = new Set([
  "baskingspot.dev",
  "github.com",
  "codeload.github.com",
  "codeberg.org",
]);

export const IMMUTABLE_CACHE_CONTROL = "public, max-age=31536000, immutable";
export const MAX_COMPRESSED_BYTES = 20 * 1024 * 1024;
export const MAX_UNCOMPRESSED_BYTES = 64 * 1024 * 1024;

const MAX_REDIRECTS = 5;
const UPSTREAM_TIMEOUT_MS = 15000;
const GZIP_MIME = new Set([
  "application/gzip",
  "application/x-gzip",
  "application/tar+gzip",
  "application/x-tar-gz",
  "application/x-gtar-compressed",
]);
const UNSUPPORTED_MIME = new Set([
  "application/zip",
  "application/x-zip-compressed",
  "application/java-archive",
  "application/x-xz",
  "application/zstd",
  "application/x-tar",
]);
const BASE64URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

function assertAllowed(url) {
  if (url.protocol !== "https:") throw new HttpError(403, "scheme not allowed\n");
  if (!ALLOWED_HOSTS.has(url.hostname.toLowerCase()))
    throw new HttpError(403, "host not allowed\n");
  if (url.port !== "" && url.port !== "443") throw new HttpError(403, "port not allowed\n");
  if (url.username !== "" || url.password !== "") {
    throw new HttpError(403, "credentials not allowed\n");
  }
}

function decodePart(text) {
  try {
    return decodeURIComponent(text);
  } catch {
    throw new HttpError(422, "invalid git url\n");
  }
}

function encodePart(text) {
  if (text.length === 0 || text === "." || text === ".." || text.includes("\\")) {
    throw new HttpError(422, "invalid git url\n");
  }
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) throw new HttpError(422, "invalid git url\n");
  }
  return encodeURIComponent(text);
}

function repoParts(url) {
  let path = url.pathname;
  if (!path.startsWith("/")) throw new HttpError(422, "invalid git url\n");
  let parts = path.slice(1).split("/");
  if (parts.length === 3 && parts[2] === "") parts = parts.slice(0, 2);
  if (parts.length !== 2) throw new HttpError(422, "invalid git url\n");
  let owner = decodePart(parts[0]);
  let repo = decodePart(parts[1]);
  if (repo.endsWith(".git")) repo = repo.slice(0, -4);
  if (!owner || !repo || owner.includes("/") || repo.includes("/")) {
    throw new HttpError(422, "invalid git url\n");
  }
  if (owner === "." || owner === ".." || repo === "." || repo === "..") {
    throw new HttpError(422, "invalid git url\n");
  }
  return { owner, repo };
}

function refOf(url) {
  const hash = url.hash;
  if (hash.length <= 1) throw new HttpError(422, "git url missing ref\n");
  const ref = decodePart(hash.slice(1));
  if (ref.length === 0) throw new HttpError(422, "git url missing ref\n");
  if (ref === "." || ref === "..") throw new HttpError(422, "invalid git ref\n");
  for (let i = 0; i < ref.length; i++) {
    const code = ref.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) throw new HttpError(422, "invalid git ref\n");
  }
  return ref;
}

function encodeGitHubRef(ref) {
  const parts = ref.split("/");
  return parts.map((part) => encodePart(part)).join("/");
}

function formatFromPath(pathname) {
  const path = pathname.toLowerCase();
  if (path.endsWith(".tar.gz") || path.endsWith(".tgz")) return "gzip";
  if (path.endsWith("/tar.gz") || path.includes("/tar.gz/")) return "gzip";
  if (path.endsWith(".zip") || path.endsWith(".jar")) return "zip";
  if (path.endsWith(".tar.xz") || path.endsWith(".txz") || path.endsWith(".xz")) return "xz";
  if (path.endsWith(".tar.zst") || path.endsWith(".tzst") || path.endsWith(".zst")) return "zst";
  if (path.endsWith(".tar")) return "tar";
  return undefined;
}

function formatFromUrl(url) {
  return formatFromPath(url.pathname);
}

/**
 * Resolve the ?url= value to one upstream URL. git+https GitHub and Codeberg
 * URLs map to ordinary archive tarballs; other git URLs are not mapped.
 */
export function resolveUpstream(raw) {
  if (typeof raw !== "string" || raw.length === 0) throw new HttpError(400, "missing url\n");

  if (raw.startsWith("git+")) {
    let url;
    try {
      url = new URL(raw.slice(4));
    } catch {
      throw new HttpError(400, "invalid url\n");
    }
    assertAllowed(url);
    if (url.hostname.toLowerCase() === "github.com") {
      const { owner, repo } = repoParts(url);
      const ref = refOf(url);
      const mapped = `https://codeload.github.com/${encodePart(owner)}/${encodePart(repo)}/tar.gz/${encodeGitHubRef(ref)}`;
      return { url: new URL(mapped), kind: "gzip", mapped: true };
    }
    if (url.hostname.toLowerCase() === "codeberg.org") {
      const { owner, repo } = repoParts(url);
      const ref = refOf(url);
      const mapped = `https://codeberg.org/${encodePart(owner)}/${encodePart(repo)}/archive/${encodeURIComponent(ref)}.tar.gz`;
      return { url: new URL(mapped), kind: "gzip", mapped: true };
    }
    throw new HttpError(422, "unsupported git host\n");
  }

  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new HttpError(400, "invalid url\n");
  }
  assertAllowed(url);
  return { url, kind: formatFromUrl(url), mapped: false };
}

export function matchPackagePath(pathname) {
  const match = /^\/v1\/pkgs\/([^/]+)\.tar\.gz$/.exec(pathname);
  if (match === null) return undefined;
  return { hash: match[1] };
}

async function cancelBody(response) {
  try {
    await response.body?.cancel();
  } catch {
    // The body is already closed or unavailable.
  }
}

async function fetchWithTimeout(fetcher, url, init, timeoutMs) {
  let controller;
  try {
    controller = typeof AbortController === "function" ? new AbortController() : undefined;
  } catch {
    controller = undefined;
  }
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : undefined;
  try {
    const response = await fetcher(url, {
      ...init,
      ...(controller ? { signal: controller.signal } : {}),
    });
    return response;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    const detail = error instanceof Error ? error.message : String(error);
    throw new HttpError(504, `upstream unavailable: ${detail}\n`);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function fetchArchive(resolved, fetcher, timeoutMs) {
  let current = resolved.url;
  const hints = [resolved.kind, formatFromUrl(current)];
  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
    const response = await fetchWithTimeout(
      fetcher,
      current.href,
      {
        method: "GET",
        redirect: "manual",
        headers: {
          accept: "application/gzip, application/octet-stream;q=0.9, */*;q=0.1",
          "user-agent": "baskingspot-pkg-proxy/1.0 (+https://github.com/baskingspot/site)",
        },
      },
      timeoutMs,
    );
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");
      await cancelBody(response);
      if (!location) throw new HttpError(504, "upstream unavailable\n");
      let next;
      try {
        next = new URL(location, current);
      } catch {
        throw new HttpError(504, "upstream unavailable\n");
      }
      assertAllowed(next);
      hints.push(formatFromUrl(next));
      current = next;
      continue;
    }
    if (response.status === 404) {
      await cancelBody(response);
      throw new HttpError(404, "upstream not found\n");
    }
    if (response.status !== 200) {
      const status = response.status;
      let detail = "";
      if (response.body !== null) {
        try {
          const body = await readLimited(response, 256);
          detail = new TextDecoder().decode(body).replace(/\s+/g, " ").trim().slice(0, 160);
        } catch {
          // The body is unreadable or larger than the diagnostic cap.
        }
      }
      await cancelBody(response);
      throw new HttpError(
        504,
        `upstream unavailable (${status})${detail === "" ? "" : `: ${detail}`}\n`,
      );
    }
    return { response, finalUrl: current, hints };
  }
  throw new HttpError(504, "too many redirects\n");
}

function decideGzip(contentType, hints) {
  const mime = (contentType ?? "").split(";")[0].trim().toLowerCase();
  if (GZIP_MIME.has(mime)) return true;
  if (UNSUPPORTED_MIME.has(mime)) throw new HttpError(415, "unsupported archive format\n");
  for (let i = hints.length - 1; i >= 0; i--) {
    const hint = hints[i];
    if (hint === "gzip") return true;
    if (hint !== undefined) throw new HttpError(415, "unsupported archive format\n");
  }
  throw new HttpError(415, "unsupported archive format\n");
}

async function readLimited(response, maxBytes) {
  const contentLength = response.headers.get("content-length");
  if (contentLength !== null && /^[0-9]+$/.test(contentLength.trim())) {
    if (Number(contentLength) > maxBytes) {
      await cancelBody(response);
      throw new HttpError(422, "package too large\n");
    }
  }
  if (response.body && typeof response.body.getReader === "function") {
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          try {
            await reader.cancel();
          } catch {
            // The stream is already closed.
          }
          throw new HttpError(422, "package too large\n");
        }
        chunks.push(value);
      }
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(504, "upstream unavailable\n");
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return out;
  }
  let buffer;
  try {
    buffer = new Uint8Array(await response.arrayBuffer());
  } catch {
    throw new HttpError(504, "upstream unavailable\n");
  }
  if (buffer.length > maxBytes) throw new HttpError(422, "package too large\n");
  return buffer;
}

async function gunzipLimited(bytes, maxBytes) {
  if (bytes.length < 2 || bytes[0] !== 0x1f || bytes[1] !== 0x8b) {
    throw new HttpError(415, "not a gzip archive\n");
  }
  if (typeof DecompressionStream !== "function") {
    throw new HttpError(415, "unsupported archive format\n");
  }
  let reader;
  try {
    const input = new ReadableStream({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    });
    reader = input.pipeThrough(new DecompressionStream("gzip")).getReader();
  } catch {
    throw new HttpError(415, "malformed gzip archive\n");
  }
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          // The stream is already closed.
        }
        throw new HttpError(422, "package too large\n");
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(415, "malformed gzip archive\n");
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function defaultFetch(input, init) {
  let url;
  try {
    url = new URL(typeof input === "string" ? input : input.url);
  } catch {
    return globalThis.fetch(input, init);
  }
  if (url.hostname.toLowerCase() === "codeberg.org") {
    const module = await import("./socket.mjs");
    return module.socketFetch(input, init);
  }
  return globalThis.fetch(input, init);
}

function base64urlNoPad(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const has1 = i + 1 < bytes.length;
    const has2 = i + 2 < bytes.length;
    const b1 = has1 ? bytes[i + 1] : 0;
    const b2 = has2 ? bytes[i + 2] : 0;
    out += BASE64URL[b0 >> 2];
    out += BASE64URL[((b0 & 0x03) << 4) | (b1 >> 4)];
    if (has1) out += BASE64URL[((b1 & 0x0f) << 2) | (b2 >> 6)];
    if (has2) out += BASE64URL[b2 & 0x3f];
  }
  return out;
}

function includePath(path, paths) {
  if (paths === null || paths.size === 0) return true;
  if (paths.has("") || paths.has(".")) return true;
  if (paths.has(path)) return true;
  let dir = path;
  while (true) {
    const slash = dir.lastIndexOf("/");
    if (slash < 0) break;
    dir = dir.slice(0, slash);
    if (paths.has(dir)) return true;
  }
  return false;
}

async function sha256(bytes) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
}

/**
 * Validate and hash a decompressed tar archive. The expected hash is checked
 * when provided. Throws HttpError with 415 for malformed/unsupported archives
 * and 422 for manifest, path, or hash failures.
 */
export async function validateTar(tarBytes, expectedHash) {
  const extracted = extractTar(tarBytes);
  const manifestEntry = extracted.entries.find((entry) => entry.relPath === "build.zig.zon");
  let manifest;
  if (manifestEntry === undefined) {
    manifest = { name: "N", version: "V", id: 0xffff, paths: null };
  } else {
    if (manifestEntry.kind !== "file") throw new HttpError(422, "invalid build.zig.zon\n");
    try {
      manifest = parseManifest(manifestEntry.data);
    } catch {
      throw new HttpError(422, "invalid build.zig.zon\n");
    }
  }

  for (const errorPath of extracted.errors) {
    if (includePath(errorPath, manifest.paths))
      throw new HttpError(422, "unable to extract archive\n");
  }

  const included = [];
  let totalSize = 0;
  for (const entry of extracted.entries) {
    if (!includePath(entry.relPath, manifest.paths)) continue;
    included.push(entry);
    if (entry.kind === "file") totalSize += entry.data.length;
  }

  const digests = [];
  for (const entry of included) {
    const pathBytes = bytesFromLatin1(entry.relPath);
    let payload;
    if (entry.kind === "file") {
      payload = new Uint8Array(pathBytes.length + 2 + entry.data.length);
      payload.set(pathBytes, 0);
      payload.set(entry.data, pathBytes.length + 2);
    } else {
      const linkBytes = bytesFromLatin1(entry.linkName);
      payload = new Uint8Array(pathBytes.length + linkBytes.length);
      payload.set(pathBytes, 0);
      payload.set(linkBytes, pathBytes.length);
    }
    digests.push({ path: entry.relPath, digest: await sha256(payload) });
  }

  digests.sort((a, b) => compareLatin1(a.path, b.path));
  const all = new Uint8Array(digests.length * 32);
  for (let i = 0; i < digests.length; i++) all.set(digests[i].digest, i * 32);
  const digest = await sha256(all);

  const size = Math.min(totalSize, 0xffffffff);
  const hashplus = new Uint8Array(33);
  hashplus[0] = manifest.id & 0xff;
  hashplus[1] = (manifest.id >>> 8) & 0xff;
  hashplus[2] = (manifest.id >>> 16) & 0xff;
  hashplus[3] = (manifest.id >>> 24) & 0xff;
  hashplus[4] = size & 0xff;
  hashplus[5] = (size >>> 8) & 0xff;
  hashplus[6] = (size >>> 16) & 0xff;
  hashplus[7] = (size >>> 24) & 0xff;
  hashplus.set(digest.subarray(0, 25), 8);
  const hash = `${manifest.name}-${manifest.version}-${base64urlNoPad(hashplus)}`;
  if (expectedHash !== undefined && hash !== expectedHash) {
    throw new HttpError(422, "package hash mismatch\n");
  }
  return {
    hash,
    name: manifest.name,
    version: manifest.version,
    id: manifest.id,
    size,
    digest,
    entries: included.length,
  };
}

/** Decompress and validate gzip package bytes. */
export async function validateGzipPackage(gzipBytes, expectedHash, options = {}) {
  const maxUncompressed = options.maxUncompressed ?? MAX_UNCOMPRESSED_BYTES;
  const tarBytes = await gunzipLimited(gzipBytes, maxUncompressed);
  return validateTar(tarBytes, expectedHash);
}

/** Fetch one resolved upstream archive, validate it, and return its bytes. */
export async function fetchAndValidatePackage(resolved, expectedHash, options = {}) {
  const fetcher = options.fetcher ?? defaultFetch;
  const timeoutMs = options.timeoutMs ?? UPSTREAM_TIMEOUT_MS;
  const maxCompressed = options.maxCompressed ?? MAX_COMPRESSED_BYTES;
  const maxUncompressed = options.maxUncompressed ?? MAX_UNCOMPRESSED_BYTES;
  if (resolved.kind !== undefined && resolved.kind !== "gzip") {
    throw new HttpError(415, "unsupported archive format\n");
  }
  const { response, finalUrl, hints } = await fetchArchive(resolved, fetcher, timeoutMs);
  let compressed;
  try {
    decideGzip(response.headers.get("content-type"), hints);
    compressed = await readLimited(response, maxCompressed);
  } catch (error) {
    await cancelBody(response);
    throw error;
  }
  // The final URL's extension is the fallback when the content type is generic.
  if (hints.length === 0) hints.push(formatFromUrl(finalUrl));
  await validateGzipPackage(compressed, expectedHash, { maxUncompressed });
  return compressed;
}

function errorResponse(status, body) {
  return new Response(body, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
  });
}

function packageErrorResponse(error) {
  if (error instanceof HttpError) return errorResponse(error.status, error.message);
  return errorResponse(500, "internal error\n");
}

/**
 * Handle /v1/pkgs/<hash>.tar.gz. The cache key ignores the query string, so a
 * hit needs no url argument and never calls upstream.
 */
export async function handlePackageRequest(request, url, match, ctx, options = {}) {
  if (request.method !== "GET") return errorResponse(405, "method not allowed\n");

  const key = new Request(`https://zig.baskingspot.dev${url.pathname}`);
  const hit = await caches.default.match(key);
  if (hit !== undefined) {
    const headers = new Headers(hit.headers);
    headers.set("content-type", "application/gzip");
    headers.set("cache-control", IMMUTABLE_CACHE_CONTROL);
    headers.set("x-cache", "hit");
    return new Response(hit.body, { status: hit.status, headers });
  }

  let rawUrl;
  try {
    rawUrl = url.searchParams.get("url");
  } catch {
    return errorResponse(400, "invalid url\n");
  }
  if (rawUrl === null || rawUrl.length === 0) return errorResponse(400, "missing url\n");

  let bytes;
  try {
    const resolved = resolveUpstream(rawUrl);
    const fetcher = options.fetcher ?? defaultFetch;
    bytes = await fetchAndValidatePackage(resolved, match.hash, {
      fetcher,
      timeoutMs: options.timeoutMs,
      maxCompressed: options.maxCompressed,
      maxUncompressed: options.maxUncompressed,
    });
  } catch (error) {
    return packageErrorResponse(error);
  }

  const headers = new Headers({
    "content-type": "application/gzip",
    "cache-control": IMMUTABLE_CACHE_CONTROL,
    "x-cache": "miss",
  });
  const out = new Response(bytes, { status: 200, headers });
  const put = caches.default.put(key, out.clone());
  if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(put);
  else await put;
  return out;
}
