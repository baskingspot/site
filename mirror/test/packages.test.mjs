import assert from "node:assert/strict";
import { test } from "node:test";
import { gzipSync } from "node:zlib";

import worker, { route } from "../src/index.mjs";
import {
  fetchAndValidatePackage,
  handlePackageRequest,
  matchPackagePath,
  resolveUpstream,
  validateGzipPackage,
} from "../src/packages.mjs";

const TINY_HASH = "tiny-1.0.0-3sCtC78BAAAuqY2wTFrEIqlZ0deRIzg7Gd9bbd6sLY-w";
const NAKED_HASH = "N-V-__8AAAMAAABPAjdYzhNRqn9uW1MXcaVwwlrorUlu8ZgM";
const TINY_FINGERPRINT = "0x50b897c90badc0de";

const TINY_MANIFEST = `.{
    // comments in the manifest must be accepted
    .name = .tiny,
    .version = "1.0.0",
    .fingerprint = ${TINY_FINGERPRINT},
    .dependencies = .{
        .dep = .{
            .url = "https://example.com/dep.tar.gz",
            .hash = "dep-0.1.0-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        },
    },
    .paths = .{
        "build.zig.zon",
        "src",
        "LICENSE",
    },
}
`;

const encoder = new TextEncoder();

function concat(parts) {
  let total = 0;
  for (const part of parts) total += part.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function writeString(target, offset, text, length = text.length) {
  const bytes = encoder.encode(text);
  target.set(bytes.subarray(0, length), offset);
}

function tarHeader(entry) {
  const header = new Uint8Array(512);
  writeString(header, 0, entry.name, 100);
  writeString(header, 100, "0000644\0", 8);
  writeString(header, 108, "0000000\0", 8);
  writeString(header, 116, "0000000\0", 8);
  const size = entry.data ? entry.data.length : 0;
  writeString(header, 124, `${size.toString(8).padStart(11, "0")}\0`, 12);
  writeString(header, 136, "00000000000\0", 12);
  writeString(header, 148, "        ", 8);
  header[156] = (entry.type ?? "0").charCodeAt(0);
  if (entry.linkName) writeString(header, 157, entry.linkName, 100);
  writeString(header, 257, "ustar\0", 6);
  writeString(header, 263, "00", 2);
  let sum = 0;
  for (const byte of header) sum += byte;
  writeString(header, 148, `${sum.toString(8).padStart(6, "0")}\0 `, 8);
  return header;
}

function buildTar(entries) {
  const parts = [];
  for (const entry of entries) {
    const header = tarHeader(entry);
    parts.push(header);
    if (entry.data) {
      parts.push(entry.data);
      const pad = (512 - (entry.data.length % 512)) % 512;
      if (pad > 0) parts.push(new Uint8Array(pad));
    }
  }
  parts.push(new Uint8Array(1024));
  return concat(parts);
}

function gzip(bytes) {
  return new Uint8Array(gzipSync(bytes));
}

function file(name, text) {
  return { name, data: encoder.encode(text) };
}

function tinyEntries(overrides = {}) {
  const notes = overrides.notes ?? "excluded\n";
  const main = overrides.main ?? "pub fn main() void {}\n";
  return [
    { name: "tiny-1.0.0/", type: "5" },
    file("tiny-1.0.0/build.zig.zon", overrides.manifest ?? TINY_MANIFEST),
    { name: "tiny-1.0.0/src/", type: "5" },
    file("tiny-1.0.0/src/main.zig", main),
    { name: "tiny-1.0.0/src/nested/", type: "5" },
    file("tiny-1.0.0/src/nested/deep.zig", "const x = 1;\n"),
    { name: "tiny-1.0.0/src/link.zig", type: "2", linkName: "main.zig" },
    file("tiny-1.0.0/LICENSE", "MIT\n"),
    file("tiny-1.0.0/notes.txt", notes),
    { name: "tiny-1.0.0/extra", type: "2", linkName: "notes.txt" },
  ];
}

function tinyGzip(overrides = {}) {
  return gzip(buildTar(tinyEntries(overrides)));
}

function nakedGzip() {
  return gzip(buildTar([{ name: "naked/", type: "5" }, file("naked/file.txt", "hi\n")]));
}

function fakeCache() {
  const store = new Map();
  return {
    store,
    default: {
      async match(key) {
        return store.get(key.url);
      },
      async put(key, response) {
        store.set(key.url, response);
      },
    },
  };
}

function context() {
  const pending = [];
  return { pending, waitUntil: (promise) => pending.push(promise) };
}

function queryUrl(upstream, hash = TINY_HASH) {
  const url = new URL(`https://zig.baskingspot.dev/v1/pkgs/${hash}.tar.gz`);
  url.searchParams.set("url", upstream);
  return url;
}

function response(body, status = 200, headers = {}) {
  return new Response(body, { status, headers });
}

async function requestPackage(url, fetcher, ctx = context(), options = {}) {
  const request = new Request(url);
  const match = matchPackagePath(url.pathname);
  return handlePackageRequest(request, url, match, ctx, { fetcher, ...options });
}

function withCache(fn) {
  return async () => {
    const cache = fakeCache();
    globalThis.caches = cache;
    try {
      await fn(cache);
    } finally {
      delete globalThis.caches;
    }
  };
}

test("github git urls map to codeload tar.gz archives", () => {
  const mapped = resolveUpstream(
    "git+https://github.com/zigtools/lsp-kit#ec93c34e2d4a4abcfea52d95ee795940d92936c2",
  );
  assert.equal(
    mapped.url.href,
    "https://codeload.github.com/zigtools/lsp-kit/tar.gz/ec93c34e2d4a4abcfea52d95ee795940d92936c2",
  );
  assert.equal(mapped.kind, "gzip");
  const dotgit = resolveUpstream("git+https://github.com/owner/repo.git#v1.2.3");
  assert.equal(dotgit.url.href, "https://codeload.github.com/owner/repo/tar.gz/v1.2.3");
});

test("codeberg git urls drop the query and use the fragment ref", () => {
  const mapped = resolveUpstream(
    "git+https://codeberg.org/ziglang/arocc?ref=zig-0.17.x#630d99ed60fe61ccabe721f1af60881f8b2adde3",
  );
  assert.equal(
    mapped.url.href,
    "https://codeberg.org/ziglang/arocc/archive/630d99ed60fe61ccabe721f1af60881f8b2adde3.tar.gz",
  );
  assert.equal(mapped.kind, "gzip");
});

test("an unsupported host, scheme, or malformed git url is rejected", () => {
  for (const value of [
    "https://example.com/a.tar.gz",
    "http://github.com/a/b.tar.gz",
    "git+http://github.com/a/b#ref",
  ]) {
    assert.throws(
      () => resolveUpstream(value),
      (error) => error.status === 403,
      value,
    );
  }
  assert.throws(
    () => resolveUpstream("git+https://github.com/owner/repo"),
    (error) => error.status === 422,
  );
  assert.throws(
    () => resolveUpstream("git+https://github.com/owner#ref"),
    (error) => error.status === 422,
  );
  assert.throws(
    () => resolveUpstream("not a url"),
    (error) => error.status === 400,
  );
});

test("a known tiny package validates against the Zig-computed hash", async () => {
  const info = await validateGzipPackage(tinyGzip(), TINY_HASH);
  assert.equal(info.hash, TINY_HASH);
  assert.equal(info.name, "tiny");
  assert.equal(info.version, "1.0.0");
  assert.equal(info.id, 0x0badc0de);
  assert.equal(info.entries, 5);
  assert.equal(info.size, 447);
});

test("the naked package fallback uses N, V, and 0xffff", async () => {
  const info = await validateGzipPackage(nakedGzip(), NAKED_HASH);
  assert.equal(info.hash, NAKED_HASH);
  assert.equal(info.name, "N");
  assert.equal(info.version, "V");
  assert.equal(info.id, 0xffff);
});

test("excluded files do not change the package hash", async () => {
  const changed = await validateGzipPackage(
    tinyGzip({ notes: "different excluded bytes\n" }),
    TINY_HASH,
  );
  assert.equal(changed.hash, TINY_HASH);
});

test("included files and symlinks change the package hash", async () => {
  const changed = tinyGzip({ main: "pub fn main() void { change(); }\n" });
  await assert.rejects(
    () => validateGzipPackage(changed, TINY_HASH),
    (error) => error.status === 422,
  );
  const changedSymlink = gzip(
    buildTar([
      ...tinyEntries().filter((entry) => entry.name !== "tiny-1.0.0/src/link.zig"),
      { name: "tiny-1.0.0/src/link.zig", type: "2", linkName: "nested/deep.zig" },
    ]),
  );
  await assert.rejects(
    () => validateGzipPackage(changedSymlink, TINY_HASH),
    (error) => error.status === 422,
  );
});

test("malformed gzip, malformed tar, unsafe paths, and hard links fail", async () => {
  await assert.rejects(
    () => validateGzipPackage(new Uint8Array([0x1f, 0x8b]), TINY_HASH),
    (error) => error.status === 415,
  );
  await assert.rejects(
    () => validateGzipPackage(gzip(encoder.encode("not a tar archive")), TINY_HASH),
    (error) => error.status === 415,
  );
  const unsafe = gzip(buildTar([{ name: "root/", type: "5" }, file("../evil.txt", "nope")]));
  await assert.rejects(
    () => validateGzipPackage(unsafe, TINY_HASH),
    (error) => error.status === 422,
  );
  const hardlink = gzip(
    buildTar([
      { name: "root/", type: "5" },
      { name: "root/a", type: "1", linkName: "b" },
    ]),
  );
  await assert.rejects(
    () => validateGzipPackage(hardlink, TINY_HASH),
    (error) => error.status === 415,
  );
});

test("a bad manifest fingerprint is rejected", async () => {
  const badManifest = TINY_MANIFEST.replace(TINY_FINGERPRINT, "0x50b897c800000001");
  await assert.rejects(
    () => validateGzipPackage(tinyGzip({ manifest: badManifest }), TINY_HASH),
    (error) => error.status === 422,
  );
});

test(
  "a cache hit ignores the query string and needs no url",
  withCache(async (cache) => {
    let fetched = 0;
    const fetcher = async () => {
      fetched += 1;
      return response(tinyGzip(), 200, { "content-type": "application/x-gzip" });
    };
    const firstUrl = queryUrl("https://baskingspot.dev/stdx/v0.9.0.tar.gz");
    const ctx = context();
    const first = await requestPackage(firstUrl, fetcher, ctx);
    assert.equal(first.status, 200);
    assert.equal(first.headers.get("content-type"), "application/gzip");
    assert.equal(first.headers.get("cache-control"), "public, max-age=31536000, immutable");
    assert.equal(first.headers.get("x-cache"), "miss");
    assert.deepEqual(new Uint8Array(await first.arrayBuffer()), tinyGzip());
    await Promise.all(ctx.pending);
    assert.deepEqual(
      [...cache.store.keys()],
      [`https://zig.baskingspot.dev/v1/pkgs/${TINY_HASH}.tar.gz`],
    );

    const secondUrl = new URL(`https://zig.baskingspot.dev/v1/pkgs/${TINY_HASH}.tar.gz`);
    const second = await requestPackage(secondUrl, fetcher);
    assert.equal(second.status, 200);
    assert.equal(second.headers.get("x-cache"), "hit");
    assert.equal(second.headers.get("cache-control"), "public, max-age=31536000, immutable");
    assert.equal(fetched, 1);
  }),
);

test(
  "an error response is not cached",
  withCache(async (cache) => {
    const fetcher = async () => response("", 404);
    const result = await requestPackage(
      queryUrl("https://baskingspot.dev/stdx/v0.9.0.tar.gz"),
      fetcher,
    );
    assert.equal(result.status, 404);
    assert.equal(cache.store.size, 0);
  }),
);

test(
  "a missing or invalid url is a 400",
  withCache(async () => {
    const noUrl = new URL(`https://zig.baskingspot.dev/v1/pkgs/${TINY_HASH}.tar.gz`);
    assert.equal((await requestPackage(noUrl, async () => assert.fail("fetch"))).status, 400);
    const badUrl = queryUrl("not a url");
    assert.equal((await requestPackage(badUrl, async () => assert.fail("fetch"))).status, 400);
  }),
);

test(
  "a disallowed host or scheme is a 403",
  withCache(async (cache) => {
    for (const value of ["https://example.com/a.tar.gz", "http://github.com/a/b.tar.gz"]) {
      const result = await requestPackage(queryUrl(value), async () => assert.fail("fetch"));
      assert.equal(result.status, 403, value);
      assert.equal(cache.store.size, 0);
    }
  }),
);

test(
  "a hash mismatch is a 422 and is not cached",
  withCache(async (cache) => {
    const fetcher = async () => response(tinyGzip(), 200, { "content-type": "application/x-gzip" });
    const result = await requestPackage(
      queryUrl(
        "https://baskingspot.dev/stdx/v0.9.0.tar.gz",
        "stdx-0.9.0-CcWegtThFwARvox8LunoU1ss7b8GUI_gb_ci1qrwTxyJ",
      ),
      fetcher,
    );
    assert.equal(result.status, 422);
    assert.equal(cache.store.size, 0);
  }),
);

test(
  "unsupported formats and malformed archives are 415 and not cached",
  withCache(async (cache) => {
    const zip = await requestPackage(
      queryUrl("https://baskingspot.dev/stdx/v0.9.0.zip"),
      async () => assert.fail("fetch"),
    );
    assert.equal(zip.status, 415);
    const malformed = await requestPackage(
      queryUrl("https://baskingspot.dev/stdx/v0.9.0.tar.gz"),
      async () =>
        response(new Uint8Array([1, 2, 3]), 200, { "content-type": "application/octet-stream" }),
    );
    assert.equal(malformed.status, 415);
    assert.equal(cache.store.size, 0);
  }),
);

test(
  "octet-stream is accepted when the url is a tar.gz",
  withCache(async () => {
    const fetcher = async () =>
      response(tinyGzip(), 200, { "content-type": "application/octet-stream" });
    const result = await requestPackage(
      queryUrl(
        "https://codeberg.org/ziglang/translate-c/archive/cfac21f3199b2b02ce3fd7db652aa456421fe4ab.tar.gz",
      ),
      fetcher,
    );
    assert.equal(result.status, 200);
  }),
);

test(
  "git+https urls are fetched through their mapped archive endpoints",
  withCache(async (cache) => {
    const seen = [];
    const fetcher = async (url) => {
      seen.push(url);
      return response(tinyGzip(), 200, { "content-type": "application/x-gzip" });
    };
    const github = await requestPackage(
      queryUrl("git+https://github.com/zigtools/lsp-kit#ec93c34e2d4a4abcfea52d95ee795940d92936c2"),
      fetcher,
    );
    assert.equal(github.status, 200);
    cache.store.clear();
    const codeberg = await requestPackage(
      queryUrl(
        "git+https://codeberg.org/ziglang/arocc?ref=zig-0.17.x#630d99ed60fe61ccabe721f1af60881f8b2adde3",
      ),
      fetcher,
    );
    assert.equal(codeberg.status, 200);
    assert.deepEqual(seen, [
      "https://codeload.github.com/zigtools/lsp-kit/tar.gz/ec93c34e2d4a4abcfea52d95ee795940d92936c2",
      "https://codeberg.org/ziglang/arocc/archive/630d99ed60fe61ccabe721f1af60881f8b2adde3.tar.gz",
    ]);
  }),
);

test(
  "redirects stay on allowed hosts",
  withCache(async (cache) => {
    const bad = await requestPackage(
      queryUrl("https://baskingspot.dev/stdx/v0.9.0.tar.gz"),
      async () => response("", 302, { location: "https://example.com/tarball.tar.gz" }),
    );
    assert.equal(bad.status, 403);
    assert.equal(cache.store.size, 0);

    const seen = [];
    const fetcher = async (url) => {
      seen.push(url);
      if (seen.length === 1) {
        return response("", 302, {
          location: "https://codeload.github.com/baskingspot/stdx/tar.gz/refs/tags/v0.9.0",
        });
      }
      return response(tinyGzip(), 200, { "content-type": "application/x-gzip" });
    };
    const ok = await requestPackage(
      queryUrl("https://baskingspot.dev/stdx/v0.9.0.tar.gz"),
      fetcher,
    );
    assert.equal(ok.status, 200);
    assert.equal(seen.length, 2);
  }),
);

test(
  "upstream failures are 504 and not cached",
  withCache(async (cache) => {
    const unavailable = await requestPackage(
      queryUrl("https://baskingspot.dev/stdx/v0.9.0.tar.gz"),
      async () => response("", 503),
    );
    assert.equal(unavailable.status, 504);
    const thrown = await requestPackage(
      queryUrl("https://baskingspot.dev/stdx/v0.9.0.tar.gz"),
      async () => {
        throw new Error("offline");
      },
    );
    assert.equal(thrown.status, 504);
    const timedOut = await requestPackage(
      queryUrl("https://baskingspot.dev/stdx/v0.9.0.tar.gz"),
      async (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal.addEventListener("abort", () => reject(new Error("aborted")));
        }),
      context(),
      { timeoutMs: 5 },
    );
    assert.equal(timedOut.status, 504);
    assert.equal(cache.store.size, 0);
  }),
);

test(
  "the worker routes /v1/pkgs to the package handler",
  withCache(async () => {
    const cache = globalThis.caches;
    const realFetch = globalThis.fetch;
    let fetched = 0;
    globalThis.fetch = async () => {
      fetched += 1;
      return response(tinyGzip(), 200, { "content-type": "application/x-gzip" });
    };
    try {
      const url = queryUrl("https://baskingspot.dev/stdx/v0.9.0.tar.gz");
      const ctx = context();
      const miss = await worker.fetch(new Request(url), {}, ctx);
      assert.equal(miss.status, 200);
      assert.equal(miss.headers.get("x-cache"), "miss");
      await Promise.all(ctx.pending);
      assert.ok(cache.store.has(`https://zig.baskingspot.dev/v1/pkgs/${TINY_HASH}.tar.gz`));

      const hit = await worker.fetch(
        new Request(`https://zig.baskingspot.dev/v1/pkgs/${TINY_HASH}.tar.gz`),
        {},
        context(),
      );
      assert.equal(hit.status, 200);
      assert.equal(hit.headers.get("x-cache"), "hit");
      assert.equal(fetched, 1);
      // The existing mirror routes are still routed by route().
      assert.equal(route("/v1/pkgs/x.tar.gz"), undefined);
    } finally {
      globalThis.fetch = realFetch;
    }
  }),
);

test("fetchAndValidatePackage returns raw archive bytes after validation", async () => {
  const compressed = tinyGzip();
  const resolved = resolveUpstream("https://baskingspot.dev/stdx/v0.9.0.tar.gz");
  const fetcher = async () => response(compressed, 200, { "content-type": "application/x-gzip" });
  const out = await fetchAndValidatePackage(resolved, TINY_HASH, { fetcher });
  assert.deepEqual(out, compressed);
});
