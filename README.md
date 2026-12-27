# RaveBSD

Self-hostable feature-rich instance of [RaveBookSearch](https://ravebooksearch.com).

Search many free book and audiobook sources at once, from your own machine. RaveBSD merges the results into one ranked list and finds direct download links for you. From 2.0 it also downloads books to your server, names and shelves them for you, and saves copies to any of your devices.

> RaveBookSearch has been sunset , RaveBSD will be the only way to access its features moving forward. It was a good run, but the website has gotten too popular for its own good. I didn't want to completely shut it down though, so this was the next best way to keep it alive and improve on the features in ways that were previously restricted.
## Screenshots

Click any screenshot to see it full size.

**Desktop**

<table>
<tr><td valign="top" align="center" width="50%"><a href="screenshots/desktop-discover.png"><img src="screenshots/thumbs/desktop-discover.jpg" alt="Discover"></a><br><sub>Discover</sub></td><td valign="top" align="center" width="50%"><a href="screenshots/desktop-advanced-search.png"><img src="screenshots/thumbs/desktop-advanced-search.jpg" alt="Advanced search"></a><br><sub>Advanced search</sub></td></tr>
<tr><td valign="top" align="center" width="50%"><a href="screenshots/desktop-searching.png"><img src="screenshots/thumbs/desktop-searching.jpg" alt="Searching"></a><br><sub>Searching</sub></td><td valign="top" align="center" width="50%"><a href="screenshots/desktop-settings-libraries.png"><img src="screenshots/thumbs/desktop-settings-libraries.jpg" alt="Settings"></a><br><sub>Settings</sub></td></tr>
<tr><td valign="top" align="center" width="50%"><a href="screenshots/desktop-results-ebooks.png"><img src="screenshots/thumbs/desktop-results-ebooks.jpg" alt="eBook results"></a><br><sub>eBook results</sub></td><td valign="top" align="center" width="50%"><a href="screenshots/desktop-results-audiobooks.png"><img src="screenshots/thumbs/desktop-results-audiobooks.jpg" alt="Audiobook results"></a><br><sub>Audiobook results</sub></td></tr>
<tr><td valign="top" align="center" width="50%"><a href="screenshots/desktop-shelf.png"><img src="screenshots/thumbs/desktop-shelf.jpg" alt="Your shelf"></a><br><sub>Your shelf</sub></td><td valign="top" align="center" width="50%"><a href="screenshots/desktop-stats.png"><img src="screenshots/thumbs/desktop-stats.jpg" alt="Stats"></a><br><sub>Stats</sub></td></tr>
</table>

**Phone**

<table>
<tr><td valign="top" align="center" width="25%"><a href="screenshots/phone-discover.png"><img src="screenshots/thumbs/phone-discover.jpg" alt="Discover"></a><br><sub>Discover</sub></td><td valign="top" align="center" width="25%"><a href="screenshots/phone-searching.png"><img src="screenshots/thumbs/phone-searching.jpg" alt="Searching"></a><br><sub>Searching</sub></td><td valign="top" align="center" width="25%"><a href="screenshots/phone-results-ebooks.png"><img src="screenshots/thumbs/phone-results-ebooks.jpg" alt="eBook results"></a><br><sub>eBook results</sub></td><td valign="top" align="center" width="25%"><a href="screenshots/phone-results-audiobooks.png"><img src="screenshots/thumbs/phone-results-audiobooks.jpg" alt="Audiobook results"></a><br><sub>Audiobook results</sub></td></tr>
<tr><td valign="top" align="center" width="25%"><a href="screenshots/phone-shelf.png"><img src="screenshots/thumbs/phone-shelf.jpg" alt="Your shelf"></a><br><sub>Your shelf</sub></td><td valign="top" align="center" width="25%"><a href="screenshots/phone-stats.png"><img src="screenshots/thumbs/phone-stats.jpg" alt="Stats"></a><br><sub>Stats</sub></td><td valign="top" align="center" width="25%"><a href="screenshots/phone-settings.png"><img src="screenshots/thumbs/phone-settings.jpg" alt="Settings"></a><br><sub>Settings</sub></td></tr>
</table>

## Sources

**eBooks**

| Source | Notes |
| --- | --- |
| LibGen | Tries another mirror when one is down or overloaded |
| Anna's Archive | May ask for a one-time human check, which you complete yourself in the admin panel under Libraries |
| WeLib | Asks for a one-time human check, which you complete yourself in the admin panel under Libraries. Its free downloads can start after a wait of about half a minute, which happens on the server, and it allows only a few before it asks for an account |
| Randombook | A LibGen front end with its own copies of the files, so it often works when LibGen itself does not. Covers and details come from LibGen's record of the same file |
| Z-Library | Works without an account. Adding your login makes it faster and gives direct downloads within your daily limit |
| Internet Archive | Lending-library items are left out |
| Project Gutenberg | |
| Standard Ebooks | Carefully produced public-domain EPUBs, in English |
| Faded Page | Books in the public domain in Canada. Searches titles |
| Planet eBook | About 80 classics |
| Global Grey | About 700 classics, with an emphasis on religion, myth and philosophy |
| Project Gutenberg Australia | Books in the public domain in Australia, George Orwell's among them. Some only as plain text |
| Thoth | Open-access academic books from many publishers |
| Libronera | Spanish eBooks as EPUB, from the file hosts it links. RaveBSD fills in the password the site prints on each book's page |
| Ebookelo | Mostly Spanish eBooks, as magnet links sent to qBittorrent or copied |
| Lectulandia | Spanish eBooks as EPUB, downloaded through antupload.com |
| textos.info | Public-domain eBooks in Spanish |
| Wolne Lektury | Polish classics |
| Liber Liber | Italian classics, as EPUB or PDF |
| Projecto Adamastor | Public-domain eBooks in Portuguese |
| Litteraturbanken | Swedish literature |
| Wikisource | English Wikisource's public-domain texts, made into an EPUB when you download one |
| OpenStax | |
| LibreTexts | |
| Memory of the World | |
| RoyalLib | Russian-language library. Refuses connections from some countries |
| Mobilism | Needs a free account. Without one, a title can be looked up by how it starts (choose Logged out on its card under Libraries; about half a minute) |

**Audiobooks**

| Source | Notes |
| --- | --- |
| AudiobookBay | Magnet links, sent to qBittorrent or copied, with an optional .torrent download |
| LibriVox | Whole recordings, with running time and readers |
| Lit2Go | About 200 classics, saved chapter by chapter as one book |
| Wolne Lektury | Polish classics, whole recordings with running time and readers |
| Liber Liber | Italian classics, saved chapter by chapter as one book |
| Storynory | Stories for children, in English. The chapters of a long one are saved as one book |
| AudiobooksBee | Links to the file host. Each file is looked up there first, and books whose file was removed are not listed |
| Internet Archive | Whole books, every track in one download, with running time |
| Mobilism | Needs a free account. Without one, a title can be looked up by how it starts (choose Logged out on its card under Libraries; about half a minute) |

The results page also has link pills for many more sites that can only be opened in your browser. Add, remove or reset them in the admin panel under Libraries.

## Install

You need [Docker](https://docs.docker.com/get-docker/) with Compose.

```
git clone https://github.com/IdleEndeavor/RaveBSD.git
cd RaveBSD
mkdir data books audiobooks downloads
cp .env.example .env
docker compose up -d
```

Open <http://localhost:8080>. The first run asks who RaveBSD is for, where your books should live and whether to connect qBittorrent. Everything is included, including the background browser that some sources need, so there is nothing else to set up.

**Settings** (in the nav bar) holds the options for your own browser and account. Everything else, from source logins to folders, accounts and API keys, is in the **admin panel**: the button at the bottom of Settings. Optional settings can also go in `.env`.

If `id -u` or `id -g` is not 1000, set `PUID` and `PGID` in `.env` before starting, otherwise RaveBSD cannot save into `data/` or your book folders.

**Books somewhere else?** Set `BOOKS_PATH` and `AUDIOBOOKS_PATH` in `.env` to the folders you want, for example the ones your reading apps already use.

**Port 8080 already taken?** Set `PORT` in `.env` to any free port (for example `PORT=8686`) and run `docker compose up -d` again. Without Docker, start it with `PORT=8686 npm start`.

**Without Docker:** install Node 24, then run `npm install` and `npm start`. The background browser is downloaded automatically. Books go in `data/books` and `data/audiobooks` unless you pick other folders at first run.

**qBittorrent and Gluetun** are ready to go in `compose.yaml`: uncomment them and follow the notes there. If you edit `compose.yaml`, `./update.sh` cannot update it when a new version changes it too (it says so and updates the image only). Compose also reads a `compose.override.yaml` next to it, so your own changes can live there instead.

## Troubleshooting

**Windows (Docker Desktop with WSL):** a Windows folder shared into Docker cannot hold the lock file the background browser puts in its profile. RaveBSD then keeps the profile inside the container and says so in `docker compose logs`, so a check you passed is forgotten whenever the container is recreated (an update, for example). To keep it, clone RaveBSD into your WSL home folder instead of a Windows drive, or give the profile its own Docker volume in a `compose.override.yaml`:

```yaml
services:
  ravebsd:
    volumes:
      - browser-profile:/data/browser-profile
volumes:
  browser-profile:
```

**Books not showing on the shelf?** In `compose.yaml` only the left side of each folder line is yours to change (or set `BOOKS_PATH` and `AUDIOBOOKS_PATH` in `.env`). The right side, `/books` and `/audiobooks`, is where RaveBSD looks inside the container.

**RaveBSD stops at start with "settings.json cannot be read":** the file in your data folder is there but cannot be opened, most often because it belongs to another user after a move (check `PUID` and `PGID` in `.env`). RaveBSD stops rather than start empty and offer first-run setup again. A damaged file is replaced by the copy kept beside it (`settings.json.bak`) on its own, and the damaged one is kept as `settings.json.corrupt-<time>`.

**A download says "Needs you":** the site behind it wants proof that you are a person. An admin presses "Pass the check" on the Shelf and passes it, and the download carries on. It waits 15 minutes.

**A library keeps asking for proof that you are a person:** that is the library's bot check, and RaveBSD can't/never solves it for you. Pass it once in the admin panel, under Libraries, and every search on the server uses that pass until the site lets it expire: Z-Library's lasts only minutes, Anna's Archive's much longer. Checks come back more often when the server shares its address with many others (a VPN, Cloudflare WARP). On a public instance, the admin panel can also let visitors pass the check (under Access): they only ever see the check itself.

## Update

```
./update.sh
```

It pulls the newest version, including any changes to `compose.yaml`, and restarts RaveBSD. Your `data/` folder and your books are untouched. The running version is shown at the bottom of Settings.

To update automatically, run it from cron, for example every night at 4:

```
0 4 * * * cd /path/to/RaveBSD && ./update.sh
```

## Upgrading from 1.x

2.0 changes how RaveBSD is set up, so a 1.x install needs these steps once:

```
cd /path/to/RaveBSD
git pull
mkdir -p books audiobooks downloads
docker compose pull
docker compose up -d
```

`git pull` matters: 2.0's `compose.yaml` adds the folders your books are saved to and a profile that keeps the background browser sandboxed. With the old `compose.yaml`, downloaded books stay inside the container and are lost when it is recreated. From now on `./update.sh` does this for you.

What changes:

- The **Backend page is gone.** Its options are in Settings and the admin panel.
- The **first-run setup** opens once, so you can pick who RaveBSD is for and where books go.
- Your **settings and source logins carry over.**
- **Stats start again.** 1.x counted searches, 2.0 counts downloads, so the old numbers are not carried over.
- `/api/v1/search` **still works** with the same `X-API-Key` header. Answers have a few more fields.

## Who can use it

Pick one at first run, and change it later in the admin panel under Access.

| Mode | For | Signing in |
| --- | --- | --- |
| Just me | One person | Optional password |
| Friends and family | People you know, sharing one shelf | Everyone signs in with an account you make in the admin panel. Users search, download and save; admins also run the server |
| Public | Anyone with the link | Visitors need no account. Each sees only their own downloads, within a space limit, and they are cleared after a week (both adjustable). Everything else needs the admin sign-in |

Notes:

- Admins can sign out every device at once in the admin panel under Access.
- On a public instance there are no API keys, and folders, logins and addresses stay hidden from visitors. Visitors cannot download Z-Library results to the server, as those downloads count against your account's daily limit; they can still open the book on Z-Library.
- `PUBLIC_INSTANCE=1` in `.env` fixes the instance to public.

## Access it from outside your home

The safest way to reach your instance from other places is still [Tailscale](https://tailscale.com) (private to your own devices) or a [Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/) with Cloudflare Access in front (your own domain, with a login). Point either one at the port RaveBSD runs on.

If you open it to the internet yourself, use Friends and family or Public, never Just me without a password. Behind a reverse proxy, set `TRUST_PROXY=1` in `.env` so sign-in and visitor limits see each visitor's own address.

Just me without a password only answers to IP addresses, `localhost` and local names (`.local`, `.lan`, `.ts.net` and similar), so other websites cannot reach it through DNS tricks. If you open it by another name, list it in `ALLOWED_HOSTS`.

## Your data

Everything RaveBSD saves is in the `data/` folder next to `compose.yaml`, and your books are in `books/` and `audiobooks/` (or the folders you chose):

| File | What it holds |
| --- | --- |
| `settings.json` | Your settings, source logins and accounts (passwords are stored hashed) |
| `shelf.json` | The list of books on your shelf |
| `stats.json` | Download counts per day |
| `browser-profile/` | The background browser's saved state, including a passed Anna's Archive check |
| `ublock/` | [uBlock Origin Lite](https://github.com/uBlockOrigin/uBOL-home) (GPL-3.0), which blocks adverts in the background browser. Made again by itself if deleted |
| `models/` | The optional AI's model (533 MB or 1.3 GB), only after you switch it on |
| `times.json` | How long each library's last answers took, so a search waits for each just long enough |
| `sites.json` | Which button led to the file on each site, so the next download there is quicker |
| `*.bak` | The previous copy of each file above, used if a file is ever damaged. `settings.json.bak` holds your logins too |

- For results without a file link, RaveBSD opens the source's page in its background browser, waits out timers and presses the download button. It also opens the file hosts that page links to. It never signs in or pays there. Some sites do not allow automated downloads, and an account used that way can be closed: whether to use it is up to you. Switch it off in the admin panel under Libraries (Download from source pages).
- The optional AI (off until you switch it on) helps to tell which button downloads the file and which part of an unclear title is the author; with it on, results it helped with, or whose details were tidied automatically by rules, say "(AI)"; hover to see which. It runs on your server and sends nothing out; its model comes from Hugging Face once. There are two sizes, picked based off your machine automatically or by you (admin panel, AI): they need about 1 or 2 GB of free memory while they work.
- Nothing is sent anywhere except to the sources you search and the sites your downloads come from. The only other requests are to [SLUM](https://open-slum.org) every 30 minutes for mirror status (switch it off under Libraries), to a public torrent cache (itorrents.org) when you press Torrent file on an audiobook, to GitHub when you press Check now (for updates) and to Project Gutenberg when you press Check connection, both in the admin panel under System. With Gluetun switched on, a connection to Cloudflare's or Quad9's DNS service is opened and closed once a minute, through the tunnel, to see that it works. Outside Docker, the background browser is also downloaded once from Playwright when you install. None of them carry your searches.
- Searches themselves are never saved, and they are not written to the logs. Recent results stay in memory for 10 minutes to speed up repeat searches. So that an open results page still works after a restart, the books it lists (not the words searched for) are written to `data/results.json` as the server stops, and that file is deleted as it starts again.
- Stats can be switched off in the admin panel under Privacy and backup ("Keep stats"). Switching them off also deletes what was counted.

## Backup and restore

Back up the whole deployment by copying the project folder, or just the parts that matter:

```
tar czf ravebsd-backup.tgz compose.yaml .env data books audiobooks
```

To restore, unpack the archive on any machine with Docker and run `docker compose up -d` again.

For settings only, the admin panel has a backup file under Privacy and backup: settings, source logins, the shelf list and stats in one file, without the books. It holds your logins, so keep it private.

## Contributions

All contributions and improvements are welcome: fixes, new sources, translations, design, docs. Open an issue or a pull request on GitHub.

Every folder in the repository has a `development-aide.md` that explains what that part of RaveBSD does, how it connects to the rest, the names worth knowing (files, functions, classes, routes) and the rules it follows. Start with [`src/development-aide.md`](src/development-aide.md) for the server and [`public/js/development-aide.md`](public/js/development-aide.md) for the page. Run `npm test` before sending a change; GitHub also runs it on every pull request.

Thanks to [@matsver](https://github.com/matsver) for the first pull request ([#1](https://github.com/IdleEndeavor/RaveBSD/pull/1)), which updated the LibGen scraper to search by ISBN.

Thanks to [@rodrigobustamante](https://github.com/rodrigobustamante) for pull requests [#11](https://github.com/IdleEndeavor/RaveBSD/pull/11) to [#27](https://github.com/IdleEndeavor/RaveBSD/pull/27): Standard Ebooks, Wikisource, Libronera, Ebookelo and Lectulandia as sources, every library declared once in the code, sturdier downloads, saved files and torrents across restarts, tighter security for sign-ins, the scripting API, the container and outgoing requests, file names in every script, search matching across languages, keyboard focus fixes, and tests on every pull request.

Thanks to [@JahniCodes](https://github.com/JahniCodes) for keeping the phone tab bar off the advanced search sheet ([#31](https://github.com/IdleEndeavor/RaveBSD/pull/31)), [@sweetgiorni](https://github.com/sweetgiorni) for filing single-file audiobooks in their own folder ([#32](https://github.com/IdleEndeavor/RaveBSD/pull/32)) and [@AndreRovira](https://github.com/AndreRovira) for the Playwright update ([#34](https://github.com/IdleEndeavor/RaveBSD/pull/34)).

## Future plans

- Integration as a source for locally hosted instances of 4get search and SearXNG
- Integration as a plugin for Calibre
- AppImage variant for use as a desktop app

## Donations (Thank YOU!)
<a href="https://www.buymeacoffee.com/parsleyafterglow" target="_blank"><img src="https://cdn.buymeacoffee.com/buttons/default-orange.png" alt="Buy Me A Coffee" height="41" width="174"></a>

## Contact
ravesearch.nmmw4@aleeas.com
