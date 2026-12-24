import type { Usage, UsageCount } from './api'

const people = (u: UsageCount | null, what: (n: number) => string, hidden = 0) =>
  u?.count ? `${u.count} ${what(u.count)}${u.names.length ? ` (${u.names.join(', ')}${hidden > 0 ? ` and ${hidden} more` : ''})` : ''}` : null

/** Whether anyone would notice a restart. Its own mark, because use is neither good nor bad health. */
export function InUse({ usage }: { usage: Usage }) {
  const { players, viewers, checkedAt } = usage
  const on = [
    people(viewers, () => 'watching Jellyfin'),
    people(players, (n) => (n === 1 ? 'Minecraft player' : 'Minecraft players'), (players?.count ?? 0) - (players?.names.length ?? 0)),
  ].filter(Boolean)
  const unread = checkedAt ? [!viewers && 'Jellyfin', !players && 'Minecraft'].filter(Boolean) : []
  const state = on.length ? 'on' : unread.length || !checkedAt ? 'unsure' : 'off'
  return (
    <section className={`panel a-usage in-use ${state}`} aria-label="Server use" role="status">
      <span className="mark" aria-hidden="true" />
      <strong>{state === 'on' ? 'In use' : state === 'off' ? 'Not in use' : checkedAt ? 'Not sure' : 'Checking…'}</strong>
      <span className="muted">
        {on.length ? on.join(', ') : state === 'off' ? 'Nobody is watching Jellyfin or playing Minecraft.' : ''}
        {unread.length > 0 && `${on.length ? '. ' : ''}${unread.join(' and ')} could not be checked.`}
      </span>
    </section>
  )
}
