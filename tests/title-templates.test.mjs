/**
 * Bundles tests/title-templates.entry.ts (FUN-04 / SEC-03: the title tool's
 * browser-only templates) and runs it with node:test.
 */
import { runBundledTest } from './lib/run-bundled.mjs';

process.exit(await runBundledTest('title-templates.entry.ts'));
