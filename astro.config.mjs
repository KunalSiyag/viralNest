// @ts-check
import { defineConfig } from 'astro/config';
import autoprefixer from 'autoprefixer';
import tailwindcss from 'tailwindcss';
import react from '@astrojs/react';
import cloudflare from '@astrojs/cloudflare';
import { existsSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { LOCALES, LOCALE_META } from './src/i18n/locales.ts';
import { PAGE_IDS, indexableAlternatesFor, isLocaleIndexable, isLocaleLive, pathFor, retiredRedirects } from './src/i18n/routes.ts';
import { removedPostRedirects } from './src/data/blog.ts';
import { writeCspHeaders } from './scripts/csp-headers.mjs';

/**
 * Content index for the route map: `<locale>/<pageId>` keys that have a content
 * JSON. Only preview builds (PD_I18N_PREVIEW=es,pt|all) use it, to route an
 * unreleased locale page by page while its writer works; released locales
 * (LOCALE_META.live) route every live page and fail the build on missing
 * content. Read once per process: restart `astro dev` after adding a file.
 */
const I18N_CONTENT = fileURLToPath(new URL('./src/content/i18n/', import.meta.url));
process.env.PD_I18N_CONTENT_INDEX = existsSync(I18N_CONTENT)
  ? readdirSync(I18N_CONTENT, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .flatMap((d) =>
        readdirSync(new URL(`./src/content/i18n/${d.name}/`, import.meta.url))
          .filter((f) => f.endsWith('.json'))
          .map((f) => `${d.name}/${f.slice(0, -5)}`),
      )
      .join(',')
  : '';

/**
 * After the build:
 * 1. Rename dist/<locale>/404/index.html to dist/<locale>/404.html. Cloudflare's
 *    404-page mode serves the nearest 404.html up the tree, so /es/<missing>
 *    gets the Spanish 404 with status 404 (Astro only names /404 that way).
 * 2. Write dist/.i18n-routes.json: every routed page with its expected
 *    hreflang cluster, for scripts/verify_*.py (no Python re-implementation).
 */
/** @type {import('astro').AstroIntegration} */
const i18nBuild = {
  name: 'pintdownload-i18n',
  hooks: {
    'astro:build:done': ({ dir, logger }) => {
      for (const loc of LOCALES) {
        const from = new URL(`${loc}/404/index.html`, dir);
        const to = new URL(`${loc}/404.html`, dir);
        if (existsSync(from)) {
          renameSync(from, to);
          rmSync(new URL(`${loc}/404/`, dir), { recursive: true, force: true });
          logger.info(`${loc}/404/index.html -> ${loc}/404.html`);
        }
      }
      /** @type {Record<string, { pageId: string; locale: string; alternates: { hreflang: string; href: string }[] }>} */
      const pages = {};
      /** @type {import('./src/i18n/locales.ts').AnyLocale[]} */
      const all = ['en', ...LOCALES];
      for (const pageId of PAGE_IDS) {
        const alternates = indexableAlternatesFor(pageId).map(({ hreflang, href }) => ({ hreflang, href }));
        for (const locale of all) {
          const path = pathFor(pageId, locale);
          // noindex locales carry no hreflang cluster (LOCALE_META.indexable).
          if (path) pages[path] = { pageId, locale, alternates: isLocaleIndexable(locale) ? alternates : [] };
        }
      }
      const locales = Object.fromEntries(
        all.map((code) => [code, { ...LOCALE_META[code], routed: isLocaleLive(code) }]),
      );
      writeFileSync(
        new URL('.i18n-routes.json', dir),
        `${JSON.stringify({ site: 'https://pintdownload.app', locales, pages }, null, 2)}\n`,
      );
      // Keep the manifest out of the deployed assets (it is a build artefact for the checks).
      logger.info(`.i18n-routes.json: ${Object.keys(pages).length} routed pages`);
    },
  },
};

/**
 * Tailwind 3 through PostCSS, wired the way @astrojs/tailwind did it (that
 * integration has no Astro 6+ release): the same PostCSS plugins in `vite`
 * below, and Tailwind's base/components/utilities stylesheet on every page.
 */
/** @type {import('astro').AstroIntegration} */
const tailwindBase = {
  name: 'pintdownload-tailwind',
  hooks: {
    'astro:config:setup': ({ injectScript }) => {
      injectScript('page-ssr', "import 'tailwindcss/tailwind.css';");
    },
  },
};

/**
 * dist/_headers: script-src hashes of the built pages' inline scripts
 * (scripts/csp-headers.mjs). A build hook, not postbuild, because
 * `npm run preview` and `npm run deploy` call `astro build` directly.
 */
/** @type {import('astro').AstroIntegration} */
const cspHeaders = {
  name: 'pintdownload-csp-headers',
  hooks: {
    'astro:build:done': ({ dir, logger }) => {
      writeCspHeaders({
        distDir: fileURLToPath(dir),
        templatePath: fileURLToPath(new URL('./public/_headers', import.meta.url)),
        log: (line) => logger.info(line),
      });
    },
  },
};

// https://astro.build/config
export default defineConfig({
  site: 'https://pintdownload.app',
  // Canonical form: no trailing slash (except homepage).
  trailingSlash: 'never',
  // Static by default; API routes set `export const prerender = false`.
  output: 'static',
  // Keep the Astro 5 layout: static assets at the dist/ root (the asset
  // directory, read by scripts/*.py and the deploy workflow), the Worker in
  // dist/_worker.js/ (listed in dist/.assetsignore).
  build: {
    client: './',
    server: './_worker.js/',
  },
  adapter: cloudflare({
    imageService: 'compile',
  }),
  integrations: [tailwindBase, react(), i18nBuild, cspHeaders],
  // Astro 7 defaults to JSX whitespace rules, which drop the spaces between
  // inline elements; keep the HTML-aware compression the pages were written for.
  compressHTML: true,
  // React 19 SSR defaults to server.browser which uses MessageChannel (missing on Workers).
  // Use the edge build for the Worker bundle so Cloudflare Worker startup succeeds.
  // `astro dev` runs on workerd too (Cloudflare Vite plugin), so the alias applies everywhere.
  vite: {
    // Vite 8 minifies CSS with Lightning CSS, which rewrites media queries
    // into range syntax and logical properties for Astro's esnext target.
    // esbuild keeps the CSS as written, as it did under Astro 5.
    build: {
      cssMinify: 'esbuild',
    },
    css: {
      postcss: {
        plugins: [tailwindcss(), autoprefixer()],
      },
    },
    resolve: {
      alias: {
        'react-dom/server': 'react-dom/server.edge',
      },
    },
  },
  redirects: {
    // Ranking vanity aliases for the profile-picture cluster
    '/pinterest-pfp-downloader': '/pinterest-profile-picture-downloader',
    '/pinterest-dp-downloader': '/pinterest-profile-picture-downloader',
    '/pinterest-profile-pic-downloader': '/pinterest-profile-picture-downloader',
    '/pinterest-avatar-downloader': '/pinterest-profile-picture-downloader',
    '/pinterest-profile-photo-downloader': '/pinterest-profile-picture-downloader',
    // Legacy blog URLs
    '/blog/why-pinterest-downloader-is-not-working':
      '/blog/troubleshooting-pinterest-downloads',
    '/blog/how-to-download-pinterest-content-on-phone-android-iphone':
      '/blog/using-pintdownload-on-phone-android-ios',
    '/blog/using-viralnest-on-phone-android-ios':
      '/blog/using-pintdownload-on-phone-android-ios',
    '/blog/how-to-save-and-organize-pinterest-ideas':
      '/blog/save-pinterest-offline-without-account',
    '/blog/why-pinterest-does-not-always-let-you-download-videos-directly':
      '/blog/pinterest-downloader-what-it-is-how-it-works',
    '/blog/how-to-use-pinterest-to-find-video-ideas-for-reels-tiktok-shorts':
      '/blog/how-to-download-pinterest-videos-fast-and-easy',
    '/blog/how-to-find-original-source-of-pinterest-image':
      '/blog/understanding-file-formats-mp4-webm-gif-jpg-png',
    // Posts removed from the blog (REMOVED_POSTS in src/data/blog.ts)
    ...removedPostRedirects(),
    // Retired pages, English and localized (RETIRED_PAGES in src/i18n/routes.ts)
    ...retiredRedirects(),
  },
});
