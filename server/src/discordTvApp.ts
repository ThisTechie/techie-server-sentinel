// The Discord message that offers a new version of the TV App, edited in place as it is installed or
// skipped (docs/spec.md §22).
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, type ButtonInteraction } from 'discord.js'
import { ENV } from './config.ts'
import { getSettings, kvGet, kvSet } from './db.ts'
import type { Messenger, Payload } from './discordMedia.ts'
import { skipTvApp, startTvInstall, TvAppError, tvAppView, tvInUse } from './tvApp.ts'
import type { TvAppView } from './types.ts'
import { errMsg, log } from './util.ts'

interface Posted {
  version: string
  ref: { channelId: string; messageId: string }
  /** What the message last showed, so that it is edited only when that changes. */
  shown: string
}
const KEY = 'discord.tvApp'
const COLOR = { offer: 0x7fa7c9, done: 0x32d74b, failed: 0xffb020, over: 0x8e8e93 }

const row = (...b: ButtonBuilder[]) => [new ActionRowBuilder<ButtonBuilder>().addComponents(...b)]
const button = (id: string, label: string, style: ButtonStyle) => new ButtonBuilder().setCustomId(id).setLabel(label).setStyle(style)

export function tvAppPayload(v: TvAppView, version: string, mention: boolean): Payload {
  const op = getSettings().discord.operatorUserId
  const e = new EmbedBuilder().setTitle(`${v.name} ${version} for the TV`).setURL(`https://${ENV.tailnetName}:${ENV.dashboardPort}/updates`)
  const payload = (color: number, text: string, components: Payload['components'] = []): Payload => ({
    content: mention && op ? `<@${op}>` : undefined,
    embeds: [e.setColor(color).setDescription(text)],
    components,
    allowedMentions: { users: mention && op ? [op] : [] },
  })
  const attempt = v.install?.version === version ? v.install : null
  if (attempt && !attempt.endedAt) return payload(COLOR.offer, attempt.message)
  if (v.installed?.version === version) return payload(COLOR.done, 'Installed.')
  if (v.offered !== version) return payload(COLOR.over, v.skipped === version ? 'Skipped. The Updates page can offer it again.' : 'No longer on offer.')
  const lines = [`The TV has ${v.installed!.version}. Released <t:${Math.floor(v.latest!.publishedAt / 1000)}:R>. [Release notes](${v.latest!.notes})`]
  if (attempt) lines.push('', `**Last try:** ${attempt.message}`)
  else lines.push('', 'It is downloaded and checked. Turn the TV on before you install it.')
  return payload(attempt ? COLOR.failed : COLOR.offer, lines.join('\n'), row(button(`tv:ask:${version}`, attempt ? 'Try again' : 'Install', ButtonStyle.Primary), button(`tv:skip:${version}`, 'Skip this version', ButtonStyle.Secondary)))
}

let syncing = false
let again = false
/** Posts the offer once, and keeps the message up to date. A failure is tried again at the next call. */
export async function syncTvApp(m: Messenger): Promise<void> {
  if (syncing) return void (again = true)
  syncing = true
  try {
    do {
      again = false
      await sync(m)
    } while (again)
  } finally {
    syncing = false
  }
}

async function sync(m: Messenger): Promise<void> {
  const v = tvAppView()
  if (!v) return
  const posted = kvGet<Posted>(KEY)
  if (posted) {
    const p = tvAppPayload(v, posted.version, false)
    const shown = JSON.stringify(p)
    if (shown !== posted.shown && (await m.edit(posted.ref, p)) !== 'retry') kvSet(KEY, { ...posted, shown })
  }
  const channel = getSettings().discord.alertsChannelId
  if (!v.offered || v.offered === posted?.version || !channel) return
  const ref = await m.toChannel(channel, tvAppPayload(v, v.offered, true))
  if (typeof ref === 'object') kvSet(KEY, { version: v.offered, ref, shown: JSON.stringify(tvAppPayload(v, v.offered, false)) })
}

/** Installing asks first, in a reply only the Operator sees. */
export async function onTvAppButton(i: ButtonInteraction): Promise<void> {
  const [, action, version] = i.customId.split(':')
  if (action === 'cancel') return void (await i.update({ content: 'Cancelled.', components: [] }))
  try {
    if (action === 'skip') {
      skipTvApp(version)
      return void (await i.reply({ ephemeral: true, content: `Skipped ${version}. You will be told about the next version.` }))
    }
    if (action === 'ask') {
      await i.deferReply({ ephemeral: true })
      const warning = (await tvInUse()) ?? "Anything open on the TV may be interrupted. Sentinel can't see apps such as Netflix."
      return void (await i.editReply({ content: `Install ${version} on the TV now? ${warning}`, components: row(button(`tv:install:${version}`, 'Yes, install it', ButtonStyle.Primary), button('tv:cancel', 'Cancel', ButtonStyle.Secondary)) }))
    }
    if (action !== 'install') return
    await i.deferUpdate()
    const { message, done } = await startTvInstall(version, true, 'Discord')
    // The install goes on even if this reply cannot be edited.
    await i.editReply({ content: message, components: [] }).catch((e) => log.warn('TV App reply failed:', errMsg(e)))
    await i.editReply({ content: await done, components: [] })
  } catch (e) {
    if (!(e instanceof TvAppError)) throw e
    const content = `${e.message}.`
    if (i.deferred) await i.editReply({ content, components: [] })
    else await i.reply({ ephemeral: true, content })
  }
}
