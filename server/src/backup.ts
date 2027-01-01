import fs from 'node:fs'
import path from 'node:path'
import { ENV } from './config.ts'
import type { BackupSettings, BackupStatus, BackupView } from './types.ts'

/**
 * Backups are made by `server-backup`, a root service outside Sentinel (ADR-0007). It publishes
 * status.json and reads two files that Sentinel may write: settings.json and run-now.
 */
const STATUS = path.join(ENV.backupDir, 'status.json')
const CONTROL = path.join(ENV.backupDir, 'control')
const SETTINGS = path.join(CONTROL, 'settings.json')
const DAY = 86_400_000

export const DEFAULT_BACKUP_SETTINGS: BackupSettings = { schedule: 'daily', time: '04:00', weekday: 'Sun', smartDelay: true, maxDelayHours: 4, pausedUntil: null }

export class BackupInputError extends Error {}
/** People are online, so a backup now could slow them down. */
export class PeopleOnline extends Error {}

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T
  } catch {
    return null
  }
}

function writeAtomic(file: string, text: string): void {
  const tmp = `${file}.tmp`
  fs.writeFileSync(tmp, text, { mode: 0o644 })
  fs.renameSync(tmp, file)
}

export function backupStatus(): BackupStatus | null {
  const s = readJson<BackupStatus>(STATUS)
  return s?.version === 1 ? s : null
}

export function backupRunning(s = backupStatus()): { step: string | null; percent: number | null } | null {
  return s?.phase === 'running' ? { step: s.step, percent: s.percent } : null
}

export function backupSettings(now = Date.now()): BackupSettings {
  const s = { ...DEFAULT_BACKUP_SETTINGS, ...readJson<Partial<BackupSettings>>(SETTINGS) }
  return { ...s, pausedUntil: s.pausedUntil && s.pausedUntil > now ? s.pausedUntil : null }
}

export function backupView(): BackupView {
  return { installed: fs.existsSync(CONTROL), settings: backupSettings(), status: backupStatus(), runRequested: fs.existsSync(path.join(CONTROL, 'run-now')) }
}

/** Accepts only the choices the service knows. It checks them again itself. */
export function validateBackupSettings(b: unknown): Omit<BackupSettings, 'pausedUntil'> {
  const s = (b ?? {}) as Partial<BackupSettings>
  const bad = (what: string): never => {
    throw new BackupInputError(`Invalid backup setting: ${what}`)
  }
  const { schedule, time, weekday, smartDelay, maxDelayHours } = s
  if (typeof schedule !== 'string' || !['6h', '12h', 'daily', 'twice-weekly', 'weekly'].includes(schedule)) bad('schedule')
  if (typeof time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) bad('start time')
  if (typeof weekday !== 'string' || !['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].includes(weekday)) bad('night')
  if (typeof smartDelay !== 'boolean') bad('smart delay')
  if (maxDelayHours !== null && (typeof maxDelayHours !== 'number' || !(maxDelayHours >= 1 && maxDelayHours <= 12))) bad('longest wait')
  return { schedule, time, weekday, smartDelay, maxDelayHours } as Omit<BackupSettings, 'pausedUntil'>
}

function save(s: BackupSettings): void {
  if (!fs.existsSync(CONTROL)) throw new BackupInputError('Backups are not installed on the Host')
  writeAtomic(SETTINGS, JSON.stringify(s))
}

export function saveBackupSettings(b: unknown): void {
  // A pause is changed only by its own buttons.
  save({ ...validateBackupSettings(b), pausedUntil: backupSettings().pausedUntil })
}

/** Pauses for whole days, or resumes with 0. */
export function pauseBackups(days: unknown, now = Date.now()): void {
  if (typeof days !== 'number' || !Number.isInteger(days) || days < 0 || days > 30) throw new BackupInputError('Pause for 1 to 30 days')
  save({ ...backupSettings(now), pausedUntil: days ? now + days * DAY : null })
}

export function peopleOnline(s: BackupStatus | null): string | null {
  const { players, streams } = s?.activity ?? {}
  const parts = [players ? `${players} on game servers` : '', streams ? `${streams} watching ${ENV.plexToken ? 'Jellyfin or Plex' : 'Jellyfin'}` : ''].filter(Boolean)
  return parts.length ? parts.join(' and ') : null
}

export function runBackupNow(confirmed: boolean): void {
  const s = backupStatus()
  if (!s || !fs.existsSync(CONTROL)) throw new BackupInputError('Backups are not installed on the Host')
  if (s.phase === 'running') throw new BackupInputError('A backup is already running')
  const who = peopleOnline(s)
  if (who && !confirmed) throw new PeopleOnline(`${who} right now. A backup could slow things down for them.`)
  fs.writeFileSync(path.join(CONTROL, 'run-now'), '')
}

export interface BackupHit {
  subjectKey: string
  subject: string
  value: string
  severity?: 'Critical'
}

/** Null when backups are not installed, or their status cannot be read. */
export function backupHits(s = backupStatus(), now = Date.now()): BackupHit[] | null {
  if (!s) return null
  const hits: BackupHit[] = []
  if (s.damage) hits.push({ subjectKey: 'damage', subject: 'Backup', value: `Damaged: ${s.damage}`, severity: 'Critical' })
  const paused = s.paused && (s.settings.pausedUntil ?? 0) > now
  if (!paused && now > s.overdueAt) {
    const last = s.lastSuccess ? `Last good backup ${Math.floor((now - s.lastSuccess.finishedAt) / DAY)} days ago` : 'No backup has succeeded yet'
    const why = s.phase === 'waiting' ? `Smart delay is waiting for ${peopleOnline(s) ?? 'people to sign off'}` : s.lastError?.message
    hits.push({ subjectKey: 'overdue', subject: 'Backup', value: why ? `${last}. ${why}` : last })
  }
  return hits
}
