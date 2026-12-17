/**
 * FUN-01 part 2: when Pinterest refuses (or fails) a board or profile page
 * or its pin feed, the extractor falls back to the public widget API
 * (widgets.pinterest.com/v3/pidgets/boards|users/…/pins/), marks the body as
 * partial, and keeps upstream_unavailable / collection_empty otherwise.
 * fetch() is stubbed with fixtures shaped like the live pidget answers.
 */
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { POST as extractRoute } from '../src/pages/api/extract';
import { extractPinterest } from '../src/lib/extract';
import { pidgetCollectionUrl } from '../src/lib/extract/upstream';
import { handleMcpRequest } from '../src/lib/mcp/http';
import { avatarCdn, img, makeFetch, notFound, res, resourceOptions } from './fixtures/extract/scenarios';
import type { Route } from './fixtures/extract/scenarios';

const SITE = 'https://pintdownload.app';
const BOARD = 'https://www.pinterest.com/pinterest/official-news/';
const PROFILE = 'https://www.pinterest.com/pinterest/';
const BOARD_PIDGET = 'https://widgets.pinterest.com/v3/pidgets/boards/pinterest/official-news/pins/';
const USER_PIDGET = 'https://widgets.pinterest.com/v3/pidgets/users/pinterest/pins/';
const REFUSED = { resource_response: { error: { http_status: 403, code: 6427, api_error_code: 6427, message: 'You are not permitted to access that resource.' } } };
const AVATAR_60 = 'https://i.pinimg.com/60x60_RS/1c/b5/61/1cb561c8e7b9c709f78d110a4b5f0863.jpg';

/** A pin row as the board and user pidgets send it (no videos, 236x/237x/564x images). */
function pidgetPin(n: number, extra: Record<string, unknown> = {}) {
  return {
    story_pin_data: null,
    id: `4246050711457${String(n).padStart(5, '0')}`,
    images: {
      '236x': { width: 236, height: 323, url: img('236x', 900 + n) },
      '237x': { width: 236, height: 323, url: img('236x', 900 + n) },
      '564x': { width: 564, height: 772, url: img('564x', 900 + n) },
    },
    pinner: { id: '424605208526455283', image_small_url: AVATAR_60, full_name: 'Pinterest', pin_count: 99358, profile_url: PROFILE },
    embed: null,
    is_video: false,
    link: null,
    repin_count: 0,
    attribution: null,
    description: `News &amp; notes ${n}`,
    dominant_color: '#38332e',
    ...extra,
  };
}

const OWNER = {
  id: '424605208526455283',
  image_small_url: AVATAR_60,
  full_name: 'Pinterest',
  pin_count: 99358,
  profile_url: PROFILE,
  about: 'Find your reason to go offline. &#128204;',
  follower_count: 6276252,
};

function boardPidget(count: number, pinCount = 50, extraPins: object[] = []) {
  return {
    status: 'success',
    code: 0,
    message: 'ok',
    endpoint_name: 'v3_pidget_get_board_pins',
    data: {
      pins: [...extraPins, ...Array.from({ length: count }, (_, i) => pidgetPin(i + 1))],
      board: { id: '424605139808122686', pin_count: pinCount, description: '', url: '/pinterest/official-news/', name: 'Official news', follower_count: 1 },
      user: OWNER,
    },
  };
}

function userPidget(count: number) {
  return {
    status: 'success',
    code: 0,
    message: 'ok',
    endpoint_name: 'v3_pidget_get_user_pins',
    data: { pins: Array.from({ length: count }, (_, i) => pidgetPin(100 + i)), user: OWNER },
  };
}

const boardPage = (redux = '') =>
  `<!DOCTYPE html><html><head><meta property="og:title" content="Official news">${redux}</head><body></body></html>`;
const publicBoardRedux = (pinCount: number) =>
  `<script type="application/json">${JSON.stringify({ initialReduxState: { boards: { b: { id: '424605139808122686', name: 'Official news', url: '/pinterest/official-news/', pin_count: pinCount, privacy: 'public' } } } })}</script>`;

function run(url: string, route: Route, opts: { maxCollectionPins?: number } = {}) {
  const stub = makeFetch(route);
  const out = extractPinterest({ url }, { fetchImpl: stub.fetch as any, upstreamRetryDelayMs: 0, ...opts });
  return { stub, out };
}

const count = (calls: string[], url: string) => calls.filter((c) => c === url).length;
const onlyPinterestHosts = (calls: string[]) =>
  calls.every((c) => /^https:\/\/(?:www\.pinterest\.com|widgets\.pinterest\.com|i\.pinimg\.com)\//.test(c));

let saved: { warn: typeof console.warn; error: typeof console.error; fetch: typeof fetch };
beforeEach(() => {
  saved = { warn: console.warn, error: console.error, fetch: globalThis.fetch };
  console.warn = () => {};
  console.error = () => {};
});
afterEach(() => {
  console.warn = saved.warn;
  console.error = saved.error;
  globalThis.fetch = saved.fetch;
});

describe('pidget collection URL', () => {
  it('builds the board and user endpoints on widgets.pinterest.com', () => {
    assert.equal(pidgetCollectionUrl('pinterest', 'official-news'), BOARD_PIDGET);
    assert.equal(pidgetCollectionUrl('pinterest'), USER_PIDGET);
    assert.equal(pidgetCollectionUrl('maker_one', 'caf%C3%A9'), 'https://widgets.pinterest.com/v3/pidgets/boards/maker_one/caf%C3%A9/pins/');
  });

  it('refuses segments that could change the path or host', () => {
    for (const bad of ['..', '.', 'a/b', 'a?b', 'a#b', 'a\\b', 'a b', '']) {
      assert.equal(pidgetCollectionUrl(bad), null, bad);
      assert.equal(pidgetCollectionUrl('pinterest', bad), null, bad);
    }
  });
});

describe('board fallback', () => {
  it('feed refused twice → one pidget call, 200 with the recent pins marked partial', async () => {
    const { stub, out } = run(BOARD, (url) => {
      if (url === BOARD) return res(boardPage(), { url: BOARD });
      if (resourceOptions(url, 'BoardFeedResource')) return res(REFUSED, { status: 403 });
      if (url === BOARD_PIDGET) return res(boardPidget(49, 50));
      return notFound();
    });
    const o = await out;
    assert.equal(o.ok, true, JSON.stringify(o));
    assert.ok(o.ok && o.kind === 'board');
    if (!o.ok || o.kind !== 'board') return;
    const b = o.body;
    assert.equal(b.is_board, true);
    assert.equal(b.board_title, 'Official news');
    assert.equal(b.board_url, BOARD);
    assert.equal(b.username, 'pinterest');
    assert.equal(b.pins.length, 49);
    assert.equal(b.pin_count, 49);
    assert.equal(b.is_partial, true);
    assert.equal(b.total_pin_count, 50);
    assert.deepEqual(b.pins[0], {
      pin_id: '424605071145700001',
      url: 'https://www.pinterest.com/pin/424605071145700001/',
      title: 'News & notes 1',
      image_url: img('1200x', 901),
      thumbnail_url: img('236x', 901),
      video_url: null,
      is_video: false,
    });
    assert.equal(count(stub.calls, BOARD_PIDGET), 1);
    assert.equal(stub.calls.filter((c) => resourceOptions(c, 'BoardFeedResource')).length, 2);
    assert.ok(onlyPinterestHosts(stub.calls), stub.calls.join('\n'));
    assert.deepEqual(Object.keys(o.meta), ['resolvedUrl', 'username', 'boardSlug']);
  });

  it('board page refused (no HTML at all) → pidget fallback', async () => {
    const { stub, out } = run(BOARD, (url) => {
      if (url === BOARD) return res('Too Many Requests', { status: 429 });
      if (url === BOARD_PIDGET) return res(boardPidget(3, 187));
      return notFound();
    });
    const o = await out;
    assert.equal(o.ok && o.kind, 'board', JSON.stringify(o));
    if (!o.ok || o.kind !== 'board') return;
    assert.equal(o.body.pins.length, 3);
    assert.equal(o.body.total_pin_count, 187);
    assert.equal(o.body.board_title, 'Official news');
    assert.equal(count(stub.calls, BOARD), 2);
    assert.equal(count(stub.calls, BOARD_PIDGET), 1);
  });

  it('feed answers 5xx (Pinterest failed, not refused) → pidget fallback', async () => {
    const { out } = run(BOARD, (url) => {
      if (url === BOARD) return res(boardPage(), { url: BOARD });
      if (resourceOptions(url, 'BoardFeedResource')) return res('oops', { status: 502 });
      if (url === BOARD_PIDGET) return res(boardPidget(5));
      return notFound();
    });
    const o = await out;
    assert.equal(o.ok && o.kind, 'board', JSON.stringify(o));
  });

  it('public board whose pins never arrive → pidget fallback instead of collection_unavailable', async () => {
    const { out } = run(BOARD, (url) => {
      if (url === BOARD) return res(boardPage(publicBoardRedux(50)), { url: BOARD });
      if (resourceOptions(url, 'BoardFeedResource')) return res({ resource_response: { data: [] } });
      if (url === BOARD_PIDGET) return res(boardPidget(4));
      return notFound();
    });
    const o = await out;
    assert.equal(o.ok && o.kind, 'board', JSON.stringify(o));
  });

  it('…and keeps collection_unavailable when the pidget has no pins either', async () => {
    const { stub, out } = run(BOARD, (url) => {
      if (url === BOARD) return res(boardPage(publicBoardRedux(50)), { url: BOARD });
      if (resourceOptions(url, 'BoardFeedResource')) return res({ resource_response: { data: [] } });
      if (url === BOARD_PIDGET) return res(boardPidget(0));
      return notFound();
    });
    const o = await out;
    assert.equal(o.ok === false && o.status, 503);
    assert.equal(o.ok === false && o.code, 'collection_unavailable');
    assert.equal(count(stub.calls, BOARD_PIDGET), 1);
  });

  it('pidget lists every pin of the board → is_partial false', async () => {
    const { out } = run(BOARD, (url) => {
      if (url === BOARD) return res(boardPage(), { url: BOARD });
      if (resourceOptions(url, 'BoardFeedResource')) return res(REFUSED, { status: 403 });
      if (url === BOARD_PIDGET) return res(boardPidget(7, 7));
      return notFound();
    });
    const o = await out;
    assert.ok(o.ok && o.kind === 'board');
    if (!o.ok || o.kind !== 'board') return;
    assert.equal(o.body.is_partial, false);
    assert.equal(o.body.total_pin_count, 7);
  });

  it('no pin count in the answer → is_partial true, no total_pin_count', async () => {
    const answer = boardPidget(2) as any;
    delete answer.data.board.pin_count;
    const { out } = run(BOARD, (url) => {
      if (url === BOARD) return res(boardPage(), { url: BOARD });
      if (resourceOptions(url, 'BoardFeedResource')) return res(REFUSED, { status: 403 });
      if (url === BOARD_PIDGET) return res(answer);
      return notFound();
    });
    const o = await out;
    assert.ok(o.ok && o.kind === 'board');
    if (!o.ok || o.kind !== 'board') return;
    assert.equal(o.body.is_partial, true);
    assert.equal('total_pin_count' in o.body, false);
  });

  it('keeps an animated GIF and a video flag the pidget gives; respects the pin cap', async () => {
    const gif = 'https://i.pinimg.com/originals/aa/bb/cc/aabbccaabbccaabbccaabbccaabbccaa.gif';
    const extra = [
      pidgetPin(90, { embed: { type: 'gif', src: gif, width: 480, height: 270 } }),
      pidgetPin(91, { is_video: true }),
      pidgetPin(92, { embed: { type: 'gif', src: 'https://evil.example/x.gif' } }),
    ];
    const { out } = run(
      BOARD,
      (url) => {
        if (url === BOARD) return res(boardPage(), { url: BOARD });
        if (resourceOptions(url, 'BoardFeedResource')) return res(REFUSED, { status: 403 });
        if (url === BOARD_PIDGET) return res(boardPidget(10, 50, extra));
        return notFound();
      },
      { maxCollectionPins: 4 },
    );
    const o = await out;
    assert.ok(o.ok && o.kind === 'board');
    if (!o.ok || o.kind !== 'board') return;
    assert.equal(o.body.pins.length, 4);
    assert.equal(o.body.pins[0].image_url, gif);
    assert.equal(o.body.pins[1].is_video, true);
    assert.equal(o.body.pins[1].video_url, null);
    assert.equal(o.body.pins[2].image_url, img('1200x', 992));
    assert.equal(o.body.is_partial, true);
  });
});

describe('profile fallback', () => {
  it('page refused → user pidget: pins, name and the largest avatar the CDN serves', async () => {
    const { stub, out } = run(PROFILE, (url, init) => {
      if (url === PROFILE) return res('Forbidden', { status: 403 });
      if (url === USER_PIDGET) return res(userPidget(42));
      return avatarCdn(url, init) ?? notFound();
    });
    const o = await out;
    assert.equal(o.ok && o.kind, 'profile', JSON.stringify(o));
    if (!o.ok || o.kind !== 'profile') return;
    const p = o.body;
    assert.equal(p.is_profile, true);
    assert.equal(p.is_board, false);
    assert.equal(p.profile_title, 'Pinterest');
    assert.equal(p.board_title, 'Pinterest');
    assert.equal(p.profile_url, PROFILE);
    assert.equal(p.username, 'pinterest');
    assert.equal(p.profile_avatar_url, 'https://i.pinimg.com/1200x/1c/b5/61/1cb561c8e7b9c709f78d110a4b5f0863.jpg');
    assert.deepEqual(p.boards, []);
    assert.equal(p.pins.length, 42);
    assert.equal(p.pin_count, 42);
    assert.equal(p.is_partial, true);
    assert.equal(p.total_pin_count, 99358);
    assert.equal(count(stub.calls, USER_PIDGET), 1);
    assert.ok(onlyPinterestHosts(stub.calls), stub.calls.join('\n'));
  });

  it('sign-in wall in front of the profile → user pidget', async () => {
    const LOGIN = 'https://www.pinterest.com/login/?next=%2Fpinterest%2F';
    const { out } = run(PROFILE, (url) => {
      if (url === PROFILE) return new Response(null, { status: 302, headers: { location: LOGIN } });
      if (url === LOGIN) return res('<html>Log in</html>', { url: LOGIN });
      if (url === USER_PIDGET) return res(userPidget(3));
      return notFound();
    });
    const o = await out;
    assert.equal(o.ok && o.kind, 'profile', JSON.stringify(o));
  });

  it('page fetch throws (network error) → user pidget', async () => {
    const { out } = run(PROFILE, (url) => {
      if (url === PROFILE) throw new TypeError('fetch failed');
      if (url === USER_PIDGET) return res(userPidget(2));
      return notFound();
    });
    const o = await out;
    assert.equal(o.ok && o.kind, 'profile', JSON.stringify(o));
  });
});

describe('no fallback, or the fallback refused too', () => {
  it('board feed and pidget both refused → 503 upstream_unavailable (pidget tried twice)', async () => {
    const { stub, out } = run(BOARD, (url) => {
      if (url === BOARD) return res(boardPage(), { url: BOARD });
      if (resourceOptions(url, 'BoardFeedResource')) return res(REFUSED, { status: 403 });
      if (url === BOARD_PIDGET) return res('Forbidden', { status: 403 });
      return notFound();
    });
    const o = await out;
    assert.equal(o.ok === false && o.status, 503);
    assert.equal(o.ok === false && o.code, 'upstream_unavailable');
    assert.equal(count(stub.calls, BOARD_PIDGET), 2);
  });

  it('profile page and pidget both refused → 503 upstream_unavailable', async () => {
    const { stub, out } = run(PROFILE, (url) => {
      if (url === PROFILE || url === USER_PIDGET) return res('Too Many Requests', { status: 429 });
      return notFound();
    });
    const o = await out;
    assert.equal(o.ok === false && o.code, 'upstream_unavailable');
    assert.equal(count(stub.calls, USER_PIDGET), 2);
  });

  it('genuinely empty board (Pinterest answered normally) → collection_empty, pidget never called', async () => {
    const { stub, out } = run(BOARD, (url) => {
      if (url === BOARD) return res(boardPage(), { url: BOARD });
      if (resourceOptions(url, 'BoardFeedResource')) return res({ resource_response: { data: [] } });
      if (url === BOARD_PIDGET) return res(boardPidget(5));
      return notFound();
    });
    const o = await out;
    assert.equal(o.ok === false && o.status, 400);
    assert.equal(o.ok === false && o.code, 'collection_empty');
    assert.equal(stub.calls.some((c) => c.startsWith('https://widgets.pinterest.com/v3/pidgets/boards/')), false);
  });

  it('private board (feed answers 404) → collection_empty, pidget never called', async () => {
    const { stub, out } = run(BOARD, (url) => {
      if (url === BOARD) return res(boardPage(), { url: BOARD });
      if (resourceOptions(url, 'BoardFeedResource')) return res({ resource_response: { error: { http_status: 404 } } }, { status: 404 });
      if (url === BOARD_PIDGET) return res(boardPidget(5));
      return notFound();
    });
    const o = await out;
    assert.equal(o.ok === false && o.code, 'collection_empty');
    assert.equal(count(stub.calls, BOARD_PIDGET), 0);
  });

  it('empty profile (Pinterest answered normally) → collection_empty, pidget never called', async () => {
    const { stub, out } = run(PROFILE, (url) => {
      if (url === PROFILE) return res('<html><head><meta property="og:title" content="Quiet (pinterest) - Profile | Pinterest"></head></html>', { url: PROFILE });
      if (resourceOptions(url, 'UserPinsResource')) return res({ resource_response: { data: [] } });
      if (url === USER_PIDGET) return res(userPidget(5));
      return notFound();
    });
    const o = await out;
    assert.equal(o.ok === false && o.code, 'collection_empty');
    assert.equal(count(stub.calls, USER_PIDGET), 0);
  });

  it('normal path with pins → no pidget call and no partial fields (body unchanged)', async () => {
    const feedPin = (n: number) => ({ id: String(5100000000000000 + n), images: { '236x': { url: img('236x', 700 + n) }, '564x': { url: img('564x', 700 + n) } }, grid_title: `Feed ${n}` });
    const { stub, out } = run(BOARD, (url) => {
      if (url === BOARD) return res(boardPage(), { url: BOARD });
      if (resourceOptions(url, 'BoardFeedResource')) return res({ resource_response: { data: [feedPin(1), feedPin(2)], bookmark: '-end-' } });
      if (url === BOARD_PIDGET) return res(boardPidget(5));
      return notFound();
    });
    const o = await out;
    assert.ok(o.ok && o.kind === 'board');
    if (!o.ok || o.kind !== 'board') return;
    assert.deepEqual(Object.keys(o.body), ['platform', 'is_board', 'is_profile', 'board_title', 'board_url', 'username', 'pins', 'pin_count']);
    assert.equal(count(stub.calls, BOARD_PIDGET), 0);
  });

  it('a non-board page that fails stays on the old path (no pidget call)', async () => {
    const { stub, out } = run('https://www.pinterest.com/pin/772719248566363377/', () => res('Forbidden', { status: 403 }));
    const o = await out;
    assert.equal(o.ok === false && o.code, 'upstream_unavailable');
    assert.equal(stub.calls.some((c) => c.startsWith('https://widgets.pinterest.com/v3/pidgets/boards/') || c.startsWith('https://widgets.pinterest.com/v3/pidgets/users/')), false);
  });
});

describe('POST /api/extract on the fallback', () => {
  it('answers 200 with is_partial and total_pin_count', async () => {
    globalThis.fetch = makeFetch((url) => {
      if (url === BOARD) return res(boardPage(), { url: BOARD });
      if (resourceOptions(url, 'BoardFeedResource')) return res('Bad Gateway', { status: 502 });
      if (url === BOARD_PIDGET) return res(boardPidget(49, 50));
      return notFound();
    }).fetch as typeof fetch;
    const request = new Request(`${SITE}/api/extract`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: SITE },
      body: JSON.stringify({ url: BOARD }),
    });
    const response: Response = await (extractRoute as any)({ request, locals: { runtime: { env: {} } } });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.is_board, true);
    assert.equal(body.pin_count, 49);
    assert.equal(body.is_partial, true);
    assert.equal(body.total_pin_count, 50);
  });
});

// ── MCP list tools on fallback data ────────────────────────────────────────

const limiter = () => ({ limit: async () => ({ success: true }) });
const mcpEnv = () => ({ MCP_REQUEST_LIMITER: limiter(), MCP_TOOL_LIMITER: limiter(), MCP_UPSTREAM_LIMITER: limiter() });
let rpcId = 1;

async function callTool(name: string, args: Record<string, unknown>) {
  const response = await handleMcpRequest(
    new Request(`${SITE}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'cf-connecting-ip': '203.0.113.7',
        'mcp-protocol-version': '2025-06-18',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: rpcId++, method: 'tools/call', params: { name, arguments: args } }),
    }),
    mcpEnv(),
  );
  assert.equal(response.status, 200);
  const text = await response.text();
  const message = (response.headers.get('content-type') || '').includes('text/event-stream')
    ? JSON.parse(text.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join(''))
    : JSON.parse(text);
  const result = message.result;
  assert.notEqual(result.isError, true, JSON.stringify(result).slice(0, 500));
  assert.equal(result.content[0].text, JSON.stringify(result.structuredContent));
  assert.ok(!/Output validation error/.test(result.content[0].text));
  return result.structuredContent;
}

describe('MCP list tools on fallback data', () => {
  it('list_pinterest_board_pins: valid output, pages through the recent pins, says it is partial', async () => {
    globalThis.fetch = makeFetch((url) => {
      if (url === BOARD) return res(boardPage(), { url: BOARD });
      if (resourceOptions(url, 'BoardFeedResource')) return res('Bad Gateway', { status: 502 });
      if (url === BOARD_PIDGET) return res(boardPidget(3, 187));
      return notFound();
    }).fetch as typeof fetch;
    const a = await callTool('list_pinterest_board_pins', { url: BOARD, limit: 2 });
    assert.equal(a.returned, 2);
    assert.equal(a.has_more, true);
    assert.equal(a.untrusted_text.board_title, 'Official news');
    assert.ok(a.pins.every((p: any) => p.download_url.startsWith(`${SITE}/api/download?url=`)));
    assert.equal(a.partial.total_pin_count, 187);
    assert.match(a.partial.note, /only the most recent pins it shows publicly \(the board has 187\)/);
    const b = await callTool('list_pinterest_board_pins', { url: BOARD, limit: 2, cursor: a.next_cursor });
    assert.equal(b.returned, 1);
    assert.equal(b.has_more, false);
    assert.ok(b.partial);
  });

  it('list_pinterest_profile_pins: valid output with avatar and partial note (page refused)', async () => {
    globalThis.fetch = makeFetch((url, init) => {
      if (url === PROFILE) return res('Too Many Requests', { status: 429 });
      if (url === USER_PIDGET) return res(userPidget(5));
      return avatarCdn(url, init) ?? notFound();
    }).fetch as typeof fetch;
    const s = await callTool('list_pinterest_profile_pins', { url: '@pinterest', limit: 3 });
    assert.equal(s.profile.username, 'pinterest');
    assert.ok(s.profile.avatar_url.includes('/1200x/'));
    assert.deepEqual(s.boards, []);
    assert.equal(s.returned, 3);
    assert.equal(s.has_more, true);
    assert.equal(s.untrusted_text.profile_title, 'Pinterest');
    assert.equal(s.partial.total_pin_count, 99358);
    assert.match(s.partial.note, /profile's full pin list/);
  });

  it('a normal board result has no partial field', async () => {
    const feedPin = (n: number) => ({ id: String(5100000000000000 + n), images: { '564x': { url: img('564x', 700 + n) } }, grid_title: `Feed ${n}` });
    globalThis.fetch = makeFetch((url) => {
      if (url === BOARD) return res(boardPage(), { url: BOARD });
      if (resourceOptions(url, 'BoardFeedResource')) return res({ resource_response: { data: [feedPin(1), feedPin(2)], bookmark: '-end-' } });
      return notFound();
    }).fetch as typeof fetch;
    const s = await callTool('list_pinterest_board_pins', { url: BOARD });
    assert.equal(s.returned, 2);
    assert.equal('partial' in s, false);
  });
});
