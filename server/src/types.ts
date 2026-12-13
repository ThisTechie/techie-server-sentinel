// Shared between the server and the Dashboard. Type-only: no runtime code here.

export type Status = 'up' | 'degraded' | 'down' | 'unknown'
export type Severity = 'Info' | 'Warning' | 'Critical'
export type ServiceKind = 'systemd' | 'container' | 'tailscale' | 'mount' | 'bot'

export interface WatchedService {
  id: string
  name: string
  kind: ServiceKind
  status: Status
  detail: string
  lastCheck: number | null
  uptime30d: number | null
  critical: boolean
  feeds?: string
  /** 48 half-hour slots covering the last 24 h, oldest first. */
  timeline: Status[]
}

export interface ServiceGroup {
  id: string
  name: string
  members: string[]
}

export interface Alert {
  id: number
  rule: string
  ruleName: string
  severity: Severity
  subject: string
  value: string
  startedAt: number
  resolvedAt: number | null
  acknowledged: boolean
}

export interface Snooze {
  rule: string
  ruleName: string
  until: number
}

export interface Volume {
  mount: string
  device: string
  sizeGb: number
  usedGb: number
  freeGb: number
  warnPct: number
  critPct: number
  warnGb: number
  critGb: number
  fullInDays: number | null
}

/** How the Operator can apply an update by hand. Sentinel only shows these; it never runs them (ADR-0003). */
export interface HowTo {
  /** Shell commands to run in order. Empty when there is no standard command. */
  commands: string[]
  notes: string[]
}

export interface PendingUpdate {
  source: string
  name: string
  from: string
  to: string
  security?: boolean
  /** Firmware: fwupd device id. */
  deviceId?: string
  /** Containers started by Docker Compose. `dependents` share this container's network and must be recreated with it. */
  compose?: { dir: string; service: string; dependents: string[] }
  /** Tailscale and Netdata: how the package was installed. */
  installedBy?: 'apt' | 'netdata-updater' | 'tailscale-update' | 'unknown'
  howTo?: HowTo
}

export interface UpdateSourceState {
  id: string
  name: string
  lastChecked: number | null
  error: string | null
  /** Applies every pending update from this source at once, when there is more than one. */
  howToAll: HowTo | null
}

export interface HostInfo {
  hostname: string
  tailnetName: string
  model: string
  cpu: string
  ram: string
  ramClock: string
  kernel: string
  os: string
  bootedAt: number
}

export interface Container {
  name: string
  cpu: number
  memMb: number
  restarts1h: number
}

export interface Smart {
  model: string
  health: string
  wearPct: number | null
  sparePct: number | null
  mediaErrors: number | null
  powerOnHours: number | null
  unsafeShutdowns: number | null
}

export interface Exposure {
  address: string
  serves: string
  approved: boolean
}

export interface SensorInfo {
  id: string
  source: string
  label: string
  visible: boolean
  value: number | null
}

export interface Snapshot {
  generatedAt: number
  services: WatchedService[]
  groups: ServiceGroup[]
  alerts: Alert[]
  snoozes: Snooze[]
  volumes: Volume[]
  updates: PendingUpdate[]
  updateSources: UpdateSourceState[]
  rebootRequiredSince: number | null
  host: HostInfo
  containers: Container[]
  smart: Smart
  exposures: Exposure[]
  sensors: SensorInfo[]
  netdataOk: boolean
  discord: { connected: boolean; guildName: string | null }
}

/** One live sample, sent every second. Rates in MB/s, memory in GiB, temperatures in °C. */
export interface LiveSample {
  t: number
  cpu: number
  threads: number[]
  clocks: number[]
  psiCpu: number
  memUsed: number
  memCached: number
  memAvail: number
  swap: number
  psiMem: number
  tPkg: number | null
  tCores: (number | null)[]
  tNvme: number | null
  tMem: number | null
  tAmbient: number | null
  fanRpm: number | null
  fanPwm: number | null
  diskRead: number
  diskWrite: number
  iops: number
  netLanIn: number
  netLanOut: number
  netTsIn: number
  netTsOut: number
  netVpnIn: number
  netVpnOut: number
  load: [number, number, number]
}

export type HistoryRange = '15m' | '1h' | '6h' | '24h' | '7d'

/** Column-oriented history: `t` in unix seconds plus one array per series key. */
export interface History {
  t: number[]
  series: Record<string, (number | null)[]>
}

export type MentionChoice = 'policy' | 'always' | 'never'

export interface RuleSetting {
  id: string
  enabled: boolean
  severity: Severity
  mention: MentionChoice
  threshold: number | null
  holdSeconds: number
}

/** Static description of a rule, used to label its settings. */
export interface RuleInfo {
  id: string
  name: string
  condition: string
  unit: string | null
}

export interface ServiceSetting {
  group: string
  critical: boolean
  alerts: 'all' | 'down' | 'none'
}

export interface VolumeSetting {
  warnPct: number
  warnGb: number
  critPct: number
  critGb: number
  forecast: boolean
  forecastDays: number
}

export interface Settings {
  rules: RuleSetting[]
  mentionPolicy: Record<Severity, boolean>
  reminderMinutes: number
  resolvedMessages: boolean
  discord: {
    guildId: string
    alertsChannelId: string
    reportsChannelId: string
    statusChannelId: string
    operatorUserId: string
  }
  reports: {
    daily: boolean
    dailyTime: string
    weekly: boolean
    weeklyDay: 'Mon' | 'Tue' | 'Wed' | 'Thu' | 'Fri' | 'Sat' | 'Sun'
    sections: Record<ReportSection, boolean>
  }
  groups: { id: string; name: string }[]
  services: Record<string, ServiceSetting>
  volumes: Record<string, VolumeSetting>
  approvedExposures: string[]
  sensors: Record<string, { label: string; visible: boolean }>
  intervals: {
    serviceSeconds: number
    synologySeconds: number
    synologyTimeoutSeconds: number
    aptHours: number
    otherUpdatesHours: number
    funnelMinutes: number
    smartHours: number
  }
}

export type ReportSection = 'uptime' | 'alerts' | 'peaks' | 'storage' | 'updates'

export interface SettingsPayload {
  settings: Settings
  rules: RuleInfo[]
  discordChannels: { id: string; name: string }[]
  discordGuilds: { id: string; name: string }[]
  access: { address: string; login: string; botTokenSet: boolean; deadmanSet: boolean; deadmanLastPing: number | null }
}
