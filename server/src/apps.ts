import fs from 'node:fs'
import os from 'node:os'

/**
 * What Jellyfin, Plex and Tailscale use, from the kernel's own count for each systemd unit. That includes
 * every process a unit starts, such as the ffmpeg that converts a video. Tailscale is here because it carries
 * what viewers away from home watch. Reading files from the Synology is done by the kernel, for no app in particular.
 */
export const APPS = [
  { key: 'cpuJellyfin', unit: 'jellyfin', name: 'Jellyfin' },
  { key: 'cpuPlex', unit: 'plexmediaserver', name: 'Plex' },
  { key: 'cpuTailscale', unit: 'tailscaled', name: 'Tailscale' },
] as const
export type AppCpu = Record<(typeof APPS)[number]['key'], number | null>

export const THREADS = os.cpus().length

/** One value of a cgroup file, or null when the unit is not running. */
function stat(unit: string, file: string, key: string): number | null {
  try {
    const line = fs.readFileSync(`/sys/fs/cgroup/system.slice/${unit}.service/${file}`, 'utf8').split('\n').find((l) => l.startsWith(`${key} `))
    return line ? Number(line.split(' ')[1]) : null
  } catch {
    return null
  }
}

interface Reading {
  ms: number
  usec: number | null
}

/** Share of the whole CPU used between two readings, in %. Null after a restart, when the count begins again. */
export function cpuShare(a: Reading | undefined, b: Reading, threads = THREADS): number | null {
  if (!a || a.usec === null || b.usec === null || b.usec < a.usec || b.ms <= a.ms) return null
  return Math.min(100, (100 * (b.usec - a.usec)) / ((b.ms - a.ms) * 1000 * threads))
}

const prev = new Map<string, Reading>()
export function appCpu(): AppCpu {
  return Object.fromEntries(
    APPS.map(({ key, unit }) => {
      const now = { ms: performance.now(), usec: stat(unit, 'cpu.stat', 'usage_usec') }
      const share = cpuShare(prev.get(key), now)
      prev.set(key, now)
      return [key, share]
    }),
  ) as AppCpu
}

/** Its own memory, without the file cache, which the kernel takes back whenever it is needed. */
export function appMemoryMb(unit: string): number | null {
  const bytes = stat(unit, 'memory.stat', 'anon')
  return bytes === null ? null : bytes / 1024 ** 2
}
