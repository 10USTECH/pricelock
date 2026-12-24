# pricelock

**A reference pattern and conformance checklist for keeping static-site menu prices in sync with a point-of-sale catalog. Not a product.**

```bash
node bin/bake-prices.mjs --check   # does the site match the catalog file?
node --test                        # offline: visible == JSON-LD == snapshot
```

Runs on bundled demo data: no install, no credentials, Node 22 or later.

## The failure mode

A restaurant's menu page is static HTML with prices typed into it. The prices it actually charges live in the point-of-sale (POS) catalog. Someone changes a price at the register, and nothing tells the page. Now the menu says one number and the POS says another, so either the restaurant eats the difference or the customer does. Search engines and AI assistants that read the page get the old number too.

## How it fits together

```mermaid
flowchart LR
  POS["POS catalog"] -->|"exported feed"| PL["pricelock<br/>bake-prices --write"]
  PL --> HTML["Static HTML<br/>visible price + JSON-LD"]
  PL --> SNAP["Price snapshot"]
  HTML --> OFF{"Offline consistency check<br/>do the copies agree?"}
  SNAP --> OFF
  POS -->|"fresh feed"| DRIFT{"bake-prices --check<br/>does the site match the catalog?"}
  HTML --> DRIFT
```

The two checks answer different questions. The offline check proves the copies agree with each other; it still passes after a POS price change. Only `--check` against a fresh feed catches that, and nothing here runs it on a schedule.

## What this is

- A worked example of one pattern: write catalog prices into committed HTML, keyed by catalog item id, and fail the build when they disagree.
- A [conformance checklist](CONFORMANCE.md) you can put to any ordering platform, including this repo's own answers.
- *Show-your-work*: the code, the tests, the audit records and the [known gaps](GUARANTEES.md) are all here to read.

## What this is not

- An npm package. It is not published to any registry.
- A supported product. There is no support channel and no service commitment.
- A community project.
- A tool that tests other platforms for you. The code reads only the markup described below; the checklist is worked through by hand.

## Evidence

- **[v1.9.1 external-review fixes (PR #12)](https://github.com/10USTECH/pricelock/pull/12).** An AI assistant's review of the parsing and network code. Each claim was re-run before anything changed; the [audit record](docs/AUDIT-2026-12-05.md) lists the four findings that were fixed and the claims that did not hold.
- **[The offline consistency check](test/parity.test.js).** Runs in [CI](.github/workflows/ci.yml) on every push and pull request. [`bin/check-parity.mjs`](bin/check-parity.mjs) is the same idea as a command for your own site.
- **["What the all-in-one ordering platforms don't tell independent restaurants"](https://10ustech.com/insights/restaurant-ordering-platform-lock-in).** The companion Insights article. Read it for the argument; read this repo for the mechanism.

---

## Before you reuse it

**Pin a tag (`v1.9.0` onward) or a commit SHA, not `main`.**

No runtime dependencies, no tokens for the demo, no database. One **dev-only** dependency, `parse5`, is used by a separate differential test (`npm ci && npm run test:differential`) and by nothing under `bin/` or `lib/`; `node --test` does not need it. `engines` is `>=22.0.0`; CI runs 22.0.0, 22, 24 and 26.

The baker reads a simplified menu-feed shape (below), never a vendor API directly. One adapter ships with it: `bin/square-to-feed.mjs`, which turns a Square location's catalog into that shape, read-only, token from the environment, testable offline. Other POS systems need an adapter of their own. The bundled demo catalog is a **demo fixture**, not a real menu.

## Why the obvious fixes fail

There are three, and each one fails:

- **Edit the HTML by hand every time a price changes.** It doesn't scale, and it silently rots — nobody re-types a menu the day a price moves.
- **Move onto an all-in-one ordering platform.** It ends the drift by taking the site, the SEO surface, and the customer relationship with it — the lock-in the Insights piece is about.
- **Fetch prices live from an API at request time.** Now every page view depends on the POS being reachable, and the price isn't in the HTML a crawler indexes.

## The approach: bake, commit, ship

Read the catalog feed, and **write the price into the committed HTML** — both the visible node and the JSON-LD. The published site is plain static files; nothing is fetched at request time. When a price changes at the register, you re-run the baker, commit the diff, and ship. Prices on the site are as current as the last time someone ran it.

```
catalog feed ──(when you run it)──▶ bake-prices ──▶ committed HTML (visible + JSON-LD)
                                                 └──▶ prices.snapshot.json
```

## The landmine: key by item id, never by display name

This is the bug that bites everyone who builds this the quick way.

Two menu items can share a **display name** and cost **different amounts** — a lunch/dinner twin. In the demo catalog, *House Salad* is **$12 at lunch** and **$16 at dinner**: two distinct catalog entries, two ids, one name.

Build a `{ name → price }` map and you get **last-wins**: whichever *House Salad* the loop sees last overwrites the other, and half your menu is silently mispriced. Nothing errors. The page looks fine. The number is just wrong.

So every price node is anchored to the catalog **id**, not its name:

```html
<div class="item-price" data-sq-item="HOUSESALADLUNCH0000000001">$12.00</div>
```
```json
{ "@type": "MenuItem", "name": "House Salad", "identifier": "HOUSESALADLUNCH0000000001",
  "offers": { "@type": "Offer", "price": "12.00", "priceCurrency": "USD" } }
```

Once a node carries its id, it is priced by that id. The only place names are used is to *attach* an id to a still-unanchored row, and there the resolver **fails closed**: if a name maps to more than one catalog entry, only the section the row sits in (`<h2 class="cat-title">`, or the enclosing JSON-LD `MenuSection`) can tell them apart. The price already on the page is never used to pick an id (since v1.5): it is the untrusted value being corrected. If the section does not settle it, the baker exits with an error and writes nothing; add the id by hand.

## The snapshot: a three-way consistency check, not a seal

`bake-prices --write` also emits `demo/prices.snapshot.json` — a sorted `{ id → { name, price } }` record of what was baked. `test/parity.test.js` then checks, **with no catalog and no network**, that for every anchored id the three surfaces agree:

> visible price  ==  JSON-LD price  ==  snapshot price

Hand-edit one price in one place and the check fails. That catches a half-made edit and a stale page.

**It does not prove the prices are right, and it is not tamper-proof.** Whoever edits a price can reseal it: change the catalog file and run `--write`, or hand-edit the same price in all three places, and the check passes on the new number. What ties prices back to their source is `bake-prices --check` against the catalog feed, and that needs the feed. In this repo the feed is the committed demo file, so CI shows the site matches *that file*, not any live POS.

`.github/workflows/ci.yml` runs the drift check and the consistency check on every push.

---

## What the baker refuses

Every check below stops the run before a single file is written (exit 1, named cause on stderr).

- **Feed ids** must match `/^[A-Z0-9]{20,}$/` — they are written into HTML attributes and JSON-LD.
- **Feed prices** must be finite, non-negative, a whole number of cents, and below 1,000,000,000 — anything else `toFixed(2)` would round or render as `1e+21`. Entries whose `price` is not a number (variable-priced items) are skipped, as before.
- **One id, one price.** The same id listed twice with identical name and price is one record; the same id with a different price or name is refused (last-wins would bake one price into the HTML and write the other into the snapshot).
- **Anchors are attributes, read as a browser reads them** (since v1.9). Both gates find `data-sq-item` through one start-tag reader (`lib/html.mjs`): quoted, single-quoted or unquoted values, names in any case, comments and raw-text bodies (`<script>`, `<noscript>`, `<textarea>`, …) skipped. Text that only *looks* like an anchor — inside another attribute's value (`title='data-sq-item="…"'`), in body text, or a whole price row written inside an attribute — is not an anchor, and a row the pattern finds there is refused. A live element carrying `data-sq-item` that is not a price row the baker reads is refused.
- **Anchor attributes** must appear exactly once per node, and the baker writes only `data-sq-item="…"` (lowercase, double quotes). A duplicated anchor is refused by both gates (a browser keeps the first; pricelock will not pick). A single-quoted, unquoted or upper-case anchor is refused by the baker rather than rewritten; `check-parity` reads it, so a wrong price on it is caught.
- **A visible price is the whole text of its node** (since v1.9): `$` and the amount, whitespace around it allowed, then the element's own end tag. `$12.009`, `$12.00 each` or a child element is refused — it used to be read as `12.00`.
- **JSON-LD is parsed, not pattern-matched** (since v1.4). Key order and `\u` escapes do not matter. Refused: a **duplicate key** anywhere in a block (parsers keep the *last* value, so a crawler would read a different value than the one checked); a managed `MenuItem` whose offer is not exactly one `Offer` with a `"price"` string such as `"12.00"` (an `AggregateOffer`, a numeric price, a `priceSpecification`, several offers); any ld+json block that does not parse (whatever it seems to contain — its keys may be `\u`-escaped, and other parsers may be more lenient); a `priceCurrency` outside the managed offer (JSON-LD merges nodes that share an `@id`, so it can reach the offer); `MenuItem` text outside a `<script type="application/ld+json">` block (a comment or a `<pre>` sample). Since v1.5 also refused: a key that is not a plain schema.org term (`schema:price`, `http://schema.org/price`), an `@context` other than the string `https://schema.org` at the top of a block, an unsupported keyword (`@reverse`, `@nest`, …), an `@id` on a managed `MenuItem` or its `Offer`, and any price node or ld+json block inside a comment, `<template>`, `<noscript>`, `<textarea>` or a non-JSON-LD `<script>`.
- **The offer is `(identifier, price, priceCurrency)`.** All three come from the catalog. A managed offer in the wrong currency, or with no `priceCurrency`, is a change `--check` reports and `--write` corrects — the same as a wrong price. Only the values that differ are rewritten; every other byte of the block is kept.
- **`--snapshot` on top of an input** (since v1.6): a snapshot path that is, or resolves to, the `--src` file or a page — through a relative path, a symbolic link or a hard link — or any `.html` path inside `--site`, or a directory, is a usage error (exit 2) in `--check` and `--write`. It used to replace the file.
- **A `@type` from another vocabulary** (since v1.6): a type is `Term`, `schema:Term` or `http(s)://schema.org/Term`. `https://unrelated.example/MenuItem` is refused, not read as a MenuItem.
- **Symbolic links** under `--site` are refused, not followed — a linked `.html` file *and* a link to a directory (v1.3 followed linked directories; see `docs/AUDIT-2026-10-30.md` H1). Every file baked must also resolve inside the real path of `--site`. A link to a non-HTML file (an image) is ignored.
- **A script's `type` is read the way HTML reads it** (since v1.9.1): the first `type` attribute, character references decoded (named ones are case-sensitive), parameters dropped, ASCII whitespace trimmed. A type that is `application/ld+json` only under a looser reading — `ld&PLUS;json`, or padded with a no-break space — is refused: a strict consumer does not see that block and a lenient one does, and this tool does not know which one reads your page. Write the type as `application/ld+json`.
- **Price-like markup it cannot read** is an error with file and line: in JSON-LD, any `price` / `lowPrice` / `highPrice` / `minPrice` / `maxPrice` key that is not the one price of a managed item's offer; outside JSON-LD, after decoding character references, a dollar sign (`$`, `＄`, `﹩`) followed by a digit (ASCII or full-width) — whitespace, no-break and zero-width spaces, and up to 16 inline tags or comments in between are seen through — a `"price":` key, microdata `itemprop="price"` (and its range forms), and Open Graph `product:price:amount`. Since v1.6 the same applies to a priced row or `MenuItem` in the menu's own markup whose name is not a priced catalog item. `--allow-unread` downgrades it to a `WARN` and leaves the markup as is; CI does not pass that flag. The outside-JSON-LD detector is lexical — `GUARANTEES.md` lists what it cannot see.

## Known limits

- **Catalog shape.** Only the simplified feed shape below is read (v2 with integer `amountMinor`, or the older v1 with float `price`). Not a vendor's response — that is what an adapter is for. Prices are integer cents inside the baker; a v1 float is converted once, at load, after being checked for whole cents. Only `USD` is formatted; a v2 feed declaring another currency is refused.
- **Price-node matching covers the demo markup only.** A visible price is found only as `<h3 class="item-name">Name</h3>` directly followed by `<div class="item-price">$N.NN</div>`, with sections taken from `<h2 class="cat-title">`. Attribute order matters there: `data-sq-item` before `class` is not matched (it is refused as unreadable, not mis-priced). An ld+json block is any `<script>` whose first `type` attribute, decoded and trimmed as a browser does (`application/ld&#x2B;json; charset=utf-8` counts), is `application/ld+json`; since v1.9 each block is also confirmed by the start-tag reader, and one written inside an attribute value, or delimited differently by the two readers, is refused. JSON-LD is any `MenuItem` (`"@type"` of `MenuItem`, `schema:MenuItem` or the full IRI) in a parsed ld+json block, with one `Offer` whose `price` is a string with two decimals. Other markup is not read; it stops the run unless `--allow-unread` is passed, in which case it is reported as a `WARN` with file and line and left as is. Only `.html` files are read (not `.htm`).
- **Unknown names are not priced.** An unanchored row whose name is not a priced catalog item is left byte-identical. If it shows a price it is reported by name and stops the run (since v1.6; `--allow-unread` downgrades it to a `WARN`); with no price it is left alone silently. Names are compared after whitespace/case folding only; an HTML entity in the page (`&amp;`) does not match the raw character in the feed, so such a row stays unanchored until an id is added by hand.
- **The consistency check covers anchored nodes only.** A price node without `data-sq-item` / `"identifier"` is not checked (the baker's default refuses such nodes before they are committed). For every identified JSON-LD offer it checks price **and** currency against the snapshot; an identified item with no readable single offer fails the check. Every snapshot id must have both a visible node and a JSON-LD entry somewhere on the site (`bin/check-parity.mjs` also requires them on the same page, unless `--site-wide`; the demo's own `test/parity.test.js` is site-wide and the demo is one page); the check does not verify that the name next to an id matches the catalog name — ids, not names, are the key.
- **Formats.** Dollar sign and exactly two decimals; one currency, `USD` — written into each managed offer's `priceCurrency`. A visible price with a thousands separator (`$1,000.00`) is read, and written back with one; JSON-LD prices are written without separators (`"1000.00"`).
- **Fetching.** `--src` accepts an `https:` URL only, with no `user:password@` part, and fetches it with no authentication, a 15-second idle timeout, a 30-second overall deadline, and an 8 MiB response ceiling. The host must resolve only to public addresses — loopback, RFC 1918, carrier-NAT, link-local, multicast, reserved, documentation and benchmarking ranges are refused, IPv6 forms that embed an IPv4 address are judged by that address (IPv4-mapped, IPv4-compatible, NAT64 `64:ff9b::`, 6to4 `2002::`), and any other IPv6 address must be global unicast (`2000::/3`) outside Teredo, benchmarking, ORCHID and documentation ranges — so SIIT `::ffff:0:…`, NAT64 local-use `64:ff9b:1::`, site-local `fec0::` and the like are refused — checked before the fetch and again when the connection opens. Redirects are refused: point `--src` at the final URL. A real POS API that needs a token is out of scope for this repo.
- **Snapshot provenance.** The snapshot (v2) records the source path (for a URL, origin and path only: no query string, fragment or credentials), the feed's `cachedAt`, `locationId` and `currency`, and integer `amountMinor` per id — not who ran the baker or when, and not the feed's `fetchedAt` (it would change the snapshot on every re-fetch of an unchanged catalog).
- **Freshness.** Nothing runs on a schedule. Prices are as current as the last `--write` that was committed.

## Writes and recovery

`--write` bakes every file in memory first; if any check fails, nothing is written. When it does write, each file is replaced through a sibling temp file, `fsync`, and `rename`, so a reader of any one page sees either the old bytes or the new bytes — never a truncated file — even if the baker is killed mid-write. Pages are written first, the snapshot last.

What that does **not** give you:

- **The set of files is not atomic.** If the process dies between two pages, the tree is half-baked (the parity check will say so). The unit of rollback is the git working tree: `git checkout -- <site-dir> <snapshot>` restores the last commit; re-run `--write` to redo the bake. There is no publication lock, no versioned release directory, and no rollback command in the tool — the committed tree *is* the version history, and deploying it is your site's build, not this script.
- **Power loss is not covered.** The file data is fsynced; the directory entry is not. On a crash of the whole machine a just-renamed file may still be missing. The same `git checkout` recovers it.
- **Two bakers on one tree** are not coordinated. Last write wins, per file. Don't.

## Security boundaries

- **The catalog feed is trusted input.** Ids and prices are validated before they are written; names are never written to HTML (the page's own name is kept). A malicious feed can still set any *valid* price. The feed is yours; keep it that way.
- **The site tree is trusted input.** The baker rewrites what it recognises and refuses what it half-recognises; it does not sanitise arbitrary HTML.
- **`--src` as a URL** goes through the checks above. They stop the baker from being pointed at a loopback, private, link-local or cloud-metadata address, by name or by literal, including a DNS answer that changes between the pre-check and the connection. They do not make fetching an attacker-controlled URL safe in general — don't accept `--src` from untrusted users.
- **Out of scope:** the POS itself, the deploy pipeline that publishes the committed tree, the CDN in front of it, and whoever can push to this repo. The parity check is a consistency check, not a seal (see above).

---

## Files

| Path | What it is |
|---|---|
| `bin/bake-prices.mjs` | The baker. `--check` (no write) / `--write` (rewrite in place); `--allow-unread` to tolerate price-like markup it cannot read; `--location <id>` to refuse a catalog for any other location. |
| `bin/check-parity.mjs` | The offline consistency check for **your** site and snapshot: `--site <dir> --snapshot <file>` (both required), per-page by default, `--site-wide` to relax. Read-only. |
| `lib/parity.mjs` | The check behind it, as a function (`checkParity`). |
| `bin/square-to-feed.mjs` | The Square adapter: one location's catalog → v2 feed. Token from env; `--input` for offline runs. |
| `lib/square.mjs` | The pure Square-objects → feed transform behind the adapter. |
| `lib/guards.mjs` | The input checks the baker runs first: feed-id and feed-price shape, flag values, `https:`-only sources, public-address checks before the fetch and at connect time, no redirects, bounded response body, atomic file replacement, symlink refusal. |
| `lib/jsonld.mjs` | The JSON-LD layer: a strict parser that refuses duplicate keys and records value spans (so the baker edits one value and keeps every other byte), plus the offer rules shared by the baker and the parity check. |
| `lib/html.mjs` | The one start-tag reader both gates use (since v1.9): attributes with their quoting, comments, raw-text bodies, script escape states, `<template>`. No dependency; no tree construction. |
| `lib/extract.mjs` | The read-only extractors the parity check uses: visible node (through `lib/html.mjs`), and JSON-LD MenuItem `(id, price, currency)` read through `lib/jsonld.mjs`. |
| `package-lock.json` | No runtime dependencies. Lists the one dev dependency (`parse5` and its `entities`) with integrity hashes. |
| `differential/parse5.mjs` | Dev-only: compares `lib/html.mjs` / `lib/jsonld.mjs` with parse5 on every fixture page and adversarial cases, and (since v1.9.1) on every script body of up to 6 tokens from a small alphabet. `npm ci && npm run test:differential`; not part of `node --test`. |
| `demo/catalog.json` | A neutral **demo fixture** in the simplified menu-feed shape, including the name-collision twin. |
| `demo/site/menu.html` | A demo static page: visible prices + JSON-LD, every node anchored by id. |
| `demo/prices.snapshot.json` | The committed snapshot (generated by `--write`). |
| `test/parity.test.js` | The offline three-way consistency check. |
| `test/security.test.js` | The input checks: feed-id shape, `https:`-only and public-address sources (incl. a DNS-rebinding case), redirects, credentials, flag values. No network needed. |
| `test/baker.test.js` | The baker on fixtures: drift, ambiguous name, missing id, `$1,000.00`, subfolders, unreadable-price warnings. Each runs in a temp copy. |
| `test/hardening.test.js` | Regression tests from the October 2026 audit, one per confirmed finding (see `docs/AUDIT-2026-10.md`), plus the v2 catalog-shape rules. |
| `test/adversarial.test.js` | Regression tests from the 2026-10-30 adversarial audit (`docs/AUDIT-2026-10-30.md`): each reproduced a wrong or unchecked price that passed both gates, a write outside `--site`, or a refusal of valid markup. |
| `test/audit-2026-11-14.test.js` | Regression tests from the 2026-11-14 correctness audit (`docs/AUDIT-2026-11-14.md`): identity taken from the page price, IRI/prefixed/aliased price keys, mixed-case duplicate anchors, `@id` merging, and markup inside comments or `<template>`. |
| `test/audit-2026-11-16.test.js` | Regression tests from the 2026-11-16 audit (`docs/AUDIT-2026-11-16.md`): a snapshot path that lands on an input, Square's location-availability default, types from another vocabulary, and priced rows the catalog does not know. |
| `test/audit-2026-11-24.test.js` | Regression tests from the 2026-11-24 audit (`docs/AUDIT-2026-11-24.md`): an id listed under two sections, a catalog for the wrong location, a saved Square response that stops early, duplicate keys in the catalog / Square response / snapshot, and fetch time recorded apart from `cachedAt`. |
| `test/audit-2026-11-29.test.js` | Regression tests for v1.9.0 (`docs/AUDIT-2026-11-29.md`): anchors read from text inside another attribute, partial prices (`$12.009`), and `square-to-feed --out` overwriting its `--input`. |
| `test/audit-2026-12-05.test.js` | Regression tests for v1.9.1 (`docs/AUDIT-2026-12-05.md`): `<!-->` inside a script escape, script types that are `application/ld+json` only under a loose reading, compressed 6to4 addresses. |
| `test/check-parity.test.js` | The parity runner: no default paths, a green demo beside a failing consumer site, stale prices and currency, ids missing on either side, page-level pairing and `--site-wide`, unreadable inputs. |
| `test/square.test.js` | The Square adapter on a recorded-shape fixture: twins, location overrides, variations, variable pricing, skips, refusals, and an end-to-end bake. |
| `docs/AUDIT-2026-10.md` | The first audit record: what was checked, what was reproduced, what was changed, what remains. |
| `docs/AUDIT-2026-10-30.md` | The second (adversarial) audit record, against v1.3.0. |
| `CONFORMANCE.md` | Six questions to put to any ordering platform, how to verify each, and this repo's own answers. |
| `GUARANTEES.md` | What is checked locally, in CI, before release, and what can be bypassed — and what the tool does not guarantee. |
| `test/fixtures/` | Neutral catalogs and pages for the two test files above. |
| `.github/workflows/ci.yml` | Drift check + consistency check in CI; read-only token, actions pinned by SHA. |

## Using your own catalog

Point `--src` at any catalog in the same shape — a file, or an `https:` URL that returns it. `--site` is read recursively, so every `.html` file under it, subfolders included, is baked. Feed ids must look like catalog ids (`/^[A-Z0-9]{20,}$/`); any other id stops the run before a file is written. Node 22 or later:

```bash
node bin/bake-prices.mjs --write --src ./my-catalog.json --site ./public --snapshot ./public/prices.snapshot.json
```

### Gating your own site

`node --test` in this repo proves the **demo** tree. To gate a site of your own, run both checks against your paths in its pipeline, and block publishing on either:

```bash
node bin/bake-prices.mjs --check --src ./my-catalog.json --site ./public --snapshot ./public/prices.snapshot.json
node bin/check-parity.mjs --site ./public --snapshot ./public/prices.snapshot.json
```

`check-parity` (since v1.7) is the offline consistency check as a command: visible price == JSON-LD price and currency == snapshot for every id, every snapshot id on both surfaces, and — per page — the ids a page shows are exactly the ids its JSON-LD describes. It has **no default paths** (naming nothing is exit 2) and prints the real site and snapshot paths it verified, so a CI log shows which tree a pass belongs to. An item need not be on every page. `--site-wide` drops the per-page rule only, for a site that keeps its menu markup on one page and shows prices on another. It reads only, and it does not replace `--check`: only the baker ties the tree to the catalog.

There is deliberately **no** `.env`, no secret, and no real catalog anywhere in this repo. Keep it that way: commit prices, never keys.

Catalog shape v2 (what the Square adapter writes and the demo uses):

```json
{
  "schemaVersion": 2,
  "cachedAt": "2026-01-01T00:00:00Z",
  "locationId": "…",
  "currency": "USD",
  "menu": [
    { "name": "Lunch",  "items": [ { "id": "…", "name": "…", "amountMinor": 1200 } ] },
    { "name": "Dinner", "items": [ { "id": "…", "name": "…", "amountMinor": 1600 } ] }
  ]
}
```

`amountMinor` is an integer in the currency's minor unit (`1200` is $12.00). An item without `amountMinor` (variable-priced) is on the menu but not baked. The v1 shape — no `schemaVersion`, float `"price": 12.00` — is still read.

### From Square

```bash
SQUARE_ACCESS_TOKEN=… node bin/square-to-feed.mjs --location <LOCATION_ID> --out my-catalog.json
node bin/bake-prices.mjs --check --src my-catalog.json --location <LOCATION_ID> --site ./public --snapshot ./public/prices.snapshot.json
```

Pass the baker the same `--location`: it then refuses a feed whose `locationId` is a different one, or that states none. Without the flag the feed's `locationId` is recorded in the snapshot and compared with nothing.

The token is read from the environment only and never printed; the only host contacted is `connect.squareup.com` (`--sandbox`: `connect.squareupsandbox.com`), fixed in the code — that is an allowlist, not a validator. The adapter calls `POST /v2/catalog/search` for `ITEM` and `CATEGORY` objects, paginates, and emits one feed item per fixed-priced **variation** present at that location (the variation is the object that carries the price; two variations of one item get `Item (Variation)` names). A per-location price override wins over the base price. Deleted, archived, unsellable and not-at-this-location objects are skipped and listed on stderr. `cachedAt` is the catalog's latest `updated_at` — when the catalog last *changed*, not when it was read. A live fetch also records `fetchedAt`, the time of the fetch (since v1.8). The baker prints `fetchedAt` and keeps it out of the snapshot, so an unchanged catalog re-fetches to a feed that differs in that one line only, the snapshot is byte-identical, and `--check` stays green. Nothing enforces a maximum age: `fetchedAt` is written by whoever ran the adapter and is not verified.

To review what Square returned before any price reaches a page, or to run with no network at all, save the raw search response(s) and pass `--input saved.json` — the adapter is tested that way (`test/square.test.js`). Save every page, in order: a file whose last response still carries a `cursor` is refused as incomplete (since v1.8). An `--input` run records no `fetchedAt`. `--out` may not be the `--input` file — by the same path, an alias, a symbolic link or a hard link (since v1.9; it used to replace the saved response with the feed).

Not converted (by design): modifier pricing, scheduled pricing rules, tax-inclusive display, item options. Those change what a customer pays, not a variation's list price.

## Status

Reference artifact, published to show how we do this. Changes land only by pull request with CI green; it is not maintained as a product and issues are not triaged. If it's useful to you, fork it.

## License

MIT © 2026 10 US Tech Inc.
