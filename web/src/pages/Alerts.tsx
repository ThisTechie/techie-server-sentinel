import { useState } from 'react'
import { ago, api, duration, useSnapshot } from '../api'
import { Loading } from './Overview'

function tomorrowNineHours(): number {
  const t = new Date()
  t.setDate(t.getDate() + 1)
  t.setHours(9, 0, 0, 0)
  return (t.getTime() - Date.now()) / 3_600_000
}

export default function Alerts() {
  const { snap } = useSnapshot()
  const [error, setError] = useState<string | null>(null)
  if (!snap) return <Loading />
  const firing = snap.alerts.filter((a) => !a.resolvedAt)
  const resolved = snap.alerts.filter((a) => a.resolvedAt)
  const act = (p: Promise<unknown>) => p.then(() => setError(null)).catch((e: Error) => setError(e.message))
  const snoozedUntil = (rule: string) => snap.snoozes.find((s) => s.rule === rule)?.until

  return (
    <div>
      <h1 className="page">Alerts</h1>
      {error && <div className="banner" role="alert"><strong>Failed.</strong><span>{error}</span></div>}
      <section className="panel" aria-labelledby="h-firing" style={{ marginBottom: 16 }}>
        <h2 id="h-firing">Firing <span className="aside">{firing.length}</span></h2>
        {firing.length === 0 && <p className="muted">Nothing is firing.</p>}
        {firing.map((a) => {
          const until = snoozedUntil(a.rule)
          return (
            <div className="alert-row" key={a.id}>
              <span className={`sev-bar ${a.severity}`} aria-hidden />
              <div>
                <div className="title">{a.subject}: {a.value}</div>
                <div className="meta">
                  <span className={`sev ${a.severity}`}>{a.severity}</span>. Rule: {a.ruleName}. Firing for {duration(Date.now() - a.startedAt)}.
                  {a.acknowledged && ' Acknowledged, reminders stopped.'}
                  {until && ` Rule snoozed until ${new Date(until).toLocaleString()}.`}
                </div>
              </div>
              <div className="actions">
                <button className="btn" onClick={() => act(api.ack(a.id))} disabled={a.acknowledged}>
                  {a.acknowledged ? 'Acknowledged' : 'Acknowledge'}
                </button>
                <select
                  aria-label={`Snooze ${a.ruleName}`}
                  value=""
                  onChange={(e) => {
                    const v = e.target.value
                    act(v === 'clear' ? api.unsnooze(a.rule) : api.snooze(a.rule, v === 'tomorrow' ? tomorrowNineHours() : Number(v)))
                  }}
                >
                  <option value="" disabled>Snooze rule</option>
                  <option value="1">for 1 hour</option>
                  <option value="4">for 4 hours</option>
                  <option value="24">for 24 hours</option>
                  <option value="tomorrow">until tomorrow 9:00</option>
                  {until && <option value="clear">End snooze</option>}
                </select>
              </div>
            </div>
          )
        })}
      </section>

      {snap.snoozes.length > 0 && (
        <section className="panel" aria-labelledby="h-snz" style={{ marginBottom: 16 }}>
          <h2 id="h-snz">Snoozed rules <span className="aside">These fire no new Alerts until the time shown.</span></h2>
          {snap.snoozes.map((s) => (
            <div key={s.rule} style={{ display: 'flex', gap: 12, alignItems: 'center', padding: '4px 0' }}>
              <span>{s.ruleName}</span>
              <span className="muted">until {new Date(s.until).toLocaleString()}</span>
              <button className="btn" onClick={() => act(api.unsnooze(s.rule))}>End snooze</button>
            </div>
          ))}
        </section>
      )}

      <section className="panel table-wrap" aria-labelledby="h-res">
        <h2 id="h-res">Resolved <span className="aside">last 7 days here. Kept for 1 year.</span></h2>
        {resolved.length === 0 ? (
          <p className="muted" style={{ margin: 0 }}>None.</p>
        ) : (
          <table>
            <thead>
              <tr><th>Alert</th><th>Severity</th><th>Started</th><th className="num">Lasted</th></tr>
            </thead>
            <tbody>
              {resolved.map((a) => (
                <tr key={a.id}>
                  <td>{a.subject}: {a.value}<div className="faint" style={{ fontSize: '0.8rem' }}>{a.ruleName}</div></td>
                  <td><span className={`sev ${a.severity}`}>{a.severity}</span></td>
                  <td>{ago(a.startedAt)}</td>
                  <td className="num">{duration(a.resolvedAt! - a.startedAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </div>
  )
}
