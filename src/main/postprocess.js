import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'

/** Location of the Microsoft Defender command-line scanner, if present. */
export function defenderPath () {
  const candidates = [
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Windows Defender', 'MpCmdRun.exe')
  ]
  // Newer Defender platform versions live under ProgramData.
  const platform = path.join(process.env.ProgramData || 'C:\\ProgramData', 'Microsoft', 'Windows Defender', 'Platform')
  try {
    const versions = fs.readdirSync(platform).sort().reverse()
    for (const v of versions) candidates.unshift(path.join(platform, v, 'MpCmdRun.exe'))
  } catch { /* not there */ }
  return candidates.find((p) => fs.existsSync(p)) || null
}

/**
 * Scan a finished file or folder with Microsoft Defender.
 * Resolves { result: 'clean' | 'threat' | 'unavailable' | 'failed', detail }.
 * Defender quarantines threats on its own; we only report the outcome.
 */
export function scanWithDefender (target) {
  const exe = defenderPath()
  if (!exe) return Promise.resolve({ result: 'unavailable', detail: 'Microsoft Defender was not found' })
  return new Promise((resolve) => {
    execFile(exe, ['-Scan', '-ScanType', '3', '-File', target], { windowsHide: true, timeout: 10 * 60 * 1000 }, (err, stdout) => {
      const out = String(stdout || '')
      if (!err) return resolve({ result: 'clean', detail: 'No threats found' })
      // MpCmdRun exits with 2 when it finds something.
      if (err.code === 2 || /found \d+ threats?/i.test(out)) {
        const name = /Threat\s*:\s*(.+)/i.exec(out)?.[1]?.trim()
        return resolve({ result: 'threat', detail: name ? `Threat found: ${name}` : 'Threat found' })
      }
      resolve({ result: 'failed', detail: out.trim().split(/\r?\n/).pop() || err.message })
    })
  })
}
