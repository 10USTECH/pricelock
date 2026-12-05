// test/audit-2026-12-05.test.js — regression tests for the 2026-12-05 external review (v1.9.1).
//
// Every case marked (E01), (E02), (E03) or (E04) here was wrong on main@72bbc8d (v1.9.0): it
// passed where it should have been refused, read a block a browser does not treat as JSON-LD,
// missed one it does, or let a reserved address through. Finding ids match
// docs/AUDIT-2026-12-05.md. Cases marked "control" passed before and must keep passing.
// Nothing here touches the repo's files or the network.
//
// Run with: node --test   (from the repo root)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { visiblePrices, jsonLdPrices } from '../lib/extract.mjs';
import { isBlockedAddress, unmapIPv4 } from '../lib/guards.mjs';
import * as jsonld from '../lib/jsonld.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BAKER = path.join(ROOT, 'bin', 'bake-prices.mjs');
const PARITY = path.join(ROOT, 'bin', 'check-parity.mjs');
const LUNCH = 'HOUSESALADLUNCH0000000001';
const DEMO_PAGE = fs.readFileSync(path.join(ROOT, 'demo', 'site', 'menu.html'), 'utf8');

// A copy of the demo tree (catalog, snapshot, one page) with the page text replaced.
function demoCopy(name, page) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `pricelock-a1205-${name}-`));
  const t = { dir, site: path.join(dir, 'site'), catalog: path.join(dir, 'catalog.json'), snapshot: path.join(dir, 'snap.json') };
  fs.mkdirSync(t.site);
  fs.copyFileSync(path.join(ROOT, 'demo', 'catalog.json'), t.catalog);
  t.page = path.join(t.site, 'menu.html');
  t.bake = (mode = '--check') => spawnSync(process.execPath,
    [BAKER, mode, '--src', t.catalog, '--site', t.site, '--snapshot', t.snapshot], { encoding: 'utf8', timeout: 30000, cwd: ROOT });
  t.parity = () => spawnSync(process.execPath, [PARITY, '--site', t.site, '--snapshot', t.snapshot], { encoding: 'utf8', timeout: 30000, cwd: os.tmpdir() });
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
const ld = (price, type = 'application/ld+json') =>
  `<script type="${type}">{"@context":"https://schema.org","@type":"MenuItem","identifier":"${LUNCH}","offers":{"@type":"Offer","price":"${price}","priceCurrency":"USD"}}</script>`;
const ldPrices = html => jsonLdPrices(html).map(x => x.price);

test('control: the demo tree passes both gates', () => {
  const t = demoCopy('control', DEMO_PAGE);
  assert.equal(t.bake('--check').status, 0);
  assert.equal(t.parity().status, 0);
});

// ── E01. "<!-->" inside a script escape returns the tokenizer to script data ─
// In the escaped and double-escaped states, "<!-->" and "<!--->" end the escape (the "--"
// then ">" of the script-data-escaped-dash-dash state). v1.9.0 consumed "<!--" as one token
// and never saw the overlapping "-->", so it stayed escaped; a following <script>…</script>
// pair then took it to double-escaped and back, and it read live markup as script text.
const AFTER = `<div data-sq-item="${LUNCH}">$1.00</div>`;
for (const [name, script] of [
  ['"<!-->" in the escaped state', '<script><!--<!--><script></script>'],
  ['"<!--->" in the escaped state', '<script><!--x<!---><script></script>'],
  ['"<!-->" in the double-escaped state', '<script><!--<script><!--></script>'],
  ['"<!--->" in the double-escaped state', '<script><!--<script>-<!---></script>'],
]) {
  test(`(E01) ${name}: the element after the script is read`, () => {
    assert.deepEqual(visiblePrices(script + AFTER), [{ id: LUNCH, price: '1.00' }]);
  });
}
test('(E01) a second, different visible price for an id, after such a script, fails check-parity', () => {
  // The quoted title keeps the anchor out of the nested scan of the (wrongly) inert body.
  const line = `<script><a title='<!--<!--><script></script><span data-sq-item="${LUNCH}">$1.00</span>'></script>`;
  const t = demoCopy('e01', replaceOnce(DEMO_PAGE, '</body>', `${line}\n</body>`));
  const p = t.parity();
  assert.equal(p.status, 1, `check-parity should refuse; exit ${p.status}\n${p.stdout}${p.stderr}`);
  assert.match(p.stdout + p.stderr, /\$1\.00/);
  assert.equal(t.bake('--check').status, 1);
});
test('control (E01): escapes that do close the usual way still end where a browser ends them', () => {
  assert.deepEqual(visiblePrices(`<script><!--<script></script>--></script>${AFTER}`), [{ id: LUNCH, price: '1.00' }]);
  assert.deepEqual(visiblePrices(`<script><!--></script>${AFTER}`), [{ id: LUNCH, price: '1.00' }]);
  assert.throws(() => visiblePrices(`<script><!--<script></script>${AFTER}`), /inside a <script>/);
});

// ── E02. a script's type is compared the way HTML reads it ──────────────────
test('(E02) &Tab; and &NewLine; around the type are whitespace: the block is live JSON-LD', () => {
  for (const type of ['application/ld+json&Tab;', '&NewLine;application/ld+json', '&Tab;application/ld+json&NewLine;']) {
    assert.deepEqual(ldPrices(ld('12.00') + ld('1.00', type)), ['12.00', '1.00'], type);
  }
});
test('(E02) a type that is ld+json only under a lenient reading is refused, not read and not skipped', () => {
  for (const type of [
    'application/ld&PLUS;json',          // named references are case-sensitive: not "+"
    'application/ld&Plus;json',
    'application&SOL;ld+json',
    '&nbsp;application/ld+json',         // U+00A0 is not ASCII whitespace
    'application/ld+json ',
    ' application/ld+json',
    'application/ld+json ; charset=utf-8',
  ]) {
    assert.throws(() => jsonLdPrices(ld('1.00', type)), /lenient reading/, type);
    assert.throws(() => visiblePrices(ld('1.00', type)), /lenient reading/, type);
  }
});
test('(E02) both gates refuse a page whose only JSON-LD block has such a type', () => {
  const page = replaceOnce(DEMO_PAGE, 'type="application/ld+json"', 'type="application/ld&PLUS;json"');
  const t = demoCopy('e02', page);
  const b = t.bake('--check');
  assert.equal(b.status, 1, `bake-prices --check should refuse; exit ${b.status}\n${b.stdout}${b.stderr}`);
  assert.doesNotMatch(b.stderr, /\n\s+at /, 'a refusal, not a stack trace');
  const p = t.parity();
  assert.equal(p.status, 1, `check-parity should refuse; exit ${p.status}\n${p.stdout}${p.stderr}`);
  assert.equal(fs.readFileSync(t.page, 'utf8'), page, 'nothing written');
});
test('control (E02): the forms v1.9.0 read are still read, and other types are still not JSON-LD', () => {
  for (const type of ['application/ld+json', 'APPLICATION/LD+JSON', ' application/ld+json ', 'application/ld&plus;json',
    'application/ld&#x2B;json', 'application/ld&#43;json', 'application&sol;ld+json', 'application/ld+json; charset=utf-8', 'application/ld+json&#9;']) {
    assert.deepEqual(ldPrices(ld('12.00', type)), ['12.00'], type);
  }
  for (const type of ['application/json', 'text/javascript', 'application/ld&PLUS;xml', '&nbsp;module']) {
    assert.deepEqual(ldPrices(`<script type="${type}">var x = 1;</script>`), [], type);
  }
});

// ── E03. a 6to4 address is unwrapped from its EXPANDED form ─────────────────
test('(E03) compressed 6to4 forms of reserved IPv4 networks are blocked', () => {
  for (const [a, v4] of [
    ['2002:7f00::1', '127.0.0.0'], ['2002:a00::1', '10.0.0.0'], ['2002:ac10::1', '172.16.0.0'],
    ['2002:c0a8::1', '192.168.0.0'], ['2002:a9fe::1', '169.254.0.0'], ['2002::1', '0.0.0.0'],
    ['2002::7f00:1', '0.0.0.0'], ['2002:7f00::', '127.0.0.0'], ['2002::', '0.0.0.0'],
  ]) {
    assert.equal(unmapIPv4(a), v4, a);
    assert.equal(isBlockedAddress(a), true, `${a} must be blocked`);
  }
  assert.equal(unmapIPv4('2002:808::1'), '8.8.0.0');   // a public one is unwrapped too, and allowed
  assert.equal(isBlockedAddress('2002:808::1'), false);
});
test('control (E03): written-out and public 6to4 forms are judged as before', () => {
  for (const a of ['2002:7f00:1::1', '2002:c0a8:101::', '2002:7f00:0:0:0:0:0:1']) assert.equal(isBlockedAddress(a), true, a);
  assert.equal(unmapIPv4('2002:808:808::1'), '8.8.8.8');
  for (const a of ['2002:808:808::1', '2002:808::1', '2606:4700:4700::1111']) assert.equal(isBlockedAddress(a), false, a);
});

// ── E04. one scanner ────────────────────────────────────────────────────────
test('(E04) the pre-v1.9.0 pattern scanner is no longer exported', () => {
  assert.equal('inertRanges' in jsonld, false);
  assert.equal('inertAt' in jsonld, false);
});
