import { backupStep, type Snapshot } from './api'

const who = (names: string[], hidden = 0) => (names.length ? ` (${names.join(', ')}${hidden > 0 ? ` and ${hidden} more` : ''})` : '')

/** Whether anyone would notice a restart. Its own mark, because use is neither good nor bad health. */
export function InUse({ usage, backup }: { usage: Snapshot['usage']; backup: Snapshot['backupRunning'] }) {
  const { servers, viewers, amp, checkedAt } = usage
  const games = amp ? 'AMP' : 'Minecraft'
  const on = [
    ...(viewers?.count ? [`${viewers.count} watching Jellyfin${who(viewers.names)}`] : []),
    ...(servers ?? []).map((s) => `${s.count} playing ${amp ? 'on ' : ''}${s.name}${who(s.names, s.count - s.names.length)}`),
  ]
  const unread = checkedAt ? [!viewers && 'Jellyfin', !servers && games].filter(Boolean) : []
  const state = on.length ? 'on' : unread.length || !checkedAt ? 'unsure' : 'off'
  return (
    <section className={`panel a-usage in-use ${state}`} aria-label="Server use">
      <div role="status">
        <span className="mark" aria-hidden="true" />
        <strong>{state === 'on' ? 'In use' : state === 'off' ? 'Not in use' : checkedAt ? 'Not sure' : 'Checking…'}</strong>
        <span className="muted">
          {on.length ? on.join(', ') : state === 'off' ? `Nobody is watching Jellyfin or playing ${amp ? 'on an AMP server' : 'Minecraft'}.` : ''}
          {unread.length > 0 && `${on.length ? '. ' : ''}${unread.join(' and ')} could not be checked.`}
        </span>
      </div>
      {backup && (
        <div>
          <span className="mark backup" aria-hidden="true" />
          <strong>Backup running</strong>
          <span className="muted">{backupStep(backup)}</span>
        </div>
      )}
    </section>
  )
}
