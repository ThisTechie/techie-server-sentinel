import {
  ActionRowBuilder,
  ActivityType,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  Client,
  DiscordAPIError,
  EmbedBuilder,
  Events,
  GatewayIntentBits,
  PermissionFlagsBits,
  RESTJSONErrorCodes,
  SlashCommandBuilder,
  type AutocompleteInteraction,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type Guild,
  type Interaction,
  type TextChannel,
} from 'discord.js'
import { acknowledge, getAlert, onAlertEvent, openAlerts, setDiscordMessage, snooze, snoozeAlert, toAlert, type AlertRow } from './alerts.ts'
import { ENV, RULES } from './config.ts'
import { db, getSettings, kvGet, kvSet, onSettings } from './db.ts'
import { onMediaButton, onMediaModal, syncMedia, testPayload, type EditResult, type Messenger, type Payload, type SendResult } from './discordMedia.ts'
import { onTvAppButton, syncTvApp } from './discordTvApp.ts'
import { exposureState } from './exposure.ts'
import { homePc, onHomePc, startWake, WakeError } from './homePc.ts'
import { ring } from './live.ts'
import { endMaintenance, maintenance, onMaintenance, pendingSummary, startMaintenance, summarySent, wasHeld } from './maintenance.ts'
import { mediaLinks, onMedia, setReachable } from './media.ts'
import { mediaStatus, presenceFor, syncBoard, type BoardPort, type BoardRef, type BoardSection, type MediaStatus } from './mediaBoard.ts'
import { enqueue, flush, type Delivery, type DeliveryResult } from './outbox.ts'
import { buildReport, type Report, type ReportKind } from './reports.ts'
import { onServiceChange, servicesView, shownServices, state as serviceState } from './services.ts'
import { groupsView } from './snapshot.ts'
import { onTvApp, tvAppView } from './tvApp.ts'
import type { HomePcCondition, Severity, Status } from './types.ts'
import { rebootRequiredSince, updatesView } from './updates.ts'
import { errMsg, fmtDuration, log } from './util.ts'

const DASHBOARD = `https://${ENV.tailnetName}:${ENV.dashboardPort}`
const COLOR: Record<Severity | 'Resolved', number> = { Critical: 0xff453a, Warning: 0xffb020, Info: 0x64d2ff, Resolved: 0x32d74b }
const LAMP: Record<Status, string> = { up: '🟢', degraded: '🟡', down: '🔴', unknown: '⚪' }
const PC_LAMP: Record<HomePcCondition, string> = { awake: '🟢', asleep: '⚫', unknown: '⚪' }
const PC_WORD: Record<HomePcCondition, string> = { awake: 'Awake', asleep: 'Asleep or off', unknown: 'Unknown' }
const SNOOZE_HOURS = [1, 4, 24]

let client: Client | null = null
let ready = false
let downSince: number | null = Date.now()

/** When the connection to Discord was lost, or null when it is up or the bot is not used. */
export const discordDownSince = () => (ENV.discordToken ? downSince : null)

export function discordStatus(): { connected: boolean; guildName: string | null } {
  const gid = getSettings().discord.guildId
  return { connected: ready, guildName: (ready && gid && client?.guilds.cache.get(gid)?.name) || null }
}

export function discordGuilds(): { id: string; name: string; channels: { id: string; name: string; canPost: boolean }[] }[] {
  return ready && client ? client.guilds.cache.map((g) => ({ id: g.id, name: g.name, channels: textChannels(g) })) : []
}

const POST = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks]

function textChannels(g: Guild) {
  return [...g.channels.cache.values()]
    .filter((c): c is TextChannel => c.type === ChannelType.GuildText)
    .sort((a, b) => a.position - b.position)
    .map((c) => ({ id: c.id, name: c.name, canPost: !!(g.members.me && c.permissionsFor(g.members.me).has(POST)) }))
}

export function discordChannels(guildId: string): { id: string; name: string }[] {
  const g = ready && guildId ? client?.guilds.cache.get(guildId) : undefined
  return g ? textChannels(g).map(({ id, name }) => ({ id, name })) : []
}

async function channel(id: string): Promise<TextChannel | null> {
  if (!ready || !client || !id) return null
  try {
    const c = await client.channels.fetch(id)
    return c && c.type === ChannelType.GuildText ? c : null
  } catch (e) {
    log.warn(`Discord channel ${id}:`, errMsg(e))
    return null
  }
}

// ---------- alerts ----------

function ruleName(id: string): string {
  return RULES.find((r) => r.id === id)?.name ?? id
}

function alertEmbed(a: AlertRow, note?: string): EmbedBuilder {
  const resolved = a.resolved_at !== null
  const e = new EmbedBuilder()
    .setColor(resolved ? COLOR.Resolved : COLOR[a.severity])
    .setTitle(`${resolved ? 'Resolved' : a.severity} · ${ruleName(a.rule)}`)
    .setDescription(`**${a.subject}**: ${a.value}${note ? `\n${note}` : ''}`)
    .setURL(`${DASHBOARD}/alerts`)
    .setTimestamp(a.started_at)
    .setFooter({ text: `Alert #${a.id}${a.acked_at ? ' · Acknowledged' : ''}` })
  const links = a.rule.startsWith('request_') ? mediaLinks(Number(a.subject_key)) : []
  if (links.length) e.addFields({ name: 'Open in', value: links.map((l) => `[${l.name}](${l.url})`).join(' · ') })
  return e
}

function alertButtons(a: AlertRow): ActionRowBuilder<ButtonBuilder>[] {
  if (a.resolved_at !== null) return []
  const row = new ActionRowBuilder<ButtonBuilder>()
  if (!a.acked_at) row.addComponents(new ButtonBuilder().setCustomId(`ack:${a.id}`).setLabel('Acknowledge').setStyle(ButtonStyle.Primary))
  for (const h of SNOOZE_HOURS) row.addComponents(new ButtonBuilder().setCustomId(`snooze:${a.id}:${h}`).setLabel(`Snooze ${h} h`).setStyle(ButtonStyle.Secondary))
  return [row]
}

const isCode = (e: unknown, ...codes: (string | number)[]) => e instanceof DiscordAPIError && codes.includes(e.code)

/** Sends or edits the message for one queued Alert event. Throws when it should be tried again. */
async function deliverAlert(d: Delivery): Promise<DeliveryResult> {
  const { alert: a, type } = d
  const s = getSettings()
  if (!s.discord.alertsChannelId) return 'refused'
  if (!ready || !client) return 'retry'
  const ch = await client.channels.fetch(s.discord.alertsChannelId)
  if (ch?.type !== ChannelType.GuildText) throw new Error('the Alerts channel is not a text channel')

  const post = async (note: string | undefined, reply = false) => {
    const op = d.mention ? s.discord.operatorUserId : ''
    return ch.send({
      content: op ? `<@${op}>` : undefined,
      embeds: [alertEmbed(a, note)],
      components: reply ? [] : alertButtons(a),
      reply: reply && a.discord_message_id ? { messageReference: a.discord_message_id, failIfNotExists: false } : undefined,
      allowedMentions: { parse: [], users: op ? [op] : [] },
      // If Discord took the message but its answer was lost, the next try does not post it twice.
      nonce: `alert-${d.id}`,
      enforceNonce: true,
    })
  }

  try {
    if (type === 'acked' || type === 'resolved') {
      if (a.discord_message_id)
        await ch.messages.edit(a.discord_message_id, { embeds: [alertEmbed(a)], components: alertButtons(a) }).catch((e) => {
          if (!isCode(e, RESTJSONErrorCodes.UnknownMessage)) throw e
        })
      if (type === 'resolved' && s.resolvedMessages) await post(`After ${fmtDuration(a.resolved_at! - a.started_at)}.`, true)
      return 'ok'
    }
    const notes: string[] = []
    if (type === 'escalated') notes.push('Escalated.')
    if (type === 'reminder') notes.push(`Reminder: Firing for ${fmtDuration(Date.now() - a.started_at)}, not acknowledged.`)
    if (wasHeld(a.rule, d.queuedAt)) notes.push('Held back during Maintenance.')
    else if (Date.now() - d.queuedAt > 60_000) notes.push(`Sent late: Discord could not be reached <t:${Math.floor(d.queuedAt / 1000)}:R>.`)
    if (a.resolved_at !== null) notes.push(`It lasted ${fmtDuration(a.resolved_at - a.started_at)}.`)
    const msg = await post(notes.join(' ') || undefined)
    if (!a.discord_message_id) setDiscordMessage(a.id, msg.id)
    return 'ok'
  } catch (e) {
    if (!(e instanceof DiscordAPIError) || e.status !== 400) throw e
    log.error(`Discord refused the message for Alert ${a.id}:`, errMsg(e))
    return 'refused'
  }
}

let sendingSummary = false
/** Says what Maintenance held back. It stays pending until Discord has taken it. */
async function sendSummary(): Promise<void> {
  const s = pendingSummary()
  const id = getSettings().discord.alertsChannelId
  if (!s || sendingSummary) return
  if (!id) return summarySent()
  sendingSummary = true
  try {
    const embed = new EmbedBuilder().setTitle('Maintenance ended').setDescription(s.text.slice(0, 4000)).setURL(`${DASHBOARD}/alerts`).setColor(0x8e8e93).setTimestamp(s.at)
    const msg = await (await channel(id))?.send({ embeds: [embed], allowedMentions: { parse: [] }, nonce: `maintenance-${s.at}`.slice(0, 25), enforceNonce: true })
    if (msg) summarySent()
  } catch (e) {
    log.warn('Maintenance message failed:', errMsg(e))
    if (e instanceof DiscordAPIError && e.status === 400) summarySent()
  } finally {
    sendingSummary = false
  }
}

const flushAlerts = () => void sendSummary().then(() => flush(deliverAlert)).catch((e) => log.error('Sending Alert messages failed:', errMsg(e)))

// ---------- Status Board and /status ----------

function statusEmbed(): EmbedBuilder {
  const services = new Map(servicesView().map((s) => [s.id, s]))
  const work = maintenance()
  const e = new EmbedBuilder().setTitle('Status Board').setURL(DASHBOARD).setTimestamp(new Date())
  if (work) e.setDescription(`Maintenance until <t:${Math.floor(work.until / 1000)}:t>. Alert messages are held back.`)
  const firing = openAlerts()
  const worst: Status = firing.some((a) => a.severity === 'Critical') ? 'down' : firing.some((a) => a.severity === 'Warning') ? 'degraded' : 'up'
  e.setColor(worst === 'down' ? COLOR.Critical : worst === 'degraded' ? COLOR.Warning : COLOR.Resolved)
  for (const g of groupsView()) {
    const lines = g.members.map((id) => services.get(id)).filter((s) => !!s).map((s) => `${LAMP[s.status]} ${s.name}${s.status === 'up' ? '' : ` · ${s.detail}`}`)
    if (lines.length) e.addFields({ name: g.name, value: lines.join('\n').slice(0, 1024), inline: true })
  }
  const s = ring.at(-1)
  if (s) {
    e.addFields({
      name: 'Host',
      value: [`CPU ${s.cpu.toFixed(0)}% · ${s.tPkg ?? '?'} °C`, `Memory ${s.memUsed.toFixed(1)} GiB used`, `NVMe ${s.tNvme?.toFixed(0) ?? '?'} °C · Fan ${s.fanRpm ?? '?'} rpm`].join('\n'),
    })
  }
  const pc = homePc()
  if (pc) e.addFields({ name: pc.name, value: pc.wake && !pc.wake.endedAt ? pc.wake.message : `${PC_LAMP[pc.condition]} ${PC_WORD[pc.condition]}` })
  e.addFields({ name: 'Alerts', value: firing.length ? firing.slice(0, 8).map((a) => `${a.severity} · ${ruleName(a.rule)} · ${a.subject}`).join('\n') : 'None Firing' })
  return e
}

// ---------- the Home PC (ADR-0009) ----------

const buttons = (...b: ButtonBuilder[]) => [new ActionRowBuilder<ButtonBuilder>().addComponents(...b)]

function statusButtons(): ActionRowBuilder<ButtonBuilder>[] {
  const pc = homePc()
  if (!pc) return []
  const waking = !!pc.wake && !pc.wake.endedAt
  return buttons(
    new ButtonBuilder()
      .setCustomId('pc:ask')
      .setLabel(waking ? 'Waking…' : `Wake ${pc.name}`)
      .setStyle(waking || pc.condition === 'awake' ? ButtonStyle.Secondary : ButtonStyle.Primary)
      .setDisabled(waking),
  )
}

/** Asks first, in a reply only the Operator sees. */
async function askToWake(i: ChatInputCommandInteraction | ButtonInteraction): Promise<void> {
  const pc = homePc()
  if (!pc || (pc.wake && !pc.wake.endedAt)) return void (await i.reply({ ephemeral: true, content: pc ? `${pc.name} is already being woken.` : 'No PC to wake is set up.' }))
  await i.reply({
    ephemeral: true,
    content: pc.condition === 'awake' ? `${pc.name} looks awake already. Send a wake packet anyway?` : `Wake ${pc.name}?`,
    components: buttons(
      new ButtonBuilder().setCustomId('pc:wake').setLabel('Yes, wake it').setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId('pc:cancel').setLabel('Cancel').setStyle(ButtonStyle.Secondary),
    ),
  })
}

async function onHomePcButton(i: ButtonInteraction): Promise<void> {
  if (i.customId === 'pc:ask') return askToWake(i)
  if (i.customId === 'pc:cancel') return void (await i.update({ content: 'Cancelled.', components: [] }))
  await i.deferUpdate()
  try {
    const { message, done } = startWake('Discord')
    // The Wake goes on even if this reply cannot be edited.
    await i.editReply({ content: message, components: [] }).catch((e) => log.warn('Wake reply failed:', errMsg(e)))
    await i.editReply({ content: await done, components: [] })
  } catch (e) {
    if (!(e instanceof WakeError)) throw e
    await i.editReply({ content: `${e.message}.`, components: [] })
  }
}

const STATUS_KEY = 'discord.statusBoard'
let updatingStatus = false
let updateAgain = false

async function updateStatusBoard(): Promise<void> {
  // What changed meanwhile, such as the end of a Wake, must not wait for the next minute.
  if (updatingStatus) return void (updateAgain = true)
  updatingStatus = true
  try {
    const id = getSettings().discord.statusChannelId
    // Until December 2026 only the message was kept, under its channel.
    const old = id ? kvGet<string>(`discord.statusMessage.${id}`) : null
    if (old) {
      if (!kvGet<BoardRef>(STATUS_KEY)) kvSet(STATUS_KEY, { channelId: id, messageId: old })
      db.prepare('DELETE FROM kv WHERE key = ?').run(`discord.statusMessage.${id}`)
    }
    await syncBoard(id, kvGet<BoardRef>(STATUS_KEY), boardPort('Status Board', statusEmbed(), statusButtons()), (r) => kvSet(STATUS_KEY, r))
  } finally {
    updatingStatus = false
    if (updateAgain) {
      updateAgain = false
      statusSoon()
    }
  }
}

const statusSoon = () => void (ready && updateStatusBoard().catch((e) => log.warn('Status Board update failed:', errMsg(e))))

// ---------- Media Board and presence ----------

const BOARD_KEY = 'discord.mediaBoard'
const STATUS_WORD: Record<Status, string> = { up: 'Up', degraded: 'Degraded', down: 'Down', unknown: 'Unknown' }

function currentMediaStatus(): MediaStatus {
  const ex = exposureState()
  const serves = (name: string) => ex.exposures.some((e) => e.serves === name)
  const published = ex.checkedAt && !ex.error ? { jellyfin: serves('Jellyfin'), seerr: serves('Seerr') } : null
  const shown = new Set(shownServices().map((d) => d.id))
  return mediaStatus((id) => {
    const s = serviceState.get(id)
    // One failed request from outside, or none being possible, says nothing about what visitors see.
    if (id.endsWith('-public')) return shown.has(id) && s?.status === 'down' && s.downStreak >= 3 ? 'down' : 'up'
    return s?.status ?? 'unknown'
  }, published)
}

function mediaBoardEmbed(m: MediaStatus): EmbedBuilder {
  const field = (name: string, s: BoardSection) => ({
    name: `${LAMP[s.status]} ${name}`,
    value: [s.summary, '', ...s.parts.map((p) => `${LAMP[p.status]} ${p.name}${p.status === 'up' ? '' : ` · ${STATUS_WORD[p.status]}`}`)].join('\n'),
    inline: true,
  })
  const color: Record<Status, number> = { up: COLOR.Resolved, degraded: COLOR.Warning, down: COLOR.Critical, unknown: 0x8e8e93 }
  const work = maintenance()
  return new EmbedBuilder()
    .setTitle(`Media server: ${STATUS_WORD[m.status]}`)
    .setDescription(`${work ? `The server is being worked on until about <t:${Math.floor(work.until / 1000)}:t>, so it may go offline.\n` : ''}Checked <t:${Math.floor(Date.now() / 1000)}:R>. If that is more than a few minutes ago, the whole server may be offline.`)
    .setColor(color[m.status])
    .addFields(field('Watching on Jellyfin', m.watching), field('Requesting on Seerr', m.requesting))
}

/** One message that is edited in place. */
function boardPort(name: string, embed: EmbedBuilder, components: ActionRowBuilder<ButtonBuilder>[] = []): BoardPort {
  const attempt = async (what: string, f: () => Promise<unknown>) => {
    try {
      await f()
      return 'ok' as const
    } catch (e) {
      if (e instanceof DiscordAPIError && (e.code === RESTJSONErrorCodes.UnknownMessage || e.code === RESTJSONErrorCodes.UnknownChannel)) return 'gone' as const
      log.warn(`${name} ${what} failed:`, errMsg(e))
      return 'retry' as const
    }
  }
  const messages = async (ref: BoardRef) => {
    const ch = await client!.channels.fetch(ref.channelId)
    if (ch?.type !== ChannelType.GuildText) throw new Error('its channel is not a text channel')
    return ch.messages
  }
  return {
    async send(channelId) {
      const msg = await (await channel(channelId))?.send({ embeds: [embed], components })
      return msg ? { channelId, messageId: msg.id } : null
    },
    edit: (ref) => attempt('edit', async () => (await messages(ref)).edit(ref.messageId, { embeds: [embed], components })),
    remove: (ref) => attempt('removal', async () => (await messages(ref)).delete(ref.messageId)),
  }
}

let shownPresence = ''
function updatePresence(m: MediaStatus): void {
  const p = presenceFor(getSettings().presence, m, shownServices().map((d) => ({ name: d.name, status: serviceState.get(d.id)?.status ?? 'unknown' })))
  const key = JSON.stringify(p)
  if (key === shownPresence || !client?.user) return
  client.user.setPresence({ status: p.status, activities: p.text ? [{ type: ActivityType.Custom, name: 'Status', state: p.text }] : [] })
  shownPresence = key
  log.info(`Discord presence: ${p.status}${p.text ? `, "${p.text}"` : ''}`)
}

/** One refresh at a time, so two changes at once cannot post two boards. */
let refreshing = false
let refreshAgain = false
async function refreshMedia(): Promise<void> {
  if (!ready) return
  if (refreshing) return void (refreshAgain = true)
  refreshing = true
  try {
    const m = currentMediaStatus()
    updatePresence(m)
    await syncBoard(getSettings().discord.mediaBoardChannelId, kvGet<BoardRef>(BOARD_KEY), boardPort('Media Board', mediaBoardEmbed(m)), (ref) => kvSet(BOARD_KEY, ref))
  } catch (e) {
    log.warn('Media Board update failed:', errMsg(e))
  } finally {
    refreshing = false
    if (refreshAgain) {
      refreshAgain = false
      refreshSoon()
    }
  }
}

/** Services often change together, such as gluetun and qbittorrent, so wait for the rest. */
let refreshTimer: NodeJS.Timeout | null = null
function refreshSoon(ms = 2000): void {
  refreshTimer ??= setTimeout(() => {
    refreshTimer = null
    void refreshMedia()
  }, ms)
}

// ---------- Reports ----------

function reportEmbed(r: Report): EmbedBuilder {
  const e = new EmbedBuilder().setTitle(r.title).setURL(DASHBOARD).setColor(0x8e8e93).setTimestamp(r.to)
  for (const s of r.sections) e.addFields({ name: s.name, value: s.lines.join('\n').slice(0, 1024) || '—' })
  return e
}

/** False when no channel is set. Throws when Discord cannot be reached. */
export async function sendReport(kind: ReportKind, scheduled = false): Promise<boolean> {
  const id = getSettings().discord.reportsChannelId
  if (!ENV.discordToken || !id) return false
  const ch = await channel(id)
  if (!ch) throw new Error('the Reports channel cannot be reached')
  await ch.send({
    embeds: [reportEmbed(buildReport(kind))],
    // A scheduled Report whose answer was lost is not posted twice.
    ...(scheduled ? { nonce: `report-${kind}-${new Date().toLocaleDateString('en-CA')}`, enforceNonce: true } : {}),
  })
  return true
}

// ---------- commands ----------

const DURATIONS: Record<string, number> = { '1h': 1, '4h': 4, '24h': 24, '7d': 168 }
const MAINTENANCE: Record<string, number> = { '30 minutes': 30, '1 hour': 60, '2 hours': 120, '4 hours': 240, '8 hours': 480, 'end now': 0 }

function commands() {
  const pc = homePc()
  return [
    new SlashCommandBuilder().setName('status').setDescription('Status of every Service Group, plus headline metrics'),
    new SlashCommandBuilder()
      .setName('report')
      .setDescription('Post a Report now')
      .addStringOption((o) => o.setName('kind').setDescription('Which Report').addChoices({ name: 'daily', value: 'daily' }, { name: 'weekly', value: 'weekly' })),
    new SlashCommandBuilder().setName('alerts').setDescription('List Firing Alerts'),
    new SlashCommandBuilder()
      .setName('ack')
      .setDescription('Acknowledge an Alert')
      .addIntegerOption((o) => o.setName('alert').setDescription('Alert number').setRequired(true)),
    new SlashCommandBuilder()
      .setName('snooze')
      .setDescription('Snooze a whole Alert Rule. The buttons on an Alert snooze only what it is about')
      .addStringOption((o) =>
        o
          .setName('rule')
          .setDescription('Alert Rule')
          .setRequired(true)
          .setAutocomplete(true),
      )
      .addStringOption((o) =>
        o
          .setName('duration')
          .setDescription('For how long')
          .setRequired(true)
          .addChoices(...Object.keys(DURATIONS).map((d) => ({ name: d, value: d }))),
      ),
    new SlashCommandBuilder()
      .setName('maintenance')
      .setDescription('Hold back Alert messages while you work on the Host')
      .addStringOption((o) =>
        o
          .setName('duration')
          .setDescription('For how long')
          .setRequired(true)
          .addChoices(...Object.keys(MAINTENANCE).map((d) => ({ name: d, value: d }))),
      ),
    ...(pc ? [new SlashCommandBuilder().setName('wake').setDescription(`Wake ${pc.name}. Asks first`)] : []),
    new SlashCommandBuilder().setName('updates').setDescription('List Pending Updates, Security Updates first'),
  ].map((c) => c.toJSON())
}

async function registerCommands(): Promise<void> {
  if (!client?.application) return
  const gid = getSettings().discord.guildId
  const guilds = gid ? [client.guilds.cache.get(gid)].filter((g) => !!g) : [...client.guilds.cache.values()]
  for (const g of guilds) {
    try {
      await g.commands.set(commands())
    } catch (e) {
      log.warn(`Registering commands in ${g.name} failed:`, errMsg(e))
    }
  }
}

async function onCommand(i: ChatInputCommandInteraction): Promise<void> {
  switch (i.commandName) {
    case 'status':
      return void (await i.reply({ embeds: [statusEmbed()], ephemeral: true }))
    case 'report': {
      const kind = (i.options.getString('kind') ?? 'daily') as ReportKind
      await i.deferReply({ ephemeral: true })
      const sent = await sendReport(kind).catch(() => false)
      return void (await i.editReply(sent ? `Posted the ${kind} Report in <#${getSettings().discord.reportsChannelId}>.` : { embeds: [reportEmbed(buildReport(kind))] }))
    }
    case 'alerts': {
      const open = openAlerts().map(toAlert)
      return void (await i.reply({
        ephemeral: true,
        content: open.length
          ? open.map((a) => `**#${a.id}** ${a.severity} · ${a.ruleName} · ${a.subject}: ${a.value}${a.acknowledged ? ' (acknowledged)' : ''}`).join('\n').slice(0, 2000)
          : 'No Firing Alerts.',
      }))
    }
    case 'ack': {
      const a = acknowledge(i.options.getInteger('alert', true))
      return void (await i.reply({ ephemeral: true, content: !a ? 'No such Alert.' : a.resolved_at ? `Alert #${a.id} is already Resolved.` : `Acknowledged Alert #${a.id}.` }))
    }
    case 'snooze': {
      const rule = i.options.getString('rule', true)
      const d = i.options.getString('duration', true)
      const until = Date.now() + DURATIONS[d] * 3_600_000
      snooze(rule, until)
      return void (await i.reply({ ephemeral: true, content: `Snoozed **${ruleName(rule)}** until <t:${Math.floor(until / 1000)}:f>.` }))
    }
    case 'maintenance': {
      const minutes = MAINTENANCE[i.options.getString('duration', true)]
      if (minutes) {
        const m = startMaintenance(minutes)
        return void (await i.reply({ ephemeral: true, content: `Maintenance until <t:${Math.floor(m.until / 1000)}:f>. Alert messages are held back until then, except a gluetun IP leak, an unapproved Public Exposure or Drive health.` }))
      }
      const was = maintenance()
      endMaintenance()
      return void (await i.reply({ ephemeral: true, content: was ? 'Maintenance ended.' : 'Maintenance was not on.' }))
    }
    case 'wake':
      return askToWake(i)
    case 'updates': {
      const u = updatesView().updates.sort((a, b) => Number(!!b.security) - Number(!!a.security))
      const reboot = rebootRequiredSince()
      const lines = u.slice(0, 30).map((x) => `${x.security ? '🛡️ ' : ''}\`${x.source}\` ${x.name}: ${x.from} → ${x.to}`)
      if (u.length > 30) lines.push(`…and ${u.length - 30} more on the Dashboard.`)
      const tv = tvAppView()
      if (tv?.offered) lines.push(`\`TV\` ${tv.name}: ${tv.installed!.version} → ${tv.offered}`)
      if (reboot) lines.unshift(`⚠️ Reboot Required for ${fmtDuration(Date.now() - reboot)}`)
      return void (await i.reply({ ephemeral: true, content: (lines.length ? lines.join('\n') : 'Everything up to date.').slice(0, 2000) }))
    }
  }
}

/** Discord allows 25 fixed choices, and there are more Alert Rules than that. */
export function ruleChoices(typed: string): { name: string; value: string }[] {
  const q = typed.trim().toLowerCase()
  return RULES.filter((r) => r.name.toLowerCase().includes(q)).slice(0, 25).map((r) => ({ name: r.name.slice(0, 100), value: r.id }))
}

async function onAutocomplete(i: AutocompleteInteraction): Promise<void> {
  const allowed = i.user.id === getSettings().discord.operatorUserId
  await i.respond(allowed && i.commandName === 'snooze' ? ruleChoices(i.options.getFocused()) : []).catch(() => {})
}

async function onInteraction(i: Interaction): Promise<void> {
  if (i.isAutocomplete()) return onAutocomplete(i)
  if (!i.isChatInputCommand() && !i.isButton() && !i.isModalSubmit()) return
  const op = getSettings().discord.operatorUserId
  if (!op || i.user.id !== op) {
    await i.reply({ ephemeral: true, content: 'Only the Operator can use Sentinel.' }).catch(() => {})
    return
  }
  try {
    if (i.isChatInputCommand()) return await onCommand(i)
    if (i.isModalSubmit()) return i.customId.startsWith('media:') ? await onMediaModal(i) : undefined
    if (i.customId.startsWith('media:')) return await onMediaButton(i)
    if (i.customId.startsWith('tv:')) return await onTvAppButton(i)
    if (i.customId.startsWith('pc:')) return await onHomePcButton(i)
    const [kind, a, b] = i.customId.split(':')
    if (kind === 'ack') {
      const row = acknowledge(Number(a))
      await i.reply({ ephemeral: true, content: row ? `Acknowledged Alert #${row.id}.` : 'No such Alert.' })
    } else if (kind === 'snooze') {
      const until = Date.now() + Number(b) * 3_600_000
      // Buttons on messages from before December 2026 name the rule, not the Alert.
      const row = /^\d+$/.test(a) ? snoozeAlert(Number(a), until) : (snooze(a, until), null)
      const what = row ? `${ruleName(row.rule)} for ${row.subject}` : ruleName(a)
      await i.reply({ ephemeral: true, content: `Snoozed **${what}** until <t:${Math.floor(until / 1000)}:f>.` })
    }
  } catch (e) {
    log.error('Discord interaction failed:', e)
    if (i.isRepliable() && !i.replied) await i.reply({ ephemeral: true, content: `Failed: ${errMsg(e)}` }).catch(() => {})
  }
}

// ---------- media requests ----------

function toMessage(p: Payload) {
  return { ...p, allowedMentions: { parse: [], users: p.allowedMentions.users } }
}

/** Discord answers 4xx when it will never accept a message: DMs closed, no shared Guild, unknown user. */
function refused(e: unknown): boolean {
  return e instanceof DiscordAPIError && e.status >= 400 && e.status < 500 && e.status !== 429 && e.status !== 401
}

const messenger: Messenger = {
  async toChannel(channelId, p): Promise<SendResult> {
    const ch = await channel(channelId)
    if (!ch) return 'retry'
    const m = await ch.send(toMessage(p))
    return { channelId: ch.id, messageId: m.id }
  },
  async toUser(userId, p): Promise<SendResult> {
    if (!ready || !client) return 'retry'
    try {
      const m = await client.users.send(userId, toMessage(p))
      return { channelId: m.channelId, messageId: m.id }
    } catch (e) {
      log.warn('Discord direct message failed:', errMsg(e))
      return refused(e) ? 'refused' : 'retry'
    }
  },
  async edit(ref, p): Promise<EditResult> {
    if (!ready || !client) return 'retry'
    try {
      const ch = await client.channels.fetch(ref.channelId)
      if (!ch?.isTextBased()) return 'gone'
      await ch.messages.edit(ref.messageId, toMessage(p))
      return 'ok'
    } catch (e) {
      if (!refused(e)) log.warn('Discord edit failed:', errMsg(e))
      return refused(e) ? 'gone' : 'retry'
    }
  },
}

export async function sendTestMessage(discordId: string): Promise<'sent' | 'refused' | 'offline'> {
  const r = await messenger.toUser(discordId, testPayload())
  if (r === 'retry') return 'offline'
  setReachable(discordId, r !== 'refused')
  return r === 'refused' ? 'refused' : 'sent'
}

const tvAppSoon = () => void (ready && syncTvApp(messenger).catch((e) => log.warn('TV App message failed:', errMsg(e))))

// ---------- lifecycle ----------

let stopping = false
let attempt = 0
let retryTimer: NodeJS.Timeout | null = null

/** discord.js reconnects by itself after most losses, but not after a failed login or a refused session. */
function connectLater(): void {
  ready = false
  downSince ??= Date.now()
  if (stopping || retryTimer) return
  const wait = Math.min(10_000 * 2 ** attempt++, 5 * 60_000)
  log.info(`Discord: trying again in ${wait / 1000} s`)
  retryTimer = setTimeout(() => {
    retryTimer = null
    void connect()
  }, wait)
}

async function connect(): Promise<void> {
  // A destroyed client cannot connect again, so every attempt needs a new one.
  const old = client
  const c = new Client({ intents: [GatewayIntentBits.Guilds] })
  client = c
  await old?.destroy().catch(() => {})
  const on = (f: () => void) => () => {
    if (c === client && !stopping) f()
  }
  const up = on(() => {
    ready = true
    downSince = null
    flushAlerts()
  })
  c.once(Events.ClientReady, async () => {
    if (c !== client) return
    up()
    attempt = 0
    log.info(`Discord: logged in as ${c.user?.tag} in ${c.guilds.cache.size} guild(s)`)
    // Long enough for the first Service Checks to replace what was stored before the restart.
    refreshSoon(10_000)
    await registerCommands()
  })
  // A new gateway session starts with a blank presence.
  c.on(Events.ShardReady, on(() => {
    downSince = null
    shownPresence = ''
    refreshSoon(10_000)
  }))
  c.on(Events.ShardReconnecting, on(() => (downSince ??= Date.now())))
  c.on(Events.ShardDisconnect, on(connectLater))
  c.on(Events.ShardResume, up)
  c.on(Events.GuildCreate, () => void registerCommands())
  c.on(Events.InteractionCreate, (i) => void onInteraction(i))
  c.on(Events.Error, (e) => log.warn('Discord error:', errMsg(e)))
  try {
    await c.login(ENV.discordToken)
  } catch (e) {
    log.error('Discord login failed:', errMsg(e))
    on(connectLater)()
  }
}

export async function startDiscord(): Promise<void> {
  if (!ENV.discordToken) {
    log.info('DISCORD_TOKEN is not set; the Discord bot is disabled.')
    return
  }
  onServiceChange((_, prev, next) => {
    if (prev?.status !== next.status) refreshSoon()
  })
  onSettings(() => refreshSoon(500))
  onHomePc(statusSoon)
  onTvApp(tvAppSoon)
  onMaintenance(() => {
    refreshSoon(500)
    flushAlerts()
  })
  onMedia(() => {
    if (ready) void syncMedia(messenger).catch((e) => log.warn('Request messages failed:', errMsg(e)))
  })
  onAlertEvent((e) => {
    if (!getSettings().discord.alertsChannelId) return
    enqueue(e)
    flushAlerts()
  })
  setInterval(flushAlerts, 15_000)
  let lastGuild = getSettings().discord.guildId
  setInterval(() => {
    if (!ready) return
    statusSoon()
    tvAppSoon()
    void refreshMedia()
    const g = getSettings().discord.guildId
    if (g !== lastGuild) {
      lastGuild = g
      void registerCommands()
    }
  }, 60_000)
  await connect()
}

export async function stopDiscord(): Promise<void> {
  stopping = true
  ready = false
  if (retryTimer) clearTimeout(retryTimer)
  await client?.destroy()
}
