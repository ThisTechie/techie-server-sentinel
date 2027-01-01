import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import type { Release, TvIo, TvPower } from './tvApp.ts'
import type { Payload } from './discordMedia.ts'

process.env.SENTINEL_DB = path.join(os.tmpdir(), `sentinel-tvapp-test-${process.pid}.sqlite3`)
process.env.SENTINEL_TV_HOST = '192.0.2.10'
process.env.SENTINEL_TV_DIR = path.join(os.tmpdir(), `sentinel-tvapp-test-${process.pid}`)
const { checkTvApp, installProblem, parseRelease, parseWidget, setTvAppInterval, skipTvApp, startTvInstall, TvAppError, TvInUse, tvAppNews, tvAppView, unskipTvApp, versionIn } = await import('./tvApp.ts')
const { syncTvApp, tvAppPayload } = await import('./discordTvApp.ts')
const { getSettings, saveSettings } = await import('./db.ts')

const DAY = 86_400_000
const SHA = 'a'.repeat(64)
const release = (version: string): Release => ({ version, publishedAt: 1_700_000_000_000, url: '', sha256: SHA, notes: 'https://example.com/notes' })

/** A TV, GitHub and a clock that do what the test says. */
const tv = {
  t: 1_800_000_000_000, has: '3.2.0' as string | null, latest: '3.2.0', power: 'on' as TvPower, playing: null as string | null, asked: 0, prepared: [] as string[],
  /** Holds an install until the test lets it finish. */
  gate: Promise.resolve(),
  fail: '' as '' | 'latest' | 'prepare' | 'install' | 'silent',
}
const io: TvIo = {
  now: () => tv.t,
  latest: async () => { tv.asked++; if (tv.fail === 'latest') throw new Error('no network'); return release(tv.latest) },
  prepare: async (r) => { if (tv.fail === 'prepare') throw new Error('bad checksum'); tv.prepared.push(r.version) },
  power: async () => tv.power,
  installed: async () => tv.has,
  install: async (r) => { await tv.gate; if (tv.fail === 'install') throw new Error('the TV is out of space.'); if (tv.fail === 'silent') return undefined; return (tv.has = r.version) },
  playing: async () => tv.playing,
}
const check = (force = false) => checkTvApp(force, io)
const asset = (name: string, more = {}) => ({ name, size: 15_000_000, digest: `sha256:${SHA}`, browser_download_url: `https://github.com/Moonfin-Client/Smart-TV/releases/download/x/${name}`, ...more })
const github = (tag: string, ...assets: ReturnType<typeof asset>[]) => ({ tag_name: tag, published_at: '2026-12-17T18:37:18Z', html_url: 'https://github.com/Moonfin-Client/Smart-TV/releases/tag/x', assets })

test('a release is taken only when it is what is expected', () => {
  const r = parseRelease(github('3.2.0', asset('Moonfin_Tizen_Oblong_v3.2.0.wgt'), asset('Moonfin_Tizen_Regular_v3.2.0.wgt')))
  assert.equal(r.version, '3.2.0')
  assert.match(r.url, /Regular_v3\.2\.0\.wgt$/)
  assert.equal(parseRelease(github('v2.9.0', asset('Moonfin_Tizen_Regular_2.9.0.wgt'))).version, '2.9.0')
  const name = 'Moonfin_Tizen_Regular_v3.2.0.wgt'
  assert.throws(() => parseRelease(github('3.2.0; rm -rf', asset(name))), /unexpected version/)
  assert.throws(() => parseRelease(github('../3', asset(name))), /unexpected version/)
  assert.throws(() => parseRelease(github('3.2.0', asset('Moonfin_Tizen_Oblong_v3.2.0.wgt'))), /no package/)
  assert.throws(() => parseRelease(github('3.2.0', asset(name, { digest: null }))), /no checksum/)
  assert.throws(() => parseRelease(github('3.2.0', asset(name, { size: 5e9 }))), /unexpected size/)
  assert.throws(() => parseRelease(github('3.2.0', asset(name, { browser_download_url: 'https://example.com/x' }))), /unexpected address/)
})

test('the package says which app and version it is', () => {
  const xml = '<?xml version="1.0" encoding="UTF-8"?>\n<widget xmlns="x" id="http://moonfin.org/tizen" version="3.2.0" viewmodes="maximized">\n<tizen:application id="MoonfinApp.moonfin" package="MoonfinApp" required_version="3.0"/>'
  assert.deepEqual(parseWidget(xml), { id: 'MoonfinApp.moonfin', version: '3.2.0' })
  assert.deepEqual(parseWidget(''), { id: '', version: '' })
})

test("the version is found in the TV's list of apps", () => {
  const app = (id: string, version: string) =>
    [`--------------app_id                                =${id}-------------`, `--------------app_version                           =${version}-------------`, `--------------app_tizen_id                          =${id}-------------`, '-'.repeat(93)].join('\n')
  const list = ['get app list...', 'apps count: 2', app('AprZAARz4r.Jellyfin', '0.1.0'), app('MoonfinApp.moonfin', '3.2.0')].join('\n')
  assert.equal(versionIn(list), '3.2.0')
  assert.equal(versionIn(app('AprZAARz4r.Jellyfin', '0.1.0')), null)
  assert.throws(() => versionIn("error: failed to connect to remote target '192.0.2.10'"), /didn't list/)
})

test('a failed install is explained', () => {
  const signing = 'Author certficate: /home/developer/author.p12\nDistributor1 certificate : /x.p12\n'
  assert.match(installProblem(`${signing}app_id[MoonfinApp.moonfin] download failed[116]`), /out of space/)
  assert.match(installProblem(`${signing}install failed[118, -11], reason: Author certificate not match :`), /another certificate/)
  assert.match(installProblem(`${signing}install failed[118, -12], reason: Check certificate error : :Invalid certificate chain`), /didn't accept/)
  assert.match(installProblem(`${signing}error: failed to connect to remote target '192.0.2.10'`), /refused the connection/)
  assert.equal(installProblem(`${signing}install failed[9]\nTotal time: 00:00:06`), 'install failed[9]')
  assert.match(installProblem(signing), /no reason/)
})

test('it checks as often as the Operator chose, and a failed check is tried again after an hour', async () => {
  await check()
  assert.equal(tv.asked, 1)
  assert.equal(tvAppView()!.installed!.version, '3.2.0')
  assert.equal(tvAppView()!.offered, null, 'up to date')
  assert.equal(tvAppNews(), null, 'nothing to tell a phone')
  for (const [interval, days] of [['daily', 1], ['weekly', 7], ['biweekly', 14], ['monthly', 30]] as const) {
    setTvAppInterval(interval)
    const before: number = tv.asked
    tv.t += days * DAY - 60_000
    await check()
    assert.equal(tv.asked, before, `${interval}: not yet`)
    tv.t += 60_000
    await check()
    assert.equal(tv.asked, before + 1, interval)
  }
  assert.throws(() => setTvAppInterval('hourly'), TvAppError)
  assert.throws(() => setTvAppInterval('constructor'), TvAppError)
  setTvAppInterval('daily')
  tv.t += DAY
  tv.fail = 'latest'
  await check()
  assert.equal(tvAppView()!.error, 'no network')
  const before: number = tv.asked
  tv.t += 600_000
  await check()
  assert.equal(tv.asked, before)
  tv.fail = ''
  tv.t += 3_000_000
  await check()
  assert.equal(tv.asked, before + 1)
  assert.equal(tvAppView()!.error, null)
})

test('an update is offered only once it is downloaded and checked, even while the TV is off', async () => {
  Object.assign(tv, { latest: '3.3.0', power: 'off', fail: 'prepare' })
  await check(true)
  assert.equal(tvAppView()!.latest!.version, '3.3.0')
  assert.equal(tvAppView()!.offered, null)
  assert.equal(tvAppView()!.error, 'bad checksum')
  tv.fail = ''
  tv.t += 3_600_000
  await check()
  assert.equal(tvAppView()!.offered, '3.3.0')
  assert.deepEqual(tv.prepared, ['3.3.0'])
  assert.deepEqual(Object.keys(tvAppNews()!).sort(), ['install', 'installed', 'latest', 'name', 'offered'])
})

test('a skipped version stays quiet, and can be offered again', () => {
  assert.throws(() => skipTvApp('9.9.9'), TvAppError)
  skipTvApp('3.3.0')
  assert.equal(tvAppView()!.offered, null)
  assert.equal(tvAppView()!.skipped, '3.3.0')
  unskipTvApp()
  assert.equal(tvAppView()!.offered, '3.3.0')
})

test('Discord gets one message, edited through to the end', async () => {
  saveSettings({ ...getSettings(), discord: { ...getSettings().discord, alertsChannelId: '123456', operatorUserId: '654321' } })
  const sent: Payload[] = []
  const edits: Payload[] = []
  let online = false
  const m = {
    toChannel: async (_: string, p: Payload) => (online ? (sent.push(p), { channelId: '123456', messageId: '1' }) : ('retry' as const)),
    toUser: async () => 'retry' as const,
    edit: async (_: unknown, p: Payload) => (edits.push(p), 'ok' as const),
  }
  const text = (p?: Payload) => p?.embeds[0].data.description ?? ''
  await syncTvApp(m)
  assert.equal(sent.length, 0)
  online = true
  await syncTvApp(m)
  await Promise.all([syncTvApp(m), syncTvApp(m)])
  assert.equal(sent.length, 1)
  assert.equal(sent[0].content, '<@654321>')
  assert.equal(sent[0].components.length, 1)
  assert.equal(edits.length, 0)

  tv.power = 'off'
  assert.match(await (await startTvInstall('3.3.0', true, 'Discord', io)).done, /TV is off/)
  await syncTvApp(m)
  assert.match(text(edits.at(-1)), /Last try.*TV is off/)
  assert.equal(edits.at(-1)!.components.length, 1)

  Object.assign(tv, { power: 'on', playing: 'Jellyfin' })
  await assert.rejects(startTvInstall('3.3.0', false, 'the Dashboard', io), TvInUse)
  await assert.rejects(startTvInstall('3.2.9', true, 'Discord', io), TvAppError)
  let finish = () => {}
  tv.gate = new Promise((r) => (finish = r))
  const { done } = await startTvInstall('3.3.0', true, 'the Dashboard', io)
  await syncTvApp(m)
  assert.match(text(edits.at(-1)), /^Installing/)
  assert.equal(edits.at(-1)!.components.length, 0)
  await assert.rejects(startTvInstall('3.3.0', true, 'Discord', io), /already being installed/)
  assert.throws(() => skipTvApp('3.3.0'), TvAppError)
  finish()
  assert.equal(await done, 'Moonfin 3.3.0 is installed.')
  await syncTvApp(m)
  assert.equal(text(edits.at(-1)), 'Installed.')
  assert.equal(tvAppView()!.offered, null)
  assert.equal(sent.length, 1)
})

test('a failed install keeps the offer, and a TV that refuses installs is explained', async () => {
  Object.assign(tv, { latest: '3.4.0', fail: 'install', playing: null })
  await check(true)
  assert.match(await (await startTvInstall('3.4.0', false, 'the Dashboard', io)).done, /not installed: the TV is out of space/)
  assert.equal(tvAppView()!.offered, '3.4.0')
  assert.equal(tvAppView()!.install!.ok, false)
  tv.t += 600_000
  await check()
  assert.equal(tvAppView()!.installed!.at, tv.t, 'the TV is asked again, as the install may have got through')
  tv.power = 'closed'
  assert.match(await (await startTvInstall('3.4.0', false, 'the Dashboard', io)).done, /Developer mode/)
  const p = tvAppPayload(tvAppView()!, '3.3.5', false)
  assert.equal(p.components.length, 0, 'an old message has no buttons left')
})

test('a TV that takes the package but does not answer is asked again, and the result put right', async () => {
  const install = async () => (await startTvInstall('3.4.0', false, 'the app', io)).done
  for (const [has, ok, says] of [['3.3.0', false, /reports version 3\.3\.0/], ['3.4.0', true, /3\.4\.0 is installed/]] as const) {
    Object.assign(tv, { power: 'on', fail: 'silent' })
    assert.match(await install(), /didn't say which version/)
    assert.equal(tvAppView()!.install!.ok, null)
    assert.ok(tvAppView()!.install!.endedAt, 'it is not under way')
    tv.has = has
    tv.t += 600_000
    await check()
    assert.equal(tvAppView()!.install!.ok, ok)
    assert.match(tvAppView()!.install!.message, says)
  }
})

test('skipping a version after a failed try leaves nothing to show', async () => {
  Object.assign(tv, { latest: '3.5.0', fail: 'install' })
  await check(true)
  await (await startTvInstall('3.5.0', false, 'the app', io)).done
  assert.equal(tvAppNews()!.install!.ok, false)
  skipTvApp('3.5.0')
  assert.equal(tvAppNews(), null)
  unskipTvApp()
})

test('an install waits for a check that is under way', async () => {
  Object.assign(tv, { latest: '3.6.0', fail: '', prepared: [] })
  let answer = () => {}
  const held = new Promise<void>((r) => (answer = r))
  const checking = checkTvApp(true, { ...io, latest: async () => (await held, io.latest()) })
  await new Promise((r) => setTimeout(r, 10))
  const { done } = await startTvInstall('3.5.0', false, 'the app', { ...io, install: async (r) => (tv.prepared.push(`installs ${r.version}`), io.install(r)) })
  answer()
  assert.match(await done, /3\.5\.0 is installed/)
  await checking
  assert.deepEqual(tv.prepared, ['3.6.0', '3.5.0', 'installs 3.5.0'])
})

test('a Host without unzip is told so', async () => {
  const body = Buffer.from('a package')
  const name = 'Moonfin_Tizen_Regular_v4.0.0.wgt'
  const real = { fetch: globalThis.fetch, path: process.env.PATH }
  globalThis.fetch = (async (url: string) => {
    if (url.includes('api.github.com')) return Response.json(github('4.0.0', asset(name, { digest: `sha256:${createHash('sha256').update(body).digest('hex')}` })))
    if (url.endsWith(name)) return new Response(body)
    throw new Error('the TV is off')
  }) as typeof fetch
  process.env.PATH = ''
  try {
    await checkTvApp(true)
  } finally {
    globalThis.fetch = real.fetch
    process.env.PATH = real.path
  }
  assert.match(tvAppView()!.error!, /unzip is not installed/)
  assert.notEqual(tvAppView()!.offered, '4.0.0')
})

test('nothing is offered when the app is not on the TV', async () => {
  Object.assign(tv, { has: null, power: 'on', fail: '' })
  await check(true)
  assert.deepEqual(tvAppView()!.installed!.version, null)
  assert.equal(tvAppView()!.offered, null)
})
