import { Lamp } from '../components'
import { ago, rollup, STATUS_LABEL, useSnapshot, type WatchedService } from '../api'
import { Loading } from './Overview'

export default function Services() {
  const { snap } = useSnapshot()
  if (!snap) return <Loading />
  const byId: Record<string, WatchedService> = Object.fromEntries(snap.services.map((s) => [s.id, s]))
  const groups = snap.groups.map((g) => ({ ...g, members: g.members.filter((m) => byId[m]) })).filter((g) => g.members.length)
  return (
    <div>
      <h1 className="page">Services</h1>
      <div className="grid">
        {groups.map((g) => (
          <section className="panel table-wrap" key={g.id} id={g.id} aria-labelledby={`g-${g.id}`}>
            <h2 id={`g-${g.id}`}>
              <Lamp status={rollup(snap.services, g.members)} /> {g.name}
              {g.id === 'techie' && <span className="aside">Degraded is shown here only. ThisTechie AI reports its own outages; Sentinel alerts only when it is Down.</span>}
            </h2>
            <table>
              <thead>
                <tr>
                  <th style={{ width: '18%' }}>Service</th>
                  <th style={{ width: '10%' }}>Status</th>
                  <th>Last check</th>
                  <th className="num" style={{ width: '9%' }}>30-day uptime</th>
                  <th style={{ width: '22%' }}>Last 24 h</th>
                </tr>
              </thead>
              <tbody>
                {g.members.map((m) => {
                  const s = byId[m]
                  return (
                    <tr key={m}>
                      <td>
                        <strong>{s.name}</strong>
                        {s.critical && <div className="muted" style={{ fontSize: '0.8rem' }}>Critical Service</div>}
                      </td>
                      <td><span style={{ display: 'inline-flex', gap: 8, alignItems: 'center' }}><Lamp status={s.status} />{STATUS_LABEL[s.status]}</span></td>
                      <td>
                        {s.detail}
                        <div className="faint" style={{ fontSize: '0.8rem' }}>{ago(s.lastCheck)}</div>
                      </td>
                      <td className="num">{s.uptime30d === null ? '–' : `${s.uptime30d.toFixed(s.uptime30d >= 99.95 && s.uptime30d < 100 ? 2 : 1)}%`}</td>
                      <td>
                        <div className="strip" role="img" aria-label={`Status over the last 24 hours, ${s.timeline.filter((x) => x !== 'up').length} half-hours not Up`}>
                          {s.timeline.map((st, i) => <i key={i} className={st} />)}
                        </div>
                        <div className="faint" style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.75rem' }}>
                          <span>24 h ago</span><span>now</span>
                        </div>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </section>
        ))}
      </div>
    </div>
  )
}
