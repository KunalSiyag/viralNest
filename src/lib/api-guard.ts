/**
 * Guards for the website's public API routes (/api/extract, /api/download):
 * exact site-origin checks, the same-site rule for inline media, and per-IP
 * Workers Rate Limiting bindings (wrangler.jsonc `ratelimits`, same pattern
 * as /mcp in src/lib/mcp/rate-limit.ts).
 */
import { RETRY_AFTER_SECONDS, allow, clientKey } from './mcp/rate-limit';

export { RETRY_AFTER_SECONDS };

/** Production host of the site. */
export const SITE_HOSTNAME = 'pintdownload.app';
/** Local development hosts (astro dev, wrangler dev). */
const LOCAL_HOSTNAMES = ['localhost', '127.0.0.1'];
/** Version and alias preview URLs of this Worker (wrangler.jsonc `preview_urls`). */
const PREVIEW_HOSTNAME = /^(?:[a-z0-9-]+-)?pintdownload\.dazzbuilds\.workers\.dev$/;

/** Per-IP limit on POST /api/extract (wrangler.jsonc ratelimits). */
export const EXTRACT_LIMITER = 'API_EXTRACT_LIMITER';
/** Per-IP limit on GET /api/download (wrangler.jsonc ratelimits). */
export const DOWNLOAD_LIMITER = 'API_DOWNLOAD_LIMITER';

function parseUrl(value: string | null): URL | null {
  if (!value) return null;
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

/**
 * True for a URL on one of the site's own origins. The hostname must match
 * exactly: a substring test let https://pintdownload.app.evil.example through.
 */
export function isSiteUrl(value: string | null): boolean {
  const url = parseUrl(value);
  if (!url) return false;
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (LOCAL_HOSTNAMES.includes(host)) return url.protocol === 'http:' || url.protocol === 'https:';
  return url.protocol === 'https:' && (host === SITE_HOSTNAME || PREVIEW_HOSTNAME.test(host));
}

/**
 * True when the request comes from one of the site's own pages. Browsers send
 * Origin on every POST, so the Origin decides when present ("null" fails);
 * without it the Referer must be on the site. Neither header: false.
 */
export function isSiteRequest(request: Request): boolean {
  const origin = request.headers.get('origin');
  if (origin !== null) return isSiteUrl(origin);
  return isSiteUrl(request.headers.get('referer'));
}

/**
 * True when media may be shown inline: the browser reports a request from the
 * site itself (Sec-Fetch-Site same-origin / same-site) or straight from the
 * user (none). Browsers without Fetch Metadata fall back to the Referer; a
 * request with neither header (an app, curl) cannot embed media in a page.
 */
export function isSameSiteRequest(request: Request): boolean {
  const site = request.headers.get('sec-fetch-site');
  if (site) return site === 'same-origin' || site === 'same-site' || site === 'none';
  const referer = request.headers.get('referer');
  return !referer || isSiteUrl(referer);
}

/** Bindings and secrets the adapter puts on locals.runtime.env (empty in tests and astro dev). */
export function runtimeEnv(locals: unknown): Record<string, unknown> {
  return ((locals as { runtime?: { env?: Record<string, unknown> } } | undefined)?.runtime?.env ?? {}) as Record<string, unknown>;
}

/** True while the caller's IP (IPv6: its /48) is under the binding's limit. A missing binding allows. */
export function underRateLimit(env: Record<string, unknown>, binding: string, request: Request): Promise<boolean> {
  return allow(env[binding], binding, clientKey(request), 'api');
}
