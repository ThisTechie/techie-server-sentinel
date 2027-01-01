// What Sentinel says about Requests on Discord: approval posts for the Operator, and
// Request Trackers and Ready Notices for Requesters (docs/spec.md §16).
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, escapeMarkdown, ModalBuilder, TextInputBuilder, TextInputStyle, type ButtonInteraction, type ModalSubmitInteraction } from 'discord.js'
import { createHash } from 'node:crypto'
import { ENV } from './config.ts'
import { getSettings } from './db.ts'
import {
  decide,
  DecisionError,
  mediaRecords,
  missingProfiles,
  NeedsConfirmation,
  outcomeOf,
  problemsOf,
  QUALITY_LABEL,
  saveRecord,
  setReachable,
  sizeOf,
  STAGE_LABEL,
  titleOf,
  type MediaRecord,
  type MessageRef,
} from './media.ts'
import type { MediaQuality, MediaStage, SizeRating } from './types.ts'
import { errMsg, log } from './util.ts'

export interface Payload {
  content?: string
  embeds: EmbedBuilder[]
  components: ActionRowBuilder<ButtonBuilder>[]
  allowedMentions: { users: string[] }
}

/** `refused` means Discord will not deliver it however often it is tried. */
export type SendResult = { channelId: string; messageId: string } | 'refused' | 'retry'
export type EditResult = 'ok' | 'gone' | 'retry'

export interface Messenger {
  toChannel(channelId: string, p: Payload): Promise<SendResult>
  toUser(userId: string, p: Payload): Promise<SendResult>
  edit(ref: Pick<MessageRef, 'channelId' | 'messageId'>, p: Payload): Promise<EditResult>
}

const BLUE = 0x7fa7c9
const COLOR: Record<MediaStage, number> = {
  pending: 0xffb020,
  approved: BLUE,
  waiting: 0x8e8e93,
  queued: BLUE,
  downloading: BLUE,
  transferring: BLUE,
  ready: 0x32d74b,
  denied: 0xff453a,
  removed: 0x8e8e93,
}
const RATING: Record<SizeRating, string> = { Light: '🟢', Heavy: '🟡', 'Too big': '🔴' }

const name = (r: MediaRecord) => `${titleOf(r)}${r.year ? ` (${r.year})` : ''}`.slice(0, 250)
const seasons = (r: MediaRecord) => (r.type === 'movie' ? 'Movie' : `Season${r.seasons.length === 1 ? '' : 's'} ${ranges(r.seasons)}`)

/** 1, 2, 3, 5 becomes "1–3, 5". */
export function ranges(n: number[]): string {
  const out: string[] = []
  for (let i = 0; i < n.length; i++) {
    const from = n[i]
    while (n[i + 1] === n[i] + 1) i++
    out.push(from === n[i] ? String(from) : `${from}–${n[i]}`)
  }
  return out.join(', ')
}

function base(r: MediaRecord): EmbedBuilder {
  const e = new EmbedBuilder().setTitle(name(r)).setColor(COLOR[r.stage])
  if (r.poster) e.setThumbnail(`https://image.tmdb.org/t/p/w342${r.poster}`)
  return e
}

// ---------- the Operator ----------

export function approvalPayload(r: MediaRecord, mention: boolean): Payload {
  const op = getSettings().discord.operatorUserId
  const e = base(r).setURL(`https://${ENV.tailnetName}:${ENV.dashboardPort}/media`)
  const lines = [`${seasons(r)}, requested by **${escapeMarkdown(r.requester)}** <t:${Math.floor(r.createdAt / 1000)}:R>`]
  const s = sizeOf(r)
  const pending = r.stage === 'pending'
  if (s) lines.push('', `**${s.headline}**`)
  if (s?.detail && pending) lines.push(`${s.rating ? `${RATING[s.rating]} **${s.rating}:** ` : ''}${s.detail}`)
  if (!pending) {
    lines.push('', `**${escapeMarkdown(outcomeOf(r))}**`)
    e.setColor(r.stage === 'denied' ? COLOR.denied : r.stage === 'removed' ? COLOR.removed : COLOR.ready)
  }
  e.setDescription(lines.join('\n')).setFooter({ text: `Request #${r.id}` })
  const missing = missingProfiles(r)
  const approve = (q: MediaQuality, size: string | null | undefined, style: ButtonStyle) =>
    new ButtonBuilder()
      .setCustomId(`media:approve:${r.id}:${q}`)
      .setLabel(`Approve ${QUALITY_LABEL[q]}${size ? ` · ${size}` : ''}`)
      .setStyle(style)
      .setDisabled(missing.includes(q))
  return {
    content: mention && op ? `<@${op}>` : undefined,
    embeds: [e],
    components: pending
      ? [
          new ActionRowBuilder<ButtonBuilder>().addComponents(
            approve('1080p', s?.gb1080, ButtonStyle.Success),
            approve('4k', s?.gb4k, ButtonStyle.Secondary),
            approve('any', null, ButtonStyle.Secondary),
            new ButtonBuilder().setCustomId(`media:deny:${r.id}`).setLabel('Deny').setStyle(ButtonStyle.Danger),
          ),
        ]
      : [],
    allowedMentions: { users: mention && op ? [op] : [] },
  }
}

const reply = (e: unknown) => (e instanceof DecisionError ? e.message : `Failed: ${errMsg(e)}`)

/** Buttons on approval posts. The caller has already checked this is the Operator. */
export async function onMediaButton(i: ButtonInteraction): Promise<void> {
  const [, action, id, q] = i.customId.split(':')
  if (action === 'deny') {
    const reason = new TextInputBuilder().setCustomId('reason').setLabel('Reason (optional, the Requester sees it)').setStyle(TextInputStyle.Paragraph).setRequired(false).setMaxLength(300)
    await i.showModal(new ModalBuilder().setCustomId(`media:deny:${id}`).setTitle('Deny this Request').addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(reason)))
    return
  }
  const confirmed = action === 'confirm'
  if (confirmed) await i.deferUpdate()
  else await i.deferReply({ ephemeral: true })
  try {
    const r = await decide(Number(id), q as MediaQuality, { confirmed })
    await i.editReply({ content: `${escapeMarkdown(name(r))}: ${outcomeOf(r)}.`, components: [] })
  } catch (e) {
    const ask = e instanceof NeedsConfirmation
    await i.editReply({
      content: ask ? `${e.message}. Approve it anyway?` : reply(e),
      components: ask
        ? [new ActionRowBuilder<ButtonBuilder>().addComponents(new ButtonBuilder().setCustomId(`media:confirm:${id}:${q}`).setLabel(`Yes, approve ${QUALITY_LABEL[q as MediaQuality]}`).setStyle(ButtonStyle.Danger))]
        : [],
    })
  }
}

export async function onMediaModal(i: ModalSubmitInteraction): Promise<void> {
  await i.deferReply({ ephemeral: true })
  try {
    const r = await decide(Number(i.customId.split(':')[2]), 'deny', { reason: i.fields.getTextInputValue('reason') })
    await i.editReply(`${escapeMarkdown(name(r))}: denied.`)
  } catch (e) {
    await i.editReply(reply(e))
  }
}

// ---------- Requesters ----------

const STEPS: MediaStage[] = ['pending', 'approved', 'queued', 'downloading', 'transferring', 'ready']

/** Rounded, because download speeds jump around: "about 25 min", "about 2½ hours". */
export function roughTime(seconds: number): string {
  const min = seconds / 60
  if (min < 1) return 'less than a minute'
  if (min < 10) return `about ${Math.ceil(min)} min`
  if (min < 57.5) return `about ${Math.round(min / 5) * 5} min`
  const half = Math.round(min / 30) / 2
  if (half < 24) return `about ${Math.floor(half) || ''}${half % 1 ? '½' : ''} hour${half === 1 ? '' : 's'}`
  const days = Math.round(min / 1440)
  return `about ${days} day${days === 1 ? '' : 's'}`
}

function copyNote(r: MediaRecord): string {
  const c = r.copy
  if (c?.phase === 'waiting') return 'Downloaded. Waiting to be copied to the library.'
  if (c?.phase === 'copied') return 'Copied to the library. Jellyfin is adding it now.'
  return `Downloaded. Now being copied to the library${c && r.type === 'tv' ? `: ${c.left} episode${c.left === 1 ? '' : 's'} to go` : ''}.`
}

/** What the Requester reads under the stage. Never the technical cause of a problem. */
export function trackerNote(r: MediaRecord): string {
  const problems = problemsOf(r).map((p) => p.rule)
  if (r.stage === 'ready') return r.total > r.have && r.type === 'tv' ? `${r.have} of ${r.total} episodes in Jellyfin. New ones are added as they air.` : 'You can watch it in Jellyfin now.'
  if (r.stage === 'pending') return 'Waiting for approval.'
  if (r.stage === 'waiting') return 'It is not out yet. It will be fetched once it is released.'
  if (r.stage === 'denied') return r.denyReason ? escapeMarkdown(r.denyReason) : 'This request was not approved.'
  if (r.stage === 'removed') return 'This request was removed.'
  const parts: string[] = []
  if (r.type === 'tv' && r.total && r.have) parts.push(`${r.have} of ${r.total} episodes in Jellyfin.`)
  if (problems.includes('request_failed')) parts.push('This one is delayed.')
  else if (r.stage === 'approved') parts.push(problems.length ? 'Still looking for a copy.' : 'Looking for a copy.')
  else if (problems.length) parts.push('This is taking longer than usual.')
  else if (r.stage === 'downloading') parts.push(r.secondsLeft ? `Download time left: ${roughTime(r.secondsLeft)}.` : "Download time left: can't tell yet.")
  else if (r.stage === 'queued') parts.push('Waiting for its turn to download.')
  else if (r.stage === 'transferring') parts.push(copyNote(r))
  return parts.join(' ')
}

export function trackerPayload(r: MediaRecord): Payload {
  const at = STEPS.indexOf(r.stage === 'waiting' ? 'approved' : r.stage)
  const pct = (r.stage === 'downloading' || r.stage === 'transferring') && r.progress !== null ? ` · ${Math.floor(r.progress * 100)}%` : ''
  const lines = [seasons(r), '', `**${STAGE_LABEL[r.stage]}${pct}**`]
  const note = trackerNote(r)
  if (note) lines.push(note)
  if (at >= 0) lines.push('', STEPS.map((s, i) => (i < at || r.stage === 'ready' ? `✅ ${STAGE_LABEL[s]}` : i === at ? `🔵 **${STAGE_LABEL[s]}**` : `▫️ ${STAGE_LABEL[s]}`)).join('\n'))
  return {
    embeds: [base(r).setAuthor({ name: 'Your request' }).setDescription(lines.join('\n')).setFooter({ text: `Request #${r.id} · This message updates by itself` })],
    components: [],
    allowedMentions: { users: [] },
  }
}

export function noticePayload(r: MediaRecord): Payload {
  const more = r.type === 'tv' && r.total > r.have ? `\n${r.have} of ${r.total} episodes are there; the rest will be added as they air.` : ''
  return {
    embeds: [base(r).setAuthor({ name: 'Ready to watch' }).setDescription(`${r.type === 'tv' ? `${seasons(r)} is` : 'It is'} now in Jellyfin. Enjoy!${more}`.replace(/^(Seasons .*) is/, '$1 are'))],
    components: r.jellyfinUrl
      ? [new ActionRowBuilder<ButtonBuilder>().addComponents(new ButtonBuilder().setLabel('Watch in Jellyfin').setStyle(ButtonStyle.Link).setURL(r.jellyfinUrl))]
      : [],
    allowedMentions: { users: [] },
  }
}

// ---------- keeping messages up to date ----------

const hashOf = (p: Payload) => createHash('sha1').update(JSON.stringify([p.embeds, p.components])).digest('hex')
const stageHash = (r: MediaRecord) => `${r.stage}|${r.copy?.phase ?? ''}|${r.have}|${r.denyReason ?? ''}`

async function syncApproval(r: MediaRecord, m: Messenger, now: number): Promise<void> {
  const s = getSettings()
  if (!r.approval) {
    if (r.stage !== 'pending' || !s.media.approvals || !s.discord.requestsChannelId) return
    // Give the title and size a few minutes to load before posting without them.
    if ((!r.title || !r.length) && now - r.firstSeen < 5 * 60_000) return
    const p = approvalPayload(r, true)
    const sent = await m.toChannel(s.discord.requestsChannelId, p)
    if (typeof sent === 'object') r.approval = { ...sent, hash: hashOf(p), at: now }
    return
  }
  // Free space changes constantly, so a waiting post is refreshed only now and then.
  if (r.approval.hash === 'done' || (r.stage === 'pending' && now - r.approval.at < 30 * 60_000)) return
  const p = approvalPayload(r, false)
  const hash = hashOf(p)
  if (hash !== r.approval.hash && (await m.edit(r.approval, p)) === 'retry') return
  r.approval = { ...r.approval, hash: r.stage === 'pending' ? hash : 'done', at: now }
}

const lastStage = new Map<number, string>()

async function syncRequester(r: MediaRecord, m: Messenger, now: number): Promise<void> {
  const s = getSettings().media
  const user = s.requesters[r.requesterId]
  if (!r.messages || !s.messages || !user) return
  if (!r.trackerOff && (r.title || now - r.firstSeen > 5 * 60_000)) {
    const p = trackerPayload(r)
    const hash = hashOf(p)
    if (!r.tracker) {
      const sent = await m.toUser(user, p)
      if (typeof sent === 'object') {
        r.tracker = { ...sent, hash, at: now }
        setReachable(user, true)
      } else if (sent === 'refused') {
        r.trackerOff = true
        setReachable(user, false)
        log.warn(`Requester ${r.requesterId} can't be messaged on Discord`)
      }
      lastStage.set(r.id, stageHash(r))
    } else if (hash !== r.tracker.hash && (lastStage.get(r.id) !== stageHash(r) || now - r.tracker.at >= 60_000)) {
      const res = await m.edit(r.tracker, p)
      if (res === 'gone') r.trackerOff = true
      if (res === 'ok') {
        r.tracker = { ...r.tracker, hash, at: now }
        lastStage.set(r.id, stageHash(r))
      }
    }
  }
  if (r.readyAt && !r.noticeDone) {
    const sent = await m.toUser(user, noticePayload(r))
    if (sent !== 'retry') r.noticeDone = true
    if (sent === 'refused') setReachable(user, false)
  }
}

let syncing: Promise<void> | null = null
let again = false

/** Sends and edits whatever is out of date. Calls made while it runs cause one more pass. */
export function syncMedia(m: Messenger): Promise<void> {
  if (syncing) {
    again = true
    return syncing
  }
  syncing = (async () => {
    do {
      again = false
      for (const r of mediaRecords()) {
        const settled = r.closedAt && Date.now() - r.closedAt > 7 * 86_400_000
        if (r.backlog || settled) continue
        try {
          await syncApproval(r, m, Date.now())
          await syncRequester(r, m, Date.now())
        } catch (e) {
          log.warn(`Discord messages for Request ${r.id} failed:`, errMsg(e))
        }
        saveRecord(r)
      }
    } while (again)
  })().finally(() => (syncing = null))
  return syncing
}

export function testPayload(): Payload {
  return {
    embeds: [new EmbedBuilder().setColor(BLUE).setTitle('Test message').setDescription("You'll get updates here about the movies and shows you request.")],
    components: [],
    allowedMentions: { users: [] },
  }
}
