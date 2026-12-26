// New versions of the Android app, put on the Host by the app's tools/publish.ps1 (docs/spec.md §21).
// Android itself refuses one that is not signed with the key of the app it replaces.
import fs from 'node:fs'
import path from 'node:path'
import { ENV } from './config.ts'
import type { AppRelease } from './types.ts'

const apk = (r: Pick<AppRelease, 'versionCode'>) => path.join(ENV.appDir, `techie-msa-${r.versionCode}.apk`)

/** The version on offer, or null when there is none, or it is only half there. */
export function appRelease(): AppRelease | null {
  try {
    const { versionCode, versionName, sha256, notes } = JSON.parse(fs.readFileSync(path.join(ENV.appDir, 'app.json'), 'utf8'))
    if (!Number.isSafeInteger(versionCode) || versionCode < 1) return null
    if (typeof versionName !== 'string' || !/^[\w.-]{1,40}$/.test(versionName) || typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) return null
    const file = fs.statSync(apk({ versionCode }))
    if (!file.isFile()) return null
    return { versionCode, versionName, sha256, size: file.size, notes: typeof notes === 'string' ? notes.slice(0, 500) : '' }
  } catch {
    return null
  }
}

export const openApk = (r: AppRelease) => fs.createReadStream(apk(r))
