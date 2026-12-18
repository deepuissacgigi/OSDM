# Privacy policy

_Last updated: 18 December 2026_

Open Source Download Manager (OSDM) and its browser extension do not collect, store or send any personal data to the developers or to anyone else. There are no accounts, no analytics and no advertising.

## What the browser extension does with data

The extension only talks to the Open Source Download Manager app running on **your own computer**, at `http://127.0.0.1` (it never leaves your machine). When you download something, it passes along:

- the address of the file or video, and the page it came from;
- the file name and size the browser reported;
- your browser's user-agent string;
- the cookies the browser holds for that site, so downloads that need you to be signed in keep working.

Before the app accepts anything, you approve the browser once in a dialog inside the app. The extension then keeps a random pairing code in its own storage, and the app refuses requests without it. If the app is closed, links you send are kept in the browser's storage until the app starts. The extension's settings and this queue stay in your browser.

It also watches the network requests made by the pages you visit, **only to spot video and audio streams** so it can offer to download them. This list stays in the browser's memory and is cleared when you leave the page.

## What the desktop app sends over the internet

- The downloads you ask for, to the sites they come from.
- A check for new versions on GitHub (can be turned off in Settings → About).
- If you install them from the app: yt-dlp and ffmpeg, downloaded from their official GitHub releases.
- BitTorrent traffic for torrents you add, to the peers in those torrents.

Your download list and settings are saved only on your computer (in `%APPDATA%\OSDM`).

## Contact

Questions: open an issue at https://github.com/deepuissacgigi/OSDM/issues
