# Open Source Download Manager (OSDM) for Windows

A download manager for Windows 10/11 that handles web and FTP downloads, BitTorrent and magnet links, and video sites, from one queue.

## Features

**Web downloads (HTTP/HTTPS)**
- Up to 32 connections per file, with dynamic segment splitting: when a connection finishes, it takes over half of the biggest remaining piece
- Pause and resume, including after a restart or crash. If a server dropped resume support or the file changed, the download starts over by itself
- Automatic retries with back-off, and again as soon as the internet comes back; a "refresh link" option for expired URLs keeps your progress
- Checks free disk space before starting, and reserves big files instantly (sparse files)
- Site rules: connections, speed limit and folder per website
- File names taken from `Content-Disposition` (including UTF-8 names) or the URL, with the right extension added from the MIME type
- Checksum check when a download finishes (MD5, SHA-1, SHA-256, SHA-512)
- Batch links (`https://site/img[001-120].jpg`), several links at once, import/export of link lists
- Referrer, cookies, login, custom user agent, HTTP proxy

**FTP and FTPS**
- Several connections per file with resume (FTP `REST`), user name and password from the link or the add dialog
- Explicit TLS (`ftps://host`) and implicit TLS (`ftps://host:990`)

**BitTorrent**
- Magnet links, `.torrent` files and `.torrent` URLs
- Choose which files to download, before starting or later
- DHT, PEX, local peer discovery, µTP, UPnP/NAT-PMP port mapping, extra public trackers
- Seeding with a ratio limit and an upload speed limit; peer list and per-file progress
- OSDM registers as the handler for `magnet:` links and `.torrent` files

**Video and audio sites** (through [yt-dlp](https://github.com/yt-dlp/yt-dlp), installable in one click from Settings)
- YouTube and over 1000 other sites; quality from 360p to 4K, or audio only (MP3)
- Playlists, subtitles, and browser cookies for videos that need you to be signed in
- HLS (`.m3u8`) and DASH (`.mpd`) streams found by the browser extension
- yt-dlp and ffmpeg install in one click (checked against their published checksums), and yt-dlp keeps itself up to date
- With ffmpeg installed: best video and audio merged into one file

**Queue and app**
- Queue with a limit on how many download at once, plus manual ordering
- Scheduler (start and stop times, chosen days, works past midnight)
- Global and alternative (turtle) speed limits, plus a limit per download
- When the queue finishes: quit, sleep, hibernate or shut down
- Files sorted into category folders (Video, Music, Programs, Compressed, Documents, Images, Torrents)
- Tray icon, taskbar progress, notifications, start with Windows, light and dark themes
- Clipboard watching, drag and drop of links and `.torrent` files, keyboard shortcuts
- Keeps the PC awake while downloading
- Extracts zip, 7z, rar and tar archives when they finish (optional), using the `tar.exe` built into Windows
- Optional Microsoft Defender scan of finished downloads; "open when done" per download
- Pick links: list every file linked from a web page, filter by type, and download the ones you want (Ctrl+G)
- Statistics: data downloaded per day, top sites, file types, average and fastest speed
- Updates itself from GitHub Releases (the portable version tells you when a new release is out)

**Browser extension** (Chrome, Edge, Firefox, Brave, Opera, Vivaldi)
- Takes over browser downloads, and passes along cookies and the referrer so links that need a sign-in still work
- A **Download** button on videos, and a list of the videos and streams found on the page
- Pick links from a page (or just the selected part) and choose which to download in the app
- Right-click: download a link, an image or video, or the video on the page

## Install

Download `OSDM-Setup-<version>.exe` from [Releases](https://github.com/deepuissacgigi/OSDM/releases/latest), or the portable `OSDM-<version>-portable.exe`, which keeps its data in an `OSDM-data` folder next to the exe.

With a package manager:

```powershell
winget install OSDM.OSDM
```

```powershell
scoop bucket add osdm https://github.com/deepuissacgigi/OSDM
scoop install osdm/osdm
```

(Both are available once a release has been published with the manifests; see the release workflow.)

### Browser extension
- **From the stores** (once listed): Chrome Web Store, Microsoft Edge Add-ons, Firefox Add-ons. See [docs/STORES.md](docs/STORES.md).
- **By hand, Chrome / Edge / Brave:** in the app open **Settings → Browser → Open extension folder**, then go to `chrome://extensions` (or `edge://extensions`), turn on **Developer mode**, click **Load unpacked** and choose that folder.
- **Firefox:** Firefox only installs add-ons signed by Mozilla; an unsigned file gives "This add-on could not be verified". Install the signed `osdm-extension-firefox-<version>.xpi` from the release (drag it onto a Firefox window), or sign one yourself with `npm run sign-firefox` (see [docs/STORES.md](docs/STORES.md#firefox-signing)). For a quick test without signing: `about:debugging` → This Firefox → **Load Temporary Add-on** → `dist/extension/firefox/manifest.json` (removed when Firefox closes).

## Keyboard shortcuts

| Keys | Action |
|---|---|
| Ctrl+N | Add URL |
| Ctrl+V | Add the links on the clipboard |
| Ctrl+O | Open a .torrent file |
| Ctrl+G | Pick links from a web page |
| Ctrl+F | Search |
| Space | Pause or resume the selected downloads |
| Delete | Delete the selected downloads |
| Enter / double-click | Open a finished file, or resume |
| Ctrl+A | Select all |

## Development

Requires Node.js 20 or newer.

```powershell
npm install
npm start          # run the app
npm run dev        # run with logging to the console
npm test           # engine tests (HTTP, FTP, torrent, queue)
npm run dist       # build the installer and portable exe into dist/
npm run release    # build and publish a GitHub release (needs GH_TOKEN)
```

### Layout

```
src/main/engine/http-download.js     multi-connection HTTP engine
src/main/engine/ftp-download.js      multi-connection FTP/FTPS engine
src/main/engine/torrent-download.js  BitTorrent (WebTorrent)
src/main/engine/media-download.js    yt-dlp integration
src/main/engine/manager.js           queue, persistence, scheduler, categories
src/main/main.js                     Electron app: window, tray, IPC, notifications, clipboard
src/main/updater.js                  automatic updates (electron-updater)
src/main/integration.js              local endpoint for the browser extension (127.0.0.1 only)
src/renderer/                        user interface
extension/                           browser extension (Manifest V3)
```

App data (download list, settings, log, torrent metadata) is stored in `%APPDATA%\OSDM`.

## Releases and automatic updates

Installed copies of OSDM check `github.com/deepuissacgigi/OSDM` releases on startup and every 6 hours. They download new versions in the background and install them on the next restart. To publish a release:

1. Bump `version` in `package.json` and commit.
2. Push a tag: `git tag v1.0.1` then `git push --tags`.
3. The GitHub workflow runs the tests, builds, signs (if a certificate is set up) and publishes the release together with the `latest.yml` file that the updater reads.

The repository must be public, or the updater can't read releases.

## Code signing

Windows SmartScreen warns about unsigned installers. Signing is already set up: the build signs automatically when a certificate is available.

1. Get a code-signing certificate as a `.pfx` file. A standard (OV) certificate from a CA such as Sectigo, DigiCert or SSL.com is about $200–400 a year. SmartScreen warnings fade as the signed app builds a reputation; an EV certificate removes them right away. Free options for open-source projects include SignPath Foundation.
2. Local builds: set `CSC_LINK` to the .pfx path and `CSC_KEY_PASSWORD` to its password, then run `npm run dist`.
3. GitHub builds: add the repository secrets `WIN_CSC_LINK` (the .pfx encoded as base64: `[Convert]::ToBase64String([IO.File]::ReadAllBytes("cert.pfx"))`) and `WIN_CSC_KEY_PASSWORD`.
4. Once releases are signed, add `"publisherName": ["<name on your certificate>"]` under `build.win` in `package.json`. The updater then refuses update files that aren't signed by you.

## Security

The browser endpoint listens on `127.0.0.1` only. It accepts new downloads only from browser-extension origins that send the `X-OSDM` header, and it checks the `Host` header so that websites (including DNS-rebinding attacks) can't add downloads.

## License

MIT
