import type { HowTo, PendingUpdate } from './types.ts'

/**
 * Builds the commands the Operator can run to apply a Pending Update. Display only: Sentinel
 * never runs them (ADR-0003). Every value placed in a command must match a strict pattern, so
 * an odd package, device or container name can never produce a surprising shell command.
 */

const SAFE = {
  apt: /^[a-z0-9][a-z0-9+.-]*(:[a-z0-9-]+)?$/,
  snap: /^[a-z0-9][a-z0-9-]*$/,
  service: /^[A-Za-z0-9][A-Za-z0-9_.-]*$/,
  dir: /^\/[A-Za-z0-9._/-]+$/,
  device: /^[0-9a-f]{40}$/,
  tag: /^[\w][\w.-]{0,127}$/,
}

const UNSAFE: HowTo = { commands: [], notes: ['The name contains unusual characters, so Sentinel will not build a command from it.'] }
const APT_UPDATE = 'sudo apt update'
const UNATTENDED = 'unattended-upgrades normally installs apt security updates by itself within a day.'

const TAILSCALE_NOTE = 'Upgrading restarts tailscaled, which briefly drops this Dashboard, SSH over Tailscale and any Funnel addresses. Run it from a local terminal or a session that can survive a short disconnect.'
const NETDATA_NOTE = 'Live metrics pause while Netdata restarts. The Netdata unreachable Alert waits 2 minutes, so it should not fire.'

function apt(names: string[], ups: PendingUpdate[]): HowTo {
  if (!names.every((n) => SAFE.apt.test(n))) return UNSAFE
  const notes: string[] = []
  if (ups.some((u) => u.from === '(new)')) notes.push('Some of these are new packages pulled in as dependencies; `full-upgrade` installs them.')
  if (ups.some((u) => u.security)) notes.push(UNATTENDED)
  return { commands: [APT_UPDATE, `sudo apt install --only-upgrade ${names.join(' ')}`], notes }
}

function firmware(u: PendingUpdate): HowTo {
  if (!u.deviceId) return { commands: ['sudo fwupdmgr refresh', 'sudo fwupdmgr update'], notes: ['Finishes on the next reboot.'] }
  if (!SAFE.device.test(u.deviceId)) return UNSAFE
  return {
    commands: ['sudo fwupdmgr refresh', `sudo fwupdmgr update ${u.deviceId}`],
    notes: ['fwupd asks before it starts. The update is applied during the next reboot, so plan for a restart.'],
  }
}

function snap(names: string[]): HowTo {
  if (!names.every((n) => SAFE.snap.test(n))) return UNSAFE
  return { commands: [`sudo snap refresh ${names.join(' ')}`], notes: ['Optional: snapd refreshes snaps by itself several times a day.'] }
}

/** One `cd && pull && up` line per Compose project. Containers outside Compose get a note instead. */
function containers(ups: PendingUpdate[]): HowTo {
  const byDir = new Map<string, Set<string>>()
  const pullOnly = new Map<string, Set<string>>()
  const notes: string[] = []
  for (const u of ups) {
    if (!u.compose) {
      notes.push(`${u.name} was not started by Docker Compose, so Sentinel does not know how it was created. Update it the way it was installed (for example its own panel or updater).`)
      continue
    }
    const { dir, service, dependents } = u.compose
    if (!SAFE.dir.test(dir) || ![service, ...dependents].every((s) => SAFE.service.test(s))) return UNSAFE
    if (u.newTag) {
      if (!SAFE.tag.test(u.from) || !SAFE.tag.test(u.to)) return UNSAFE
      notes.push(`First change ${service}'s image tag from \`${u.from}\` to \`${u.to}\` in the Compose file in \`${dir}\`, or the command changes nothing. Read its release notes too, above all when the first number changes.`)
    }
    if (!byDir.has(dir)) {
      byDir.set(dir, new Set())
      pullOnly.set(dir, new Set())
    }
    pullOnly.get(dir)!.add(service)
    byDir.get(dir)!.add(service)
    for (const d of dependents) byDir.get(dir)!.add(d)
    if (dependents.length) notes.push(`${service} carries the network for ${dependents.join(', ')}. They are recreated together, and lose their connection for a few seconds.`)
  }
  const commands = [...byDir].map(([dir, up]) => `cd ${dir} && docker compose pull ${[...pullOnly.get(dir)!].join(' ')} && docker compose up -d ${[...up].join(' ')}`)
  if (commands.length) notes.push('No sudo needed: your user is in the docker group. Old images can be removed afterwards with `docker image prune`.')
  return { commands, notes }
}

function tailscale(u: PendingUpdate): HowTo {
  if (u.installedBy === 'apt') return { commands: [APT_UPDATE, 'sudo apt install --only-upgrade tailscale'], notes: [TAILSCALE_NOTE] }
  return { commands: ['sudo tailscale update'], notes: [TAILSCALE_NOTE] }
}

function netdata(u: PendingUpdate): HowTo {
  if (u.installedBy === 'apt') return { commands: [APT_UPDATE, 'sudo apt install --only-upgrade netdata'], notes: [NETDATA_NOTE] }
  if (u.installedBy === 'netdata-updater') return { commands: ['sudo /opt/netdata/usr/libexec/netdata/netdata-updater.sh'], notes: [NETDATA_NOTE] }
  return { commands: [], notes: ["Sentinel could not tell how Netdata was installed. See Netdata's update guide.", NETDATA_NOTE] }
}

export function howToFor(u: PendingUpdate): HowTo {
  switch (u.source) {
    case 'apt':
      return apt([u.name], [u])
    case 'firmware':
      return firmware(u)
    case 'snap':
      return snap([u.name])
    case 'container':
      return containers([u])
    case 'tailscale':
      return tailscale(u)
    case 'netdata':
      return netdata(u)
    default:
      return { commands: [], notes: ['No standard command is known for this source.'] }
  }
}

/** A single set of commands applying every pending update from one source, or null when that adds nothing. */
export function howToAll(source: string, ups: PendingUpdate[]): HowTo | null {
  if (ups.length < 2) return null
  switch (source) {
    case 'apt': {
      const h = apt(ups.map((u) => u.name), ups)
      return h === UNSAFE ? h : { commands: [APT_UPDATE, 'sudo apt full-upgrade'], notes: ['Installs every pending apt update, including new dependencies.', ...h.notes.filter((n) => n === UNATTENDED)] }
    }
    case 'snap':
      return snap(ups.map((u) => u.name))
    case 'container':
      return containers(ups)
    case 'firmware':
      return { commands: ['sudo fwupdmgr refresh', 'sudo fwupdmgr update'], notes: ['Offers each device in turn. Updates are applied during the next reboot.'] }
    default:
      return null
  }
}
