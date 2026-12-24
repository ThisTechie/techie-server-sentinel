// What Requesters are told about Jellyfin and Seerr: the Media Board and the bot's presence (docs/spec.md §9).
// The wording is written for them. Check Result details stay out of it: they can hold addresses and internals.
import type { PresenceScope, Status } from './types.ts'

export interface BoardPart {
  name: string
  status: Status
}

export interface BoardSection {
  status: Status
  summary: string
  parts: BoardPart[]
}

export interface MediaStatus {
  status: Status
  headline: string
  watching: BoardSection
  requesting: BoardSection
}

/** Whether Funnel publishes each app, or null when that could not be read. */
export type Published = { jellyfin: boolean; seerr: boolean } | null

const RANK: Record<Status, number> = { up: 0, unknown: 1, degraded: 2, down: 3 }
const worst = (all: Status[]): Status => all.reduce((a, b) => (RANK[b] > RANK[a] ? b : a), 'up')

export function mediaStatus(statusOf: (id: string) => Status, published: Published): MediaStatus {
  const part = (name: string, ...ids: string[]): BoardPart => ({ name, status: worst(ids.map(statusOf)) })
  const remote = (on: boolean | undefined, id: string): BoardPart => ({ name: 'Remote access', status: on === false ? 'down' : worst([statusOf('tailscale'), statusOf(id)]) })

  const jellyfin = part('Jellyfin', 'jellyfin')
  const library = part('Video library', 'synology')
  const jellyfinRemote = remote(published?.jellyfin, 'jellyfin-public')
  const watch = worst([jellyfin.status, library.status, jellyfinRemote.status])
  const watching: BoardSection = {
    status: watch,
    parts: [jellyfin, library, jellyfinRemote],
    summary:
      watch === 'up' ? 'Ready to watch.'
      : jellyfin.status === 'down' ? 'Jellyfin is offline.'
      : library.status === 'down' ? "The video library is offline, so nothing will play."
      : jellyfinRemote.status === 'down' ? "Jellyfin can't be reached over the internet."
      : watch === 'degraded' ? 'Jellyfin may be slow or drop out.'
      : "Jellyfin's status can't be checked right now.",
  }

  const seerr = part('Seerr', 'seerr')
  const seerrRemote = remote(published?.seerr, 'seerr-public')
  const pipeline = [part('Movies', 'radarr'), part('Shows', 'sonarr'), part('Search', 'prowlarr', 'flaresolverr'), part('Downloads', 'gluetun', 'qbittorrent')]
  const front = worst([seerr.status, seerrRemote.status])
  // Finished downloads are copied to the library, so they wait while it is offline.
  const behind = worst([...pipeline.map((p) => p.status), library.status])
  // Requests can still be made while the services behind Seerr are down; they just take longer.
  const request = worst([front, behind === 'down' ? 'degraded' : behind])
  const requesting: BoardSection = {
    status: request,
    parts: [seerr, seerrRemote, ...pipeline],
    summary:
      request === 'up' ? 'Ready for requests.'
      : seerr.status === 'down' ? "Seerr is offline, so requests can't be made."
      : seerrRemote.status === 'down' ? "Seerr can't be reached over the internet."
      : front === 'degraded' ? 'Seerr may be slow or drop out.'
      : request === 'degraded' ? 'You can still make requests, but new titles will be delayed.'
      : "Seerr's status can't be checked right now.",
  }

  const status = watch === 'down' ? 'down' : worst([watch, request === 'down' ? 'degraded' : request])
  const headline = status === 'up' ? 'Jellyfin and Seerr are up' : RANK[watch] >= RANK[request] ? watching.summary : requesting.summary
  return { status, headline, watching, requesting }
}

// ---------- presence ----------

export interface Presence {
  status: 'online' | 'idle' | 'dnd'
  text: string | null
}

const WORD: Record<Status, string> = { up: 'Up', degraded: 'Degraded', down: 'Down', unknown: 'Unknown' }
const DOT: Record<Status, Presence['status']> = { up: 'online', degraded: 'idle', down: 'dnd', unknown: 'idle' }

export function presenceFor(scope: PresenceScope, media: MediaStatus, services: { name: string; status: Status }[]): Presence {
  if (scope === 'off') return { status: 'online', text: null }
  if (scope === 'media') return { status: DOT[media.status], text: `${WORD[media.status]}: ${media.headline.replace(/\.$/, '')}`.slice(0, 128) }
  const status = worst(services.map((s) => s.status))
  if (status === 'up') return { status: 'online', text: 'Up: all services are running' }
  const names = services.filter((s) => s.status === status).map((s) => s.name)
  return { status: DOT[status], text: `${WORD[status]}: ${names.slice(0, 3).join(', ')}${names.length > 3 ? ` and ${names.length - 3} more` : ''}`.slice(0, 128) }
}

// ---------- keeping one message ----------

export interface BoardRef {
  channelId: string
  messageId: string
}

/** `gone` means the message no longer exists. Any other failure is `retry`, so a hiccup never posts a second board. */
export interface BoardPort {
  send(channelId: string): Promise<BoardRef | null>
  edit(ref: BoardRef): Promise<'ok' | 'gone' | 'retry'>
  remove(ref: BoardRef): Promise<'ok' | 'gone' | 'retry'>
}

/** Edits the board in place, posts it if missing, and removes it from a channel it has been moved out of. */
export async function syncBoard(channelId: string, ref: BoardRef | null, port: BoardPort, save: (ref: BoardRef | null) => void): Promise<void> {
  if (ref && ref.channelId !== channelId) {
    if ((await port.remove(ref)) === 'retry') return
    save((ref = null))
  }
  if (!channelId) return
  if (ref) {
    if ((await port.edit(ref)) !== 'gone') return
    save(null)
  }
  const posted = await port.send(channelId)
  if (posted) save(posted)
}
