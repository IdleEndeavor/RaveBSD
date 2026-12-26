# src/ : the server

Everything that runs on the RaveBSD server. Plain Node 24 ES modules, no framework, no build step. The only dependency is Playwright (optional, for the background browser). `npm start` runs `node src/server.js`.

## Files

| File | What it does |
| --- | --- |
| `server.js` | Entry point. `node:http` server: the auth gate, cross-site guard, host check, the app API (`/api/*`), live events (`/events`), saving files to devices (`/files/<id>`), covers (`/cover`), the verify view (`/browser/*`: admins, plus anyone else while `visitors.verify` is on and a library waits for a check, limited to their own window and the check itself) and the static page from `public/`. Hands search routes to `sources.js`. Open `/events` streams are checked again after every change through the API and on each 25 s ping, and end when their session no longer holds (`dropStale`). |
| `sources.js` | The search core: one scraper per library, link resolvers, mirror health and ordering, ranking, the merged search (`runFullSearch`) and the search routes (its default export, a `fetch(request)` handler). The header comment is a map of the file and a recipe for adding a source. |
| `config.js` | Settings (`data/settings.json`) and counts (`data/stats.json`), and `readJson`/`writeJson` for every saved file: flushed to disk, the previous copy kept as `.bak`, a damaged file never read as a first run. `DEFAULTS` is the settings schema: `patchSettings()` only accepts keys that exist there, with the same type (and a value from `CHOICES` where there is one). `publicSettings()` is what the page may see, secrets replaced by "is it set" flags. |
| `auth.js` | Accounts (scrypt), signed session cookies, visitor ids, API keys (stored as sha256), sign-in limits (10 wrong tries per address and name, 30 per address, per 10 minutes; hashes computed off the main thread), and `who(req)`, which decides `admin`, `user`, `visitor` or `none` for every request. |
| `jobs.js` | Downloads to the server, renaming, and the shelf (`data/shelf.json`). A job is queued, downloading, renaming or failed; when it finishes it leaves the job list and becomes a shelf item. Emits every change on `events`, which `server.js` forwards over SSE. Also visitor ownership, quotas, expiry (`tidy`) and free-space warnings. A write error ends that download only. The file is closed before it is moved, and sizes are read before moving (some Windows folders shared into Docker show a moved file late). Names being filed are reserved (`filing`), so two downloads never pick the same one, and copies and multi-track folders are built under `.incoming` and renamed when complete. Torrents carry on after a restart, whether they were downloading, being handed over or being filed. Timer jobs log their errors instead of stopping the server. |
| `rename.js` | Naming templates (`{author}/{title} ({year}).{ext}`). Pure functions with no Node APIs, because the page imports the same file (served as `/js/rename.js`) for live previews. `safeSegment()` keeps scraped names from climbing out of the shelf folder. |
| `browser.js` | Optional background Chromium (Playwright) with one persistent profile in the data folder. Used for sites behind bot checks (Anna's Archive, Z-Library, WeLib) and for the Verify view, where a person passes a check through screenshots. Stale `Singleton*` lock files are cleared before each launch; a folder that cannot hold the lock (one it may not write to, or a Windows folder shared into Docker) moves the profile to the temp folder. Fails soft: without Playwright every function returns null or false. |
| `netguard.js` | `fetchPublic()`: links scraped off other sites (covers, files) may only reach public addresses, checked again on every redirect and connected to at the very address that was checked (no second DNS lookup), so a listing cannot point the server at the owner's router or other containers. `readCapped()` reads a body up to a limit and no further (covers). |
| `slum.js` | Reads open-slum.org (the Shadow Library Uptime Monitor) every 30 minutes and orders mirrors by status. Cards are matched by the page they link to (`annas.html`), not their heading; a 403 is asked again once with RaveBSD's own User-Agent. Local health still has the last word. |
| `qbit.js` | qBittorrent Web API v2 client: log in, add a magnet in RaveBSD's category, read progress, remove, map paths between containers. |
| `vpn.js` | Gluetun control server: is the tunnel up, exit IP and place, switch exit. `vpnBlocks()` pauses searching and downloading when the tunnel drops (if the owner asked for that). |
| `zip.js` | Store-only zip writer (an audiobook folder is saved to a device as one file) and a bounded, traversal-safe `extractZip` (audiobooks that arrive zipped). No ZIP64, so nothing over 4 GB. |

## How a request flows

1. `server.js` answers `/health`, then refuses cross-site writes (`crossSite`), then asks `auth.who(req)`.
2. With nobody signing in (private mode, no password), only trusted host names are answered (`hostTrusted`, `ALLOWED_HOSTS`), which stops DNS rebinding.
3. `/api/session`, `/api/login`, `/api/logout` and `/api/setup` are always open. Page files are static. Before setup is done, only what the setup page calls answers (`SETUP_OPEN`), so an upgraded 1.x install's logins stay out of reach.
4. Non-admins may only reach the routes in `OPEN` (server.js). Everything else is admin only. `/api/v1/*` needs an `X-API-Key` whenever keys are in use, unless the caller has a signed-in session; it answers CORS preflights (`API_CORS`), and other websites may read its answers only when they send a valid key.
5. `/search/*`, `/resolve`, `/dl/*`, `/torrent` and `/api/v1/search` go to `sources.js`. Search answers can come from the 10-minute cache, so every JSON answer is rewritten on the way out (`jobs.liveMarks`): "On the shelf", the job and the file name are always current, and a visitor only sees their own books marked.

## What keeps it safe

- The page never sends a URL for the server to fetch. Downloads go by result id (`getResult` in sources.js), files and covers by shelf id. Links stay on the server.
- Anything fetched from a scraped link goes through `netguard.fetchPublic`.
- File names from the internet go through `rename.safeSegment`; files are only served if `jobs.fileFor()` finds them inside a shelf folder.
- Secrets (`settings.secrets`, `settings.credentials`, `qbit.password`, `vpn.apiKey`) are never returned to the page. The admin's backup file (`/api/backup`) is the one place they leave the server.
- `viewSettings` and `viewItem` in server.js strip folders, addresses and account names for non-admins.
- Visitors have per-address allowances beside the 30 searches per 5 minutes: `/resolve`, `/cover` and `/torrent` (`VISITOR_FETCHES`), and Z-Library downloads stay the owner's (they count against the account's daily limit).
- The backup answers `GET` only and is never cached (`Cache-Control: no-store`).

## Where things are listed

- **Sources**: one entry each in `SOURCES` (`sources.js`), whose header comment has the recipe for a new one. The admin panel's list (`LIBRARIES` in `server.js`) and the page's library names (`libraries` in `/api/settings`) are built from it. Each parser has a test in `test/sources.test.mjs`.
- **Settings**: a key in `DEFAULTS` (`config.js`), plus `CHOICES` for a choice, is saved, validated and sent to admins automatically. Non-admins only see what `viewSettings` in `server.js` passes on. The controls are drawn in `public/js/settings.js`.
- **API routes**: all live in `api()` in `server.js`, and are admin only unless listed in `OPEN`.

## Environment variables

`PORT`, `DATA_DIR`, `BOOKS_DIR`, `AUDIOBOOKS_DIR`, `API_KEY`, `USER_AGENT_MODE`, `PUBLIC_INSTANCE`, `TRUST_PROXY`, `ALLOWED_HOSTS`, `BUILD_ID`, `BROWSER_IN_CONTAINER`, `ZLIB_*`, `MOBILISM_*`. `.env.example` at the root describes each one.
