import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  Client,
  EmbedBuilder,
  Events,
  GatewayIntentBits,
  SlashCommandBuilder,
  type ChatInputCommandInteraction,
  type Interaction,
  type TextChannel,
} from 'discord.js'
import { acknowledge, getAlert, onAlertEvent, openAlerts, setDiscordMessage, snooze, toAlert, type AlertEvent, type AlertRow } from './alerts.ts'
import { ENV, RULES } from './config.ts'
import { getSettings, kvGet, kvSet } from './db.ts'
import { ring } from './live.ts'
import { buildReport, type Report, type ReportKind } from './reports.ts'
import { servicesView } from './services.ts'
import { groupsView } from './snapshot.ts'
import type { Severity, Status } from './types.ts'
import { rebootRequiredSince, updatesView } from './updates.ts'
import { errMsg, fmtDuration, log } from './util.ts'

const DASHBOARD = `https://${ENV.tailnetName}:${ENV.dashboardPort}`
const COLOR: Record<Severity | 'Resolved', number> = { Critical: 0xff453a, Warning: 0xffb020, Info: 0x64d2ff, Resolved: 0x32d74b }
const LAMP: Record<Status, string> = { up: '🟢', degraded: '🟡', down: '🔴', unknown: '⚪' }
const SNOOZE_HOURS = [1, 4, 24]

let client: Client | null = null
let ready = false

export function discordStatus(): { connected: boolean; guildName: string | null } {
  const gid = getSettings().discord.guildId
  return { connected: ready, guildName: (ready && gid && client?.guilds.cache.get(gid)?.name) || null }
}

export function discordGuilds(): { id: string; name: string }[] {
  return ready && client ? client.guilds.cache.map((g) => ({ id: g.id, name: g.name })) : []
}

export function discordChannels(guildId: string): { id: string; name: string }[] {
  const g = ready && guildId ? client?.guilds.cache.get(guildId) : undefined
  if (!g) return []
  return g.channels.cache
    .filter((c) => c.type === ChannelType.GuildText)
    .sort((a, b) => ('position' in a && 'position' in b ? a.position - b.position : 0))
    .map((c) => ({ id: c.id, name: c.name }))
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
  return e
}

function alertButtons(a: AlertRow): ActionRowBuilder<ButtonBuilder>[] {
  if (a.resolved_at !== null) return []
  const row = new ActionRowBuilder<ButtonBuilder>()
  if (!a.acked_at) row.addComponents(new ButtonBuilder().setCustomId(`ack:${a.id}`).setLabel('Acknowledge').setStyle(ButtonStyle.Primary))
  for (const h of SNOOZE_HOURS) row.addComponents(new ButtonBuilder().setCustomId(`snooze:${a.rule}:${h}`).setLabel(`Snooze ${h} h`).setStyle(ButtonStyle.Secondary))
  return [row]
}

async function postAlert(a: AlertRow, mention: boolean, note?: string): Promise<void> {
  const ch = await channel(getSettings().discord.alertsChannelId)
  if (!ch) return
  const op = getSettings().discord.operatorUserId
  const msg = await ch.send({
    content: mention && op ? `<@${op}>` : undefined,
    embeds: [alertEmbed(a, note)],
    components: alertButtons(a),
    allowedMentions: { users: mention && op ? [op] : [] },
  })
  if (!a.discord_message_id) setDiscordMessage(a.id, msg.id)
}

async function editAlertMessage(a: AlertRow): Promise<void> {
  if (!a.discord_message_id) return
  const ch = await channel(getSettings().discord.alertsChannelId)
  const msg = await ch?.messages.fetch(a.discord_message_id).catch(() => null)
  await msg?.edit({ embeds: [alertEmbed(a)], components: alertButtons(a) })
}

async function onAlert(e: AlertEvent): Promise<void> {
  if (!ready) return
  const a = e.type === 'resolved' ? e.alert : (getAlert(e.alert.id) ?? e.alert)
  switch (e.type) {
    case 'fired':
      return postAlert(a, e.mention)
    case 'escalated':
      return postAlert(a, e.mention, 'Escalated.')
    case 'reminder':
      return postAlert(a, e.mention, `Reminder: Firing for ${fmtDuration(Date.now() - a.started_at)}, not acknowledged.`)
    case 'acked':
      return editAlertMessage(a)
    case 'resolved': {
      await editAlertMessage(a)
      if (!getSettings().resolvedMessages) return
      const ch = await channel(getSettings().discord.alertsChannelId)
      if (!ch) return
      await ch.send({
        embeds: [alertEmbed(a, `After ${fmtDuration(a.resolved_at! - a.started_at)}.`)],
        reply: a.discord_message_id ? { messageReference: a.discord_message_id, failIfNotExists: false } : undefined,
        allowedMentions: { parse: [] },
      })
    }
  }
}

// ---------- Status Board and /status ----------

function statusEmbed(): EmbedBuilder {
  const services = new Map(servicesView().map((s) => [s.id, s]))
  const e = new EmbedBuilder().setTitle('Status Board').setURL(DASHBOARD).setTimestamp(new Date())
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
  e.addFields({ name: 'Alerts', value: firing.length ? firing.slice(0, 8).map((a) => `${a.severity} · ${ruleName(a.rule)} · ${a.subject}`).join('\n') : 'None Firing' })
  return e
}

async function updateStatusBoard(): Promise<void> {
  const ch = await channel(getSettings().discord.statusChannelId)
  if (!ch) return
  const key = `discord.statusMessage.${ch.id}`
  const id = kvGet<string>(key)
  const existing = id ? await ch.messages.fetch(id).catch(() => null) : null
  if (existing) await existing.edit({ embeds: [statusEmbed()] })
  else kvSet(key, (await ch.send({ embeds: [statusEmbed()] })).id)
}

// ---------- Reports ----------

function reportEmbed(r: Report): EmbedBuilder {
  const e = new EmbedBuilder().setTitle(r.title).setURL(DASHBOARD).setColor(0x8e8e93).setTimestamp(r.to)
  for (const s of r.sections) e.addFields({ name: s.name, value: s.lines.join('\n').slice(0, 1024) || '—' })
  return e
}

export async function sendReport(kind: ReportKind): Promise<boolean> {
  const ch = await channel(getSettings().discord.reportsChannelId)
  if (!ch) return false
  await ch.send({ embeds: [reportEmbed(buildReport(kind))] })
  return true
}

// ---------- commands ----------

const DURATIONS: Record<string, number> = { '1h': 1, '4h': 4, '24h': 24, '7d': 168 }

function commands() {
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
      .setDescription('Snooze an Alert Rule')
      .addStringOption((o) =>
        o
          .setName('rule')
          .setDescription('Alert Rule')
          .setRequired(true)
          .addChoices(...RULES.slice(0, 25).map((r) => ({ name: r.name.slice(0, 100), value: r.id }))),
      )
      .addStringOption((o) =>
        o
          .setName('duration')
          .setDescription('For how long')
          .setRequired(true)
          .addChoices(...Object.keys(DURATIONS).map((d) => ({ name: d, value: d }))),
      ),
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
      const sent = await sendReport(kind)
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
    case 'updates': {
      const u = updatesView().updates.sort((a, b) => Number(!!b.security) - Number(!!a.security))
      const reboot = rebootRequiredSince()
      const lines = u.slice(0, 30).map((x) => `${x.security ? '🛡️ ' : ''}\`${x.source}\` ${x.name}: ${x.from} → ${x.to}`)
      if (u.length > 30) lines.push(`…and ${u.length - 30} more on the Dashboard.`)
      if (reboot) lines.unshift(`⚠️ Reboot Required for ${fmtDuration(Date.now() - reboot)}`)
      return void (await i.reply({ ephemeral: true, content: (lines.length ? lines.join('\n') : 'Everything up to date.').slice(0, 2000) }))
    }
  }
}

async function onInteraction(i: Interaction): Promise<void> {
  if (!i.isChatInputCommand() && !i.isButton()) return
  const op = getSettings().discord.operatorUserId
  if (!op || i.user.id !== op) {
    await i.reply({ ephemeral: true, content: 'Only the Operator can use Sentinel.' }).catch(() => {})
    return
  }
  try {
    if (i.isChatInputCommand()) return await onCommand(i)
    const [kind, a, b] = i.customId.split(':')
    if (kind === 'ack') {
      const row = acknowledge(Number(a))
      await i.reply({ ephemeral: true, content: row ? `Acknowledged Alert #${row.id}.` : 'No such Alert.' })
    } else if (kind === 'snooze') {
      const until = Date.now() + Number(b) * 3_600_000
      snooze(a, until)
      await i.reply({ ephemeral: true, content: `Snoozed **${ruleName(a)}** until <t:${Math.floor(until / 1000)}:f>.` })
    }
  } catch (e) {
    log.error('Discord interaction failed:', e)
    if (i.isRepliable() && !i.replied) await i.reply({ ephemeral: true, content: `Failed: ${errMsg(e)}` }).catch(() => {})
  }
}

// ---------- lifecycle ----------

export async function startDiscord(): Promise<void> {
  if (!ENV.discordToken) {
    log.info('DISCORD_TOKEN is not set; the Discord bot is disabled.')
    return
  }
  client = new Client({ intents: [GatewayIntentBits.Guilds] })
  client.once(Events.ClientReady, async (c) => {
    ready = true
    log.info(`Discord: logged in as ${c.user.tag} in ${c.guilds.cache.size} guild(s)`)
    await registerCommands()
  })
  client.on(Events.ShardDisconnect, () => (ready = false))
  client.on(Events.ShardResume, () => (ready = true))
  client.on(Events.GuildCreate, () => void registerCommands())
  client.on(Events.InteractionCreate, (i) => void onInteraction(i))
  client.on(Events.Error, (e) => log.warn('Discord error:', errMsg(e)))
  onAlertEvent((e) => void onAlert(e).catch((err) => log.warn('Discord alert post failed:', errMsg(err))))
  let lastGuild = getSettings().discord.guildId
  setInterval(() => {
    if (!ready) return
    updateStatusBoard().catch((e) => log.warn('Status Board update failed:', errMsg(e)))
    const g = getSettings().discord.guildId
    if (g !== lastGuild) {
      lastGuild = g
      void registerCommands()
    }
  }, 60_000)
  await client.login(ENV.discordToken).catch((e) => log.error('Discord login failed:', errMsg(e)))
}

export async function stopDiscord(): Promise<void> {
  ready = false
  await client?.destroy()
}
