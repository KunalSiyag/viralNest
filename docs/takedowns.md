# Takedowns

How to block a pin after a DMCA notice or an author's request, and how to undo it. No deploy is needed: the list lives in Workers KV.

## Where the list is

- KV binding `TAKEDOWNS` in `wrangler.jsonc`. It points at the same namespace as `SESSION`, which the app never writes to. To give it its own namespace, run `npx wrangler kv namespace create TAKEDOWNS` and put the new id on the `TAKEDOWNS` entry.
- One key, `takedowns:pins`, read by [src/lib/takedowns.ts](../src/lib/takedowns.ts).
- One pin per line: the pin id first, then a note naming the notice. Blank lines and lines starting with `#` are skipped.

```text
123456789012345678 2026-12-17 DMCA notice from Example Ltd, email of 2026-12-16
987654321098765432 2026-12-20 author request
```

The pin id is the number in the pin's link: `https://www.pinterest.com/pin/123456789012345678/`. For a `pin.it` link, open it and copy the id from the page it lands on.

Pinterest sometimes shows the same pin with a long id that starts with `e1_` instead of the number, in a link or in a board's pin list (`pin_id` in an `/api/extract` board result). A line can hold that form too; add both forms when you see both.

## What a block does

- `/api/extract` and the MCP tools answer `451` with code `blocked` and "This content has been removed upon author request." for a link to the pin, including a `pin.it` link or redirect that lands on it.
- Board and profile results leave the pin out when its id there is on the list.
- The Worker reads the list once per request and Cloudflare may serve it from cache for 60 seconds, so a change takes up to about a minute to reach every location.
- If KV cannot be read, the Worker logs `takedown_lookup_error` and lets the pin through, so a KV outage does not take the site down.

It does not stop `/api/download` from passing on a Pinterest file whose address someone already has: the file itself is on Pinterest's servers. The [DMCA page](../src/pages/dmca.astro) asks rights holders to report the pin to Pinterest as well.

## Commands

Log in once with `npx wrangler login` as the Cloudflare account that owns pintdownload.app. Every command needs `--remote`; without it, Wrangler changes the local copy that `wrangler dev` uses.

Download the list, add or remove a line, upload it again:

```sh
npx wrangler kv key get --binding=TAKEDOWNS --remote --text "takedowns:pins" > takedowns.txt
# edit takedowns.txt
npx wrangler kv key put --binding=TAKEDOWNS --remote "takedowns:pins" --path takedowns.txt
```

The first `get` prints "Value not found" when the key does not exist yet; start from an empty file.

Check the block (expect `451`):

```sh
curl -s -o /dev/null -w "%{http_code}\n" https://pintdownload.app/api/extract \
  -H "Origin: https://pintdownload.app" -H "Content-Type: application/json" \
  -d '{"url":"https://www.pinterest.com/pin/123456789012345678/"}'
```

## Counter-notices

The DMCA page commits to this: when a complete counter-notice arrives, send a copy to whoever sent the original notice and tell them access comes back in 10 business days. Then delete the pin's line and upload the list again between 10 and 14 business days after the counter-notice arrived, unless they tell you first that they have filed a court action. Keep the notice, the counter-notice and the dates with the rest of the email.

## Repeat infringers

There are no accounts, so the DMCA page's repeat-infringer policy blocks access instead: by person, IP address or network. Do that with a Cloudflare WAF custom rule (Security, WAF, Custom rules) that blocks the IP address or network for `/api/` and `/mcp`, and note the rule and the notices behind it.
