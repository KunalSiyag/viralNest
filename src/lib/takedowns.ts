/**
 * Takedowns (DMCA notices, author requests) live in Workers KV, so blocking a
 * pin needs no deploy. One key, `takedowns:pins`, lists the blocked pin ids,
 * one per line, in either form Pinterest uses (123456789 or e1_AbC…). Text
 * after the id is a note (such as the notice date and reference); blank lines
 * and lines starting with # are skipped.
 * docs/takedowns.md has the wrangler commands. A blocked pin answers 451
 * "blocked" on the site and in MCP, and is left out of board and profile lists.
 */

/** Worker binding (wrangler.jsonc kv_namespaces). */
export const TAKEDOWN_BINDING = 'TAKEDOWNS';
/** The KV key holding the list. */
export const TAKEDOWN_KEY = 'takedowns:pins';
/** Seconds Cloudflare may serve a KV read from its edge cache (KV's minimum is 30). */
export const TAKEDOWN_CACHE_TTL = 60;

type KvLike = { get(key: string, options?: { cacheTtl?: number }): Promise<string | null> };

/** Pin ids in the stored list: the first word of each line. */
export function parseTakedowns(text: string): Set<string> {
  const ids = new Set<string>();
  for (const line of text.split('\n')) {
    const id = line.trim().match(/^[\w-]+(?=\s|$)/)?.[0];
    if (id) ids.add(id);
  }
  return ids;
}

/**
 * A lookup for extractPinterest (ExtractOptions.isTakenDown), or undefined
 * when the binding is missing (tests, astro dev). The list is read once per
 * lookup, so create one per request. A failed read allows every pin and
 * logs, so a KV outage does not take the site down.
 */
export function takedownLookup(env: Record<string, unknown> | undefined): ((pinId: string) => Promise<boolean>) | undefined {
  const kv = env?.[TAKEDOWN_BINDING] as KvLike | undefined;
  if (!kv || typeof kv.get !== 'function') return undefined;
  let ids: Promise<Set<string>> | undefined;
  return async (pinId: string) => {
    ids ??= kv.get(TAKEDOWN_KEY, { cacheTtl: TAKEDOWN_CACHE_TTL }).then(
      (text) => parseTakedowns(text ?? ''),
      (err) => {
        console.warn('takedown_lookup_error', err);
        return new Set<string>();
      },
    );
    return (await ids).has(pinId);
  };
}
