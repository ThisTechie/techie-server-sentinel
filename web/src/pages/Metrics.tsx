import { useEffect, useState } from 'react'
import { Chart, Legend, PALETTE } from '../components'
import { ago, api, fmt, lastOf, useHistory, useLive, useSnapshot, type Range } from '../api'
import { Loading } from './Overview'

const RANGES: Range[] = ['15m', '1h', '6h', '24h', '7d']
const RANGE_LABEL: Record<Range, string> = { '15m': '15 min live', '1h': '1 h', '6h': '6 h', '24h': '24 h', '7d': '7 days' }

export default function Metrics() {
  const [range, setRange] = useState<Range>('15m')
  const { live, version } = useLive()
  const { snap } = useSnapshot()
  const { data: hist, loading, error } = useHistory(range)
  const [thresholds, setThresholds] = useState({ warn: 85, crit: 95 })
  useEffect(() => {
    api
      .settings()
      .then((p) => {
        const t = (id: string) => p.settings.rules.find((r) => r.id === id)?.threshold
        setThresholds({ warn: t('cpu_temp') ?? 85, crit: t('cpu_temp_severe') ?? 95 })
      })
      .catch(() => {})
  }, [])
  if (!snap) return <Loading />
  const { containers, smart } = snap
  const memTotal = Math.round(parseFloat(snap.host.ram)) || 37

  const d = range === '15m' ? live : (hist ?? live)
  const v = range === '15m' ? version : (hist ? hist.t.length + hist.t[0] : 0)

  return (
    <div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 16, flexWrap: 'wrap', marginBottom: 16 }}>
        <h1 className="page" style={{ margin: 0 }}>Metrics</h1>
        <div className="seg" role="group" aria-label="Time range">
          {RANGES.map((r) => (
            <button key={r} aria-pressed={range === r} onClick={() => setRange(r)}>{RANGE_LABEL[r]}</button>
          ))}
        </div>
        <span className="muted" style={{ fontSize: '0.85rem' }}>
          {range === '15m' ? 'Updating every second.' : error ? `History unavailable: ${error}` : loading && !hist ? 'Loading history…' : 'One-minute averages kept by Sentinel for 7 days.'}
        </span>
      </div>

      <h2 className="section-title">Processor</h2>
      <div className="grid cols-2" style={{ marginBottom: 24 }}>
        <div className="panel">
          <div className="chart-head"><h3>Usage, all threads</h3><span className="muted">{fmt(lastOf(d.cpu), 0)}%</span></div>
          <Chart data={[d.t, d.cpu]} series={[{ label: 'CPU', color: PALETTE[0], fill: true }]} unit="%" yRange={[0, 100]} version={v} />
        </div>
        <div className="panel">
          <div className="chart-head"><h3>Clock per core</h3><span className="muted">MHz, 800 to 4100</span></div>
          <Chart
            data={[d.t, ...d.clocks]}
            series={d.clocks.map((_, i) => ({ label: `Core ${i}`, color: PALETTE[i] }))}
            yRange={[0, 4200]}
            version={v}
          />
          <Legend items={d.clocks.map((c, i) => ({ label: `Core ${i}`, color: PALETTE[i], value: fmt(lastOf(c), 0) }))} />
        </div>
        <div className="panel" style={{ gridColumn: '1 / -1' }}>
          <div className="chart-head"><h3>Usage per thread</h3><span className="muted">8 threads on 4 cores</span></div>
          <div className="smalls">
            {d.threads.map((th, i) => (
              <div className="small-chart" key={i}>
                <div className="t"><span>Thread {i}</span><b>{fmt(lastOf(th), 0)}%</b></div>
                <Chart data={[d.t, th]} series={[{ label: `T${i}`, color: PALETTE[0], fill: true }]} height={60} axes={false} yRange={[0, 100]} version={v} />
              </div>
            ))}
          </div>
        </div>
        <div className="panel" style={{ gridColumn: '1 / -1' }}>
          <div className="chart-head"><h3>CPU pressure</h3><span className="muted">% of time tasks waited for CPU</span></div>
          <Chart data={[d.t, d.psiCpu]} series={[{ label: 'PSI', color: PALETTE[1] }]} unit="%" height={100} version={v} />
        </div>
      </div>

      <h2 className="section-title">Memory</h2>
      <div className="grid cols-2" style={{ marginBottom: 24 }}>
        <div className="panel">
          <div className="chart-head"><h3>Memory</h3><span className="muted">GiB of {memTotal}</span></div>
          <Chart
            data={[d.t, d.memUsed, d.memCached, d.memAvail]}
            series={[{ label: 'Used', color: PALETTE[0], fill: true }, { label: 'Cache', color: PALETTE[1] }, { label: 'Available', color: PALETTE[3], dash: [4, 3] }]}
            yRange={[0, memTotal]}
            version={v}
          />
          <Legend
            items={[
              { label: 'Used', color: PALETTE[0], value: fmt(lastOf(d.memUsed), 1) },
              { label: 'File cache', color: PALETTE[1], value: fmt(lastOf(d.memCached), 1) },
              { label: 'Available', color: PALETTE[3], value: fmt(lastOf(d.memAvail), 1) },
            ]}
          />
        </div>
        <div className="panel">
          <div className="chart-head"><h3>Swap</h3><span className="muted">{fmt(lastOf(d.swap), 2)} of 4 GiB used</span></div>
          <Chart data={[d.t, d.swap]} series={[{ label: 'Swap', color: PALETTE[2], fill: true }]} unit=" G" yRange={[0, 4]} height={80} version={v} />
          <div className="chart-head" style={{ marginTop: 12 }}><h3>Memory pressure</h3><span className="muted">{fmt(lastOf(d.psiMem), 2)}% of time stalled on memory</span></div>
          <Chart data={[d.t, d.psiMem]} series={[{ label: 'Pressure', color: PALETTE[1] }]} unit="%" height={80} version={v} />
        </div>
      </div>

      <h2 className="section-title">Temperatures and cooling</h2>
      <div className="grid cols-2" style={{ marginBottom: 24 }}>
        <div className="panel">
          <div className="chart-head"><h3>Temperatures</h3><span className="muted">°C, dashed lines are Alert Rule thresholds</span></div>
          <Chart
            data={[d.t, d.tPkg, d.tNvme, d.tMem, d.tAmbient]}
            series={[
              { label: 'CPU package', color: PALETTE[4] },
              { label: 'NVMe', color: PALETTE[0] },
              { label: 'Memory', color: PALETTE[3] },
              { label: 'Ambient', color: PALETTE[5] },
            ]}
            yRange={[20, 100]}
            thresholds={[{ value: thresholds.warn, color: '#e0a33a' }, { value: thresholds.crit, color: '#d9534a' }]}
            height={200}
            version={v}
          />
          <Legend
            items={[
              { label: 'CPU package', color: PALETTE[4], value: fmt(lastOf(d.tPkg), 0) },
              { label: 'NVMe', color: PALETTE[0], value: fmt(lastOf(d.tNvme), 0) },
              { label: 'Memory', color: PALETTE[3], value: fmt(lastOf(d.tMem), 0) },
              { label: 'Ambient (in chassis)', color: PALETTE[5], value: fmt(lastOf(d.tAmbient), 0) },
            ]}
          />
          <p className="faint" style={{ fontSize: '0.85rem', margin: '8px 0 0' }}>
            5 unlabelled Dell sensors are hidden until identified. See docs/future/sensor-labelling.md.
          </p>
        </div>
        <div className="panel">
          <div className="chart-head"><h3>Per core</h3><span className="muted">°C</span></div>
          <Chart
            data={[d.t, ...d.tCores]}
            series={d.tCores.map((_, i) => ({ label: `Core ${i}`, color: PALETTE[i] }))}
            yRange={[20, 100]}
            height={140}
            version={v}
          />
          <Legend items={d.tCores.map((c, i) => ({ label: `Core ${i}`, color: PALETTE[i], value: fmt(lastOf(c), 0) }))} />
          <div className="chart-head" style={{ marginTop: 16 }}><h3>CPU fan</h3><span className="muted">{fmt(lastOf(d.fanRpm), 0)} rpm at {fmt(lastOf(d.fanPwm), 0)}% duty</span></div>
          <Chart data={[d.t, d.fanRpm]} series={[{ label: 'RPM', color: PALETTE[6] }]} height={100} yRange={[0, 4000]} version={v} />
        </div>
      </div>

      <h2 className="section-title">Disk</h2>
      <div className="grid cols-2" style={{ marginBottom: 24 }}>
        <div className="panel">
          <div className="chart-head"><h3>NVMe throughput</h3><span className="muted">MB/s</span></div>
          <Chart
            data={[d.t, d.diskRead, d.diskWrite]}
            series={[{ label: 'Read', color: PALETTE[0] }, { label: 'Write', color: PALETTE[1] }]}
            version={v}
          />
          <Legend
            items={[
              { label: 'Read', color: PALETTE[0], value: fmt(lastOf(d.diskRead), 1) },
              { label: 'Write', color: PALETTE[1], value: fmt(lastOf(d.diskWrite), 1) },
              { label: 'IOPS', color: 'transparent', value: fmt(lastOf(d.iops), 0) },
            ]}
          />
        </div>
        <div className="panel">
          <h2>Drive health <span className="aside">{smart.model}</span></h2>
          <dl className="kv">
            <dt>SMART verdict</dt><dd style={{ color: smart.health === 'Passed' ? 'var(--up)' : 'var(--down)', fontWeight: 600 }}>{smart.health}</dd>
            <dt>Wear</dt><dd>{fmt(smart.wearPct, 0, '%')} of rated endurance used</dd>
            <dt>Spare capacity</dt><dd>{fmt(smart.sparePct, 0, '%')}</dd>
            <dt>Media errors</dt><dd>{smart.mediaErrors ? `${smart.mediaErrors}, last ${ago(smart.lastMediaErrorAt)}` : 'None seen'}</dd>
            <dt>Unsafe shutdowns</dt><dd>{smart.unsafeShutdowns?.toLocaleString() ?? '–'}</dd>
            <dt>Powered on</dt><dd>{smart.powerOnHours === null ? '–' : `${smart.powerOnHours.toLocaleString()} hours, about ${(smart.powerOnHours / 8766).toFixed(1)} years`}</dd>
          </dl>
        </div>
      </div>

      <h2 className="section-title">Network</h2>
      <div className="grid cols-3" style={{ marginBottom: 24 }}>
        {[
          { name: 'LAN', sub: 'default route', i: d.netLanIn, o: d.netLanOut },
          { name: 'Tailscale', sub: 'tailscale0', i: d.netTsIn, o: d.netTsOut },
          { name: 'VPN tunnel', sub: 'gluetun tun0', i: d.netVpnIn, o: d.netVpnOut },
        ].map((n) => (
          <div className="panel" key={n.name}>
            <div className="chart-head"><h3>{n.name}</h3><span className="muted">{n.sub}, MB/s</span></div>
            <Chart data={[d.t, n.i, n.o]} series={[{ label: 'In', color: PALETTE[0] }, { label: 'Out', color: PALETTE[1] }]} height={130} version={v} />
            <Legend items={[{ label: 'In', color: PALETTE[0], value: fmt(lastOf(n.i), 1) }, { label: 'Out', color: PALETTE[1], value: fmt(lastOf(n.o), 1) }]} />
          </div>
        ))}
      </div>

      <h2 className="section-title">Containers</h2>
      <div className="panel table-wrap">
        <table>
          <thead>
            <tr><th>Container</th><th className="num">CPU</th><th className="num">Memory</th><th className="num">Restarts, last hour</th></tr>
          </thead>
          <tbody>
            {containers.map((c) => (
              <tr key={c.name}>
                <td>{c.name}</td>
                <td className="num">{c.cpu.toFixed(1)}%</td>
                <td className="num">{c.memMb >= 1024 ? `${(c.memMb / 1024).toFixed(1)} GiB` : `${Math.round(c.memMb)} MiB`}</td>
                <td className="num" style={c.restarts1h > 3 ? { color: 'var(--degraded)', fontWeight: 600 } : undefined}>{c.restarts1h}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}
