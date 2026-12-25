import { Link } from 'react-router-dom'
import { Chart, Legend, PALETTE, Spark, tempClass } from '../components'
import { InUse } from '../InUse'
import { Mimic } from '../Mimic'
import { ago, duration, fmt, fmtSize, lastOf, useLive, useSnapshot, type Volume } from '../api'

export function Loading() {
  const { error } = useSnapshot()
  return <p className="muted">{error ? `Cannot reach Sentinel: ${error}` : 'Loading…'}</p>
}

export function VolumeBar({ v }: { v: Volume }) {
  const usedPct = (v.usedGb / v.sizeGb) * 100
  const freePct = 100 - usedPct
  // Whichever of the two limits trips first.
  const crit = Math.min(100, Math.max(v.critPct, (100 * v.critGb) / v.sizeGb))
  const warn = Math.min(100, Math.max(v.warnPct, (100 * v.warnGb) / v.sizeGb))
  const cls = freePct < crit ? 'crit' : freePct < warn ? 'warn' : ''
  return (
    <div className="bullet">
      <div className="head">
        <strong>{v.name}</strong>
        <span>
          {fmtSize(v.freeGb)} free <span className="muted">of {fmtSize(v.sizeGb)}</span>
        </span>
      </div>
      <div className="track" role="meter" aria-valuenow={usedPct} aria-valuemin={0} aria-valuemax={100} aria-label={`${v.name} used`}>
        <div className={`fill ${cls}`} style={{ width: `${usedPct}%` }} />
        <div className="mark w" style={{ left: `${100 - warn}%` }} title={`Warning below ${fmt(warn)}% free`} />
        <div className="mark c" style={{ left: `${100 - crit}%` }} title={`Critical below ${fmt(crit)}% free`} />
      </div>
      <div className="foot">
        {fmt(usedPct)}% used.{' '}
        {v.staleSince && `Cannot be read now, last read ${ago(v.staleSince)}. `}
        {v.fullInDays === null ? 'Not filling up.' : `At the last 7 days' rate, full in about ${v.fullInDays < 1 ? `${Math.round(v.fullInDays * 24)} hours` : `${Math.round(v.fullInDays)} days`}.`}
      </div>
    </div>
  )
}

export default function Overview() {
  const { live, version } = useLive()
  const { snap } = useSnapshot()
  if (!snap) return <Loading />
  const { alerts, updates, volumes, host: hostInfo, rebootRequiredSince } = snap
  const firing = alerts.filter((a) => !a.resolvedAt)
  const security = updates.filter((u) => u.security).length
  const temps = [
    { label: 'CPU package', v: live.tPkg, warn: 85, crit: 95 },
    { label: 'NVMe', v: live.tNvme, warn: 70, crit: 80 },
    { label: 'Memory', v: live.tMem, warn: 70, crit: 85 },
    { label: 'Ambient (in chassis)', v: live.tAmbient, warn: 70, crit: 80 },
  ]
  const memTotal = Math.round(parseFloat(hostInfo.ram)) || 37
  return (
    <div className="grid overview">
      <InUse usage={snap.usage} backup={snap.backupRunning} />
      <section className="panel a-mimic" aria-labelledby="h-mimic">
        <h2 id="h-mimic">Services <span className="aside">Select a service for its last check</span></h2>
        <Mimic snap={snap} />
      </section>

      <section className="panel a-temps" aria-labelledby="h-temps">
        <h2 id="h-temps">Temperatures <span className="aside">last 15 min</span></h2>
        <div className="readouts">
          {temps.map((t) => {
            const v = lastOf(t.v)
            return (
              <div className="readout" key={t.label}>
                <span className="label">{t.label}</span>
                <span className={`value ${tempClass(v, t.warn, t.crit)}`}>
                  {fmt(v)}<span className="unit">°C</span>
                </span>
                <Spark values={t.v} version={version} color={v !== null && v >= t.warn ? '#e0a33a' : '#7fa7c9'} />
              </div>
            )
          })}
          <div className="readout">
            <span className="label">CPU fan</span>
            <span className="value">
              {fmt(lastOf(live.fanRpm))}<span className="unit">rpm</span>
            </span>
            <span className="muted" style={{ textAlign: 'right' }}>{fmt(lastOf(live.fanPwm))}% duty</span>
          </div>
        </div>
      </section>

      <section className="panel a-volumes" aria-labelledby="h-vol">
        <h2 id="h-vol">Storage</h2>
        {volumes.map((v) => <VolumeBar key={v.mount} v={v} />)}
      </section>

      <section className="a-charts grid charts-3" aria-label="Live resource charts">
        <div className="panel">
          <div className="chart-head">
            <h3>CPU</h3>
            <span className="big-value">{fmt(lastOf(live.cpu))}<span className="unit">%</span></span>
          </div>
          <Chart data={[live.t, live.cpu]} series={[{ label: 'CPU', color: PALETTE[0], fill: true }]} unit="%" yRange={[0, 100]} version={version} />
          <div className="muted" style={{ fontSize: '0.85rem', marginTop: 6 }}>
            Load {live.load.map((l) => l.toFixed(2)).join(', ')}. Clock {fmt(live.clocks.reduce((a, c) => a + (lastOf(c) ?? 0), 0) / live.clocks.length)} MHz average.
          </div>
        </div>
        <div className="panel">
          <div className="chart-head">
            <h3>Memory</h3>
            <span className="big-value">{fmt(lastOf(live.memUsed), 1)}<span className="unit">of {memTotal} GiB used</span></span>
          </div>
          <Chart
            data={[live.t, live.memUsed, live.memCached]}
            series={[{ label: 'Used', color: PALETTE[0], fill: true }, { label: 'Cache', color: PALETTE[1] }]}
            unit=" G"
            yRange={[0, memTotal]}
            version={version}
          />
          <Legend items={[{ label: 'Used by programs', color: PALETTE[0] }, { label: 'File cache (reclaimable)', color: PALETTE[1] }]} />
        </div>
        <div className="panel">
          <div className="chart-head">
            <h3>Network</h3>
            <span className="muted">MB/s</span>
          </div>
          <Chart
            data={[live.t, live.netLanIn, live.netVpnIn, live.netTsOut]}
            series={[{ label: 'LAN in', color: PALETTE[0] }, { label: 'VPN in', color: PALETTE[2] }, { label: 'Tailscale out', color: PALETTE[3] }]}
            version={version}
          />
          <Legend
            items={[
              { label: 'LAN in', color: PALETTE[0], value: fmt(lastOf(live.netLanIn), 1) },
              { label: 'VPN in', color: PALETTE[2], value: fmt(lastOf(live.netVpnIn), 1) },
              { label: 'Tailscale out', color: PALETTE[3], value: fmt(lastOf(live.netTsOut), 1) },
            ]}
          />
        </div>
      </section>

      <aside className="a-side grid" aria-label="Alerts, updates and host">
        <section className="panel">
          <h2>Firing alerts <span className="aside"><Link to="/alerts">All alerts</Link></span></h2>
          {firing.length === 0 && <p className="muted">Nothing firing.</p>}
          {firing.map((a) => (
            <div key={a.id} style={{ display: 'flex', gap: 8, padding: '4px 0' }}>
              <span className={`sev ${a.severity}`}>{a.severity}</span>
              <span>{a.ruleName}: {a.subject}, {a.value}</span>
            </div>
          ))}
        </section>
        <section className="panel">
          <h2>Updates <span className="aside"><Link to="/updates">Details</Link></span></h2>
          <p style={{ margin: 0 }}>
            {updates.length === 0 ? (
              'Everything is up to date.'
            ) : (
              <>
                <strong style={{ color: security ? 'var(--degraded)' : undefined }}>{security} security</strong> and {updates.length - security} other updates pending.
              </>
            )}
          </p>
          {rebootRequiredSince && <p className="muted" style={{ margin: '6px 0 0' }}>Reboot required for {duration(Date.now() - rebootRequiredSince)}.</p>}
        </section>
        <section className="panel">
          <h2>Host</h2>
          <dl className="kv">
            <dt>Up for</dt><dd>{duration(Date.now() - hostInfo.bootedAt)}</dd>
            <dt>Booted</dt><dd>{new Date(hostInfo.bootedAt).toLocaleString()}</dd>
            <dt>Kernel</dt><dd>{hostInfo.kernel}</dd>
            <dt>CPU</dt><dd>{hostInfo.cpu}</dd>
            <dt>Memory</dt><dd>{hostInfo.ram} at {hostInfo.ramClock}</dd>
          </dl>
        </section>
      </aside>
    </div>
  )
}
