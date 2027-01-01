// The app on the Operator's TV: its version, how often to look for a new one, and installing it after a
// confirmation (docs/spec.md §22).
import { useEffect, useState } from 'react'
import { ago, api, NeedsConfirmation, type TvAppInterval, type TvAppView } from './api'

const EVERY: Record<TvAppInterval, string> = { daily: 'Every day', weekly: 'Every week', biweekly: 'Every 2 weeks', monthly: 'Once a month' }

export function TvApp() {
  const [view, setView] = useState<TvAppView | null>(null)
  const [asking, setAsking] = useState(false)
  const [warning, setWarning] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    const load = () => api.tvApp().then(setView).catch((e: Error) => setError(e.message))
    void load()
    const t = window.setInterval(load, 5000)
    return () => window.clearInterval(t)
  }, [])
  if (!view) return null

  const act = async (f: () => Promise<TvAppView>) => {
    setBusy(true)
    setError(null)
    try {
      setView(await f())
      close()
    } catch (e) {
      if (e instanceof NeedsConfirmation) setWarning(e.message)
      else {
        setError((e as Error).message)
        close()
      }
    } finally {
      setBusy(false)
    }
  }
  const close = () => {
    setAsking(false)
    setWarning(null)
  }
  const { installed, latest, offered, skipped, install } = view
  const installing = !!install && !install.endedAt
  const has = !installed ? 'Not known yet. The TV is asked when it is on.' : installed.version ?? `${view.name} is not on the TV`

  return (
    <section className="panel" aria-labelledby="u-tv">
      <h2 id="u-tv" style={{ display: 'flex', alignItems: 'baseline', gap: 8 }}>{view.name} on the TV <span className="aside" style={{ flex: 1 }}>checked {ago(view.checkedAt)}</span></h2>
      {(error ?? view.error) && <p role="alert" style={{ margin: '0 0 8px', color: 'var(--down)' }}>{error ?? `Last check failed: ${view.error}`}</p>}
      <dl className="kv">
        <dt>Installed</dt><dd>{has}{installed && <span className="muted"> · seen {ago(installed.at)}</span>}</dd>
        <dt>Latest</dt>
        <dd>
          {latest ? <>{latest.version} <span className="muted">· released {ago(latest.publishedAt)} ·</span> <a href={latest.notes} target="_blank" rel="noreferrer">Release notes</a></> : 'Not checked yet'}
        </dd>
      </dl>
      {install && install.version !== skipped && <p role="status" style={{ margin: '8px 0', color: install.ok === false ? 'var(--down)' : undefined }}>{install.message}</p>}
      {offered && !installing && (
        asking ? (
          <div role="group" aria-label={`Install ${view.name} ${offered}`} style={{ margin: '8px 0' }} onKeyDown={(e) => e.key === 'Escape' && close()}>
            <p role="alert" style={{ margin: '0 0 8px' }}>{warning ?? `Install ${offered} on the TV now? It must be on, and anything open may be interrupted. Sentinel can't see apps such as Netflix.`}</p>
            <div style={{ display: 'flex', gap: 8 }}>
              <button className="btn primary" disabled={busy} onClick={() => void act(() => api.installTvApp(offered, !!warning))}>{warning ? 'Install anyway' : 'Yes, install it'}</button>
              {/* Focused, so that a key held down cannot confirm. */}
              <button className="btn" autoFocus disabled={busy} onClick={close}>Cancel</button>
            </div>
          </div>
        ) : (
          <div style={{ display: 'flex', gap: 8, margin: '8px 0' }}>
            <button className="btn primary" disabled={busy} onClick={() => setAsking(true)}>Install {offered}</button>
            <button className="btn" disabled={busy} onClick={() => void act(() => api.skipTvApp(offered))}>Skip this version</button>
          </div>
        )
      )}
      {skipped && <p style={{ margin: '8px 0' }}>You skipped {skipped}. <button className="btn small" disabled={busy} onClick={() => void act(api.unskipTvApp)}>Offer it again</button></p>}
      <label className="field">
        <span>Check for updates</span>
        <span>
          <select value={view.interval} disabled={busy} onChange={(e) => void act(() => api.tvAppInterval(e.target.value as TvAppInterval))}>
            {Object.entries(EVERY).map(([k, text]) => <option key={k} value={k}>{text}</option>)}
          </select>
        </span>
        <span className="hint">New versions are posted in the Alerts channel, and never installed without you.</span>
      </label>
    </section>
  )
}
