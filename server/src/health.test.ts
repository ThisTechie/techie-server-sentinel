import assert from 'node:assert/strict'
import { test } from 'node:test'
import { failUrl, healthProblems, type HealthFacts } from './health.ts'

const now = 1_800_000_000_000
const MIN = 60_000
const fine: HealthFacts = { discordDownSince: null, oldestQueued: null, jobs: [{ name: 'service checks', lastDone: now - MIN, allowedMs: 5 * MIN }] }
const check = (f: Partial<HealthFacts>) => healthProblems({ ...fine, ...f }, now)

test('short interruptions are not a failure, long ones are', () => {
  assert.deepEqual(check({}), [])
  assert.deepEqual(check({ discordDownSince: now - 4 * MIN, oldestQueued: now - 4 * MIN }), [])
  assert.deepEqual(check({ discordDownSince: now - 6 * MIN, oldestQueued: now - 6 * MIN }), ['Discord is disconnected'])
  assert.deepEqual(check({ oldestQueued: now - 6 * MIN }), ['Alert messages cannot be delivered to Discord'])
  assert.deepEqual(check({ jobs: [{ name: 'service checks', lastDone: now - 6 * MIN, allowedMs: 5 * MIN }] }), ['Not running: service checks'])
})

test('failure has its own address only at healthchecks.io', () => {
  assert.equal(failUrl('https://hc-ping.com/abc'), 'https://hc-ping.com/abc/fail')
  assert.equal(failUrl('https://hc-ping.com/abc/'), 'https://hc-ping.com/abc/fail')
  assert.equal(failUrl('https://uptime.example/push/abc?status=up'), null)
})
