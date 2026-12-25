import { useState } from 'react'
import { ago, api, duration, useSnapshot, type Alert } from '../api'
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
  const [older, setOlder] = useState<{ alerts: Alert[]; more: boolean } | null>(null)
  const [busy, setBusy] = useState(false)
  if (!snap) return <Loading />
  const firing = snap.alerts.filter((a) => !a.resolvedAt)
  const recent = snap.alerts.filter((a) => a.resolvedAt)
  const resolved = [...recent, ...(older?.alerts.filter((o) => !recent.some((a) => a.id === o.id)) ?? [])]
  const showOlder = async () => {
    const last = resolved.at(-1)
    setBusy(true)
    try {
      const next = await api.olderAlerts(last?.resolvedAt ?? Date.now(), last?.id ?? 0)
      // Keeps those on screen too, which leave the last 7 days while the page is open.
      setOlder({ alerts: [...resolved, ...next.alerts], more: next.more })
      setError(null)
    } catch (e) {
      setError((e as Error).message)
    }
    setBusy(false)
  }
  const act = (p: Promise<unknown>) => p.then(() => setError(null)).catch((e: Error) => setError(e.message))
  const snoozeOf = (a: { rule: string; subjectKey: string }) => snap.snoozes.find((s) => s.rule === a.rule && (!s.subject || s.subject.key === a.subjectKey))

  return (
    <div>
      <h1 className="page">Alerts</h1>
      {error && <div className="banner" role="alert"><strong>Failed.</strong><span>{error}</span></div>}
      {snap.maintenance && (
        <div className="banner">
          <strong>Maintenance until {new Date(snap.maintenance.until).toLocaleString()}.</strong>
          <span>Alert messages are held back, and one message will sum them up at the end.</span>
          <button className="btn" onClick={() => act(api.maintenance(0))}>End now</button>
        </div>
      )}
      <section className="panel" aria-labelledby="h-firing" style={{ marginBottom: 16 }}>
        <h2 id="h-firing">Firing <span className="aside">{firing.length}</span></h2>
        {firing.length === 0 && <p className="muted">Nothing is firing.</p>}
        {firing.map((a) => {
          const snz = snoozeOf(a)
          const services = a.rule.startsWith('service_')
          return (
            <div className="alert-row" key={a.id}>
              <span className={`sev-bar ${a.severity}`} aria-hidden />
              <div>
                <div className="title">{a.subject}: {a.value}</div>
                <div className="meta">
                  <span className={`sev ${a.severity}`}>{a.severity}</span>. Rule: {a.ruleName}. Firing for {duration(Date.now() - a.startedAt)}.
                  {a.acknowledged && ' Acknowledged, reminders stopped.'}
                  {snz && ` ${snz.subject ? 'Snoozed' : 'Whole rule snoozed'} until ${new Date(snz.until).toLocaleString()}.`}
                </div>
              </div>
              <div className="actions">
                <button className="btn" onClick={() => act(api.ack(a.id))} disabled={a.acknowledged}>
                  {a.acknowledged ? 'Acknowledged' : 'Acknowledge'}
                </button>
                <select
                  aria-label={`Snooze ${a.ruleName}, ${a.subject}`}
                  value=""
                  onChange={(e) => {
                    const v = e.target.value
                    if (v === 'clear') return act(api.unsnooze(a.rule, snz?.subject?.key))
                    const [scope, time] = v.split(':')
                    act(api.snooze(scope === 'rule' ? { rule: a.rule } : { alert: a.id }, time === 'tomorrow' ? tomorrowNineHours() : Number(time)))
                  }}
                >
                  <option value="" disabled>Snooze</option>
                  {([['this', services ? `Only ${a.subject}` : 'Only this'], ['rule', `All of "${a.ruleName}"`]] as const).map(([scope, label]) => (
                    <optgroup key={scope} label={label}>
                      <option value={`${scope}:1`}>for 1 hour</option>
                      <option value={`${scope}:4`}>for 4 hours</option>
                      <option value={`${scope}:24`}>for 24 hours</option>
                      <option value={`${scope}:tomorrow`}>until tomorrow 9:00</option>
                    </optgroup>
                  ))}
                  {snz && <option value="clear">End snooze</option>}
                </select>
              </div>
            </div>
          )
        })}
      </section>

      {snap.snoozes.length > 0 && (
        <section className="panel" aria-labelledby="h-snz" style={{ marginBottom: 16 }}>
          <h2 id="h-snz">Snoozed <span className="aside">These fire no new Alerts until the time shown.</span></h2>
          {snap.snoozes.map((s) => (
            <div key={`${s.rule} ${s.subject?.key ?? ''}`} style={{ display: 'flex', gap: 12, alignItems: 'center', padding: '4px 0' }}>
              <span>{s.ruleName}{s.subject ? `: ${s.subject.name}` : ' (whole rule)'}</span>
              <span className="muted">until {new Date(s.until).toLocaleString()}</span>
              <button className="btn" onClick={() => act(api.unsnooze(s.rule, s.subject?.key))}>End snooze</button>
            </div>
          ))}
        </section>
      )}

      <section className="panel" aria-labelledby="h-maint" style={{ marginBottom: 16 }}>
        <h2 id="h-maint">Maintenance</h2>
        <p className="muted">Holds back Alert messages while you work on the Host. An IP leak, an unapproved Public Exposure and Drive health are still sent.</p>
        <select aria-label="Maintenance length" value="" onChange={(e) => act(api.maintenance(Number(e.target.value)))}>
          <option value="" disabled>{snap.maintenance ? 'Change the end' : 'Start'}</option>
          <option value="30">30 minutes from now</option>
          <option value="60">1 hour from now</option>
          <option value="120">2 hours from now</option>
          <option value="240">4 hours from now</option>
          <option value="480">8 hours from now</option>
        </select>
      </section>

      <section className="panel table-wrap" aria-labelledby="h-res">
        <h2 id="h-res">Resolved <span className="aside">{older ? 'Latest first.' : 'Last 7 days.'} Kept for good.</span></h2>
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
                  <td title={new Date(a.startedAt).toLocaleString()}>{Date.now() - a.startedAt > 7 * 86_400_000 ? new Date(a.startedAt).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : ago(a.startedAt)}</td>
                  <td className="num">{duration(a.resolvedAt! - a.startedAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {older && !older.more ? (
          <p className="muted" style={{ margin: '12px 0 0' }}>There are no older Alerts.</p>
        ) : (
          <button className="btn" style={{ marginTop: 12 }} onClick={showOlder} disabled={busy}>{busy ? 'Loading…' : 'Show older'}</button>
        )}
      </section>
    </div>
  )
}
