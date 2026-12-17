/**
 * Bundles tests/widgets.entry.ts (FUN-01 part 2: the widgets.pinterest.com
 * pidget fallback for boards and profiles) with the `workerd` condition (it
 * also calls the MCP list tools) and runs it with node:test.
 */
import { runBundledTest } from './lib/run-bundled.mjs';

process.exit(await runBundledTest('widgets.entry.ts', { conditions: ['workerd', 'worker'] }));
