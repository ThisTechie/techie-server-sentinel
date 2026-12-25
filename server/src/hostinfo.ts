import fs from 'node:fs'
import os from 'node:os'
import { appMemoryMb, APPS, THREADS } from './apps.ts'
import { ENV } from './config.ts'
import { getSettings } from './db.ts'
import { listContainers } from './docker.ts'
import { latest, ring } from './live.ts'
import { dim, sumDims } from './netdata.ts'
import { restartsLastHour } from './services.ts'
import type { Container, HostInfo, SensorInfo } from './types.ts'

function read(p: string): string {
  try {
    return fs.readFileSync(p, 'utf8').trim()
  } catch {
    return ''
  }
}

let host: HostInfo | null = null
export function hostInfo(): HostInfo {
  if (!host) {
    const osName = read('/etc/os-release').match(/^PRETTY_NAME="?([^"\n]+)"?/m)?.[1] ?? os.type()
    const vendor = read('/sys/class/dmi/id/sys_vendor').replace(/ Inc\.?$/, '')
    const product = read('/sys/class/dmi/id/product_name')
    host = {
      hostname: os.hostname(),
      tailnetName: ENV.tailnetName,
      model: [vendor, product].filter(Boolean).join(' ') || 'Unknown',
      cpu: (os.cpus()[0]?.model ?? 'Unknown').replace(/\s+/g, ' ').replace(/\(R\)|\(TM\)/g, '').replace(/^\d+th Gen /, ''),
      ram: `${Math.round(os.totalmem() / 1024 ** 3)} GiB`,
      ramClock: ENV.ramClock,
      kernel: os.release(),
      os: osName,
      bootedAt: 0,
    }
  }
  return { ...host, bootedAt: Math.round(Date.now() - os.uptime() * 1000) }
}

// ---------- sensors ----------

const DDV = 'sensors.temperature_dell_ddv-virtual-0_'
const SENSOR_SOURCES: Record<string, { source: string; charts: string[] }> = {
  coretemp_pkg: { source: 'coretemp', charts: ['sensors.temperature_coretemp-isa-0000_temp1_Package_id_0_input'] },
  nvme_composite: { source: 'nvme', charts: ['sensors.temperature_nvme-pci-0100_temp1_Composite_input'] },
  ddv_memory: { source: 'dell_ddv', charts: [`${DDV}temp4_Memory_input`] },
  ddv_ambient: { source: 'dell_ddv', charts: [`${DDV}temp2_Ambient_input`] },
  ddv_cpu: { source: 'dell_ddv', charts: [`${DDV}temp1_CPU_input`] },
  ddv_video: { source: 'dell_ddv', charts: [`${DDV}temp3_Video_input`, `${DDV}temp9_Video_input`] },
  ddv_other: { source: 'dell_ddv', charts: [5, 6, 7, 8, 10].map((n) => `${DDV}temp${n}_Other_input`) },
}

export function sensorsView(): SensorInfo[] {
  const s = getSettings().sensors
  return Object.entries(SENSOR_SOURCES).map(([id, src]) => {
    const vals = src.charts.map((c) => dim(latest, c, 'input')).filter((v): v is number => v !== null && v > 0)
    return {
      id,
      source: src.source,
      label: s[id]?.label ?? id,
      visible: s[id]?.visible ?? false,
      value: vals.length ? Math.max(...vals) : null,
    }
  })
}

// ---------- apps and containers ----------

export async function containersView(): Promise<Container[]> {
  const list = await listContainers().catch(() => [])
  const apps = APPS.filter((a) => a.unit !== 'tailscaled').flatMap(({ key, unit, name }): Container[] => {
    const memMb = appMemoryMb(unit)
    return memMb === null ? [] : [{ name, cpu: ring.at(-1)?.[key] ?? 0, memMb, restarts1h: null }]
  })
  const containers = list
    .filter((c) => c.State === 'running')
    .map((c) => {
      const name = c.Names[0].replace(/^\//, '')
      return {
        name,
        // Netdata counts one thread as 100%.
        cpu: (sumDims(latest, `cgroup_${name}.cpu`) ?? 0) / THREADS,
        memMb: dim(latest, `cgroup_${name}.mem_usage`, 'ram') ?? 0,
        restarts1h: restartsLastHour(name),
      }
    })
  return [...apps, ...containers].sort((a, b) => b.cpu - a.cpu)
}
