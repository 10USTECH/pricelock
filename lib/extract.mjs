// lib/extract.mjs — the read-only extractors behind test/parity.test.js.
//
// They pull every ANCHORED price off a page: the visible node (data-sq-item="<id>") and the
// JSON-LD MenuItem ("identifier": "<id>"). They read; they never write. Kept out of the
// test file so the extractors themselves can be regression-tested.

// Visible: every element whose start tag carries a data-sq-item ATTRIBUTE (read by
// lib/html.mjs, the reader the baker uses too — never a pattern over the page text, so the
// text of another attribute's value is not an anchor; audit 2026-11-29 P01). Its whole text
// must be one price: "$" + amount, whitespace around it allowed, then the element's own end
// tag (P05: "$12.009" was read as 12.00). Anything else on an anchored element is refused,
// not skipped: a duplicated anchor, a value that is not a catalog id, child markup, extra
// text. A grouped price ($1,000.00) is read without its separators, so it compares equal to
// the snapshot's 1000.00.
const PRICE_TEXT = /^[\t\n\f\r ]*\$([0-9]{1,3}(?:,[0-9]{3})+\.[0-9]{2}|[0-9]+\.[0-9]{2})[\t\n\f\r ]*$/;
export function visiblePrices(html) {
  const scan = scanHtml(html);
  refuseInertAnchors(html, scan);
  const out = [];
  for (const t of scan.tags) {
    if (!hasAttr(t, 'data-sq-item')) continue;
    const id = attr(t, 'data-sq-item');                        // throws on a duplicated anchor
    // A price inside <template> is not published; counting it would let an inert copy of
    // the menu satisfy the check (audit 2026-11-14, F5).
    if (t.inTemplate) throw new Error(`visible price node for ${id} is inside <template> — a browser does not render it`);
    if (!ID_RE.test(id)) throw new Error(`data-sq-item ${JSON.stringify(id).slice(0, 60)} on <${t.name}> at offset ${t.start} is not a catalog id`);
    const text = ownText(html, t);
    const m = text === null ? null : PRICE_TEXT.exec(text);
    if (!m) {
      const shown = text === null ? 'markup other than text' : JSON.stringify(text.slice(0, 40));
      throw new Error(`visible node for ${id} is not exactly a price — its whole text must be "$N.NN" (got ${shown})`);
    }
    out.push({ id, price: m[1].replace(/,/g, '') });
  }
  return out;
}

// A comment or a raw-text body (a non-ld+json <script>, <noscript>, <textarea>, …) is text to
// a browser. If it holds an anchored element it is a menu row someone meant to publish and
// did not: refused, as before (F5). The body is read with the same tag reader.
// Nested inert text (a comment inside a script body, …) is read the same way, a few levels deep.
function refuseInertAnchors(html, scan, kind = null, depth = 0) {
  for (const r of scan.inert) {
    if (r.tag && r.tag.name === 'script' && scriptTypeOf(r.tag) === 'application/ld+json') continue;
    const where = kind || r.kind;
    const body = r.tag ? html.slice(r.start, r.end) : html.slice(r.start + 4, r.end);   // a comment: past "<!--"
    let inner;
    // Script bodies are full of "a<b" that is not a tag; a body this reader cannot finish
    // reading — or nesting deeper than it looks — is judged by the one thing that matters
    // here: does it mention the anchor.
    try { if (depth >= 4) throw new Error('too deep'); inner = scanHtml(body); }
    catch { if (/data-sq-item/i.test(body)) throw new Error(`an anchor (data-sq-item) is inside ${where} — a browser does not render it`); continue; }
    for (const t of inner.tags) {
      const a = t.attrs.find(x => x.name === 'data-sq-item');
      if (a && ID_RE.test(a.value)) throw new Error(`visible price node for ${a.value} is inside ${where} — a browser does not render it`);
    }
    refuseInertAnchors(body, inner, where, depth + 1);
  }
}

// JSON-LD: every MenuItem that carries an id-shaped "identifier", with ITS offer's price and
// currency, read by PARSING each ld+json block (lib/jsonld.mjs) — so key order, escaped keys
// and nesting cannot pair one item's id with another item's price. A block with a duplicate
// key throws (a parser would keep the last value; which one a crawler reads is not the one a
// pattern reads). An identified item whose offer is not a single Offer with a "price" string
// is returned with price: null, so the parity check fails on it instead of skipping it.
import { parseStrict, objects, hasType, singleOffer, ldBlocks, assertPlainSchemaOrg, scriptTypeOf } from './jsonld.mjs';
import { scanHtml, attr, hasAttr, ownText } from './html.mjs';

const ID_RE = /^[A-Z0-9]{20,}$/;
export function jsonLdPrices(html) {
  const out = [];
  for (const b of ldBlocks(html)) {                            // throws on a block the tag reader does not confirm
    if (b.inert) throw new Error(`an ld+json block is inside ${b.inert} — a browser does not render it`);
    let tree;
    try { tree = parseStrict(b.text); }
    catch (e) { throw new Error(`a JSON-LD block is not valid JSON: ${e.message}`); }   // never skipped (R2)
    try { assertPlainSchemaOrg(tree); }
    catch (e) { throw new Error(`a JSON-LD block is outside the supported vocabulary: ${e.message}`); }
    for (const { node } of objects(tree)) {
      if (!hasType(node, 'MenuItem')) continue;
      const idNode = node.get('identifier');
      if (!idNode || idNode.kind !== 'string' || !ID_RE.test(idNode.value)) continue;
      const off = singleOffer(node);
      out.push({
        id: idNode.value,
        price: off.price ? off.price.value : null,
        currency: off.currency && off.currency.kind === 'string' ? off.currency.value : null,
      });
    }
  }
  return out;
}
