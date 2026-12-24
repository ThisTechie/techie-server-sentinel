import { useCallback, useEffect, useState } from 'react'
import { ago, api, duration, NeedsConfirmation, type MediaQuality, type MediaRequestView, type MediaView, type TorrentView } from '../api'
import { Loading } from './Overview'

const QUALITIES: [MediaQuality, string][] = [['1080p', '1080p'], ['4k', '4K'], ['any', 'Any']]

function bytes(n: number): string {
  if (n >= 1e12) return `${(n / 1e12).toFixed(1)} TB`
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)} GB`
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)} MB`
  return `${Math.round(n / 1e3)} kB`
}

function seasons(r: MediaRequestView): string {
  if (r.type === 'movie') return 'Movie'
  const out: string[] = []
  for (let i = 0; i < r.seasons.length; i++) {
    const from = r.seasons[i]
    while (r.seasons[i + 1] === r.seasons[i] + 1) i++
    out.push(from === r.seasons[i] ? String(from) : `${from}–${r.seasons[i]}`)
  }
  return `Season${r.seasons.length === 1 ? '' : 's'} ${out.join(', ')}`
}

function Title({ r }: { r: MediaRequestView }) {
  return <div className="title">{r.title}{r.year && <span className="muted"> ({r.year})</span>}</div>
}

function Poster({ r }: { r: MediaRequestView }) {
  return r.poster ? <img className="poster" src={`https://image.tmdb.org/t/p/w154${r.poster}`} alt="" loading="lazy" /> : <div className="poster" aria-hidden />
}

function Links({ r }: { r: MediaRequestView }) {
  return <>{r.links.map((l) => <a key={l.name} className="btn small" href={l.url} target="_blank" rel="noreferrer">{l.name}</a>)}</>
}

/** A Pending Request with its Size Summary and the Operator's choices. */
function Decision({ r, onDone }: { r: MediaRequestView; onDone: () => void }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [confirm, setConfirm] = useState<{ q: MediaQuality; label: string; why: string } | null>(null)
  const [denying, setDenying] = useState(false)
  const [reason, setReason] = useState('')

  const act = async (p: () => Promise<unknown>, q?: MediaQuality, label = '') => {
    setBusy(true)
    setError(null)
    try {
      await p()
    } catch (e) {
      if (e instanceof NeedsConfirmation && q) setConfirm({ q, label, why: e.message })
      else setError((e as Error).message)
    } finally {
      setBusy(false)
      onDone()
    }
  }
  const size = { '1080p': r.size?.gb1080, '4k': r.size?.gb4k, any: null }

  return (
    <div className="request">
      <Poster r={r} />
      <div>
        <Title r={r} />
        <div className="meta">{seasons(r)}. Requested by {r.requester} {ago(r.createdAt)}.</div>
        {r.size && <div className="size"><strong>{r.size.headline}</strong></div>}
        {r.size?.detail && (
          <div className="size">
            {r.size.rating && <span className={`rating ${r.size.rating.replace(' ', '-')}`}>{r.size.rating}:</span>} {r.size.detail}
          </div>
        )}
        {confirm ? (
          <div className="choices">
            <span>{confirm.why}. Approve it anyway?</span>
            <button className="btn danger" disabled={busy} onClick={() => void act(() => api.decide(r.id, confirm.q, { confirmed: true }).then(() => setConfirm(null)))}>Yes, approve {confirm.label}</button>
            <button className="btn" disabled={busy} onClick={() => setConfirm(null)}>Cancel</button>
          </div>
        ) : denying ? (
          <form className="choices" onSubmit={(e) => { e.preventDefault(); void act(() => api.decide(r.id, 'deny', { reason })) }}>
            <input type="text" autoFocus value={reason} maxLength={300} placeholder="Reason (optional, the Requester sees it)" aria-label="Reason for denying" onChange={(e) => setReason(e.target.value)} />
            <button className="btn danger" disabled={busy}>Deny</button>
            <button type="button" className="btn" disabled={busy} onClick={() => setDenying(false)}>Cancel</button>
          </form>
        ) : (
          <div className="choices">
            {QUALITIES.map(([q, label]) => {
              const missing = r.missingProfiles.includes(q)
              return (
                <button key={q} className={`btn${q === '1080p' ? ' primary' : ''}`} disabled={busy || missing} title={missing ? 'This quality profile was not found' : undefined} onClick={() => void act(() => api.decide(r.id, q), q, label)}>
                  Approve {label}{size[q] && ` · ${size[q]}`}
                </button>
              )
            })}
            <button className="btn danger" disabled={busy} onClick={() => setDenying(true)}>Deny</button>
          </div>
        )}
        {error && <div role="alert" className="error">{error}</div>}
      </div>
    </div>
  )
}

function Torrents({ list }: { list: TorrentView[] }) {
  if (!list.length) return <p className="muted" style={{ margin: 0 }}>qBittorrent has no torrents.</p>
  return (
    <table>
      <thead>
        <tr><th>Torrent</th><th>State</th><th style={{ minWidth: 140 }}>Progress</th><th className="num">Down</th><th className="num">Up</th><th className="num">Left</th><th className="num">Size</th></tr>
      </thead>
      <tbody>
        {list.map((t) => (
          <tr key={t.hash}>
            <td className="torrent">
              {t.request ? <><strong>{t.request.title}</strong> <span className="muted">for {t.request.requester}</span><div className="faint">{t.name}</div></> : t.name}
            </td>
            <td style={t.bad ? { color: 'var(--down)' } : undefined}>{t.state}</td>
            <td>
              <div className="progress" role="progressbar" aria-label={t.name} aria-valuenow={Math.floor(t.progress * 100)} aria-valuemin={0} aria-valuemax={100}><i style={{ width: `${t.progress * 100}%` }} /></div>
              <span className="muted">{Math.floor(t.progress * 100)}%</span>
            </td>
            <td className="num">{t.downBps ? `${bytes(t.downBps)}/s` : '–'}</td>
            <td className="num">{t.upBps ? `${bytes(t.upBps)}/s` : '–'}</td>
            <td className="num">{t.etaSeconds === null ? '–' : t.etaSeconds < 60 ? 'under 1 min' : duration(t.etaSeconds * 1000)}</td>
            <td className="num">{bytes(t.sizeBytes)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}

export default function Media() {
  const [view, setView] = useState<MediaView | null>(null)
  const [error, setError] = useState<string | null>(null)
  const load = useCallback(
    () => api.media().then((v) => (setView(v), setError(null))).catch((e: Error) => setError(e.message)),
    [],
  )
  useEffect(() => {
    void load()
    const t = window.setInterval(load, 5000)
    return () => window.clearInterval(t)
  }, [load])

  if (!view) return error ? <p role="alert">{error}</p> : <Loading />
  const down = view.sources.filter((s) => s.configured && s.error)
  const off = view.sources.filter((s) => !s.configured)
  const speed = view.torrents.reduce((a, t) => a + t.downBps, 0)

  return (
    <div>
      <h1 className="page">Media</h1>
      {error && <div className="banner" role="alert"><strong>Not updating.</strong><span>{error}</span></div>}
      {!view.configured && <div className="banner"><strong>Requests are off.</strong><span>Add SEERR_API_KEY to .env on the Host, then restart Sentinel.</span></div>}
      {view.configured && off.length > 0 && <div className="banner"><strong>Not set up:</strong><span>{off.map((s) => s.name).join(', ')}. Requests can't be followed fully until their details are in .env.</span></div>}
      {down.map((s) => <div key={s.id} className="banner" role="alert"><strong>{s.name} can't be read.</strong><span>{s.error}. Requests stay at their last known stage.</span></div>)}

      <section className="panel stack" aria-labelledby="h-pending">
        <h2 id="h-pending">Needs your decision <span className="aside">{view.pending.length}</span></h2>
        {view.pending.length === 0 && <p className="muted" style={{ margin: 0 }}>No Requests are waiting.</p>}
        {view.pending.map((r) => <Decision key={r.id} r={r} onDone={load} />)}
      </section>

      <section className="panel stack" aria-labelledby="h-problems">
        <h2 id="h-problems">Problems <span className="aside">{view.problems.length}</span></h2>
        {view.problems.length === 0 && <p className="muted" style={{ margin: 0 }}>Nothing is Failed, Stalled or Blocked.</p>}
        {view.problems.map((r) => (
          <div className="alert-row" key={r.id}>
            <span className="sev-bar Warning" aria-hidden />
            <div>
              <Title r={r} />
              {r.problems.map((p) => <div key={p.rule}><span className="sev Warning">{p.name.replace('Request ', '')}</span>. {p.detail}, for {duration(Date.now() - p.since)}.</div>)}
              <div className="meta">{seasons(r)}. Requested by {r.requester} {ago(r.createdAt)}.</div>
            </div>
            <div className="actions"><Links r={r} /></div>
          </div>
        ))}
      </section>

      <section className="panel table-wrap stack" aria-labelledby="h-torrents">
        <h2 id="h-torrents">qBittorrent <span className="aside">{speed ? `${bytes(speed)}/s down` : 'idle'}{view.freeBytes !== null && `, ${bytes(Math.max(0, view.freeBytes))} free after current downloads`}</span></h2>
        {view.sources.find((s) => s.id === 'qbittorrent')?.configured ? <Torrents list={view.torrents} /> : <p className="muted" style={{ margin: 0 }}>Add QBITTORRENT_USER and QBITTORRENT_PASSWORD to .env on the Host.</p>}
      </section>

      <section className="panel table-wrap" aria-labelledby="h-progress">
        <h2 id="h-progress">In progress <span className="aside">{view.inProgress.length}</span></h2>
        {view.inProgress.length === 0 ? (
          <p className="muted" style={{ margin: 0 }}>Nothing is on its way.</p>
        ) : (
          <table>
            <thead><tr><th>Title</th><th>Stage</th><th>In Jellyfin</th><th>Requester</th><th>Requested</th><th>Open in</th></tr></thead>
            <tbody>
              {view.inProgress.map((r) => (
                <tr key={r.id}>
                  <td><strong>{r.title}</strong>{r.year && <span className="muted"> ({r.year})</span>}<div className="faint">{seasons(r)}</div></td>
                  <td>{r.stageLabel}{r.progress !== null && ` · ${Math.floor(r.progress * 100)}%`}</td>
                  <td>{r.episodes ? `${r.episodes.have} of ${r.episodes.total} episodes` : <span className="muted">–</span>}</td>
                  <td>{r.requester}</td>
                  <td>{ago(r.createdAt)}</td>
                  <td><span className="link-row"><Links r={r} /></span></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </div>
  )
}
