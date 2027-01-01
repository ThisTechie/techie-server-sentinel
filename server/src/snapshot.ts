import { alertsView, snoozesView } from './alerts.ts'
import { appRelease } from './appRelease.ts'
import { backupRunning } from './backup.ts'
import { getSettings } from './db.ts'
import { discordStatus } from './discord.ts'
import { exposureState } from './exposure.ts'
import { historyFrom } from './history.ts'
import { homePc } from './homePc.ts'
import { containersView, hostInfo, sensorsView } from './hostinfo.ts'
import { netdataOk } from './live.ts'
import { maintenance } from './maintenance.ts'
import { recentView } from './recent.ts'
import { servicesView } from './services.ts'
import { smartView, volumesView } from './storage.ts'
import { tvAppView } from './tvApp.ts'
import type { ServiceGroup, Snapshot } from './types.ts'
import { rebootRequiredSince, updatesView } from './updates.ts'
import { usageView } from './usage.ts'

export function groupsView(): ServiceGroup[] {
  const s = getSettings()
  return s.groups.map((g) => ({ id: g.id, name: g.name, members: Object.entries(s.services).filter(([, v]) => v.group === g.id).map(([id]) => id) }))
}

export async function snapshot(): Promise<Snapshot> {
  const u = updatesView()
  const { criticalWarnings: _, ...smart } = smartView()
  return {
    generatedAt: Date.now(),
    usage: usageView(),
    backupRunning: backupRunning(),
    services: servicesView(),
    groups: groupsView(),
    alerts: alertsView(),
    snoozes: snoozesView(),
    maintenance: maintenance(),
    homePc: homePc(),
    volumes: volumesView(),
    updates: u.updates,
    updateSources: u.sources,
    rebootRequiredSince: rebootRequiredSince(),
    host: hostInfo(),
    containers: await containersView(),
    smart,
    exposures: exposureState().exposures,
    sensors: sensorsView(),
    netdataOk: netdataOk(),
    recent: recentView(),
    historyFrom: historyFrom(),
    discord: discordStatus(),
    app: appRelease(),
    tvApp: tvAppView(),
  }
}
