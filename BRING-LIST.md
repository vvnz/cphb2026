# The "what people are bringing" list

A small shared list on the invite: anyone with the link can add, change or
remove a row, no logins (like a shared doc). A blank name means "still
needed", so hosts can add wishes ("ice") and a guest claims one by typing
their name.

## Files

| File | What it is |
| --- | --- |
| `api/bring.mjs` | The backend: one Vercel Function at `/api/bring`. No npm packages. |
| `bring-list.js` | The front-end module (`BringList.mount(el)`). No dependencies, no build step. Unstyled. |
| `test/bring-api.test.mjs` | Tests of the backend. |
| `test/bring-browser.test.mjs` | Tests of the module in real browsers (needs Playwright). |
| `test/bring-dev-server.mjs` | Local test server (serves this folder, routes `/api/bring` to the real handler). |
| `test/bring-demo.html` | Bare test page. Not part of the invite. |
| `.vercelignore` | Keeps `test/` and this file off the live site. |
| `BRING-LIST.md` | This file. |

## Storage and env vars

The list lives in **Upstash for Redis**, added to the Vercel project from the
Vercel Marketplace (free plan). Connecting it to the project adds these
environment variables automatically, and the function reads them:

- `KV_REST_API_URL`
- `KV_REST_API_TOKEN`

(`UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN` also work, for a
database created directly at upstash.com. Leave the "custom prefix" box empty
when connecting, or the names won't match.)

One more, added by hand in Project Settings -> Environment Variables:

- `BRING_ADMIN_SECRET`: a long random password for viewing history and
  restoring. At least 16 characters. Generate one with `openssl rand -hex 32`.
  It is never sent to the browser. Mark it "Sensitive".

Environment variables only reach deployments made after they were added, so
redeploy once after setting them up.

If the store variables are missing on Vercel, `/api/bring` answers
`503 the list isn't set up yet` and the page shows "can't reach the list right
now". It never silently falls back to temporary storage. Locally (no `VERCEL`
env var, no store vars) it uses an in-memory list that resets when the process
stops.

What is stored: `bring:state` (the list, as one small JSON value),
`bring:ver` (a change counter), `bring:history` (the last 500 changes) and
short-lived `bring:rl:*` counters for the rate limit (keyed by a hash of the
IP, not the IP itself).

## API

All answers are JSON with `Cache-Control: no-store`. A row is
`{ id, item, name, updatedAt }`; the server makes the id and the time.

| Request | Body | Answer |
| --- | --- | --- |
| `GET /api/bring` | | `{ v, rows }` |
| `POST /api/bring` | `{ item, name?, position? }` | `201 { v, rows, id }` |
| `PATCH /api/bring` | `{ id, item?, name? }` (only what changed) | `{ v, rows }` |
| `DELETE /api/bring` | `{ id }` | `{ v, rows }` |
| `GET /api/bring?history=1&limit=50` | (admin secret) | `{ v, rows, history }`, newest first |
| `POST /api/bring?restore=1` | `{ seq }` or `{ at }`, optional `dryRun: true` (admin secret) | `{ v, rows }` |

`v` is a counter that goes up by one with every change. Every write changes a
single row and is applied with compare-and-swap (retried if someone else wrote
in the same instant), so two guests editing at once don't overwrite each other.

Rules: `item` 1-80 characters, `name` 0-40, both trimmed with control
characters removed; body must be `application/json` and under 2 KB; at most
150 rows; writes must come from the site itself (the `Origin` header must
match the host; there are no CORS headers); 20 writes per minute per IP.

Errors look like `{ error: "short message", code }` with a fitting status:
400 invalid, 403 wrong origin, 404 row is gone (`rows` included), 409 list
full, 413 too big, 415 not JSON, 429 too fast, 401 wrong admin secret,
503 storage not connected / unreachable / admin secret not set.

## History and restore (undoing vandalism or accidents)

Every change is logged as `{ seq, at, op, before, after }` (`op` is `add`,
`update`, `delete` or `restore`; `seq` equals the list's `v` right after that
change). The last 500 are kept.

Replace `$SECRET` with the value of `BRING_ADMIN_SECRET`.

1. Look at recent changes (newest first):

   ```sh
   curl -s -H "Authorization: Bearer $SECRET" "https://cphb.vercel.app/api/bring?history=1&limit=50"
   ```

2. Pick the last good moment: the `seq` of the last change you want to keep
   (everything after it is undone), or a time.

3. Preview, without changing anything:

   ```sh
   curl -s -X POST -H "Authorization: Bearer $SECRET" -H "Content-Type: application/json" \
     -d '{"seq": 42, "dryRun": true}' "https://cphb.vercel.app/api/bring?restore=1"
   ```

4. Restore for real (drop `dryRun`). By time works too:

   ```sh
   curl -s -X POST -H "Authorization: Bearer $SECRET" -H "Content-Type: application/json" \
     -d '{"at": "2026-12-20T18:30:00Z"}' "https://cphb.vercel.app/api/bring?restore=1"
   ```

A restore is itself logged, so it can be undone the same way (restore to the
`seq` just before it). `{"seq": 0}` means the empty list from the very start,
as long as the history still reaches back that far. Open pages pick up the
restored list within about 15 seconds.

To fix one row rather than rewind everything, just edit it on the page.

## Using the module on a page

```html
<div id="bring"></div>
<script src="bring-list.js"></script>
<script>
  BringList.mount(document.getElementById('bring'), {
    // all optional
    strings: { add: 'add' },   // override any string, see the STRINGS object at the top of bring-list.js
    endpoint: '/api/bring',
    pollMs: 15000,             // refresh interval
    undoMs: 6000,              // how long "undo" stays after a remove
    idleMs: 600000             // stop refreshing after 10 min without any tap/key/scroll; resumes on the next one
  });
</script>
```

`mount` returns `{ refresh(), destroy() }`. Class names and the HTML structure
are documented in the comment at the top of `bring-list.js`.

## Running the tests

```sh
node --test test/bring-api.test.mjs          # backend, no network, no installs

# browsers (Chrome + WebKit + iPhone-sized WebKit); needs Playwright somewhere:
BRING_PLAYWRIGHT=/path/to/node_modules/playwright-core node test/bring-browser.test.mjs

node test/bring-dev-server.mjs               # then open http://localhost:4173/test/bring-demo.html
```

These run against the in-memory stand-in, not the real Upstash database.

## Removing the feature

1. Remove the mount snippet, the `<script src="bring-list.js">` tag and any
   bring-list styles from `index.html`.
2. Delete `api/bring.mjs`, `bring-list.js`, `test/`, `.vercelignore` and this file.
3. In Vercel: Storage -> the database -> Settings -> delete it (or just
   disconnect it from the project), and delete `BRING_ADMIN_SECRET` from
   Project Settings -> Environment Variables.

To only pause it (keep the data), remove the mount snippet from `index.html`.
