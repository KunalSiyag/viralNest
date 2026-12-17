/**
 * The privacy policy, the terms and /dmca state facts from src/lib/legal.ts.
 * They must not go live with a [PLACEHOLDER]: this suite fails until every
 * value is filled in, and so does a production build (assertLegalFilled).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { LEGAL, unfilledLegalFields } from '../src/lib/legal';

const ROOT = process.cwd();
const PAGES = ['src/pages/privacy-policy.astro', 'src/pages/terms-of-service.astro', 'src/pages/dmca.astro'];

describe('legal pages', () => {
  it('spots placeholders and empty values', () => {
    assert.deepEqual(unfilledLegalFields({ a: '[NAME]', b: ' ', c: 'Jane Doe', d: 'Example Ltd [UK]' }), ['a', 'b']);
  });

  it('read the operator facts from src/lib/legal.ts and stop a production build while one is missing', () => {
    for (const page of PAGES) {
      const text = fs.readFileSync(path.join(ROOT, page), 'utf8');
      assert.match(text, /^assertLegalFilled\(\);$/m, page);
      assert.doesNotMatch(text, /\[[A-Z][A-Z ,&]{3,}\]/, `${page} has a bracketed placeholder`);
    }
  });

  it('have every value in src/lib/legal.ts filled in', () => {
    assert.deepEqual(unfilledLegalFields(LEGAL), [], 'Fill in src/lib/legal.ts before these pages go live');
  });
});
