// The Home PC in the top bar: whether it is Awake, and Waking it after a confirmation (docs/spec.md §18).
import { useState } from 'react'
import { api, type HomePc as Pc } from './api'

const WORD = { awake: 'awake', asleep: 'asleep or off', unknown: 'unknown' }

export function HomePc({ pc }: { pc: Pc }) {
  const [asking, setAsking] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const waking = !!pc.wake && !pc.wake.endedAt

  const wake = async () => {
    setBusy(true)
    setError(null)
    try {
      await api.wakeHomePc()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
      setAsking(false)
    }
  }
  const ask = () => {
    setError(null)
    setAsking(true)
  }

  if (asking && !waking) {
    return (
      <span className="home-pc" role="group" aria-label={`Wake ${pc.name}`} onKeyDown={(e) => e.key === 'Escape' && setAsking(false)}>
        <span role="alert">{pc.condition === 'awake' ? `${pc.name} looks awake already. Send a wake packet anyway?` : `Wake ${pc.name}?`}</span>
        <button className="btn small primary" disabled={busy} onClick={() => void wake()}>Yes, wake it</button>
        {/* Focused, so that a key held down cannot confirm. */}
        <button className="btn small" autoFocus disabled={busy} onClick={() => setAsking(false)}>Cancel</button>
      </span>
    )
  }

  const message = error ?? pc.wake?.message
  const state = `${pc.name} ${WORD[pc.condition]}`
  return (
    <span className="home-pc">
      <span className={`pc-lamp ${waking ? 'waking' : pc.condition}`} aria-hidden="true" />
      {pc.condition === 'awake' && !waking && !message ? (
        <button className="state" title={`Wake ${pc.name} anyway`} onClick={ask}>{state}</button>
      ) : (
        <span role="status">{message ?? state}</span>
      )}
      {!waking && (pc.condition !== 'awake' || error) && <button className="btn small" onClick={ask}>Wake</button>}
    </span>
  )
}
