/**
 * Worker runtime types for src/worker.ts, `cloudflare:workers` and the
 * Cloudflare adapter's handler (which names the global `Env` and
 * `ExecutionContext`). Bindings mirror wrangler.jsonc; the rate limiters and
 * secrets are read by name (src/lib/api-guard.ts, src/lib/mcp/rate-limit.ts).
 */
type ExecutionContext = import('@cloudflare/workers-types').ExecutionContext;

interface Env {
  ASSETS: import('@cloudflare/workers-types').Fetcher;
  SESSION: import('@cloudflare/workers-types').KVNamespace;
  TAKEDOWNS: import('@cloudflare/workers-types').KVNamespace;
  [binding: string]: unknown;
}

declare module 'cloudflare:workers' {
  export const env: Env;
}
