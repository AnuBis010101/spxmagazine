/* Turn authored newlines inside <p> into real HTML structure.
 *
 * X renders article text with `white-space: pre-wrap`, so every newline the
 * author typed is a visible break. Our prose renders with `white-space:
 * normal` (src/app/globals.css, .prose-magazine), where those same newlines
 * collapse to single spaces -- so paragraphs the author separated by a blank
 * line arrive merged into one wall of text. The scrapes stored X's newlines
 * verbatim, which is right for an archive but wrong for rendering.
 *
 * So convert breaks to markup at the point where the body is written:
 *   blank line  -> a new <p>
 *   lone newline -> <br />
 *
 * The one trap: a newline can sit *inside* an inline element. In
 * davita-pay-them-off-clinic the author typed a break before closing a
 * <strong>, and in spx6900-tyranny-of-measurement a whole blank line sits
 * inside one. Splitting the <p> there would emit `<strong></p><p>`, i.e.
 * crossed tags. So paragraph splits only happen at inline depth 0; a blank
 * line deeper than that becomes <br /><br />, which reads the same and keeps
 * the tree well-formed.
 *
 * This moves no prose -- only structure. assertSameProse() below is the proof,
 * and the callers run it on every body they touch.
 */

// Elements that never open a scope, so they must not move the depth counter.
const VOID = new Set(['br', 'img', 'hr', 'source', 'input', 'wbr', 'col']);

/* Split a <p>'s inner HTML on runs of newlines, recording the inline nesting
 * depth at each break so the caller knows whether it may split the paragraph. */
function splitOnBreaks(inner) {
  const pieces = [];
  const seps = [];
  let buf = '';
  let depth = 0;
  let i = 0;

  while (i < inner.length) {
    const c = inner[i];

    if (c === '<') {
      const end = inner.indexOf('>', i);
      if (end === -1) { buf += inner.slice(i); break; } // stray '<', keep as text
      const tag = inner.slice(i, end + 1);
      const m = /^<(\/?)\s*([a-z0-9]+)/i.exec(tag);
      if (m && !VOID.has(m[2].toLowerCase()) && !/\/\s*>$/.test(tag)) {
        if (m[1] === '/') depth -= 1;
        else depth += 1;
      }
      buf += tag;
      i = end + 1;
      continue;
    }

    if (c === '\n') {
      // Consume the whole run of newlines plus any spaces/tabs padding it;
      // whitespace touching a line break is never meaningful.
      let j = i;
      let newlines = 0;
      while (j < inner.length && (inner[j] === '\n' || inner[j] === ' ' || inner[j] === '\t')) {
        if (inner[j] === '\n') newlines += 1;
        j += 1;
      }
      pieces.push(buf);
      buf = '';
      seps.push({ newlines, depth });
      i = j;
      continue;
    }

    buf += c;
    i += 1;
  }

  pieces.push(buf);
  return { pieces, seps };
}

/* Rebuild one <p>'s inner HTML as one or more <p> elements. */
function rebuildParagraph(inner) {
  const { pieces, seps } = splitOnBreaks(inner);

  // Every piece is bounded by a break or by the ends of the paragraph, so
  // trimming both edges of each one is always safe.
  const parts = pieces.map((p) => p.replace(/^[ \t]+|[ \t]+$/g, ''));

  // A break at the very start or end is padding, not structure.
  while (parts.length > 1 && parts[parts.length - 1] === '') { parts.pop(); seps.pop(); }
  while (parts.length > 1 && parts[0] === '') { parts.shift(); seps.shift(); }

  const paragraphs = [];
  let cur = [parts[0]];
  seps.forEach((sep, k) => {
    const next = parts[k + 1];
    if (sep.newlines >= 2 && sep.depth === 0) {
      paragraphs.push(cur);
      cur = [next];
    } else {
      cur.push(sep.newlines >= 2 ? '<br /><br />' : '<br />', next);
    }
  });
  paragraphs.push(cur);

  return paragraphs
    .map((a) => a.join('').trim())
    // Drop anything that ended up with neither text nor media.
    .filter((s) => s.replace(/<[^>]+>/g, '').trim() || /<(img|video|br)\b/i.test(s))
    .map((s) => `<p>${s}</p>`);
}

/** Rewrite every <p> in a body. Idempotent: a body with no newlines inside a
 *  <p> comes back byte-identical. */
export function structureNewlines(body) {
  return (body || '').replace(/<p>([\s\S]*?)<\/p>/g, (whole, inner) =>
    (inner.includes('\n') ? rebuildParagraph(inner).join('') : whole)
  );
}

/** Reduce HTML to its prose, the way the browser would read it: breaks and
 *  block ends become newlines, tags vanish, entities resolve, blank and
 *  padded lines normalise. Two bodies that differ only in structure give the
 *  same string. */
export function prose(html) {
  return (html || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|h1|h2|h3|h4|li|blockquote|figcaption|figure|ol|ul|div)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .split('&nbsp;').join(' ')
    .split('&amp;').join('&')
    .split('&lt;').join('<')
    .split('&gt;').join('>')
    .split('&quot;').join('"')
    .split('\n')
    .map((l) => l.replace(/[ \t ]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n');
}

/** Throw unless `after` says exactly what `before` said. */
export function assertSameProse(before, after, label) {
  const a = prose(before);
  const b = prose(after);
  if (a !== b) {
    let i = 0;
    while (i < a.length && i < b.length && a[i] === b[i]) i += 1;
    throw new Error(
      `${label}: the transform changed the prose at offset ${i}\n` +
      `  before: ${JSON.stringify(a.slice(Math.max(0, i - 60), i + 60))}\n` +
      `  after:  ${JSON.stringify(b.slice(Math.max(0, i - 60), i + 60))}`
    );
  }
}

/** Throw unless every non-void tag in `html` is closed in the right order. */
export function assertBalanced(html, label) {
  const stack = [];
  for (const m of (html || '').matchAll(/<(\/?)\s*([a-z0-9]+)([^>]*?)>/gi)) {
    const name = m[2].toLowerCase();
    if (VOID.has(name) || /\/\s*$/.test(m[3])) continue;
    if (m[1] === '/') {
      const open = stack.pop();
      if (open !== name) throw new Error(`${label}: </${name}> closes <${open || 'nothing'}>`);
    } else {
      stack.push(name);
    }
  }
  if (stack.length) throw new Error(`${label}: unclosed <${stack.join('>, <')}>`);
}
