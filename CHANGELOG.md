# Changelog

## 2.7.2 — 2026-12-23

### Changes
- **Series parts are no longer added to your reading list by themselves.** A big series could add hundreds of works. Set `FOLLOW_SERIES=on` to get the 2.7.0 behaviour back. Works already added stay until you remove them.

## 2.7.1 — 2026-12-22

### Changes
- The badges the reader adds to AO3 pages (unread, finished, in list) and its pop-up message now match the dark purple look.

## 2.7.0 — 2026-12-22

### New
- **Every part of a series is added to your reading list** when the work or the series is on it, with the same notify and download settings. A work you remove stays removed.
- **Each work and series shows when it was last scanned**, in the dashboard and the reader. Works that were never scanned are now caught up at up to 250 a day.
- **PostgreSQL** can be used instead of the built-in SQLite files (`DATABASE_URL`). Existing data is copied over on the first start. Backups work the same and restore into either.
- **New look** for the dashboard and the reader: one dark theme, sidebar and cards.

### Changes
- **Notifications are only sent for new chapters**, and list their numbers and titles. Tapping one opens the first new chapter. A typo fix or other edit no longer sends anything (it still refreshes a downloaded EPUB).
- **The browser extension has been removed.**
- Light mode has been removed, along with the reader's Appearance setting. AO3 pages in the reader now always use AO3's dark “Reversi” skin.

### Fixes
- **"Install now" in the reader closed the app and then nothing happened.** Windows gave the install helper no console, so it quit before its first line. It now gets its own window, and the reader only closes once the helper says it is running. **Install 2.7.0 by hand once** (run the MSI from the release page): the updater in older versions is the part that is broken.
- Series with more than 20 works were cut off after the first page.

## 2.6.11 — 2026-12-18

### Fixes
- **Confirmation dialogs in the dashboard did nothing in Firefox.** Pressing the confirm button (*Forget*, *Delete*, *Restore* and the like) was read as "cancelled" because Firefox clears the dialog's result when a button without a value submits it. This is the real reason *Forget reading position* seemed broken. The dialog now remembers the confirm click itself instead of relying on the browser's result. Tested in Firefox and Chromium.

## 2.6.10 — 2026-12-18

### Fixes
- **The dashboard no longer gets stuck on an old version behind Cloudflare (or any CDN).** The dashboard's `.js` and `.css` files were served without cache headers, so Cloudflare kept them for hours and browsers kept running the previous dashboard after an upgrade. This is why the *Forget reading position* fix in 2.6.9 did nothing for some people. The files are now sent with `Cache-Control: no-store`. If you are behind Cloudflare, purge its cache once after updating (*Caching → Configuration → Purge Everything*); after that, upgrades show up right away.

## 2.6.9 — 2026-12-18

### Fixes
- **"Forget reading position" in the dashboard now does what it looks like it does.** For a work that is also in your reading list, forgetting only the position left the row on screen, so the button seemed broken. The button now also works on works that are only in the reading list, and the confirmation has a checkbox (on by default) to remove the work from your reading list too. Devices drop the entry at their next sync.

## 2.6.8 — 2026-12-18

### Fixes
- **The monthly scan of tracked works is capped per day** (see 2.6.7). Without a cap, the first pass over thousands of never-seen works would have run for about 12 hours straight.

## 2.6.7 — 2026-12-18

### New
- **Tracked works are scanned once a month.** Works you have a reading position in but that are in no reading list were never checked at all. They now get a check every 30 days (`SCHEDULE_TRACKED_DAYS`), oldest first, 5 at a time, and only when nothing else is due, so they never get in the way of the reading list. A daily cap (about 1.5× the monthly share, at least 50 works a day) spreads the first pass over thousands of never-seen works across weeks. Lost works are looked at again after 30 days as before.
- **Lost works have their own filter** in the dashboard (*Lost on AO3*, shown with a count and highlighted when there are any) and in the reader (*Lost*). Every dashboard filter now shows how many works it holds, and *Reading* is renamed *Tracked works*.
- **Series in *Other saved pages* show their name** instead of "Series 123456", taken from the tracker's cache.

### Fixes
- **The dashboard now shows a scan you start from the reader.** A full scan (⟳) is worked off one work at a time, outside the tracker's own schedule, so the Overview looked idle while it ran. It now says "Checking works for you", how many are left and roughly how long that takes at the current pace.

## 2.6.6 — 2026-12-17

### Fixes
- **No more notifications for works that did not change.** AO3 writes the same date two ways ("03 Apr 2017" in search results, "2017-04-03" on the work page). When 2.6.3 switched the tracker to reading work pages, every work's version looked different, so it sent an "Updated" message (and re-saved an EPUB) for works with no new chapter. Versions are now compared with the date in one format, including the versions already recorded.

### New
- **The notification names the fandom** first: "Good Omens · Chapter 4/10 · by …".

## 2.6.5 — 2026-12-17

### New
- **Optional Byparr / FlareSolverr support (`BYPARR_URL`).** AO3's bot filter ("our systems think you may be a robot") refuses the tracker's plain requests even at a trickle. With `BYPARR_URL=http://host:8191` set, the tracker fetches AO3 pages through that service, a real browser that passes the filter, and keeps its own slow pacing and pauses. `BYPARR_TIMEOUT_SECONDS` (default 60) bounds one page. Limits: Byparr cannot send your AO3 login, so works that need a login stay *Unavailable* to the tracker (the reader still reads them with your own login), and EPUB downloads (*Save to library*, auto-download) still go straight to AO3. `/api/status` shows `fetchVia`.

## 2.6.4 — 2026-12-17

### New
- **When AO3 refuses a request, the tracker now records exactly what it was**: the page asked for, AO3's status and headers (Retry-After, server, Cloudflare ray and mitigation), the first words of its reply and whether your login cookie was sent (never the cookie itself). It is logged as `AO3 refused a request` and shown as `lastRateLimit` in `/api/status`.

## 2.6.3 — 2026-12-17

### Fixes
- **The tracker now checks each work through its own page instead of AO3's search.** AO3 answered the tracker's batched searches with 429 while single work pages still loaded, so the background checks now read one page per work (about 15 per slice, then a rest). It costs more requests than one search per 20 works, but the schedule only asks for the works that are due, which is a handful per hour. Set `AO3_CHECK_VIA=search` to go back to batched searches.

## 2.6.2 — 2026-12-17

### New
- **Lost works.** When AO3 answers *404* for a work (usually deleted by its author), it is tagged **Lost** in the reader and the dashboard (there is also a *Lost on AO3* filter). Its title and your reading position are kept, nothing is lost on your side, and AO3 is only asked about it again after 30 days (`SCHEDULE_LOST_DAYS`) in case it comes back; if it does, the tag disappears. Works that are merely restricted or hidden stay *Unavailable*, not *Lost*.

### Fixes
- **Reader update: the helper window is now visible.** The hidden helper could raise the Windows permission prompt without the foreground, so it never appeared. The small PowerShell window now shows what it is doing, and the prompt can take the foreground. (Applies once 2.6.2 is installed; earlier versions use their old helper.)

## 2.6.1 — 2026-12-17

### Fixes
- **AO3 server errors (502/503) no longer cause a probe every minute.** Repeated 5xx now back off 1, 2, 4 … up to 20 minutes, and the error shown in the dashboard/`/api/status` includes AO3's response (status line, server, Retry-After, first words of the page) so you can see what AO3 is actually saying.

## 2.6.0 — 2026-12-17

### One container
- **Sync, tracker, dashboard and backups are now a single container** (`ghcr.io/mbols2510/ao3track-ao3track`) on one port. The reader and extension work unchanged: use the same address for *Sync server* and *Tracker*. A second hostname for the same server (e.g. an old `tracker.` name) keeps working.
- **New dashboard**, rewritten as one friendly page: Overview (including AO3 tracker health), Reading list & works with bulk actions, Notifications, Backups, Connect apps, Import & export, Account. Same colours, works on phones.

### New
- **Scheduled backups** with a manager in the dashboard (owner only): daily/weekly/every-N-hours at a time you choose, keep the last N and/or delete after N days (the newest 3 are always kept), *Back up now*, download, delete, restore with a safety copy, cleanup preview. Mount a folder at `/backups` (`BACKUP_DIR_HOST`).
- **Notifications are on by default** for every work in your reading list (first sight of a work is silent, so nothing floods). Switch single works off; that sticks.
- **Save to library** in AO3's *Download* menu (reader and extension): *Regular* or *Adult* saves the EPUB straight into the tracker's library folder.
- The reader shares your AO3 login with your tracker (setting: *Let my tracker use my AO3 login*), so its requests are made logged-in.

### Fewer rate limits
- The old pattern (a full re-check of everything every hour) kept re-triggering AO3's limit; once paused, every retry restarted the penalty. Now one scheduler checks works by need: ongoing & recently updated every 3 h, quieter ones every 12–48 h, finished works weekly, in small slices.
- Gentler default pace (about 3 requests/minute), a rate limit halves the pace and it recovers slowly, a pause no longer retries background work in a loop, `Retry-After` is honoured. Tuning variables: see `.env.example`.
- `/api/status` and the dashboard show how long a pass took, what is due and when the next check runs.

### Fixes
- **Reader update no longer stalls** at "close the application": the helper makes sure every reader process is gone, asks for the Windows permission prompt, checks the result, writes a log and reopens the reader. A failed update is reported on the next start.
- **Taskbar pin keeps its icon** across updates: the installer no longer removes the old exe before writing the new one, and the shortcuts carry the reader's app ID. (Re-pin once after this update.)

### Upgrading
- **Servers:** replace the two containers by one. Put the contents of both data folders in one `/data` (`tracksync.db` and `tracker.db`), use the new `docker-compose.yml`, and remove `RATE_REFILL_SECONDS` / `RATE_MIN_INTERVAL_SECONDS` overrides to get the new pace. `INTERNAL_TOKEN` is no longer needed.
- **Reader:** run `ArchiveTrackReader-2.6.0-x64.msi`. If *Install now* misbehaves on the old version, install the MSI by hand once.

## 2.5.1 — 2026-12-08

### Fixes
- **Reader: the tracking options are now right in the right-click menu** instead of behind *Tracking options…*, and the auto-download choice no longer shows *Regular* and *Off* both ticked. Regular and Adult are two ticks of which at most one is on; click the ticked one to switch it off.

## 2.5.0 — 2026-12-08

### New
- **Desktop reader: track, notify and auto-download without the dashboard.** Right-click a work in the reading list (or press the context-menu key), a work link on AO3, or the page of the work you're reading: *Notify me on updates*, *Auto-download EPUB to Regular / Adult library* and *Remove from tracked*. The dashboard keeps the same options. Needs the 2.4+ servers.

### Upgrading
- **Servers:** unchanged since 2.4.1.
- **Reader:** run `ArchiveTrackReader-2.5.0-x64.msi`.

## 2.4.1 — 2026-12-08

### Fixes
- **The tracker image of 2.4.0 crashed on start** (`Identifier 'createRequire' has already been declared`). The bundle now starts correctly. If you pulled 2.4.0, run `docker compose pull && docker compose up -d` again.

## 2.4.0 — 2026-12-08

### New
- **Right-click a work in *Works tracked*** (or use its ⋯ button) to remove it, turn update notifications on, or choose auto-download. Right-clicking one of several selected works applies to all of them.
- **ntfy notifications.** Set your ntfy server, topic and optional token under *Update notifications* in the dashboard (with a *Send test* button). Works with *Notify me on updates* get one message per new version, with a link to the work. Turning it on never sends a message for the current version.
- **Auto-download as EPUB.** Choose *Regular library* or *Adult library* per work; the tracker downloads AO3's HTML, converts it to an EPUB with a generated cover (same look as Calibre's AO3 covers), tags and series metadata, and saves it as `<library>/<series or work title>/<work>.epub` (`02 - Title.epub` inside a series). Updated works overwrite their file. Set the folders with `LIBRARY_REGULAR` / `LIBRARY_ADULT` (see `.env.example`).

### Fewer rate-limit hits
- A rate-limit pause now survives a restart of the tracker.
- After a pause the tracker runs at half speed for 10 minutes, and request spacing has a little random jitter.
- Works AO3 keeps not showing (restricted or deleted) are retried less and less often instead of every refresh.
- Downloads share the same queue but always go last, behind checks.

### Upgrading
- **Servers:** `docker compose pull && docker compose up -d`. To use auto-download, add the library volumes and `LIBRARY_DIR_*` variables from `docker-compose.yml` to your compose file.
- **Reader / extension:** only the version number changed.

## 2.3.0 — 2026-10-06

### Enhancements
- **A series' works are grouped under the series** ([#13](https://github.com/mbols2510/AO3-track-reader-V2/issues/13)). In the reading list, the works of a series now appear as a sub-group under the series card, inside the right fandom group. They are added automatically even if you never listed them yourself (remove the series to remove them).

### Fixes
- **Series no longer sit under "Waiting for details"** ([#13](https://github.com/mbols2510/AO3-track-reader-V2/issues/13)). A series takes its fandom from its works, but when the reader used a tracker those works were never looked up unless you had listed them. The refresh now looks them up too.
- **Update checks used Gitea** (the project has since moved back to GitHub; they use GitHub again) ([#12](https://github.com/mbols2510/AO3-track-reader-V2/issues/12)). The tracker now looks for new reader versions on the Gitea server instead of GitHub.

### Upgrading
- **Servers:** `docker compose pull && docker compose up -d` (add your usual `-f` files). In `.env`, replace `GITHUB_TOKEN` / `GITHUB_REPO` with `GITEA_TOKEN` (only needed while the repository is private) and optionally `GITEA_URL` / `GITEA_REPO`; see `.env.example`.
- **Reader:** run `ArchiveTrackReader-2.3.0-x64.msi`. Readers older than 2.3.0 still ask the tracker, so they get the update through it once the tracker is upgraded.
- **Extension:** unchanged apart from the version number.
- Gitea publishes no checksum for release files, so the reader checks an update's size but not its sha256 any more.

## 2.2.2 — 2026-09-27

### Fixes
- **Updates are checked before they're installed.** A reader update downloaded with *Install now* could arrive damaged (cut off by a reverse proxy or a dropped connection, or fetched while GitHub was still receiving the file), and Windows Installer then only said *"The cabinet file app.cab … is corrupted"*. The reader now checks the downloaded installer's size and checksum against the release before running it. If they don't match, nothing is installed; the reader says what went wrong and offers the release page. The tracker also no longer offers installer files that are still being uploaded.

### Upgrading
- **Servers:** `docker compose pull && docker compose up -d` (add your usual `-f` files). The tracker change takes effect right away.
- **Reader:** the check protects updates made *from* 2.2.2 onwards. To get 2.2.2 itself, run `ArchiveTrackReader-2.2.2-x64.msi` downloaded from the release page. *Install now* also works if your connection to the tracker doesn't cut large downloads.
- **Extension:** unchanged apart from the version number.

## 2.2.1 — 2026-09-27

### Fixes
- **Updating the reader no longer loses the program** ([#10](https://github.com/mbols2510/AO3-track-reader-V2/issues/10)). After installing an update, the reader sometimes couldn't start because `ArchiveTrackReader.exe` had disappeared, and you had to run the installer a second time. While removing the old version, Windows could delete files it had decided not to copy again, especially if the reader was still open. The installer now always writes every file of the app. *Install now* waits until the reader has fully closed, installs the update, then opens the reader again. If your current install is missing its .exe, installing 2.2.1 repairs it.
- **The dashboard's *Works tracked* list shows your works again** ([#11](https://github.com/mbols2510/AO3-track-reader-V2/issues/11)). A single saved position with an unusually large number in it (these can come from data brought over from the original service or restored from a backup) made the whole list fail to load, while the counter above it still showed the right total. Such values are now read safely, and your saved data isn't changed. If the list ever can't load, it now says why and offers *Try again* instead of staying empty. The same values could also stop a new device's first sync, which works now too.
- Importing the old Windows app's database no longer fails on such values either.

### Upgrading
- **Servers:** `docker compose pull && docker compose up -d` (add your usual `-f` files). Only the TrackSync container changed in a way you'll notice.
- **Reader:** use *Settings → Check for updates* → *Install now*, or run `ArchiveTrackReader-2.2.1-x64.msi`. This is the first update that uses the fixed installer, so it also repairs an install that lost its .exe.
- **Extension:** no changes that need action; reload it from `ao3track-extension-2.2.1.zip` if you like to stay current.

## 2.2.0 — 2026-09-27

### Enhancements
- **Server images follow "latest"** ([#4](https://github.com/mbols2510/AO3-track-reader-V2/issues/4)). Every release now also publishes the Docker images as `latest` (and as `2.2.0`), and `docker-compose.yml` downloads them instead of building locally. Which version runs is set by `AO3TRACK_VERSION` in `.env` (`latest` by default, or pin one such as `2.2.0`), so you no longer edit the compose file. Update with `docker compose pull && docker compose up -d`. To build from source instead, add `-f docker-compose.build.yml`.
- **The reader tells you about new versions** ([#5](https://github.com/mbols2510/AO3-track-reader-V2/issues/5)). Shortly after it starts (and via *Settings → Check for updates*) the reader asks your tracker whether a newer version exists. If so it offers *Install now*, *Later* or *Skip this version*; *Install now* downloads the installer through your tracker and runs it, and your data is kept. Because the repository is private, the tracker needs a read-only GitHub token in `.env` (`GITHUB_TOKEN`, see Upgrading).
- **The tracker container does the reading-list checks** ([#7](https://github.com/mbols2510/AO3-track-reader-V2/issues/7)). With a tracker set, the reader no longer checks AO3 when it starts or on its own schedule. It shows what the tracker found, and the tracker keeps checking every 6 hours even while the reader is closed. Press ⟳ in the reading list to have the tracker check right away. Works added on another device show *Not checked yet* until then.
- **Delete reading positions in the dashboard** ([#8](https://github.com/mbols2510/AO3-track-reader-V2/issues/8)). The TrackSync dashboard has a new *Works tracked* list with every work you have a saved position for (title, chapter, last read), a filter, and *Delete* per work or for a selection. Deleted positions also disappear from the reader and extension at their next sync; if you read the work again later, it's tracked again.
- **Readable, renamable fandom groups** ([#9](https://github.com/mbols2510/AO3-track-reader-V2/issues/9)). Fandoms AO3 names "original | English", such as "魔道祖师 - 墨香铜臭 | Módào Zǔshī - Mòxiāng Tóngxiù", now show and sort by their English name. Right-click any group header for *Rename group…* or *Reset name*. Names are kept on that PC and included in the reader's backup file.

### Fixes
- **Fewer rate-limit errors, and no banner for them** ([#6](https://github.com/mbols2510/AO3-track-reader-V2/issues/6)). After AO3 says "slow down", nothing retries for at least 5 minutes (doubling if it happens again). Before, the app obeyed AO3's "try again in 60 seconds" exactly, which tended to trip the limit again. The normal pace is also halved, to about 5 requests a minute. The banner now only appears when AO3 blocks the page you're reading; background pauses show as a quiet line in the reading list ("Updates paused by AO3 until 10:48").
- Opening the dashboard no longer makes the tracker look works up on AO3; it shows what's already known.
- The dashboard's result messages were missing their closing tags, which could nest the following content inside them.
- The TrackSync server takes its reported version from its package, so it can't fall behind again.

### Upgrading
- **Servers:** `git pull`, then once sign Docker in to GitHub's image registry: `docker login ghcr.io -u mbols2510`, with a *classic* token that has only **read:packages** as the password. Then `docker compose pull && docker compose up -d` (add your usual `-f` files). Your data volumes are kept.
- **Check `.env`:** if it still says `RATE_BURST=3` and `RATE_REFILL_SECONDS=6` (copied from the old template), those override the new gentler pace. Change them to `2` and `12`, or delete both lines.
- **Update checker:** add `GITHUB_TOKEN=` to `.env` with a fine-grained token for this repository only, permission **Contents: Read-only**, then `docker compose up -d`.
- **Reader:** run `ArchiveTrackReader-2.2.0-x64.msi`; it replaces 2.1 in place. From now on the reader offers updates itself.
- **Extension:** reload it from `ao3track-extension-2.2.0.zip`.

## 2.1.0 — 2026-09-25

### Enhancements
- **Reading list grouped by fandom, like the original app** ([#3](https://github.com/mbols2510/AO3-track-reader-V2/issues/3)). Works sit under their fandom, series under the fandom most of their works belong to, and tag listings join the matching fandom's group when there is one; other listings and searches get their own group. Each group header shows how many entries and unread chapters it holds. Click a header to fold it away (remembered between sessions), use *Collapse all / Expand all*, or pick *No grouping* for the old flat list. Searching the list shows every match, even in folded groups.
- **Text size setting chooses what it affects.** Settings → Appearance now has *Whole page* (new default) and *Story text only* (the 2.0 behaviour).
- Ctrl + mouse wheel now changes the reader's text size and is remembered, instead of being a separate, forgotten zoom.
- Listing cards show the filters in use (for example "complete only · English · excluding Major Character Death") and the full link on hover.
- The TrackSync web dashboard shows readable names for listings and searches instead of raw links.

### Fixes
- **Text size now enlarges the whole AO3 page** ([#1](https://github.com/mbols2510/AO3-track-reader-V2/issues/1)): the work title, tags, summary, notes, headers and menus grow along with the story text, as in the original app. It stays applied across pages and reloads.
- **Reading-list entries for fandom listings get a proper name** ([#2](https://github.com/mbols2510/AO3-track-reader-V2/issues/2)). After *Sort and Filter*, AO3 moves the fandom into the link's query (`/works?…&tag_id=Original+Work`), so those entries showed as a URL. They now show "Original Work". Searches ("Search: dragons"), user pages ("Works by …", "Bookmarks by …") and collections are named too.
- Release files carry the right version: the extension zip was hard-coded as `2.0.0` (so the v2.0.1 release shipped 2.0.0-named files), and the tracker image copied that fixed name. Both now follow the package version.
- The TrackSync server reports its real version (it said 2.0.0 regardless).

### Upgrading
Run the new MSI; it replaces 2.0.x in place and keeps your data. For the servers: `git pull`, then `docker compose up -d --build`. Reload the browser extension from the new zip.

## 2.0.1
- Docker: support `PUID`/`PGID` so bind-mounted data folders are writable.
- CI: attach the MSI, MSIX and extension to GitHub releases; fix the Windows SDK lookup for MSIX.

## 2.0.0
- First release of the TypeScript rewrite of Ao3-Tracker.
