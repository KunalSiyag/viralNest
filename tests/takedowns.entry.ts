/**
 * LEGAL-01 takedowns (src/lib/takedowns.ts): the blocked-pin list in Workers
 * KV, the 451 'blocked' answer on /api/extract and in MCP (also through a
 * pin.it link), and blocked pins left out of board results.
 * No live network: fetch and the KV binding are stubbed.
 */
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { env as workerEnv } from 'cloudflare:workers';
import { POST as extractRoute } from '../src/pages/api/extract';
import { extractPinterest } from '../src/lib/extract';
import { handleMcpRequest } from '../src/lib/mcp/http';
import { TAKEDOWN_CACHE_TTL, TAKEDOWN_KEY, parseTakedowns, takedownLookup } from '../src/lib/takedowns';
import {
  BOARD_HTML_IDS,
  BOARD_PAGE_IDS,
  BOARD_URL,
  IMAGE_PIN_ID,
  IMAGE_PIN_URL,
  SCENARIOS,
  boardRoutes,
  makeFetch,
  notFound,
} from './fixtures/extract/scenarios';
import type { Route } from './fixtures/extract/scenarios';

const SITE = 'https://pintdownload.app';
const BLOCKED_TEXT = 'This content has been removed upon author request.';

let realFetch: typeof fetch;
let saved: { warn: typeof console.warn; error: typeof console.error };
let warnings: unknown[][] = [];
beforeEach(() => {
  realFetch = globalThis.fetch;
  saved = { warn: console.warn, error: console.error };
  warnings = [];
  console.warn = (...args: unknown[]) => void warnings.push(args);
  console.error = () => {};
});
afterEach(() => {
  globalThis.fetch = realFetch;
  console.warn = saved.warn;
  console.error = saved.error;
});

/** Workers KV stand-in holding the list; counts reads. */
function kv(list: string | null | Error) {
  const reads: { key: string; cacheTtl?: number }[] = [];
  return {
    reads,
    async get(key: string, options?: { cacheTtl?: number }) {
      reads.push({ key, cacheTtl: options?.cacheTtl });
      if (list instanceof Error) throw list;
      return key === TAKEDOWN_KEY ? list : null;
    },
  };
}

function route(name: string): Route {
  const scenario = SCENARIOS.find((s) => s.name === name);
  assert.ok(scenario, name);
  return scenario.route;
}

const imagePin = route('07_pinresource_image');

describe('LEGAL-01 takedown list', () => {
  it('reads the first word of each line as a pin id and skips notes, blank lines and # lines', () => {
    const ids = parseTakedowns(
      [
        '123456789012345678 2026-12-17 DMCA notice, Example Ltd',
        '',
        '  42\t author request',
        '# 777 a note line',
        'e1_AfqPShw-z9uqsqxb1K_vm 2026-12-18 same pin as shown in a board',
        '31415\r',
        '271828',
      ].join('\n'),
    );
    assert.deepEqual([...ids].sort(), ['123456789012345678', '271828', '31415', '42', 'e1_AfqPShw-z9uqsqxb1K_vm']);
    assert.equal(parseTakedowns('').size, 0);
  });

  it('has no lookup without the binding, so nothing is blocked', () => {
    assert.equal(takedownLookup(undefined), undefined);
    assert.equal(takedownLookup({}), undefined);
    assert.equal(takedownLookup({ TAKEDOWNS: {} }), undefined);
  });

  it('reads the list once per lookup, through the edge cache', async () => {
    const store = kv('1\n2\n');
    const isTakenDown = takedownLookup({ TAKEDOWNS: store })!;
    assert.deepEqual(await Promise.all(['1', '2', '3', '1'].map(isTakenDown)), [true, true, false, true]);
    assert.deepEqual(store.reads, [{ key: TAKEDOWN_KEY, cacheTtl: TAKEDOWN_CACHE_TTL }]);
  });

  it('lets every pin through when the key is missing or KV fails', async () => {
    assert.equal(await takedownLookup({ TAKEDOWNS: kv(null) })!('1'), false);
    assert.equal(await takedownLookup({ TAKEDOWNS: kv(new Error('KV down')) })!('1'), false);
    assert.ok(warnings.some((w) => w[0] === 'takedown_lookup_error'));
  });
});

describe('LEGAL-01 blocked pins', () => {
  const lookup = (list: string) => takedownLookup({ TAKEDOWNS: kv(list) });

  it('answers 451 blocked for a pin link without asking Pinterest', async () => {
    const stub = makeFetch(imagePin);
    const out = await extractPinterest({ url: IMAGE_PIN_URL }, { fetchImpl: stub.fetch as any, isTakenDown: lookup(`${IMAGE_PIN_ID} notice`) });
    assert.deepEqual(out, { ok: false, status: 451, code: 'blocked', error: BLOCKED_TEXT });
    assert.deepEqual(stub.calls, []);
  });

  it('answers 451 blocked for a pin.it link that lands on the pin', async () => {
    const SHORT = 'https://pin.it/Blocked1';
    const stub = makeFetch((url, init) =>
      url === SHORT ? new Response(null, { status: 302, headers: { location: IMAGE_PIN_URL } }) : imagePin(url, init),
    );
    const out = await extractPinterest({ url: SHORT }, { fetchImpl: stub.fetch as any, isTakenDown: lookup(IMAGE_PIN_ID) });
    assert.equal(out.ok, false);
    assert.equal(!out.ok && out.code, 'blocked');
    assert.equal(!out.ok && out.status, 451);
    assert.deepEqual(stub.calls, [SHORT, IMAGE_PIN_URL], 'only the short-link hops, no page or API call for the pin');
  });

  it('answers 451 blocked for a link with Pinterest\'s e1_… form of the id', async () => {
    const stub = makeFetch(imagePin);
    const link = 'https://www.pinterest.com/pin/e1_AfqPShw-z9uqsqxb1K_vm/';
    const out = await extractPinterest({ url: link }, { fetchImpl: stub.fetch as any, isTakenDown: lookup('e1_AfqPShw-z9uqsqxb1K_vm') });
    assert.equal(!out.ok && out.code, 'blocked');
    assert.deepEqual(stub.calls, []);
  });

  it('serves pins that are not on the list', async () => {
    const stub = makeFetch(imagePin);
    const out = await extractPinterest({ url: IMAGE_PIN_URL }, { fetchImpl: stub.fetch as any, isTakenDown: lookup('1\n2') });
    assert.equal(out.ok, true, JSON.stringify(out));
  });

  it('leaves blocked pins out of a board', async () => {
    const routes = boardRoutes({ htmlIds: BOARD_HTML_IDS, pageIds: BOARD_PAGE_IDS });
    const open = await extractPinterest({ url: BOARD_URL }, { fetchImpl: makeFetch(routes).fetch as any });
    assert.equal(open.ok && open.kind, 'board', JSON.stringify(open));
    const all = open.ok && open.kind === 'board' ? open.body.pins.map((p) => p.pin_id) : [];
    const gone = [BOARD_HTML_IDS[1], BOARD_PAGE_IDS[0]];
    assert.ok(gone.every((id) => all.includes(id)), `fixture lists ${gone.join(', ')}`);

    const out = await extractPinterest({ url: BOARD_URL }, { fetchImpl: makeFetch(routes).fetch as any, isTakenDown: lookup(gone.join('\n')) });
    assert.equal(out.ok && out.kind, 'board');
    const body = out.ok && out.kind === 'board' ? out.body : null;
    assert.deepEqual(body?.pins.map((p) => p.pin_id), all.filter((id) => !gone.includes(id)));
    assert.equal(body?.pin_count, all.length - gone.length);
  });

  it('POST /api/extract answers 451 with code blocked', async () => {
    globalThis.fetch = makeFetch(imagePin).fetch as typeof fetch;
    const env = workerEnv as Record<string, unknown>;
    env.TAKEDOWNS = kv(IMAGE_PIN_ID);
    try {
      const response: Response = await (extractRoute as any)({
        request: new Request(`${SITE}/api/extract`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: SITE },
          body: JSON.stringify({ url: IMAGE_PIN_URL }),
        }),
        locals: {},
      });
      assert.equal(response.status, 451);
      assert.deepEqual(await response.json(), { error: BLOCKED_TEXT, code: 'blocked' });
    } finally {
      delete env.TAKEDOWNS;
    }
  });

  it('MCP get_pinterest_pin_media answers the blocked error', async () => {
    globalThis.fetch = makeFetch(imagePin).fetch as typeof fetch;
    const allow = () => ({ limit: async () => ({ success: true }) });
    const response = await handleMcpRequest(
      new Request(`${SITE}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'cf-connecting-ip': '203.0.113.9',
          'mcp-protocol-version': '2025-06-18',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_pinterest_pin_media', arguments: { url: IMAGE_PIN_URL } } }),
      }),
      { MCP_REQUEST_LIMITER: allow(), MCP_TOOL_LIMITER: allow(), MCP_UPSTREAM_LIMITER: allow(), TAKEDOWNS: kv(IMAGE_PIN_ID) },
    );
    assert.equal(response.status, 200);
    const text = await response.text();
    const message = (response.headers.get('content-type') || '').includes('text/event-stream')
      ? JSON.parse(text.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join(''))
      : JSON.parse(text);
    assert.equal(message.result.isError, true);
    assert.equal(JSON.parse(message.result.content[0].text).error.code, 'blocked');
  });
});
