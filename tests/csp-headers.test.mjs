/**
 * scripts/csp-headers.mjs: inline script hashes, the checks that fail the
 * build, and the dist/_headers rendering limits.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_LINE,
  PLACEHOLDER,
  analyzePages,
  hashSource,
  isJavascriptUrl,
  renderHeaders,
  scanHtml,
  scriptPolicy,
} from '../scripts/csp-headers.mjs';

const page = (body, file = 'index.html') => ({ file, html: `<!doctype html><html><head></head><body>${body}</body></html>` });

test('hashSource matches the CSP spec example and normalizes CRLF', () => {
  assert.equal(hashSource("alert('Hello, world.');"), "'sha256-qznLcsROx4GACP2dm0UCKCzCG+HiZ1guq6ZZDob/Tng='");
  assert.equal(hashSource('a();\r\nb();\rc();'), hashSource('a();\nb();\nc();'));
});

test('executable inline scripts are hashed; data blocks and src scripts are not', () => {
  const found = scanHtml(`
    <script>one()</script>
    <script type="module">two()</script>
    <SCRIPT TYPE="text/javascript">three()</SCRIPT>
    <script type="application/ld+json">{"@type":"Thing","x":"<b onclick=1>"}</script>
    <script type="application/json">{"a":1}</script>
    <script src="/_astro/a.js">ignored()</script>
    <script async src="https://static.cloudflareinsights.com/beacon.min.js/v1" data-cf-beacon='{"a":">"}'></script>`);
  assert.deepEqual(found.inline.map((s) => s.text), ['one()', 'two()', 'three()']);
  assert.deepEqual(found.external.map((s) => s.url), ['/_astro/a.js', 'https://static.cloudflareinsights.com/beacon.min.js/v1']);
  assert.deepEqual(found.handlers, []);
});

test('identical scripts on many pages give one hash', () => {
  const { hashes, errors } = analyzePages([page('<script>x()</script>', 'a.html'), page('<script>x()</script>', 'b.html')]);
  assert.deepEqual(errors, []);
  assert.equal(hashes.length, 1);
  assert.deepEqual(hashes[0].pages, ['a.html', 'b.html']);
});

test('inline event handlers fail; look-alikes in data attributes, text and scripts do not', () => {
  const bad = analyzePages([page('<button type="button" onclick="location.reload()">Retry</button><img src=x.png ONERROR=f()>')]);
  assert.equal(bad.errors.length, 2);
  assert.match(bad.errors[0], /inline event handler <button onclick=/);
  assert.match(bad.errors[1], /inline event handler <img onerror=/);
  const ok = analyzePages([
    page('<div data-onclick="x" title="onclick=1">onload=2</div><textarea><a onclick="x"></a></textarea><script>"<a onclick=1>"</script><!-- <a onclick="x"> -->'),
  ]);
  assert.deepEqual(ok.errors, []);
});

test('javascript: URLs fail unless the link is a data-bookmarklet', () => {
  assert.equal(isJavascriptUrl('javascript:alert(1)'), true);
  assert.equal(isJavascriptUrl(' JAVA&#x09;SCRIPT&colon;alert(1)'), true);
  assert.equal(isJavascriptUrl('/javascript:x'), false);
  const { errors } = analyzePages([
    page('<a href="javascript:void(0)">x</a><a data-bookmarklet href="javascript:(function(){})()">drag</a>'),
  ]);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /javascript: URL <a href="javascript:void\(0\)">/);
});

test('scripts from our origin and the Cloudflare beacon pass; other hosts fail', () => {
  const { errors } = analyzePages([
    page(`<script type="module" src="/_astro/page.js"></script>
      <script src="https://pintdownload.app/x.js"></script>
      <link rel="modulepreload" href="/_astro/chunk.js">
      <script type="module" src="https://static.cloudflareinsights.com/beacon.min.js/vce" integrity="sha512-x" crossorigin="anonymous"></script>
      <script src="//cdn.example.com/lib.js"></script>
      <link rel="preload" as="script" href="https://evil.example/x.js">`),
  ]);
  assert.equal(errors.length, 2);
  assert.match(errors[0], /https:\/\/cdn\.example\.com/);
  assert.match(errors[1], /<link> loads script from https:\/\/evil\.example/);
});

test('AdSense fails the build with its own message', () => {
  const { errors } = analyzePages([
    page('<script async src="https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=ca-pub-1" crossorigin="anonymous"></script>'),
  ]);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /AdSense is on in this build \(PUBLIC_ADSENSE_CLIENT is set; 1 pages/);
  assert.match(errors[0], /nonce-based strict CSP/);
});

test('object and embed elements fail (object-src none)', () => {
  const { errors } = analyzePages([page('<object data="/x.swf"></object><embed src="/y.pdf">')]);
  assert.equal(errors.length, 2);
});

test('scriptPolicy lists self, the hashes and the edge script host', () => {
  assert.equal(
    scriptPolicy(["'sha256-a'", "'sha256-b'"]),
    "script-src 'self' 'sha256-a' 'sha256-b' https://static.cloudflareinsights.com; object-src 'none'; base-uri 'self'",
  );
});

test('renderHeaders fills rule lines only and enforces the Cloudflare limits', () => {
  const template = `# ${PLACEHOLDER} in a comment stays\n/*\n  Content-Security-Policy: ${PLACEHOLDER}; frame-ancestors 'none'\n\n/embed\n  ! Content-Security-Policy\n  Content-Security-Policy: ${PLACEHOLDER}\n`;
  const { headers, rules } = renderHeaders(template, "script-src 'self'");
  assert.equal(rules, 2);
  assert.ok(headers.startsWith(`# ${PLACEHOLDER} in a comment stays`));
  assert.match(headers, /\n {2}Content-Security-Policy: script-src 'self'; frame-ancestors 'none'\n/);
  assert.match(headers, /\n {2}Content-Security-Policy: script-src 'self'\n/);
  assert.throws(() => renderHeaders('/*\n  X-A: b\n', 'p'), /no \{\{CSP_SCRIPT_POLICY\}\} placeholder/);
  assert.throws(() => renderHeaders(`/*\n  CSP: ${PLACEHOLDER}\n`, 'x'.repeat(MAX_LINE)), /over Cloudflare's 2000-character limit/);
  const many = Array.from({ length: 101 }, (_, i) => `/p${i}\n  X-A: ${PLACEHOLDER}`).join('\n');
  assert.throws(() => renderHeaders(many, 'p'), /101 rules; Cloudflare allows 100/);
});
