# OSDM — Open Source Download Manager for Windows

A download manager for Windows 10/11 that handles regular web downloads, BitTorrent and magnet links, and video sites, from one queue.

## Features

**Web downloads (HTTP/HTTPS)**
- Up to 32 connections per file, with dynamic segment splitting: when a connection finishes, it takes over half of the biggest remaining piece
- Pause and resume, including after a restart or crash. If a server dropped resume support or the file changed, the download starts over by itself
- Automatic retries with back-off, timeouts, and a "refresh link" option for expired URLs that keeps your progress
- File names taken from `Content-Disposition` (including UTF-8 names) or the URL, with the right extension added from the MIME type
- Checksum check when a download finishes (MD5, SHA-1, SHA-256, SHA-512)
- Batch links (`https://site/img[001-120].jpg`), several links at once, import/export of link lists
- Referrer, cookies, login, custom user agent, HTTP proxy

**BitTorrent**
- Magnet links, `.torrent` files and `.torrent` URLs
- Choose which files to download, before starting or later
- DHT, PEX, local peer discovery, µTP, UPnP/NAT-PMP port mapping, extra public trackers
- Seeding with a ratio limit and an upload speed limit; peer list and per-file progress
- OSDM registers as the handler for `magnet:` links and `.torrent` files

**Video and audio sites** (through [yt-dlp](https://github.com/yt-dlp/yt-dlp), installable in one click from Settings)
- YouTube and over 1000 other sites; quality from 360p to 4K, or audio only (MP3)
- Playlists, subtitles, and browser cookies for videos that need you to be signed in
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

**Browser extension** (Chrome, Edge, Brave, Opera, Vivaldi)
- Takes over browser downloads, and passes along cookies and the referrer so links that need a sign-in still work
- Right-click: download a link, an image or video, all links, the selected links, or the video on the page

## Install

Run `OSDM-<version>-x64-nsis.exe` from `dist/`, or use the portable `OSDM-<version>-portable.exe`. The portable version keeps its data in an `OSDM-data` folder next to the exe.

### Browser extension
1. In OSDM open **Settings → Browser → Open extension folder**.
2. Go to `chrome://extensions` (or `edge://extensions`), turn on **Developer mode**, click **Load unpacked**, and choose that folder.

## Keyboard shortcuts

| Keys | Action |
|---|---|
| Ctrl+N | Add URL |
| Ctrl+V | Add the links on the clipboard |
| Ctrl+O | Open a .torrent file |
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
npm test           # engine tests (HTTP, torrent, queue)
npm run dist       # build the installer and portable exe into dist/
```

### Layout

```
src/main/engine/http-download.js     multi-connection HTTP engine
src/main/engine/torrent-download.js  BitTorrent (WebTorrent)
src/main/engine/media-download.js    yt-dlp integration
src/main/engine/manager.js           queue, persistence, scheduler, categories
src/main/main.js                     Electron app: window, tray, IPC, notifications, clipboard
src/main/integration.js              local endpoint for the browser extension (127.0.0.1 only)
src/renderer/                        user interface
extension/                           browser extension (Manifest V3)
```

App data (download list, settings, log, torrent metadata) is stored in `%APPDATA%\OSDM`.

## Security

The browser endpoint listens on `127.0.0.1` only. It accepts new downloads only from browser-extension origins that send the `X-OSDM` header, and it checks the `Host` header so that websites (including DNS-rebinding attacks) can't add downloads.

## License

MIT
