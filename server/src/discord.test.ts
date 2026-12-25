// The bot's own code against a stand-in for discord.js's connection, so nothing reaches Discord.
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { after, mock, test } from 'node:test'
import { ChannelType, Client, Events } from 'discord.js'

process.env.SENTINEL_DB = path.join(os.tmpdir(), `sentinel-discord-test-${process.pid}.sqlite3`)
process.env.DISCORD_TOKEN = 'not-a-real-token'
process.env.SENTINEL_HOME_PC_NAME = 'MY-PC'
process.env.SENTINEL_HOME_PC_MAC = '00:11:22:33:44:55'
// So that no test can send a packet or read the real tailnet.
process.env.SENTINEL_LAN_IF = 'none'
process.env.PATH = ''
const { getSettings, kvGet, kvSet, saveSettings } = await import('./db.ts')
const { evaluate, openAlerts } = await import('./alerts.ts')
const { state } = await import('./services.ts')
const { endMaintenance, pendingSummary, startMaintenance } = await import('./maintenance.ts')
const { oldestQueued } = await import('./outbox.ts')
const { RULES } = await import('./config.ts')
const { discordDownSince, discordStatus, ruleChoices, startDiscord, stopDiscord } = await import('./discord.ts')

mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r))
}

let logins = 0
let failures = 2
const clients: Client[] = []
const posts: { content?: string; components?: { components: { data: { custom_id?: string } }[] }[]; nonce?: string; embeds: { data: { title?: string; description?: string } }[] }[] = []
const edits: typeof posts = []
let postFails = false
mock.method(Client.prototype, 'destroy', async () => {})
mock.method(Client.prototype, 'login', async function (this: Client) {
  logins++
  if (failures-- > 0) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } })
  clients.push(this)
  const channel = {
    id: '11111',
    type: ChannelType.GuildText,
    send: async (m: (typeof posts)[number]) => {
      if (postFails) throw new Error('Connect Timeout Error')
      posts.push(m)
      return { id: String(posts.length) }
    },
    messages: { edit: async (_: string, m: (typeof posts)[number]) => void edits.push(m) },
  }
  this.channels.fetch = (async () => channel) as never
  this.emit(Events.ClientReady, this as Client<true>)
  return ''
})
after(() => stopDiscord())

test('failed logins are retried with a new client, and waiting Alerts are then sent once', async () => {
  const s = structuredClone(getSettings())
  Object.assign(s.discord, { alertsChannelId: '11111', operatorUserId: '22222' })
  saveSettings(s)
  await startDiscord()
  assert.equal(logins, 1)
  assert.equal(discordStatus().connected, false)
  assert.ok(discordDownSince())

  state.set('gluetun', { status: 'down', detail: 'Container exited', lastCheck: 0, downStreak: 3, downMs: 0, since: 0 })
  evaluate()
  await settle()
  assert.equal(posts.length, 0)
  assert.ok(oldestQueued())

  mock.timers.tick(10_000)
  await settle()
  assert.equal(logins, 2)
  mock.timers.tick(19_000)
  await settle()
  assert.equal(logins, 2, 'the second wait is longer')
  mock.timers.tick(1000)
  await settle()
  assert.equal(logins, 3)
  assert.equal(discordStatus().connected, true)
  assert.equal(discordDownSince(), null)
  assert.equal(posts.length, 1)
  assert.equal(posts[0].content, '<@22222>')
  assert.match(posts[0].embeds[0].data.title!, /^Critical · Watched Service Down/)
  assert.equal(openAlerts()[0].discord_message_id, '1')
  assert.equal(posts[0].components![0].components[1].data.custom_id, `snooze:${openAlerts()[0].id}:1`)
})

test('a post that fails is tried again', async () => {
  postFails = true
  state.set('gluetun', { status: 'up', detail: 'Healthy', lastCheck: 0, downStreak: 0, downMs: 0, since: 0 })
  evaluate()
  await settle()
  assert.equal(posts.length, 1)
  postFails = false
  mock.timers.tick(15_000)
  await settle()
  assert.equal(posts.length, 2)
  assert.match(posts[1].embeds[0].data.title!, /^Resolved/)
  assert.equal(oldestQueued(), null)
})

test('a session Discord ends for good is replaced', async () => {
  const before = logins
  clients.at(-1)!.emit(Events.ShardDisconnect, { code: 4004, reason: '', wasClean: true } as never, 0)
  assert.equal(discordStatus().connected, false)
  mock.timers.tick(10_000)
  await settle()
  assert.equal(logins, before + 1)
  assert.equal(discordStatus().connected, true)
  // The replaced client no longer counts.
  clients.at(-2)!.emit(Events.ShardDisconnect, { code: 4004, reason: '', wasClean: true } as never, 0)
  assert.equal(discordStatus().connected, true)
})

test('a Status Board from before December 2026 is kept, not posted again', async () => {
  const n = posts.length
  kvSet('discord.statusMessage.11111', '777')
  const s = structuredClone(getSettings())
  s.discord.statusChannelId = '11111'
  saveSettings(s)
  mock.timers.tick(60_000)
  await settle()
  assert.deepEqual(kvGet('discord.statusBoard'), { channelId: '11111', messageId: '777' })
  assert.equal(kvGet('discord.statusMessage.11111'), null)
  assert.equal(posts.length, n)
})

test('Maintenance holds Alerts, then sends the summary before what is still Firing', async () => {
  const n = posts.length
  startMaintenance(60)
  state.set('gluetun', { status: 'down', detail: 'Container exited', lastCheck: 0, downStreak: 3, downMs: 0, since: 0 })
  evaluate()
  mock.timers.tick(15_000)
  await settle()
  assert.equal(posts.length, n)
  endMaintenance()
  await settle()
  assert.deepEqual(posts.slice(n).map((p) => p.embeds[0].data.title), ['Maintenance ended', 'Critical · Watched Service Down'])
  assert.match(posts.at(-1)!.embeds[0].data.description!, /Held back during Maintenance/)
  assert.equal(pendingSummary(), null)
  assert.ok(posts.every((p) => !p.nonce || p.nonce.length <= 25))
})

test('every Alert Rule can be found for /snooze', () => {
  assert.equal(ruleChoices('').length, 25)
  for (const r of RULES) assert.ok(ruleChoices(r.name).some((c) => c.value === r.id), r.id)
})

test('the Status Board button asks the Operator first, then wakes the PC', async () => {
  const button = () => edits.at(-1)!.components![0].components[0].data as { custom_id?: string; label?: string }
  assert.equal(button().custom_id, 'pc:ask')
  assert.equal(button().label, 'Wake MY-PC')
  const press = async (customId: string, user = '22222') => {
    const said: { content?: string; components?: { components: { data: { custom_id?: string } }[] }[] }[] = []
    const say = async (m: (typeof said)[number]) => void said.push(m)
    clients.at(-1)!.emit(Events.InteractionCreate, { customId, user: { id: user }, isAutocomplete: () => false, isChatInputCommand: () => false, isButton: () => true, isModalSubmit: () => false, isRepliable: () => true, reply: say, update: say, editReply: say, deferUpdate: async () => {} } as never)
    await settle()
    return said
  }
  assert.match((await press('pc:wake', '33333'))[0].content!, /Only the Operator/)
  const asked = await press('pc:ask')
  assert.equal(asked[0].content, 'Wake MY-PC?')
  assert.deepEqual(asked[0].components![0].components.map((c) => c.data.custom_id), ['pc:wake', 'pc:cancel'])
  assert.equal((await press('pc:cancel'))[0].content, 'Cancelled.')
  const woken = await press('pc:wake')
  for (let i = 0; i < 50 && woken.length < 2; i++) await settle()
  assert.equal(woken[0].content, 'Waking MY-PC…')
  assert.match(woken[1].content!, /could not be sent: none has no IPv4 address/)
  await settle()
  assert.equal(button().label, 'Wake MY-PC')
})
