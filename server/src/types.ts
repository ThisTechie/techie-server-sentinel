// Shared between the server and the Dashboard. Type-only: no runtime code here.

export type Status = 'up' | 'degraded' | 'down' | 'unknown'
export type Severity = 'Info' | 'Warning' | 'Critical'
export type ServiceKind = 'systemd' | 'container' | 'tailscale' | 'mount' | 'bot' | 'public'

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
  subjectKey: string
  value: string
  startedAt: number
  resolvedAt: number | null
  acknowledged: boolean
}

export interface Snooze {
  rule: string
  ruleName: string
  /** The one subject it covers, or null for the whole rule. */
  subject: { key: string; name: string } | null
  until: number
}

/** A Volume, or the Network Mount, whose free space is watched in the same way. */
export interface Volume {
  /** Where it is mounted, or `synology` for the Network Mount. */
  mount: string
  name: string
  device: string
  sizeGb: number
  usedGb: number
  freeGb: number
  warnPct: number
  critPct: number
  warnGb: number
  critGb: number
  fullInDays: number | null
  /** Set while the free space is unknown: when these figures were last read. */
  staleSince: number | null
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
  /** Containers: `to` is another tag, so the Compose file has to be edited. */
  newTag?: boolean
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

/** A running container, or an app that runs without one. */
export interface Container {
  name: string
  /** Share of the whole CPU, in %. */
  cpu: number
  memMb: number
  /** Null for an app, which is not a container. */
  restarts1h: number | null
}

export interface Smart {
  model: string
  health: string
  wearPct: number | null
  sparePct: number | null
  /** Counted since Sentinel began watching the drive. */
  mediaErrors: number
  lastMediaErrorAt: number | null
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

export interface UsageCount {
  count: number
  /** Can be fewer than the count: Minecraft servers may hide names, and one person can have two streams. */
  names: string[]
}

/** Who is using the Host. Null means it could not be read. */
export interface Usage {
  /** Game servers with someone on. */
  servers: ({ name: string } & UsageCount)[] | null
  /** False when Sentinel has no AMP account, so it can only ask Minecraft servers. */
  amp: boolean
  /** People watching Jellyfin. */
  viewers: UsageCount | null
  /** People watching Plex. Missing when Sentinel has no Plex token. */
  plex?: UsageCount | null
  checkedAt: number | null
}

export type HomePcCondition = 'awake' | 'asleep' | 'unknown'

export interface HomePcWake {
  startedAt: number
  endedAt: number | null
  /** Null while it is under way. `sent` means the Home PC already looked Awake, so the effect is unknown. */
  result: 'awake' | 'sent' | 'no-sign' | 'failed' | null
  message: string
}

export interface HomePc {
  name: string
  /** `asleep` covers being shut down too: they look the same from here. */
  condition: HomePcCondition
  /** The Wake under way, or one that ended recently. */
  wake: HomePcWake | null
}

export type TvAppInterval = 'daily' | 'weekly' | 'biweekly' | 'monthly'

export interface TvAppInstall {
  version: string
  startedAt: number
  endedAt: number | null
  /** Null while it is under way, and when it ended without the TV saying which version it has. */
  ok: boolean | null
  message: string
}

/** The app Sentinel can update on the Operator's TV (docs/spec.md §22). */
export interface TvAppView {
  name: string
  interval: TvAppInterval
  /** The last check that worked. `error` says why a later one did not. */
  checkedAt: number | null
  error: string | null
  /** As last seen, because the TV is often off. `version` is null when the app was not on it. */
  installed: { version: string | null; at: number } | null
  latest: { version: string; publishedAt: number; notes: string } | null
  /** The version that can be installed now. */
  offered: string | null
  /** The latest version, when the Operator skipped it. */
  skipped: string | null
  /** The install under way, or the last one since Sentinel started. */
  install: TvAppInstall | null
}

export interface Snapshot {
  generatedAt: number
  usage: Usage
  /** Set only while a Backup is running. */
  backupRunning: { step: string | null; percent: number | null } | null
  services: WatchedService[]
  groups: ServiceGroup[]
  alerts: Alert[]
  snoozes: Snooze[]
  /** Set while Alert messages are held back for planned work. */
  maintenance: { startedAt: number; until: number } | null
  /** Null when none is set up. */
  homePc: HomePc | null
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
  recent: Recent
  /** When the oldest hourly metrics are from. */
  historyFrom: number | null
  discord: { connected: boolean; guildName: string | null }
  /** The version of the Android app on offer, whatever the phones have. */
  app: AppRelease | null
  /** Null when no TV is set up. */
  tvApp: TvAppView | null
}

export interface AppRelease {
  versionCode: number
  versionName: string
  sha256: string
  size: number
  notes: string
}

/** One live sample, sent every second. Rates in MB/s, memory in GiB, temperatures in °C. */
export interface LiveSample {
  t: number
  cpu: number
  threads: number[]
  clocks: number[]
  psiCpu: number
  /** Shares of the whole CPU, in %. Null while the app is not running. */
  cpuJellyfin: number | null
  cpuPlex: number | null
  cpuTailscale: number | null
  /** People watching Jellyfin. Null when it could not be read. */
  viewers: number | null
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

/** The last 15 minutes of the main metrics, for the app. */
export interface Recent {
  /** Seconds that each point is the average of. The newest is the latest sample instead. */
  step: number
  /** When the last step ends, in unix seconds. */
  until: number
  /** When this was read, in unix seconds. */
  at: number
  /** GiB. */
  memTotal: number
  /** Oldest first, and null where nothing was read. */
  series: Record<'cpu' | 'memUsed' | 'memCached' | 'netLanIn' | 'netVpnIn' | 'netTsOut' | 'tPkg' | 'tNvme' | 'tMem' | 'tAmbient', (number | null)[]>
  /** Null when Netdata cannot be reached. */
  now: { load: [number, number, number]; clock: number; fanRpm: number | null; fanPwm: number | null } | null
}

export type HistoryRange = '15m' | '1h' | '6h' | '24h' | '7d' | '30d' | '90d' | '1y' | 'all'

/** Column-oriented history: `t` in unix seconds plus one array per series key. */
export interface History {
  t: number[]
  series: Record<string, (number | null)[]>
  /** Over 7 days: the highest one-minute average within each point, or the lowest where low is what matters. */
  peaks?: Record<string, (number | null)[]>
}

/** Every metric over the last 15 minutes, in the same steps as `Recent`. */
export interface LiveMetrics extends History {
  step: number
  until: number
  at: number
}

/** All that the app's Metrics page shows. The steps are there only for `15m`. */
export interface MetricsView extends History, Partial<Pick<LiveMetrics, 'step' | 'until' | 'at'>> {
  /** GiB. */
  memTotal: number
  /** Where the CPU temperature Alert Rules begin, in °C. */
  limits: { warn: number | null; crit: number | null }
  /** When the oldest hourly metrics are from. */
  historyFrom: number | null
  space: SpaceHistory
  smart: Smart
  containers: Container[]
}

/** Free space in GB. Ranges under a day show the last 24 hours. */
export interface SpaceHistory {
  t: number[]
  spaces: { mount: string; name: string; free: (number | null)[]; sizeGb: number; warnGb: number; critGb: number }[]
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
  /** How long it must have been Down before its Alert. Without it, the rule's number of failed checks. */
  alertAfterMinutes?: number | null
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
    requestsChannelId: string
    /** The Media Board's channel, in any Guild Sentinel is in. Empty turns the board off. */
    mediaBoardChannelId: string
  }
  /** Which services the bot's Discord presence follows. */
  presence: PresenceScope
  media: MediaSettings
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
    publicSeconds: number
    aptHours: number
    otherUpdatesHours: number
    funnelMinutes: number
    smartHours: number
  }
}

export type PresenceScope = 'media' | 'all' | 'off'

export type ReportSection = 'uptime' | 'alerts' | 'peaks' | 'storage' | 'updates'

export interface SettingsPayload {
  settings: Settings
  /** Sent back when saving, so that a change made elsewhere in the meantime is not overwritten. */
  revision: string
  rules: RuleInfo[]
  discordChannels: { id: string; name: string }[]
  discordGuilds: { id: string; name: string; channels: { id: string; name: string; canPost: boolean }[] }[]
  mediaConfigured: boolean
  access: { address: string; login: string; botTokenSet: boolean; deadmanSet: boolean; deadmanLastPing: number | null; /** Where the Gate is published, if there is one: shown for approval before Funnel does so. */ gate: string | null }
}

// ---------- media requests (docs/spec.md §16) ----------

export type MediaKind = 'movie' | 'tv'
export type MediaStage = 'pending' | 'approved' | 'waiting' | 'queued' | 'downloading' | 'transferring' | 'ready' | 'denied' | 'removed'
export type MediaQuality = '1080p' | '4k' | 'any'
export type SizeRating = 'Light' | 'Heavy' | 'Too big'

export interface MediaSettings {
  /** Post new Requests to the requests channel. */
  approvals: boolean
  /** Send Request Trackers and Ready Notices. */
  messages: boolean
  /** Share of free space above which a Request is Heavy, and Too big. */
  heavyPct: number
  tooBigPct: number
  /** Seerr user id to Discord user id. */
  requesters: Record<string, string>
}

export interface SizeSummary {
  headline: string
  /** For example "about 385 GB in 1080p, 320 GB free". Null when the length is unknown. */
  detail: string | null
  rating: SizeRating | null
  /** Button labels, such as "385 GB". */
  gb1080: string | null
  gb4k: string | null
  /** Qualities that need the Operator to confirm. */
  confirm: MediaQuality[]
}

export interface MediaProblem {
  rule: string
  name: string
  detail: string
  since: number
}

export interface MediaRequestView {
  id: number
  type: MediaKind
  title: string
  year: string | null
  poster: string | null
  seasons: number[]
  requester: string
  createdAt: number
  stage: MediaStage
  stageLabel: string
  progress: number | null
  /** Shows only: how many episodes are in Jellyfin, and how many have aired. */
  episodes: { have: number; aired: number; total: number } | null
  size: SizeSummary | null
  missingProfiles: MediaQuality[]
  problems: MediaProblem[]
  links: { name: string; url: string }[]
}

export interface TorrentView {
  hash: string
  name: string
  progress: number
  downBps: number
  upBps: number
  etaSeconds: number | null
  sizeBytes: number
  state: string
  bad: boolean
  request: { id: number; title: string; requester: string } | null
}

export interface MediaSource {
  id: 'seerr' | 'radarr' | 'sonarr' | 'qbittorrent' | 'jellyfin'
  name: string
  configured: boolean
  error: string | null
}

export interface MediaView {
  configured: boolean
  polledAt: number | null
  sources: MediaSource[]
  freeBytes: number | null
  pending: MediaRequestView[]
  problems: MediaRequestView[]
  inProgress: MediaRequestView[]
  torrents: TorrentView[]
}

export interface MediaRequester {
  id: number
  name: string
  discordId: string
  /** Null until Sentinel has tried to message them. */
  reachable: boolean | null
}

// ---------- phones (spec §19) ----------

/** What the app needs in order to be sent messages through Firebase. None of it is secret. */
export interface PhoneClient {
  projectId: string
  senderId: string
  appId: string
  apiKey: string
}

export interface PhonesView {
  /** False until both Firebase files are set up on the Host. */
  configured: boolean
  client: PhoneClient | null
  phones: { id: string; name: string; addedAt: number; lastSentAt: number | null }[]
  /** Since when an Alert message has been waiting for Firebase to take it. */
  waitingSince: number | null
  remote: RemoteView
}

/** Phones that may be used without the tailnet (spec §20). */
export interface RemoteView {
  /** Where the Gate is, or null if there is none. */
  address: string | null
  phones: { id: string; name: string; addedAt: number; lastUsedAt: number | null }[]
}

// ---------- backups (spec §17) ----------

export type BackupSchedule = '6h' | '12h' | 'daily' | 'twice-weekly' | 'weekly'

export interface BackupSettings {
  schedule: BackupSchedule
  time: string
  /** The night a weekly backup belongs to. */
  weekday: 'Mon' | 'Tue' | 'Wed' | 'Thu' | 'Fri' | 'Sat' | 'Sun'
  smartDelay: boolean
  /** Null waits without a limit. */
  maxDelayHours: number | null
  pausedUntil: number | null
}

/** What the server-backup service publishes. Times are in milliseconds. */
export interface BackupStatus {
  version: 1
  updatedAt: number
  phase: 'idle' | 'waiting' | 'running'
  step: string | null
  percent: number | null
  runStartedAt: number | null
  settings: BackupSettings
  paused: boolean
  nextDue: number
  overdueAt: number
  waitingSince: number | null
  /** Null while waiting without a limit. */
  waitUntil: number | null
  lastSuccess: { startedAt: number; finishedAt: number; addedBytes: number; totalBytes: number; files: number; databases: number; warnings: string[]; warningCount: number } | null
  lastError: { at: number; message: string } | null
  damage: string | null
  activity: { players: number | null; streams: number | null; at: number } | null
}

export interface BackupView {
  installed: boolean
  settings: BackupSettings
  status: BackupStatus | null
  runRequested: boolean
}
