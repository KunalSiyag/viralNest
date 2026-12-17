import type { APIRoute } from 'astro';
import {
  EXTRACT_LIMITER,
  RETRY_AFTER_SECONDS,
  isSiteRequest,
  runtimeEnv,
  underRateLimit,
} from '../../lib/api-guard';
import { BLOCKED_USER_AGENTS, extractPinterest } from '../../lib/extract';
import { takedownLookup } from '../../lib/takedowns';
import type { ExtractErrorCode } from '../../lib/extract/types';

export const prerender = false;

/**
 * Machine-readable `code` sent next to the English `error` on every failure
 * (additive field, i18n plan §6 islands): the extractor's codes plus this
 * route's own. Localized pages show their catalog's text for the code
 * (src/i18n/island/<loc>.ts → api); English pages still print `error`.
 */
export type ApiExtractErrorCode =
  | Exclude<ExtractErrorCode, 'wrong_link_type'>
  | 'access_denied'
  | 'origin_denied'
  | 'rate_limited'
  | 'server_error';

/** Seconds a client should wait after upstream_unavailable (Pinterest refused even after a retry). */
export const UPSTREAM_RETRY_AFTER_SECONDS = 30;

export const RATE_LIMITED_TEXT = 'Too many requests from your network. Please wait a minute and try again.';

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

export const POST: APIRoute = async ({ request, locals }) => {
  try {
    // 1. Pinterest's own crawlers get no API (BLOCKED_USER_AGENTS)
    const ua = (request.headers.get('user-agent') || '').toLowerCase();
    if (BLOCKED_USER_AGENTS.some((bot) => ua.includes(bot))) {
      return jsonResponse({ error: 'Access denied.', code: 'access_denied' satisfies ApiExtractErrorCode }, 403);
    }

    // 2. Origin check: the site's own pages only, exact hostname match
    //    (src/lib/api-guard.ts). Browsers send Origin on every POST.
    if (!isSiteRequest(request)) {
      return jsonResponse({ error: 'Direct API scraping is unauthorized.', code: 'origin_denied' satisfies ApiExtractErrorCode }, 403);
    }

    // 3. Per-IP rate limit (wrangler.jsonc API_EXTRACT_LIMITER)
    if (!(await underRateLimit(runtimeEnv(locals), EXTRACT_LIMITER, request))) {
      return jsonResponse(
        { error: RATE_LIMITED_TEXT, code: 'rate_limited' satisfies ApiExtractErrorCode },
        429,
        { 'Retry-After': String(RETRY_AFTER_SECONDS) },
      );
    }

    // 4. Extraction (src/lib/extract; shared with the MCP server)
    const body = await request.json().catch(() => ({}));
    const { url, intent } = body;
    const outcome = await extractPinterest({ url, intent }, { isTakenDown: takedownLookup(runtimeEnv(locals)) });
    if (outcome.ok) return jsonResponse(outcome.body);
    return jsonResponse(
      { error: outcome.error, code: outcome.code },
      outcome.status,
      outcome.code === 'upstream_unavailable' ? { 'Retry-After': String(UPSTREAM_RETRY_AFTER_SECONDS) } : {},
    );
  } catch (error: any) {
    console.error('Unhandled Pinterest Extraction error:', error);
    return jsonResponse(
      {
        error: 'Failed to process Pinterest link. Please ensure the link is a valid public Pin.',
        code: 'server_error' satisfies ApiExtractErrorCode,
      },
      400,
    );
  }
};
