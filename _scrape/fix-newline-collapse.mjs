/* One-time repair: articles scraped before the newline problem was understood
 * stored X's authored line breaks as raw newlines inside <p>. Our prose
 * renders with `white-space: normal`, so those breaks collapse and the
 * paragraphs render merged. See _scrape/lib/structure-newlines.mjs for the
 * transform and why paragraph splits are depth-limited.
 *
 * Idempotent: a second run finds nothing to do. Run with --dry first.
 *
 *   node _scrape/fix-newline-collapse.mjs --dry
 *   node _scrape/fix-newline-collapse.mjs
 */
import { createClient } from '@supabase/supabase-js';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import { structureNewlines, prose, assertSameProse, assertBalanced } from './lib/structure-newlines.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const DRY = process.argv.includes('--dry');
const VERBOSE = process.argv.includes('--verbose');

const env = Object.fromEntries(
  readFileSync(join(ROOT, '.env.local'), 'utf8')
    .split('\n').filter(Boolean)
    .map((l) => { const i = l.indexOf('='); return [l.slice(0, i), l.slice(i + 1)]; })
);
const supabase = createClient(env.NEXT_PUBLIC_SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);

const { data: posts, error } = await supabase
  .from('posts').select('id,slug,title,content_type,body_html').order('published_at');
if (error) { console.error(error); process.exit(1); }

const count = (s, re) => (s.match(re) || []).length;
let changed = 0;

for (const post of posts) {
  const before = post.body_html || '';
  // Every stored body should already be well-formed; if one is not, the
  // transform is not the thing to debug.
  assertBalanced(before, `${post.slug} (before)`);

  const after = structureNewlines(before);
  if (after === before) continue;

  // The transform may only add structure. Prove it moved no prose, left the
  // tree well-formed, and is a fixed point.
  assertSameProse(before, after, post.slug);
  assertBalanced(after, `${post.slug} (after)`);
  if (structureNewlines(after) !== after) throw new Error(`${post.slug}: transform is not idempotent`);
  if (/<p>\s*<\/p>/.test(after)) throw new Error(`${post.slug}: produced an empty paragraph`);
  for (const m of after.matchAll(/<(p|h2|h3|li|blockquote|figcaption)>([\s\S]*?)<\/\1>/g)) {
    if (m[2].includes('\n')) throw new Error(`${post.slug}: a newline survived inside <${m[1]}>`);
  }

  changed += 1;
  console.log(
    `\n${post.slug}  (${post.content_type})\n` +
    `  <p> ${count(before, /<p>/g)} -> ${count(after, /<p>/g)}` +
    `   <br> ${count(before, /<br \/>/g)} -> ${count(after, /<br \/>/g)}` +
    `   chars ${before.length} -> ${after.length}` +
    `   prose ${prose(before).length} chars, unchanged`
  );

  if (VERBOSE) {
    // Show only the paragraphs that actually changed.
    const olds = [...before.matchAll(/<p>[\s\S]*?<\/p>/g)].map((m) => m[0]).filter((s) => s.includes('\n'));
    for (const old of olds) {
      console.log('  ---- before ----');
      console.log('  ' + old.replace(/\n/g, '\n  '));
      console.log('  ---- after ----');
      console.log('  ' + structureNewlines(old).replace(/<\/p><p>/g, '</p>\n  <p>'));
    }
  }

  if (!DRY) {
    const { error: upErr } = await supabase
      .from('posts').update({ body_html: after }).eq('id', post.id);
    if (upErr) { console.error(`  FAILED ${post.slug}:`, upErr); process.exit(1); }
    // Read it back; a silent truncation would be worse than a failure.
    const { data: check } = await supabase
      .from('posts').select('body_html').eq('id', post.id).single();
    if (check.body_html !== after) throw new Error(`${post.slug}: stored body does not match what was sent`);
    console.log('  updated and verified');
  }
}

console.log(`\n${DRY ? 'WOULD FIX' : 'FIXED'} ${changed} of ${posts.length} posts.`);
