import { useEffect, useState, type ReactNode } from 'react'
import { ago, api, duration, NeedsConfirmation, type BackupSettings, type BackupView } from '../api'

const NIGHTS = { Mon: 'Monday', Tue: 'Tuesday', Wed: 'Wednesday', Thu: 'Thursday', Fri: 'Friday', Sat: 'Saturday', Sun: 'Sunday' } as const
const when = (ms: number) => new Date(ms).toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
const size = (b: number) => (b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(b / 1e6))} MB`)

function Row({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <div className="field">
      <span>{label}</span>
      <span>{children}</span>
      {hint && <span className="hint">{hint}</span>}
    </div>
  )
}

/** Unlike the rest of Settings, these go to the backup service, so they have their own Save. */
export function Backups() {
  const [view, setView] = useState<BackupView | null>(null)
  const [draft, setDraft] = useState<BackupSettings | null>(null)
  const [days, setDays] = useState(3)
  const [confirm, setConfirm] = useState<string | null>(null)
  const [note, setNote] = useState<{ err: boolean; text: string } | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    const load = () =>
      api
        .backup()
        .then((v) => {
          setView(v)
          setDraft((d) => d ?? v.settings)
        })
        .catch((e: Error) => setNote({ err: true, text: e.message }))
    void load()
    const t = window.setInterval(load, 5000)
    return () => window.clearInterval(t)
  }, [])

  if (!view || !draft) return <p role="status">{note?.text ?? 'Loading…'}</p>
  const s = view.status
  if (!view.installed || !s)
    return (
      <>
        <h2>Backups</h2>
        <p>The backup service is not installed on the Host, or has not run yet. See the server-backup README.</p>
      </>
    )

  const act = async (f: () => Promise<BackupView>, text: string) => {
    setBusy(true)
    setNote(null)
    try {
      setView(await f())
      setConfirm(null)
      setNote({ err: false, text })
    } catch (e) {
      if (e instanceof NeedsConfirmation) setConfirm(e.message)
      else setNote({ err: true, text: (e as Error).message })
    } finally {
      setBusy(false)
    }
  }
  const set = (p: Partial<BackupSettings>) => {
    setDraft({ ...draft, ...p })
    setNote(null)
  }
  const keys = ['schedule', 'time', 'weekday', 'smartDelay', 'maxDelayHours'] as const
  const dirty = keys.some((k) => draft[k] !== view.settings[k])
  const paused = view.settings.pausedUntil
  const running = s.phase === 'running'
  const early = Number(draft.time.slice(0, 2)) < 12
  const good = s.lastSuccess
  // The service answers a change within seconds; until then its next date is the old one.
  const settled = [...keys, 'pausedUntil' as const].every((k) => s.settings[k] === view.settings[k])

  let now: ReactNode = 'Idle'
  if (running) now = `Backing up: ${s.step?.toLowerCase()}${s.percent !== null ? `, ${s.percent}%` : ''}`
  else if (view.runRequested) now = 'Starting…'
  else if (s.phase === 'waiting') now = `Waiting for people to sign off (${s.activity?.players ?? 0} on Minecraft, ${s.activity?.streams ?? 0} watching). ${s.waitUntil ? `Starts by ${when(s.waitUntil)} at the latest.` : 'No time limit.'}`
  else if (paused) now = `Paused until ${when(paused)}`

  return (
    <>
      <h2>Backups <span className="aside">Encrypted, to the Synology</span></h2>
      {s.damage && <p role="alert" style={{ color: 'var(--down)' }}>The stored backup failed its check: {s.damage}</p>}
      <dl className="kv">
        <dt>Now</dt><dd role="status">{now}</dd>
        <dt>Last good backup</dt>
        <dd>{good ? `${when(good.finishedAt)} (${ago(good.finishedAt)}), took ${duration(good.finishedAt - good.startedAt)}, added ${size(good.addedBytes)}` : 'None yet'}</dd>
        {good && <><dt>Total size</dt><dd>{size(good.totalBytes)}, all versions</dd></>}
        {!running && <><dt>Next backup</dt><dd>{!settled ? 'Updating…' : s.phase === 'waiting' ? 'Due now' : when(s.nextDue)}</dd></>}
        {s.lastError && <><dt>Last problem</dt><dd style={{ color: 'var(--down)' }}>{when(s.lastError.at)}: {s.lastError.message}</dd></>}
        {!!good?.warningCount && (
          <><dt>Warnings</dt><dd><details><summary>{good.warningCount} in the last backup</summary><ul>{good.warnings.map((w) => <li key={w} style={{ overflowWrap: 'anywhere' }}>{w}</li>)}</ul></details></dd></>
        )}
      </dl>

      <Row label="Back up now" hint="Starts at once, even while paused or when people are online.">
        {confirm ? (
          <span role="alert">
            {confirm}{' '}
            <button className="btn small primary" disabled={busy} onClick={() => void act(() => api.runBackup(true), 'Backup requested.')}>Back up anyway</button>{' '}
            <button className="btn small" onClick={() => setConfirm(null)}>Cancel</button>
          </span>
        ) : (
          <button className="btn" disabled={busy || running || view.runRequested} onClick={() => void act(() => api.runBackup(false), 'Backup requested.')}>Back up now</button>
        )}
      </Row>
      <Row label="Pause" hint="Backups start again by themselves. If one was missed, it runs the next night.">
        {paused ? (
          <button className="btn" disabled={busy} onClick={() => void act(() => api.pauseBackup(0), 'Backups resumed.')}>Resume now</button>
        ) : (
          <>
            <input type="number" min={1} max={30} value={days} aria-label="Days to pause" onChange={(e) => setDays(Number(e.target.value))} /> days{' '}
            <button className="btn" disabled={busy || !Number.isInteger(days) || days < 1 || days > 30} onClick={() => void act(() => api.pauseBackup(days), 'Backups paused.')}>Pause</button>
          </>
        )}
      </Row>

      <h3 className="section-title" style={{ fontSize: '1rem', marginTop: 16 }}>Schedule</h3>
      <label className="field">
        <span>How often</span>
        <span>
          <select value={draft.schedule} onChange={(e) => set({ schedule: e.target.value as BackupSettings['schedule'] })}>
            <option value="6h">Every 6 hours</option>
            <option value="12h">Every 12 hours</option>
            <option value="daily">Every night</option>
            <option value="twice-weekly">Twice a week (Sunday and Thursday nights)</option>
            <option value="weekly">Once a week</option>
          </select>
        </span>
      </label>
      {draft.schedule === 'weekly' && (
        <label className="field">
          <span>Night</span>
          <span>
            <select value={draft.weekday} onChange={(e) => set({ weekday: e.target.value as BackupSettings['weekday'] })}>
              {Object.entries(NIGHTS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
          </span>
        </label>
      )}
      <label className="field">
        <span>Start time</span>
        <span><input type="time" value={draft.time} onChange={(e) => set({ time: e.target.value })} /></span>
        {(draft.schedule === 'weekly' || draft.schedule === 'twice-weekly') && early && <span className="hint">Before noon, so it falls on the morning after the chosen night.</span>}
        {(draft.schedule === '6h' || draft.schedule === '12h') && <span className="hint">The others follow at even steps from this time.</span>}
      </label>
      <label className="field">
        <span>Smart delay</span>
        <span className="toggle"><input type="checkbox" checked={draft.smartDelay} onChange={(e) => set({ smartDelay: e.target.checked })} /> Wait until nobody is playing or watching</span>
        <span className="hint">Checks Minecraft players and Jellyfin streams. Starts once everyone has been gone for 10 minutes.</span>
      </label>
      {draft.smartDelay && (
        <Row label="Longest wait" hint={draft.maxDelayHours === null ? 'Waits as long as it takes. You still get an alert if the backup becomes overdue.' : undefined}>
          {draft.maxDelayHours !== null && (
            <><input type="number" min={1} max={12} value={draft.maxDelayHours} aria-label="Longest wait in hours" onChange={(e) => set({ maxDelayHours: Number(e.target.value) })} /> hours, then it starts anyway</>
          )}
          <label className="toggle"><input type="checkbox" checked={draft.maxDelayHours === null} onChange={(e) => set({ maxDelayHours: e.target.checked ? null : (view.settings.maxDelayHours ?? 4) })} /> No limit</label>
        </Row>
      )}
      <div className="save-bar">
        {note && <span role="status" style={{ alignSelf: 'center', color: note.err ? 'var(--down)' : undefined }} className={note.err ? undefined : 'muted'}>{note.text}</span>}
        {dirty && <button className="btn" onClick={() => setDraft(view.settings)}>Discard</button>}
        <button className="btn primary" disabled={!dirty || busy} onClick={() => void act(() => api.saveBackup(draft), 'Saved.')}>Save changes</button>
      </div>
    </>
  )
}
