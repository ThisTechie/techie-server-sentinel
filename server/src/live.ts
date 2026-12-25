import fs from 'node:fs'
import { appCpu } from './apps.ts'
import { ENV } from './config.ts'
import { inspectContainer } from './docker.ts'
import { allmetrics, dim, dimAbs, sumDims, type NdAll } from './netdata.ts'
import type { LiveSample } from './types.ts'
import { usageView } from './usage.ts'
import { log } from './util.ts'

export const WINDOW = 900
const CHARTS = [
  'system.cpu',
  'system.load',
  'system.ram',
  'mem.available',
  'mem.swap',
  'system.cpu_some_pressure',
  'system.memory_some_pressure',
  'cpu.cpufreq',
  'disk.nvme0n1',
  'disk_ops.nvme0n1',
  `net.${ENV.lanInterface}`,
  'net.tailscale0',
  'sensors.*_input',
  'nvme.device_nvme0_*',
  'cgroup_*.cpu',
  'cgroup_*.mem_usage',
  'disk_space.*',
  'system.uptime',
]

const SENSOR = {
  pkg: 'sensors.temperature_coretemp-isa-0000_temp1_Package_id_0_input',
  cores: [2, 3, 4, 5].map((n) => `sensors.temperature_coretemp-isa-0000_temp${n}_Core_${n - 2}_input`),
  nvme: 'sensors.temperature_nvme-pci-0100_temp1_Composite_input',
  mem: 'sensors.temperature_dell_ddv-virtual-0_temp4_Memory_input',
  ambient: 'sensors.temperature_dell_ddv-virtual-0_temp2_Ambient_input',
  fan: 'sensors.fan_dell_smm-virtual-0_fan1_input',
}

// ---------- per-thread CPU from /proc/stat (Netdata has per-core charts disabled) ----------

let prevStat: number[][] | null = null
function threadUsage(): number[] {
  const lines = fs.readFileSync('/proc/stat', 'utf8').split('\n').filter((l) => /^cpu\d+ /.test(l))
  const cur = lines.map((l) => l.trim().split(/\s+/).slice(1, 9).map(Number))
  const out = cur.map((c, i) => {
    const p = prevStat?.[i]
    if (!p) return 0
    const idle = c[3] + c[4] - (p[3] + p[4])
    const total = c.reduce((a, b) => a + b, 0) - p.reduce((a, b) => a + b, 0)
    return total > 0 ? Math.max(0, Math.min(100, (100 * (total - idle)) / total)) : 0
  })
  prevStat = cur
  return out
}

// ---------- fan duty from hwmon ----------

let pwmPath: string | null | undefined
function fanPwm(): number | null {
  if (pwmPath === undefined) {
    pwmPath = null
    for (const h of fs.readdirSync('/sys/class/hwmon')) {
      try {
        if (fs.readFileSync(`/sys/class/hwmon/${h}/name`, 'utf8').trim() === 'dell_smm') pwmPath = `/sys/class/hwmon/${h}/pwm1`
      } catch {}
    }
  }
  if (!pwmPath) return null
  try {
    return (Number(fs.readFileSync(pwmPath, 'utf8')) / 255) * 100
  } catch {
    return null
  }
}

// ---------- gluetun tunnel throughput from its network namespace ----------

let gluetunPid = 0
let gluetunPidAt = 0
let prevTun: { t: number; rx: number; tx: number } | null = null
async function vpnRates(now: number): Promise<[number, number]> {
  if (now - gluetunPidAt > 30_000) {
    gluetunPidAt = now
    gluetunPid = await inspectContainer('gluetun').then((c) => c.State.Pid).catch(() => 0)
  }
  if (!gluetunPid) return [0, 0]
  try {
    const line = fs.readFileSync(`/proc/${gluetunPid}/net/dev`, 'utf8').split('\n').find((l) => l.trim().startsWith('tun0:'))
    if (!line) return [0, 0]
    const f = line.split(':')[1].trim().split(/\s+/).map(Number)
    const cur = { t: now, rx: f[0], tx: f[8] }
    const p = prevTun
    prevTun = cur
    if (!p || cur.rx < p.rx) return [0, 0]
    const dt = (cur.t - p.t) / 1000
    return [(cur.rx - p.rx) / dt / 1e6, (cur.tx - p.tx) / dt / 1e6]
  } catch {
    gluetunPidAt = 0
    return [0, 0]
  }
}

// ---------- the sampler ----------

export const ring: LiveSample[] = []
export let latest: NdAll = {}
export let netdataOkAt = 0
const listeners = new Set<(s: LiveSample) => void>()

export function onSample(f: (s: LiveSample) => void): () => void {
  listeners.add(f)
  return () => listeners.delete(f)
}

export function netdataOk(): boolean {
  return Date.now() - netdataOkAt < 10_000
}

const kbitToMBs = (v: number) => v / 8 / 1000

async function sample(): Promise<void> {
  const now = Date.now()
  const threads = threadUsage()
  const apps = appCpu()
  const vpn = await vpnRates(now)
  let a: NdAll
  try {
    a = await allmetrics(CHARTS)
    latest = a
    netdataOkAt = now
  } catch (e) {
    if (netdataOkAt && now - netdataOkAt < 15_000) log.warn('Netdata sample failed:', String(e))
    return
  }
  const freq = (i: number) => dim(a, 'cpu.cpufreq', `cpu${i}`) ?? 0
  const s: LiveSample = {
    t: Math.floor(now / 1000),
    cpu: sumDims(a, 'system.cpu') ?? 0,
    threads,
    clocks: [0, 2, 4, 6].map(freq),
    psiCpu: dim(a, 'system.cpu_some_pressure', 'some 10') ?? 0,
    ...apps,
    viewers: usageView().viewers?.count ?? null,
    memUsed: (dim(a, 'system.ram', 'used') ?? 0) / 1024,
    memCached: ((dim(a, 'system.ram', 'cached') ?? 0) + (dim(a, 'system.ram', 'buffers') ?? 0)) / 1024,
    memAvail: (dim(a, 'mem.available', 'avail') ?? 0) / 1024,
    swap: (dim(a, 'mem.swap', 'used') ?? 0) / 1024,
    psiMem: dim(a, 'system.memory_some_pressure', 'some 10') ?? 0,
    tPkg: dim(a, SENSOR.pkg, 'input'),
    tCores: SENSOR.cores.map((c) => dim(a, c, 'input')),
    tNvme: dim(a, SENSOR.nvme, 'input'),
    tMem: dim(a, SENSOR.mem, 'input'),
    tAmbient: dim(a, SENSOR.ambient, 'input'),
    fanRpm: dim(a, SENSOR.fan, 'input'),
    fanPwm: fanPwm(),
    diskRead: dimAbs(a, 'disk.nvme0n1', 'reads') / 1024,
    diskWrite: dimAbs(a, 'disk.nvme0n1', 'writes') / 1024,
    iops: dimAbs(a, 'disk_ops.nvme0n1', 'reads') + dimAbs(a, 'disk_ops.nvme0n1', 'writes'),
    netLanIn: kbitToMBs(dimAbs(a, `net.${ENV.lanInterface}`, 'received')),
    netLanOut: kbitToMBs(dimAbs(a, `net.${ENV.lanInterface}`, 'sent')),
    netTsIn: kbitToMBs(dimAbs(a, 'net.tailscale0', 'received')),
    netTsOut: kbitToMBs(dimAbs(a, 'net.tailscale0', 'sent')),
    netVpnIn: vpn[0],
    netVpnOut: vpn[1],
    load: [dim(a, 'system.load', 'load1') ?? 0, dim(a, 'system.load', 'load5') ?? 0, dim(a, 'system.load', 'load15') ?? 0],
  }
  ring.push(s)
  if (ring.length > WINDOW) ring.shift()
  for (const f of listeners) f(s)
}

export function startSampler(): void {
  threadUsage()
  let running = false
  setInterval(() => {
    if (running) return
    running = true
    sample()
      .catch((e) => log.error('sample failed:', e))
      .finally(() => (running = false))
  }, 1000)
}

export const SENSOR_CHARTS = SENSOR
