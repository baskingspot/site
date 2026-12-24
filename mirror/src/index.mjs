// The Zig download mirror at zig.baskingspot.dev.
//
// It is a pull-through cache. A hit comes from the Cloudflare edge cache; a
// miss asks a random community mirror, so a cold start does not hammer any
// single one, and ziglang.org is the last resort. Every file is served exactly
// as its publisher signed it, and clients verify the minisign signature
// themselves; the mirror is not a trust anchor.
//
// Three kinds of file:
//
//   /<zig tarball>              the compiler, from MIRRORS.md's rules
//   /download/index.json        the release list, from the canonical site
//   /zls/<zls tarball>          the language server, from builds.zigtools.org
//   /ziglint/v<version>/<file>  the org's programs, from their GitHub releases
//   /zigdoc/v<version>/<file>
//   /v1/pkgs/<hash>.tar.gz      a package archive named by ?url=, validated
//                               against the package hash before it is cached
//
// A release comes from /download/<version>/, a development build from
// /builds/, and a name that is not one of ours is a 404. If every upstream
// fails, the answer is 504, which tells the client the problem is the origin.
//
// The index is here so a CI job can learn which patch releases exist without
// asking ziglang.org on every run. It is 90 KB, and it changes when a release
// is cut, so it gets an hour at the edge instead of the year a tarball gets.

import { handlePackageRequest, matchPackagePath } from "./packages.mjs";

const MIRRORS_URL = "https://ziglang.org/download/community-mirrors.txt";
const CANONICAL = "https://ziglang.org";
const ZLS_ORIGIN = "https://builds.zigtools.org";
const GITHUB = "https://github.com";

/** The filename pattern from MIRRORS.md. The capture is the version. */
const FILENAME =
  /^zig(?:|-bootstrap|-[a-zA-Z0-9_]+-[a-zA-Z0-9_]+)-(\d+\.\d+\.\d+(?:-dev\.\d+\+[0-9a-f]+)?)\.(?:tar\.xz|zip)(?:\.minisig)?$/;

/** A year, because a versioned tarball never changes. */
const IMMUTABLE = "public, max-age=31536000, immutable";

/** The download index, which changes when a release is cut. */
const HOURLY = "public, max-age=3600";

/**
 * A ZLS file: `zls/<tarball>`. The name carries the ZLS version, and the build
 * is a function of the Zig version it was compiled against, so it never
 * changes under one name.
 */
const ZLS =
  /^zls\/(zls-[a-z0-9_-]+-\d+\.\d+\.\d+(?:-dev\.\d+\+[0-9a-f]+)?\.tar\.xz(?:\.minisig)?)$/;

/**
 * A program file: `<name>/v<version>/<tarball>`, where the tarball must name
 * the same program and version as the path. That is what keeps this from
 * being an open proxy.
 */
const PROGRAM = /^((ziglint|zigdoc)\/v(\d+\.\d+\.\d+)\/(\2-v\3-[a-z0-9_-]+\.tar\.gz))$/;

/**
 * The ziglang.org path for a tarball file, or undefined when the name is not
 * one. The version decides the origin: a `-dev.` build lives under /builds/,
 * and a release under /download/<version>/.
 */
export function originPath(filename) {
  const match = FILENAME.exec(filename);
  if (match === null) return undefined;
  const version = match[1];
  return version.includes("-dev.") ? `/builds/${filename}` : `/download/${version}/${filename}`;
}

/**
 * Where a request path goes, or undefined when the name is not one we serve.
 * `pathname` is the request path alone: no host, no query string. `cache` is
 * the Cache-Control to store and serve it with, and it defaults to the year a
 * versioned tarball gets.
 */
export function route(pathname) {
  const path = pathname.replace(/^\//, "");

  // The release list. Same path as the canonical site, so a client that
  // already knows the origin URL can swap the host and nothing else.
  if (path === "download/index.json") {
    return { urls: [`${CANONICAL}/${path}`], cache: HOURLY };
  }

  const zls = ZLS.exec(path);
  if (zls !== null) {
    return { urls: [`${ZLS_ORIGIN}/${zls[1]}`] };
  }

  const program = PROGRAM.exec(path);
  if (program !== null) {
    return {
      urls: [`${GITHUB}/baskingspot/${program[2]}/releases/download/v${program[3]}/${program[4]}`],
    };
  }

  const origin = originPath(path);
  if (origin === undefined) return undefined;
  return { origin };
}

/**
 * The community mirror list, kept at the edge for a day. A failed fetch falls
 * back to the canonical site, which is still a valid place to pull from.
 */
export async function mirrorList(fetcher = fetch) {
  try {
    const response = await fetcher(MIRRORS_URL, {
      cf: { cacheTtl: 86400, cacheEverything: true },
    });
    if (response.ok) {
      const mirrors = (await response.text())
        .split("\n")
        .filter((line) => line.startsWith("https://"));
      if (mirrors.length > 0) return mirrors;
    }
  } catch {
    // Fall through to the canonical site.
  }
  return [CANONICAL];
}

/** One mirror, at random, so no single one takes every miss. */
export function pickMirror(mirrors, random = Math.random) {
  return mirrors[Math.floor(random() * mirrors.length)];
}

/**
 * A file from a random mirror, then another, then the canonical site. A 404 is
 * only returned when every upstream said 404; everything else that goes wrong
 * is 504, because the client's next move is to try a different mirror.
 */
export async function download(path, options = {}) {
  const { fetcher = fetch, random = Math.random, method = "GET", range } = options;
  const mirrors = await mirrorList(fetcher);
  const tries = [
    pickMirror(mirrors, random),
    pickMirror(mirrors, random),
    pickMirror(mirrors, random),
    CANONICAL,
  ];
  const init = range === undefined ? { method } : { method, headers: { range } };
  let missing = true;
  for (const base of tries) {
    try {
      const response = await fetcher(`${base}${path}?source=baskingspot.dev`, init);
      if (response.status === 200 || response.status === 206) return response;
      await response.body?.cancel();
      if (response.status !== 404) missing = false;
    } catch {
      missing = false;
    }
  }
  return new Response(missing ? "not found\n" : "the upstream mirrors did not answer\n", {
    status: missing ? 404 : 504,
  });
}

/**
 * A file from a named upstream. The same contract as `download`: 404 only when
 * the publisher says 404, 504 for anything else that goes wrong.
 */
export async function proxy(urls, options = {}) {
  const { fetcher = fetch, method = "GET", range } = options;
  const init = range === undefined ? { method } : { method, headers: { range } };
  let missing = true;
  for (const url of urls) {
    try {
      const response = await fetcher(url, init);
      if (response.status === 200 || response.status === 206) return response;
      await response.body?.cancel();
      if (response.status !== 404) missing = false;
    } catch {
      missing = false;
    }
  }
  return new Response(missing ? "not found\n" : "the publisher did not answer\n", {
    status: missing ? 404 : 504,
  });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const pkg = matchPackagePath(url.pathname);
    if (pkg !== undefined) return handlePackageRequest(request, url, pkg, ctx);
    const decided = route(url.pathname);
    if (decided === undefined) return new Response("not found\n", { status: 404 });

    // The key has no query string: `?source=` must not fragment the cache.
    const key = new Request(`https://zig.baskingspot.dev${url.pathname}`);
    const ranged = request.headers.has("range");
    const cacheable = request.method === "GET" && !ranged;
    if (cacheable) {
      const hit = await caches.default.match(key);
      if (hit !== undefined) {
        const headers = new Headers(hit.headers);
        headers.set("x-cache", "hit");
        return new Response(hit.body, { status: hit.status, headers });
      }
    }

    const options = {
      method: request.method,
      range: request.headers.get("range") ?? undefined,
    };
    const response =
      decided.origin === undefined
        ? await proxy(decided.urls, options)
        : await download(decided.origin, options);
    if (!cacheable || response.status !== 200) return response;

    const headers = new Headers(response.headers);
    headers.set("cache-control", decided.cache ?? IMMUTABLE);
    headers.set("x-cache", "miss");
    const out = new Response(response.body, { status: 200, headers });
    // The put consumes a clone, so the client is not delayed by the write.
    ctx.waitUntil(caches.default.put(key, out.clone()));
    return out;
  },
};
