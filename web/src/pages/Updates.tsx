import { Fragment, useState } from 'react'
import { ago, api, duration, useSnapshot, type HowTo, type PendingUpdate } from '../api'
import { TvApp } from '../TvApp'
import { Loading } from './Overview'

export default function Updates() {
  const { snap } = useSnapshot()
  const [checking, setChecking] = useState(false)
  const [showAll, setShowAll] = useState<Record<string, boolean>>({})
  const [showReboot, setShowReboot] = useState(false)
  if (!snap) return <Loading />
  const { updates, updateSources, rebootRequiredSince } = snap
  const security = updates.filter((u) => u.security)
  const checkNow = () => {
    setChecking(true)
    void api.checkUpdates().finally(() => window.setTimeout(() => setChecking(false), 15_000))
  }
  return (
    <div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 16, marginBottom: 8 }}>
        <h1 className="page" style={{ margin: 0 }}>Updates</h1>
        <button className="btn" onClick={checkNow} disabled={checking}>{checking ? 'Checking…' : 'Check now'}</button>
      </div>
      <p className="muted" style={{ marginTop: 0, marginBottom: 16 }}>
        Select <InfoGlyph /> on an update to see the commands that apply it. Sentinel only shows them; you run them on the Host. Only the TV's app can be installed from here.
      </p>
      {rebootRequiredSince && (
        <div className="banner" role="status" style={{ flexWrap: 'wrap' }}>
          <strong>Reboot required.</strong>
          <span style={{ flex: 1 }}>An update installed {duration(Date.now() - rebootRequiredSince)} ago takes effect after a restart. Sentinel never reboots the Host itself.</span>
          <button className="btn" aria-expanded={showReboot} onClick={() => setShowReboot((v) => !v)}>How to reboot</button>
          {showReboot && (
            <div style={{ flexBasis: '100%' }}>
              <HowToBox howTo={{ commands: ['sudo reboot'], notes: ['Every Watched Service goes Down for a minute or two. The Dashboard and the Discord bot come back on their own.'] }} />
            </div>
          )}
        </div>
      )}

      {security.length > 0 && (
        <section className="panel table-wrap" style={{ marginBottom: 16, borderColor: 'var(--degraded)' }} aria-labelledby="h-sec">
          <h2 id="h-sec">Security updates <span className="aside">{security.length} pending. unattended-upgrades normally installs apt ones within a day.</span></h2>
          <UpdateTable rows={security} showSource />
        </section>
      )}

      <div className="grid cols-2">
        {updateSources.map((src) => {
          const rows = updates.filter((u) => u.source === src.id && !u.security)
          const secCount = updates.filter((u) => u.source === src.id && u.security).length
          const allOpen = !!showAll[src.id]
          return (
            <section className="panel table-wrap" key={src.id} aria-labelledby={`u-${src.id}`}>
              <h2 id={`u-${src.id}`} style={{ display: 'flex', alignItems: 'baseline', gap: 8 }}>
                {src.name} <span className="aside" style={{ flex: 1 }}>checked {ago(src.lastChecked)}</span>
                {src.howToAll && (
                  <button className="btn small" aria-expanded={allOpen} onClick={() => setShowAll((s) => ({ ...s, [src.id]: !allOpen }))}>
                    {allOpen ? 'Hide' : 'Update all'}
                  </button>
                )}
              </h2>
              {allOpen && src.howToAll && <HowToBox howTo={src.howToAll} />}
              {src.error && <p style={{ margin: '0 0 8px', color: 'var(--down)' }}>Last check failed: {src.error}</p>}
              {rows.length === 0 ? (
                <p className="muted" style={{ margin: 0 }}>
                  {!src.lastChecked ? 'Not checked yet.' : secCount ? `${secCount} security update${secCount > 1 ? 's' : ''}, listed above.` : 'Up to date.'}
                </p>
              ) : <UpdateTable rows={rows} />}
            </section>
          )
        })}
        <TvApp />
      </div>
    </div>
  )
}

function InfoGlyph() {
  return <span className="info-glyph" aria-hidden="true">i</span>
}

function UpdateTable({ rows, showSource }: { rows: PendingUpdate[]; showSource?: boolean }) {
  const [open, setOpen] = useState<string | null>(null)
  const cols = showSource ? 5 : 4
  return (
    <table>
      <thead>
        <tr><th>Name</th>{showSource && <th>Source</th>}<th>Installed</th><th>Available</th><th><span className="sr-only">How to update</span></th></tr>
      </thead>
      <tbody>
        {rows.map((u) => {
          const key = `${u.source}:${u.name}`
          const isOpen = open === key
          const id = `howto-${key.replace(/[^\w-]/g, '_')}`
          return (
            <Fragment key={key}>
              <tr>
                <td>{u.name}</td>
                {showSource && <td className="muted">{u.source}</td>}
                <td className="muted">{u.from}</td>
                <td>{u.to}</td>
                <td style={{ textAlign: 'right' }}>
                  {u.howTo && (
                    <button className="icon-btn" aria-expanded={isOpen} aria-controls={id} aria-label={`How to update ${u.name}`} title="How to update" onClick={() => setOpen(isOpen ? null : key)}>
                      <InfoGlyph />
                    </button>
                  )}
                </td>
              </tr>
              {isOpen && u.howTo && (
                <tr id={id} className="howto-row">
                  <td colSpan={cols}><HowToBox howTo={u.howTo} /></td>
                </tr>
              )}
            </Fragment>
          )
        })}
      </tbody>
    </table>
  )
}

function HowToBox({ howTo }: { howTo: HowTo }) {
  return (
    <div className="howto">
      {howTo.commands.length === 0 && <p className="muted" style={{ margin: 0 }}>No standard command.</p>}
      {howTo.commands.map((c) => <Command key={c} text={c} />)}
      {howTo.notes.length > 0 && (
        <ul>
          {howTo.notes.map((n) => <li key={n}>{n.split('`').map((part, i) => (i % 2 ? <code key={i}>{part}</code> : part))}</li>)}
        </ul>
      )}
    </div>
  )
}

function Command({ text }: { text: string }) {
  const [copied, setCopied] = useState(false)
  const copy = () =>
    void navigator.clipboard?.writeText(text).then(() => {
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1500)
    })
  return (
    <div className="cmd">
      <code>{text}</code>
      <button className="btn small" onClick={copy} aria-label={`Copy: ${text}`}>{copied ? 'Copied' : 'Copy'}</button>
    </div>
  )
}
