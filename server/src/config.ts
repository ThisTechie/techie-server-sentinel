import { isIPv4 } from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { RuleInfo, RuleSetting, Settings } from './types.ts'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

function env(name: string, fallback = ''): string {
  return process.env[name]?.trim() || fallback
}

function portRange(v: string): [number, number] {
  const [from, to = from] = v.split('-').map(Number)
  if (!(from > 0 && to >= from && to < 65536 && to - from < 100)) throw new Error(`SENTINEL_MINECRAFT_PORTS is not a port range: ${v}`)
  return [from, to]
}

function mac(name: string): string {
  const v = env(name)
  if (v && !/^[0-9a-f]{2}([:-][0-9a-f]{2}){5}$/i.test(v)) throw new Error(`${name} is not a MAC address: ${v}`)
  return v
}

function ipv4(name: string): string {
  const v = env(name)
  if (v && !isIPv4(v)) throw new Error(`${name} is not an IPv4 address: ${v}`)
  return v
}

/** Secrets and deployment facts. Only ever read from the environment (.env), never the Dashboard. */
export const ENV = {
  root: ROOT,
  dev: env('SENTINEL_DEV') === '1',
  port: Number(env('SENTINEL_PORT', '5199')),
  /** Listen here instead of on the port, so that only this user and root can connect (ADR-0008). */
  socket: env('SENTINEL_DEV') === '1' ? '' : env('SENTINEL_SOCKET'),
  dbPath: env('SENTINEL_DB', path.join(ROOT, 'data', 'sentinel.sqlite3')),
  /** Where the Android app's new versions are put (spec §21). */
  appDir: env('SENTINEL_APP_DIR', path.join(ROOT, 'data', 'app')),
  webDist: env('SENTINEL_WEB_DIST', path.join(ROOT, 'web', 'dist')),
  operatorLogin: env('SENTINEL_OPERATOR_LOGIN'),
  dashboardPort: Number(env('SENTINEL_DASHBOARD_PORT', '8445')),
  tailnetName: env('SENTINEL_TAILNET_NAME', 'localhost'),
  discordToken: env('DISCORD_TOKEN'),
  deadmanUrl: env('HEALTHCHECK_URL'),
  /** Firebase, for messages to the Operator's phones (ADR-0010): the key file Sentinel signs in with, and the app's google-services.json. */
  fcmServiceAccount: env('SENTINEL_FCM_SERVICE_ACCOUNT'),
  fcmClient: env('SENTINEL_FCM_CLIENT'),
  /** Shared with the Gate, which lets paired phones in without the tailnet (ADR-0011). Empty: off. */
  gateDir: env('SENTINEL_GATE_DIR').replace(/\/+$/, ''),
  netdataUrl: env('NETDATA_URL', 'http://127.0.0.1:19999'),
  lanInterface: env('SENTINEL_LAN_IF', 'eth0'),
  /** The Home PC: its Tailscale device name, and its network card's address. Both are needed (ADR-0009). */
  homePcName: env('SENTINEL_HOME_PC_NAME'),
  homePcMac: mac('SENTINEL_HOME_PC_MAC'),
  /** The Samsung TV whose app Sentinel can update (ADR-0012), and where its packages and certificate are kept. */
  tvHost: ipv4('SENTINEL_TV_HOST'),
  tvDir: env('SENTINEL_TV_DIR', path.join(ROOT, 'data', 'tv-app')),
  nasHost: env('SENTINEL_NAS_HOST'),
  nasMount: env('SENTINEL_NAS_MOUNT'),
  ramClock: env('SENTINEL_RAM_CLOCK', '3200 MT/s'),
  thistechieHealthz: env('THISTECHIE_HEALTHZ_URL', 'http://127.0.0.1:8787/healthz'),
  downloaderHealthz: env('DOWNLOADER_HEALTHZ_URL', 'http://127.0.0.1:8447/healthz'),
  // Media requests (spec §16). Each app is read only when its credentials are set.
  seerrUrl: env('SEERR_URL', 'http://127.0.0.1:5055'),
  seerrKey: env('SEERR_API_KEY'),
  radarrUrl: env('RADARR_URL', 'http://127.0.0.1:7878'),
  radarrKey: env('RADARR_API_KEY'),
  sonarrUrl: env('SONARR_URL', 'http://127.0.0.1:8989'),
  sonarrKey: env('SONARR_API_KEY'),
  qbitUrl: env('QBITTORRENT_URL', 'http://127.0.0.1:18080'),
  qbitUser: env('QBITTORRENT_USER'),
  qbitPassword: env('QBITTORRENT_PASSWORD'),
  jellyfinUrl: env('JELLYFIN_URL', 'http://127.0.0.1:8096'),
  jellyfinKey: env('JELLYFIN_API_KEY'),
  /** Plex has no token that may only look, so this is used for its list of sessions and nothing else. */
  plexUrl: env('PLEX_URL', 'http://127.0.0.1:32400'),
  plexToken: env('PLEX_TOKEN'),
  /** AMP's panel, and an account that may only view its instances. */
  ampUrl: env('AMP_URL', 'http://127.0.0.1:8080').replace(/\/+$/, ''),
  ampUser: env('AMP_USER'),
  ampPassword: env('AMP_PASSWORD'),
  /** Without an AMP account: the ports to look for Minecraft servers on, first and last. */
  minecraftPorts: portRange(env('SENTINEL_MINECRAFT_PORTS', '25565-25580')),
  /** Where Linux describes running processes. Only tests change it. */
  procDir: env('SENTINEL_PROC_DIR', '/proc'),
  /** Shared with the server-backup service, which runs as root (ADR-0007). */
  backupDir: env('SENTINEL_BACKUP_DIR', '/var/lib/server-backup'),
  stagingDir: env('SENTINEL_STAGING_DIR', '/opt/servarr/downloads'),
  // Addresses the Operator's browser can open, for links.
  jellyfinLink: env('JELLYFIN_LINK', `https://${env('SENTINEL_TAILNET_NAME', 'localhost')}/jellyfin`).replace(/\/+$/, ''),
  seerrLink: env('SEERR_LINK', `http://${env('SENTINEL_TAILNET_NAME', 'localhost')}:5055`),
  radarrLink: env('RADARR_LINK', `http://${env('SENTINEL_TAILNET_NAME', 'localhost')}:7878`),
  sonarrLink: env('SONARR_LINK', `http://${env('SENTINEL_TAILNET_NAME', 'localhost')}:8989`),
  /** Asked for the Host's public address, because the Host's own DNS gives the tailnet one. */
  publicDns: env('SENTINEL_PUBLIC_DNS', '1.1.1.1'),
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
  { id: 'service_down', name: 'Watched Service Down', condition: '{t} failed checks in a row, or the time set for the service (Critical for Critical Services)', unit: 'checks', severity: 'Warning', threshold: 3, holdSeconds: 0 },
  { id: 'service_degraded', name: 'Watched Service Degraded', condition: 'Degraded, except ThisTechie AI', unit: null, severity: 'Info', threshold: null, holdSeconds: 600 },
  { id: 'service_unknown', name: 'Watched Service Unknown', condition: 'cannot be checked, unless something it depends on is Down', unit: null, severity: 'Warning', threshold: null, holdSeconds: 600 },
  { id: 'vpn_leak', name: 'gluetun IP leak', condition: 'VPN exit IP matches home IP', unit: null, severity: 'Critical', threshold: null, holdSeconds: 0 },
  { id: 'volume_space', name: 'Free space', condition: 'below the thresholds set under Storage', unit: null, severity: 'Warning', threshold: null, holdSeconds: 300 },
  { id: 'fill_forecast', name: 'Fill Forecast', condition: 'full within the days set under Storage', unit: null, severity: 'Warning', threshold: null, holdSeconds: 0 },
  { id: 'drive_health', name: 'Drive health', condition: 'SMART critical warning or any media error', unit: null, severity: 'Critical', threshold: null, holdSeconds: 0 },
  { id: 'backup', name: 'Backup overdue or damaged', condition: 'no good backup within the time its schedule allows, or a failed check', unit: null, severity: 'Warning', threshold: null, holdSeconds: 0 },
  { id: 'security_updates', name: 'Security updates pending', condition: 'longer than {t} h', unit: 'h', severity: 'Warning', threshold: 24, holdSeconds: 0 },
  { id: 'reboot_required', name: 'Reboot Required', condition: 'longer than {t} days', unit: 'days', severity: 'Warning', threshold: 3, holdSeconds: 0 },
  { id: 'firmware_update', name: 'Firmware update available', condition: 'any', unit: null, severity: 'Info', threshold: null, holdSeconds: 0 },
  { id: 'public_exposure', name: 'Unapproved Public Exposure', condition: 'Funnel publishes something not approved', unit: null, severity: 'Critical', threshold: null, holdSeconds: 0 },
  { id: 'phone_paired', name: 'Phone paired', condition: 'a phone can now be used without Tailscale, in the last 10 min', unit: null, severity: 'Warning', threshold: null, holdSeconds: 0 },
  { id: 'netdata_down', name: 'Netdata unreachable', condition: 'no metrics', unit: null, severity: 'Critical', threshold: null, holdSeconds: 120 },
  { id: 'request_failed', name: 'Request Failed', condition: 'Seerr could not hand it to Radarr or Sonarr', unit: null, severity: 'Warning', threshold: null, holdSeconds: 0 },
  { id: 'request_stalled', name: 'Request Stalled', condition: 'released, but nothing in qBittorrent after {t} h', unit: 'h', severity: 'Warning', threshold: 6, holdSeconds: 0 },
  { id: 'request_no_progress', name: 'Request Blocked: no progress', condition: 'a download has not advanced for {t} h', unit: 'h', severity: 'Warning', threshold: 12, holdSeconds: 0 },
  { id: 'request_download_error', name: 'Request Blocked: download error', condition: 'qBittorrent reports an error for {t} min', unit: 'min', severity: 'Warning', threshold: 10, holdSeconds: 0 },
  { id: 'request_transfer', name: 'Request Blocked: transfer', condition: 'cannot be copied to the Synology for {t} min', unit: 'min', severity: 'Warning', threshold: 30, holdSeconds: 0 },
  { id: 'request_not_in_jellyfin', name: 'Request Blocked: not in Jellyfin', condition: 'on the Synology but not in Jellyfin after {t} h', unit: 'h', severity: 'Warning', threshold: 2, holdSeconds: 0 },
]

export const RULE_INFO: RuleInfo[] = RULES.map(({ id, name, condition, unit }) => ({ id, name, condition, unit }))

export const DEFAULT_SETTINGS: Settings = {
  rules: RULES.map((r) => ({ id: r.id, enabled: true, severity: r.severity, mention: 'policy', threshold: r.threshold, holdSeconds: r.holdSeconds })),
  mentionPolicy: { Info: false, Warning: false, Critical: true },
  reminderMinutes: 30,
  resolvedMessages: true,
  discord: { guildId: '', alertsChannelId: '', reportsChannelId: '', statusChannelId: '', operatorUserId: '', requestsChannelId: '', mediaBoardChannelId: '' },
  presence: 'media',
  media: { approvals: true, messages: true, heavyPct: 25, tooBigPct: 75, requesters: {} },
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
    'jellyfin-public': { group: 'network', critical: false, alerts: 'all' },
    'seerr-public': { group: 'network', critical: false, alerts: 'all' },
    'downloader-public': { group: 'network', critical: false, alerts: 'all' },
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
    // It recovers by itself from short breaks in the Synology's connection.
    'downloader-library': { group: 'servers', critical: false, alerts: 'all', alertAfterMinutes: 10 },
    amp: { group: 'game', critical: false, alerts: 'all' },
    playit: { group: 'game', critical: false, alerts: 'all' },
    docker: { group: 'host', critical: true, alerts: 'all' },
    'amp-isolation': { group: 'host', critical: false, alerts: 'all' },
    samba: { group: 'host', critical: false, alerts: 'all' },
    netdata: { group: 'host', critical: false, alerts: 'all' },
    smartd: { group: 'host', critical: false, alerts: 'all' },
    thistechie: { group: 'techie', critical: false, alerts: 'down' },
    synology: { group: 'storage', critical: false, alerts: 'all' },
  },
  volumes: {
    '/': { warnPct: 15, warnGb: 50, critPct: 5, critGb: 15, forecast: true, forecastDays: 3 },
    '/boot/efi': { warnPct: 15, warnGb: 0.1, critPct: 5, critGb: 0.05, forecast: false, forecastDays: 3 },
    synology: { warnPct: 10, warnGb: 500, critPct: 3, critGb: 150, forecast: true, forecastDays: 14 },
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
    publicSeconds: 120,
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
    media: { ...d.media, ...stored.media },
    reports: { ...d.reports, ...stored.reports, sections: { ...d.reports.sections, ...stored.reports?.sections } },
    groups: stored.groups?.length ? stored.groups : d.groups,
    services: { ...d.services, ...stored.services },
    volumes: { ...d.volumes, ...stored.volumes },
    approvedExposures: stored.approvedExposures ?? d.approvedExposures,
    sensors: { ...d.sensors, ...stored.sensors },
    intervals: { ...d.intervals, ...stored.intervals },
  }
}
