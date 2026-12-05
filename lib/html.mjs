// lib/html.mjs — the one start-tag reader both gates use (WO_20261129a, P01).
//
// Before v1.9.0 both bake-prices and check-parity found an anchor by a pattern over the raw
// page text, so `title='data-sq-item="…"'` — text inside ANOTHER attribute's value — counted
// as an anchor. A browser's DOM has no such attribute. This module reads markup the way the
// HTML tokenizer does, as far as the anchors need:
//
//   - a start tag is `<` + an ASCII letter; its attributes are read with their quoting
//     ("…", '…' or unquoted), names lower-cased (DATA-SQ-ITEM is data-sq-item);
//   - comments (`<!--…-->`, incl. the `<!-->` / `<!--->` short forms), bogus comments
//     (`<!…>`, `<?…>`, `</…>` not followed by a letter) and end tags are skipped;
//   - the bodies of script, style, textarea, title, xmp, iframe, noembed, noframes, noscript
//     and plaintext are TEXT, not markup — script with its escape states, so inside
//     `<!--<script>` a `</script>` does not end the outer script;
//   - <template> content is tokenized but marked: it is not rendered.
//
// A duplicated attribute is recorded, and `attr()` REFUSES to read one (a browser keeps the
// first; pricelock will not pick for you). Exception: `attr(tag, name, { first: true })`, for
// the one place a first-wins reading is the documented rule (a <script>'s `type`).
//
// What it does NOT model: tree construction. Foreign content (inline <svg>/<math>, where
// <style> and <title> are NOT raw text) and parser-inserted or adoption-agency moves are not
// reproduced. GUARANTEES.md lists this; differential/parse5.mjs compares this reader with a
// full HTML parser (parse5, dev-only) on every fixture and the adversarial cases.
//
// No dependency. Every function either returns what it read or throws.

const isWs = c => c === '\t' || c === '\n' || c === '\f' || c === '\r' || c === ' ';
const isAlpha = c => (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z');

const RAWTEXT = new Set(['style', 'xmp', 'iframe', 'noembed', 'noframes', 'noscript']);
const RCDATA = new Set(['textarea', 'title']);
export const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr']);

// Read the tag that starts at html[at] === '<' (a start tag, or an end tag when html[at+1]
// is '/'). Returns { name, start, end, endTag, attrs: [{ name, value, start, end }], dupes }.
// `end` is the index just after the closing '>'. Throws if the page ends inside the tag.
export function readTag(html, at) {
  const n = html.length;
  const endTag = html[at + 1] === '/';
  let i = at + (endTag ? 2 : 1);
  const ns = i;
  while (i < n && !isWs(html[i]) && html[i] !== '/' && html[i] !== '>') i++;
  const name = html.slice(ns, i).toLowerCase();
  const attrs = [];
  const seen = new Set(), dupes = new Set();
  for (;;) {
    while (i < n && (isWs(html[i]) || html[i] === '/')) i++;           // before attribute name
    if (i >= n) throw new Error(`the page ends inside the <${endTag ? '/' : ''}${name}> tag at offset ${at}`);
    if (html[i] === '>') { i++; break; }
    const as = i;
    i++;                                                                // a leading '=' is part of the name
    while (i < n && !isWs(html[i]) && html[i] !== '/' && html[i] !== '>' && html[i] !== '=') i++;
    const aname = html.slice(as, i).toLowerCase();
    let j = i;
    while (j < n && isWs(html[j])) j++;                                 // after attribute name
    let value = '';
    if (html[j] === '=') {
      i = j + 1;
      while (i < n && isWs(html[i])) i++;                               // before attribute value
      const q = html[i];
      if (q === '"' || q === "'") {
        const close = html.indexOf(q, i + 1);
        if (close < 0) throw new Error(`the page ends inside a quoted value of <${name} ${aname}=…> at offset ${as}`);
        value = html.slice(i + 1, close);
        i = close + 1;
      } else if (q !== '>') {
        const vs = i;
        while (i < n && !isWs(html[i]) && html[i] !== '>') i++;
        value = html.slice(vs, i);
      }
    }
    if (seen.has(aname)) dupes.add(aname); else seen.add(aname);
    attrs.push({ name: aname, value, start: as, end: i });
  }
  return { name, start: at, end: i, endTag, attrs, dupes };
}

export function hasAttr(tag, name) { return tag.attrs.some(a => a.name === name); }

// The value of attribute `name`, or null. A duplicated attribute is refused unless `first`.
export function attr(tag, name, { first = false } = {}) {
  if (!first && tag.dupes.has(name)) {
    throw new Error(`<${tag.name}> at offset ${tag.start} carries the attribute ${name} more than once — a browser keeps the first; refusing to pick one`);
  }
  const a = tag.attrs.find(x => x.name === name);
  return a ? a.value : null;
}

// The first appropriate end tag `</name` + (whitespace | / | >) at or after `from`.
function rawEnd(html, name, from) {
  const re = new RegExp(`</${name}(?=[\\t\\n\\f\\r />])`, 'gi');
  re.lastIndex = from;
  const m = re.exec(html);
  return m ? m.index : -1;
}

// Where a <script>'s body ends, following the tokenizer's script-data escape states:
// data --"<!--"--> escaped --"<script"--> double-escaped --"</script"--> escaped --"-->"--> data.
// "-->" is "--" then ">", so it can overlap a "<!--": in EVERY state "<!-->" and "<!--->" end
// (or never start) an escape. After a "<!--" the search therefore resumes two characters in,
// at its dashes, instead of after it (audit 2026-12-05, E01).
function scriptEnd(html, from) {
  const re = /<!--|-->|<(\/?)script(?=[\t\n\f\r />])/gi;
  re.lastIndex = from;
  let state = 'data', m;
  while ((m = re.exec(html))) {
    const tok = m[0];
    if (state === 'data') {
      if (tok === '<!--') { state = 'escaped'; re.lastIndex = m.index + 2; }    // "<!-->" closes at once
      else if (m[1] === '/') return m.index;
    } else if (state === 'escaped') {
      if (tok === '-->') state = 'data';
      else if (tok === '<!--') re.lastIndex = m.index + 2;                       // "<!-->" ends the escape here too
      else if (m[1] === '/') return m.index;
      else if (tok.toLowerCase() === '<script') state = 'double';
    } else {                                                                     // double-escaped
      if (tok === '-->') state = 'data';
      else if (tok === '<!--') re.lastIndex = m.index + 2;
      else if (m[1] === '/') state = 'escaped';
    }
  }
  return -1;
}

// One forward pass over a page. Returns:
//   tags    every start tag in markup a browser tokenizes as elements, in order, each with
//           `inTemplate` (true inside <template> content);
//   inert   spans that are NOT elements: { start, end, kind, tag? } for comments and for the
//           bodies of raw-text elements (`tag` is the element's start tag; a <script> body is
//           listed here whatever its type — callers decide what an ld+json body is);
//   inertAt(idx)  the inert span or <template> content holding idx, or null.
export function scanHtml(html) {
  const n = html.length;
  const tags = [], inert = [], templates = [];
  let depth = 0, tplStart = -1;
  let i = 0;
  while (i < n) {
    const lt = html.indexOf('<', i);
    if (lt < 0) break;
    const c1 = html[lt + 1];
    if (html.startsWith('<!--', lt)) {
      let end;
      if (html.startsWith('>', lt + 4)) end = lt + 5;
      else if (html.startsWith('->', lt + 4)) end = lt + 6;
      else { const re = /-->|--!>/g; re.lastIndex = lt + 4; const x = re.exec(html); end = x ? x.index + x[0].length : n; }
      inert.push({ start: lt, end, kind: 'an HTML comment' });
      i = end; continue;
    }
    if (c1 === '!' || c1 === '?') {                                    // doctype / bogus comment
      const gt = html.indexOf('>', lt + 2); i = gt < 0 ? n : gt + 1; continue;
    }
    if (c1 === '/') {
      if (isAlpha(html[lt + 2] || '')) {
        const t = readTag(html, lt);
        if (t.name === 'template' && depth > 0 && --depth === 0) templates.push({ start: tplStart, end: lt, kind: '<template>' });
        i = t.end; continue;
      }
      const gt = html.indexOf('>', lt + 2); i = gt < 0 ? n : gt + 1; continue;   // "</>" or a bogus comment
    }
    if (!isAlpha(c1 || '')) { i = lt + 1; continue; }                  // a bare "<" is text
    const t = readTag(html, lt);
    t.inTemplate = depth > 0;
    tags.push(t);
    i = t.end;
    if (t.name === 'template') { if (depth++ === 0) tplStart = t.end; continue; }
    let bodyEnd = -1, kind = null;
    if (t.name === 'script') { bodyEnd = scriptEnd(html, t.end); kind = 'a <script>'; }
    else if (RAWTEXT.has(t.name) || RCDATA.has(t.name)) { bodyEnd = rawEnd(html, t.name, t.end); kind = `<${t.name}>`; }
    else if (t.name === 'plaintext') { inert.push({ start: t.end, end: n, kind: '<plaintext>', tag: t }); break; }
    else continue;
    if (bodyEnd < 0) bodyEnd = n;
    inert.push({ start: t.end, end: bodyEnd, kind, tag: t });
    i = bodyEnd < n ? readTag(html, bodyEnd).end : n;
  }
  if (depth > 0) templates.push({ start: tplStart, end: n, kind: '<template>' });
  const all = [...inert, ...templates];
  return { tags, inert, inertAt: idx => all.find(r => idx >= r.start && idx < r.end) || null };
}

// The content of an element whose start tag is `tag`: the text up to the next '<', which
// must be the element's own end tag. Returns that text, or null when the element holds
// anything else (a child element, a comment, no end tag, a void element).
export function ownText(html, tag) {
  if (VOID.has(tag.name)) return null;
  const lt = html.indexOf('<', tag.end);
  if (lt < 0 || html[lt + 1] !== '/' || !isAlpha(html[lt + 2] || '')) return null;
  const close = readTag(html, lt);
  return close.name === tag.name ? html.slice(tag.end, lt) : null;
}
