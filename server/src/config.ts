import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { RuleInfo, RuleSetting, Settings } from './types.ts'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

function env(name: string, fallback = ''): string {
  return process.env[name]?.trim() || fallback
}

/** Secrets and deployment facts. Only ever read from the environment (.env), never the Dashboard. */
export const ENV = {
  root: ROOT,
  dev: env('SENTINEL_DEV') === '1',
  port: Number(env('SENTINEL_PORT', '5199')),
  dbPath: env('SENTINEL_DB', path.join(ROOT, 'data', 'sentinel.sqlite3')),
  webDist: env('SENTINEL_WEB_DIST', path.join(ROOT, 'web', 'dist')),
  operatorLogin: env('SENTINEL_OPERATOR_LOGIN'),
  dashboardPort: Number(env('SENTINEL_DASHBOARD_PORT', '8445')),
  tailnetName: env('SENTINEL_TAILNET_NAME', 'localhost'),
  discordToken: env('DISCORD_TOKEN'),
  deadmanUrl: env('HEALTHCHECK_URL'),
  netdataUrl: env('NETDATA_URL', 'http://127.0.0.1:19999'),
  lanInterface: env('SENTINEL_LAN_IF', 'eth0'),
  nasHost: env('SENTINEL_NAS_HOST'),
  nasMount: env('SENTINEL_NAS_MOUNT'),
  ramClock: env('SENTINEL_RAM_CLOCK', '3200 MT/s'),
  thistechieHealthz: env('THISTECHIE_HEALTHZ_URL', 'http://127.0.0.1:8787/healthz'),
  downloaderHealthz: env('DOWNLOADER_HEALTHZ_URL', 'http://127.0.0.1:8447/healthz'),
  ipEchoUrl: env('SENTINEL_IP_ECHO_URL', 'https://api.ipify.org'),
}

/**
 * Every Alert Rule Sentinel knows. Thresholds and holds here are the defaults; the
 * Operator's overrides live in Settings.rules. `unit` is null for rules with no threshold.
 */
export const RULES: (RuleInfo & Omit<RuleSetting, 'id' | 'enabled' | 'mention'>)[] = [
  { id: 'cpu_temp', name: 'CPU package temperature', condition: 'above {t} °C', unit: '°C', severity: 'Warning', threshold: 85, holdSeconds: 120 },
  { id: 'cpu_temp_severe', name: 'CPU package temperature, severe', condition: 'above {t} °C', unit: '°C', severity: 'Critical', threshold: 95, holdSeconds: 30 },
  { id: 'nvme_temp', name: 'NVMe temperature', condition: 'above {t} °C', unit: '°C', severity: 'Warning', threshold: 70, holdSeconds: 300 },
  { id: 'ambient_temp', name: 'Ambient temperature (in chassis)', condition: 'above {t} °C', unit: '°C', severity: 'Warning', threshold: 70, holdSeconds: 600 },
  { id: 'fan_stopped', name: 'Fan stopped while hot', condition: '0 rpm while CPU above {t} °C', unit: '°C', severity: 'Critical', threshold: 60, holdSeconds: 60 },
  { id: 'cpu_usage', name: 'CPU usage', condition: 'above {t}%', unit: '%', severity: 'Warning', threshold: 90, holdSeconds: 900 },
  { id: 'mem_available', name: 'Memory available', condition: 'below {t}%', unit: '%', severity: 'Warning', threshold: 10, holdSeconds: 300 },
  { id: 'swap_used', name: 'Swap used', condition: 'above {t}%', unit: '%', severity: 'Warning', threshold: 50, holdSeconds: 600 },
  { id: 'service_down', name: 'Watched Service Down', condition: '{t} failed checks in a row (Critical for Critical Services)', unit: 'checks', severity: 'Warning', threshold: 3, holdSeconds: 0 },
  { id: 'service_degraded', name: 'Watched Service Degraded', condition: 'Degraded, except ThisTechie AI', unit: null, severity: 'Info', threshold: null, holdSeconds: 600 },
  { id: 'vpn_leak', name: 'gluetun IP leak', condition: 'VPN exit IP matches home IP', unit: null, severity: 'Critical', threshold: null, holdSeconds: 0 },
  { id: 'volume_space', name: 'Volume free space', condition: "below the Volume's thresholds", unit: null, severity: 'Warning', threshold: null, holdSeconds: 300 },
  { id: 'fill_forecast', name: 'Fill Forecast', condition: "full within the Volume's forecast days", unit: null, severity: 'Warning', threshold: null, holdSeconds: 0 },
  { id: 'drive_health', name: 'Drive health', condition: 'SMART critical warning or any media error', unit: null, severity: 'Critical', threshold: null, holdSeconds: 0 },
  { id: 'security_updates', name: 'Security updates pending', condition: 'longer than {t} h', unit: 'h', severity: 'Warning', threshold: 24, holdSeconds: 0 },
  { id: 'reboot_required', name: 'Reboot Required', condition: 'longer than {t} days', unit: 'days', severity: 'Warning', threshold: 3, holdSeconds: 0 },
  { id: 'firmware_update', name: 'Firmware update available', condition: 'any', unit: null, severity: 'Info', threshold: null, holdSeconds: 0 },
  { id: 'public_exposure', name: 'Unapproved Public Exposure', condition: 'Funnel publishes something not approved', unit: null, severity: 'Critical', threshold: null, holdSeconds: 0 },
  { id: 'netdata_down', name: 'Netdata unreachable', condition: 'no metrics', unit: null, severity: 'Critical', threshold: null, holdSeconds: 120 },
]

export const RULE_INFO: RuleInfo[] = RULES.map(({ id, name, condition, unit }) => ({ id, name, condition, unit }))

export const DEFAULT_SETTINGS: Settings = {
  rules: RULES.map((r) => ({ id: r.id, enabled: true, severity: r.severity, mention: 'policy', threshold: r.threshold, holdSeconds: r.holdSeconds })),
  mentionPolicy: { Info: false, Warning: false, Critical: true },
  reminderMinutes: 30,
  resolvedMessages: true,
  discord: { guildId: '', alertsChannelId: '', reportsChannelId: '', statusChannelId: '', operatorUserId: '' },
  reports: {
    daily: true,
    dailyTime: '09:00',
    weekly: true,
    weeklyDay: 'Mon',
    sections: { uptime: true, alerts: true, peaks: true, storage: true, updates: true },
  },
  groups: [
    { id: 'network', name: 'Network' },
    { id: 'media', name: 'Media stack' },
    { id: 'servers', name: 'Media servers' },
    { id: 'game', name: 'Game' },
    { id: 'host', name: 'Host services' },
    { id: 'techie', name: 'ThisTechie AI' },
    { id: 'storage', name: 'Storage' },
  ],
  services: {
    tailscale: { group: 'network', critical: false, alerts: 'all' },
    funnel: { group: 'network', critical: false, alerts: 'all' },
    gluetun: { group: 'media', critical: true, alerts: 'all' },
    qbittorrent: { group: 'media', critical: false, alerts: 'all' },
    prowlarr: { group: 'media', critical: false, alerts: 'all' },
    flaresolverr: { group: 'media', critical: false, alerts: 'all' },
    sonarr: { group: 'media', critical: false, alerts: 'all' },
    radarr: { group: 'media', critical: false, alerts: 'all' },
    bazarr: { group: 'media', critical: false, alerts: 'all' },
    seerr: { group: 'media', critical: false, alerts: 'all' },
    deunhealth: { group: 'media', critical: false, alerts: 'all' },
    plex: { group: 'servers', critical: false, alerts: 'all' },
    jellyfin: { group: 'servers', critical: false, alerts: 'all' },
    downloader: { group: 'servers', critical: false, alerts: 'all' },
    amp: { group: 'game', critical: false, alerts: 'all' },
    playit: { group: 'game', critical: false, alerts: 'all' },
    samba: { group: 'host', critical: false, alerts: 'all' },
    netdata: { group: 'host', critical: false, alerts: 'all' },
    smartd: { group: 'host', critical: false, alerts: 'all' },
    thistechie: { group: 'techie', critical: false, alerts: 'down' },
    synology: { group: 'storage', critical: false, alerts: 'all' },
  },
  volumes: {
    '/': { warnPct: 15, warnGb: 50, critPct: 5, critGb: 15, forecast: true, forecastDays: 3 },
    '/boot/efi': { warnPct: 15, warnGb: 0.1, critPct: 5, critGb: 0.05, forecast: false, forecastDays: 3 },
  },
  approvedExposures: ['443/jellyfin', '443/downloader', '8443/'],
  sensors: {
    coretemp_pkg: { label: 'CPU package', visible: true },
    nvme_composite: { label: 'NVMe', visible: true },
    ddv_memory: { label: 'Memory', visible: true },
    ddv_ambient: { label: 'Ambient (in chassis)', visible: true },
    ddv_cpu: { label: 'CPU (Dell)', visible: false },
    ddv_video: { label: 'Video', visible: false },
    ddv_other: { label: 'Unidentified', visible: false },
  },
  intervals: {
    serviceSeconds: 60,
    synologySeconds: 60,
    synologyTimeoutSeconds: 5,
    aptHours: 6,
    otherUpdatesHours: 24,
    funnelMinutes: 5,
    smartHours: 1,
  },
}

/** Deep-merges stored settings over defaults so new defaults appear after upgrades. */
export function mergeSettings(stored: Partial<Settings> | null): Settings {
  const d = structuredClone(DEFAULT_SETTINGS)
  if (!stored) return d
  const rules = d.rules.map((r) => ({ ...r, ...(stored.rules?.find((s) => s.id === r.id) ?? {}) }))
  return {
    ...d,
    ...stored,
    rules,
    mentionPolicy: { ...d.mentionPolicy, ...stored.mentionPolicy },
    discord: { ...d.discord, ...stored.discord },
    reports: { ...d.reports, ...stored.reports, sections: { ...d.reports.sections, ...stored.reports?.sections } },
    groups: stored.groups?.length ? stored.groups : d.groups,
    services: { ...d.services, ...stored.services },
    volumes: { ...d.volumes, ...stored.volumes },
    approvedExposures: stored.approvedExposures ?? d.approvedExposures,
    sensors: { ...d.sensors, ...stored.sensors },
    intervals: { ...d.intervals, ...stored.intervals },
  }
}
