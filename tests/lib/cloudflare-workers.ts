/**
 * Stand-in for the `cloudflare:workers` module in bundled tests
 * (tests/lib/run-bundled.mjs): an empty, mutable Worker env.
 */
export const env: Record<string, unknown> = {};
