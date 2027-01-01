const { contextBridge, ipcRenderer, webUtils } = require('electron')

const INVOKE = new Set([
  'init', 'add', 'pause', 'resume', 'pause-all', 'resume-all', 'remove', 'redownload', 'refresh-url',
  'details', 'select-files', 'item-options', 'move', 'schedule', 'clear-completed', 'settings',
  'open-file', 'open-folder', 'open-external', 'copy', 'read-clipboard', 'choose-folder', 'choose-file',
  'probe', 'media-status', 'media-install', 'media-probe', 'export-list', 'import-list', 'open-log',
  'open-data-dir', 'quit', 'show-extension-folder',
  'update-status', 'update-check', 'update-download', 'update-install', 'open-releases', 'free-space', 'grab-page', 'grab-add', 'extract', 'media-install-ffmpeg', 'stats', 'stats-reset', 'thumb', 'move-to', 'rename', 'relocate', 'activity', 'activity-clear', 'mini-action', 'prompt-action', 'mini-window', 'mini-drop', 'i18n', 'torrent-open-file', 'browser-reset-token', 'file-priority', 'ban-peer', 'torrent-net', 'rss-check', 'create-torrent'
])
const EVENTS = new Set(['state', 'settings', 'look', 'activity', 'mini-state', 'prompt-add', 'prompt-state', 'prompt-grab', 'select-files', 'theme', 'media-install-progress', 'update-status'])

contextBridge.exposeInMainWorld('osdm', {
  invoke (channel, ...args) {
    if (!INVOKE.has(channel)) throw new Error('blocked channel ' + channel)
    return ipcRenderer.invoke(channel, ...args)
  },
  on (event, cb) {
    if (!EVENTS.has(event)) throw new Error('blocked event ' + event)
    const fn = (_e, payload) => cb(payload)
    ipcRenderer.on(event, fn)
    return () => ipcRenderer.removeListener(event, fn)
  },
  pathForFile (file) {
    return webUtils.getPathForFile(file)
  }
})
