/**
 * Bundles tests/legal.entry.ts (no placeholder on the legal pages) and runs
 * it with node:test.
 */
import { runBundledTest } from './lib/run-bundled.mjs';

process.exit(await runBundledTest('legal.entry.ts'));
