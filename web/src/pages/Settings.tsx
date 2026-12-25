import { useEffect, useState, type ReactNode } from 'react'
import { ago, api, useSnapshot, type MediaRequester, type PhonesView, type RuleSetting, type Settings as SettingsT, type SettingsPayload, type Severity } from '../api'
import { Backups } from './Backups'
import { Loading } from './Overview'

const SECTIONS = ['Alert rules', 'Notifications', 'Phones', 'Reports', 'Media requests', 'Watched services', 'Storage', 'Backups', 'Public exposure', 'Sensors', 'Check intervals', 'Access and secrets'] as const
type Section = (typeof SECTIONS)[number]
const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'] as const
const REPORT_SECTIONS = [
  ['uptime', 'Service uptime'],
  ['alerts', 'Alerts'],
  ['peaks', 'Resource peaks'],
  ['storage', 'Storage and Fill Forecasts'],
  ['updates', 'Pending Updates'],
] as const

function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="field">
      <span>{label}</span>
      <span>{children}</span>
      {hint && <span className="hint">{hint}</span>}
    </label>
  )
}

function Num({ value, onChange, step = 1, min = 0, label }: { value: number; onChange: (v: number) => void; step?: number; min?: number; label?: string }) {
  return <input type="number" value={value} step={step} min={min} aria-label={label} onChange={(e) => onChange(e.target.value === '' ? 0 : Number(e.target.value))} />
}

function holdLabel(s: number): string {
  if (!s) return 'none'
  return s % 60 ? `${s} s` : `${s / 60} min`
}

function Requesters({ linked, onLink }: { linked: Record<string, string>; onLink: (id: number, discordId: string) => void }) {
  const [people, setPeople] = useState<MediaRequester[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [results, setResults] = useState<Record<number, string>>({})
  useEffect(() => {
    api.requesters().then(setPeople).catch((e: Error) => setError(e.message))
  }, [])
  if (error) return <p role="alert">{error}</p>
  if (!people) return <p className="muted">Loading people from Seerr…</p>
  const test = async (p: MediaRequester) => {
    const say = (text: string) => setResults((r) => ({ ...r, [p.id]: text }))
    say('Sending…')
    try {
      const { result } = await api.testMessage(linked[p.id] ?? '')
      say(result === 'sent' ? 'Sent' : result === 'refused' ? "Can't be messaged. Check the ID, that they share a Guild with Sentinel, and that they allow direct messages." : 'The bot is not connected to Discord.')
    } catch (e) {
      say((e as Error).message)
    }
  }
  return (
    <div className="table-wrap">
      <table>
        <thead><tr><th>Seerr user</th><th>Discord user ID</th><th>Test</th></tr></thead>
        <tbody>
          {people.map((p) => {
            const id = linked[p.id] ?? ''
            const status = results[p.id] ?? (id && id === p.discordId && p.reachable === false ? "Can't be messaged" : id && id === p.discordId && p.reachable ? 'Can be messaged' : '')
            return (
              <tr key={p.id}>
                <td>{p.name}</td>
                <td><input type="text" inputMode="numeric" value={id} placeholder="Not linked" aria-label={`Discord user ID for ${p.name}`} style={{ width: 200 }} onChange={(e) => onLink(p.id, e.target.value.trim())} /></td>
                <td>
                  <button className="btn small" disabled={!id} onClick={() => void test(p)}>Send test message</button>{' '}
                  <span role="status" className="muted">{status}</span>
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

function Phones() {
  const [view, setView] = useState<PhonesView | null>(null)
  const [status, setStatus] = useState<{ err: boolean; text: string } | null>(null)
  const run = (p: Promise<PhonesView>, done?: string) =>
    p.then((v) => (setView(v), setStatus(done ? { err: false, text: done } : null))).catch((e: Error) => setStatus({ err: true, text: e.message }))
  useEffect(() => void run(api.phones()), [])
  return (
    <>
      <h2>Phones <span className="aside">Alerts sent to the Android app</span></h2>
      {status && <p role="status" style={{ color: status.err ? 'var(--down)' : undefined }}>{status.text}</p>}
      {view && !view.configured && <p className="muted">Not set up. The README's "Phone" section says how.</p>}
      {view?.configured && !view.phones.length && <p className="muted">No phones yet. Turn Alerts on in the app to add one.</p>}
      {view?.waitingSince && <p>Firebase is not taking messages. The oldest was queued {ago(view.waitingSince)}.</p>}
      {view?.phones.map((p) => (
        <div key={p.id} style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap', padding: '8px 0' }}>
          <span style={{ flex: 1 }}>{p.name} <span className="muted">Last message {ago(p.lastSentAt)}</span></span>
          <button className="btn" onClick={() => run(api.testPhone(p.id), `Sent a test message to ${p.name}.`)}>Send test</button>
          <button className="btn" onClick={() => window.confirm(`Stop sending Alerts to ${p.name}?`) && run(api.removePhone(p.id))}>Remove</button>
        </div>
      ))}
      <h2>Without Tailscale <span className="aside">Phones that can use Sentinel from the internet</span></h2>
      {view && !view.remote.address && <p className="muted">Not set up. The README's "Phone without Tailscale" section says how.</p>}
      {view?.remote.address && !view.remote.phones.length && <p className="muted">No phones yet. Turn on Use without Tailscale in the app to add one.</p>}
      {view?.remote.phones.map((p) => (
        <div key={p.id} style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap', padding: '8px 0' }}>
          <span style={{ flex: 1 }}>{p.name} <span className="muted">Added {ago(p.addedAt)}, last used {ago(p.lastUsedAt)}</span></span>
          <button className="btn" onClick={() => window.confirm(`Stop ${p.name} from using Sentinel without Tailscale?`) && run(api.unpairPhone(p.id), `${p.name} can no longer be used without Tailscale.`)}>Remove</button>
        </div>
      ))}
      {!!view?.remote.phones.length && <p className="muted">If you lose a phone, remove it here and above. It stops working at once.</p>}
    </>
  )
}

export default function Settings() {
  const { snap } = useSnapshot()
  const [section, setSection] = useState<Section>('Alert rules')
  const [payload, setPayload] = useState<SettingsPayload | null>(null)
  const [draft, setDraft] = useState<SettingsT | null>(null)
  const [status, setStatus] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null)
  const [saving, setSaving] = useState(false)

  const load = () =>
    api
      .settings()
      .then((p) => {
        setPayload(p)
        setDraft(structuredClone(p.settings))
      })
      .catch((e: Error) => setStatus({ kind: 'err', text: e.message }))
  useEffect(() => void load(), [])

  if (!snap || !payload || !draft) return status ? <p role="alert">{status.text}</p> : <Loading />

  const dirty = JSON.stringify(draft) !== JSON.stringify(payload.settings)
  const set = (f: (d: SettingsT) => void) => {
    setDraft((d) => {
      const n = structuredClone(d!)
      f(n)
      return n
    })
    setStatus(null)
  }
  const setRule = (i: number, patch: Partial<RuleSetting>) => set((d) => Object.assign(d.rules[i], patch))
  const ruleInfo = (id: string) => payload.rules.find((r) => r.id === id)
  const save = async () => {
    setSaving(true)
    try {
      const p = await api.saveSettings(draft, payload.revision)
      setPayload(p)
      setDraft(structuredClone(p.settings))
      setStatus({ kind: 'ok', text: 'Saved.' })
    } catch (e) {
      setStatus({ kind: 'err', text: (e as Error).message })
    } finally {
      setSaving(false)
    }
  }

  const saveBar = (extra?: ReactNode) => (
    <div className="save-bar">
      {status && (
        <span role="status" style={{ alignSelf: 'center', color: status.kind === 'err' ? 'var(--down)' : undefined }} className={status.kind === 'ok' ? 'muted' : undefined}>
          {status.text}
        </span>
      )}
      {dirty && !status && <span className="muted" style={{ alignSelf: 'center' }}>Unsaved changes</span>}
      {extra}
      {dirty && <button className="btn" onClick={() => setDraft(structuredClone(payload.settings))}>Discard</button>}
      <button className="btn primary" onClick={save} disabled={!dirty || saving}>{saving ? 'Saving…' : 'Save changes'}</button>
    </div>
  )

  const channels = payload.discordChannels
  const channelSelect = (label: string, key: 'alertsChannelId' | 'reportsChannelId' | 'statusChannelId' | 'requestsChannelId', hint?: string) => (
    <Field label={label} hint={hint}>
      <select value={draft.discord[key]} onChange={(e) => set((d) => void (d.discord[key] = e.target.value))} disabled={!channels.length}>
        <option value="">{channels.length ? 'Not set' : 'Connect the bot and pick a Guild first'}</option>
        {channels.map((c) => <option key={c.id} value={c.id}>#{c.name}</option>)}
        {draft.discord[key] && !channels.some((c) => c.id === draft.discord[key]) && <option value={draft.discord[key]}>{draft.discord[key]}</option>}
      </select>
    </Field>
  )

  const exposureKeys = [...new Set([...snap.exposures.map((e) => e.address), ...draft.approvedExposures, ...(payload.access.gate ? [payload.access.gate] : [])])]
  const dashKey = (k: string) => k.split('/')[0] === payload.access.address.split(':').pop()

  return (
    <div>
      <h1 className="page">Settings</h1>
      <div className="settings">
        <nav aria-label="Settings sections">
          {SECTIONS.map((s) => (
            <button key={s} aria-current={section === s} onClick={() => setSection(s)}>{s}</button>
          ))}
        </nav>

        <div className="panel" style={{ minWidth: 0 }}>
          {section === 'Alert rules' && (
            <>
              <h2>Alert rules <span className="aside">An Alert fires when the condition holds for the whole hold time.</span></h2>
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr><th>On</th><th>Rule</th><th>Threshold</th><th>Severity</th><th>Hold</th><th>Mention</th></tr>
                  </thead>
                  <tbody>
                    {draft.rules.map((r, i) => {
                      const info = ruleInfo(r.id)
                      const name = info?.name ?? r.id
                      return (
                        <tr key={r.id} style={r.enabled ? undefined : { opacity: 0.5 }}>
                          <td><input type="checkbox" aria-label={`Enable ${name}`} checked={r.enabled} onChange={(e) => setRule(i, { enabled: e.target.checked })} /></td>
                          <td>
                            <strong>{name}</strong>
                            <div className="muted" style={{ fontSize: '0.85rem' }}>{info?.condition.replace('{t}', String(r.threshold ?? ''))}</div>
                          </td>
                          <td>
                            {r.threshold === null ? <span className="muted">–</span> : (
                              <span style={{ whiteSpace: 'nowrap' }}>
                                <Num value={r.threshold} onChange={(v) => setRule(i, { threshold: v })} label={`Threshold for ${name}`} /> {info?.unit}
                              </span>
                            )}
                          </td>
                          <td>
                            <select aria-label={`Severity for ${name}`} value={r.severity} onChange={(e) => setRule(i, { severity: e.target.value as Severity })}>
                              <option>Info</option><option>Warning</option><option>Critical</option>
                            </select>
                          </td>
                          <td style={{ whiteSpace: 'nowrap' }}>
                            <Num value={r.holdSeconds} step={10} onChange={(v) => setRule(i, { holdSeconds: v })} label={`Hold seconds for ${name}`} /> s
                            <div className="faint" style={{ fontSize: '0.8rem' }}>{holdLabel(r.holdSeconds)}</div>
                          </td>
                          <td>
                            <select aria-label={`Mention for ${name}`} value={r.mention} onChange={(e) => setRule(i, { mention: e.target.value as RuleSetting['mention'] })}>
                              <option value="policy">Follow policy ({draft.mentionPolicy[r.severity] ? 'yes' : 'no'})</option>
                              <option value="always">Always mention</option>
                              <option value="never">Never mention</option>
                            </select>
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
              {saveBar()}
            </>
          )}

          {section === 'Notifications' && (
            <>
              <h2>Notifications</h2>
              <h3 className="section-title" style={{ fontSize: '1rem' }}>Mention Policy</h3>
              <p className="muted" style={{ marginTop: 0 }}>Which Severities @mention you in Discord. Each Alert Rule can override this.</p>
              {(['Critical', 'Warning', 'Info'] as Severity[]).map((s) => (
                <Field key={s} label={s}>
                  <span className="toggle">
                    <input type="checkbox" checked={draft.mentionPolicy[s]} onChange={(e) => set((d) => void (d.mentionPolicy[s] = e.target.checked))} />
                    Mention me
                  </span>
                </Field>
              ))}
              <Field label="Critical reminders" hint="Until you Acknowledge the Alert.">
                <select value={draft.reminderMinutes} onChange={(e) => set((d) => void (d.reminderMinutes = Number(e.target.value)))}>
                  <option value={15}>Every 15 min</option><option value={30}>Every 30 min</option><option value={60}>Every hour</option><option value={0}>Off</option>
                </select>
              </Field>
              <Field label="Send Resolved messages">
                <span className="toggle"><input type="checkbox" checked={draft.resolvedMessages} onChange={(e) => set((d) => void (d.resolvedMessages = e.target.checked))} /> Yes</span>
              </Field>
              <h3 className="section-title" style={{ fontSize: '1rem', marginTop: 16 }}>Discord</h3>
              {!payload.access.botTokenSet && (
                <p className="muted">The bot is off: DISCORD_TOKEN is not set in .env on the Host.</p>
              )}
              {payload.access.botTokenSet && !snap.discord.connected && <p style={{ color: 'var(--degraded)' }}>The bot is not connected to Discord.</p>}
              <Field label="Guild">
                <select value={draft.discord.guildId} onChange={(e) => set((d) => void (d.discord.guildId = e.target.value))} disabled={!payload.discordGuilds.length}>
                  <option value="">{payload.discordGuilds.length ? 'Pick a Guild' : 'Invite the bot to a Guild first'}</option>
                  {payload.discordGuilds.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
                </select>
              </Field>
              {draft.discord.guildId !== payload.settings.discord.guildId && <p className="muted">Save to load this Guild's channels.</p>}
              {channelSelect('Alerts channel', 'alertsChannelId')}
              {channelSelect('Reports channel', 'reportsChannelId')}
              {channelSelect('Status Board channel', 'statusChannelId', 'Sentinel keeps one message here and edits it every minute.')}
              <Field label="Bot presence" hint="Online when up, Idle when degraded, Do Not Disturb when down. Everyone who shares a Guild with Sentinel sees it.">
                <select value={draft.presence} onChange={(e) => set((d) => void (d.presence = e.target.value as SettingsT['presence']))}>
                  <option value="media">Follow Jellyfin and Seerr</option><option value="all">Follow every Watched Service</option><option value="off">Always online</option>
                </select>
              </Field>
              <Field label="Operator Discord user ID" hint="Commands and buttons from anyone else are ignored. In Discord: Settings, Advanced, Developer Mode, then right-click yourself and Copy User ID.">
                <input type="text" value={draft.discord.operatorUserId} inputMode="numeric" onChange={(e) => set((d) => void (d.discord.operatorUserId = e.target.value.trim()))} />
              </Field>
              {saveBar()}
            </>
          )}

          {section === 'Reports' && (
            <>
              <h2>Reports</h2>
              <Field label="Daily Report">
                <span className="toggle">
                  <input type="checkbox" checked={draft.reports.daily} onChange={(e) => set((d) => void (d.reports.daily = e.target.checked))} /> At{' '}
                  <input type="time" value={draft.reports.dailyTime} aria-label="Report time" onChange={(e) => set((d) => void (d.reports.dailyTime = e.target.value))} />
                </span>
              </Field>
              <Field label="Weekly Report" hint="Sent at the same time as the daily Report.">
                <span className="toggle">
                  <input type="checkbox" checked={draft.reports.weekly} onChange={(e) => set((d) => void (d.reports.weekly = e.target.checked))} /> On{' '}
                  <select value={draft.reports.weeklyDay} aria-label="Weekly Report day" onChange={(e) => set((d) => void (d.reports.weeklyDay = e.target.value as SettingsT['reports']['weeklyDay']))}>
                    {DAYS.map((x) => <option key={x}>{x}</option>)}
                  </select>
                </span>
              </Field>
              <Field label="Include" hint="Sections in each Report.">
                <span style={{ display: 'flex', flexWrap: 'wrap', gap: 12 }}>
                  {REPORT_SECTIONS.map(([k, label]) => (
                    <span className="toggle" key={k}>
                      <input type="checkbox" checked={draft.reports.sections[k]} onChange={(e) => set((d) => void (d.reports.sections[k] = e.target.checked))} /> {label}
                    </span>
                  ))}
                </span>
              </Field>
              {saveBar(
                <button
                  className="btn"
                  onClick={() =>
                    api
                      .reportNow('daily')
                      .then((r) => setStatus(r.sent ? { kind: 'ok', text: 'Daily Report posted to Discord.' } : { kind: 'err', text: 'Discord is not set up, so nothing was posted.' }))
                      .catch((e: Error) => setStatus({ kind: 'err', text: e.message }))
                  }
                >
                  Send a Report now
                </button>,
              )}
            </>
          )}

          {section === 'Media requests' && (
            <>
              <h2>Media requests <span className="aside">From Seerr, through qBittorrent, to Jellyfin</span></h2>
              {!payload.mediaConfigured && <p style={{ color: 'var(--degraded)' }}>Off: SEERR_API_KEY is not set in .env on the Host.</p>}
              <Field label="Approve from Discord" hint="Posts each new Request with Approve and Deny buttons. You can always decide on the Media page.">
                <span className="toggle"><input type="checkbox" checked={draft.media.approvals} onChange={(e) => set((d) => void (d.media.approvals = e.target.checked))} /> Post new Requests</span>
              </Field>
              {channelSelect('Requests channel', 'requestsChannelId')}
              <Field label="Media Board channel" hint="One message, kept up to date, showing your users whether Jellyfin and Seerr work. Pick a channel in any Guild Sentinel is in. Changing this deletes the old message.">
                <select value={draft.discord.mediaBoardChannelId} onChange={(e) => set((d) => void (d.discord.mediaBoardChannelId = e.target.value))} disabled={!payload.discordGuilds.length}>
                  <option value="">Off</option>
                  {payload.discordGuilds.map((g) => (
                    <optgroup key={g.id} label={g.name}>
                      {g.channels.map((c) => <option key={c.id} value={c.id} disabled={!c.canPost}>#{c.name}{c.canPost ? '' : " (Sentinel can't post here)"}</option>)}
                    </optgroup>
                  ))}
                  {draft.discord.mediaBoardChannelId && !payload.discordGuilds.some((g) => g.channels.some((c) => c.id === draft.discord.mediaBoardChannelId)) && (
                    <option value={draft.discord.mediaBoardChannelId}>{draft.discord.mediaBoardChannelId}</option>
                  )}
                </select>
              </Field>
              <Field label="Message Requesters" hint="A message that follows their Request, then another when it is ready to watch.">
                <span className="toggle"><input type="checkbox" checked={draft.media.messages} onChange={(e) => set((d) => void (d.media.messages = e.target.checked))} /> Send direct messages</span>
              </Field>
              <h3 className="section-title" style={{ fontSize: '1rem', marginTop: 16 }}>Size rating</h3>
              <p className="muted" style={{ marginTop: 0 }}>The 1080p download as a share of free space on the server's disk. Too big asks you to confirm.</p>
              <Field label="Heavy from"><span><Num value={draft.media.heavyPct} min={1} label="Heavy from, percent" onChange={(v) => set((d) => void (d.media.heavyPct = v))} /> %</span></Field>
              <Field label="Too big above"><span><Num value={draft.media.tooBigPct} min={1} label="Too big above, percent" onChange={(v) => set((d) => void (d.media.tooBigPct = v))} /> %</span></Field>
              <h3 className="section-title" style={{ fontSize: '1rem', marginTop: 16 }}>Alert me after</h3>
              <p className="muted" style={{ marginTop: 0 }}>Severity and mentions for these are under Alert rules.</p>
              {draft.rules.map((r, i) => {
                const info = ruleInfo(r.id)
                if (!r.id.startsWith('request_') || r.threshold === null || !info) return null
                return (
                  <Field key={r.id} label={info.name.replace('Request ', '')} hint={info.condition.replace('{t}', String(r.threshold))}>
                    <span><Num value={r.threshold} label={info.name} onChange={(v) => setRule(i, { threshold: v })} /> {info.unit === 'h' ? 'hours' : 'minutes'}</span>
                  </Field>
                )
              })}
              {payload.mediaConfigured && (
                <>
                  <h3 className="section-title" style={{ fontSize: '1rem', marginTop: 16 }}>Requesters</h3>
                  <p className="muted" style={{ marginTop: 0 }}>Link each person to Discord to send them messages, starting with their next Request.</p>
                  <Requesters
                    linked={draft.media.requesters}
                    onLink={(id, v) =>
                      set((d) => {
                        if (v) d.media.requesters[id] = v
                        else delete d.media.requesters[id]
                      })
                    }
                  />
                </>
              )}
              {saveBar()}
            </>
          )}

          {section === 'Watched services' && (
            <>
              <h2>Watched services <span className="aside">Grouped as shown on Overview</span></h2>
              <div className="table-wrap">
                <table>
                  <thead><tr><th>Service</th><th>Group</th><th>Kind</th><th>Critical Service</th><th>Alerts</th><th>Alert after</th></tr></thead>
                  <tbody>
                    {snap.services.map((s) => {
                      const cfg = draft.services[s.id] ?? { group: 'host', critical: false, alerts: 'all' as const }
                      const patch = (p: Partial<typeof cfg>) => set((d) => void (d.services[s.id] = { ...cfg, ...p }))
                      return (
                        <tr key={s.id}>
                          <td>{s.name}</td>
                          <td>
                            <select value={cfg.group} aria-label={`Group for ${s.name}`} onChange={(e) => patch({ group: e.target.value })}>
                              {draft.groups.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
                            </select>
                          </td>
                          <td className="muted">{s.kind}</td>
                          <td><input type="checkbox" checked={cfg.critical} aria-label={`${s.name} is critical`} onChange={(e) => patch({ critical: e.target.checked })} /></td>
                          <td>
                            <select value={cfg.alerts} aria-label={`Alerts for ${s.name}`} onChange={(e) => patch({ alerts: e.target.value as typeof cfg.alerts })}>
                              <option value="all">Down and Degraded</option>
                              <option value="down">Down only</option>
                              <option value="none">None</option>
                            </select>
                          </td>
                          <td style={{ whiteSpace: 'nowrap' }}>
                            <input
                              type="number"
                              min={1}
                              max={1440}
                              placeholder="–"
                              value={cfg.alertAfterMinutes ?? ''}
                              disabled={cfg.alerts === 'none'}
                              aria-label={`Minutes ${s.name} must be Down before its Alert`}
                              onChange={(e) => patch({ alertAfterMinutes: e.target.value === '' ? null : Number(e.target.value) })}
                            />{' '}
                            min
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
              <p className="muted">
                "Alert after" is how long a service must be Down before its Alert. Leave it empty to use the Watched Service Down rule, now {draft.rules.find((r) => r.id === 'service_down')?.threshold ?? 3} failed checks in a row.
              </p>
              <h3 className="section-title" style={{ fontSize: '1rem', marginTop: 16 }}>Group names</h3>
              {draft.groups.map((g, i) => (
                <Field key={g.id} label={g.id}>
                  <input type="text" value={g.name} onChange={(e) => set((d) => void (d.groups[i].name = e.target.value))} />
                </Field>
              ))}
              {saveBar()}
            </>
          )}

          {section === 'Storage' && (
            <>
              <h2>Storage <span className="aside">Whichever threshold trips first</span></h2>
              {snap.volumes.map((v) => {
                const cfg = draft.volumes[v.mount]
                if (!cfg) return null
                const patch = (p: Partial<typeof cfg>) => set((d) => void (d.volumes[v.mount] = { ...cfg, ...p }))
                return (
                  <fieldset key={v.mount} style={{ border: '1px solid var(--enamel)', borderRadius: 6, marginBottom: 12 }}>
                    <legend style={{ padding: '0 6px', fontWeight: 600 }}>{v.name} <span className="muted">({v.device})</span></legend>
                    <Field label="Warning when free is below">
                      <span><Num value={cfg.warnPct} onChange={(x) => patch({ warnPct: x })} /> % or <Num value={cfg.warnGb} step={0.05} onChange={(x) => patch({ warnGb: x })} /> GB</span>
                    </Field>
                    <Field label="Critical when free is below">
                      <span><Num value={cfg.critPct} onChange={(x) => patch({ critPct: x })} /> % or <Num value={cfg.critGb} step={0.05} onChange={(x) => patch({ critGb: x })} /> GB</span>
                    </Field>
                    <Field label="Fill Forecast alert">
                      <span className="toggle">
                        <input type="checkbox" checked={cfg.forecast} onChange={(e) => patch({ forecast: e.target.checked })} /> Warn when full within{' '}
                        <Num value={cfg.forecastDays} min={1} onChange={(x) => patch({ forecastDays: x })} /> days
                      </span>
                    </Field>
                  </fieldset>
                )
              })}
              <p className="muted">The Synology share is a Network Mount. While it cannot be reached, its free space is unknown, so no new Alert is raised and an open one stays.</p>
              {saveBar()}
            </>
          )}

          {section === 'Public exposure' && (
            <>
              <h2>Public exposure <span className="aside">Published to the internet by Tailscale Funnel</span></h2>
              {exposureKeys.length === 0 ? (
                <p className="muted">Funnel publishes nothing.</p>
              ) : (
                <table>
                  <thead><tr><th>Port and path</th><th>Serves</th><th>Published now</th><th>Approved</th></tr></thead>
                  <tbody>
                    {exposureKeys.map((k) => {
                      const live = snap.exposures.find((e) => e.address === k)
                      return (
                        <tr key={k}>
                          <td>:{k}</td>
                          <td>{live?.serves ?? <span className="muted">–</span>}</td>
                          <td>{live ? 'Yes' : <span className="muted">No</span>}</td>
                          <td>
                            <input
                              type="checkbox"
                              aria-label={`Approve ${k}`}
                              disabled={dashKey(k)}
                              checked={draft.approvedExposures.includes(k)}
                              onChange={(e) =>
                                set((d) => void (d.approvedExposures = e.target.checked ? [...d.approvedExposures, k] : d.approvedExposures.filter((x) => x !== k)))
                              }
                            />
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              )}
              <p className="muted">Anything published that is not approved raises a Critical Alert. Sentinel's own Dashboard can never be approved.</p>
              {saveBar()}
            </>
          )}

          {section === 'Sensors' && (
            <>
              <h2>Sensors</h2>
              <table>
                <thead><tr><th>Source</th><th>Now</th><th>Shown as</th><th>Visible</th></tr></thead>
                <tbody>
                  {snap.sensors.map((s) => {
                    const cfg = draft.sensors[s.id] ?? { label: s.label, visible: s.visible }
                    return (
                      <tr key={s.id}>
                        <td className="muted">{s.source} · {s.id}</td>
                        <td>{s.value === null ? <span className="muted">no reading</span> : `${Math.round(s.value)} °C`}</td>
                        <td><input type="text" value={cfg.label} aria-label={`Name for ${s.id}`} onChange={(e) => set((d) => void (d.sensors[s.id] = { ...cfg, label: e.target.value }))} /></td>
                        <td><input type="checkbox" checked={cfg.visible} aria-label={`Show ${s.id}`} onChange={(e) => set((d) => void (d.sensors[s.id] = { ...cfg, visible: e.target.checked }))} /></td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
              <p className="muted">Video sensors always read 0 °C on this Host. Identifying the Other sensors is planned; see docs/future/sensor-labelling.md.</p>
              {saveBar()}
            </>
          )}

          {section === 'Backups' && <Backups />}

          {section === 'Check intervals' && (
            <>
              <h2>Check intervals</h2>
              {(
                [
                  ['Service Checks', 'serviceSeconds', 'seconds'],
                  ['Synology connection', 'synologySeconds', 'seconds'],
                  ['Synology timeout', 'synologyTimeoutSeconds', 'seconds'],
                  ['Public addresses', 'publicSeconds', 'seconds'],
                  ['apt and security updates', 'aptHours', 'hours'],
                  ['Firmware, snap, images, Tailscale, Netdata', 'otherUpdatesHours', 'hours'],
                  ['Funnel exposure', 'funnelMinutes', 'minutes'],
                  ['Drive health', 'smartHours', 'hours'],
                ] as const
              ).map(([label, k, unit]) => (
                <Field key={k} label={label}>
                  <span><Num value={draft.intervals[k]} min={1} onChange={(x) => set((d) => void (d.intervals[k] = x))} /> {unit}</span>
                </Field>
              ))}
              {saveBar()}
            </>
          )}

          {section === 'Phones' && <Phones />}

          {section === 'Access and secrets' && (
            <>
              <h2>Access and secrets</h2>
              <dl className="kv">
                <dt>Dashboard address</dt><dd>{payload.access.address} (tailnet only)</dd>
                <dt>Allowed Tailscale login</dt><dd>{payload.access.login}</dd>
                <dt>Discord bot token</dt><dd>{payload.access.botTokenSet ? 'Set in .env' : 'Not set'}</dd>
                <dt>Dead-man's switch</dt><dd>{payload.access.deadmanSet ? `Set in .env, last ping ${ago(payload.access.deadmanLastPing)}` : 'Not set'}</dd>
              </dl>
              <p className="muted">Secrets can only be changed in the .env file on the Host. They are never shown or editable here.</p>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
