/**
 * Content-Security-Policy for the static pages, written into dist/_headers.
 *
 * Runs from the astro:build:done hook in astro.config.mjs, so every
 * `astro build` gets it (npm run build, npm run preview, npm run deploy and
 * CI). Run it by hand with `node scripts/csp-headers.mjs` after a build.
 *
 * public/_headers carries the rules with a {{CSP_SCRIPT_POLICY}} placeholder.
 * This script reads every built page (each .html file under dist/), hashes
 * each unique inline script the browser would execute (JSON-LD and other data
 * blocks need no hash), and writes dist/_headers with
 *   script-src 'self' 'sha256-…' … <edge script hosts>; object-src 'none'; base-uri 'self'
 * in place of the placeholder.
 *
 * It fails the build when a page would break under that policy:
 * - an inline event handler attribute (onclick=…): use addEventListener;
 * - a javascript: URL outside a data-bookmarklet link;
 * - a script from a host outside SCRIPT_HOSTS (AdSense gets its own message);
 * - an <object> or <embed> element (object-src 'none');
 * - a _headers line over Cloudflare's 2,000-character limit, or more than 100 rules
 *   (https://developers.cloudflare.com/workers/static-assets/headers/).
 */
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PLACEHOLDER = '{{CSP_SCRIPT_POLICY}}';
export const SITE_ORIGIN = 'https://pintdownload.app';

/**
 * Script hosts outside our origin. Cloudflare Web Analytics (automatic setup)
 * injects <script type="module" src="https://static.cloudflareinsights.com/beacon.min.js/…">
 * into every page at the edge, so it never shows up in dist/; it reports to
 * the same-origin /cdn-cgi/rum.
 */
export const SCRIPT_HOSTS = ['https://static.cloudflareinsights.com'];

/** Cloudflare Workers static assets _headers limits. */
export const MAX_LINE = 2000;
export const MAX_RULES = 100;

const JS_TYPES = new Set([
  '',
  'module',
  'importmap',
  'speculationrules',
  'application/ecmascript',
  'application/javascript',
  'application/x-ecmascript',
  'application/x-javascript',
  'text/ecmascript',
  'text/javascript',
  'text/javascript1.0',
  'text/javascript1.1',
  'text/javascript1.2',
  'text/javascript1.3',
  'text/javascript1.4',
  'text/javascript1.5',
  'text/jscript',
  'text/livescript',
  'text/x-ecmascript',
  'text/x-javascript',
]);
const ADSENSE_HOST = /(^|\.)(googlesyndication\.com|doubleclick\.net|googleadservices\.com)$/i;
const RAW_TEXT = new Set(['script', 'style', 'textarea', 'title', 'xmp', 'noembed', 'noframes', 'plaintext']);
const URL_ATTRS = new Set(['href', 'src', 'action', 'formaction', 'xlink:href', 'data']);
const TAG = /<!--[\s\S]*?(?:-->|$)|<([a-zA-Z][^\s/>]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/g;
const ATTR = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

function parseAttrs(source) {
  const attrs = new Map();
  for (const m of source.matchAll(ATTR)) {
    const name = m[1].toLowerCase();
    if (!attrs.has(name)) attrs.set(name, m[2] ?? m[3] ?? m[4] ?? '');
  }
  return attrs;
}

const NAMED = { amp: '&', colon: ':', tab: '\t', newline: '\n', lt: '<', gt: '>', quot: '"', apos: "'" };
function decodeEntities(value) {
  return value.replace(/&(?:#(\d+)|#x([0-9a-f]+)|([a-z]+));?/gi, (all, dec, hex, name) => {
    const code = dec ? Number(dec) : hex ? parseInt(hex, 16) : null;
    if (code !== null) return code > 0x10ffff ? '\ufffd' : String.fromCodePoint(code);
    return NAMED[name.toLowerCase()] ?? all;
  });
}

/** The URL parser drops tabs and newlines and trims C0 controls and spaces. */
export function isJavascriptUrl(value) {
  const url = decodeEntities(value)
    .replace(/[\t\n\r]/g, '')
    .replace(/^[\u0000-\u0020]+/, '');
  return /^javascript:/i.test(url);
}

/** CSP hash source of an inline script: sha256 of its text after HTML newline normalization. */
export function hashSource(text) {
  const normalized = text.replace(/\r\n?/g, '\n');
  return `'sha256-${createHash('sha256').update(normalized, 'utf8').digest('base64')}'`;
}

/**
 * Everything in one page that the policy cares about.
 * @returns {{ inline: { text: string, type: string }[], external: { tag: string, url: string }[], handlers: string[], jsUrls: string[], plugins: string[] }}
 */
export function scanHtml(html) {
  const found = { inline: [], external: [], handlers: [], jsUrls: [], plugins: [] };
  TAG.lastIndex = 0;
  let m;
  while ((m = TAG.exec(html))) {
    if (!m[1]) continue;
    const tag = m[1].toLowerCase();
    const attrs = parseAttrs(m[2]);
    for (const [name, value] of attrs) {
      if (/^on[a-z]+$/.test(name)) found.handlers.push(`<${tag} ${name}="${value.slice(0, 60)}">`);
      if (URL_ATTRS.has(name) && isJavascriptUrl(value) && !(tag === 'a' && attrs.has('data-bookmarklet'))) {
        found.jsUrls.push(`<${tag} ${name}="${value.slice(0, 60)}">`);
      }
    }
    if (tag === 'object' || tag === 'embed' || tag === 'applet') found.plugins.push(`<${tag}>`);
    if (tag === 'link') {
      const rel = (attrs.get('rel') ?? '').toLowerCase().split(/\s+/);
      const asScript = rel.includes('preload') && (attrs.get('as') ?? '').toLowerCase() === 'script';
      if ((rel.includes('modulepreload') || asScript) && attrs.has('href')) {
        found.external.push({ tag: 'link', url: decodeEntities(attrs.get('href')) });
      }
    }
    if (!RAW_TEXT.has(tag) || m[0].endsWith('/>')) continue;
    const endTag = new RegExp(`</${tag}`, 'ig');
    endTag.lastIndex = TAG.lastIndex;
    const close = endTag.exec(html)?.index ?? -1;
    const end = close === -1 ? html.length : close;
    if (tag === 'script') {
      if (attrs.has('src')) {
        found.external.push({ tag: 'script', url: decodeEntities(attrs.get('src')) });
      } else {
        const type = (attrs.get('type') ?? '').trim().toLowerCase();
        if (JS_TYPES.has(type)) found.inline.push({ text: html.slice(TAG.lastIndex, end), type: type || 'classic' });
      }
    }
    TAG.lastIndex = close === -1 ? html.length : html.indexOf('>', close) + 1 || html.length;
  }
  return found;
}

function scriptOrigin(url) {
  try {
    const u = new URL(url, `${SITE_ORIGIN}/`);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.origin : u.protocol;
  } catch {
    return 'invalid URL';
  }
}

/**
 * Hashes and problems across every page.
 * @param {{ file: string, html: string }[]} pages file = path relative to dist
 */
export function analyzePages(pages, { scriptHosts = SCRIPT_HOSTS } = {}) {
  const hashes = new Map();
  const errors = [];
  const adsense = new Set();
  const allowed = new Set(scriptHosts.map((h) => new URL(h).origin));
  for (const { file, html } of pages) {
    const found = scanHtml(html);
    for (const { text, type } of found.inline) {
      const hash = hashSource(text);
      const entry = hashes.get(hash) ?? { hash, type, sample: text.trim().replace(/\s+/g, ' ').slice(0, 70), pages: [] };
      entry.pages.push(file);
      hashes.set(hash, entry);
    }
    for (const { tag, url } of found.external) {
      const origin = scriptOrigin(url);
      if (origin === SITE_ORIGIN || allowed.has(origin)) continue;
      if (ADSENSE_HOST.test(origin.replace(/^https?:\/\//, ''))) adsense.add(file);
      else errors.push(`${file}: <${tag}> loads script from ${origin} (${url.slice(0, 100)}); add the host to SCRIPT_HOSTS in scripts/csp-headers.mjs if it is meant to run`);
    }
    for (const h of found.handlers) errors.push(`${file}: inline event handler ${h}; attach it with addEventListener in a <script>`);
    for (const j of found.jsUrls) errors.push(`${file}: javascript: URL ${j}; script-src blocks it (only <a data-bookmarklet> links may carry one)`);
    for (const p of found.plugins) errors.push(`${file}: ${p} element; object-src 'none' blocks it`);
  }
  if (adsense.size) {
    errors.unshift(
      `AdSense is on in this build (PUBLIC_ADSENSE_CLIENT is set; ${adsense.size} pages load pagead2.googlesyndication.com/pagead/js/adsbygoogle.js). ` +
        "Google supports AdSense only under a nonce-based strict CSP with 'strict-dynamic' and 'unsafe-eval' " +
        '(https://support.google.com/adsense/answer/16283098), because the hosts its code loads from change over time; ' +
        'the hash policy that scripts/csp-headers.mjs writes into the static _headers cannot carry per-request nonces. ' +
        'Change the policy before turning ads on, or unset PUBLIC_ADSENSE_CLIENT.',
    );
  }
  const sorted = [...hashes.values()].sort((a, b) => b.pages.length - a.pages.length || a.hash.localeCompare(b.hash));
  return { hashes: sorted, errors };
}

/** The script part of the policy (frame-ancestors stays in public/_headers). */
export function scriptPolicy(hashes, { scriptHosts = SCRIPT_HOSTS } = {}) {
  return [`script-src 'self' ${[...hashes, ...scriptHosts].join(' ')}`, "object-src 'none'", "base-uri 'self'"].join('; ');
}

/** dist/_headers from the public/_headers template; throws on Cloudflare limit breaches. */
export function renderHeaders(template, policy) {
  const source = template.split(/\r?\n/);
  const isComment = (line) => line.trimStart().startsWith('#');
  if (!source.some((line) => !isComment(line) && line.includes(PLACEHOLDER))) {
    throw new Error(`public/_headers has no ${PLACEHOLDER} placeholder`);
  }
  const lines = source.map((line) => (isComment(line) ? line : line.split(PLACEHOLDER).join(policy)));
  const out = lines.join('\n');
  const long = lines.map((line, i) => ({ line, n: i + 1 })).filter(({ line }) => line.length > MAX_LINE);
  if (long.length) {
    throw new Error(
      `_headers line ${long.map(({ line, n }) => `${n} (${line.length} chars)`).join(', ')} is over Cloudflare's ${MAX_LINE}-character limit. ` +
        'Each unique inline script adds a hash: let pages share one script (put per-page values in data- attributes) or move scripts into bundled files.',
    );
  }
  const rules = lines.filter((line) => line.trim() && !/^\s/.test(line) && !isComment(line)).length;
  if (rules > MAX_RULES) throw new Error(`_headers has ${rules} rules; Cloudflare allows ${MAX_RULES}`);
  return { headers: out, longest: Math.max(...lines.map((l) => l.length)), rules };
}

function htmlFiles(dir, root = dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === '_worker.js' || e.name === '_astro' ? [] : htmlFiles(p, root);
    return e.name.endsWith('.html') ? [path.relative(root, p).split(path.sep).join('/')] : [];
  });
}

/**
 * Write dist/_headers from public/_headers. Throws (failing the build) on any
 * page the policy would break.
 */
export function writeCspHeaders({ distDir, templatePath, log = console.log }) {
  const pages = htmlFiles(distDir).map((file) => ({ file, html: readFileSync(path.join(distDir, file), 'utf8') }));
  if (!pages.length) throw new Error(`CSP: no .html files under ${distDir}`);
  const { hashes, errors } = analyzePages(pages);
  if (errors.length) {
    const shown = errors.slice(0, 25).join('\n  ');
    throw new Error(`CSP: ${errors.length} problem(s) in ${distDir}:\n  ${shown}${errors.length > 25 ? `\n  … and ${errors.length - 25} more` : ''}`);
  }
  const policy = scriptPolicy(hashes.map((h) => h.hash));
  const { headers, longest, rules } = renderHeaders(readFileSync(templatePath, 'utf8'), policy);
  writeFileSync(path.join(distDir, '_headers'), headers);
  log(`_headers: script-src with ${hashes.length} inline script hashes from ${pages.length} pages; longest line ${longest}/${MAX_LINE} chars, ${rules}/${MAX_RULES} rules`);
  for (const h of hashes) log(`  ${h.hash} ${h.type} ×${h.pages.length} (${h.pages[0]}) ${h.sample}`);
  return { hashes, policy, pages: pages.length };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
  try {
    writeCspHeaders({
      distDir: path.resolve(process.argv[2] ?? path.join(root, 'dist')),
      templatePath: path.join(root, 'public/_headers'),
    });
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}
