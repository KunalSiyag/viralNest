import type { APIRoute } from 'astro';
import {
  DOWNLOAD_LIMITER,
  RETRY_AFTER_SECONDS,
  isSameSiteRequest,
  runtimeEnv,
  underRateLimit,
} from '../../lib/api-guard';
import { isPinimgUrl, pinMediaCandidates } from '../../lib/pin-media';

export const prerender = false;

const DESKTOP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

const FETCH_ATTEMPTS: Record<string, string>[] = [
  {
    'User-Agent': DESKTOP_UA,
    Referer: 'https://www.pinterest.com/',
    Origin: 'https://www.pinterest.com',
    Accept: '*/*',
    'Accept-Language': 'en-US,en;q=0.9',
    'Accept-Encoding': 'identity',
    'Cache-Control': 'no-cache',
  },
  {
    'User-Agent': DESKTOP_UA,
    Accept: '*/*',
    'Accept-Encoding': 'identity',
  },
];

const CANDIDATE_TIMEOUT_MS = 6000;
const PROBE_BATCH = 2;
/** Longest gap allowed between two chunks of a proxied body. */
const BODY_IDLE_TIMEOUT_MS = 20000;
/**
 * At most this many CDN paths per download, and this many upstream fetches in
 * all (a path can be tried with both header sets). One dead URL used to fan
 * out to 24 fetches.
 */
export const MAX_CANDIDATES = 8;
export const MAX_UPSTREAM_FETCHES = 10;
/** Redirects followed per upstream fetch; every hop must stay on https *.pinimg.com. */
export const MAX_MEDIA_REDIRECTS = 3;
/** Successful full downloads stay in the edge cache this long. */
export const EDGE_CACHE_SECONDS = 600;
/** Bigger files are streamed but not cached: the cache copy is held while the client reads. */
export const EDGE_CACHE_MAX_BYTES = 20 * 1024 * 1024;

/**
 * On every answer: never stored by browsers or shared caches, never rendered
 * inside another site's page (<img> and <video> ignore Content-Disposition,
 * so this is what stops hotlinking), and never sniffed or run as a document
 * on this origin when opened on its own.
 */
const BASE_HEADERS: Record<string, string> = {
  'Cache-Control': 'no-store',
  'Cross-Origin-Resource-Policy': 'same-site',
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "default-src 'none'; sandbox",
};

/** The only types the proxy serves: no SVG, HTML or anything else that can run script. */
const SERVED_TYPES: Record<string, string> = {
  'image/jpeg': 'image/jpeg',
  'image/jpg': 'image/jpeg',
  'image/png': 'image/png',
  'image/gif': 'image/gif',
  'image/webp': 'image/webp',
  'video/mp4': 'video/mp4',
  'video/webm': 'video/webm',
};

const TYPE_BY_EXTENSION: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  mp4: 'video/mp4',
  webm: 'video/webm',
};

/** An https URL on Pinterest's CDN: the only thing the proxy fetches, redirects included. */
export function isProxyableUrl(url: string): boolean {
  return /^https:\/\//i.test(url) && isPinimgUrl(url);
}

/**
 * The Content-Type to serve for an upstream answer, or null when it is not an
 * allowed media file. A missing or generic binary type is read from the URL's
 * extension; any other type (SVG, HTML, text…) is refused.
 */
export function servedContentType(contentType: string | null, url: string): string | null {
  const type = (contentType || '').toLowerCase().split(';')[0].trim();
  if (SERVED_TYPES[type]) return SERVED_TYPES[type];
  if (type && type !== 'application/octet-stream' && type !== 'binary/octet-stream') return null;
  const ext = url.split(/[?#]/)[0].match(/\.([a-z0-9]{2,5})$/i)?.[1]?.toLowerCase();
  return (ext && TYPE_BY_EXTENSION[ext]) || null;
}

function textResponse(body: string, status: number, extra: Record<string, string> = {}): Response {
  return new Response(body, {
    status,
    headers: { 'Content-Type': 'text/plain;charset=UTF-8', ...BASE_HEADERS, ...extra },
  });
}

type EdgeCache = {
  match(request: Request): Promise<Response | undefined>;
  put(request: string, response: Response): Promise<void>;
};

type Runtime = {
  caches?: { default?: EdgeCache };
  ctx?: { waitUntil(promise: Promise<unknown>): void };
};

/** The Workers edge cache (global `caches`) and the request's ExecutionContext (`locals.cfContext`). */
function runtimeOf(locals: unknown): Runtime {
  return {
    caches: (globalThis as { caches?: Runtime['caches'] }).caches,
    ctx: (locals as { cfContext?: Runtime['ctx'] } | undefined)?.cfContext,
  };
}

/** One cache entry per CDN file, whatever filename or disposition the link asks for. */
export function mediaCacheKey(requestUrl: URL, mediaUrl: string): string {
  return `${requestUrl.origin}/__media-cache/?url=${encodeURIComponent(mediaUrl)}`;
}

function safeFilename(name: string): string {
  const cleaned = name.replace(/[/\\?%*:|"<>]/g, '_').replace(/\s+/g, '_').trim();
  return cleaned.slice(0, 120) || 'pinterest_download';
}

/** Upstream fetches left for this download (MAX_UPSTREAM_FETCHES). */
type FetchBudget = { left: number };

/** An upstream answer the proxy may serve, with the Content-Type it gets. */
type MediaAnswer = { res: Response; type: string };

/**
 * fetch() that follows at most MAX_MEDIA_REDIRECTS redirects itself, each to
 * an https *.pinimg.com URL (a redirect anywhere else ends the attempt), and
 * counts every request against the download's budget. Null when it gives up.
 */
async function fetchOnPinimg(
  url: string,
  init: RequestInit,
  budget: FetchBudget,
): Promise<{ res: Response; url: string } | null> {
  let current = url;
  for (let hop = 0; hop <= MAX_MEDIA_REDIRECTS; hop++) {
    if (budget.left <= 0) return null;
    budget.left--;
    const res = await fetch(current, { ...init, redirect: 'manual' });
    const location = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
    if (!location) return { res, url: current };
    await res.body?.cancel().catch(() => {});
    let next: string;
    try {
      next = new URL(location, current).toString();
    } catch {
      return null;
    }
    if (!isProxyableUrl(next)) return null;
    current = next;
  }
  return null;
}

async function fetchMedia(
  url: string,
  signal: AbortSignal,
  range: string | null | undefined,
  budget: FetchBudget,
): Promise<MediaAnswer | null> {
  for (const base of FETCH_ATTEMPTS) {
    if (signal.aborted || budget.left <= 0) return null;
    try {
      const headers: Record<string, string> = { ...base };
      if (range) headers.Range = range;
      const answer = await fetchOnPinimg(url, { headers, signal }, budget);
      if (!answer) continue;
      const { res } = answer;
      // 200 full body or 206 partial — both are usable media.
      const type = res.ok || res.status === 206 ? servedContentType(res.headers.get('content-type'), answer.url) : null;
      if (!type || !res.body) {
        await res.body?.cancel().catch(() => {});
        continue;
      }
      return { res, type };
    } catch {
      continue;
    }
  }
  return null;
}

/**
 * Probe candidates in pairs, but always take the earliest candidate in the
 * list that works, not whichever answers first. pinMediaCandidates orders
 * the requested size before its downscales (1200x > 736x > 564x), so racing
 * them would hand out the 736x file about half the time.
 */
async function fetchFirstWorking(
  urls: string[],
  range: string | null | undefined,
  budget: FetchBudget,
): Promise<{ res: Response; url: string; type: string } | null> {
  for (let i = 0; i < urls.length && budget.left > 0; i += PROBE_BATCH) {
    const batch = urls.slice(i, i + PROBE_BATCH);
    const controllers = batch.map(() => new AbortController());
    const timers = controllers.map((c) =>
      setTimeout(() => c.abort(), CANDIDATE_TIMEOUT_MS),
    );
    const attempts = batch.map((url, idx) =>
      fetchMedia(url, controllers[idx].signal, range, budget).catch(() => null),
    );
    try {
      for (let idx = 0; idx < batch.length; idx++) {
        const answer = await attempts[idx];
        if (!answer) continue;
        controllers.forEach((c, other) => {
          if (other !== idx) c.abort();
        });
        attempts.forEach((pending, other) => {
          if (other === idx) return;
          pending.then((r) => r?.res.body?.cancel().catch(() => {})).catch(() => {});
        });
        return { res: answer.res, url: batch[idx], type: answer.type };
      }
    } finally {
      timers.forEach(clearTimeout);
    }
  }
  return null;
}

/**
 * Cut the proxied body off when the CDN stops sending bytes. The probe
 * timeout ends once headers arrive, so without this a body that stalls
 * mid-stream holds the client's request open indefinitely.
 */
function withIdleTimeout(
  body: ReadableStream<Uint8Array>,
  idleMs: number,
  expectedLength?: number,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  const source: UnderlyingDefaultSource<Uint8Array> & { expectedLength?: number } = {
    async pull(controller) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const idle = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Upstream body stalled')), idleMs);
      });
      try {
        const { done, value } = await Promise.race([reader.read(), idle]);
        if (done) controller.close();
        else controller.enqueue(value);
      } catch (err) {
        reader.cancel(err).catch(() => {});
        controller.error(err);
      } finally {
        clearTimeout(timer);
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  };
  // workerd keeps Content-Length on a JS stream only when told its length.
  if (expectedLength && Number.isFinite(expectedLength)) source.expectedLength = expectedLength;
  return new ReadableStream(source);
}

/** Response headers for a media body (from the CDN or the edge cache). */
function mediaHeaders(source: Response, contentType: string, disposition: string, cacheState: 'HIT' | 'MISS'): Headers {
  const headers = new Headers(BASE_HEADERS);
  headers.set('Content-Type', contentType);
  headers.set('Content-Disposition', disposition);
  headers.set('Accept-Ranges', source.headers.get('accept-ranges') || 'bytes');
  const contentLength = source.headers.get('content-length');
  if (contentLength) headers.set('Content-Length', contentLength);
  const contentRange = source.headers.get('content-range');
  if (contentRange) headers.set('Content-Range', contentRange);
  headers.set('X-Media-Cache', cacheState);
  return headers;
}

export const GET: APIRoute = async ({ request, locals }) => {
  try {
    const reqUrl = new URL(request.url);
    const mediaUrl = reqUrl.searchParams.get('url');
    const customFilename = safeFilename(
      reqUrl.searchParams.get('filename') || 'pinterest_download.mp4',
    );
    const inline = reqUrl.searchParams.get('inline') === '1';
    const range = request.headers.get('Range');

    if (!mediaUrl) {
      return textResponse('Missing media URL', 400);
    }

    if (!isProxyableUrl(mediaUrl)) {
      return textResponse('Invalid media URL host', 400);
    }

    // Inline playback is for the site's own pages (the result card's video
    // and GIF previews), not for other sites showing Pinterest media through us.
    if (inline && !isSameSiteRequest(request)) {
      return textResponse('Inline playback is only available on pintdownload.app.', 403);
    }

    if (!(await underRateLimit(runtimeEnv(), DOWNLOAD_LIMITER, request))) {
      return textResponse('Too many downloads from your network. Please wait a minute and try again.', 429, {
        'Retry-After': String(RETRY_AFTER_SECONDS),
      });
    }

    const disposition = inline
      ? `inline; filename="${customFilename}"`
      : `attachment; filename="${customFilename}"`;

    const runtime = runtimeOf(locals);
    const cache = runtime.caches?.default ?? null;
    const cacheKey = mediaCacheKey(reqUrl, mediaUrl);
    if (cache) {
      // A Range request gets a 206 slice of the cached file.
      const hit = await cache
        .match(new Request(cacheKey, range ? { headers: { Range: range } } : undefined))
        .catch(() => undefined);
      const hitType = hit ? servedContentType(hit.headers.get('content-type'), mediaUrl) : null;
      if (hit?.body && hitType && (hit.status === 200 || hit.status === 206)) {
        return new Response(hit.body, {
          status: hit.status === 206 ? 206 : 200,
          headers: mediaHeaders(hit, hitType, disposition, 'HIT'),
        });
      }
    }

    const budget: FetchBudget = { left: MAX_UPSTREAM_FETCHES };
    const candidates = pinMediaCandidates(mediaUrl).filter(isProxyableUrl).slice(0, MAX_CANDIDATES);
    const found = await fetchFirstWorking(candidates, range, budget);
    if (!found?.res.body) {
      console.warn(`Pinterest CDN returned no media for ${mediaUrl}`);
      return textResponse('Failed to retrieve media from Pinterest servers', 400);
    }

    const { res: fetchRes, type: contentType } = found;
    const headers = mediaHeaders(fetchRes, contentType, disposition, 'MISS');
    const contentLength = fetchRes.headers.get('content-length');
    const size = contentLength ? Number(contentLength) : NaN;

    let upstreamBody = fetchRes.body!;
    // Keep a copy of a successful full download in the edge cache, so the next
    // request for the same file does not go back to Pinterest.
    if (
      cache &&
      runtime.ctx &&
      fetchRes.status === 200 &&
      !range &&
      Number.isFinite(size) &&
      size > 0 &&
      size <= EDGE_CACHE_MAX_BYTES
    ) {
      const [toClient, toCache] = upstreamBody.tee();
      upstreamBody = toClient;
      const cached = new Response(toCache, {
        headers: {
          'Content-Type': headers.get('content-type')!,
          'Content-Length': contentLength!,
          'Cache-Control': `public, max-age=${EDGE_CACHE_SECONDS}`,
        },
      });
      runtime.ctx.waitUntil(
        cache.put(cacheKey, cached).catch((err) => console.warn('Download cache put failed:', err)),
      );
    }

    const body = withIdleTimeout(
      upstreamBody,
      BODY_IDLE_TIMEOUT_MS,
      Number.isFinite(size) ? size : undefined,
    );

    return new Response(body, {
      status: fetchRes.status === 206 ? 206 : 200,
      headers,
    });
  } catch (error: any) {
    console.error('Download Proxy Error:', error);
    return textResponse('An error occurred during file download proxying.', 500);
  }
};
