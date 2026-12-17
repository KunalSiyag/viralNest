/** Board / profile collection and profile-picture extraction (moved from /api/extract). */
import { metaContent } from './text';
import { extractAvatarFromHtml, isPinimgAvatarUrl } from './media';
import {
  fetchPidgetCollection,
  fetchUserResourceAvatar,
  hydrateCollectionPins,
  paginateResourcePins,
  resolveAvatarUrl,
} from './upstream';
import type { UpstreamStatus } from './upstream';
import type { AvatarBody, BoardBody, FetchLike, ProfileBody } from './types';

type Classified = { kind: 'board' | 'profile'; username?: string; boardSlug?: string };

export function extractPinIdsFromHtml(html: string, limit = 120): string[] {
  const idsSet = new Set<string>();
  const pinUrls = [...html.matchAll(/\/pin\/(\d{6,})\//g)].map((m) => m[1]);
  pinUrls.forEach((id) => idsSet.add(id));

  const scripts = [...html.matchAll(/<script[^>]*type="application\/json"[^>]*>([\s\S]*?)<\/script>/gi)];
  for (const s of scripts) {
    try {
      const content = s[1];
      const matches = [...content.matchAll(/"id"\s*:\s*"(\d{10,})"/g)].map((m) => m[1]);
      matches.forEach((id) => idsSet.add(id));
    } catch {}
  }

  return Array.from(idsSet).slice(0, limit);
}

export function extractBoardsFromReduxState(html: string): { name: string; url: string; pin_count?: number }[] {
  const boards: { name: string; url: string; pin_count?: number }[] = [];
  const scriptMatches = [...html.matchAll(/<script[^>]*type="application\/json"[^>]*>([\s\S]*?)<\/script>/gi)];
  for (const s of scriptMatches) {
    try {
      const obj = JSON.parse(s[1]);
      const reduxState = obj?.initialReduxState;
      if (reduxState?.boards) {
        const rawBoards = Object.values(reduxState.boards) as any[];
        for (const b of rawBoards) {
          if (b && b.name && b.url) {
            boards.push({
              name: String(b.name),
              url: b.url.startsWith('http') ? b.url : `https://www.pinterest.com${b.url}`,
              pin_count: typeof b.pin_count === 'number' ? b.pin_count : b.pinCount,
            });
          }
        }
      }
    } catch {}
  }
  return boards;
}

/**
 * The board's own record in the page's Redux state (id, pin count, privacy),
 * matched by its /user/slug/ path. Null when the page has none.
 */
export function boardInfoFromHtml(
  html: string,
  username?: string,
  boardSlug?: string,
): { id: string; pinCount: number | null; privacy: string | null } | null {
  if (!username || !boardSlug) return null;
  const want = `/${username}/${boardSlug}/`.toLowerCase();
  const scriptMatches = [...html.matchAll(/<script[^>]*type="application\/json"[^>]*>([\s\S]*?)<\/script>/gi)];
  for (const s of scriptMatches) {
    try {
      const boards = JSON.parse(s[1])?.initialReduxState?.boards;
      if (!boards) continue;
      for (const b of Object.values(boards) as any[]) {
        const path = typeof b?.url === 'string' ? b.url.replace(/^https?:\/\/[^/]+/, '').toLowerCase() : '';
        if (b?.id && decodeURIComponent(path) === decodeURIComponent(want)) {
          const count = typeof b.pin_count === 'number' ? b.pin_count : typeof b.pinCount === 'number' ? b.pinCount : null;
          return { id: String(b.id), pinCount: count, privacy: typeof b.privacy === 'string' ? b.privacy : null };
        }
      }
    } catch {}
  }
  return null;
}

/** Same image file at another size (pidgets give numeric pin ids, the board feed opaque ones). */
function imageKey(url: string): string {
  return url.replace(/^https:\/\/i\.pinimg\.com\/[^/]+\//, '').replace(/\.\w+$/, '');
}

export function collectionTitleFromHtml(
  html: string,
  kind: 'board' | 'profile',
  username?: string,
  boardSlug?: string,
): string {
  const og = metaContent(html, 'og:title') || metaContent(html, 'twitter:title');
  if (og) {
    let title = og
      .replace(/\s*[|–-]\s*Pinterest\s*$/i, '')
      .replace(/\s+on Pinterest\s*$/i, '')
      .trim();
    if (kind === 'profile') {
      // Profile og:title is "Name (username) - Profile | Pinterest": the
      // English page-type suffix and the repeated @username (the receipts
      // print it separately) are not part of the name.
      title = title
        .replace(/\s*[-–]\s*Profile\s*$/i, '')
        .replace(/\s*\|\s*[^|]*\bPinterest\b[^|]*$/i, '')
        .trim();
      if (username) {
        const esc = username.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const stripped = title.replace(new RegExp(`\\s*\\(@?${esc}\\)\\s*$`, 'i'), '').trim();
        if (stripped) title = stripped;
      }
    }
    if (title) return title;
  }
  if (kind === 'board' && boardSlug) {
    const pretty = boardSlug.replace(/-/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
    return username ? `${pretty} — @${username}` : pretty;
  }
  if (kind === 'profile' && username) return `@${username}`;
  return kind === 'board' ? 'Pinterest Board' : 'Pinterest Profile';
}

/**
 * Board / profile pins: HTML ids → pidgets (oEmbed fill) → resource-feed
 * pagination. `idLimit` caps the ids scanned from the page HTML and `cap`
 * stops pagination (both 250 board / 200 profile on /api/extract).
 *
 * The HTML id scan also picks up non-pin ids (board, user) from the page
 * JSON, so a small `cap` must not shrink `idLimit`: MCP paging passes a
 * small `cap` and keeps the full scan.
 */
export async function extractCollection(
  html: string,
  targetUrl: string,
  classified: Classified,
  cap: number,
  fetchImpl: FetchLike,
  idLimit: number = cap,
  upstream?: UpstreamStatus,
): Promise<
  | { kind: 'board'; body: BoardBody }
  | { kind: 'profile'; body: ProfileBody }
  | { error: string; unavailable?: true }
> {
  const pinIds = extractPinIdsFromHtml(html, idLimit);
  let pins = pinIds.length > 0 ? await hydrateCollectionPins(pinIds, fetchImpl) : [];

  // Paginate for more pins beyond the initial HTML page
  const existingIds = new Set(pins.map((p) => p.pin_id));
  const maxTotal = cap;

  if (pins.length < maxTotal) {
    try {
      const resourceName =
        classified.kind === 'profile' ? 'UserPinsResource' : 'BoardFeedResource';
      // The board feed needs the board id and the grid field set; with only
      // board_url it answers 403 "Invalid Resource Request" (live, 2026-10).
      const board = classified.kind === 'board' ? boardInfoFromHtml(html, classified.username, classified.boardSlug) : null;
      const resourceOptions =
        classified.kind === 'profile'
          ? { username: classified.username }
          : {
              board_url: `/${classified.username}/${classified.boardSlug}/`,
              ...(board ? { board_id: board.id, field_set_key: 'react_grid_pin' } : {}),
            };

      const paginatedPins = await paginateResourcePins(
        resourceName,
        resourceOptions,
        existingIds,
        maxTotal,
        8,
        fetchImpl,
        upstream,
      );

      if (paginatedPins.length > 0) {
        // The feed's opaque ids (e1_…) can repeat pins the pidgets already gave by number.
        const seen = new Set(pins.map((p) => imageKey(p.image_url)));
        const fresh = paginatedPins.filter((p) => {
          const key = imageKey(p.image_url);
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        });
        pins = [...pins, ...fresh].slice(0, maxTotal);
      }
    } catch (e) {
      console.warn('Pagination failed, using HTML-only pins:', e);
    }
  }

  if (pins.length > 0) {
    const title = collectionTitleFromHtml(
      html,
      classified.kind,
      classified.username,
      classified.boardSlug,
    );

    if (classified.kind === 'board') {
      const body: BoardBody = {
        platform: 'pinterest',
        is_board: true,
        is_profile: false,
        board_title: title,
        board_url: targetUrl,
        username: classified.username || null,
        pins,
        pin_count: pins.length,
      };
      return { kind: 'board', body };
    }

    // Extract the real avatar (not pin collage from og:image)
    let profileAvatarUrl = extractAvatarFromHtml(html, classified.username);
    if (!profileAvatarUrl) {
      const ogImage =
        metaContent(html, 'og:image') ||
        metaContent(html, 'twitter:image') ||
        null;
      if (ogImage && isPinimgAvatarUrl(ogImage)) {
        profileAvatarUrl = ogImage;
      }
    }
    profileAvatarUrl = await resolveAvatarUrl(profileAvatarUrl, fetchImpl);

    const profileBoards = extractBoardsFromReduxState(html);

    const body: ProfileBody = {
      platform: 'pinterest',
      is_board: false,
      is_profile: true,
      profile_title: title,
      profile_url: targetUrl,
      profile_avatar_url: profileAvatarUrl,
      username: classified.username || null,
      board_title: title,
      board_url: targetUrl,
      boards: profileBoards,
      pins,
      pin_count: pins.length,
    };
    return { kind: 'profile', body };
  }

  // The page itself says the board is public and has pins: Pinterest did not
  // hand them over this time, so say so (retryable) instead of "private or empty".
  if (classified.kind === 'board') {
    const board = boardInfoFromHtml(html, classified.username, classified.boardSlug);
    if (board && board.privacy === 'public' && (board.pinCount ?? 0) > 0) {
      return { unavailable: true, error: COLLECTION_UNAVAILABLE_TEXT };
    }
  }

  return {
    error:
      classified.kind === 'profile'
        ? 'Could not find public pins on this Pinterest profile. The profile may be private or empty.'
        : 'Could not find public pins on this Pinterest board. The board may be private or empty.',
  };
}

export const COLLECTION_UNAVAILABLE_TEXT =
  'Pinterest did not send the pins of this board just now. Try again in a minute.';

/** Profile avatar from the page, else the pidget's (60x60_RS, a size every avatar also has at 280x280_RS). */
function profileAvatarCandidate(html: string, username: string | undefined, pidgetAvatar: string | null): string | null {
  const fromHtml = html ? extractAvatarFromHtml(html, username) : null;
  if (fromHtml) return fromHtml;
  const ogImage = html ? metaContent(html, 'og:image') || metaContent(html, 'twitter:image') : null;
  if (ogImage && isPinimgAvatarUrl(ogImage)) return ogImage;
  return pidgetAvatar ? pidgetAvatar.replace(/\/(?:30x30|60x60|75x75)_RS\//, '/280x280_RS/') : null;
}

/**
 * Fallback for a board or profile whose page or pin feed Pinterest refused
 * (or failed to send): the recent pins its public widget API lists, in one
 * call. The body is marked `is_partial` unless the pidget listed every pin,
 * with `total_pin_count` when Pinterest gives one. `html` may be empty.
 * Null when the pidget is refused, fails or lists no pins.
 */
export async function extractCollectionFromPidget(
  html: string,
  targetUrl: string,
  classified: Classified,
  cap: number,
  fetchImpl: FetchLike,
  upstream?: UpstreamStatus,
): Promise<{ kind: 'board'; body: BoardBody } | { kind: 'profile'; body: ProfileBody } | null> {
  const { username, boardSlug } = classified;
  if (!username || (classified.kind === 'board' && !boardSlug)) return null;
  const found = await fetchPidgetCollection(username, classified.kind === 'board' ? boardSlug : undefined, fetchImpl, upstream);
  if (!found || found.pins.length === 0) return null;

  const pins = found.pins.slice(0, cap);
  const title = found.name || collectionTitleFromHtml(html, classified.kind, username, boardSlug);
  const partial = {
    is_partial: found.pinCount == null || found.pins.length < found.pinCount,
    ...(found.pinCount == null ? {} : { total_pin_count: found.pinCount }),
  };

  if (classified.kind === 'board') {
    const body: BoardBody = {
      platform: 'pinterest',
      is_board: true,
      is_profile: false,
      board_title: title,
      board_url: targetUrl,
      username,
      pins,
      pin_count: pins.length,
      ...partial,
    };
    return { kind: 'board', body };
  }

  const body: ProfileBody = {
    platform: 'pinterest',
    is_board: false,
    is_profile: true,
    profile_title: title,
    profile_url: targetUrl,
    profile_avatar_url: await resolveAvatarUrl(profileAvatarCandidate(html, username, found.avatarUrl), fetchImpl),
    username,
    board_title: title,
    board_url: targetUrl,
    boards: html ? extractBoardsFromReduxState(html) : [],
    pins,
    pin_count: pins.length,
    ...partial,
  };
  return { kind: 'profile', body };
}

/**
 * Avatar-only intent (profile-picture downloader). Null when no avatar is found.
 */
export async function extractAvatar(
  html: string,
  classified: Classified,
  fetchImpl: FetchLike,
  upstream?: UpstreamStatus,
): Promise<AvatarBody | null> {
  // Strategy: extract the actual avatar (not pin collage) in priority order:
  //  1. Parse avatar from embedded HTML/Redux state (most reliable)
  //  2. Pinterest UserResource API
  //  3. og:image ONLY if it looks like an avatar URL (not a pin collage)

  let profileAvatarUrl: string | null = null;

  // ── 1. Extract avatar from HTML (Redux state + <img> tags) ──────
  profileAvatarUrl = extractAvatarFromHtml(html, classified.username);

  // ── 2. Pinterest UserResource API ──────────────────────────────
  if (!profileAvatarUrl && classified.username) {
    profileAvatarUrl = await fetchUserResourceAvatar(classified.username, fetchImpl, upstream);
  }

  // ── 3. og:image fallback — ONLY if it's actually an avatar ─────
  if (!profileAvatarUrl) {
    const ogImage =
      metaContent(html, 'og:image') ||
      metaContent(html, 'twitter:image') ||
      null;
    // Only use og:image if it looks like an avatar (contains avatar size prefix).
    // Pinterest og:image for profiles usually returns a pin collage which is NOT
    // an avatar — those use /736x/ or /564x/ or /474x/ prefixes and contain
    // different hash paths.
    if (ogImage && isPinimgAvatarUrl(ogImage)) {
      profileAvatarUrl = ogImage;
    }
  }
  profileAvatarUrl = await resolveAvatarUrl(profileAvatarUrl, fetchImpl);

  const profileTitle = collectionTitleFromHtml(
    html,
    'profile',
    classified.username,
  );

  if (!profileAvatarUrl) {
    return null;
  }

  const body: AvatarBody = {
    platform: 'pinterest',
    is_avatar_only: true,
    is_profile: true,
    profile_avatar_url: profileAvatarUrl,
    username: classified.username || null,
    profile_title: profileTitle,
  };
  return body;
}
