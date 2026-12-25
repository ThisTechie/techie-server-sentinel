import { alertsBetween } from './alerts.ts'
import { RULES } from './config.ts'
import { getSettings, kvGet, kvSet, uptimePct } from './db.ts'
import { peaks } from './history.ts'
import { shownServices } from './services.ts'
import { fmtSize, volumesView } from './storage.ts'
import { rebootRequiredSince, updatesView } from './updates.ts'
import { fmtDuration } from './util.ts'

export type ReportKind = 'daily' | 'weekly'

export interface Report {
  kind: ReportKind
  title: string
  from: number
  to: number
  sections: { name: string; lines: string[] }[]
}

const DAY = 86_400_000

export function buildReport(kind: ReportKind, now = Date.now()): Report {
  const s = getSettings().reports.sections
  const days = kind === 'daily' ? 1 : 7
  const from = now - days * DAY
  const sections: Report['sections'] = []

  if (s.uptime) {
    const rows = shownServices().map((d) => ({ name: d.name, pct: uptimePct(d.id, days, now) }))
    const known = rows.filter((r) => r.pct !== null).length
    const imperfect = rows.filter((r) => r.pct !== null && r.pct < 99.995).sort((a, b) => a.pct! - b.pct!)
    sections.push({
      name: 'Service uptime',
      lines: [
        !known ? 'No services were checked.' : imperfect.length || known < rows.length ? `${known - imperfect.length} of ${rows.length} services at 100%.` : `All ${rows.length} services at 100%.`,
        ...imperfect.map((r) => `${r.name}: ${r.pct!.toFixed(2)}%`),
        ...(known && known < rows.length ? [`Not checked: ${rows.filter((r) => r.pct === null).map((r) => r.name).join(', ')}`] : []),
      ],
    })
  }

  if (s.alerts) {
    const alerts = alertsBetween(from, now)
    const bySev = { Critical: 0, Warning: 0, Info: 0 }
    for (const a of alerts) bySev[a.severity]++
    const name = (id: string) => RULES.find((r) => r.id === id)?.name ?? id
    sections.push({
      name: 'Alerts raised',
      lines: alerts.length
        ? [
            `${alerts.length} total: ${bySev.Critical} Critical, ${bySev.Warning} Warning, ${bySev.Info} Info.`,
            ...alerts.slice(-8).map((a) => `${a.severity} · ${name(a.rule)} · ${a.subject}${a.resolved_at ? ` (lasted ${fmtDuration(a.resolved_at - a.started_at)})` : ' (still Firing)'}`),
          ]
        : ['None.'],
    })
  }

  if (s.peaks) {
    const p = peaks(from, now, ['cpu', 'tPkg', 'tNvme', 'tAmbient', 'memUsed', 'netLanIn', 'netVpnIn'])
    const at = (ms: number) => new Date(ms).toLocaleString('en-GB', { weekday: kind === 'weekly' ? 'short' : undefined, hour: '2-digit', minute: '2-digit' })
    const fmt: [string, string, (v: number) => string][] = [
      ['cpu', 'CPU', (v) => `${v.toFixed(0)}%`],
      ['tPkg', 'CPU package', (v) => `${v.toFixed(0)} °C`],
      ['tNvme', 'NVMe', (v) => `${v.toFixed(0)} °C`],
      ['tAmbient', 'Ambient', (v) => `${v.toFixed(0)} °C`],
      ['memUsed', 'Memory used', (v) => `${v.toFixed(1)} GiB`],
      ['netLanIn', 'LAN in', (v) => `${v.toFixed(1)} MB/s`],
      ['netVpnIn', 'VPN in', (v) => `${v.toFixed(1)} MB/s`],
    ]
    const lines = fmt.flatMap(([k, label, f]) => (p[k] ? [`${label}: ${f(p[k]!.value)} at ${at(p[k]!.at)}`] : []))
    sections.push({ name: 'Resource peaks (1-minute averages)', lines: lines.length ? lines : ['No history yet.'] })
  }

  if (s.storage) {
    sections.push({
      name: 'Storage',
      lines: volumesView(now).map(
        (v) => `${v.name}: ${fmtSize(v.freeGb)} free of ${v.sizeGb >= 1000 ? fmtSize(v.sizeGb) : `${v.sizeGb.toFixed(0)} GB`}${v.staleSince ? ` ${fmtDuration(now - v.staleSince)} ago, not readable now` : ''}${v.fullInDays !== null ? `, full in ~${v.fullInDays.toFixed(0)} days` : ''}`,
      ),
    })
  }

  if (s.updates) {
    const u = updatesView().updates
    const sec = u.filter((x) => x.security).length
    const bySource = new Map<string, number>()
    for (const x of u) bySource.set(x.source, (bySource.get(x.source) ?? 0) + 1)
    const reboot = rebootRequiredSince()
    sections.push({
      name: 'Pending Updates',
      lines: [
        u.length ? `${u.length} pending (${[...bySource].map(([k, n]) => `${k} ${n}`).join(', ')}), ${sec} Security.` : 'Everything up to date.',
        ...(reboot ? [`Reboot Required for ${fmtDuration(now - reboot)}.`] : []),
      ],
    })
  }

  const date = new Date(now).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' })
  return { kind, title: kind === 'daily' ? `Daily Report · ${date}` : `Weekly Report · week to ${date}`, from, to: now, sections }
}

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

/** Which Reports are due now. Each is sent at most once per local date, and kept due for 6 hours in case Discord is unreachable. */
export function dueReports(now = new Date()): ReportKind[] {
  const r = getSettings().reports
  const [hh, mm] = r.dailyTime.split(':').map(Number)
  const at = new Date(now)
  at.setHours(hh, mm, 0, 0)
  if (now < at || now.getTime() - at.getTime() > 6 * 3_600_000) return []
  const today = now.toLocaleDateString('en-CA')
  const due: ReportKind[] = []
  if (r.daily && kvGet<string>('reports.lastDaily') !== today) due.push('daily')
  if (r.weekly && DAYS[now.getDay()] === r.weeklyDay && kvGet<string>('reports.lastWeekly') !== today) due.push('weekly')
  return due
}

export function markSent(kind: ReportKind, now = new Date()): void {
  kvSet(kind === 'daily' ? 'reports.lastDaily' : 'reports.lastWeekly', now.toLocaleDateString('en-CA'))
}
