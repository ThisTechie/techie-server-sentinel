// What a paired phone may ask through the Gate (docs/spec.md §20, ADR-0011). The Gate has checked the
// signature already. It is checked again here, because the Gate is the part that could be broken into.
import fs from 'node:fs'
import http from 'node:http'
import { acknowledge, alertsView, snoozeAlert } from './alerts.ts'
import { appRelease } from './appRelease.ts'
import { ENV } from './config.ts'
import { db } from './db.ts'
import { isGenuine, MAX_REQUEST, parseRequest, type Strength } from './gate.ts'
import { homePc, startWake, WakeError } from './homePc.ts'
import { endMaintenance, maintenance, MAX_MINUTES, startMaintenance } from './maintenance.ts'
import { DecisionError, decide, mediaConfigured, mediaView, NeedsConfirmation, PROFILES } from './media.ts'
import { seal } from './phone.ts'
import { recentView } from './recent.ts'
import { publishKeys, remotePhones } from './remotePhones.ts'
import { servicesView } from './services.ts'
import { groupsView } from './snapshot.ts'
import { volumesView } from './storage.ts'
import type { MediaQuality } from './types.ts'
import { rebootRequiredSince, updatesView } from './updates.ts'
import { errMsg, log } from './util.ts'

type Answer = { status: number; body: unknown }
const ok: Answer = { status: 200, body: { ok: true } }
const no = (status: number, error: string): Answer => ({ status, body: { error } })

/** Only what the app shows. Which updates are missing, for one, stays on the tailnet. */
async function view() {
  // Null when the media apps could not be asked, so that the app keeps what it had.
  const pending = mediaConfigured() ? ((await mediaView().catch(() => null))?.pending ?? null) : []
  return {
    state: {
      generatedAt: Date.now(),
      services: servicesView().map(({ id, name, status, detail, lastCheck, uptime30d }) => ({ id, name, status, detail, lastCheck, uptime30d })),
      groups: groupsView(),
      alerts: alertsView().filter((a) => !a.resolvedAt).map(({ id, ruleName, severity, subject, value, startedAt, resolvedAt, acknowledged }) => ({ id, ruleName, severity, subject, value, startedAt, resolvedAt, acknowledged })),
      maintenance: maintenance(),
      homePc: homePc(),
      volumes: volumesView().map(({ name, sizeGb, freeGb, fullInDays, staleSince, warnPct, warnGb }) => ({ name, sizeGb, freeGb, fullInDays, staleSince, warnPct, warnGb })),
      updates: updatesView().updates.map((u) => ({ security: u.security })),
      rebootRequiredSince: rebootRequiredSince(),
      recent: recentView(),
      app: appRelease(),
    },
    media: pending && { pending: pending.map(({ id, title, year, requester, size, missingProfiles }) => ({ id, title, year, requester, size, missingProfiles })) },
  }
}

type Wish = Record<string, unknown>
const whole = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0

/** Everything a phone can do, and what has to have signed it. */
const ACTIONS: Record<string, { needs: Strength; run(w: Wish): Answer | Promise<Answer> }> = {
  view: { needs: 'daily', run: async () => ({ status: 200, body: await view() }) },
  // The charts alone, which the app asks for much more often than the rest.
  recent: { needs: 'daily', run: () => ({ status: 200, body: recentView() }) },
  acknowledge: { needs: 'daily', run: (w) => (whole(w.alert) && acknowledge(w.alert) ? ok : no(404, 'No such Alert')) },
  snooze: {
    needs: 'daily',
    run: (w) => {
      if (!whole(w.hours) || w.hours < 1 || w.hours > 24) return no(400, 'Invalid duration')
      return whole(w.alert) && snoozeAlert(w.alert, Date.now() + w.hours * 3_600_000) ? ok : no(404, 'No such Alert')
    },
  },
  maintenance: {
    needs: 'confirmed',
    run: (w) => {
      if (w.minutes === 0) endMaintenance()
      else if (whole(w.minutes) && w.minutes >= 5 && w.minutes <= MAX_MINUTES) startMaintenance(w.minutes)
      else return no(400, 'Maintenance can last from 5 minutes to 24 hours')
      return ok
    },
  },
  wake: {
    needs: 'confirmed',
    run: () => {
      try {
        startWake('the app')
        return ok
      } catch (e) {
        if (e instanceof WakeError) return no(409, e.message)
        throw e
      }
    },
  },
  decide: {
    needs: 'confirmed',
    run: async (w) => {
      if (!whole(w.request) || typeof w.choice !== 'string' || (w.choice !== 'deny' && !Object.hasOwn(PROFILES, w.choice))) return no(400, 'Invalid choice')
      try {
        await decide(w.request, w.choice as MediaQuality | 'deny', { confirmed: w.confirmed === true })
        return ok
      } catch (e) {
        if (e instanceof NeedsConfirmation) return { status: 409, body: { error: e.message, needsConfirmation: true } }
        if (e instanceof DecisionError) return no(409, e.message)
        throw e
      }
    },
  },
}

/** How far the phone's clock may be off, and so how long a request stays good. */
const WINDOW_MS = 90_000

/** The encrypted answer, or null for a request that no paired phone signed. */
export async function answer(raw: Buffer, now = Date.now()): Promise<string | null> {
  const r = parseRequest(raw)
  const phone = r && remotePhones().find((p) => p.id === r.phone)
  if (!r || !phone || !isGenuine(r, phone)) return null
  let w: Wish
  try {
    w = JSON.parse(r.payload.toString('utf8'))
  } catch {
    return null
  }
  if (typeof w?.nonce !== 'string' || !/^[\w-]{22}$/.test(w.nonce) || !whole(w.at)) return null

  const once = `${r.phone} ${w.nonce}`
  const reply = (a: Answer) => seal(JSON.stringify(a), phone.reply_key, once)
  if (Math.abs(now - w.at) > WINDOW_MS) return reply(no(400, "This phone's clock does not match the Host's. Set it to automatic, then try again."))
  // Each request works once. This is kept in the database, so that a restart does not make an old one good again.
  db.prepare('DELETE FROM remote_used WHERE until < ?').run(now)
  if (!db.prepare('INSERT OR IGNORE INTO remote_used (id, until) VALUES (?, ?)').run(once, w.at + 2 * WINDOW_MS).changes) return null

  const action = typeof w.do === 'string' && Object.hasOwn(ACTIONS, w.do) ? ACTIONS[w.do] : null
  if (!action) return reply(no(404, 'Sentinel does not know how to do that. It may need an update.'))
  if (action.needs === 'confirmed' && r.strength !== 'confirmed') return reply(no(403, "Confirm this with the phone's screen lock"))
  db.prepare('UPDATE remote_phones SET last_used_at = ? WHERE id = ?').run(now, phone.id)
  if (w.do !== 'view' && w.do !== 'recent') log.info(`${phone.name}, through the Gate: ${w.do}`)
  try {
    return reply(await action.run(w))
  } catch (e) {
    log.error(`Through the Gate, ${w.do} failed:`, e)
    return reply(no(500, 'Internal error'))
  }
}

export function startRemote(listenOn = ENV.gateDir && `${ENV.gateDir}/sentinel.sock`): http.Server | null {
  if (!listenOn) return null
  const server = http.createServer(async (req, res) => {
    let sealed: string | null = null
    try {
      const chunks: Buffer[] = []
      let size = 0
      for await (const c of req) {
        size += (c as Buffer).length
        if (size > MAX_REQUEST) break
        chunks.push(c as Buffer)
      }
      if (size <= MAX_REQUEST) sealed = await answer(Buffer.concat(chunks))
    } catch (e) {
      log.error('A request through the Gate failed:', errMsg(e))
    }
    res.writeHead(sealed ? 200 : 404).end(sealed ?? '')
  })
  server.on('error', (e) => log.error('Phones cannot be used without Tailscale:', errMsg(e)))
  try {
    publishKeys()
    if (fs.lstatSync(listenOn, { throwIfNoEntry: false })?.isSocket()) fs.unlinkSync(listenOn)
    // The folder's group is the Gate's, and the socket takes it over.
    server.listen(listenOn, () => {
      try {
        fs.chmodSync(listenOn, 0o660)
      } catch (e) {
        log.error('The Gate cannot reach Sentinel:', errMsg(e))
      }
    })
  } catch (e) {
    log.error('Phones cannot be used without Tailscale:', errMsg(e))
    return null
  }
  return server
}
