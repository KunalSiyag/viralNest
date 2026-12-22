#!/usr/bin/env python3
"""
Verify built HTML/sitemap SEO invariants after `npm run build`.
Exits non-zero if money-page or sitewide SEO invariants fail.
"""

from __future__ import annotations

import json
import os
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SEARCH_DIRS = [
    ROOT / "dist" / "client",
    ROOT / "dist",
    ROOT / ".vercel" / "output" / "static",
]

MONEY = {
    "home": ("index.html", "/"),
    "video": ("pinterest-video-downloader/index.html", "/pinterest-video-downloader"),
    "pin": ("pinterest-pin-downloader/index.html", "/pinterest-pin-downloader"),
    "image": ("pinterest-image-downloader/index.html", "/pinterest-image-downloader"),
    "board": ("pinterest-board-downloader/index.html", "/pinterest-board-downloader"),
    "profile": ("pinterest-profile-downloader/index.html", "/pinterest-profile-downloader"),
    "profile-picture": (
        "pinterest-profile-picture-downloader/index.html",
        "/pinterest-profile-picture-downloader",
    ),
}

INDEXABLE_BLOG = "blog/how-to-download-pinterest-videos-fast-and-easy/index.html"
REMOVED_BLOG = "/blog/pinterest-for-long-flights-and-layovers"
RETIRED_PAGE = "/download-pinterest-videos-iphone-android"


def find_out() -> Path:
    for d in SEARCH_DIRS:
        if d.is_dir() and (d / "index.html").exists():
            return d
    raise SystemExit("Build output not found. Run npm run build first.")


def read(path: Path) -> str:
    return path.read_text(encoding="utf-8", errors="replace")


def meta_content(html: str, name: str) -> str | None:
    m = re.search(
        rf'<meta\s+name="{re.escape(name)}"\s+content="([^"]*)"',
        html,
        re.I,
    )
    return m.group(1) if m else None


def title_text(html: str) -> str:
    m = re.search(r"<title>([^<]*)</title>", html, re.I)
    return (m.group(1) if m else "").strip()


def canonical(html: str) -> str | None:
    m = re.search(r'rel="canonical"\s+href="([^"]+)"', html, re.I)
    return m.group(1) if m else None


def hreflangs(html: str) -> set[str]:
    """hreflang codes of the head <link rel=alternate> cluster (not language-menu links)."""
    return set(re.findall(r'<link rel="alternate" hreflang="([^"]+)"', html, re.I))


def load_routes(out: Path) -> dict:
    """dist/.i18n-routes.json: written by the pintdownload-i18n integration (astro.config.mjs)."""
    fp = out / ".i18n-routes.json"
    if not fp.exists():
        raise SystemExit("dist/.i18n-routes.json missing: the i18n build integration did not run")
    return json.loads(fp.read_text(encoding="utf-8"))


def html_file_for(out: Path, path: str) -> Path:
    return out / "index.html" if path == "/" else out / path.lstrip("/") / "index.html"


def load_redirects(out: Path) -> dict[str, str]:
    """dist/_redirects (Astro `redirects`, written by the Cloudflare adapter): source → target."""
    fp = out / "_redirects"
    rules: dict[str, str] = {}
    if fp.exists():
        for line in read(fp).splitlines():
            parts = line.split()
            if len(parts) >= 2 and parts[0].startswith("/"):
                rules[parts[0]] = parts[1]
    return rules


def site_path(href: str) -> str | None:
    """Site-relative path of an internal href (no query, fragment or trailing slash), else None."""
    m = re.match(r"^(?:https?://(?:www\.)?pintdownload\.app)?(/[^?#\s]*)", href)
    if not m or href.startswith("//"):
        return None
    p = m.group(1)
    return p if p == "/" else p.rstrip("/") or "/"


def main() -> int:
    out = find_out()
    errors: list[str] = []
    titles: dict[str, str] = {}
    descs: dict[str, str] = {}
    routes = load_routes(out)
    route_pages: dict = routes["pages"]

    for key, (rel, path_suffix) in MONEY.items():
        fp = out / rel
        if not fp.exists():
            errors.append(f"missing money page HTML: {rel}")
            continue
        html = read(fp)
        t = title_text(html)
        d = meta_content(html, "description") or ""
        robots = (meta_content(html, "robots") or "").lower()
        can = canonical(html) or ""
        hl = hreflangs(html)

        titles[key] = t
        descs[key] = d

        if not t:
            errors.append(f"{key}: missing title")
        if not d:
            errors.append(f"{key}: missing description")
        if "noindex" in robots:
            errors.append(f"{key}: unexpected noindex ({robots})")
        if "aggregateRating" in html:
            errors.append(f"{key}: fabricated aggregateRating present")
        if re.search(r'name=["\']keywords["\']', html, re.I):
            errors.append(f"{key}: meta keywords present")
        if path_suffix == "/":
            if can.rstrip("/") != "https://pintdownload.app":
                errors.append(f"{key}: bad homepage canonical {can}")
        else:
            expected = f"https://pintdownload.app{path_suffix}"
            if can != expected:
                errors.append(f"{key}: canonical {can!r} != {expected!r}")
            if can.endswith("/") and can != "https://pintdownload.app/":
                errors.append(f"{key}: trailing slash on canonical")
        # The expected cluster comes from the route map (src/i18n/routes.ts), not a hard-coded set.
        expected = {a["hreflang"] for a in route_pages.get(path_suffix, {}).get("alternates", [])} or {"en", "x-default"}
        if hl != expected:
            errors.append(f"{key}: hreflang {sorted(hl)} != route map {sorted(expected)}")
        if "en" not in hl or "x-default" not in hl:
            errors.append(f"{key}: missing en/x-default hreflang")
        if html.count("<h1") + html.count("<h1 ") < 1 and not re.search(r"<h1[\s>]", html, re.I):
            # soft check — BaseLayout pages should have one h1
            if not re.search(r"<h1[\s>]", html, re.I):
                errors.append(f"{key}: missing h1")
        if "application/ld+json" not in html:
            errors.append(f"{key}: missing JSON-LD")

    # Localized money pages (home, video, pin, image, board) of every routed locale.
    LOCAL_MONEY = [
        "home",
        "pinterest-video-downloader",
        "pinterest-pin-downloader",
        "pinterest-image-downloader",
        "pinterest-board-downloader",
    ]
    local_titles: dict[str, dict[str, str]] = {}
    local_descs: dict[str, dict[str, str]] = {}
    for path, info in sorted(route_pages.items()):
        loc = info["locale"]
        if loc == "en":
            continue
        fp = html_file_for(out, path)
        if not fp.exists():
            errors.append(f"{loc}: routed page missing from dist: {path}")
            continue
        html = read(fp)
        t = title_text(html)
        d = meta_content(html, "description") or ""
        local_titles.setdefault(loc, {})[path] = t
        local_descs.setdefault(loc, {})[path] = d
        if info["pageId"] not in LOCAL_MONEY:
            continue
        key = f"{loc}:{info['pageId']}"
        robots = (meta_content(html, "robots") or "").lower()
        if not routes["locales"][loc].get("indexable", True):
            if "noindex" not in robots:
                errors.append(f"{key}: locale is not indexable but the page is missing noindex")
        elif "noindex" in robots:
            errors.append(f"{key}: unexpected noindex")
        if canonical(html) != f"https://pintdownload.app{path}":
            errors.append(f"{key}: canonical {canonical(html)!r} is not self")
        if "application/ld+json" not in html:
            errors.append(f"{key}: missing JSON-LD")
        if "aggregateRating" in html:
            errors.append(f"{key}: fabricated aggregateRating present")
        if re.search(r'name=["\']keywords["\']', html, re.I):
            errors.append(f"{key}: meta keywords present")
        expected = {a["hreflang"] for a in info["alternates"]}
        if hreflangs(html) != expected:
            errors.append(f"{key}: hreflang {sorted(hreflangs(html))} != route map {sorted(expected)}")
    for loc, by_path in local_titles.items():
        vals = list(by_path.values())
        if len(vals) != len(set(vals)):
            errors.append(f"{loc}: duplicate titles {by_path}")
        dvals = list(local_descs[loc].values())
        if len(dvals) != len(set(dvals)):
            errors.append(f"{loc}: duplicate descriptions")

    # Uniqueness of titles and descriptions across money pages
    title_vals = list(titles.values())
    if len(title_vals) != len(set(title_vals)):
        errors.append(f"duplicate money titles: {titles}")
    desc_vals = list(descs.values())
    if len(desc_vals) != len(set(desc_vals)):
        errors.append(f"duplicate money descriptions: {descs}")

    # Sitemap
    sm_path = out / "sitemap.xml"
    if not sm_path.exists():
        errors.append("sitemap.xml missing from build output")
    else:
        sm = read(sm_path)
        if "rss.xml" in sm:
            errors.append("sitemap must not list rss.xml")
        for _, path_suffix in MONEY.values():
            loc = (
                "https://pintdownload.app/"
                if path_suffix == "/"
                else f"https://pintdownload.app{path_suffix}"
            )
            if f"<loc>{loc}</loc>" not in sm and f"<loc>{loc.rstrip('/')}</loc>" not in sm:
                # homepage loc always with trailing slash in our generator
                if path_suffix == "/" and "<loc>https://pintdownload.app/</loc>" in sm:
                    pass
                else:
                    errors.append(f"sitemap missing {loc}")
        if "/blog/how-to-download-pinterest-videos-fast-and-easy" not in sm:
            errors.append("sitemap missing indexable blog post")
        if "/blog/how-to-download-pinterest-profile-picture" not in sm:
            errors.append("sitemap missing profile-picture guide")
        if REMOVED_BLOG in sm:
            errors.append("sitemap must not list a removed blog post")
        if "/blog/pinterest-fashion-style-trends-guide-2026" in sm:
            errors.append("sitemap must not list noindex fashion post")

    # Blog robots policy
    idx_blog = out / INDEXABLE_BLOG
    if idx_blog.exists():
        r = (meta_content(read(idx_blog), "robots") or "").lower()
        if "noindex" in r:
            errors.append(f"indexable blog has noindex: {r}")
    else:
        errors.append(f"missing indexable blog html {INDEXABLE_BLOG}")

    # Redirects: removed and retired URLs 301 to a built page, and nothing links to them
    redirects = load_redirects(out)
    for required in (REMOVED_BLOG, RETIRED_PAGE):
        if required not in redirects:
            errors.append(f"_redirects has no rule for {required}")
    for src, dst in redirects.items():
        if html_file_for(out, src).exists():
            errors.append(f"redirect source is still built: {src}")
        if not html_file_for(out, dst).exists():
            errors.append(f"redirect target is not a built page: {src} -> {dst}")
    for feed in ("sitemap.xml", "rss.xml"):
        fp = out / feed
        if fp.exists():
            text = read(fp)
            for src in redirects:
                if f"https://pintdownload.app{src}<" in text:
                    errors.append(f"{feed} lists redirected URL {src}")
    linked: dict[str, str] = {}
    for html_file in out.rglob("*.html"):
        for href in re.findall(r'href="([^"]+)"', read(html_file)):
            p = site_path(href)
            if p in redirects and p not in linked:
                linked[p] = str(html_file.relative_to(out))
    for p, where in sorted(linked.items()):
        errors.append(f"{where} links to redirected URL {p}")

    # Sitewide forbidden meta in all HTML
    for html_file in out.rglob("*.html"):
        text = read(html_file)
        if re.search(r'name=["\']keywords["\']', text, re.I):
            errors.append(f"keywords meta in {html_file.relative_to(out)}")
        if "aggregateRating" in text:
            errors.append(f"aggregateRating in {html_file.relative_to(out)}")

    # Homepage internal links to core tools
    home = read(out / "index.html")
    for href in [
        "/pinterest-video-downloader",
        "/pinterest-pin-downloader",
        "/pinterest-image-downloader",
        "/pinterest-board-downloader",
        "/pinterest-profile-downloader",
        "/pinterest-profile-picture-downloader",
        "/pinterest-gif-downloader",
        "/pinterest-to-mp4",
    ]:
        if f'href="{href}"' not in home:
            errors.append(f"homepage missing crawlable link {href}")

    if errors:
        print("SEO build artifact verification FAILED:")
        for e in errors:
            print(f"  ❌ {e}")
        return 1

    print(f"✅ SEO build artifacts OK under {out}")
    print(f"   Money titles unique: {len(titles)}")
    print(f"   Localized pages checked: {sum(len(v) for v in local_titles.values())} across {len(local_titles)} locale(s)")
    print(f"   Sitemap + noindex policy verified")
    print(f"   Redirects verified: {len(redirects)} rules, no built page or internal link uses a redirected URL")
    return 0


if __name__ == "__main__":
    sys.exit(main())
