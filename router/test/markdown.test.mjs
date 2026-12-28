import assert from "node:assert/strict";
import { test } from "node:test";

import {
  resolveArchive,
  discoveryLink,
  llmsPath,
  markdownTwin,
  prefersMarkdown,
  quality,
  versionArchive,
} from "../src/index.mjs";

const accept = (value) =>
  new Request("https://baskingspot.dev/stdx/", { headers: { accept: value } });

test("a directory page's twin is index.md, with or without the trailing slash", () => {
  assert.equal(markdownTwin("/stdx/"), "/stdx/index.md");
  assert.equal(markdownTwin("/stdx"), "/stdx/index.md");
  assert.equal(markdownTwin("/stdx/guide/"), "/stdx/guide/index.md");
  assert.equal(markdownTwin("/"), "/index.md");
});

test("a file has no twin", () => {
  assert.equal(markdownTwin("/stdx/style.css"), undefined);
  assert.equal(markdownTwin("/favicon.svg"), undefined);
  assert.equal(markdownTwin("/stdx/social.png"), undefined);
});

test("a media type's q-value is read, and defaults to 1", () => {
  assert.equal(quality("text/markdown", "text/markdown"), 1);
  assert.equal(quality("text/markdown;q=0.5", "text/markdown"), 0.5);
  assert.equal(quality("text/markdown;charset=utf-8", "text/markdown"), 1);
  assert.equal(quality("text/html, text/markdown;q=0", "text/markdown"), 0);
  assert.equal(quality("text/html", "text/markdown"), undefined);
  assert.equal(quality(undefined, "text/markdown"), undefined);
});

test("an agent that asks for markdown gets it", () => {
  assert.equal(prefersMarkdown(accept("text/markdown")), true);
  assert.equal(prefersMarkdown(accept("text/markdown, text/html, */*")), true);
  assert.equal(prefersMarkdown(accept("text/markdown;q=0.9, text/html;q=0.8")), true);
});

test("equal quality goes to whichever was listed first", () => {
  assert.equal(prefersMarkdown(accept("text/markdown, text/html")), true);
  assert.equal(prefersMarkdown(accept("text/html, text/markdown")), false);
});

test("a browser or curl does not", () => {
  assert.equal(
    prefersMarkdown(accept("text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8")),
    false,
  );
  assert.equal(prefersMarkdown(accept("*/*")), false);
  assert.equal(prefersMarkdown(accept(undefined)), false);
});

test("a client that prefers html over markdown gets html", () => {
  assert.equal(prefersMarkdown(accept("text/html, text/markdown;q=0.9")), false);
  assert.equal(prefersMarkdown(accept("text/markdown;q=0")), false);
});

test("a site page advertises its twin and the site's llms.txt", () => {
  assert.equal(
    discoveryLink("/stdx/", "/stdx/index.md"),
    '</stdx/index.md>; rel="alternate"; type="text/markdown", </stdx/llms.txt>; rel="describedby"',
  );
  assert.equal(
    discoveryLink("/ziglint/rules/z001/", "/ziglint/rules/z001/index.md"),
    '</ziglint/rules/z001/index.md>; rel="alternate"; type="text/markdown", </ziglint/llms.txt>; rel="describedby"',
  );
});

test("a site page with no twin still points at the site's llms.txt", () => {
  assert.equal(discoveryLink("/stdx/style.css", undefined), '</stdx/llms.txt>; rel="describedby"');
});

test("the landing page keeps the root llms.txt", () => {
  assert.equal(
    discoveryLink("/", "/index.md"),
    '</index.md>; rel="alternate"; type="text/markdown", </llms.txt>; rel="describedby"',
  );
  assert.equal(discoveryLink("/", undefined), '</llms.txt>; rel="describedby"');
  assert.equal(llmsPath("/"), "/llms.txt");
  assert.equal(llmsPath("/index.md"), "/llms.txt");
  assert.equal(llmsPath("/stdx/"), "/stdx/llms.txt");
  assert.equal(llmsPath("/stdx/index.md"), "/stdx/llms.txt");
  assert.equal(llmsPath("/ziglint/rules/z001/"), "/ziglint/llms.txt");
});

test("a version path names the tag archive", () => {
  assert.deepEqual(versionArchive("/cli/v0.1.0.tar.gz"), {
    slug: "cli",
    version: "0.1.0",
    extension: ".tar.gz",
  });
  assert.deepEqual(versionArchive("/cli/v0.1.0.zip"), {
    slug: "cli",
    version: "0.1.0",
    extension: ".zip",
  });
  assert.deepEqual(versionArchive("/cli/v0.1.0"), {
    slug: "cli",
    version: "0.1.0",
    extension: "",
  });
  assert.deepEqual(versionArchive("/cli/v0.1.0-rc.1.tar.gz"), {
    slug: "cli",
    version: "0.1.0-rc.1",
    extension: ".tar.gz",
  });
  assert.deepEqual(versionArchive("/cli/v1.2.3+build.5.tar.gz"), {
    slug: "cli",
    version: "1.2.3+build.5",
    extension: ".tar.gz",
  });
  assert.deepEqual(versionArchive("/zig-benchmark/v12.0.3.tar.gz"), {
    slug: "zig-benchmark",
    version: "12.0.3",
    extension: ".tar.gz",
  });
  assert.equal(versionArchive("/cli/v0.1"), undefined);
  assert.equal(versionArchive("/cli/v0.1.0junk"), undefined);
  assert.equal(versionArchive("/cli/main"), undefined);
  assert.equal(versionArchive("/cli/v0.1.0.tgz"), undefined);
  assert.equal(versionArchive("/cli/v0.1.0/"), undefined);
  assert.equal(versionArchive("/cli/"), undefined);
  assert.equal(versionArchive("/"), undefined);
});

test("the archive redirect is resolved through GitHub", async () => {
  const codeload = "https://codeload.github.com/baskingspot/cli/tar.gz/refs/tags/v0.1.0";
  const fetcher = async (url, options) => {
    assert.equal(url, "https://github.com/baskingspot/cli/archive/refs/tags/v0.1.0.tar.gz");
    assert.equal(options.redirect, "manual");
    return new Response(null, { status: 302, headers: { location: codeload } });
  };
  assert.equal(await resolveArchive("cli", "0.1.0", ".tar.gz", fetcher), codeload);
});

test("a foreign location or a failure falls back to the documented URL", async () => {
  const documented = "https://github.com/baskingspot/cli/archive/refs/tags/v0.1.0.tar.gz";
  for (const fetcher of [
    async () => new Response(null, { status: 302 }),
    async () =>
      new Response(null, { status: 302, headers: { location: "https://elsewhere.test/x" } }),
    async () => {
      throw new Error("offline");
    },
    async () => new Response(null, { status: 503 }),
  ]) {
    assert.equal(await resolveArchive("cli", "0.1.0", ".tar.gz", fetcher), documented);
  }
});
