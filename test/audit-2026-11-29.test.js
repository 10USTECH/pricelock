// test/audit-2026-11-29.test.js — regression tests for WO_20261129a (v1.9.0).
//
// Every case marked (P01), (P05) or (P07) here was silently wrong — it passed where it should
// have been refused, or read a value a browser does not show — on main@0909305 (v1.8.0).
// Finding ids match docs/AUDIT-2026-11-29.md. Cases marked "control" passed before and must
// keep passing. Nothing here touches the repo's files or the network.
//
// Run with: node --test   (from the repo root)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { visiblePrices, jsonLdPrices } from '../lib/extract.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BAKER = path.join(ROOT, 'bin', 'bake-prices.mjs');
const PARITY = path.join(ROOT, 'bin', 'check-parity.mjs');
const ADAPTER = path.join(ROOT, 'bin', 'square-to-feed.mjs');
const SQUARE_FIXTURE = path.join(ROOT, 'test', 'fixtures', 'square', 'search-response.json');
const DEVON = 'LDEVON0000000001';

const LUNCH = 'HOUSESALADLUNCH0000000001', GARDEN = 'GARDENSALAD00000000000001';
const LUNCH_NODE = `<div class="item-price" data-sq-item="${LUNCH}">$12.00</div>`;
const DEMO_PAGE = fs.readFileSync(path.join(ROOT, 'demo', 'site', 'menu.html'), 'utf8');

// A copy of the demo tree (catalog, snapshot, one page) with the page text replaced.
function demoCopy(name, page) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `pricelock-a1129-${name}-`));
  const t = { dir, site: path.join(dir, 'site'), catalog: path.join(dir, 'catalog.json'), snapshot: path.join(dir, 'snap.json') };
  fs.mkdirSync(t.site);
  fs.copyFileSync(path.join(ROOT, 'demo', 'catalog.json'), t.catalog);
  t.page = path.join(t.site, 'menu.html');
  t.bake = (mode = '--check') => spawnSync(process.execPath,
    [BAKER, mode, '--src', t.catalog, '--site', t.site, '--snapshot', t.snapshot], { encoding: 'utf8', timeout: 30000, cwd: ROOT });
  t.parity = () => spawnSync(process.execPath, [PARITY, '--site', t.site, '--snapshot', t.snapshot], { encoding: 'utf8', timeout: 30000, cwd: os.tmpdir() });
  // The snapshot records its --src label, so it is written by baking the UNMODIFIED demo page
  // here; then the page under test replaces it.
  fs.writeFileSync(t.page, DEMO_PAGE);
  const w = t.bake('--write');
  assert.equal(w.status, 0, w.stderr);
  assert.equal(fs.readFileSync(t.page, 'utf8'), DEMO_PAGE, 'the demo page bakes unchanged');
  fs.writeFileSync(t.page, page);
  return t;
}
function replaceOnce(s, from, to) {
  const n = s.split(from).length - 1;
  assert.equal(n, 1, `expected exactly one occurrence of ${from}, found ${n}`);
  return s.replace(from, to);
}
// Both gates must refuse the page.
function bothGatesRefuse(name, page) {
  const t = demoCopy(name, page);
  const b = t.bake('--check');
  assert.equal(b.status, 1, `bake-prices --check should refuse; exit ${b.status}\n${b.stdout}${b.stderr}`);
  const p = t.parity();
  assert.equal(p.status, 1, `check-parity should refuse; exit ${p.status}\n${p.stdout}${p.stderr}`);
  assert.equal(fs.readFileSync(t.page, 'utf8'), page, 'nothing written');
  return { b, p };
}

test('control: the demo tree passes both gates', () => {
  const t = demoCopy('control', DEMO_PAGE);
  const b = t.bake('--check');
  assert.equal(b.status, 0, b.stderr);
  assert.match(b.stdout, /anchored=4/);
  const p = t.parity();
  assert.equal(p.status, 0, p.stderr);
});

// ── P01. an anchor is an ATTRIBUTE of an element, not a string in the text ───
// Both gates found data-sq-item="…" by a pattern over the raw page, so the text of another
// attribute's value counted as an anchor. A browser's DOM has no data-sq-item there.

test('P01: the anchor written inside another attribute\'s value is refused by both gates (the WO case)', () => {
  // v1.8.0: bake-prices --check exit 0 ("anchored=4", no change) AND check-parity OK.
  const page = replaceOnce(DEMO_PAGE, LUNCH_NODE,
    `<div class="item-price" title='data-sq-item="${LUNCH}"'>$12.00</div>`);
  bothGatesRefuse('p01-title', page);
  assert.ok(!visiblePrices(page).some(x => x.id === LUNCH), 'no anchor for an id that is only text inside title=');
});

test('P01: a whole fake price row inside an attribute value is refused by both gates', () => {
  // v1.8.0: the baker's row pattern matched inside the attribute and counted the id as baked;
  // the parity extractor read the same text as a visible price. Neither is in the DOM.
  const page = replaceOnce(DEMO_PAGE,
    `<article class="item"><h3 class="item-name">House Salad</h3>${LUNCH_NODE}</article>`,
    `<article class="item" title='<h3 class="item-name">House Salad</h3>${LUNCH_NODE}'></article>`);
  bothGatesRefuse('p01-row-in-attr', page);
});

test('P01: anchor-shaped TEXT (not an attribute) is not an anchor', () => {
  const page = `<p>data-sq-item="${LUNCH}">$12.00</p>`;
  assert.deepEqual(visiblePrices(page), []);   // v1.8.0: [{ id: LUNCH, price: '12.00' }]
  const inValue = `<a href="#" data-note='data-sq-item="${LUNCH}" x'>$12.00</a>`;
  assert.deepEqual(visiblePrices(inValue), []);
});

for (const [form, attr] of [
  ['single-quoted', `data-sq-item='${LUNCH}'`],
  ['unquoted', `data-sq-item=${LUNCH}`],
  ['upper-case name', `DATA-SQ-ITEM="${LUNCH}"`],
]) {
  test(`P01: a real ${form} anchor is read — a wrong price on it is not invisible to check-parity`, () => {
    // v1.8.0: only data-sq-item="…" (lowercase, double quotes) was read, so a second node for
    // the same id in any other form showed $99.00 to every visitor and parity stayed green.
    assert.deepEqual(visiblePrices(`<div ${attr}>$99.00</div>`), [{ id: LUNCH, price: '99.00' }]);
    const page = replaceOnce(DEMO_PAGE, `${LUNCH_NODE}</article>`,
      `${LUNCH_NODE}<div class="note" ${attr}>$99.00</div></article>`);
    const t = demoCopy('p01-form', page);
    const p = t.parity();
    assert.equal(p.status, 1, `check-parity should refuse; exit ${p.status}\n${p.stdout}${p.stderr}`);
    assert.match(p.stderr, /\$99\.00/);
    assert.equal(t.bake('--check').status, 1, 'the baker refuses it too');
  });
}

test('P01: a duplicated anchor attribute is refused, not resolved to one of the two', () => {
  const html = `<div data-sq-item="${LUNCH}" data-sq-item="${GARDEN}">$12.00</div>`;
  assert.throws(() => visiblePrices(html), /more than once|duplicate/i);   // v1.8.0: read the first
});

test('P01: an ld+json block written inside an attribute value is not structured data', () => {
  const block = `<script type="application/ld+json">{"@context":"https://schema.org","@type":"MenuItem","name":"x","identifier":"${LUNCH}","offers":{"@type":"Offer","price":"12.00","priceCurrency":"USD"}}</script>`;
  const html = `<div title='${block}'></div>`;
  // v1.8.0: returned the MenuItem as if the page carried it.
  assert.throws(() => jsonLdPrices(html), /not markup|attribute|cannot read/i);
});

test('P01: an anchored node a browser keeps inside a <script> (escaped "<!--<script>" form) is refused', () => {
  // Inside "<!--<script>" a "</script>" does not end the outer script; the <div> is script text.
  const html = `<script><!--<script></script><div data-sq-item="${LUNCH}">$12.00</div>--></script>`;
  assert.throws(() => visiblePrices(html), /does not render/);   // v1.8.0: read as a live price
});

// ── P05. a price is the WHOLE text of its node ───────────────────────────────
// Nothing anchored the end of the amount: "$12.009" was read as 12.00.

test('P05: "$12.009" on an anchored node is refused by the parity extractor (not read as 12.00)', () => {
  // v1.8.0: [{ id, price: '12.00' }]
  assert.throws(() => visiblePrices(`<div data-sq-item="${LUNCH}">$12.009</div>`), /not exactly a price|whole text/i);
});

for (const tail of ['$12.0012', '$12.00abc', '$12.00 each', '$12.00<b>!</b>', '$12.00.5']) {
  test(`P05: an anchored node reading ${JSON.stringify(tail)} is refused`, () => {
    assert.throws(() => visiblePrices(`<div data-sq-item="${LUNCH}">${tail}</div>`), /not exactly a price|whole text/i);
  });
}

test('P05: "$12.009" in the demo tree is refused by BOTH gates', () => {
  // v1.8.0: check-parity exit 0 (read as $12.00); the baker refused it as unread markup.
  bothGatesRefuse('p05', replaceOnce(DEMO_PAGE, LUNCH_NODE, LUNCH_NODE.replace('$12.00', '$12.009')));
});

test('P05 control: whitespace around a whole price is allowed; grouped prices still read', () => {
  assert.deepEqual(visiblePrices(`<div data-sq-item="${LUNCH}">\n  $12.00 \n</div>`), [{ id: LUNCH, price: '12.00' }]);
  assert.deepEqual(visiblePrices(`<div data-sq-item="${LUNCH}">$1,000.00</div>`), [{ id: LUNCH, price: '1000.00' }]);
});

// ── P07. square-to-feed must not overwrite its own --input ───────────────────

const sha = p => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
function adapter(cwd, ...args) {
  return spawnSync(process.execPath, [ADAPTER, '--location', DEVON, ...args],
    { encoding: 'utf8', timeout: 30000, cwd, env: { ...process.env, SQUARE_ACCESS_TOKEN: '' } });
}
function savedResponse(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `pricelock-a1129-${name}-`));
  fs.mkdirSync(path.join(dir, 'sub'));
  const input = path.join(dir, 'saved.json');
  fs.copyFileSync(SQUARE_FIXTURE, input);
  return { dir, input, before: sha(input) };
}
function refusesOut(t, out, ...extra) {
  const r = adapter(t.dir, '--input', t.input, '--out', out, ...extra);
  assert.notEqual(r.status, 0, `expected a refusal; exit ${r.status}\n${r.stderr}`);
  assert.match(r.stderr, /--out .*(same file|is the --input)/i);
  assert.equal(sha(t.input), t.before, 'the saved Square response is unchanged');
}

test('P07: --out naming the --input file is refused and the saved response is unchanged', () => {
  // v1.8.0: exit 0, the saved response replaced by the feed (sha256 changed).
  refusesOut(savedResponse('p07-same'), 'saved.json');
});
test('P07: the same file through a path alias (sub/../saved.json) is refused', () => {
  const t = savedResponse('p07-alias');
  refusesOut(t, path.join(t.dir, 'sub', '..', 'saved.json'));
});
test('P07: a hard link to the --input file is refused (same device + inode)', () => {
  const t = savedResponse('p07-hard');
  const link = path.join(t.dir, 'hard.json');
  fs.linkSync(t.input, link);
  refusesOut(t, link);
});
test('P07: a symbolic link to the --input file is refused (same real path)', t0 => {
  const t = savedResponse('p07-sym');
  const link = path.join(t.dir, 'sym.json');
  try { fs.symlinkSync(t.input, link); }
  catch (e) { if (e.code === 'EPERM') return t0.skip('this host cannot create symbolic links (EPERM)'); throw e; }
  refusesOut(t, link);
});
test('P07 control: --out to a different file still writes the feed and leaves --input alone', () => {
  const t = savedResponse('p07-ok');
  const out = path.join(t.dir, 'feed.json');
  const r = adapter(t.dir, '--input', t.input, '--out', out);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(fs.readFileSync(out, 'utf8')).schemaVersion, 2);
  assert.equal(sha(t.input), t.before);
});
