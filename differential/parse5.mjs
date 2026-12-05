// differential/parse5.mjs — pricelock's readers against a full HTML parser (dev-only).
//
//   npm ci && npm run test:differential
//
// pricelock reads anchors with its own small tag reader (lib/html.mjs), because the runtime
// has no dependencies. One reader checking itself proves nothing, so this file compares it
// with parse5 — a WHATWG-conformant HTML parser, used here and nowhere else (a
// devDependency; nothing under bin/ or lib/ imports it). It is NOT part of `node --test`
// (which needs no install step): it lives outside test/ and runs by its own npm script.
//
// For every fixture page in the repo and every adversarial case below:
//   - if pricelock ACCEPTS the page, its visible anchors (id + price, in order) must equal
//     the elements parse5 builds with a data-sq-item attribute and one text child, and its
//     live ld+json blocks must equal parse5's <script type=application/ld+json> texts;
//   - if pricelock REFUSES it, that is allowed (it may be stricter than a browser, never
//     looser) — but each adversarial case states which it expects, so a refusal that turns
//     into a silent accept is caught.
// A comparator that has never failed proves nothing either, so the last test runs it
// against the v1.8.0 pattern extractor and asserts that it reports the P01 disagreement.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse, Tokenizer, TokenizerMode } from 'parse5';
import { scanHtml } from '../lib/html.mjs';
import { visiblePrices } from '../lib/extract.mjs';
import { ldBlocks } from '../lib/jsonld.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PRICE_TEXT = /^[\t\n\f\r ]*\$([0-9]{1,3}(?:,[0-9]{3})+\.[0-9]{2}|[0-9]+\.[0-9]{2})[\t\n\f\r ]*$/;
const ID = 'HOUSESALADLUNCH0000000001', ID2 = 'GARDENSALAD00000000000001';

// ── what parse5 builds ────────────────────────────────────────────────────────
// Elements in document order; <template> content is a separate fragment and is skipped (a
// browser does not render it, and pricelock refuses anchors there).
function* elements(node) {
  for (const c of node.childNodes || []) {
    if (c.attrs) yield c;
    yield* elements(c);
  }
}
const attrOf = (el, name) => (el.attrs.find(a => a.name === name) || {}).value;
function domAnchors(html) {
  const out = [];
  for (const el of elements(parse(html))) {
    const id = attrOf(el, 'data-sq-item');
    if (id === undefined) continue;
    const kids = el.childNodes || [];
    const text = kids.length === 0 ? '' : kids.length === 1 && kids[0].nodeName === '#text' ? kids[0].value : null;
    const m = text === null ? null : PRICE_TEXT.exec(text);
    out.push({ id, price: m ? m[1].replace(/,/g, '') : null });
  }
  return out;
}
function domLdBlocks(html) {
  const out = [];
  for (const el of elements(parse(html))) {
    if (el.nodeName !== 'script') continue;
    // ASCII whitespace only, as HTML trims it — not \s, which would share pricelock's old blind spot (E02).
    const type = (attrOf(el, 'type') ?? '').split(';')[0].replace(/^[\t\n\f\r ]+|[\t\n\f\r ]+$/g, '').toLowerCase();
    if (type !== 'application/ld+json') continue;
    out.push((el.childNodes || []).map(t => t.value).join(''));
  }
  return out;
}

// ── the comparison ────────────────────────────────────────────────────────────
// Returns null when pricelock refused or agrees, else a description of the disagreement.
function compare(html, readVisible = visiblePrices) {
  let vis;
  try { vis = readVisible(html); } catch { vis = null; }
  if (vis !== null) {
    const dom = domAnchors(html);
    if (JSON.stringify(vis) !== JSON.stringify(dom)) return `visible: pricelock ${JSON.stringify(vis)} != parse5 ${JSON.stringify(dom)}`;
  }
  let blocks;
  try { blocks = ldBlocks(html); } catch { blocks = null; }
  if (blocks !== null) {
    const mine = blocks.filter(b => !b.inert).map(b => b.text);
    const dom = domLdBlocks(html);
    if (JSON.stringify(mine) !== JSON.stringify(dom)) return `ld+json: pricelock ${mine.length} block(s) != parse5 ${dom.length}`;
  }
  return null;
}
// Accepted = both readers return without refusing, and no ld+json block sits in inert markup
// (the gates refuse those: lib/extract.mjs jsonLdPrices, bin/bake-prices.mjs tJsonLd).
const accepts = html => { try { visiblePrices(html); return ldBlocks(html).every(b => !b.inert); } catch { return false; } };

// ── every page in the repo ────────────────────────────────────────────────────
function pages(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...pages(p));
    else if (e.name.endsWith('.html')) out.push(p);
  }
  return out;
}
const FIXTURES = [...pages(path.join(ROOT, 'demo')), ...pages(path.join(ROOT, 'test', 'fixtures'))];

test('there are fixture pages to compare', () => {
  assert.ok(FIXTURES.length >= 10, `found ${FIXTURES.length}`);
});
for (const f of FIXTURES) {
  test(`fixture ${path.relative(ROOT, f).split(path.sep).join('/')}: pricelock agrees with parse5`, () => {
    const html = fs.readFileSync(f, 'utf8');
    assert.equal(compare(html), null);
  });
}

// ── adversarial cases ─────────────────────────────────────────────────────────
const LDB = `<script type="application/ld+json">{"@context":"https://schema.org","@type":"MenuItem","name":"x","identifier":"${ID}","offers":{"@type":"Offer","price":"12.00","priceCurrency":"USD"}}</script>`;
const CASES = [
  // [name, html, 'accept' | 'refuse']
  ['plain anchor', `<div data-sq-item="${ID}">$12.00</div>`, 'accept'],
  ['single-quoted anchor', `<div data-sq-item='${ID}'>$12.00</div>`, 'accept'],
  ['unquoted anchor', `<div data-sq-item=${ID}>$12.00</div>`, 'accept'],
  ['upper-case attribute name', `<DIV DATA-SQ-ITEM="${ID}">$12.00</DIV>`, 'accept'],
  ['whitespace around the price', `<div data-sq-item="${ID}">\n  $1,000.00 \n</div>`, 'accept'],
  ['">" inside another quoted value', `<div title="a>b" data-sq-item="${ID}">$12.00</div>`, 'accept'],
  ['anchor text inside title=', `<div title='data-sq-item="${ID}"'>$12.00</div>`, 'accept'],
  ['anchor text in body text', `<p>data-sq-item="${ID}">$12.00</p>`, 'accept'],
  ['a whole row inside an attribute', `<article title='<div data-sq-item="${ID}">$12.00</div>'></article>`, 'accept'],
  ['no whitespace between attributes', `<div class="x"data-sq-item="${ID}">$12.00</div>`, 'accept'],
  ['"/" between attributes', `<div/data-sq-item="${ID}"/>$12.00</div>`, 'accept'],
  ['anchor in a comment (prose)', `<!-- data-sq-item="${ID}" -->`, 'accept'],
  ['comment short forms', `<!--><div data-sq-item="${ID}">$12.00</div><!--->`, 'accept'],
  ['bogus comment', `<!x data-sq-item="${ID}"><div data-sq-item="${ID2}">$9.00</div>`, 'accept'],
  ['live ld+json', LDB, 'accept'],
  ['ld+json with "<!--" in a string', `<script type="application/ld+json">{"d":"<!-- x"}</script>`, 'accept'],
  ['two blocks and a non-ld script', `${LDB}<script>var a = 1 < 2;</script>${LDB}`, 'accept'],
  ['duplicated anchor', `<div data-sq-item="${ID}" data-sq-item="${ID2}">$12.00</div>`, 'refuse'],
  ['trailing digits', `<div data-sq-item="${ID}">$12.009</div>`, 'refuse'],
  ['child element', `<div data-sq-item="${ID}"><b>$12.00</b></div>`, 'refuse'],
  ['text after a child', `<div data-sq-item="${ID}">$12.00<b>!</b></div>`, 'refuse'],
  ['void element', `<input data-sq-item="${ID}" value="$12.00">`, 'refuse'],
  ['unquoted value swallows "/"', `<div data-sq-item=${ID}/>$12.00</div>`, 'refuse'],
  ['character reference in the price', `<div data-sq-item="${ID}">&#36;12.00</div>`, 'refuse'],
  ['anchored row in a comment', `<!-- <div data-sq-item="${ID}">$12.00</div> -->`, 'refuse'],
  ['anchored row in <template>', `<template><div data-sq-item="${ID}">$12.00</div></template>`, 'refuse'],
  ['anchored row in <noscript>', `<noscript><div data-sq-item="${ID}">$12.00</div></noscript>`, 'refuse'],
  ['anchored row in <textarea>', `<textarea><div data-sq-item="${ID}">$12.00</div></textarea>`, 'refuse'],
  ['anchored row in a script', `<script type="text/x-tmpl"><div data-sq-item="${ID}">$12.00</div></script>`, 'refuse'],
  ['script escape: "<!--<script>" keeps the row inside', `<script><!--<script></script><div data-sq-item="${ID}">$12.00</div>--></script>`, 'refuse'],
  ['ld+json inside an attribute', `<div title='${LDB}'></div>`, 'refuse'],
  ['ld+json body with "<!--<script>"', `<script type="application/ld+json">{"d":"<!--<script>"}</script><p>x</p></script>`, 'refuse'],
  ['ld+json in a comment', `<!--${LDB}-->`, 'refuse'],
  // audit 2026-12-05
  ['script escape: "<!-->" ends it, the row after is live (E01)', `<script><!--<!--><script></script><div data-sq-item="${ID}">$12.00</div>`, 'accept'],
  ['script double escape: "<!-->" ends it (E01)', `<script><!--<script><!--></script><div data-sq-item="${ID}">$12.00</div>`, 'accept'],
  ['a row hidden from the nested scan by a quote (E01)', `<script><a title='<!--<!--><script></script><div data-sq-item="${ID}">$12.00</div>'></script>`, 'accept'],
  ['type padded with &Tab; / &NewLine; (E02)', LDB.replace('application/ld+json', '&NewLine;application/ld+json&Tab;'), 'accept'],
  ['type with &PLUS; (E02)', LDB.replace('application/ld+json', 'application/ld&PLUS;json'), 'refuse'],
  ['type padded with &nbsp; (E02)', LDB.replace('application/ld+json', '&nbsp;application/ld+json'), 'refuse'],
];
for (const [name, html, want] of CASES) {
  test(`adversarial: ${name} — pricelock ${want}s, and never disagrees with parse5`, () => {
    assert.equal(accepts(html) ? 'accept' : 'refuse', want);
    assert.equal(compare(html), null);
  });
}

// ── the comparator can fail ───────────────────────────────────────────────────
// The v1.8.0 visible extractor, verbatim in its matching rule. It must disagree with parse5
// on the P01 case; if this test ever passes the comparison, the comparison is blind.
function v180VisiblePrices(html) {
  const re = /data-sq-item="([A-Z0-9]{20,})"[^>]*>\s*\$([0-9]{1,3}(?:,[0-9]{3})+\.[0-9]{2}|[0-9]+\.[0-9]{2})/g;
  const out = [];
  let m;
  while ((m = re.exec(html))) out.push({ id: m[1], price: m[2].replace(/,/g, '') });
  return out;
}
test('negative control: the comparator reports the v1.8.0 extractor on the P01 cases', () => {
  for (const html of [
    `<div title='data-sq-item="${ID}"'>$12.00</div>`,
    `<div data-sq-item="${ID}">$12.009</div>`,
    `<div data-sq-item='${ID}'>$12.00</div>`,
  ]) assert.notEqual(compare(html, v180VisiblePrices), null, html);
});

// ── every short script body (audit 2026-12-05, E01) ──────────────────────────
// The cases above are a list, and a list only holds what someone thought of: v1.9.0 passed
// all of them and still lost track of a script that contained "<!--<!-->". So this part does
// not sample. It builds EVERY script body of up to DEPTH tokens from the alphabet below and
// compares the start tags pricelock's reader finds (offset + name) with the ones parse5's
// tokenizer emits, switching it to script data after a <script> start tag as the tree
// builder does. A body pricelock refuses to read is skipped (stricter is allowed).
// DEPTH 6 is about 600,000 bodies; PRICELOCK_ENUM_DEPTH=7 checks about 5.4 million.
const TOKENS = ['<!--', '-->', '<script>', '</script>', '>', '-', '!', '<', '<p>'];
const DEPTH = Number(process.env.PRICELOCK_ENUM_DEPTH || 6);
function parse5StartTags(html) {
  const tags = [], no = () => {};
  const tok = new Tokenizer({ sourceCodeLocationInfo: true }, {
    onComment: no, onDoctype: no, onEndTag: no, onEof: no, onCharacter: no, onNullCharacter: no, onWhitespaceCharacter: no, onParseError: no,
    onStartTag(t) {
      tags.push(`${t.location.startOffset}${t.tagName}`);
      tok.lastStartTagName = t.tagName;
      if (t.tagName === 'script') tok.state = TokenizerMode.SCRIPT_DATA;
    },
  });
  tok.write(html, true);
  return tags.join(' ');
}
const pricelockStartTags = html => scanHtml(html).tags.map(t => `${t.start}${t.name}`).join(' ');
// Returns { compared, disagreements: [first few bodies] } for a reader of start tags.
function enumerate(read, depth) {
  const out = { compared: 0, disagreements: [] };
  (function go(s, d) {
    if (d > 0) {
      let mine = null;
      try { mine = read(s); } catch { /* refused */ }
      if (mine !== null) {
        out.compared++;
        if (mine !== parse5StartTags(s) && out.disagreements.length < 5) out.disagreements.push(s);
      }
    }
    if (d < depth) for (const t of TOKENS) go(s + t, d + 1);
  })('<script>', 0);
  return out;
}
test(`every script body of up to ${DEPTH} tokens: pricelock's start tags equal parse5's`, () => {
  const r = enumerate(pricelockStartTags, DEPTH);
  assert.ok(r.compared > 50000, `compared ${r.compared}`);
  assert.deepEqual(r.disagreements, []);
});
test('negative control: the enumeration reports a reader that does not follow script escapes', () => {
  // Ends a script at the first "</script" — right in the data state, wrong inside "<!--<script>".
  const naive = html => {
    const out = [], re = /<([a-z]+)>/gi;
    let m;
    while ((m = re.exec(html))) {
      out.push(`${m.index}${m[1].toLowerCase()}`);
      if (m[1].toLowerCase() === 'script') { const e = html.toLowerCase().indexOf('</script', re.lastIndex); if (e < 0) break; re.lastIndex = e; }
    }
    return out.join(' ');
  };
  assert.notEqual(enumerate(naive, 4).disagreements.length, 0);
});

