#!/usr/bin/env node
// bin/bake-prices.mjs — write catalog prices into a static site's HTML when you run it.
//
// WHAT THIS DOES
//   Reads a catalog feed in a simplified menu-feed shape (bin/square-to-feed.mjs produces it
//   from a Square location; other POS systems need an adapter), then rewrites the price on
//   every matched product node so the number a crawler sees is the number in the feed —
//   with NO database and NO price fetch at request time. A snapshot JSON is written
//   alongside for the offline consistency check. See README.md, incl. "Known limits".
//
// WHERE IT RUNS — when you run it, on your machine. NOT at deploy.
//   Baking at deploy would make every deploy depend on the POS being reachable, and would
//   diverge from whatever integrity gate seals your release. So: run this locally, commit
//   the regenerated tree + snapshot, and let the offline parity gate (test/parity.test.js)
//   prove — with no network — that visible price == JSON-LD price == snapshot for every id.
//
// KEYING — catalog item id, NEVER display name. This is the whole point.
//   Two menu items can share a display name and cost different amounts (a lunch/dinner
//   twin: "House Salad" is $12 at lunch and $16 at dinner — two distinct catalog objects).
//   A name-keyed map is last-wins: it silently overwrites the correct price with the other
//   twin's. So every price node is anchored to a stable catalog id:
//       visible HTML  ->  data-sq-item="<id>"
//       JSON-LD       ->  "identifier": "<id>"
//   Once anchored, a node is looked up BY THAT ID forever (unambiguous). The name resolver
//   below is used ONLY to attach an anchor to a still-unanchored node (first run / a newly
//   hand-added row) — and it FAILS CLOSED on any ambiguity rather than guessing.
//
// FAIL-CLOSED
//   Empty/malformed catalog, a feed id that is not a catalog id (it would be written into
//   HTML), a feed price toFixed(2) cannot render faithfully, one id with two prices, an
//   anchored id missing from the catalog, an unanchored node that resolves to more than one
//   candidate, an anchor attribute the visible transform cannot handle safely, a JSON-LD
//   block with a duplicate key or a managed offer that is not one Offer with a "price"
//   string, a symlinked file or directory under --site -> exit 1, write nothing. Every file is baked in memory
//   first and written only after the whole site has baked cleanly; each file is then
//   replaced atomically (temp + fsync + rename). README "Writes and recovery" has the limits.
//
// INPUT CHECKS (lib/guards.mjs)
//   --src as a URL must be https:, carry no credentials, and resolve only to public
//   addresses — checked before the fetch and again at connect time. Redirects are refused.
//   The snapshot records a URL source as origin + path only.
//
// USAGE
//   node bin/bake-prices.mjs --check                 # no write; exit 1 if anything would change (CI)
//   node bin/bake-prices.mjs --write                 # rewrite the site in place, emit the snapshot
//   node bin/bake-prices.mjs --check --src <file|url># read the catalog from a file or https: URL
//   node bin/bake-prices.mjs --write --site <dir> --snapshot <file>
//   node bin/bake-prices.mjs --check --allow-unread  # downgrade unread price-like markup to a WARN
//   node bin/bake-prices.mjs --check --location <id> # refuse a catalog whose locationId is not <id>
//
//   Defaults are the bundled demo, so a bare `--check` / `--write` runs credential-free with
//   no arguments and no network. Point --src at your own catalog to use it for real.
//   --site is read recursively (every .html under it, subfolders included).

import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import {
  validateFeedId, validateFeedPrice, validateAmountMinor, validateCurrency, validateTimestamp, dollarsToCents,
  flagValue, UsageError, isUrlSource, checkSourceUrl, snapshotSource,
  assertPublicHost, guardedLookup, responseError, readBodyBounded, writeFileAtomic, listHtml, assertSnapshotTarget,
  centsToText, textToCents, formatPrice,
} from '../lib/guards.mjs';
import { parseStrict, parseJsonStrict, objects, hasType, singleOffer, ldBlocks, PRICE_KEYS, PRICE_FACT_KEYS, looksLikeMenuItem, decodeCharRefs, assertPlainSchemaOrg } from '../lib/jsonld.mjs';
import { scanHtml, attr } from '../lib/html.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_SRC      = path.join(ROOT, 'demo', 'catalog.json');
const DEFAULT_SITE     = path.join(ROOT, 'demo', 'site');
const DEFAULT_SNAPSHOT = path.join(ROOT, 'demo', 'prices.snapshot.json');

const die   = msg => { console.error('bake-prices FAIL: ' + msg); process.exit(1); };
const usage = msg => { console.error('bake-prices: ' + msg); process.exit(2); };

// ── args ─────────────────────────────────────────────────────────────────────
const args = process.argv.slice(2);
const has = f => args.includes(f);
const MODE_CHECK = has('--check');
const MODE_WRITE = has('--write');
// Unread price-like markup is an error unless --allow-unread downgrades it to a warning.
// (--strict is accepted for compatibility; it is the default.)
const STRICT     = !has('--allow-unread');
if (MODE_CHECK === MODE_WRITE) usage('pass exactly one of --check (no write) or --write. See the header.');
let SRC, SITE, SNAPSHOT, LOCATION;
try {
  LOCATION = flagValue(args, '--location', null);
  SRC      = flagValue(args, '--src', DEFAULT_SRC);
  SITE     = flagValue(args, '--site', DEFAULT_SITE);
  SNAPSHOT = flagValue(args, '--snapshot', DEFAULT_SNAPSHOT);
} catch (e) {
  if (e instanceof UsageError) usage(e.message);
  throw e;
}

// ── helpers ──────────────────────────────────────────────────────────────────
const isId  = s => /^[A-Z0-9]{20,}$/.test(s);          // catalog id shape (opaque, uppercase)
const nkey  = s => String(s).toLowerCase().trim().replace(/\s+/g, ' ');
const money = centsToText;                              // integer cents -> "12.00"; the only formatter

// ── catalog ──────────────────────────────────────────────────────────────────
// Fetch over https only, through the connect-time address check, refusing redirects.
// Two clocks: a 15 s idle timeout on the socket, and a 30 s hard deadline for the whole
// exchange (an idle timeout alone lets a server that drips one byte at a time run forever).
// The body is read through readBodyBounded, so it can never be buffered without limit.
const FETCH_IDLE_MS = 15000, FETCH_DEADLINE_MS = 30000;
function fetchJson(u) {
  return new Promise((resolve, reject) => {
    const req = https.get(u, { lookup: guardedLookup(), agent: false, headers: { accept: 'application/json' } }, res => {
      const err = responseError(res.statusCode, res.headers.location);
      if (err) { res.resume(); return reject(err); }
      readBodyBounded(res).then(text => {
        try { resolve(parseJsonStrict(text)); }
        catch (e) { reject(new Error(`catalog is not valid JSON: ${e.message}`)); }
      }, reject);
    });
    const deadline = setTimeout(() => req.destroy(new Error(`exceeded the ${FETCH_DEADLINE_MS / 1000} s deadline`)), FETCH_DEADLINE_MS);
    req.setTimeout(FETCH_IDLE_MS, () => req.destroy(new Error(`idle for ${FETCH_IDLE_MS / 1000} s`)));
    req.on('error', reject);
    req.on('close', () => clearTimeout(deadline));
  });
}

// Catalog shape (a simplified menu feed; not a vendor API). Two versions are read:
//   v2 (schemaVersion: 2) { cachedAt?, locationId?, currency: "USD",
//                           menu: [ { name: <section>, items: [ { id, name, amountMinor: Integer } ] } ] }
//   v1 (no schemaVersion)  { cachedAt?, menu: [ { name, items: [ { id, name, price: Number } ] } ] }
// Prices become integer cents at load; nothing downstream sees a float. An item without a
// numeric amountMinor/price (variable-priced) is skipped in both versions.
async function loadCatalog(src) {
  let raw, label;
  if (isUrlSource(src)) {
    let u;
    try { u = checkSourceUrl(src); } catch (e) { die(e.message); }
    label = snapshotSource(u);
    try { await assertPublicHost(u.hostname); } catch (e) { die(e.message); }
    try { raw = await fetchJson(u); } catch (e) { die(`catalog fetch failed (${label}): ${e.message}`); }
  } else {
    label = src === DEFAULT_SRC ? 'demo/catalog.json' : src;
    let text;
    try { text = fs.readFileSync(src, 'utf8'); } catch (e) { die(`cannot read --src ${src}: ${e.message}`); }
    // Strict, like every JSON input: a repeated key ("amountMinor" twice) is refused, never
    // resolved last-wins (audit 2026-11-24 H4).
    try { raw = parseJsonStrict(text); } catch (e) { die(`catalog is not valid JSON (${label}): ${e.message}`); }
  }
  if (!raw || !Array.isArray(raw.menu) || raw.menu.length === 0) die('catalog empty or malformed (no menu[])');
  const v = raw.schemaVersion === undefined ? 1 : raw.schemaVersion;
  if (v !== 1 && v !== 2) die(`catalog schemaVersion ${JSON.stringify(raw.schemaVersion)} is not supported (1 or 2)`);
  let currency = 'USD';
  if (v === 2) { try { currency = validateCurrency(raw.currency); } catch (e) { die(e.message); } }
  const locationId = v === 2 && typeof raw.locationId === 'string' && raw.locationId ? raw.locationId : null;
  // --location: the location THIS SITE is for, stated by whoever runs the baker. The feed's
  // own locationId is a claim made by the feed; without this it was copied into the snapshot
  // and compared with nothing, so a feed for another location baked cleanly (audit
  // 2026-11-24 H2). A catalog that states no location cannot satisfy the flag.
  if (LOCATION !== null) {
    if (locationId === null) die(`--location ${LOCATION}: the catalog (${label}) states no location (needs schemaVersion 2 with a "locationId" string) — refusing to assume it is the right one`);
    if (locationId !== LOCATION) die(`catalog location mismatch: the catalog (${label}) is for location ${JSON.stringify(locationId).slice(0, 80)}, this site expects --location ${LOCATION} — nothing written`);
  }
  // fetchedAt: when the adapter fetched the catalog (cachedAt is when the catalog last
  // changed). Reported, never verified, and kept out of the snapshot. It is printed, so its
  // shape is checked: a UTC ISO-8601 timestamp or nothing (audit 2026-11-24 H5).
  let fetchedAt = null;
  if (raw.fetchedAt !== undefined && raw.fetchedAt !== null) {
    try { fetchedAt = validateTimestamp(raw.fetchedAt, 'fetchedAt'); } catch (e) { die(e.message); }
  }

  const byId = new Map();       // id -> { id, name, price (integer cents), cat, cats }
  const byName = new Map();     // nkey(name) -> [ rec, ... ]
  for (const cat of raw.menu) {
    // The section key used by the tie-break: case- and spacing-insensitive, so "Lunch" and
    // "lunch " are one section (a page heading cannot tell them apart either).
    const secKey = cat && typeof cat.name === 'string' && cat.name.trim() ? nkey(cat.name) : null;
    for (const it of (cat.items || [])) {
      const amountField = v === 2 ? it.amountMinor : it.price;
      if (typeof amountField !== 'number' || !it.id) continue;   // variable-priced / malformed -> skip
      let cents;
      try {
        validateFeedId(it.id, it.name);
        cents = v === 2 ? validateAmountMinor(it.amountMinor, it.id) : dollarsToCents(validateFeedPrice(it.price, it.id));
      } catch (e) { die(e.message); }
      const rec = { id: it.id, name: it.name, price: cents, cat: cat.name, cats: new Map() };   // cats: secKey -> section name as written
      // One id, one price. The same id listed twice with identical name+price (an item
      // shown under two sections) is one record that sits in BOTH sections; the same id
      // with a different price or name is a feed defect — last-wins would bake one price
      // into the HTML and write the other into the snapshot, so refuse it.
      // Every section is kept (audit 2026-11-24 H1): keeping only the first let a name that
      // two ids share inside a later section resolve to the other id, silently.
      const prev = byId.get(it.id);
      if (prev) {
        if (prev.price !== rec.price || nkey(prev.name) !== nkey(rec.name)) {
          die(`feed id ${it.id} appears more than once with different data: `
            + `"${prev.name}" $${money(prev.price)} (${prev.cat}) vs "${rec.name}" $${money(rec.price)} (${rec.cat})`);
        }
        if (secKey !== null && !prev.cats.has(secKey)) prev.cats.set(secKey, cat.name);
        continue;
      }
      if (secKey !== null) rec.cats.set(secKey, cat.name);
      byId.set(it.id, rec);
      const k = nkey(it.name);
      if (!byName.has(k)) byName.set(k, []);
      byName.get(k).push(rec);
    }
  }
  return { byId, byName, cachedAt: raw.cachedAt || null, fetchedAt, label, currency, locationId, schemaVersion: v };
}

// Resolve an UNANCHORED node to a catalog record. Throws on ambiguity (fail-closed).
// Returns null when the node is not an orderable catalog item (leave it alone).
//
// A name shared by several catalog items is resolved by the SECTION the node sits in, and by
// nothing else. The price on the page is never used: it is the untrusted value this tool
// exists to correct, and a row showing its twin's price (a copied row, a stale page) would
// be given the twin's id — wrong, and then consistent on every surface (audit 2026-11-14 F1).
// `price` is only quoted in the error.
function resolveUnanchored(cat, name, price, section) {
  const cands = cat.byName.get(nkey(name));
  if (!cands) return null;                                     // not in catalog -> leave alone
  if (cands.length === 1) return cands[0];
  if (section) {
    const bySec = cands.filter(c => c.cats.has(nkey(section)));  // every section an id is listed under counts
    if (bySec.length === 1) return bySec[0];                   // the only candidate in the section it sits in
  }
  die(`ambiguous node "${name}" @ $${Number.isFinite(price) ? money(price) : '?'} (section=${section || '?'}) — ${cands.length} candidates: `
    + cands.map(c => `${[...c.cats.values()].join('+') || '(no section)'}/$${money(c.price)}`).join(', ')
    + ' — a shared name is resolved by section, never by the price on the page; add the id by hand (data-sq-item="…" / "identifier")');
}

// Look up an anchored id; fail-closed if the catalog no longer has it.
function priceForId(cat, id, where) {
  const rec = cat.byId.get(id);
  if (!rec) die(`anchored id ${id} (${where}) is not in the catalog — item removed or renamed in the POS?`);
  return rec.price;
}

// ── transforms ───────────────────────────────────────────────────────────────
// Each transform returns the new HTML and records every touched id into `seen`.

// VISIBLE price nodes, section-aware. Ensures data-sq-item="<id>" and the correct price,
// preserving the surrounding markup byte-for-byte when nothing needs to change. A price
// written with a thousands separator ($1,000.00) is read, and written back with one.
const RE_VISIBLE = /(<h2 class="cat-title">([^<]+)<\/h2>)|((<h3 class="item-name"[^>]*>([^<]+)<\/h3>)(\s*)<div class="item-price"([^>]*)>\$([0-9]{1,3}(?:,[0-9]{3})+\.[0-9]{2}|[0-9]+\.[0-9]{2})<\/div>)/g;
//
// The row PATTERN only proposes candidates. Each one must be real markup as lib/html.mjs (the
// reader check-parity uses too) reads it: the <h3> and the <div> must be start tags a browser
// builds, ending where the pattern says they end — not text inside another attribute's value,
// a comment or a raw-text body (audit 2026-11-29 P01). The anchor is read from the div's
// PARSED attributes: any quoting, any case; a duplicated one is refused. When the baker
// writes the anchor it replaces that attribute's exact source span with data-sq-item="…", so
// the node never ends up with two. And every live element carrying data-sq-item must be one
// of these rows: an anchor the baker does not read is refused, not left unchecked.
const DIV_OPEN = '<div class="item-price"';
function tVisible(html, cat, seen, f, scan, unknown) {
  const live = new Map(scan.tags.map(t => [t.start, t]));
  const read = new Set();                                         // start offsets of the price divs read
  let section = null;
  const out = html.replace(RE_VISIBLE, (m, h2, secName, _blk, h3, name, gap, attrs, price, offset) => {
    const at = `${f}:${lineAt(html, offset)}`;
    if (h2) { const t = live.get(offset); if (t && !t.inTemplate) section = secName.trim(); return m; }
    const h3Tag = live.get(offset);
    const divAt = offset + h3.length + gap.length;
    const div = live.get(divAt);
    const where = scan.inertAt(offset) || (h3Tag && h3Tag.inTemplate ? { kind: '<template>' } : null);
    // A price node inside a comment, <template>, … is not published content: baking and
    // counting it would let an inert copy of the menu stand in for the live one (F5).
    if (where) die(`${at}: price node "${name}" is inside ${where.kind} — a browser does not render it; remove it or make it live`);
    if (!h3Tag || !div || h3Tag.end !== offset + h3.indexOf('>') + 1 || div.end !== divAt + DIV_OPEN.length + attrs.length + 1) {
      die(`${at}: "${name.trim()}" looks like a price row, but a browser does not build it as one (it sits inside an attribute value, or its tags do not end where the row pattern ends them) — refusing to bake or count it`);
    }
    read.add(div.start);
    const cur = textToCents(price);
    // The baker writes only the canonical form. An anchor in any other form (single quotes,
    // unquoted, upper case) or twice is refused, as before v1.9.0 (F3/F4): the reader now
    // FINDS it, so it can no longer slip past as "no anchor here".
    const anchor = div.attrs.find(x => x.name === 'data-sq-item');
    if (div.dupes.has('data-sq-item') || (anchor && html.slice(anchor.start, anchor.end) !== `data-sq-item="${anchor.value}"`)) {
      die(`${at}: visible "${name}": data-sq-item must appear exactly once as data-sq-item="…" (got: ${attrs.trim()})`);
    }
    const id = attr(div, 'data-sq-item');
    let rec;
    if (id && isId(id)) { rec = { id, price: priceForId(cat, id, `visible "${name}"`) }; }
    else {
      rec = resolveUnanchored(cat, name, cur, section);
      if (!rec) {
        // Not a priced catalog item: left byte-identical, but it IS a price in the menu's
        // own markup that nothing verifies — reported, and refused unless --allow-unread (G4).
        unknown.push({ line: lineAt(html, offset), what: `visible "${name.trim()}"` });
        return m;
      }
    }
    seen.add(rec.id);
    const attrsAt = divAt + DIV_OPEN.length;
    const a = div.attrs.find(x => x.name === 'data-sq-item');
    const newAttrs = a
      ? attrs.slice(0, a.start - attrsAt) + `data-sq-item="${rec.id}"` + attrs.slice(a.end - attrsAt)
      : `${attrs} data-sq-item="${rec.id}"`;
    return `${h3}${gap}${DIV_OPEN}${newAttrs}>$${formatPrice(rec.price, price.includes(','))}</div>`;
  });
  for (const t of scan.tags) {
    if (read.has(t.start) || !t.attrs.some(x => x.name === 'data-sq-item')) continue;
    die(`${f}:${lineAt(html, t.start)}: <${t.name}> carries data-sq-item but is not a price row the baker reads (<h3 class="item-name">…</h3><div class="item-price">$N.NN</div>) — an anchor nothing bakes is refused`);
  }
  return out;
}

// JSON-LD (lib/jsonld.mjs): every ld+json block is PARSED, not pattern-matched. Each
// MenuItem is resolved to a catalog record (by "identifier", else by name with the same
// fail-closed tie-break as the visible side), and the three facts of its one Offer are made
// to match the catalog: the id ("identifier"), the price, and the currency
// ("priceCurrency"). Edits are made to the value spans only, so key order, whitespace and
// every unrelated byte are preserved, and an already-correct block is left byte-identical.
//
// Refused (exit 1, nothing written): a block that mentions a MenuItem or a price but is
// not valid JSON; a duplicate key anywhere in a block (parsers keep the LAST value, so the
// value a crawler reads would differ from the one checked); a managed MenuItem whose offer
// is not a single Offer with a "price" string; MenuItem text outside an ld+json block.
//
// Reported as unread (strict default: refused): any price-bearing key (PRICE_KEYS) that is
// not the "price" of a managed item's single offer — a Product's AggregateOffer, a second
// price inside a managed item, a priceSpecification, and so on.
const RE_MENUITEM_TEXT = /"@type"\s*:\s*"(?:[^"]*[/:#])?MenuItem"/g;
const lineAt = (s, idx) => s.slice(0, idx).split('\n').length;

function tJsonLd(html, f, cat, seen, unreadLines, unknown) {
  let blocks;
  try { blocks = ldBlocks(html); } catch (e) { die(`${f}: ${e.message}`); }
  for (const b of blocks) {
    const where = b.inert ? { kind: b.inert } : null;
    if (where) die(`${f}:${lineAt(html, b.outerStart)}: an ld+json block is inside ${where.kind} — a browser does not render it; remove it or make it live`);
  }
  // MenuItem text outside any ld+json block is not structured data: refuse to bake it.
  RE_MENUITEM_TEXT.lastIndex = 0;
  let mt;
  while ((mt = RE_MENUITEM_TEXT.exec(html))) {
    if (!blocks.some(k => mt.index >= k.outerStart && mt.index < k.outerEnd)) {
      die(`${f}:${lineAt(html, mt.index)}: MenuItem markup outside a <script type="application/ld+json"> block — not structured data; refusing to bake it`);
    }
  }
  const edits = [];   // { start, end, text } — absolute offsets into html
  for (const b of blocks) {
    let tree;
    try { tree = parseStrict(b.text); }
    catch (e) {
      const at = Number.isInteger(e.offset) ? `:${lineAt(html, b.start + e.offset)}` : '';
      if (/duplicate key/.test(e.message)) {
        die(`${f}${at}: JSON-LD ${e.message.replace(/ at offset \d+$/, '')} — parsers keep the LAST value, so a crawler would read a different value than the one checked; remove the duplicate`);
      }
// A block a strict parser cannot read is refused whatever it seems to contain: its keys
      // can be \u-escaped past any text hint, and other parsers may be more lenient (R2).
      die(`${f}${at}: a JSON-LD block ${looksLikeMenuItem(b.text) ? 'containing MenuItem ' : ''}is not valid JSON (${e.message.replace(/ at offset \d+$/, '')}) — fix or remove it`);
    }
    // Only plain schema.org terms under the schema.org context are read (F2): any other
    // spelling of a key could name the same property as one this run checks.
    try { assertPlainSchemaOrg(tree); }
    catch (e) { die(`${f}:${lineAt(html, b.start + e.offset)}: ${e.message.replace(/ at offset \d+$/, '')} — refusing to bake this block`); }
    const owned = new Set();                                     // keyStart of price keys this run reads
    const ownSubtree = node => { for (const { node: o } of objects(node)) for (const m of o.members) if (PRICE_FACT_KEYS.has(m.key)) owned.add(m.keyStart); };
    for (const { node: item, ancestors } of objects(tree)) {
      if (!hasType(item, 'MenuItem')) continue;
      // The section a JSON-LD item sits in: its nearest enclosing MenuSection's name.
      const secNode = [...ancestors].reverse().find(a => hasType(a, 'MenuSection'));
      const secName = secNode && secNode.get('name') && secNode.get('name').kind === 'string' ? secNode.get('name').value : null;
      const nameNode = item.get('name');
      const name = nameNode && nameNode.kind === 'string' ? nameNode.value : null;
      const idNode = item.get('identifier');
      const id = idNode && idNode.kind === 'string' ? idNode.value : null;
      const off = singleOffer(item);
      let rec;
      if (id && isId(id)) rec = { id, price: priceForId(cat, id, `JSON-LD "${name}"`) };
      else {
        const cur = off.price ? textToCents(off.price.value) : NaN;
        rec = name ? resolveUnanchored(cat, name, cur, secName) : null;   // same section-only rule as the visible side
        if (!rec) {
          // Not a priced catalog item: left alone. If it carries a price, that price is
          // unverified — reported by name here (so not again as a bare line), and refused
          // unless --allow-unread (G4). An item with no price has nothing to verify.
          ownSubtree(item);
          const priced = [...objects(item)].some(({ node: o }) => o.members.some(m => PRICE_KEYS.has(m.key)));
          if (priced) unknown.push({ line: lineAt(html, b.start + item.start), what: `JSON-LD MenuItem ${name === null ? '(no name)' : JSON.stringify(name)}` });
          continue;
        }
      }
      if (!off.offer) die(`${f}: JSON-LD MenuItem "${name}" (${rec.id}) ${off.why} — a managed item needs exactly one Offer with a "price" string; refusing to bake it`);
      // JSON-LD merges every node that shares an "@id". A managed item or offer that carries
      // one can be given a second "offers" (or anything else) by a node elsewhere on the page,
      // and IRIs can be spelled relative or absolute, so matching ids is not reliable. Without
      // an "@id" the node is anonymous and nothing can merge into it (F4).
      for (const [n, what] of [[item, 'MenuItem'], [off.offer, 'Offer']]) {
        if (n.get('@id')) die(`${f}:${lineAt(html, b.start + n.members.find(m => m.key === '@id').keyStart)}: managed ${what} "${name}" (${rec.id}) must not carry "@id" — another node sharing it would merge into this one; remove the "@id"`);
      }
      seen.add(rec.id);
      owned.add(off.offer.members.find(m => m.key === 'price').keyStart);
      const abs = n => ({ start: b.start + n.start, end: b.start + n.end });
      // price
      const want = money(rec.price);
      if (off.price.value !== want) edits.push({ ...abs(off.price), text: JSON.stringify(want) });
      // currency: the offer is (id, price, currency) — all three come from the catalog
      if (off.currency) {
        owned.add(off.offer.members.find(m => m.key === 'priceCurrency').keyStart);
        if (off.currency.kind !== 'string' || off.currency.value !== cat.currency) edits.push({ ...abs(off.currency), text: JSON.stringify(cat.currency) });
      } else {
        const at = b.start + off.price.end;
        edits.push({ start: at, end: at, text: `, "priceCurrency": ${JSON.stringify(cat.currency)}` });
      }
      // identifier
      if (idNode) {
        if (id !== rec.id) edits.push({ ...abs(idNode), text: JSON.stringify(rec.id) });
      } else {
        const after = item.members.find(m => m.key === 'name') || item.members.find(m => m.key === '@type');
        const at = b.start + after.value.end;
        const nextKey = item.members[item.members.indexOf(after) + 1];
        const gap = nextKey ? b.text.slice(after.value.end, nextKey.keyStart) : '';
        const nl = gap.lastIndexOf('\n');
        edits.push({ start: at, end: at, text: nl > -1 ? `,\n${gap.slice(nl + 1)}"identifier": "${rec.id}"` : `, "identifier": "${rec.id}"` });
      }
    }
    for (const { node: o } of objects(tree)) {
      for (const m of o.members) if (PRICE_FACT_KEYS.has(m.key) && !owned.has(m.keyStart)) unreadLines.push(lineAt(html, b.start + m.keyStart));
    }
  }
  edits.sort((a, b) => b.start - a.start);
  for (const e of edits) html = html.slice(0, e.start) + e.text + html.slice(e.end);
  return html;
}

// Price-like markup OUTSIDE JSON-LD that the visible transform did not read. This is a
// lexical detector (it does not render the page). Character references are decoded first
// (numeric with or without the ";", and &dollar; / &nbsp;), so "$" and digits written as
// references are seen. Then it looks for: a dollar sign ($, ＄, ﹩) followed by a digit
// (ASCII or full-width), seeing through whitespace, no-break and zero-width spaces, inline
// tags and HTML comments; any JSON-style key that decodes to a price key; microdata and
// Open Graph price properties. GUARANTEES.md lists what it cannot see.
// Bounded on purpose: an unbounded tag/comment skip rescans to the end of the file for
// every "$" with no closing ">" — quadratic (a 400 KB page took 61 s). A price split by more
// than 16 tags/comments, or by one longer than 256 characters, is not followed.
const GAP = String.raw`(?:[\s\u00a0\u200b-\u200d\u2060\ufeff\u00ad]|<!--[\s\S]{0,256}?-->|<[^>]{0,256}>){0,16}`;
const VISIBLE_PRICE_PATTERNS = [
  new RegExp(String.raw`[$\uFF04\uFE69]${GAP}[0-9\uFF10-\uFF19]`, 'g'),
  /\bitemprop\s*=\s*["']?(?:price|lowPrice|highPrice|minPrice|maxPrice)\b/gi,
  /\b(?:property|name)\s*=\s*["']?(?:product|og):price:amount\b/gi,
];
const RE_JSON_KEY = /"((?:[^"\\\n]|\\.){1,64})"\s*:/g;
function unreadPrices(html) {
  const blank = s => s.replace(/[^\n]/g, ' ');
  let masked = html;
  for (const k of ldBlocks(html).reverse()) masked = masked.slice(0, k.start) + blank(masked.slice(k.start, k.end)) + masked.slice(k.end);
  masked = masked.replace(RE_VISIBLE, blank);
  // decode references line by line so a decoded "\n" can never shift a reported line number
  masked = masked.split('\n').map(l => decodeCharRefs(l, { anyCase: true }).replace(/[\r\n]/g, ' ')).join('\n');
  const hits = [];
  for (const re of VISIBLE_PRICE_PATTERNS) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(masked))) hits.push(lineAt(masked, m.index));
  }
  RE_JSON_KEY.lastIndex = 0;
  let k;
  while ((k = RE_JSON_KEY.exec(masked))) {
    let key = null;
    try { key = JSON.parse(`"${k[1]}"`); } catch { /* not a JSON string */ }
    if (key !== null && PRICE_KEYS.has(key)) hits.push(lineAt(masked, k.index));
  }
  return hits;
}

// ── main ─────────────────────────────────────────────────────────────────────
const cat = await loadCatalog(SRC);
const seen = new Set();

let htmlFiles;
try { htmlFiles = listHtml(SITE); } catch (e) { die(`--site ${SITE}: ${e.message}`); }
if (htmlFiles.length === 0) die(`no .html files found in site dir: ${SITE}`);
// Before anything is baked or written: the snapshot must not land on an input (G1).
try { assertSnapshotTarget(SNAPSHOT, { src: isUrlSource(SRC) ? null : SRC, site: SITE, pages: htmlFiles }); }
catch (e) { if (e instanceof UsageError) usage(e.message); throw e; }

// Bake every file in memory first; a die() part-way leaves every file untouched.
const pending = [];
let unread = 0;
for (const f of htmlFiles) {
  const p = path.join(SITE, f);
  const before = fs.readFileSync(p, 'utf8');
  const unknown = [];   // priced menu rows / MenuItems the catalog does not price (G4)
  let scan;
  try { scan = scanHtml(before); } catch (e) { die(`${f}: ${e.message}`); }
  let after = tVisible(before, cat, seen, f, scan, unknown);
  const ldUnread = [];
  after = tJsonLd(after, f, cat, seen, ldUnread, unknown);
  for (const u of unknown) {
    unread++;
    console.error(`bake-prices ${STRICT ? 'FAIL' : 'WARN'}: ${f}:${u.line}: ${u.what} has a price but is not in the catalog as a priced item — ${STRICT ? 'refused' : 'left as is (--allow-unread)'}`);
  }
  for (const line of [...new Set([...ldUnread, ...unreadPrices(after)])].sort((a, b) => a - b)) {
    unread++;
    console.error(`bake-prices ${STRICT ? 'FAIL' : 'WARN'}: ${f}:${line}: price-like markup the baker cannot read — ${STRICT ? 'refused' : 'left as is (--allow-unread)'}`);
  }
  if (after !== before) pending.push({ f, p, after });
}
if (STRICT && unread) die(`${unread} price-like node(s) the baker cannot read or the catalog does not price; nothing written. Anchor them, add them to the catalog, or pass --allow-unread to leave them as is.`);
const changedFiles = pending.map(x => x.f);

// snapshot (v2): sorted { id: { name, amountMinor } } — input to the offline consistency check
const snap = {};
for (const id of [...seen].sort()) { const r = cat.byId.get(id); snap[id] = { name: r.name, amountMinor: r.price }; }
const snapText = JSON.stringify({
  schemaVersion: 2, source: cat.label, cachedAt: cat.cachedAt, locationId: cat.locationId, currency: cat.currency, items: snap,
}, null, 2) + '\n';
const snapBefore = fs.existsSync(SNAPSHOT) ? fs.readFileSync(SNAPSHOT, 'utf8') : '';
const snapChanged = snapText !== snapBefore;

if (MODE_WRITE) {
  // Each file is replaced atomically (temp + fsync + rename). The set of files is NOT
  // atomic as a whole: the committed tree is the unit of rollback (git checkout -- <site>).
  try {
    for (const { p, after } of pending) writeFileAtomic(p, after);   // repo is LF; Node writes \n as-is
    if (snapChanged) writeFileAtomic(SNAPSHOT, snapText);
  } catch (e) { die(`write failed: ${e.message} — restore with git checkout, fix the cause, re-run --write`); }
}

console.log(`bake-prices: source=${cat.label}`);
if (cat.fetchedAt) console.log(`bake-prices: catalog fetchedAt=${cat.fetchedAt} (as recorded by the adapter; not verified, not in the snapshot)`);
console.log(`bake-prices: catalog items=${cat.byId.size} anchored=${seen.size}`);
console.log(`bake-prices: files ${MODE_WRITE ? 'written' : 'that would change'}: ${changedFiles.length ? changedFiles.join(', ') : '(none)'}`);
console.log(`bake-prices: snapshot ${snapChanged ? (MODE_WRITE ? 'written' : 'would change') : 'unchanged'}`);

if (MODE_CHECK && (changedFiles.length || snapChanged)) {
  console.error('bake-prices --check: the committed tree is NOT in sync with the catalog. Run --write, then commit.');
  process.exit(1);
}
