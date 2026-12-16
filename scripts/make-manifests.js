// Writes package-manager manifests for the version in package.json, from the
// release files in dist/:
//   bucket/osdm.json                          Scoop (this repo is the bucket)
//   packaging/winget/<version>/*.yaml         winget (submitted to microsoft/winget-pkgs)
// Run after `npm run dist` (or in CI after the release is published).
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
const v = process.env.OSDM_VERSION || pkg.version
const REPO = 'https://github.com/deepuissacgigi/OSDM'
const DL = `${REPO}/releases/download/v${v}`
const ID = 'OSDM.OSDM'
const NAME = 'Open Source Download Manager'
const SHORT = 'Free download manager for Windows: fast multi-connection downloads, torrents, video sites and a browser extension.'

function sha256 (file) {
  if (!fs.existsSync(file)) throw new Error(`Missing ${path.relative(root, file)}: build it first (npm run dist)`)
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex').toUpperCase()
}

const setup = `OSDM-Setup-${v}.exe`
const portable = `OSDM-${v}-portable.exe`
const setupHash = sha256(path.join(root, 'dist', setup))
const portableHash = sha256(path.join(root, 'dist', portable))
const today = new Date().toISOString().slice(0, 10)

// ---------- Scoop ----------
const scoop = {
  version: v,
  description: SHORT,
  homepage: REPO,
  license: 'MIT',
  architecture: {
    '64bit': { url: `${DL}/${portable}#/OSDM.exe`, hash: portableHash.toLowerCase() }
  },
  shortcuts: [['OSDM.exe', NAME]],
  // The portable build keeps its data beside the exe; persist it across updates.
  persist: 'OSDM-data',
  checkver: 'github',
  autoupdate: {
    architecture: {
      '64bit': { url: `${REPO}/releases/download/v$version/OSDM-$version-portable.exe#/OSDM.exe` }
    }
  }
}
fs.mkdirSync(path.join(root, 'bucket'), { recursive: true })
fs.writeFileSync(path.join(root, 'bucket', 'osdm.json'), JSON.stringify(scoop, null, 4) + '\n')

// ---------- winget ----------
const head = (type) => `# yaml-language-server: $schema=https://aka.ms/winget-manifest.${type}.1.10.0.schema.json\n\nPackageIdentifier: ${ID}\nPackageVersion: ${v}\n`
const tail = (type) => `ManifestType: ${type}\nManifestVersion: 1.10.0\n`
const files = {
  [`${ID}.yaml`]: `${head('version')}DefaultLocale: en-US\n${tail('version')}`,
  [`${ID}.installer.yaml`]: `${head('installer')}InstallerLocale: en-US
InstallerType: nullsoft
Scope: user
InstallModes:
- interactive
- silent
UpgradeBehavior: install
FileExtensions:
- torrent
Protocols:
- magnet
- osdm
ReleaseDate: ${today}
Installers:
- Architecture: x64
  InstallerUrl: ${DL}/${setup}
  InstallerSha256: ${setupHash}
${tail('installer')}`,
  [`${ID}.locale.en-US.yaml`]: `${head('defaultLocale')}PackageLocale: en-US
Publisher: OSDM contributors
PublisherUrl: ${REPO}
PublisherSupportUrl: ${REPO}/issues
PrivacyUrl: ${REPO}/blob/main/PRIVACY.md
PackageName: ${JSON.stringify(NAME)}
PackageUrl: ${REPO}
License: MIT
LicenseUrl: ${REPO}/blob/main/LICENSE
ShortDescription: ${JSON.stringify(SHORT)}
Description: |-
  Open Source Download Manager (OSDM) speeds up downloads with several connections at once, resumes after
  interruptions, and handles HTTP, FTP, BitTorrent, magnet links and video sites (through yt-dlp). It has a
  scheduler, speed limits, automatic retries and a browser extension for Chrome, Edge and Firefox.
Moniker: osdm
Tags:
- download-manager
- downloader
- torrent
- bittorrent
- youtube-dl
- yt-dlp
- ftp
ReleaseNotesUrl: ${REPO}/releases/tag/v${v}
${tail('defaultLocale')}`
}
const wdir = path.join(root, 'packaging', 'winget', v)
fs.mkdirSync(wdir, { recursive: true })
for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(wdir, name), text)

console.log(`bucket/osdm.json and packaging/winget/${v}/ written for ${v}`)
