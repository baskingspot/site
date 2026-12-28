<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/static/logo-dark.svg">
    <img src="docs/static/logo.svg" alt="site" height="48">
  </picture>
</h1>

The router for baskingspot.dev, the Zig download mirror, and the Terraform that gives each library its own Worker.

`baskingspot.dev/stdx/` is stdx's docs. Each library repo builds its docs into a folder named for its slug and deploys them to a private Cloudflare Worker, `baskingspot-dev-stdx`. That Worker has no public URL. The router in this repo sends `/stdx/...` to the stdx Worker through a service binding and serves the landing page itself. The router and the Zig mirror are the public Workers. It doesn't strip the prefix, so a library's own redirects, like `/stdx/api` to `/stdx/api/`, stay inside it.

## Layout

| Path               | Content                                                                                                                                              |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sites.json`       | The roster: each slug, the repo that deploys it, and a one-sentence description for the landing page                                                 |
| `router/`          | The router Worker and its `wrangler.jsonc`. `index.html` and `static/` are the landing page. `build.mjs` writes `public/` from them and `sites.json` |
| `mirror/`          | The Zig download Worker at `zig.baskingspot.dev`, and its tests                                                                                      |
| `terraform/`       | For each site, the router, and the mirror: an empty Worker, a token scoped to it, and the token written into the repo's secrets                      |
| `terraform/tests/` | Tests with mocked providers. They check the wiring: one token per Worker, scoped to its id                                                           |

The router's `wrangler.jsonc` lists one service binding per site it serves, named `SITE_<SLUG>`.

The router also adds security headers to every site's responses, and replaces any 404 with the branded page. The front page gets its headers from `router/static/_headers`. `just build` writes `sitemap.xml` from the roster and `security.txt`, whose `Expires` is a year past the build. The zone's own settings (HTTPS only, HSTS, TLS 1.2, mail records) are Terraform in `~/code/cloudflare`, not here.

## Markdown for agents

Every page has a markdown copy at the same path, with `index.md` in place of the
trailing slash. `/stdx/` is `/stdx/index.md`. A library's docs build writes the
copy from the markdown the site is generated from, so it is the source, not a
conversion of the HTML.

The router does three things with that:

- A request with `Accept: text/markdown` gets the copy, sent as
  `text/markdown`. When the copy is missing, the router serves the HTML page
  instead of a 404.
- Every response advertises the copy with
  `Link: </stdx/index.md>; rel="alternate"; type="text/markdown"`, and the
  llms.txt that covers it with `rel="describedby"`: `/stdx/llms.txt` for a
  site page and `/llms.txt` for the landing page. It also sets
  `Vary: Accept`, so a cache keeps the two apart, and marks the markdown
  `noindex` so it does not compete with the page.
- The front page is an asset, and assets answer before the Worker runs.
  `run_worker_first` in `wrangler.jsonc` names `/`, so the front page
  negotiates too.

`just build` writes `/llms.txt` from `sites.json` in the llmstxt.org v2 format,
and the front page's own copy at `/index.md`. Each site's `baskingspot-docs`
build writes its own `<slug>/llms.txt` listing that site's pages, in the same
format.

## Install URLs

`/<slug>/<tag>.tar.gz` is the install URL for a release, where the tag is semver
shaped: `v0.1.0.tar.gz`, `v0.2.0-rc.1.tar.gz`, `v1.0.0+build.5.tar.gz`. GitHub's
`.zip` archive is served too. A branch, `latest`, or any other tag shape is not
a version path; use GitHub for those.

The extension is part of the URL on purpose: tools such as zon2nix decide how to
unpack a package from the URL's extension. `.tar.gz` is the documented form.

The Worker asks GitHub for the documented archive URL and passes on the
`codeload.github.com` location GitHub returns, so the client follows one
redirect instead of two. Nothing is validated: a tag that does not exist 404s
at codeload, the same as when it is fetched from GitHub directly. A network
failure or an unexpected answer falls back to the documented archive URL.

The install command is therefore short and stable:

```sh
zig fetch --save https://baskingspot.dev/cli/v0.1.0.tar.gz
```

A version path without an extension is a 308 to the `.tar.gz` form, and one
with a trailing slash is a 308 to the form without it. That keeps the rule
simple: a trailing slash is the docs site, no trailing slash is a machine
endpoint. The router only answers a slug that has a service binding, so a repo that is
not registered is a 404. It serves source archives only: a program's binaries
are the release assets on GitHub, and the package-manager channels built on
them. Do not add a route that mirrors them.

## Zig downloads

`zig.baskingspot.dev` serves five kinds of file, all of them as a pull-through cache: a hit comes from Cloudflare's edge cache, and a miss goes to the publisher.

| Path                            | Upstream                                                    | Kept for |
| ------------------------------- | ----------------------------------------------------------- | -------- |
| `/<zig tarball>`                | a random community mirror, then another, then `ziglang.org` | a year   |
| `/download/index.json`          | `ziglang.org`                                               | an hour  |
| `/zls/<zls tarball>`            | `builds.zigtools.org`                                       | a year   |
| `/ziglint/v<version>/<tarball>` | the `baskingspot/ziglint` GitHub release                    | a year   |
| `/zigdoc/v<version>/<tarball>`  | the `baskingspot/zigdoc` GitHub release                     | a year   |
| `/v1/pkgs/<hash>.tar.gz`        | the `?url=` upstream, validated on a miss                   | a year   |

`/download/index.json` is the release list, which `actions/setup-zig` reads to turn a `minimum_zig_version` floor into the newest patch in that line. It changes when a release is cut, so it gets an hour instead of the year a versioned tarball gets. It is the only file here that already has a path of its own on `ziglang.org`, so a client can swap the host and nothing else.

A Zig name decides its origin path: a release is `/download/<version>/<file>` and a `-dev.` build is `/builds/<file>`, which is the rule in [MIRRORS.md](https://codeberg.org/ziglang/ziglang.org/src/branch/main/MIRRORS.md). A program path and its tarball must name the same program and version, so the Worker is not an open proxy. A name that is not one of these is a 404. An upstream that will not answer is a 504, so the client knows the problem is not here.

`GET /v1/pkgs/<hash>.tar.gz?url=<upstream>` is the package pull-through. `<hash>` is the full Zig package hash from `build.zig.zon`. On a miss the Worker fetches the upstream named by `url`, maps `git+https` GitHub and Codeberg URLs to their archive tarballs, and validates the archive with the Zig 0.17.1 package hash. It caches the original `.tar.gz` bytes under `https://zig.baskingspot.dev/v1/pkgs/<hash>.tar.gz`. The query string is not part of the cache key, so a hit needs no `url` and answers `x-cache: hit` without calling upstream. Allowed upstream hosts are `baskingspot.dev`, `github.com`, `codeload.github.com`, and `codeberg.org`. Redirects must stay on those hosts. Other hosts and schemes are a 403, a missing or invalid `url` is a 400, an upstream 404 is a 404, an unsupported or malformed archive is a 415, a hash mismatch or invalid manifest is a 422, and an upstream failure is a 504. Error responses are not cached.

The mirror does not verify compiler or program tarballs. The Zig Software Foundation signs every compiler tarball, zigtools signs ZLS, and the client checks the signature, so a mirror is not a trust anchor. The package route does verify its archive against the hash in the path, and it refuses to cache a mismatch. There is no R2 bucket behind this: an evicted object is a miss, and a miss is allowed to pull from the origin again.

`mirror/` has its own Worker and its own token, so a bad deploy cannot take the docs down.

## Add a site

1. Add the slug, its repo, its `kind`, and a one-sentence description to `sites.json`: `"stdx": { "repo": "stdx", "kind": "library", "group": "core", "description": "..." }`. `kind` is `library` or `tool`. Every library also takes a `group` (`core`, `network`, `formats`, or `text`) that picks its section on the landing page. An unknown `kind` or `group` fails the build.
2. Run `just plan`, read it, and run `just apply`. It creates the Worker `baskingspot-dev-<slug>`, a token that can deploy only that Worker, and sets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` in the repo.
3. In the library repo, deploy the Worker with `wrangler deploy`, using the secret from step 2.
4. In this repo, add the matching binding to `router/wrangler.jsonc` and push. CI deploys the router.

The router can't bind a Worker that has no deployed version, which is why step 4 comes after step 3.

## Work on it

Direnv loads the dev shell from `.envrc`, which provides OpenTofu, wrangler, and the linters. Copy `.envrc.local.example` to `.envrc.local` and set the two tokens. `just` lists the recipes, and `just ci` runs the tests and the lint.

Only a person runs `just apply`, with a Cloudflare token that can create account tokens. The state file holds every minted token, so it stays on that person's machine and is gitignored. If the state is lost, `just apply` mints new tokens and overwrites the secrets in each repo.

## License

MIT. See `LICENSE`.

The logo files in `docs/static/` are baskingspot marks and are not covered by the MIT license. See `docs/static/LICENSE`.

## How it's made

Built with LLM assistance. [How, in detail](https://github.com/baskingspot/.github/blob/main/docs/AI.md).

<a href="https://github.com/baskingspot"><img src="https://raw.githubusercontent.com/baskingspot/.github/main/brand/assets/badge.svg" alt="baskingspot" height="24"></a>
