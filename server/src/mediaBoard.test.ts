import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mediaStatus, presenceFor, syncBoard, type BoardPort, type BoardRef, type Published } from './mediaBoard.ts'
import type { Status } from './types.ts'

const both = { jellyfin: true, seerr: true }
const at = (s: Record<string, Status>, published: Published = both) => mediaStatus((id) => s[id] ?? 'up', published)
const overall = (s: Record<string, Status>, published?: Published) => {
  const m = at(s, published)
  return [m.status, m.watching.status, m.requesting.status]
}

test('Media Board: each dependency has the right effect', () => {
  assert.deepEqual(overall({}), ['up', 'up', 'up'])
  assert.deepEqual(overall({ jellyfin: 'down' }), ['down', 'down', 'up'])
  assert.deepEqual(overall({ synology: 'down' }), ['down', 'down', 'degraded'])
  assert.deepEqual(overall({ tailscale: 'down' }), ['down', 'down', 'down'])
  assert.deepEqual(overall({ seerr: 'down' }), ['degraded', 'up', 'down'])
  for (const id of ['radarr', 'sonarr', 'prowlarr', 'flaresolverr', 'gluetun', 'qbittorrent']) assert.deepEqual(overall({ [id]: 'down' }), ['degraded', 'up', 'degraded'], id)
  assert.deepEqual(overall({ jellyfin: 'degraded' }), ['degraded', 'degraded', 'up'])
  assert.deepEqual(overall({ amp: 'down', plex: 'down', bazarr: 'down' }), ['up', 'up', 'up'])
})

test('Media Board: Funnel, Unknown and the headline', () => {
  assert.deepEqual(overall({}, { jellyfin: false, seerr: true }), ['down', 'down', 'up'])
  assert.deepEqual(overall({}, { jellyfin: true, seerr: false }), ['degraded', 'up', 'down'])
  assert.deepEqual(overall({}, null), ['up', 'up', 'up'])
  assert.deepEqual(overall({ 'jellyfin-public': 'down' }), ['down', 'down', 'up'])
  assert.deepEqual(overall({ 'seerr-public': 'down' }), ['degraded', 'up', 'down'])
  assert.deepEqual(overall({ jellyfin: 'unknown' }), ['unknown', 'unknown', 'up'])
  assert.equal(at({ jellyfin: 'down', seerr: 'down' }).headline, 'Jellyfin is offline.')
  assert.equal(at({ qbittorrent: 'down' }).headline, 'You can still make requests, but new titles will be delayed.')
  assert.equal(at({ seerr: 'down' }).headline, "Seerr is offline, so requests can't be made.")
})

test('presence: Online, Idle and Do Not Disturb', () => {
  const media = (s: Record<string, Status>) => presenceFor('media', at(s), [{ name: 'AMP', status: 'down' }])
  assert.deepEqual(media({}), { status: 'online', text: 'Up: Jellyfin and Seerr are up' })
  assert.equal(media({ gluetun: 'down' }).status, 'idle')
  assert.deepEqual(media({ jellyfin: 'down' }), { status: 'dnd', text: 'Down: Jellyfin is offline' })
  assert.deepEqual(presenceFor('all', at({}), [{ name: 'AMP', status: 'down' }, { name: 'Plex', status: 'degraded' }]), { status: 'dnd', text: 'Down: AMP' })
  assert.deepEqual(presenceFor('off', at({ jellyfin: 'down' }), []), { status: 'online', text: null })
})

test('the Media Board stays one message', async () => {
  let ref: BoardRef | null = null
  let result: 'ok' | 'gone' | 'retry' = 'ok'
  const calls: string[] = []
  const port: BoardPort = {
    async send(c) { calls.push(`send ${c}`); return { channelId: c, messageId: String(calls.length) } },
    async edit(r) { calls.push(`edit ${r.messageId}`); return result },
    async remove(r) { calls.push(`remove ${r.messageId}`); return result },
  }
  const step = async (channel: string) => { calls.length = 0; await syncBoard(channel, ref, port, (r) => (ref = r)); return [...calls] }
  assert.deepEqual(await step(''), [])
  assert.deepEqual(await step('a'), ['send a'])
  assert.deepEqual(await step('a'), ['edit 1'])
  result = 'retry'
  assert.deepEqual(await step('a'), ['edit 1'], 'a failed edit posts nothing')
  assert.deepEqual(await step('b'), ['remove 1'], 'waits until the old one is removed')
  result = 'gone'
  assert.deepEqual(await step('a'), ['edit 1', 'send a'], 'a deleted board is posted again')
  result = 'ok'
  assert.deepEqual(await step('b'), ['remove 2', 'send b'])
  assert.deepEqual(await step(''), ['remove 2'])
  assert.equal(ref, null)
})
