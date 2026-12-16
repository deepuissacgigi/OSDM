# Publishing the browser extension

One source folder (`extension/`) builds packages for every store:

```powershell
npm run extension
```

This creates, in `dist/extension/`:

| File | Upload to |
| --- | --- |
| `osdm-extension-chrome-<version>.zip` | Chrome Web Store, Microsoft Edge Add-ons, Opera add-ons |
| `osdm-extension-firefox-<version>.zip` | Firefox Add-ons (addons.mozilla.org) |
| `firefox/` (folder) | Testing in Firefox: `about:debugging` → This Firefox → Load Temporary Add-on → pick `manifest.json` |

## Firefox signing

Release versions of Firefox refuse any add-on Mozilla hasn't signed ("This add-on could not be verified for use in Firefox"). Signing is free and automatic, and does not need a store listing:

1. Sign in at https://addons.mozilla.org/developers/ with a Mozilla account.
2. Open **Tools → Manage API Keys** and generate credentials (a *JWT issuer* and a *JWT secret*).
3. Sign on your PC:

   ```powershell
   $env:WEB_EXT_API_KEY = "<JWT issuer>"; $env:WEB_EXT_API_SECRET = "<JWT secret>"; npm run sign-firefox
   ```

   The signed `.xpi` appears in `dist/extension/` after a few minutes. Drag it onto a Firefox window to install it permanently.
4. To sign on every release instead, add the two values as repository secrets `AMO_JWT_ISSUER` and `AMO_JWT_SECRET`. The release workflow then attaches the signed `.xpi` to each GitHub release.

Each version number can be signed only once. When you list the add-on on addons.mozilla.org, set the repository variable `FIREFOX_SELF_SIGN` to `false` so releases stop self-signing and the store copy takes over.

## First submission (once per store, by hand)

| Store | Account | Cost | Review time |
| --- | --- | --- | --- |
| [Chrome Web Store](https://chrome.google.com/webstore/devconsole) | Google account + developer registration | one-time US$5 | usually 1–3 days |
| [Edge Add-ons](https://partner.microsoft.com/dashboard/microsoftedge) | Microsoft Partner Center | free | up to 7 days |
| [Firefox Add-ons](https://addons.mozilla.org/developers/) | Mozilla account | free | minutes to a few days |

Use the text below for the listing. The stores ask why each permission is needed; the answers are below too.
Privacy policy URL: `https://github.com/deepuissacgigi/OSDM/blob/main/PRIVACY.md`

### Listing text

**Name:** Open Source Download Manager

**Summary (132 characters max):**
Send downloads, videos and links to Open Source Download Manager: faster multi-connection downloads, resume, torrents and video sites.

**Description:**

> Connects your browser to Open Source Download Manager (OSDM), the free download manager for Windows.
>
> • Downloads you start in the browser go to the app: several connections at once, pause and resume, retries, speed limits and a scheduler.
> • A Download button appears on videos. The popup lists the videos and streams (HLS and DASH) found on the page.
> • Pick links: choose files from every link on a page, filtered by type (videos, music, documents, archives…).
> • Right-click any link, image or video to send it to the app.
> • Your browser's sign-in cookies go with each download, so files behind a login still work.
>
> Requires the free Open Source Download Manager app for Windows: https://github.com/deepuissacgigi/OSDM/releases
> Nothing is sent anywhere except to the app on your own computer.

**Category:** Productivity (Chrome) / Download Management (Firefox)

### Why each permission is needed

| Permission | Reason |
| --- | --- |
| `downloads` | Take over downloads the browser starts and hand them to the desktop app. |
| `webRequest` + access to all sites | Spot video and audio streams on the page you're viewing so they can be downloaded. |
| `cookies` | Pass the site's cookies to the app so downloads that need you to be signed in work. |
| `scripting`, `activeTab` | Read the links on the current page when you choose "Pick links". |
| `contextMenus` | Right-click menu entries. |
| `storage` | Remember the extension's settings. |
| `notifications` | Tell you when the app isn't running or a hand-over failed. |
| Content script on all sites | Show the Download button over videos. |

Single purpose (Chrome): *"Send downloads, videos and links from the browser to the Open Source Download Manager desktop app."*

Remote code: none. All code is in the package.

## Later versions (automatic)

After the first submission, the **Publish browser extension** workflow (Actions tab → Run workflow) uploads new versions. Add these repository secrets first (Settings → Secrets and variables → Actions); a store whose secrets are missing is skipped.

| Secret | Where to get it |
| --- | --- |
| `AMO_JWT_ISSUER`, `AMO_JWT_SECRET` | addons.mozilla.org → Developer Hub → Tools → Manage API Keys |
| `CHROME_EXTENSION_ID` | The item's ID in the Chrome Web Store dashboard |
| `CHROME_CLIENT_ID`, `CHROME_CLIENT_SECRET`, `CHROME_REFRESH_TOKEN` | Google Cloud OAuth client for the Chrome Web Store API — see https://developer.chrome.com/docs/webstore/using-api |
| `EDGE_PRODUCT_ID`, `EDGE_CLIENT_ID`, `EDGE_API_KEY` | Partner Center → Microsoft Edge → Publish API |

The extension version always follows the app version in `package.json`.
