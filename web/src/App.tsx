import { Link, NavLink, Route, Routes } from 'react-router-dom'
import { HomePc } from './HomePc'
import { Lamp } from './components'
import { rollup, useLive, useSnapshot } from './api'
import Alerts from './pages/Alerts'
import Media from './pages/Media'
import Metrics from './pages/Metrics'
import Overview from './pages/Overview'
import Services from './pages/Services'
import Settings from './pages/Settings'
import Updates from './pages/Updates'

const VERDICT = {
  up: 'All services up',
  degraded: 'Some services degraded',
  down: 'A service is down',
  unknown: 'Some checks could not run',
}

function TopBar() {
  const { feedOk } = useLive()
  const { snap, error } = useSnapshot()
  const status = snap ? rollup(snap.services) : 'unknown'
  const firing = snap?.alerts.filter((a) => !a.resolvedAt).length ?? 0
  return (
    <header className="topbar">
      <Link to="/" className="wordmark" style={{ textDecoration: 'none' }}>
        Sentinel<small>{snap?.host.tailnetName.split('.')[0] ?? 'Host'}</small>
      </Link>
      <span className="verdict"><Lamp status={status} size="lg" />{error ? `Sentinel unreachable: ${error}` : snap ? VERDICT[status] : 'Loading…'}</span>
      <span className="spacer" />
      {snap?.homePc && <HomePc pc={snap.homePc} />}
      <span className={`feed${feedOk ? '' : ' lost'}`}>
        <Lamp status={feedOk ? 'up' : 'down'} />
        {feedOk ? 'Live from Netdata' : 'Netdata unreachable, metrics paused'}
      </span>
      {snap?.maintenance && <Link to="/alerts" className="alert-count">Maintenance until {new Date(snap.maintenance.until).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</Link>}
      <Link to="/alerts" className={`alert-count${firing ? '' : ' none'}`}>
        {firing ? `${firing} firing` : 'No alerts'}
      </Link>
    </header>
  )
}

const NAV = [
  ['/', 'Overview'],
  ['/metrics', 'Metrics'],
  ['/services', 'Services'],
  ['/media', 'Media'],
  ['/alerts', 'Alerts'],
  ['/updates', 'Updates'],
  ['/settings', 'Settings'],
] as const

export default function App() {
  return (
    <div className="shell">
      <TopBar />
      <nav className="nav" aria-label="Pages">
        {NAV.map(([to, label]) => (
          <NavLink key={to} to={to} end={to === '/'}>{label}</NavLink>
        ))}
      </nav>
      <main>
        <Routes>
          <Route path="/" element={<Overview />} />
          <Route path="/metrics" element={<Metrics />} />
          <Route path="/services" element={<Services />} />
          <Route path="/media" element={<Media />} />
          <Route path="/alerts" element={<Alerts />} />
          <Route path="/updates" element={<Updates />} />
          <Route path="/settings" element={<Settings />} />
        </Routes>
      </main>
    </div>
  )
}
