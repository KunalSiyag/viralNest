/**
 * Extraction monitor, run every hour by .github/workflows/monitor.yml.
 *
 * Sends one known-good public Pinterest link per format through /api/extract,
 * checks the result has the expected shape, then fetches the first KiB of one
 * file from it through /api/download. Any check that still fails after one
 * retry makes the script exit 1, which fails the scheduled run, and GitHub
 * emails the person who last changed the workflow's cron line.
 *
 *   node scripts/monitor-extract.mjs                    every check against https://pintdownload.app
 *   node scripts/monitor-extract.mjs carousel gif       only the named checks
 *   BASE_URL=http://localhost:8787 node scripts/monitor-extract.mjs    against `npm run preview`
 *
 * Node 22 built-ins only, so the workflow needs no npm ci. One run is 7
 * extracts and 7 one-KiB ranged downloads, sent one at a time about 2 s apart,
 * plus one retry for each check that failed.
 */
import { appendFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

/**
 * Known-good public links, one per check. When a check keeps failing, open its
 * link on pinterest.com: if the pin or board is gone, private, or no longer a
 * GIF/video/carousel, replace the URL here with another public link of the same
 * kind. Board, profile and profile picture use Pinterest's own account; the
 * pins are the ones the December 2026 audit downloaded end to end on production.
 */
const MONITOR_LINKS = {
  image: 'https://www.pinterest.com/pin/297378381667202179/',
  video: 'https://www.pinterest.com/pin/500673683596465035/',
  gif: 'https://www.pinterest.com/pin/763782418027902750/',
  // Also the homepage's example pin. Five slides; one means the cover came back alone.
  carousel: 'https://www.pinterest.com/pin/112027111109431342/',
  board: 'https://www.pinterest.com/pinterest/official-news/',
  profile: 'https://www.pinterest.com/pinterest/',
  avatar: 'https://www.pinterest.com/pinterest/',
};

const BASE_URL = (process.env.BASE_URL || 'https://pintdownload.app').trim().replace(/\/+$/, '');
/** Never put "pinterest" in it: /api/extract answers 403 to BLOCKED_USER_AGENTS (src/lib/extract/constants.ts). */
const USER_AGENT = 'PintDownload-Monitor/1.0 (+https://github.com/KunalSiyag/viralNest)';
const GAP_MS = 2000;
const RETRY_DELAY_MS = 30_000;
const EXTRACT_TIMEOUT_MS = 45_000;
const DOWNLOAD_TIMEOUT_MS = 20_000;
/** Whole-run budget, inside the workflow's timeout-minutes: 10, so a slow run still fails instead of being cancelled. */
const RUN_BUDGET_MS = 8 * 60_000;
const RANGE = 'bytes=0-1023';
/** Stop reading a download here in case the server ignores Range and sends the whole file. */
const MAX_BODY_BYTES = 64 * 1024;

class CheckFailure extends Error {}

function need(condition, message) {
  if (!condition) throw new CheckFailure(message);
}

const isPinimg = (url) => typeof url === 'string' && /^https:\/\/[a-z0-9.-]*\.pinimg\.com\//i.test(url);
const isGif = (url) => /\.gif(?:[?#]|$)/i.test(url);

function slideKind(item) {
  if (item?.type === 'video') return 'video';
  return item?.type === 'gif' || isGif(item?.url ?? '') ? 'gif' : 'image';
}

function firstPin(body) {
  const pins = Array.isArray(body.pins) ? body.pins : [];
  need(pins.length > 0, 'pins is empty');
  const pin = pins.find((p) => isPinimg(p?.image_url));
  need(pin, `none of the ${pins.length} pins has a pinimg image_url`);
  return { url: pin.image_url, kind: 'image', facts: `${pins.length} pins` };
}

/** A board or profile served by the widget API fallback passes, with a warning: Pinterest refused the full list. */
function collectionPin(body) {
  const file = firstPin(body);
  if (!body.is_partial) return file;
  const total = Number.isInteger(body.total_pin_count) ? ` of ${body.total_pin_count}` : '';
  return { ...file, warning: `Pinterest refused the full pin list; the widget API fallback listed ${body.pins.length}${total} pins` };
}

/**
 * pick(body) checks the /api/extract body and returns the file to download:
 * its URL, the kind of file expected (image, gif or video) and a short note.
 */
const CHECKS = [
  {
    name: 'image',
    pick(body) {
      need(isPinimg(body.image_url), 'no pinimg image_url');
      return { url: body.image_url, kind: 'image', facts: 'image pin' };
    },
  },
  {
    name: 'video',
    pick(body) {
      need(body.is_video === true, `is_video is ${body.is_video}`);
      need(isPinimg(body.video_url), 'no pinimg video_url');
      const labels = Array.isArray(body.qualities) ? body.qualities.map((q) => q?.label).filter(Boolean) : [];
      return { url: body.video_url, kind: 'video', facts: `video pin${labels.length ? `, ${labels.join('/')}` : ''}` };
    },
  },
  {
    name: 'gif',
    pick(body) {
      need(body.is_gif === true, `is_gif is ${body.is_gif}`);
      const items = Array.isArray(body.media_items) ? body.media_items : [];
      const url = [body.image_url, ...items.map((item) => item?.url)].find((u) => isPinimg(u) && isGif(u));
      need(url, 'no .gif URL in image_url or media_items');
      return { url, kind: 'gif', facts: 'animated GIF pin' };
    },
  },
  {
    name: 'carousel',
    pick(body) {
      const items = Array.isArray(body.media_items) ? body.media_items : [];
      need(
        body.media_count > 1 && items.length > 1,
        `media_count is ${body.media_count}: only the cover came back, not the slides`,
      );
      need(isPinimg(items[1]?.url), 'slide 2 has no pinimg URL');
      return { url: items[1].url, kind: slideKind(items[1]), facts: `${body.media_count} slides, fetched slide 2` };
    },
  },
  {
    name: 'board',
    pick(body) {
      need(body.is_board === true, 'not a board result');
      return collectionPin(body);
    },
  },
  {
    name: 'profile',
    pick(body) {
      need(body.is_profile === true && body.is_board === false, 'not a profile result');
      return collectionPin(body);
    },
  },
  {
    name: 'avatar',
    intent: 'avatar',
    pick(body) {
      need(isPinimg(body.profile_avatar_url), 'no pinimg profile_avatar_url');
      return { url: body.profile_avatar_url, kind: 'image', facts: 'profile picture' };
    },
  },
];

/** What a downloaded file must look like, by kind: its Content-Type and its first bytes. */
const EXPECTED = {
  image: { type: /^image\//, magic: ['JPEG', 'PNG', 'GIF', 'WebP', 'AVIF'] },
  gif: { type: /^image\/gif$/, magic: ['GIF'] },
  video: { type: /^video\//, magic: ['MP4', 'WebM'] },
};

/** Hints printed next to /api/extract error codes and statuses. */
const HINTS = {
  access_denied: "the monitor's User-Agent matched BLOCKED_USER_AGENTS",
  origin_denied: "the Origin check rejected BASE_URL's origin",
  upstream_unavailable: 'Pinterest refused or throttled the Worker',
  collection_unavailable: 'Pinterest did not hand over the pins',
  removed_or_private: 'if pinterest.com shows the link as gone or private, replace it in MONITOR_LINKS',
  no_media: 'if the link still works on pinterest.com, Pinterest is refusing the Worker',
  collection_empty: 'if the link still works on pinterest.com, Pinterest is refusing the Worker',
  avatar_not_found: 'if the profile still works on pinterest.com, Pinterest is refusing the Worker',
  429: "PintDownload's own rate limit",
};

let origin;
try {
  const parsed = new URL(BASE_URL);
  if (!/^https?:$/.test(parsed.protocol)) throw new Error('not http(s)');
  origin = parsed.origin;
} catch {
  console.error(`BASE_URL must be an http(s) URL, got "${BASE_URL}"`);
  process.exit(2);
}

const HEADERS = {
  'User-Agent': USER_AGENT,
  Origin: origin,
  Referer: `${BASE_URL}/`,
};

const deadline = Date.now() + RUN_BUDGET_MS;
let lastRequestEnd = 0;

/** One request at a time, GAP_MS apart, each bounded by its timeout and the run budget. */
async function paced(timeoutMs, send) {
  const wait = lastRequestEnd + GAP_MS - Date.now();
  if (wait > 0) await sleep(wait);
  const left = deadline - Date.now();
  need(left > 1000, 'skipped: the run time budget is used up');
  const ms = Math.min(timeoutMs, left);
  const started = performance.now();
  try {
    return { ...(await send(AbortSignal.timeout(ms))), ms: performance.now() - started };
  } catch (err) {
    if (err instanceof CheckFailure) throw err;
    if (err?.name === 'TimeoutError') throw new CheckFailure(`no answer within ${Math.round(ms / 1000)} s`);
    const cause = err?.cause?.code || err?.cause?.message;
    throw new CheckFailure(`request failed: ${err?.message || err}${cause ? ` (${cause})` : ''}`);
  } finally {
    lastRequestEnd = Date.now();
  }
}

const secs = (ms) => `${(ms / 1000).toFixed(1)} s`;
const checks = (n) => `${n} check${n === 1 ? '' : 's'}`;
const bytes = (n) => `${n.toLocaleString('en-US')} B`;
const oneLine = (text, max = 160) => String(text).replace(/\s+/g, ' ').trim().slice(0, max);

/** Cloudflare's ray id and challenge marker, for matching a failure in the Workers logs. */
function edgeInfo(res) {
  const parts = [];
  const mitigated = res.headers.get('cf-mitigated');
  if (mitigated) parts.push(`cf-mitigated: ${mitigated}`);
  const ray = res.headers.get('cf-ray');
  if (ray) parts.push(`cf-ray ${ray}`);
  return parts.length ? ` [${parts.join(', ')}]` : '';
}

function redirectFailure(res) {
  const location = res.headers.get('location') || '?';
  return new CheckFailure(`HTTP ${res.status} redirect to ${location}; point BASE_URL at the final origin`);
}

async function extract(check, result) {
  const payload = check.intent ? { url: result.link, intent: check.intent } : { url: result.link };
  const { res, text, ms } = await paced(EXTRACT_TIMEOUT_MS, async (signal) => {
    const res = await fetch(`${BASE_URL}/api/extract`, {
      method: 'POST',
      redirect: 'manual',
      headers: { ...HEADERS, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(payload),
      signal,
    });
    return { res, text: await res.text() };
  });
  result.extract = `${res.status} in ${secs(ms)}`;
  if (res.status >= 300 && res.status < 400) throw redirectFailure(res);

  let body;
  try {
    body = JSON.parse(text);
  } catch {
    const title = text.match(/<title>([^<]*)<\/title>/i)?.[1];
    throw new CheckFailure(`HTTP ${res.status}, not JSON: "${oneLine(title ?? text, 100)}"${edgeInfo(res)}`);
  }
  if (!res.ok) {
    const hint = HINTS[body?.code] || HINTS[res.status];
    throw new CheckFailure(
      `HTTP ${res.status} ${body?.code ?? 'no code'}: ${oneLine(body?.error ?? text)}${hint ? ` (${hint})` : ''}${edgeInfo(res)}`,
    );
  }
  need(body && typeof body === 'object' && !Array.isArray(body), 'the response is not a JSON object');
  return body;
}

async function readPrefix(res) {
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (size < MAX_BODY_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.byteLength;
    }
  } finally {
    reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks, size);
}

function sniff(buf) {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'JPEG';
  if (buf.length >= 8 && buf.toString('latin1', 0, 8) === '\x89PNG\r\n\x1a\n') return 'PNG';
  if (buf.length >= 6 && /^GIF8[79]a$/.test(buf.toString('latin1', 0, 6))) return 'GIF';
  if (buf.length >= 12 && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'WebP';
  if (buf.length >= 12 && buf.toString('latin1', 4, 8) === 'ftyp') {
    return /^avi[fs]$/.test(buf.toString('latin1', 8, 12)) ? 'AVIF' : 'MP4';
  }
  if (buf.length >= 4 && buf.readUInt32BE(0) === 0x1a45dfa3) return 'WebM';
  return null;
}

const DEFAULT_EXT = { image: 'jpg', gif: 'gif', video: 'mp4' };

async function download(check, file, result) {
  const ext = file.url.match(/\.([a-z0-9]{2,5})(?:[?#]|$)/i)?.[1]?.toLowerCase() || DEFAULT_EXT[file.kind];
  const query = new URLSearchParams({ url: file.url, filename: `pintdownload-monitor-${check.name}.${ext}` });
  const { res, buf, ms } = await paced(DOWNLOAD_TIMEOUT_MS, async (signal) => {
    const res = await fetch(`${BASE_URL}/api/download?${query}`, {
      redirect: 'manual',
      headers: { ...HEADERS, Accept: '*/*', Range: RANGE },
      signal,
    });
    return { res, buf: await readPrefix(res) };
  });
  const type = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  result.download = `${res.status} in ${secs(ms)}`;
  if (res.status >= 300 && res.status < 400) throw redirectFailure(res);
  if (res.status !== 200 && res.status !== 206) {
    const hint = HINTS[res.status];
    throw new CheckFailure(
      `HTTP ${res.status}: "${oneLine(buf.toString('utf8'), 100)}"${hint ? ` (${hint})` : ''}${edgeInfo(res)}`,
    );
  }
  need(buf.length > 0, `HTTP ${res.status} with an empty body`);

  const expected = EXPECTED[file.kind];
  const magic = sniff(buf);
  need(
    expected.type.test(type),
    `Content-Type is "${type || 'missing'}", expected ${file.kind === 'gif' ? 'image/gif' : `${file.kind}/*`}`,
  );
  need(
    expected.magic.includes(magic),
    `body starts with ${magic ?? `0x${buf.subarray(0, 8).toString('hex')}`}, expected ${expected.magic.join('/')}`,
  );
  const total =
    res.status === 206
      ? res.headers.get('content-range')?.match(/\/(\d+)$/)?.[1]
      : res.headers.get('content-length');
  result.download += `, ${type}, ${magic}, ${bytes(buf.length)}${total ? ` of ${bytes(Number(total))}` : ''}`;
}

async function runCheck(check, attempt) {
  const result = { name: check.name, link: MONITOR_LINKS[check.name], attempt, ok: false, extract: '', download: '' };
  try {
    const body = await extract(check, result);
    const file = check.pick(body);
    result.facts = file.facts;
    result.warning = file.warning;
    result.file = file.url;
    await download(check, file, result);
    result.ok = true;
  } catch (err) {
    result.error = err instanceof CheckFailure ? err.message : `monitor bug: ${err?.stack || err}`;
  }
  printResult(result);
  return result;
}

function printResult(r) {
  const status = r.ok ? 'PASS' : 'FAIL';
  const steps = [r.extract && `extract ${r.extract}`, r.download && `download ${r.download}`].filter(Boolean).join(' | ');
  console.log(`${status}  ${r.name.padEnd(8)} ${r.attempt > 1 ? '(retry) ' : ''}${steps}`.trimEnd());
  if (r.facts) console.log(`      ${''.padEnd(8)} ${r.facts}`);
  if (r.warning) console.log(`      ${''.padEnd(8)} warning: ${r.warning}`);
  if (r.error) console.log(`      ${''.padEnd(8)} error: ${r.error}`);
  console.log(`      ${''.padEnd(8)} link: ${r.link}`);
  if (r.file) console.log(`      ${''.padEnd(8)} file: ${r.file}`);
}

const inActions = process.env.GITHUB_ACTIONS === 'true';
const escapeData = (s) => String(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
const escapeProperty = (s) => escapeData(s).replace(/:/g, '%3A').replace(/,/g, '%2C');
function annotate(level, title, message) {
  if (inActions) console.log(`::${level} title=${escapeProperty(title)}::${escapeData(message)}`);
}

const cell = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim();

function writeSummary(results, elapsedMs) {
  const file = process.env.GITHUB_STEP_SUMMARY;
  if (!file) return;
  const failed = results.filter((r) => !r.ok);
  const heading = failed.length ? `${failed.length} of ${checks(results.length)} failed` : `all ${checks(results.length)} passed`;
  const lines = [
    `### Extraction monitor: ${heading}`,
    '',
    `Ran against ${BASE_URL} at ${new Date().toISOString().replace(/\.\d+Z$/, 'Z')} in ${secs(elapsedMs)}. ` +
      'The links are `MONITOR_LINKS` in scripts/monitor-extract.mjs.',
    '',
    '| Check | Result | Extract | Download | Detail |',
    '| --- | --- | --- | --- | --- |',
    ...results.map((r) => {
      const result = r.ok ? `${r.firstError ? 'PASS on retry' : 'PASS'}${r.warning ? ' (partial)' : ''}` : 'FAIL';
      const detail = r.ok
        ? [r.facts, r.warning, r.firstError && `first try: ${r.firstError}`].filter(Boolean).join('; ')
        : r.error;
      return `| [${r.name}](${r.link}) | ${result} | ${cell(r.extract)} | ${cell(r.download)} | ${cell(detail)} |`;
    }),
    '',
  ];
  appendFileSync(file, lines.join('\n'));
}

async function main() {
  const names = process.argv.slice(2);
  const unknown = names.filter((name) => !CHECKS.some((check) => check.name === name));
  if (unknown.length) {
    console.error(`Unknown check: ${unknown.join(', ')}. Checks: ${CHECKS.map((check) => check.name).join(', ')}`);
    process.exit(2);
  }
  const selected = names.length ? CHECKS.filter((check) => names.includes(check.name)) : CHECKS;
  const started = Date.now();
  console.log(`Extraction monitor: ${checks(selected.length)} against ${BASE_URL} (Origin ${origin}, Node ${process.version})\n`);

  const results = [];
  for (const check of selected) results.push(await runCheck(check, 1));

  const failed = results.filter((r) => !r.ok);
  if (failed.length) {
    if (deadline - Date.now() > RETRY_DELAY_MS + EXTRACT_TIMEOUT_MS) {
      console.log(`\nRetrying ${failed.map((r) => r.name).join(', ')} once, in ${RETRY_DELAY_MS / 1000} s.\n`);
      await sleep(RETRY_DELAY_MS);
      for (const first of failed) {
        const retry = await runCheck(selected.find((check) => check.name === first.name), 2);
        results[results.indexOf(first)] = { ...retry, firstError: first.error };
      }
    } else {
      console.log('\nNo time left in the run budget for retries.');
    }
  }

  const stillFailed = results.filter((r) => !r.ok);
  for (const r of results) {
    if (!r.ok) annotate('error', `${r.name} check failed`, `${r.error} (${r.link})`);
    else if (r.firstError) annotate('warning', `${r.name} check passed on retry`, `First try: ${r.firstError} (${r.link})`);
    if (r.ok && r.warning) annotate('warning', `${r.name} check passed on the fallback`, `${r.warning} (${r.link})`);
  }
  writeSummary(results, Date.now() - started);
  console.log(
    `\n${results.length - stillFailed.length} of ${checks(results.length)} passed in ${secs(Date.now() - started)}` +
      (stillFailed.length ? `; failed: ${stillFailed.map((r) => r.name).join(', ')}` : ''),
  );
  process.exitCode = stillFailed.length ? 1 : 0;
}

await main();
