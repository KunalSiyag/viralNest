/**
 * Bundles tests/api-guards.entry.ts (audit fix batch: Origin check, rate
 * limits, download proxy rules, Pinterest refusals) and runs it with node:test.
 */
import { runBundledTest } from './lib/run-bundled.mjs';

process.exit(await runBundledTest('api-guards.entry.ts'));
