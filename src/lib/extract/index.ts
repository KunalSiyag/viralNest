/**
 * Pinterest extraction: one typed entry shared by /api/extract and the MCP
 * server. With `opts` undefined every step is the pre-refactor /api/extract
 * flow, and `body` is the exact object that route serialises.
 *
 * Unexpected exceptions propagate: callers map them (generic 400 on
 * /api/extract, `upstream_failed` on MCP).
 */
import { BROWSER_UA, MAX_REDIRECTS } from './constants';
import {
  classifyPinterestUrl,
  isPinterestRedirectTarget,
  isPinterestUrl,
  isShortLink as isShortLinkUrl,
  normalizeTargetUrl,
  pinIdFromUrl,
} from './classify';
import { extractAvatar, extractCollection, extractCollectionFromPidget } from './collection';
import { extractPinFromHtml, extractPinViaResource, pinMetaFromResource } from './pin';
import { fetchPinterest } from './upstream';
import type { PinLookupStatus, UpstreamStatus } from './upstream';
import type {
  CollectionPin,
  ExpectedLinkType,
  ExtractErrorCode,
  ExtractFailure,
  ExtractOptions,
  ExtractOutcome,
  ExtractRequest,
  FetchLike,
  UrlKind,
} from './types';

export * from './types';
export { BLOCKED_USER_AGENTS, BROWSER_UA, PINTEREST_DOMAINS } from './constants';
export {
  classifyPinterestUrl,
  isPinterestHostname,
  isPinterestRedirectTarget,
  isPinterestUrl,
  isShortLink,
  normalizeTargetUrl,
  pinIdFromUrl,
} from './classify';

/** Default fetch. Calls the global at call time: a detached reference throws "Illegal invocation" in workerd. */
const defaultFetch: FetchLike = (input, init) => fetch(input, init);

function fail(
  status: ExtractFailure['status'],
  code: ExtractErrorCode,
  error: string,
  actualKind?: UrlKind,
): ExtractFailure {
  return actualKind ? { ok: false, status, code, error, actualKind } : { ok: false, status, code, error };
}

const LEFT_PINTEREST_TEXT = 'This link leads away from Pinterest, so there is nothing to download.';
const REMOVED_TEXT =
  'This pin was removed or made private, so there is nothing to download. Check the link opens on Pinterest.';
export const UPSTREAM_UNAVAILABLE_TEXT = "Pinterest didn't answer just now. Please try again in a minute.";
const BLOCKED_TEXT = 'This content has been removed upon author request.';

/**
 * fetch() that follows redirects itself (at most MAX_REDIRECTS) and only to
 * Pinterest hosts. null when a hop or the final URL leaves Pinterest.
 * `hops` lists every URL requested, in order. A 403/429 is retried once
 * (fetchPinterest). Network errors throw, as with a plain fetch.
 */
async function fetchOnPinterest(
  url: string,
  init: RequestInit,
  fetchImpl: FetchLike,
  upstream?: UpstreamStatus,
): Promise<{ response: Response; url: string; hops: string[] } | null> {
  let current = url;
  const hops: string[] = [];
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    hops.push(current);
    const response = await fetchPinterest(fetchImpl, current, { ...init, redirect: 'manual' }, upstream);
    const location = response.status >= 300 && response.status < 400 ? response.headers.get('location') : null;
    if (!location) {
      const finalUrl = response.url || current;
      return isPinterestRedirectTarget(finalUrl) ? { response, url: finalUrl, hops } : null;
    }
    try {
      await response.body?.cancel();
    } catch {
      // Body already consumed or closed.
    }
    let next: string;
    try {
      next = new URL(location, current).href;
    } catch {
      return null;
    }
    if (!isPinterestRedirectTarget(next)) return null;
    current = next;
  }
  return null;
}

/** Pinterest's sign-in wall (/login/?next=…), shown to anonymous visitors it is throttling. */
export function isLoginGate(url: string): boolean {
  try {
    return /^\/login\/?$/i.test(new URL(url).pathname);
  } catch {
    return false;
  }
}

/**
 * The pin a pin.it link was going to when Pinterest's sign-in wall got in the
 * way: the id in /login/?next=/pin/<id>/…, else the last /pin/<id>/ hop the
 * redirect chain passed through. Null when neither names a pin.
 */
export function pinIdBehindGate(finalUrl: string, hops: string[] = []): string | null {
  try {
    const next = new URL(finalUrl).searchParams.get('next');
    const fromNext = next ? pinIdFromUrl(next) : null;
    if (fromNext) return fromNext;
  } catch {
    // Not a URL: fall back to the hops.
  }
  for (let i = hops.length - 1; i >= 0; i--) {
    const id = pinIdFromUrl(hops[i]);
    if (id) return id;
  }
  return null;
}

/**
 * True when the pin page's own data lists carousel slides or story pages
 * (camelCase relay data or snake_case JSON). The HTML strategies only carry
 * the cover of such a pin.
 */
export function htmlShowsMultiSlidePin(html: string): boolean {
  return (
    /"(?:carouselData|carousel_data)"\s*:\s*\{[^{}]{0,200}?"(?:carouselSlots|carousel_slots)"\s*:\s*\[\s*\{/.test(html) ||
    /"(?:storyPinData|story_pin_data)"\s*:\s*\{[^{}]{0,400}?"pages"\s*:\s*\[\s*\{/.test(html)
  );
}

const KIND_NOUN: Record<UrlKind, string> = {
  pin: 'a pin',
  board: 'a board',
  profile: 'a profile',
  other: 'not a pin, board or profile page',
};

/** True when `kind` (plus the /pin/ path test) satisfies `expect`. */
export function kindMatchesExpect(expect: ExpectedLinkType, kind: UrlKind, targetUrl: string): boolean {
  switch (expect) {
    case 'pin':
      return kind === 'pin' || targetUrl.includes('/pin/');
    case 'board':
      return kind === 'board';
    case 'profile':
      return kind === 'profile';
    case 'avatar':
      return kind === 'profile' || kind === 'board';
  }
}

export function wrongLinkTypeMessage(expect: ExpectedLinkType, actual: UrlKind): string {
  const wanted = expect === 'avatar' ? 'a profile or board' : KIND_NOUN[expect];
  return actual === 'other'
    ? `This link is ${KIND_NOUN.other}; expected ${wanted}.`
    : `This link is ${KIND_NOUN[actual]}, not ${wanted}.`;
}

export async function extractPinterest(req: ExtractRequest, opts: ExtractOptions = {}): Promise<ExtractOutcome> {
  const fetchImpl = opts.fetchImpl ?? defaultFetch;
  const { url, intent } = req;
  // One status for every Pinterest call in this extraction: PinResource also
  // records "Pin not found" here (MCP uses it to tell a missing pin from one without media).
  const upstream: PinLookupStatus = { notFound: false, refused: false, retryDelayMs: opts.upstreamRetryDelayMs };
  const upstreamFail = () => fail(503, 'upstream_unavailable', UPSTREAM_UNAVAILABLE_TEXT);
  // Takedowns (src/lib/takedowns.ts): the pin in the link as given, the pin
  // a pin.it link or a redirect lands on, and the pins of a board or profile.
  const takenDown = async (pinId: string | null) => Boolean(pinId && opts.isTakenDown && (await opts.isTakenDown(pinId)));
  // A /pin/ link's id as numbers, or as written (Pinterest's e1_… ids).
  const linkTakenDown = async (link: string) =>
    (await takenDown(pinIdFromUrl(link))) || (await takenDown(link.match(/\/pin\/([\w-]+)/)?.[1] ?? null));
  const blocked = () => fail(451, 'blocked', BLOCKED_TEXT);
  const withoutTakenDown = async <B extends { pins: CollectionPin[]; pin_count: number }>(body: B): Promise<B> => {
    const isTakenDown = opts.isTakenDown;
    if (!isTakenDown) return body;
    const flags = await Promise.all(body.pins.map((pin) => isTakenDown(pin.pin_id)));
    if (!flags.includes(true)) return body;
    const pins = body.pins.filter((_, i) => !flags[i]);
    return { ...body, pins, pin_count: pins.length };
  };

  if (!url || typeof url !== 'string' || !url.trim()) {
    return fail(400, 'invalid_input', 'Please enter a valid Pinterest link.');
  }

  let targetUrl = normalizeTargetUrl(url);

  if (!isPinterestUrl(targetUrl)) {
    return fail(
      400,
      'not_pinterest',
      'Invalid link. Please enter a valid Pinterest link (e.g., https://pinterest.com/pin/... or https://pin.it/...)',
    );
  }

  if (await linkTakenDown(targetUrl)) return blocked();

  // Resolve pin.it shortlink or follow redirects (Pinterest hosts only)
  const isShortLink = isShortLinkUrl(targetUrl);
  if (isShortLink) {
    try {
      const shortRes = await fetchOnPinterest(
        targetUrl,
        { method: 'GET', headers: { 'User-Agent': BROWSER_UA } },
        fetchImpl,
        upstream,
      );
      if (!shortRes) return fail(400, 'left_pinterest', LEFT_PINTEREST_TEXT);
      targetUrl = shortRes.url;
      // A pin.it link to a public pin can end on the sign-in wall
      // (/login/?next=/pin/<id>/sent/…): the pin id is still in the chain.
      if (isLoginGate(targetUrl)) {
        const gatedPinId = pinIdBehindGate(targetUrl, shortRes.hops);
        if (gatedPinId) targetUrl = `https://www.pinterest.com/pin/${gatedPinId}/`;
      }
    } catch (e) {
      console.warn('Shortlink resolution warning:', e);
    }
    if (await linkTakenDown(targetUrl)) return blocked();
  }

  // Fetch Pinterest page HTML
  let html = '';
  try {
    const page = await fetchOnPinterest(
      targetUrl,
      {
        headers: {
          'User-Agent': BROWSER_UA,
          Accept:
            'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
          'Accept-Language': 'en-US,en;q=0.9',
          'Cache-Control': 'no-cache',
        },
      },
      fetchImpl,
      upstream,
    );
    if (!page) return fail(400, 'left_pinterest', LEFT_PINTEREST_TEXT);
    if (page.response.ok && isLoginGate(page.url) && !isLoginGate(targetUrl)) {
      // Pinterest put its sign-in wall in front of the page: keep the link,
      // use no HTML, and count it as a refusal.
      upstream.refused = true;
      await page.response.body?.cancel().catch(() => {});
    } else if (page.response.ok) {
      html = await page.response.text();
      targetUrl = page.url;
    } else if (page.response.status >= 500) {
      upstream.failed = true;
    }
  } catch (fetchErr: any) {
    console.error('Fetch error for Pinterest URL:', fetchErr);
    upstream.failed = true;
  }

  const classified = classifyPinterestUrl(targetUrl);

  // A short link to a removed or private pin ends on the Pinterest homepage
  // (often with ?show_error=true). Its og:image is Pinterest's own share
  // card, so never fall through to the generic page scrape.
  const landedOnError = (() => {
    try {
      return new URL(targetUrl).searchParams.has('show_error');
    } catch {
      return false;
    }
  })();
  if (landedOnError || (isShortLink && classified.kind === 'other')) {
    return upstream.refused ? upstreamFail() : fail(404, 'removed_or_private', REMOVED_TEXT);
  }

  // MCP only: stop before any PinResource / pidget / pagination work.
  if (opts.expect && !kindMatchesExpect(opts.expect, classified.kind, targetUrl)) {
    return fail(400, 'wrong_link_type', wrongLinkTypeMessage(opts.expect, classified.kind), classified.kind);
  }

  const collectionMeta = () => ({
    resolvedUrl: targetUrl,
    username: classified.username ?? null,
    boardSlug: classified.boardSlug ?? null,
  });

  // ── Avatar-only intent (profile-picture downloader) ──────────────
  if (intent === 'avatar' && (classified.kind === 'profile' || classified.kind === 'board')) {
    const body = await extractAvatar(html, { ...classified, kind: classified.kind }, fetchImpl, upstream);
    if (!body) {
      if (upstream.refused) return upstreamFail();
      return fail(
        400,
        'avatar_not_found',
        'Could not find a profile picture for this Pinterest user. The profile may be private.',
      );
    }
    return { ok: true, status: 200, kind: 'avatar', body, meta: collectionMeta() };
  }

  // ── Single pin via PinResource (carousel + story slides) ─────────────
  // Prefer this over HTML: pidgets/og only return the cover image.
  const isPinLink = classified.kind === 'pin' || targetUrl.includes('/pin/');
  if (isPinLink) {
    const pinId = pinIdFromUrl(targetUrl);
    if (await linkTakenDown(targetUrl)) return blocked();
    if (pinId) {
      const fromResource = await extractPinViaResource(pinId, html, fetchImpl, upstream);
      if (fromResource) {
        const { creator, externalLink } = pinMetaFromResource(fromResource.data);
        return {
          ok: true,
          status: 200,
          kind: 'pin',
          body: fromResource.body,
          meta: { pinId: fromResource.body.pin_id ?? pinId, resolvedUrl: targetUrl, creator, externalLink },
        };
      }
    }
  }

  // ── Board / Profile collection extraction ────────────────────────────
  if (classified.kind === 'board' || classified.kind === 'profile') {
    const collection = { ...classified, kind: classified.kind };
    const defaultCap = classified.kind === 'profile' ? 200 : 250;
    const cap = Math.min(defaultCap, opts.maxCollectionPins ?? defaultCap);
    const result = html
      ? await extractCollection(html, targetUrl, collection, cap, fetchImpl, defaultCap, upstream)
      : null;
    let found = result && !('error' in result) ? result : null;
    // Pinterest refused or failed the page or the pin feed: its widget API
    // usually still lists the recent pins (the body says they are partial).
    if (!found && (upstream.refused || upstream.failed || (result && 'error' in result && result.unavailable))) {
      found = await extractCollectionFromPidget(html, targetUrl, collection, cap, fetchImpl, upstream);
    }
    if (found) {
      return found.kind === 'board'
        ? { ok: true, status: 200, kind: 'board', body: await withoutTakenDown(found.body), meta: collectionMeta() }
        : { ok: true, status: 200, kind: 'profile', body: await withoutTakenDown(found.body), meta: collectionMeta() };
    }
    if (result && 'error' in result) {
      if (upstream.refused) return upstreamFail();
      return result.unavailable
        ? fail(503, 'collection_unavailable', result.error)
        : fail(400, 'collection_empty', result.error);
    }
  }

  // ── Single pin extraction (HTML strategies 1–4) ──────────────────────
  const body = await extractPinFromHtml(html, targetUrl, fetchImpl);
  if (!body) {
    if (upstream.refused) return upstreamFail();
    // MCP only, so the /api/extract body stays as it was.
    if (opts.expect && upstream.notFound) return fail(404, 'removed_or_private', REMOVED_TEXT);
    return fail(
      400,
      'no_media',
      'Could not find downloadable media for this link. Please check if the Pin is public.',
    );
  }
  // PinResource refused, so this body came from the HTML strategies, which
  // carry only the cover of a carousel or story pin. Say "try again" instead
  // of handing out one slide; with no page HTML either, nothing can tell.
  if (upstream.refused && isPinLink && (!html || (body.media_count <= 1 && htmlShowsMultiSlidePin(html)))) {
    return upstreamFail();
  }
  return {
    ok: true,
    status: 200,
    kind: 'pin',
    body,
    meta: { pinId: targetUrl.match(/\/pin\/(\d+)/)?.[1] ?? null, resolvedUrl: targetUrl, creator: null, externalLink: null },
  };
}
