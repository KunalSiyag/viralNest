/**
 * FUN-04 / SEC-03: the Pinterest SEO title tool fills fixed templates in the
 * browser. No AI, no Gemini key field and no server call (/api/generate-seo
 * is gone).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { TEMPLATE_CATEGORIES, TITLES_PER_SET, pinTemplates, titleSetCount } from '../src/lib/pin-seo-templates';

const ROOT = process.cwd();
const read = (file: string) => fs.readFileSync(path.join(ROOT, file), 'utf8');

describe('FUN-04 pin title templates', () => {
  it('puts the keyword into every title and description', () => {
    for (const category of TEMPLATE_CATEGORIES) {
      const { titles, descriptions, hashtags } = pinTemplates('  boho   living room ', category);
      assert.equal(titles.length, TITLES_PER_SET, category);
      assert.ok(titles.every((t) => t.includes('Boho Living Room')), `${category}: ${titles.join(' | ')}`);
      assert.ok(descriptions.length > 0);
      assert.ok(descriptions.every((d) => /boho living room/i.test(d)), category);
      assert.equal(hashtags[0], '#boholivingroom');
    }
  });

  it('returns nothing for an empty keyword and treats an unknown category as General', () => {
    assert.deepEqual(pinTemplates('   ', 'General'), { titles: [], descriptions: [], hashtags: [] });
    assert.deepEqual(pinTemplates('tea', 'Not a category'), pinTemplates('tea', 'General'));
    assert.equal(titleSetCount('Not a category'), titleSetCount('General'));
  });

  it('moves on to other titles each time it is asked', () => {
    for (const category of TEMPLATE_CATEGORIES) {
      const sets = titleSetCount(category);
      assert.ok(sets > 1, `${category} has more titles than one set`);
      const seen = new Set<string>();
      for (let set = 0; set < sets; set++) {
        const { titles } = pinTemplates('tea', category, set);
        assert.equal(new Set(titles).size, titles.length, `${category} set ${set} repeats a title`);
        if (set > 0) assert.notDeepEqual(titles, pinTemplates('tea', category, set - 1).titles);
        titles.forEach((t) => seen.add(t));
      }
      assert.ok(seen.size > TITLES_PER_SET, category);
    }
  });

  it('makes at most 8 lowercase hashtags without spaces or repeats', () => {
    const { hashtags } = pinTemplates('Café Décor ideas for the Home', 'Home & DIY');
    assert.ok(hashtags.length > 0 && hashtags.length <= 8);
    assert.equal(new Set(hashtags).size, hashtags.length);
    for (const h of hashtags) assert.match(h, /^#[\p{Ll}\p{N}]+$/u);
    assert.equal(hashtags[0], '#cafédécorideasforthehome');
  });
});

describe('SEC-03 no AI and no server call', () => {
  it('has no AI claim, Gemini key field or request in the tool', () => {
    const component = read('src/components/TitleGenerator.tsx');
    assert.doesNotMatch(component, /gemini|api[ _-]?key|\bAI\b/i);
    assert.doesNotMatch(component, /\bfetch\(|XMLHttpRequest|generate-seo/);
    assert.equal(fs.existsSync(path.join(ROOT, 'src/pages/api/generate-seo.ts')), false);
  });

  it('keeps the page out of the index and out of the sitemap list', () => {
    const page = read('src/pages/pinterest-seo-title-generator.astro');
    assert.match(page, /^\s*noindex\b/m);
    assert.doesNotMatch(page, /gemini|ai-powered|\bAI (?:writes|generates|creates)/i);
    assert.doesNotMatch(read('src/lib/seo.ts'), /pinterest-seo-title-generator/);
  });
});
