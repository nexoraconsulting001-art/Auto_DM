// SITE-RULES (2026-12-15): the website's "Built to work within Instagram's rules" section on the home page, its short answer in
// the pricing FAQ, and the words the site never uses about account safety. Reach Guard's copy rule (src/modules/reach-guard/rules.js)
// applies to the website too: never "safe", "ban-proof", "guaranteed" or "shadowban"; say "lowers the risk" or "built to follow".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const site = (p) => fs.readFileSync(path.join(repoRoot, 'site', p), 'utf8');
const pageFiles = fs.readdirSync(path.join(repoRoot, 'site/pages')).filter((f) => f.endsWith('.html'));

test('the home page has the Instagram rules section, with its six points, footnote and link', () => {
  const home = site('pages/index.html');
  const section = /<section[^>]*id="rules"[^>]*>([\s\S]*?)<\/section>/.exec(home)?.[1];
  assert.ok(section, 'the section is on the home page');
  assert.match(section, /Built to work within Instagram's rules/);
  assert.match(section, /<h2>Grows your sales, not your risk\.<\/h2>/);
  const points = [...section.matchAll(/<h3>([^<]+)<\/h3>/g)].map((m) => m[1]);
  assert.deepEqual(points, ['Official Instagram API', 'Replies only when a buyer asks', 'Respects the 24-hour window', 'Natural pacing', 'Reach Guard', 'No spam lines']);
  assert.match(section, /class="footnote">Bhava lowers the risk of restrictions but can't control Instagram's decisions\./);
  assert.match(section, /href="\/safety"/);
  assert.doesNotMatch(section, /approved/i, 'Meta App Review has not passed yet, so the login is official, not "approved"');
});

test('the pricing FAQ answers whether automation puts the account at risk', () => {
  const pricing = site('pages/pricing.html');
  assert.match(pricing, /<details><summary>Will automation put my Instagram account at risk\?<\/summary><p>[^<]*lowers the risk/);
});

test('no page and no page description uses the words Reach Guard never uses', () => {
  const banned = /\b(?:safe|safely|guaranteed?|guarantees|ban-?proof|shadow-?bann?\w*)\b/i;
  for (const file of pageFiles) {
    const found = banned.exec(site(`pages/${file}`));
    assert.equal(found, null, `${file}: "${found?.[0]}"`);
  }
  const descriptions = [...site('build.mjs').matchAll(/(?:title|description): '([^']*)'/g)].map((m) => m[1]);
  assert.ok(descriptions.length >= 18, 'every page has a title and a description');
  for (const text of descriptions) assert.doesNotMatch(text, banned, text);
});

test('the sample DM on the home page carries no Bhava line', () => {
  const thread = /<div class="thread">([\s\S]*?)<\/div>\s*<\/div>/.exec(site('pages/index.html'))?.[1] ?? '';
  assert.ok(thread, 'the sample DM is on the page');
  assert.doesNotMatch(thread, /Bhava/);
});
