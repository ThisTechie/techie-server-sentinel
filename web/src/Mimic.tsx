import { useState } from 'react'
import { Link } from 'react-router-dom'
import { Lamp } from './components'
import { ago, rollup, STATUS_LABEL, type Snapshot, type WatchedService } from './api'

function Node({ svc, onPick, picked }: { svc: WatchedService; onPick: (id: string) => void; picked: boolean }) {
  return (
    <button
      type="button"
      className={`node is-${svc.status}${svc.critical ? ' critical' : ''}`}
      onClick={() => onPick(svc.id)}
      aria-pressed={picked}
      title={`${svc.name}: ${STATUS_LABEL[svc.status]}`}
    >
      <Lamp status={svc.status} />
      {svc.name}
    </button>
  )
}

export function Mimic({ snap }: { snap: Snapshot }) {
  const { groups, host: hostInfo, services } = snap
  const byId: Record<string, WatchedService> = Object.fromEntries(services.map((s) => [s.id, s]))
  const [picked, setPicked] = useState<string | null>(null)
  const pick = (id: string) => setPicked((p) => (p === id ? null : id))
  const sel = picked ? byId[picked] : null

  return (
    <div className="mimic">
      <div className="mimic-host">
        <Lamp status={rollup(services)} size="lg" />
        <div>
          <strong>{hostInfo.tailnetName.split('.')[0]}</strong>
          <div className="muted">{hostInfo.model}</div>
        </div>
      </div>
      <div className="mimic-trunk">
        {groups.map((g) => {
          const members = g.members.filter((m) => byId[m])
          const fed = new Set(members.map((m) => byId[m].feeds).filter(Boolean))
          return (
            <div className="mimic-branch" key={g.id}>
              <Link className="mimic-group" to={`/services#${g.id}`}>
                <Lamp status={rollup(services, members)} />
                {g.name}
              </Link>
              <div className="mimic-nodes">
                {members
                  .filter((m) => !fed.has(m))
                  .map((m) => {
                    const svc = byId[m]
                    const child = svc.feeds ? byId[svc.feeds] : undefined
                    if (child) {
                      return (
                        <span className="tunnel" key={m} title={`${child.name} traffic runs through ${svc.name}`}>
                          <Node svc={svc} onPick={pick} picked={picked === svc.id} />
                          <span className="pipe" aria-hidden />
                          <Node svc={child} onPick={pick} picked={picked === child.id} />
                        </span>
                      )
                    }
                    return <Node key={m} svc={svc} onPick={pick} picked={picked === m} />
                  })}
              </div>
            </div>
          )
        })}
      </div>

      {sel && (
        <div className="detail" aria-live="polite">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 }}>
            <Lamp status={sel.status} />
            <strong>{sel.name}</strong>
            <span className="muted">{STATUS_LABEL[sel.status]}</span>
            <span className="spacer" style={{ flex: 1 }} />
            <button className="btn" onClick={() => setPicked(null)}>Close</button>
          </div>
          <div>{sel.detail}</div>
          <div className="muted" style={{ fontSize: '0.85rem', marginTop: 4 }}>
            Checked {ago(sel.lastCheck)}. {sel.uptime30d === null ? 'No uptime history yet.' : `Uptime ${sel.uptime30d.toFixed(2)}% over 30 days.`}
            {sel.critical && ' Critical Service: other services depend on it.'}
          </div>
        </div>
      )}

      <div className="mimic-legend">
        <span><Lamp status="up" /> Up</span>
        <span><Lamp status="degraded" /> Degraded</span>
        <span><Lamp status="down" /> Down</span>
        <span><Lamp status="unknown" /> Unknown</span>
        <span><span className="tunnel"><span className="pipe" /></span> Traffic runs through</span>
        <span><span className="node critical" style={{ padding: '0 8px' }}>&nbsp;</span> Critical Service</span>
      </div>
    </div>
  )
}
