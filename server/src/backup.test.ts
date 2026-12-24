import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import type { BackupStatus } from './types.ts'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sentinel-backup-'))
process.env.SENTINEL_BACKUP_DIR = dir
const b = await import('./backup.ts')
after(() => fs.rmSync(dir, { recursive: true, force: true }))

const now = Date.UTC(2026, 11, 24, 12)
const DAY = 86_400_000
const control = path.join(dir, 'control')
const { pausedUntil: _, ...choices } = b.DEFAULT_BACKUP_SETTINGS
const status = (p: Partial<BackupStatus> = {}): BackupStatus => ({
  version: 1, updatedAt: now, phase: 'idle', step: null, percent: null, runStartedAt: null, settings: b.DEFAULT_BACKUP_SETTINGS, paused: false,
  nextDue: now + DAY, overdueAt: now + DAY, waitingSince: null, waitUntil: null, lastError: null, damage: null, activity: { players: 0, streams: 0, at: now },
  lastSuccess: { startedAt: now - DAY, finishedAt: now - DAY, addedBytes: 1, totalBytes: 1, files: 1, databases: 1, warnings: [], warningCount: 0 }, ...p,
})
const publish = (p?: Partial<BackupStatus>) => fs.writeFileSync(path.join(dir, 'status.json'), JSON.stringify(status(p)))

test('Backups: not installed is quiet, and refuses changes', () => {
  assert.equal(b.backupHits(), null)
  assert.equal(b.backupView().installed, false)
  assert.throws(() => b.pauseBackups(3), b.BackupInputError)
  assert.throws(() => b.runBackupNow(true), b.BackupInputError)
  fs.mkdirSync(control)
})

test('Backups: settings are checked, and a save keeps the pause', () => {
  for (const bad of [{ schedule: 'never' }, { schedule: ['daily'] }, { time: '24:00' }, { time: '04:00\n' }, { weekday: 'x' }, { smartDelay: 1 }, { maxDelayHours: 0 }, { maxDelayHours: 13 }, { maxDelayHours: '4' }, { maxDelayHours: undefined }])
    assert.throws(() => b.saveBackupSettings({ ...choices, ...bad }), b.BackupInputError, JSON.stringify(bad))
  assert.throws(() => b.saveBackupSettings(null), b.BackupInputError)
  for (const bad of [31, -1, 1.5, '3', null, NaN]) assert.throws(() => b.pauseBackups(bad), b.BackupInputError)

  b.saveBackupSettings({ ...choices, maxDelayHours: null })
  assert.equal(b.backupSettings().maxDelayHours, null)

  b.pauseBackups(3)
  const until = b.backupSettings().pausedUntil!
  assert.ok(Math.abs(until - Date.now() - 3 * DAY) < 5000)
  b.saveBackupSettings({ ...choices, schedule: 'twice-weekly', pausedUntil: null, extra: 'x' })
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(control, 'settings.json'), 'utf8')), { ...choices, schedule: 'twice-weekly', pausedUntil: until })
  b.pauseBackups(0)
  assert.equal(b.backupSettings().pausedUntil, null)
  assert.equal(b.backupSettings().schedule, 'twice-weekly')
})

test('Backups: run now asks first when people are online', () => {
  publish({ activity: { players: 2, streams: 1, at: now } })
  assert.throws(() => b.runBackupNow(false), /2 on game servers and 1 watching Jellyfin/)
  assert.equal(b.backupView().runRequested, false)
  b.runBackupNow(true)
  assert.equal(b.backupView().runRequested, true)
  assert.equal(b.backupRunning(), null)
  publish({ phase: 'running', step: 'Copying files', percent: 40 })
  assert.deepEqual(b.backupRunning(), { step: 'Copying files', percent: 40 })
  assert.throws(() => b.runBackupNow(true), /already running/)
})

test('Backups: alerts', () => {
  const values = (p: Partial<BackupStatus>, t = now) => b.backupHits(status(p), t)!.map((h) => h.value)
  assert.deepEqual(values({}), [])
  assert.deepEqual(values({}, now + 2 * DAY), ['Last good backup 3 days ago'])
  assert.deepEqual(values({ lastSuccess: null, lastError: { at: now, message: 'The Synology is not mounted' } }, now + 2 * DAY), ['No backup has succeeded yet. The Synology is not mounted'])
  assert.deepEqual(values({ phase: 'waiting', activity: { players: 2, streams: 0, at: now } }, now + 2 * DAY), ['Last good backup 3 days ago. Smart delay is waiting for 2 on game servers'])
  const paused = { paused: true, settings: { ...b.DEFAULT_BACKUP_SETTINGS, pausedUntil: now + 5 * DAY } }
  assert.deepEqual(values(paused, now + 4 * DAY), [])
  assert.deepEqual(b.backupHits(status({ damage: 'pack' }), now)!.map((h) => h.severity), ['Critical'])
})
