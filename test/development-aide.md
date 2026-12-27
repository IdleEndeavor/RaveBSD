# test/ : checks

Plain Node scripts using `node:assert`. No test framework, no network (the access test starts throwaway local servers on spare ports with their own data folders). `npm test` runs them all in order and stops at the first failure. GitHub runs `npm test` on every pull request (`test.yml`) and before every image build (`publish.yml`).

| File | What it checks |
| --- | --- |
| `syntax.test.mjs` | Every file in `public/js/` and `src/` parses (`node --check`). The server serves page scripts as they are, so this catches typos before a browser does. |
| `sources.test.mjs` | Pure helpers in `src/sources.js`: size parsing (including RoyalLib's Cyrillic units), relevance and ranking with author words, mirror ordering and hedged mirror fetches, timeouts and caching, User-Agent mode, advanced search options. |
| `rename.test.mjs` | Naming templates in `src/rename.js`: tokens, empty tokens dropping their brackets, author name order, junk tags, unsafe characters and path climbing. |
| `slum.test.mjs` | Reading SLUM's status page and ordering mirrors by it (`src/slum.js`). |
| `netguard.test.mjs` | Private, loopback, link-local, carrier-grade NAT and IPv6 forms are refused; public addresses pass; `readCapped` stops reading a body at its limit (`src/netguard.js`). |
| `zip.test.mjs` | A folder zipped by `zipFolder` unpacks with `extractZip`, and an entry naming a path outside the folder is skipped (`src/zip.js`). |
| `persist.test.mjs` | Saved files (`src/config.js`): a damaged `settings.json` comes back from its `.bak`, one that cannot be read stops the server untouched, a damaged shelf list is set aside. Results of an open page survive a restart (`putAwayResults` in `src/sources.js`). |
| `torrents.test.mjs` | Torrents across a restart, against a stand-in qBittorrent on a local port: jobs left queued or being filed carry on, a torrent qBittorrent already has is not added twice, watcher rounds never overlap. |
| `links.test.mjs` | Files, buttons, timers, titles and authors read from invented pages (`src/links.js`); Mobilism's member search and the guest title lookup against an invented forum (`src/sources.js`). |
| `tidy.test.mjs` | Author names, titles and series as the libraries really write them (`src/tidy.js`). |
| `ai.test.mjs` | The model wrapper against a fake engine: good and bad answers, a crash, a timeout (`src/ai.js`). |
| `agent.test.mjs` | Downloads through an invented file host in the real browser: a timer, an advert pop-up, a fake button, a check for people, a dead mirror (`src/agent.js`). Skipped without the browser. |
| `checks.test.mjs` | A made-up Z-Library with a bot check on its pages, its API or both, a refused login, and none answering: who is called and what passing the check changes. Skipped without the browser. |
| `access.test.mjs` | The three access modes end to end: who may reach which route, sign-in and its limits, visitors' own shelves, shared copies, quotas and expiry, allowances, live events ending when a session changes, visitors passing a library's bot check, downloads never sharing a file, files left behind by an earlier try. |

## How the tests are written

- One file per module, named `<module>.test.mjs`, each listed in the `test` script in `package.json`.
- Pure functions are tested directly. Scraper tests hold a small sample of the site's HTML and check what the parser returns, so no test calls a live site.
- Tests that touch settings or the shelf set `DATA_DIR` to a fresh temporary folder before importing `src/` modules, as `access.test.mjs` does.
