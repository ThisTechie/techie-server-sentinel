import { useEffect, useState, type ComponentProps } from 'react'
import { Chart, Legend, PALETTE } from '../components'
import { ago, api, fmt, fmtSize, lastOf, LONG_RANGES, useHistory, useLive, useSnapshot, useSpace, type LiveSeries, type Range } from '../api'
import { Loading } from './Overview'

const RANGES: Range[] = ['15m', '1h', '6h', '24h', '7d', ...LONG_RANGES]
const RANGE_LABEL: Record<Range, string> = { '15m': '15 min live', '1h': '1 h', '6h': '6 h', '24h': '24 h', '7d': '7 days', '30d': '30 days', '90d': '90 days', '1y': '1 year', all: 'All time' }

type ChartProps = ComponentProps<typeof Chart>

/** A chart of live or past metrics. Long ranges get a fainter line for each peak. */
function Lines({ d, pick, series, ...rest }: Omit<ChartProps, 'data'> & { d: LiveSeries; pick: (s: LiveSeries) => (number | null)[][] }) {
  const peaks = d.peaks ? pick(d.peaks) : []
  return (
    <Chart
      {...rest}
      data={[d.t, ...peaks, ...pick(d)]}
      series={[...peaks.map((_, i) => ({ label: `${series[i].label}, peak`, color: series[i].color + '77', width: 1 })), ...series]}
    />
  )
}

export default function Metrics() {
  const [range, setRange] = useState<Range>('15m')
  const { live, version } = useLive()
  const { snap } = useSnapshot()
  const { data: hist, loading, error } = useHistory(range)
  const space = useSpace(range)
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
          {RANGES.filter((r) => r !== 'all' || (snap.historyFrom !== null && Date.now() / 1000 - snap.historyFrom > 366 * 86_400)).map((r) => (
            <button key={r} aria-pressed={range === r} onClick={() => setRange(r)}>{RANGE_LABEL[r]}</button>
          ))}
        </div>
        <span className="muted" style={{ fontSize: '0.85rem' }}>
          {range === '15m' ? 'Updating every second.' : error ? `History unavailable: ${error}` : loading && !hist ? 'Loading history…' : LONG_RANGES.includes(range) ? 'Averages. The fainter lines are peaks: the highest minute, or the lowest for available memory and fan speed.' : 'One-minute averages kept by Sentinel for 7 days.'}
        </span>
      </div>

      <h2 className="section-title">Processor</h2>
      <div className="grid cols-2" style={{ marginBottom: 24 }}>
        <div className="panel">
          <div className="chart-head"><h3>Usage, all threads</h3><span className="muted">{fmt(lastOf(d.cpu), 0)}%</span></div>
          <Lines d={d} pick={(s) => [s.cpu]} series={[{ label: 'CPU', color: PALETTE[0], fill: true }]} unit="%" yRange={[0, 100]} version={v} />
        </div>
        <div className="panel">
          <div className="chart-head"><h3>Clock per core</h3><span className="muted">MHz, 800 to 4100</span></div>
          <Lines
            d={d}
            pick={(s) => [...s.clocks]}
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
                <Lines d={d} pick={(s) => [s.threads[i]]} series={[{ label: `T${i}`, color: PALETTE[0], fill: true }]} height={60} axes={false} yRange={[0, 100]} version={v} />
              </div>
            ))}
          </div>
        </div>
        <div className="panel" style={{ gridColumn: '1 / -1' }}>
          <div className="chart-head"><h3>CPU pressure</h3><span className="muted">% of time tasks waited for CPU</span></div>
          <Lines d={d} pick={(s) => [s.psiCpu]} series={[{ label: 'PSI', color: PALETTE[1] }]} unit="%" height={100} version={v} />
        </div>
      </div>

      <h2 className="section-title">Media playback</h2>
      <div className="grid cols-2" style={{ marginBottom: 24 }}>
        <div className="panel">
          <div className="chart-head"><h3>CPU used by media apps</h3><span className="muted">% of the whole CPU</span></div>
          <Lines
            d={d}
            pick={(s) => [s.cpuJellyfin, s.cpuPlex, s.cpuTailscale]}
            series={[{ label: 'Jellyfin', color: PALETTE[2] }, { label: 'Plex', color: PALETTE[1] }, { label: 'Tailscale', color: PALETTE[3] }]}
            unit="%"
            version={v}
          />
          <Legend
            items={[
              { label: 'Jellyfin', color: PALETTE[2], value: fmt(lastOf(d.cpuJellyfin), 1, '%') },
              { label: 'Plex', color: PALETTE[1], value: fmt(lastOf(d.cpuPlex), 1, '%') },
              { label: 'Tailscale', color: PALETTE[3], value: fmt(lastOf(d.cpuTailscale), 1, '%') },
            ]}
          />
          <p className="faint" style={{ fontSize: '0.85rem', margin: '8px 0 0' }}>
            Everything each app does, including converting video and scanning the library. Tailscale carries what is watched away from home. Work done by the graphics chip is not included.
          </p>
        </div>
        <div className="panel">
          <div className="chart-head"><h3>Watching Jellyfin</h3><span className="muted">{fmt(lastOf(d.viewers), Number.isInteger(lastOf(d.viewers)) ? 0 : 1)} {range === '15m' ? 'now' : 'on average, latest'}</span></div>
          <Lines d={d} pick={(s) => [s.viewers]} series={[{ label: 'Viewers', color: PALETTE[2], fill: true }]} version={v} />
        </div>
      </div>

      <h2 className="section-title">Memory</h2>
      <div className="grid cols-2" style={{ marginBottom: 24 }}>
        <div className="panel">
          <div className="chart-head"><h3>Memory</h3><span className="muted">GiB of {memTotal}</span></div>
          <Lines
            d={d}
            pick={(s) => [s.memUsed, s.memCached, s.memAvail]}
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
          <Lines d={d} pick={(s) => [s.swap]} series={[{ label: 'Swap', color: PALETTE[2], fill: true }]} unit=" G" yRange={[0, 4]} height={80} version={v} />
          <div className="chart-head" style={{ marginTop: 12 }}><h3>Memory pressure</h3><span className="muted">{fmt(lastOf(d.psiMem), 2)}% of time stalled on memory</span></div>
          <Lines d={d} pick={(s) => [s.psiMem]} series={[{ label: 'Pressure', color: PALETTE[1] }]} unit="%" height={80} version={v} />
        </div>
      </div>

      <h2 className="section-title">Temperatures and cooling</h2>
      <div className="grid cols-2" style={{ marginBottom: 24 }}>
        <div className="panel">
          <div className="chart-head"><h3>Temperatures</h3><span className="muted">°C, dashed lines are Alert Rule thresholds</span></div>
          <Lines
            d={d}
            pick={(s) => [s.tPkg, s.tNvme, s.tMem, s.tAmbient]}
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
          <Lines
            d={d}
            pick={(s) => [...s.tCores]}
            series={d.tCores.map((_, i) => ({ label: `Core ${i}`, color: PALETTE[i] }))}
            yRange={[20, 100]}
            height={140}
            version={v}
          />
          <Legend items={d.tCores.map((c, i) => ({ label: `Core ${i}`, color: PALETTE[i], value: fmt(lastOf(c), 0) }))} />
          <div className="chart-head" style={{ marginTop: 16 }}><h3>CPU fan</h3><span className="muted">{fmt(lastOf(d.fanRpm), 0)} rpm at {fmt(lastOf(d.fanPwm), 0)}% duty</span></div>
          <Lines d={d} pick={(s) => [s.fanRpm]} series={[{ label: 'RPM', color: PALETTE[6] }]} height={100} yRange={[0, 4000]} version={v} />
        </div>
      </div>

      <h2 className="section-title">Disk</h2>
      <div className="grid cols-2" style={{ marginBottom: 24 }}>
        <div className="panel">
          <div className="chart-head"><h3>NVMe throughput</h3><span className="muted">MB/s</span></div>
          <Lines
            d={d}
            pick={(s) => [s.diskRead, s.diskWrite]}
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

      <h2 className="section-title">Free space</h2>
      {space.error && <p className="muted">History unavailable: {space.error}</p>}
      <div className="grid cols-2" style={{ marginBottom: 24 }}>
        {space.data?.spaces.map((s) => {
          const unit = s.sizeGb >= 1000 ? 1000 : 1
          return (
            <div className="panel" key={s.mount}>
              <div className="chart-head">
                <h3>{s.name}</h3>
                <span className="muted">{lastOf(s.free) === null ? 'No readings yet' : `${fmtSize(lastOf(s.free)!)} free of ${fmtSize(s.sizeGb)}`}{['15m', '1h', '6h'].includes(range) && ', last 24 h'}</span>
              </div>
              <Chart
                data={[space.data!.t, s.free.map((x) => (x === null ? null : x / unit))]}
                series={[{ label: 'Free', color: PALETTE[3], fill: true }]}
                unit={unit === 1000 ? ' TB' : ' GB'}
                yRange={[0, s.sizeGb / unit]}
                thresholds={[{ value: s.warnGb / unit, color: '#e0a33a' }, { value: s.critGb / unit, color: '#d9534a' }]}
              />
            </div>
          )
        })}
      </div>

      <h2 className="section-title">Network</h2>
      <div className="grid cols-3" style={{ marginBottom: 24 }}>
        {([
          { name: 'LAN', sub: 'default route', i: 'netLanIn', o: 'netLanOut' },
          { name: 'Tailscale', sub: 'tailscale0', i: 'netTsIn', o: 'netTsOut' },
          { name: 'VPN tunnel', sub: 'gluetun tun0', i: 'netVpnIn', o: 'netVpnOut' },
        ] as const).map((n) => (
          <div className="panel" key={n.name}>
            <div className="chart-head"><h3>{n.name}</h3><span className="muted">{n.sub}, MB/s</span></div>
            <Lines d={d} pick={(s) => [s[n.i], s[n.o]]} series={[{ label: 'In', color: PALETTE[0] }, { label: 'Out', color: PALETTE[1] }]} height={130} version={v} />
            <Legend items={[{ label: 'In', color: PALETTE[0], value: fmt(lastOf(d[n.i]), 1) }, { label: 'Out', color: PALETTE[1], value: fmt(lastOf(d[n.o]), 1) }]} />
          </div>
        ))}
      </div>

      <h2 className="section-title">Apps and containers</h2>
      <div className="panel table-wrap">
        <table>
          <thead>
            <tr><th>Name</th><th className="num">CPU, of the whole</th><th className="num">Memory</th><th className="num">Restarts, last hour</th></tr>
          </thead>
          <tbody>
            {containers.map((c) => (
              <tr key={c.name}>
                <td>{c.name}</td>
                <td className="num">{c.cpu.toFixed(1)}%</td>
                <td className="num">{c.memMb >= 1024 ? `${(c.memMb / 1024).toFixed(1)} GiB` : `${Math.round(c.memMb)} MiB`}</td>
                <td className="num" style={(c.restarts1h ?? 0) > 3 ? { color: 'var(--degraded)', fontWeight: 600 } : undefined}>{c.restarts1h ?? '–'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}
