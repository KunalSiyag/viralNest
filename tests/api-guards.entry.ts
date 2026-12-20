/**
 * Fix batch from the 2026-12 audit (SEC-01/02, FUN-01/02/03): exact Origin
 * check, per-IP rate limits, inline/hotlink rules, candidate cap and edge
 * cache on /api/download, and Pinterest 403/429 → retryable 503.
 * No live network: fetch, rate-limit bindings and the edge cache are stubbed.
 */
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { env as workerEnv } from 'cloudflare:workers';
import { POST as extractRoute, RATE_LIMITED_TEXT } from '../src/pages/api/extract';
import {
  GET as downloadRoute,
  EDGE_CACHE_MAX_BYTES,
  MAX_MEDIA_REDIRECTS,
  MAX_UPSTREAM_FETCHES,
  isProxyableUrl,
  servedContentType,
} from '../src/pages/api/download';
import { isSameSiteRequest, isSiteRequest, isSiteUrl } from '../src/lib/api-guard';
import { UPSTREAM_UNAVAILABLE_TEXT, extractPinterest, htmlShowsMultiSlidePin, isLoginGate, pinIdBehindGate } from '../src/lib/extract';
import { EN_ISLAND } from '../src/i18n/island/en';
import { API_ERROR_KIND, apiErrorKey, errorKind } from '../src/i18n/island/errors';
import { servedVideoSize, videoQualitiesFromList } from '../src/lib/extract/media';
import { pinMediaCandidates } from '../src/lib/pin-media';
import { img, makeFetch, notFound, res, resourceOptions } from './fixtures/extract/scenarios';
import type { Route } from './fixtures/extract/scenarios';

const SITE = 'https://pintdownload.app';

function quiet() {
  const saved = { warn: console.warn, error: console.error };
  console.warn = () => {};
  console.error = () => {};
  return () => {
    console.warn = saved.warn;
    console.error = saved.error;
  };
}

let restoreConsole: () => void = () => {};
let realFetch: typeof fetch;
beforeEach(() => {
  restoreConsole = quiet();
  realFetch = globalThis.fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
  restoreConsole();
});

/** Workers Rate Limiting stand-in: allows the first `limit` calls per key. */
function limiter(limit: number) {
  const counts = new Map<string, number>();
  const keys: string[] = [];
  return {
    keys,
    binding: {
      async limit({ key }: { key: string }) {
        keys.push(key);
        const n = (counts.get(key) ?? 0) + 1;
        counts.set(key, n);
        return { success: n <= limit };
      },
    },
  };
}

function extractRequest(headers: Record<string, string> = {}, body: unknown = { url: '' }) {
  return new Request(`${SITE}/api/extract`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

/** Runs a route with these Worker bindings (the `cloudflare:workers` stub) and edge cache (global `caches`). */
async function withRuntime<T>(runtime: { env?: Record<string, unknown>; caches?: unknown }, run: () => Promise<T>): Promise<T> {
  const g = globalThis as { caches?: unknown };
  Object.assign(workerEnv, runtime.env ?? {});
  g.caches = runtime.caches;
  try {
    return await run();
  } finally {
    for (const key of Object.keys(workerEnv)) delete workerEnv[key];
    delete g.caches;
  }
}

async function callExtract(request: Request, env: Record<string, unknown> = {}) {
  const response: Response = await withRuntime({ env }, () => (extractRoute as any)({ request, locals: {} }));
  const text = await response.text();
  return { response, body: text ? JSON.parse(text) : null };
}

// ── SEC-01: exact Origin check ──────────────────────────────────────────────

describe('SEC-01 Origin check (exact hostname)', () => {
  it('accepts only the site, local dev and this Worker\'s preview URLs', () => {
    for (const ok of [
      'https://pintdownload.app',
      'https://pintdownload.app/pinterest-video-downloader',
      'http://localhost:4321',
      'http://127.0.0.1:8787',
      'https://3f2a9c1d-pintdownload.dazzbuilds.workers.dev',
      'https://pintdownload.dazzbuilds.workers.dev',
    ]) {
      assert.equal(isSiteUrl(ok), true, ok);
    }
    for (const bad of [
      'https://pintdownload.app.evil.example',
      'https://evilpintdownload.app',
      'https://pintdownload.app@evil.example',
      'http://pintdownload.app',
      'null',
      'chrome-extension://pintdownload.app',
      'https://evil.workers.dev',
      'https://pintdownload.dazzbuilds.workers.dev.evil.example',
      'https://pintdownload.vercel.app',
      'https://pintdownload.pages.dev',
      '',
    ]) {
      assert.equal(isSiteUrl(bad), false, bad);
    }
  });

  it('decides on Origin when present, else on Referer, and rejects neither', () => {
    const req = (headers: Record<string, string>) => new Request(`${SITE}/api/extract`, { method: 'POST', headers });
    assert.equal(isSiteRequest(req({ origin: SITE })), true);
    assert.equal(isSiteRequest(req({ origin: 'https://pintdownload.app.evil.example', referer: `${SITE}/` })), false);
    assert.equal(isSiteRequest(req({ origin: 'null', referer: `${SITE}/` })), false);
    assert.equal(isSiteRequest(req({ referer: `${SITE}/pinterest-board-downloader` })), true);
    assert.equal(isSiteRequest(req({ referer: 'https://pintdownload.app.evil.example/' })), false);
    assert.equal(isSiteRequest(req({})), false);
  });

  it('POST /api/extract answers 403 origin_denied to callers that are not the site', async () => {
    const callers: Record<string, string>[] = [{}, { origin: 'https://pintdownload.app.evil.example' }, { origin: 'https://evil.example', referer: `${SITE}/` }];
    for (const headers of callers) {
      const { response, body } = await callExtract(extractRequest(headers));
      assert.equal(response.status, 403, JSON.stringify(headers));
      assert.equal(body.code, 'origin_denied');
    }
  });

  it('lets the site through to extraction (empty link → invalid_input)', async () => {
    const callers: Record<string, string>[] = [{ origin: SITE }, { referer: `${SITE}/` }, { origin: 'http://localhost:8787' }];
    for (const headers of callers) {
      const { response, body } = await callExtract(extractRequest(headers));
      assert.equal(response.status, 400, JSON.stringify(headers));
      assert.equal(body.code, 'invalid_input');
    }
  });
});

// ── SEC-01/02: per-IP rate limits ─────────────────────────────────────────

describe('SEC-01 /api/extract rate limit', () => {
  it('answers 429 rate_limited with Retry-After once the per-IP limit is spent', async () => {
    const l = limiter(2);
    const env = { API_EXTRACT_LIMITER: l.binding };
    const headers = { origin: SITE, 'cf-connecting-ip': '203.0.113.7' };
    assert.equal((await callExtract(extractRequest(headers), env)).response.status, 400);
    assert.equal((await callExtract(extractRequest(headers), env)).response.status, 400);
    const third = await callExtract(extractRequest(headers), env);
    assert.equal(third.response.status, 429);
    assert.equal(third.body.code, 'rate_limited');
    assert.equal(third.response.headers.get('retry-after'), '60');
    // Another IP has its own budget; IPv6 callers are keyed by their /48.
    assert.equal((await callExtract(extractRequest({ ...headers, 'cf-connecting-ip': '198.51.100.9' }), env)).response.status, 400);
    await callExtract(extractRequest({ ...headers, 'cf-connecting-ip': '2001:db8:abcd:12::1' }), env);
    assert.deepEqual(l.keys, ['203.0.113.7', '203.0.113.7', '203.0.113.7', '198.51.100.9', '2001:db8:abcd::/48']);
  });

  it('checks the Origin before spending the caller\'s budget', async () => {
    const l = limiter(1);
    const { response } = await callExtract(extractRequest({ origin: 'https://evil.example', 'cf-connecting-ip': '203.0.113.8' }), { API_EXTRACT_LIMITER: l.binding });
    assert.equal(response.status, 403);
    assert.deepEqual(l.keys, []);
  });

  it('allows the request when the binding is missing or the limiter errors (as /mcp does)', async () => {
    const headers = { origin: SITE, 'cf-connecting-ip': '203.0.113.9' };
    assert.equal((await callExtract(extractRequest(headers), {})).response.status, 400);
    const broken = { async limit() { throw new Error('limiter down'); } };
    assert.equal((await callExtract(extractRequest(headers), { API_EXTRACT_LIMITER: broken })).response.status, 400);
  });
});

// ── SEC-02: /api/download ────────────────────────────────────────────────

const AVATAR_HASH = 'c8114c783347e27daef00e5d4a6ac4f3';
const AVATAR_1200 = `https://i.pinimg.com/1200x/c8/11/4c/${AVATAR_HASH}.jpg`;
const AVATAR_ORIGINAL = `https://i.pinimg.com/originals/c8/11/4c/${AVATAR_HASH}.jpg`;

function cdn(route: (url: string, init?: RequestInit) => Response | null) {
  const calls: { url: string; range: string | null }[] = [];
  globalThis.fetch = (async (input: any, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.url;
    calls.push({ url, range: new Headers(init?.headers).get('range') });
    return route(url, init) ?? new Response('Forbidden', { status: 403, headers: { 'content-type': 'application/xml' } });
  }) as typeof fetch;
  return calls;
}

const jpeg = (bytes = 64) =>
  new Response(new Uint8Array(bytes).fill(7), { status: 200, headers: { 'content-type': 'image/jpeg', 'content-length': String(bytes) } });

function downloadRequest(params: Record<string, string>, headers: Record<string, string> = {}) {
  const u = new URL(`${SITE}/api/download`);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  return new Request(u, { headers });
}

/** In-memory stand-in for caches.default (honours Range like Cloudflare's). */
function memoryCache() {
  const store = new Map<string, { body: Uint8Array<ArrayBuffer>; headers: Headers }>();
  const puts: string[] = [];
  return {
    store,
    puts,
    default: {
      async match(request: Request) {
        const hit = store.get(request.url);
        if (!hit) return undefined;
        const range = request.headers.get('range');
        if (range) {
          const [, a, b] = range.match(/bytes=(\d+)-(\d*)/) ?? [];
          const start = Number(a);
          const end = b ? Number(b) : hit.body.length - 1;
          const slice = hit.body.slice(start, end + 1);
          return new Response(slice as unknown as BodyInit, {
            status: 206,
            headers: {
              'content-type': hit.headers.get('content-type')!,
              'content-length': String(slice.length),
              'content-range': `bytes ${start}-${end}/${hit.body.length}`,
            },
          });
        }
        return new Response(hit.body, { status: 200, headers: hit.headers });
      },
      async put(key: string, response: Response) {
        puts.push(key);
        store.set(key, { body: new Uint8Array(await response.arrayBuffer()), headers: new Headers(response.headers) });
      },
    },
  };
}

async function callDownload(request: Request, runtime: { env?: Record<string, unknown>; caches?: unknown } = {}) {
  const pending: Promise<unknown>[] = [];
  const response: Response = await withRuntime(runtime, () =>
    (downloadRoute as any)({
      request,
      locals: { cfContext: { waitUntil: (p: Promise<unknown>) => pending.push(p) } },
    }),
  );
  const bytes = new Uint8Array(await response.arrayBuffer());
  await Promise.all(pending);
  return { response, bytes };
}

describe('SEC-02 /api/download', () => {
  it('serves inline=1 only to the site itself (Fetch Metadata, else Referer)', async () => {
    const calls = cdn((url) => (url === img('1200x', 5) ? jpeg() : null));
    const q = { url: img('1200x', 5), filename: 'p.jpg', inline: '1' };
    const outsiders: Record<string, string>[] = [
      { 'sec-fetch-site': 'cross-site', 'sec-fetch-dest': 'image' },
      { referer: 'https://hotlinker.example/gallery' },
    ];
    for (const headers of outsiders) {
      const { response } = await callDownload(downloadRequest(q, headers));
      assert.equal(response.status, 403, JSON.stringify(headers));
    }
    assert.equal(calls.length, 0, 'refused before any CDN fetch');
    const site: Record<string, string>[] = [{ 'sec-fetch-site': 'same-origin' }, { 'sec-fetch-site': 'none' }, { referer: `${SITE}/pinterest-gif-downloader` }, {}];
    for (const headers of site) {
      const { response } = await callDownload(downloadRequest(q, headers));
      assert.equal(response.status, 200, JSON.stringify(headers));
      assert.match(response.headers.get('content-disposition')!, /^inline;/);
    }
    assert.equal(isSameSiteRequest(new Request(SITE, { headers: { 'sec-fetch-site': 'same-site' } })), true);
  });

  it('marks every answer Cross-Origin-Resource-Policy: same-site so other sites cannot embed it', async () => {
    cdn((url) => (url === img('1200x', 6) ? jpeg() : null));
    const ok = await callDownload(downloadRequest({ url: img('1200x', 6), filename: 'p.jpg' }));
    assert.equal(ok.response.status, 200);
    assert.equal(ok.response.headers.get('cross-origin-resource-policy'), 'same-site');
    assert.match(ok.response.headers.get('content-disposition')!, /^attachment;/);
    const bad = await callDownload(downloadRequest({ url: 'https://evil.example/x.jpg' }));
    assert.equal(bad.response.status, 400);
    assert.equal(bad.response.headers.get('cross-origin-resource-policy'), 'same-site');
  });

  it('answers 429 with Retry-After once the per-IP download limit is spent', async () => {
    const calls = cdn((url) => (url === img('1200x', 7) ? jpeg() : null));
    const l = limiter(1);
    const env = { API_DOWNLOAD_LIMITER: l.binding };
    const headers = { 'cf-connecting-ip': '203.0.113.20' };
    const first = await callDownload(downloadRequest({ url: img('1200x', 7) }, headers), { env });
    assert.equal(first.response.status, 200);
    const before = calls.length;
    const second = await callDownload(downloadRequest({ url: img('1200x', 7) }, headers), { env });
    assert.equal(second.response.status, 429);
    assert.equal(second.response.headers.get('retry-after'), '60');
    assert.equal(calls.length, before, 'the limited request never reaches the CDN');
  });

  it('caps the upstream fan-out for a dead URL', async () => {
    const calls = cdn(() => null);
    const dead = 'https://v1.pinimg.com/videos/iht/hls/aa/bb/cc/aabbccddeeff00112233445566778899_v2.m3u8';
    assert.ok(pinMediaCandidates(dead).length > 8, 'this URL has many CDN candidates');
    const { response } = await callDownload(downloadRequest({ url: dead, filename: 'v.mp4' }));
    assert.equal(response.status, 400);
    assert.ok(calls.length <= MAX_UPSTREAM_FETCHES, `${calls.length} upstream fetches`);
  });

  it('keeps a successful download in the edge cache and serves the next one (and Range slices) from it', async () => {
    const calls = cdn((url) => (url === img('1200x', 8) ? jpeg(100) : null));
    const cache = memoryCache();
    const first = await callDownload(downloadRequest({ url: img('1200x', 8), filename: 'a.jpg' }), { caches: cache });
    assert.equal(first.response.status, 200);
    assert.equal(first.response.headers.get('x-media-cache'), 'MISS');
    assert.equal(first.bytes.length, 100);
    assert.equal(cache.puts.length, 1);
    // Candidates are probed in pairs, so the first download may touch two CDN paths.
    const upstream = calls.length;

    const second = await callDownload(downloadRequest({ url: img('1200x', 8), filename: 'b.jpg' }), { caches: cache });
    assert.equal(second.response.status, 200);
    assert.equal(second.response.headers.get('x-media-cache'), 'HIT');
    assert.match(second.response.headers.get('content-disposition')!, /filename="b\.jpg"/);
    assert.equal(second.response.headers.get('cache-control'), 'no-store');
    assert.equal(second.bytes.length, 100);
    assert.equal(calls.length, upstream, 'no second trip to Pinterest');

    const sliced = await callDownload(downloadRequest({ url: img('1200x', 8), inline: '1' }, { range: 'bytes=0-9', 'sec-fetch-site': 'same-origin' }), { caches: cache });
    assert.equal(sliced.response.status, 206);
    assert.equal(sliced.response.headers.get('content-range'), 'bytes 0-9/100');
    assert.equal(sliced.bytes.length, 10);
    assert.equal(calls.length, upstream);
  });

  it('does not cache partial or oversized responses', async () => {
    cdn((url, init) => {
      if (url === img('1200x', 9)) {
        return new Headers(init?.headers).get('range')
          ? new Response(new Uint8Array(10), { status: 206, headers: { 'content-type': 'video/mp4', 'content-length': '10', 'content-range': 'bytes 0-9/1000' } })
          : null;
      }
      if (url === img('1200x', 10)) {
        return new Response(new Uint8Array(16), { headers: { 'content-type': 'video/mp4', 'content-length': String(EDGE_CACHE_MAX_BYTES + 1) } });
      }
      return null;
    });
    const cache = memoryCache();
    const partial = await callDownload(downloadRequest({ url: img('1200x', 9) }, { range: 'bytes=0-9' }), { caches: cache });
    assert.equal(partial.response.status, 206);
    const big = await callDownload(downloadRequest({ url: img('1200x', 10) }), { caches: cache });
    assert.equal(big.response.status, 200);
    assert.equal(cache.puts.length, 0);
  });
});

// ── SEC-06/07: media files only, from Pinterest's CDN only ──────────────────

describe('SEC-06/07 /api/download serves media files only', () => {
  const redirect = (location: string) => new Response(null, { status: 302, headers: { location } });

  it('serves the image and video types and refuses anything that can run script', () => {
    const file = img('1200x', 20);
    assert.equal(servedContentType('image/jpeg', file), 'image/jpeg');
    assert.equal(servedContentType('image/jpg', file), 'image/jpeg');
    assert.equal(servedContentType('IMAGE/WEBP', file), 'image/webp');
    assert.equal(servedContentType('video/mp4; codecs="avc1.64001F"', file), 'video/mp4');
    for (const type of ['image/svg+xml', 'text/html', 'text/html; charset=utf-8', 'application/xml', 'text/plain', 'application/javascript']) {
      assert.equal(servedContentType(type, file), null, type);
    }
  });

  it('reads a missing or generic binary type from the file extension, never as SVG or HTML', () => {
    assert.equal(servedContentType(null, 'https://i.pinimg.com/originals/aa/bb/cc/x.gif'), 'image/gif');
    assert.equal(servedContentType('application/octet-stream', 'https://v1.pinimg.com/videos/mc/720p/aa/bb/cc/x.mp4?t=1'), 'video/mp4');
    assert.equal(servedContentType('application/octet-stream', 'https://i.pinimg.com/originals/aa/bb/cc/x.svg'), null);
    assert.equal(servedContentType('', 'https://i.pinimg.com/originals/aa/bb/cc/x.html'), null);
    assert.equal(servedContentType(null, 'https://i.pinimg.com/originals/aa/bb/cc/x'), null);
  });

  it('fetches only https URLs on pinimg.com', () => {
    assert.equal(isProxyableUrl(img('1200x', 21)), true);
    assert.equal(isProxyableUrl(img('1200x', 21).replace('https:', 'http:')), false);
    assert.equal(isProxyableUrl('https://i.pinimg.com.example.com/x.jpg'), false);
    assert.equal(isProxyableUrl('https://example.com/i.pinimg.com/x.jpg'), false);
  });

  it('refuses an SVG or HTML answer from the CDN', async () => {
    const file = img('1200x', 22);
    for (const type of ['image/svg+xml', 'text/html; charset=utf-8']) {
      cdn((url) => (url === file ? new Response('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>', { headers: { 'content-type': type } }) : null));
      const { response, bytes } = await callDownload(downloadRequest({ url: file, filename: 'a.jpg' }));
      assert.equal(response.status, 400, type);
      assert.match(response.headers.get('content-type')!, /^text\/plain/);
      assert.doesNotMatch(new TextDecoder().decode(bytes), /svg/);
    }
  });

  it('sends nosniff and a sandbox CSP with media and with errors', async () => {
    const file = img('1200x', 23);
    cdn((url) => (url === file ? jpeg(10) : null));
    const served = await callDownload(downloadRequest({ url: file, filename: 'a.jpg' }));
    const refused = await callDownload(downloadRequest({ url: 'https://example.com/a.jpg' }));
    assert.equal(served.response.status, 200);
    assert.equal(refused.response.status, 400);
    for (const { response } of [served, refused]) {
      assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(response.headers.get('content-security-policy'), "default-src 'none'; sandbox");
    }
  });

  it('follows a redirect to another pinimg.com file', async () => {
    const file = img('1200x', 24);
    const moved = 'https://v1.pinimg.com/moved/aa/bb/cc/24.jpg';
    const calls = cdn((url) => (url === file ? redirect(moved) : url === moved ? jpeg(12) : null));
    const { response, bytes } = await callDownload(downloadRequest({ url: file, filename: 'a.jpg' }));
    assert.equal(response.status, 200);
    assert.equal(bytes.length, 12);
    assert.ok(calls.some((c) => c.url === moved), 'the redirect target was fetched');
  });

  it('never follows a redirect off https pinimg.com', async () => {
    const file = img('1200x', 25);
    for (const target of ['https://example.com/25.jpg', 'http://i.pinimg.com/1200x/aa/bb/cc/25.jpg', 'javascript:alert(1)']) {
      const calls = cdn((url) => (url === file ? redirect(target) : url === target ? jpeg(12) : null));
      const { response } = await callDownload(downloadRequest({ url: file, filename: 'a.jpg' }));
      assert.equal(response.status, 400, target);
      assert.ok(!calls.some((c) => c.url === target), `fetched ${target}`);
    }
  });

  it(`gives up after ${MAX_MEDIA_REDIRECTS} redirects, within the fetch budget`, async () => {
    const calls = cdn((url) => redirect(`https://i.pinimg.com/hop${Number(url.match(/hop(\d+)/)?.[1] ?? 0) + 1}.jpg`));
    const { response } = await callDownload(downloadRequest({ url: img('1200x', 26), filename: 'a.jpg' }));
    assert.equal(response.status, 400);
    assert.ok(calls.length <= MAX_UPSTREAM_FETCHES, `${calls.length} upstream fetches`);
    assert.ok(calls.some((c) => c.url.endsWith(`/hop${MAX_MEDIA_REDIRECTS}.jpg`)));
    assert.ok(!calls.some((c) => c.url.endsWith(`/hop${MAX_MEDIA_REDIRECTS + 1}.jpg`)), 'followed one redirect too many');
  });
});

// ── FUN-02: profile pictures that exist only at /originals/ ─────────────────

describe('FUN-02 /originals/ fallback', () => {
  it('lists /originals/ as the last image candidate', () => {
    const list = pinMediaCandidates(AVATAR_1200);
    assert.equal(list[0], AVATAR_1200);
    assert.equal(list[list.length - 1], AVATAR_ORIGINAL);
  });

  it('downloads an avatar whose sized copies 403', async () => {
    const calls = cdn((url) => (url === AVATAR_ORIGINAL ? jpeg(50) : null));
    const { response, bytes } = await callDownload(downloadRequest({ url: AVATAR_1200, filename: 'pinterest_avatar_marthastewart.jpg' }));
    assert.equal(response.status, 200);
    assert.equal(bytes.length, 50);
    assert.ok(calls.some((c) => c.url === AVATAR_ORIGINAL));
    assert.ok(calls.length <= MAX_UPSTREAM_FETCHES);
  });
});

// ── FUN-03: size of the file actually served ────────────────────────────────

describe('FUN-03 served video size', () => {
  const H = 'aabbccddeeff00112233445566778899';
  it('scales the listed size to the progressive file that replaces it', () => {
    const hls = `https://v1.pinimg.com/videos/iht/hls/aa/bb/cc/${H}_v2.m3u8`;
    const expMp4 = `https://v1.pinimg.com/videos/iht/expMp4/aa/bb/cc/${H}_720w.mp4`;
    assert.deepEqual(servedVideoSize(hls, expMp4, 1440, 2560), { width: 720, height: 1280 });
    const mcHls = `https://v1.pinimg.com/videos/mc/hls/aa/bb/cc/${H}.m3u8`;
    const mc720 = `https://v1.pinimg.com/videos/mc/720p/aa/bb/cc/${H}.mp4`;
    assert.deepEqual(servedVideoSize(mcHls, mc720, 1080, 1920), { width: 720, height: 1280 });
    assert.deepEqual(servedVideoSize(mcHls, mc720, 1920, 1080), { width: 1280, height: 720 });
    assert.deepEqual(servedVideoSize(mc720, mc720, 720, 1280), { width: 720, height: 1280 });
    // Pinterest lists V_720P's own …_720w.mp4 as 1440×2560 (pin 500673683596465035); the file is 720×1280.
    assert.deepEqual(servedVideoSize(expMp4, expMp4, 1440, 2560), { width: 720, height: 1280 });
    assert.deepEqual(servedVideoSize('https://v1.pinimg.com/videos/mc/x/y.mp4', 'https://v1.pinimg.com/videos/mc/x/y.mp4', 640, 360), { width: 640, height: 360 });
    assert.deepEqual(servedVideoSize(hls, 'https://v1.pinimg.com/videos/iht/other/x.mp4', 1440, 2560), {});
  });

  it('videoQualitiesFromList reports the served size, not the listed one', () => {
    const qualities = videoQualitiesFromList({
      video_list: {
        V_720P: { url: `https://v1.pinimg.com/videos/iht/expMp4/aa/bb/cc/${H}_720w.mp4`, width: 1440, height: 2560 },
        V_HLSV4: { url: `https://v1.pinimg.com/videos/iht/hls/aa/bb/cc/${H}_v2.m3u8`, width: 1440, height: 2560 },
      },
    });
    assert.equal(qualities.length, 1, 'both variants are served as the same expMp4 file');
    assert.match(qualities[0].url, /_720w\.mp4$/);
    assert.equal(qualities[0].width, 720);
    assert.equal(qualities[0].height, 1280);
  });
});

// ── FUN-01: Pinterest 403/429 → retryable 503 ───────────────────────────────

const PIN_ID = '772719248566363377';
const PIN_URL = `https://www.pinterest.com/pin/${PIN_ID}/`;
const REFUSED = { resource_response: { error: { http_status: 403, code: 6427, api_error_code: 6427, message: 'You are not permitted to access that resource.' } } };
const coverPage = (extra = '') =>
  `<!DOCTYPE html><html><head><meta property="og:image" content="${img('736x', 77)}"><meta property="og:title" content="Cover pin">${extra}</head><body></body></html>`;
const CAROUSEL_JSON = '<script type="application/json">{"carouselData":{"carouselSlots":[{"details":"one"},{"details":"two"}]}}</script>';
const PIN_DATA = { id: PIN_ID, title: 'Living room', images: { '736x': { url: img('736x', 80) } } };

function extract(url: string, route: Route) {
  const stub = makeFetch(route);
  return { stub, run: () => extractPinterest({ url }, { fetchImpl: stub.fetch as any, upstreamRetryDelayMs: 0 }) };
}

describe('FUN-01 Pinterest refusals', () => {
  it('retries a refused PinResource call once and uses the second answer', async () => {
    let calls = 0;
    const { run } = extract(PIN_URL, (url) => {
      if (url === PIN_URL) return res(coverPage(), { url: PIN_URL });
      if (resourceOptions(url, 'PinResource')) {
        calls++;
        return calls === 1 ? res(REFUSED, { status: 403 }) : res({ resource_response: { data: PIN_DATA } });
      }
      return notFound();
    });
    const out = await run();
    assert.equal(out.ok, true);
    assert.equal(calls, 2);
  });

  it('answers 503 upstream_unavailable instead of a cover-only carousel', async () => {
    let calls = 0;
    const { run } = extract(PIN_URL, (url) => {
      if (url === PIN_URL) return res(coverPage(CAROUSEL_JSON), { url: PIN_URL });
      if (resourceOptions(url, 'PinResource')) {
        calls++;
        return res(REFUSED, { status: 403 });
      }
      return notFound();
    });
    const out = await run();
    assert.equal(out.ok, false);
    assert.equal(out.ok === false && out.status, 503);
    assert.equal(out.ok === false && out.code, 'upstream_unavailable');
    assert.equal(calls, 2, 'one retry, and the second field set is skipped');
  });

  it('still serves a single-image pin from the page when PinResource is refused', async () => {
    const { run } = extract(PIN_URL, (url) => {
      if (url === PIN_URL) return res(coverPage(), { url: PIN_URL });
      if (resourceOptions(url, 'PinResource')) return res(REFUSED, { status: 429 });
      return notFound();
    });
    const out = await run();
    assert.equal(out.ok, true);
  });

  it('says "try again", not "private or empty", when the board feed is refused', async () => {
    const BOARD = 'https://www.pinterest.com/maker_one/cozy-rooms/';
    let feed = 0;
    const { run } = extract(BOARD, (url) => {
      if (url === BOARD) return res('<!DOCTYPE html><html><head><meta property="og:title" content="Cozy rooms"></head><body></body></html>', { url: BOARD });
      if (resourceOptions(url, 'BoardFeedResource')) {
        feed++;
        return res(REFUSED, { status: 403 });
      }
      return notFound();
    });
    const out = await run();
    assert.equal(out.ok === false && out.code, 'upstream_unavailable');
    assert.equal(feed, 2);
  });

  it('says "try again" when Pinterest refuses the pin page and the API', async () => {
    const { run } = extract(PIN_URL, (url) => {
      if (url === PIN_URL || resourceOptions(url, 'PinResource')) return res('Too Many Requests', { status: 429 });
      return notFound();
    });
    const out = await run();
    assert.equal(out.ok === false && out.code, 'upstream_unavailable');
  });

  it('keeps removed_or_private for a removed pin when Pinterest answered normally', async () => {
    const SHORT = 'https://pin.it/gone123';
    const { run } = extract(SHORT, (url) => {
      if (url === SHORT) return new Response(null, { status: 302, headers: { location: 'https://www.pinterest.com/?show_error=true' } });
      if (url === 'https://www.pinterest.com/?show_error=true') return res(coverPage(), { url });
      return notFound();
    });
    const out = await run();
    assert.equal(out.ok === false && out.code, 'removed_or_private');
  });

  it('POST /api/extract sends 503 with Retry-After for upstream_unavailable', async () => {
    globalThis.fetch = makeFetch((url) => {
      if (url === PIN_URL) return res(coverPage(CAROUSEL_JSON), { url: PIN_URL });
      if (resourceOptions(url, 'PinResource')) return res(REFUSED, { status: 403 });
      return notFound();
    }).fetch as typeof fetch;
    const { response, body } = await callExtract(extractRequest({ origin: SITE }, { url: PIN_URL }));
    assert.equal(response.status, 503);
    assert.equal(body.code, 'upstream_unavailable');
    assert.equal(response.headers.get('retry-after'), '30');
    assert.match(body.error, /Pinterest didn't answer/);
  });
});

describe('FUN-01 pin.it links behind the sign-in wall', () => {
  const SHORT = 'https://pin.it/auqKcDH';
  const SHORTENER = 'https://api.pinterest.com/url_shortener/auqKcDH/redirect/';
  const SENT = `https://www.pinterest.com/pin/${PIN_ID}/sent/?invite_code=924cc1be&sender=7727&sfo=1`;
  const LOGIN = `https://www.pinterest.com/login/?next=${encodeURIComponent(`/pin/${PIN_ID}/sent/?invite_code=924cc1be&sender=7727&sfo=1`)}&auth_gate=1&gate_ref=direct`;

  it('reads the pin id from /login/?next= or from the redirect hops', () => {
    assert.equal(isLoginGate(LOGIN), true);
    assert.equal(isLoginGate(PIN_URL), false);
    assert.equal(pinIdBehindGate(LOGIN), PIN_ID);
    assert.equal(pinIdBehindGate('https://www.pinterest.com/login/', [SHORT, SHORTENER, SENT]), PIN_ID);
    assert.equal(pinIdBehindGate('https://www.pinterest.com/login/', [SHORT]), null);
  });

  it('extracts the pin instead of answering removed_or_private', async () => {
    const { stub, run } = extract(SHORT, (url) => {
      if (url === SHORT) return new Response(null, { status: 308, headers: { location: SHORTENER } });
      if (url === SHORTENER) return new Response(null, { status: 302, headers: { location: SENT } });
      if (url === SENT) return new Response(null, { status: 302, headers: { location: LOGIN } });
      if (url === LOGIN) return res('<html>Log in</html>', { url: LOGIN });
      if (url === PIN_URL) return res(coverPage(), { url: PIN_URL });
      if (resourceOptions(url, 'PinResource')) return res({ resource_response: { data: PIN_DATA } });
      return notFound();
    });
    const out = await run();
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.equal(out.ok && out.kind === 'pin' && out.meta.pinId, PIN_ID);
    assert.ok(stub.calls.includes(PIN_URL));
  });

  it('detects carousel slides in the page data', () => {
    assert.equal(htmlShowsMultiSlidePin(CAROUSEL_JSON), true);
    assert.equal(htmlShowsMultiSlidePin('{"carousel_data":{"id":"1","carousel_slots":[{"images":{}}]}}'), true);
    assert.equal(htmlShowsMultiSlidePin('{"carouselData":null}'), false);
    assert.equal(htmlShowsMultiSlidePin(coverPage()), false);
  });
});

// ── Localized pages: text for the two new /api/extract codes ──────────────

describe('island catalogs know rate_limited and upstream_unavailable', () => {
  it('maps both codes to catalog keys whose English is the server text', () => {
    assert.equal(apiErrorKey('rate_limited'), 'rate_limited');
    assert.equal(apiErrorKey('upstream_unavailable'), 'upstream_unavailable');
    assert.equal(EN_ISLAND.api.rate_limited, RATE_LIMITED_TEXT);
    assert.equal(EN_ISLAND.api.upstream_unavailable, UPSTREAM_UNAVAILABLE_TEXT);
    for (const key of ['rate_limited', 'upstream_unavailable'] as const) {
      assert.equal(API_ERROR_KIND[key], errorKind(EN_ISLAND.api[key]), key);
    }
  });
});
