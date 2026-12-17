/**
 * Bundles tests/takedowns.entry.ts (LEGAL-01: blocked pins from Workers KV)
 * and runs it with node:test.
 */
import { runBundledTest } from './lib/run-bundled.mjs';

process.exit(await runBundledTest('takedowns.entry.ts'));
