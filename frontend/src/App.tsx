import { useEffect, useMemo, useRef, useState } from 'react'
import { api, formatUtc, frequency } from './api'
import type { GroundTrack, GroundTrackPoint, Observation, Pass, Settings, Target, TransmitterInsight } from './types'

type Page = 'dashboard' | 'targets' | 'schedule' | 'observations' | 'receptions' | 'settings'
type Notify = (message: string, tone?: 'success' | 'error' | 'info') => void
type RouteState = { page: Page; observationId: number | null }
type EncomGlobeInstance = {
  domElement: HTMLCanvasElement
  camera?: { aspect: number; updateProjectionMatrix: () => void }
  renderer?: { setSize: (width: number, height: number) => void }
  scene?: { remove: (value: unknown) => void }
  satellites?: Record<string, unknown>
  viewAngle?: number
  setScale?: (scale: number) => void
  init: (callback: () => void) => void
  tick: () => void
  destroy: (callback?: () => void) => void
  addMarker: (latitude: number, longitude: number, label: string, connected?: boolean | object) => { remove?: () => void }
  addPin: (latitude: number, longitude: number, label: string) => { remove?: () => void }
  addSatellite: (latitude: number, longitude: number, altitude: number, options?: Record<string, unknown>) => EncomSatellite
}
type EncomSatelliteMesh = {
  lon?: number
  tiltMultiplier?: number
  tiltDirection?: number
  position?: { set: (x: number, y: number, z: number) => void }
  rotation?: { z: number; y: number }
}
type EncomSatellite = { remove: () => void; mesh?: EncomSatelliteMesh; toString?: () => string }
type EncomGlobeConstructor = new (width: number, height: number, options: Record<string, unknown>) => EncomGlobeInstance
type EncomWindow = Window & { ENCOM?: { Globe?: EncomGlobeConstructor } }

const NAV: Array<{ id: Page; label: string }> = [
  { id: 'dashboard', label: 'Overview' },
  { id: 'targets', label: 'Satellites' },
  { id: 'schedule', label: 'Schedule' },
  { id: 'observations', label: 'Upcoming' },
  { id: 'receptions', label: 'Receptions' },
  { id: 'settings', label: 'Settings' },
]

function NavIcon({ page }: { page: Page }) {
  const common = { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'square' as const, strokeLinejoin: 'miter' as const, 'aria-hidden': true }
  if (page === 'dashboard') return <svg {...common}><path d="M3 4h18v16H3zM3 9h18M9 9v11"/><path d="m12 16 2-3 2 2 3-4"/></svg>
  if (page === 'targets') return <svg {...common}><path d="m9 9 6 6M8 12l-5 2 7 7 2-5M12 8l2-5 7 7-5 2M5 19l-2 2M19 5l2-2"/><path d="m9 9 3-3 6 6-3 3z"/></svg>
  if (page === 'schedule') return <svg {...common}><path d="M4 5h16v16H4zM4 9h16M8 3v4M16 3v4"/><path d="M8 13h3v3H8zM14 13h2M14 16h3"/></svg>
  if (page === 'observations') return <svg {...common}><path d="M3 18h18M5 15l4-4 3 2 6-7"/><path d="M14 6h4v4M5 5v10"/><circle cx="9" cy="11" r="1"/></svg>
  if (page === 'receptions') return <svg {...common}><path d="M12 14v7M8 21h8M12 14l-3-3M12 14l3-3"/><path d="M7 7a7 7 0 0 0 0 10M17 7a7 7 0 0 1 0 10M4 4a11 11 0 0 0 0 16M20 4a11 11 0 0 1 0 16"/></svg>
  return <svg {...common}><path d="M4 6h16M4 12h16M4 18h16"/><path d="M8 3v6M16 9v6M10 15v6"/><rect x="6" y="4" width="4" height="4"/><rect x="14" y="10" width="4" height="4"/><rect x="8" y="16" width="4" height="4"/></svg>
}

function parseEncomGrid(source: string): { tiles: unknown[] } {
  const match = source.match(/^var\s+grid\s*=\s*(.*);?\s*$/s)
  if (!match) return { tiles: [] }
  try { return JSON.parse(match[1].replace(/;\s*$/, '')) as { tiles: unknown[] } } catch { return { tiles: [] } }
}

let encomScriptPromise: Promise<EncomGlobeConstructor> | null = null

function encomMapPoint(latitude: number, longitude: number, scale = 500): { x: number; y: number; z: number } {
  const phi = (90 - latitude) * Math.PI / 180
  const theta = (180 - longitude) * Math.PI / 180
  return {
    x: scale * Math.sin(phi) * Math.cos(theta),
    y: scale * Math.cos(phi),
    z: scale * Math.sin(phi) * Math.sin(theta),
  }
}

function moveEncomSatellite(satellite: EncomSatellite, latitude: number, longitude: number, altitude: number): void {
  const mesh = satellite.mesh
  if (!mesh?.position || !mesh.rotation) return
  const point = encomMapPoint(latitude, longitude)
  mesh.lon = longitude
  mesh.tiltMultiplier = Math.PI / 2 * (1 - Math.abs(latitude / 90))
  mesh.tiltDirection = latitude > 0 ? -1 : 1
  mesh.position.set(point.x * altitude, point.y * altitude, point.z * altitude)
  mesh.rotation.z = -1 * (latitude / 90) * Math.PI / 2
  mesh.rotation.y = (longitude / 180) * Math.PI
}

function addEncomSatellite(globe: EncomGlobeInstance, point: GroundTrackPoint): EncomSatellite {
  return globe.addSatellite(point.latitude, point.longitude, 1.34, {
    coreColor: '#b5ef62',
    waveColor: '#ffffff',
    shieldColor: '#ffffff',
    numWaves: 8,
    size: 0.85,
  })
}

function globeFrameHeight(element: HTMLElement, width: number): number {
  return Math.max(150, Math.floor(element.clientHeight || width * 67 / 131))
}

function loadEncomGlobe(): Promise<EncomGlobeConstructor> {
  if (encomScriptPromise) return encomScriptPromise
  encomScriptPromise = import('encom-globe/build/encom-globe.js?raw').then(({ default: source }) => {
    const currentWindow = window as EncomWindow
    if (!currentWindow.ENCOM?.Globe) {
      const script = document.createElement('script')
      script.text = source.replace(
        'this.renderer = new THREE.WebGLRenderer( { antialias: true } );',
        'this.renderer = new THREE.WebGLRenderer( { antialias: true, alpha: true } ); this.renderer.setClearColor(0x000000, 0);',
      )
      document.head.appendChild(script)
      script.remove()
    }
    const Globe = currentWindow.ENCOM?.Globe
    if (!Globe) throw new Error('ENCOM Globe failed to initialize.')
    return Globe
  })
  return encomScriptPromise
}

const defaultSettings: Settings = {
  prediction_engine: 'satnogs_predict', comparison_enabled: false,
  sort_mode: 'list_priority', trigger_mode: 'disabled', daily_time_local: '03:00',
  interval_hours: 6, upcoming_auto_refresh_enabled: false, upcoming_auto_refresh_hours: 6,
  overview_globe_enabled: true, reception_health_warning_enabled: true,
  reception_auto_refresh_enabled: true, reception_auto_refresh_hours: 1, reception_push_enabled: false,
  horizon_hours: 48, lead_minutes: 10, satellites_per_run: 15,
  api_request_interval_seconds: 4, retry_individually: true, conflict_buffer_seconds: 300,
}

const PAGE_PATHS: Record<Page, string> = {
  dashboard: '/',
  targets: '/satellites',
  schedule: '/schedule',
  observations: '/upcoming',
  receptions: '/receptions',
  settings: '/settings',
}

function routePath(page: Page, observationId?: number | null): string {
  const base = PAGE_PATHS[page]
  return observationId && (page === 'observations' || page === 'receptions') ? `${base}/${observationId}` : base
}

function parseRoute(pathname = window.location.pathname): RouteState {
  const [section = '', id] = pathname.replace(/^\/+|\/+$/g, '').split('/')
  const observationId = id && /^\d+$/.test(id) ? Number(id) : null
  if (section === 'upcoming' || section === 'observations') return { page: 'observations', observationId }
  if (section === 'receptions') return { page: 'receptions', observationId }
  if (section === 'satellites' || section === 'targets') return { page: 'targets', observationId: null }
  if (section === 'schedule') return { page: 'schedule', observationId: null }
  if (section === 'settings') return { page: 'settings', observationId: null }
  return { page: 'dashboard', observationId: null }
}

function observationRoutePage(item: Observation, now = Date.now()): 'observations' | 'receptions' {
  const status = String(item.status || '').toLocaleLowerCase()
  const vetted = String(item.vetted_status || '').toLocaleLowerCase()
  if (status === 'future') return 'observations'
  if (['good', 'bad', 'unknown', 'failed', 'fail'].includes(vetted) || ['good', 'bad', 'unknown', 'failed', 'fail'].includes(status)) return 'receptions'
  const end = new Date(item.end || item.start || 0).getTime()
  return Number.isFinite(end) && end > now ? 'observations' : 'receptions'
}

function activeUpcoming(items: Observation[], now = Date.now()): Observation[] {
  return items.filter(item => {
    const end = new Date(item.end || item.start || 0).getTime()
    return Number.isFinite(end) && end > now
  })
}

function useClock() {
  const [now, setNow] = useState(new Date())
  useEffect(() => { const timer = setInterval(() => setNow(new Date()), 1000); return () => clearInterval(timer) }, [])
  return now
}

export default function App() {
  const now = useClock()
  const [route, setRoute] = useState<RouteState>(() => parseRoute())
  const page = route.page
  const [config, setConfig] = useState<any>(null)
  const [targets, setTargets] = useState<Target[]>([])
  const [settings, setSettings] = useState<Settings>(defaultSettings)
  const [notice, setNotice] = useState<{ message: string; tone: 'success' | 'error' | 'info' } | null>(null)
  const notify = (message: string, tone: 'success' | 'error' | 'info' = 'error') => setNotice({ message, tone })
  useEffect(() => {
    try { localStorage.removeItem('satscheduler-observation-cache-v1') } catch { /* legacy cache cleanup only */ }
  }, [])
  useEffect(() => {
    const onPopState = () => setRoute(parseRoute())
    window.addEventListener('popstate', onPopState)
    return () => window.removeEventListener('popstate', onPopState)
  }, [])
  useEffect(() => {
    if (!notice) return
    const timer = window.setTimeout(() => setNotice(null), notice.tone === 'info' ? 3500 : 6000)
    return () => window.clearTimeout(timer)
  }, [notice])

  const reload = async () => {
    try {
      const [configValue, targetValues, settingsValue] = await Promise.all([
        api<any>('/config'), api<Target[]>('/targets'), api<Settings>('/settings'),
      ])
      setConfig(configValue); setTargets(targetValues); setSettings(settingsValue)
    } catch (error) { notify(String(error)) }
  }
  useEffect(() => { reload() }, [])
  const navigate = (destination: Page, observationId?: number | null, replace = false) => {
    const nextRoute = { page: destination, observationId: observationId && (destination === 'observations' || destination === 'receptions') ? observationId : null }
    const nextPath = routePath(nextRoute.page, nextRoute.observationId)
    setRoute(nextRoute)
    if (window.location.pathname !== nextPath) {
      if (replace) window.history.replaceState(null, '', nextPath)
      else window.history.pushState(null, '', nextPath)
    }
  }

  return <div className="app-shell">
    <aside className="rail">
      <div className="brand"><span className="brand-orbit" /> <span>SatScheduler</span></div>
      <nav>{NAV.map(item => <button key={item.id} className={page === item.id ? 'active' : ''} onClick={() => navigate(item.id)}>
        <span className="nav-mark"><NavIcon page={item.id} /></span><span>{item.label}</span>
      </button>)}</nav>
      <div className="station-chip"><span className={config?.station ? 'signal online' : 'signal'} />
        <div><strong>{config?.station?.station_name || `Station ${config?.station?.station_id || '—'}`}</strong><small>{config?.station ? 'Configuration ready' : 'Needs configuration'}</small></div>
      </div>
    </aside>
    <GlobalUtcClock now={now} />
    <main>
      <div className="system-bar" aria-label="SatNOGS station link status">
        <span><i /> SATNOGS MISSION CONTROL</span>
        <span className="system-bar-channel">CH // {config?.station?.station_id || '----'}</span>
        <span className="system-bar-clock">{now.toISOString().slice(11, 19)} UTC</span>
        <span className="system-bar-link">{config?.station ? 'STATION LINK ONLINE' : 'STATION LINK STANDBY'}</span>
      </div>
      {notice && <button className={`notice ${notice.tone}`} onClick={() => setNotice(null)}>{notice.message}</button>}
      {page === 'dashboard' && <Dashboard config={config} settings={settings} targets={targets} onNavigate={navigate} onNotify={notify} />}
      {page === 'targets' && <Targets targets={targets} onChanged={reload} onNotify={notify} />}
      {page === 'schedule' && <Schedule settings={settings} targets={targets} onNotify={notify} />}
      {page === 'observations' && <ObservationList future title="Upcoming observations" targets={targets} selectedId={route.observationId} onNavigate={navigate} onNotify={notify} />}
      {page === 'receptions' && <ObservationList future={false} title="Reception archive" targets={targets} selectedId={route.observationId} onNavigate={navigate} onNotify={notify} />}
      {page === 'settings' && <SettingsPage value={settings} config={config} onSaved={reload} onNotify={notify} />}
    </main>
  </div>
}

function GlobalUtcClock({ now }: { now: Date }) {
  return <div className="global-utc" aria-label={`Current UTC time ${now.toISOString()}`}><small>UTC</small><strong>{now.toISOString().slice(11, 19)}</strong><span>{now.toISOString().slice(0, 10)}</span></div>
}

function PageHeader({ eyebrow, title, subline, action }: { eyebrow: string; title: string; subline?: React.ReactNode; action?: React.ReactNode }) {
  return <header className="page-header"><div><small>{eyebrow}</small><h1>{title}</h1>{subline}</div>{action}</header>
}

const satelliteDetailRequests = new Map<string, Promise<any | null>>()

function satelliteAliasValues(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(satelliteAliasValues)
  if (typeof value !== 'string') return []
  const trimmed = value.trim()
  if (!trimmed) return []
  if (trimmed.startsWith('[')) {
    try { return satelliteAliasValues(JSON.parse(trimmed)) } catch { /* Treat malformed JSON as text. */ }
  }
  return trimmed.split(/[,;|\n]+/).map(alias => alias.trim()).filter(Boolean)
}

function loadSatelliteDetail(satId: string): Promise<any | null> {
  const key = satId.trim().toLocaleLowerCase()
  const existing = satelliteDetailRequests.get(key)
  if (existing) return existing
  const request = api<any>(`/satellites/${encodeURIComponent(satId)}`).then(value => value.result || null).catch(() => null)
  satelliteDetailRequests.set(key, request)
  return request
}

function SatelliteAliasTags({ observation, targets }: { observation: Observation; targets: Target[] }) {
  const matchingTarget = targets.find(target => (observation.sat_id && target.sat_id === observation.sat_id) || (observation.norad_cat_id && target.norad_cat_id === observation.norad_cat_id))
  const satId = observation.sat_id || matchingTarget?.sat_id || ''
  const [aliases, setAliases] = useState<string[]>([])
  useEffect(() => {
    let active = true
    setAliases([])
    if (!satId) return () => { active = false }
    void loadSatelliteDetail(satId).then(satellite => {
      if (!active || !satellite) return
      const primaryNames = new Set([observationSatellite(observation), observation.satellite_name, satellite.name, satellite.sat_id, satellite.norad_cat_id].filter(Boolean).map(value => String(value).trim().toLocaleLowerCase()))
      const unique = new Map<string, string>()
      for (const alias of [satellite.names, satellite.aliases, satellite.alternative_names].flatMap(satelliteAliasValues)) {
        const key = alias.toLocaleLowerCase()
        if (!primaryNames.has(key) && !unique.has(key)) unique.set(key, alias)
      }
      setAliases([...unique.values()])
    })
    return () => { active = false }
  }, [satId, observation.satellite_name, observation.norad_cat_id])
  if (!aliases.length) return null
  return <div className="satellite-aliases" aria-label="Satellite aliases">{aliases.map(alias => <span className="satellite-alias-tag" key={alias.toLocaleLowerCase()}>{alias}</span>)}</div>
}

function Dashboard({ config, settings, targets, onNavigate, onNotify }: { config: any; settings: Settings; targets: Target[]; onNavigate: (p: Page, observationId?: number) => void; onNotify: Notify }) {
  const now = useClock()
  const [upcoming, setUpcoming] = useState<Observation[]>([])
  const [receptions, setReceptions] = useState<Observation[]>([])
  const [refreshing, setRefreshing] = useState(false), [refreshingReceptions, setRefreshingReceptions] = useState(false)
  const [backgroundTimelineRefresh, setBackgroundTimelineRefresh] = useState(false)
  const [receptionWarningDismissed, setReceptionWarningDismissed] = useState(false)
  const [refreshProgress, setRefreshProgress] = useState({ page: 0, records: 0 })
  const refreshInFlight = useRef(false), receptionRefreshInFlight = useRef(false)
  const refreshTimeline = async (force = false) => {
    if (refreshInFlight.current) return
    refreshInFlight.current = true
    if (force) setRefreshing(true)
    try {
      const value = await api<any>(`/observations/overview${force ? '?force=true' : ''}`)
      const items = activeUpcoming(value.results || []).sort((a, b) => new Date(a.start || 0).getTime() - new Date(b.start || 0).getTime())
      setRefreshProgress({ page: value.cache?.pages || 1, records: items.length })
      setUpcoming(items)
      const refreshingOnServer = Boolean(value.cache?.refreshing)
      setBackgroundTimelineRefresh(refreshingOnServer)
    } finally { refreshInFlight.current = false; setRefreshing(false) }
  }
  const refreshReceptions = async (force = false) => {
    if (receptionRefreshInFlight.current) return
    receptionRefreshInFlight.current = true
    if (force) setRefreshingReceptions(true)
    try {
      const value = await api<any>(`/observations/reception-monitor${force ? '?force=true' : ''}`), items = value.results || []
      setReceptions(items)
    } finally { receptionRefreshInFlight.current = false; setRefreshingReceptions(false) }
  }
  useEffect(() => {
    void refreshTimeline(false).catch(() => {})
  }, [])
  useEffect(() => {
    void refreshReceptions(false).catch(() => {})
    const poll = window.setInterval(() => {
      void refreshTimeline(false).catch(() => {})
      void refreshReceptions(false).catch(() => {})
    }, 15000)
    return () => window.clearInterval(poll)
  }, [])
  useEffect(() => {
    setUpcoming(current => {
      const nextItems = activeUpcoming(current, now.getTime()).sort((a, b) => new Date(a.start || 0).getTime() - new Date(b.start || 0).getTime())
      return nextItems.length === current.length && nextItems.every((item, index) => item.id === current[index]?.id) ? current : nextItems
    })
  }, [now])
  const visibleUpcoming = useMemo(() => activeUpcoming(upcoming, now.getTime()).sort((a, b) => new Date(a.start || 0).getTime() - new Date(b.start || 0).getTime()), [upcoming, now])
  const next = useMemo(() => [...visibleUpcoming].sort((a, b) => new Date(a.start || 0).getTime() - new Date(b.start || 0).getTime())[0], [visibleUpcoming])
  const nextTrack = useGroundTrack(next?.id)
  const upcomingList = useMemo(() => [...visibleUpcoming].sort((a, b) => new Date(a.start || 0).getTime() - new Date(b.start || 0).getTime()).slice(0, 6), [visibleUpcoming])
  const receptionList = useMemo(() => [...receptions].sort((a, b) => new Date(b.end || b.start || 0).getTime() - new Date(a.end || a.start || 0).getTime()).slice(0, 6), [receptions])
  const unhealthyReceptions = useMemo(() => {
    const latest = [...receptions].sort((a, b) => new Date(b.end || b.start || 0).getTime() - new Date(a.end || a.start || 0).getTime()).slice(0, 5)
    return latest.length === 5 && latest.every(item => !item.payload && !item.waterfall)
  }, [receptions])
  return <div className="page dashboard-page">
    {settings.reception_health_warning_enabled && unhealthyReceptions && !receptionWarningDismissed && <div className="reception-health-backdrop" role="alertdialog" aria-modal="true" aria-labelledby="reception-health-title"><div className="reception-health-warning"><span className="reception-health-icon">!</span><div><small>RECEPTION HEALTH WARNING</small><h2 id="reception-health-title">The receiving equipment may need attention</h2><p>The latest five receptions contain neither Audio nor Waterfall files. Recent observations may not have been received correctly. Please check the receiver, antenna, SatNOGS client and upload connection.</p></div><div className="button-row"><button className="ghost" onClick={() => setReceptionWarningDismissed(true)}>Dismiss</button><button className="danger" onClick={() => onNavigate('receptions')}>Open Receptions</button></div></div></div>}
    <PageHeader eyebrow="GROUND CONTROL / SINGLE STATION" title="Observation overview" />
    <section className="hero-grid">
      <div className="utc-card"><small>LIVE UNIVERSAL TIME</small><strong>{now.toISOString().slice(11, 19)}</strong><span>{now.toISOString().slice(0, 10)} · UTC</span></div>
      <Metric label="Enabled satellites" value={String(targets.filter(t => t.enabled).length)} detail={`${targets.length} total watch targets`} />
      <Metric label="Upcoming" value={String(visibleUpcoming.length)} detail="Active cached observations" />
      <Metric label="Next automatic run" value={config?.automatic_job?.enabled ? 'ARMED' : 'OFF'} detail={formatUtc(config?.automatic_job?.next_run_at)} />
    </section>
    <section className="panel station-timeline-panel"><div className="panel-title"><div><small>48 HOUR WINDOW</small><h2>Station timeline</h2></div><div className="timeline-update-actions">{(refreshing || backgroundTimelineRefresh) && <span className="timeline-update-status"><i className="spinner" /><span><strong>{backgroundTimelineRefresh ? 'Updating from SatNOGS in background' : refreshProgress.page ? `Updating · page ${refreshProgress.page}` : 'Starting background update…'}</strong><small>{refreshProgress.records} active observations loaded</small></span></span>}<button className="ghost" onClick={() => onNavigate('observations')}>Open list</button></div></div>
      <Timeline observations={visibleUpcoming} now={now} />
    </section>
    <section className="panel next-observation"><div className="panel-title"><div><small>NEXT OBSERVATION</small><h2>{next ? observationSatellite(next) : 'No scheduled pass'}</h2>{next && <SatelliteAliasTags observation={next} targets={targets} />}</div>{next && <span className={`observation-status ${listeningStatus(next, now).className}`}>{listeningStatus(next, now).label}</span>}</div>
      {next ? <div className="next-observation-grid"><div className="next-observation-data"><div className="next-transmitter"><small>TRANSMITTER</small><strong>{next.transmitter_description || next.transmitter_mode || next.transmitter_uuid || 'Unknown transmitter'}</strong><span>{frequency(observationFrequency(next))} · {next.transmitter_mode || 'Unknown mode'}</span></div><div className="countdown-grid"><div><small>START</small><strong>{distanceFrom(now, next.start)}</strong><span>{formatUtc(next.start)}</span></div><div><small>END</small><strong>{distanceFrom(now, next.end)}</strong><span>{formatUtc(next.end)}</span></div></div><ObservationProgress observation={next} now={now} /><dl className="observation-facts"><dt>Duration</dt><dd>{observationDuration(next)}</dd><dt>Maximum elevation</dt><dd>{degrees(next.max_altitude)}</dd><dt>Rise azimuth</dt><dd>{degrees(next.rise_azimuth)}</dd><dt>Set azimuth</dt><dd>{degrees(next.set_azimuth)}</dd><dt>Observation ID</dt><dd><button className="observation-id-link" onClick={() => onNavigate('observations', next.id)}>#{next.id} →</button></dd></dl><WorldTrackMapView observation={next} track={nextTrack.track} error={nextTrack.error} /></div><div className="next-polar-panel"><div className="next-polar-card"><div className="panel-title"><div><small>PASS TRACK</small><h2>Polar plot</h2></div></div><PolarPlot observation={next} now={now} /></div>{settings.overview_globe_enabled && <GlobeTrackMap key={next.id} observation={next} track={nextTrack.track} error={nextTrack.error} />}</div></div> : <div className="empty">There are no upcoming observations in the loaded 48-hour window.</div>}
    </section>
    <section className="split">
      <div className="panel overview-list"><div className="panel-title"><div><small>NEXT 6</small><h2>Upcoming List</h2></div><div className="button-row"><button className="ghost" disabled={refreshing} onClick={() => refreshTimeline(true).then(() => onNotify('Upcoming timeline refreshed.', 'success')).catch(error => onNotify(String(error), 'error'))}>{refreshing ? 'Refreshing…' : 'Refresh'}</button><button className="ghost" onClick={() => onNavigate('observations')}>View all →</button></div></div>{upcomingList.map(item => <button className="overview-list-row" key={item.id} onClick={() => onNavigate('observations', item.id)}><div><strong>{observationSatellite(item)}</strong><small>#{item.id} · {item.transmitter_mode || item.transmitter_description || 'Unknown mode'}</small></div><div><strong>{formatUtc(item.start)}</strong><small>{observationDuration(item)} · {degrees(item.max_altitude)}</small></div><span>→</span></button>)}{!upcomingList.length && <div className="empty">No upcoming observations.</div>}</div>
      <div className="panel overview-list"><div className="panel-title"><div><small>LATEST 6</small><h2>Reception List</h2></div><div className="button-row"><button className="ghost" disabled={refreshingReceptions} onClick={() => refreshReceptions(true).then(() => onNotify('Latest Reception page refreshed.', 'success')).catch(error => onNotify(String(error), 'error'))}>{refreshingReceptions ? 'Refreshing…' : 'Refresh'}</button><button className="ghost" onClick={() => onNavigate('receptions')}>View all →</button></div></div>{receptionList.map(item => <button className="overview-list-row" key={item.id} onClick={() => onNavigate('receptions', item.id)}><div><strong>{observationSatellite(item)}</strong><small>#{item.id} · {item.transmitter_mode || item.transmitter_description || 'Unknown mode'}</small><ReceptionAssetTags observation={item} /></div><div><strong>{formatUtc(item.end || item.start)}</strong><small>{item.vetted_status || 'unknown'} · {degrees(item.max_altitude)}</small></div><span>→</span></button>)}{!receptionList.length && <div className="empty">No recent receptions cached.</div>}</div>
    </section>
  </div>
}

function observationSatellite(item: Observation): string {
  return item.satellite_name || item.tle0?.replace(/^0\s+/, '') || (item.norad_cat_id ? `NORAD ${item.norad_cat_id}` : 'Unknown satellite')
}

function observationFrequency(item: Observation): number | undefined {
  return item.observation_frequency || item.center_frequency || item.transmitter_downlink_low
}

function degrees(value?: number): string {
  return value == null ? '—' : `${value.toFixed(1)}°`
}

function distanceFrom(now: Date, value?: string): string {
  if (!value) return '—'
  const seconds = Math.round((new Date(value).getTime() - now.getTime()) / 1000)
  const absolute = Math.abs(seconds), days = Math.floor(absolute / 86400), hours = Math.floor((absolute % 86400) / 3600), minutes = Math.floor((absolute % 3600) / 60), rest = absolute % 60
  const parts = days ? [`${days}d`, `${hours}h`] : hours ? [`${hours}h`, `${minutes}m`] : minutes ? [`${minutes}m`, `${rest}s`] : [`${rest}s`]
  return `${seconds >= 0 ? 'in ' : ''}${parts.join(' ')}${seconds < 0 ? ' ago' : ''}`
}

function listeningStatus(item: Observation, now: Date): { label: string; className: string } {
  const time = now.getTime(), start = new Date(item.start || 0).getTime(), end = new Date(item.end || 0).getTime()
  if (time >= start && time < end) return { label: 'Receiving now', className: 'live' }
  if (time < start) return { label: 'Scheduled', className: 'scheduled' }
  return { label: item.status || 'Finished', className: item.status === 'good' ? 'good' : 'finished' }
}

function observationProgress(item: Observation, now: Date): number {
  const start = new Date(item.start || 0).getTime(), end = new Date(item.end || 0).getTime()
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return 0
  return Math.max(0, Math.min(1, (now.getTime() - start) / (end - start)))
}

function ObservationProgress({ observation, now }: { observation: Observation; now: Date }) {
  const progress = observationProgress(observation, now), live = listeningStatus(observation, now).className === 'live'
  return <div className={`observation-progress ${live ? 'live' : ''}`}><div><small>{live ? 'RECEPTION PROGRESS' : 'OBSERVATION WINDOW'}</small><span>{live ? `${Math.round(progress * 100)}%` : observationDuration(observation)}</span></div><div className="observation-progress-track"><span style={{ width: `${progress * 100}%` }} /></div></div>
}

const WORLD_MAP_ROWS: Array<[number, string]> = [
  [7, '77:6 101:12'], [9, '63:54 199:2'], [11, '69:6 81:36 141:2 203:4'],
  [13, '43:4 59:2 71:2 91:26 171:2 193:18'], [15, '43:2 47:10 63:2 67:12 93:22 169:2 179:4 185:38 231:6'],
  [17, '15:44 63:4 69:4 77:6 93:20 143:14 173:86'], [19, '3:6 13:60 79:8 93:12 117:2 141:118'],
  [21, '15:52 81:4 95:6 137:8 147:110'], [23, '13:12 27:36 75:6 99:2 135:8 147:94 245:8'],
  [25, '19:2 35:30 77:10 127:2 139:4 147:84 243:4'], [27, '37:34 75:14 125:6 137:2 145:84 241:4'],
  [29, '39:34 75:16 129:2 135:98'], [31, '41:44 89:4 129:102'], [33, '43:42 129:100'],
  [35, '43:38 129:6 137:4 143:8 159:6 167:60 231:2'], [37, '43:36 125:6 145:20 169:54'],
  [39, '43:34 125:6 151:16 169:46 221:2 229:2'], [41, '45:32 127:12 157:60 221:2 227:4'],
  [43, '47:26 125:16 155:62'], [45, '51:16 71:2 123:42 167:50'], [47, '53:8 121:34 157:10 171:46'],
  [49, '55:6 119:38 159:14 179:36'], [51, '57:4 67:2 119:38 159:14 181:12 197:10 209:2'],
  [53, '57:12 119:40 161:10 183:8 197:10'], [55, '65:6 119:40 161:6 183:6 201:8'],
  [57, '69:2 119:44 185:2 201:8'], [59, '77:10 121:46 185:2 205:2'], [61, '75:14 123:44 219:2'],
  [63, '77:18 137:28 203:2 213:2'], [65, '75:20 137:26 201:4 209:6'], [67, '73:26 137:24 203:2 209:6'],
  [69, '73:30 139:20 203:4 227:8'], [71, '75:32 141:18 229:6'], [73, '75:30 141:18'],
  [75, '77:26 141:18 225:2'], [77, '77:26 139:20 165:2 219:10 231:4'], [79, '81:22 139:18 163:4 217:18'],
  [81, '81:22 141:14 163:2 213:24'], [83, '81:18 141:16 163:2 211:28'], [85, '81:16 141:14 213:26'],
  [87, '81:14 143:10 213:28'], [89, '81:12 143:8 213:8 225:14'], [91, '79:12 229:10'],
  [93, '79:10 231:6 255:2'], [95, '79:8 255:2'], [97, '79:6 251:2'], [99, '79:4'], [101, '77:6'],
  [103, '79:4'], [105, '81:2'], [113, '169:2 203:2'], [115, '83:2 161:18 187:54'],
  [117, '81:6 123:56 181:70'], [119, '41:8 59:28 119:128'], [121, '25:52 107:140'],
  [123, '23:54 95:4 107:138'], [125, '21:66 91:158'], [127, '3:256'], [129, '3:256'],
]

const WORLD_LAND_POINTS = WORLD_MAP_ROWS.flatMap(([y, row]) => row.split(' ').flatMap(cell => {
  const [x, width] = cell.split(':').map(Number)
  const points: Array<{ latitude: number; longitude: number }> = []
  for (let offset = 0; offset < width; offset += 2) {
    points.push({
      latitude: 90 - ((y - 1) / 132) * 180,
      longitude: (((x + offset - 1) / 260) * 360) - 180,
    })
  }
  return points
}))

type GroundTrackState = { track: GroundTrack | null; error: string }

function useGroundTrack(observationId?: number): GroundTrackState {
  const [track, setTrack] = useState<GroundTrack | null>(null), [error, setError] = useState('')
  useEffect(() => {
    if (!observationId) {
      setTrack(null); setError('')
      return
    }
    let canceled = false
    setTrack(null); setError('')
    api<GroundTrack>(`/observations/${observationId}/ground-track`).then(value => { if (!canceled) setTrack(value) }).catch(value => { if (!canceled) setError(String(value)) })
    return () => { canceled = true }
  }, [observationId])
  return { track, error }
}

function projectWorldPoint(point: Pick<GroundTrackPoint, 'latitude' | 'longitude'>) {
  return { x: 1 + ((point.longitude + 180) / 360) * 260, y: 1 + ((90 - point.latitude) / 180) * 132 }
}

function interpolateGroundTrackPoint(track: GroundTrack | null, now: Date): GroundTrackPoint | null {
  if (!track?.points.length) return track?.current ?? null
  const nowMs = now.getTime()
  let previous = track.points[0]
  for (const next of track.points.slice(1)) {
    const previousMs = new Date(previous.time).getTime(), nextMs = new Date(next.time).getTime()
    if (Number.isFinite(previousMs) && Number.isFinite(nextMs) && nowMs >= previousMs && nowMs <= nextMs && nextMs > previousMs) {
      const ratio = (nowMs - previousMs) / (nextMs - previousMs)
      let longitude = next.longitude
      if (longitude - previous.longitude > 180) longitude -= 360
      if (previous.longitude - longitude > 180) longitude += 360
      longitude = previous.longitude + (longitude - previous.longitude) * ratio
      longitude = ((longitude + 540) % 360) - 180
      return {
        time: now.toISOString(),
        latitude: previous.latitude + (next.latitude - previous.latitude) * ratio,
        longitude,
      }
    }
    previous = next
  }
  return nowMs < new Date(track.points[0].time).getTime() ? track.points[0] : track.points[track.points.length - 1]
}

function trackDirectionAngle(track: GroundTrack | null, now: Date, project: (point: GroundTrackPoint) => { x: number; y: number } | null): number | null {
  if (!track?.points || track.points.length < 2) return null
  const nowMs = now.getTime()
  let from = track.points[0], to = track.points[1]
  for (let index = 1; index < track.points.length; index += 1) {
    const candidate = track.points[index], candidateMs = new Date(candidate.time).getTime()
    if (Number.isFinite(candidateMs) && candidateMs >= nowMs) {
      from = track.points[index - 1]
      to = candidate
      break
    }
  }
  if (Math.abs(to.longitude - from.longitude) > 180) return null
  const start = project(from), end = project(to)
  if (!start || !end) return null
  const dx = end.x - start.x, dy = end.y - start.y
  if (Math.hypot(dx, dy) < 0.1) return null
  return Math.atan2(dy, dx) * 180 / Math.PI
}

function WorldTrackMap({ observation }: { observation: Observation }) {
  const { track, error } = useGroundTrack(observation.id)
  return <WorldTrackMapView observation={observation} track={track} error={error} />
}

function WorldTrackMapView({ observation, track, error }: { observation: Observation; track: GroundTrack | null; error: string }) {
  const now = useClock()
  const segments = useMemo(() => {
    if (!track?.points.length) return []
    const paths: string[][] = [[]]
    let previous = track.points[0]
    for (const point of track.points) {
      if (Math.abs(point.longitude - previous.longitude) > 180) paths.push([])
      const projected = projectWorldPoint(point)
      paths[paths.length - 1].push(`${paths[paths.length - 1].length ? 'L' : 'M'} ${projected.x.toFixed(1)} ${projected.y.toFixed(1)}`)
      previous = point
    }
    return paths.filter(path => path.length > 1).map(path => path.join(' '))
  }, [track])
  const livePoint = useMemo(() => interpolateGroundTrackPoint(track, now), [track, now])
  const directionAngle = useMemo(() => trackDirectionAngle(track, now, point => projectWorldPoint(point)), [track, now])
  const current = livePoint ? projectWorldPoint(livePoint) : null, station = track?.station ? projectWorldPoint(track.station) : null
  return <div className="world-map-wrap"><div className="panel-title"><div><small>WORLD REFERENCE</small><h2>Ground track</h2></div>{livePoint && <span className="timeline-count">{livePoint.latitude.toFixed(2)}°, {livePoint.longitude.toFixed(2)}°</span>}</div><div className="world-map-frame">{track ? <svg className="world-map" viewBox="0 0 262 134" role="img" aria-label={`World map showing ${observationSatellite(observation)} ground track and station position`}><rect className="world-ocean" x="0" y="0" width="262" height="134" /><rect className="world-border" x="1" y="1" width="260" height="132" />{[-120, -60, 0, 60, 120].map(lon => { const x = 1 + ((lon + 180) / 360) * 260; return <line className="world-grid" key={`lon-${lon}`} x1={x} y1="1" x2={x} y2="133" /> })}{[-60, -30, 0, 30, 60].map(lat => { const y = 1 + ((90 - lat) / 180) * 132; return <line className="world-grid" key={`lat-${lat}`} x1="1" y1={y} x2="261" y2={y} /> })}<g className="world-pixel-land">{WORLD_MAP_ROWS.map(([y, row]) => row.split(' ').map((cell, index) => { const [x, width] = cell.split(':').map(Number); return <rect key={`${y}-${index}`} x={x} y={y} width={width} height="2" /> }))}</g>{segments.map((path, index) => <path className="world-track" key={index} d={path} />)}{station && <g className="world-station"><circle cx={station.x} cy={station.y} r="1.7" /><path d={`M ${station.x - 3} ${station.y} L ${station.x + 3} ${station.y} M ${station.x} ${station.y - 3} L ${station.x} ${station.y + 3}`} /></g>}{current && <g className="world-satellite">{directionAngle != null && <path className="world-satellite-arrow" d="M 5.2 -2.1 L 8.8 0 L 5.2 2.1" transform={`translate(${current.x} ${current.y}) rotate(${directionAngle})`} />}<circle className="world-satellite-pulse" cx={current.x} cy={current.y} r="4" /><circle cx={current.x} cy={current.y} r="2.1" /></g>}</svg> : <div className="catalog-loading">{error ? `Ground track unavailable: ${error}` : <><span className="spinner" /> Loading ground track…</>}</div>}</div><div className="world-map-legend"><span><i className="satellite" />Satellite now</span><span><i className="track" />Ground track</span><span><i className="station" />Station</span></div></div>
}

function GlobeTrackMap({ observation, track, error }: { observation: Observation; track: GroundTrack | null; error: string }) {
  const now = useClock()
  const livePoint = useMemo(() => interpolateGroundTrackPoint(track, now), [track, now])
  const container = useRef<HTMLDivElement | null>(null)
  const globe = useRef<EncomGlobeInstance | null>(null)
  const animation = useRef<number | null>(null)
  const satellite = useRef<EncomSatellite | null>(null)
  const [globeScale, setGlobeScale] = useState(1.22)
  const [globeViewAngle, setGlobeViewAngle] = useState(0.12)
  const [globeError, setGlobeError] = useState('')
  const removeSatellite = (owner = globe.current) => {
    const current = satellite.current
    if (!current) return
    try { current.remove() } catch { /* old library cleanup is best-effort */ }
    if (owner && current.mesh) {
      try { owner.scene?.remove(current.mesh) } catch { /* old library cleanup is best-effort */ }
    }
    if (owner?.satellites && current.toString) {
      try { delete owner.satellites[current.toString()] } catch { /* old library cleanup is best-effort */ }
    }
    if (owner?.satellites) {
      for (const [key, value] of Object.entries(owner.satellites)) {
        if (value === current) delete owner.satellites[key]
      }
    }
    satellite.current = null
  }
  useEffect(() => {
    if (!track || !container.current) return
    let destroyed = false
    setGlobeError('')
    const element = container.current
    element.replaceChildren()
    const width = Math.max(280, Math.floor(element.clientWidth || 320))
    const height = globeFrameHeight(element, width)
    let instance: EncomGlobeInstance | null = null
    let observer: ResizeObserver | null = null
    const start = async () => {
      try {
        const [Constructor, { default: gridSource }] = await Promise.all([
          loadEncomGlobe(),
          import('encom-globe/grid.js?raw'),
        ])
        if (destroyed) return
        const grid = parseEncomGrid(gridSource)
        instance = new Constructor(width, height, {
          font: 'DM Mono',
          data: [],
          tiles: grid.tiles,
          baseColor: '#43d8de',
          markerColor: '#ff9f43',
          pinColor: '#ff9f43',
          satelliteColor: '#b5ef62',
          scale: globeScale,
          dayLength: 26000,
          introLinesDuration: 1600,
          introLinesCount: 48,
          maxPins: 6,
          maxMarkers: 2,
          viewAngle: globeViewAngle,
        })
        globe.current = instance
        instance.domElement.className = 'encom-globe-canvas'
        element.appendChild(instance.domElement)
        const animate = () => {
          if (destroyed) return
          try {
            if (!document.hidden) instance?.tick()
          } catch (value) {
            destroyed = true
            setGlobeError(String(value))
            return
          }
          animation.current = window.requestAnimationFrame(animate)
        }
        instance.init(() => {
          if (destroyed || !instance) return
          if (track.station) instance.addPin(track.station.latitude, track.station.longitude, 'Station')
          if (livePoint && !satellite.current) satellite.current = addEncomSatellite(instance, livePoint)
          animate()
        })
        const resize = () => {
          const currentInstance = instance
          if (!currentInstance) return
          const nextWidth = Math.max(280, Math.floor(element.clientWidth || width))
          const nextHeight = globeFrameHeight(element, nextWidth)
          if (currentInstance.camera && currentInstance.renderer) {
            currentInstance.camera.aspect = nextWidth / nextHeight
            currentInstance.camera.updateProjectionMatrix()
            currentInstance.renderer.setSize(nextWidth, nextHeight)
          }
        }
        observer = new ResizeObserver(resize)
        observer.observe(element)
      } catch (value) {
        if (!destroyed) setGlobeError(String(value))
      }
    }
    void start()
    return () => {
      destroyed = true
      observer?.disconnect()
      if (animation.current) window.cancelAnimationFrame(animation.current)
      animation.current = null
      removeSatellite(instance)
      if (instance) {
        try { instance.destroy() } catch { /* old library cleanup is best-effort */ }
        if (instance.domElement.parentElement === element) {
          try { element.removeChild(instance.domElement) } catch { /* old library cleanup is best-effort */ }
        }
      }
      if (globe.current === instance) {
        globe.current = null
      }
    }
  }, [observation.id, track])
  useEffect(() => {
    globe.current?.setScale?.(globeScale)
  }, [globeScale])
  useEffect(() => {
    if (globe.current) globe.current.viewAngle = globeViewAngle
  }, [globeViewAngle])
  useEffect(() => {
    if (!globe.current || !livePoint) return
    if (satellite.current) {
      moveEncomSatellite(satellite.current, livePoint.latitude, livePoint.longitude, 1.34)
      return
    }
    satellite.current = addEncomSatellite(globe.current, livePoint)
  }, [livePoint?.latitude, livePoint?.longitude])
  return <div className="globe-map-wrap"><div className="panel-title"><div><small>ENCOM</small><h2>Globe</h2></div><div className="globe-controls"><span className="globe-button-group"><button className="ghost" aria-label="Zoom out globe" onClick={() => setGlobeScale(value => Math.max(0.8, Number((value - 0.1).toFixed(2))))}>−</button><button className="ghost" aria-label="Zoom in globe" onClick={() => setGlobeScale(value => Math.min(1.8, Number((value + 0.1).toFixed(2))))}>+</button></span><span className="globe-button-group"><button className="ghost" aria-label="Raise globe view angle" onClick={() => setGlobeViewAngle(value => Math.min(0.7, Number((value + 0.05).toFixed(2))))}>↑</button><button className="ghost" aria-label="Lower globe view angle" onClick={() => setGlobeViewAngle(value => Math.max(-0.35, Number((value - 0.05).toFixed(2))))}>↓</button></span></div></div><div className="globe-frame">{track && !globeError ? <div ref={container} className="encom-globe-host" aria-label={`ENCOM globe showing ${observationSatellite(observation)} and station position`} /> : <div className="catalog-loading">{error || globeError ? `Globe unavailable: ${error || globeError}` : <><span className="spinner" /> Loading ENCOM globe…</>}</div>}</div></div>
}

function PolarPlot({ observation, now }: { observation: Observation; now?: Date }) {
  const center = 130, radius = 104
  const polar = (azimuth: number, elevation: number) => { const radians = (azimuth - 90) * Math.PI / 180, distance = radius * (1 - elevation / 90); return { x: center + distance * Math.cos(radians), y: center + distance * Math.sin(radians) } }
  const riseAzimuth = observation.rise_azimuth ?? 0, setAzimuth = observation.set_azimuth ?? 180
  const delta = ((setAzimuth - riseAzimuth + 540) % 360) - 180, peakAzimuth = (riseAzimuth + delta / 2 + 360) % 360
  const rise = polar(riseAzimuth, 0), peak = polar(peakAzimuth, observation.max_altitude ?? 0), set = polar(setAzimuth, 0)
  const control = { x: 2 * peak.x - (rise.x + set.x) / 2, y: 2 * peak.y - (rise.y + set.y) / 2 }
  const progress = now ? observationProgress(observation, now) : 0, live = now && listeningStatus(observation, now).className === 'live'
  const current = { x: (1 - progress) ** 2 * rise.x + 2 * (1 - progress) * progress * control.x + progress ** 2 * set.x, y: (1 - progress) ** 2 * rise.y + 2 * (1 - progress) * progress * control.y + progress ** 2 * set.y }
  return <div className="polar-wrap"><svg className="polar-plot" viewBox="0 0 260 260" role="img" aria-label={`Polar plot from ${riseAzimuth} degrees to ${setAzimuth} degrees, peak ${observation.max_altitude ?? 0} degrees`}><circle cx={center} cy={center} r={radius} /><circle cx={center} cy={center} r={radius * 2 / 3} /><circle cx={center} cy={center} r={radius / 3} /><line x1={center} y1={center - radius} x2={center} y2={center + radius} /><line x1={center - radius} y1={center} x2={center + radius} y2={center} /><text x={center} y="13">N</text><text x="250" y={center + 4}>E</text><text x={center} y="257">S</text><text x="10" y={center + 4}>W</text><text className="elevation-label" x={center + 4} y={center - radius * 2 / 3}>30°</text><text className="elevation-label" x={center + 4} y={center - radius / 3}>60°</text><path className="polar-path" d={`M ${rise.x} ${rise.y} Q ${control.x} ${control.y} ${set.x} ${set.y}`} /><circle className="polar-point rise" cx={rise.x} cy={rise.y} r="4" /><circle className="polar-point peak" cx={peak.x} cy={peak.y} r="5" /><circle className="polar-point set" cx={set.x} cy={set.y} r="4" />{live && <><circle className="polar-current-pulse" cx={current.x} cy={current.y} r="10" /><circle className="polar-current" cx={current.x} cy={current.y} r="5" /></>}</svg><div className="polar-legend"><span><i className="rise" />AOS {degrees(riseAzimuth)}</span><span><i className="peak" />MAX {degrees(observation.max_altitude)}</span><span><i className="set" />LOS {degrees(setAzimuth)}</span></div></div>
}

function MiniPolarPlot({ observation }: { observation: Observation }) {
  const center = 32, radius = 26
  const point = (azimuth: number, elevation: number) => { const angle = (azimuth - 90) * Math.PI / 180, distance = radius * (1 - elevation / 90); return { x: center + distance * Math.cos(angle), y: center + distance * Math.sin(angle) } }
  const riseAzimuth = observation.rise_azimuth ?? 0, setAzimuth = observation.set_azimuth ?? 180
  const delta = ((setAzimuth - riseAzimuth + 540) % 360) - 180, peakAzimuth = (riseAzimuth + delta / 2 + 360) % 360
  const rise = point(riseAzimuth, 0), peak = point(peakAzimuth, observation.max_altitude ?? 0), set = point(setAzimuth, 0)
  const control = { x: 2 * peak.x - (rise.x + set.x) / 2, y: 2 * peak.y - (rise.y + set.y) / 2 }
  return <svg className="mini-polar" viewBox="0 0 64 64" aria-hidden="true"><circle className="mini-polar-horizon" cx={center} cy={center} r={radius} /><path d={`M ${rise.x} ${rise.y} Q ${control.x} ${control.y} ${set.x} ${set.y}`} /><circle className="rise" cx={rise.x} cy={rise.y} r="2.4" /><circle className="peak" cx={peak.x} cy={peak.y} r="2.7" /><circle className="set" cx={set.x} cy={set.y} r="2.4" /></svg>
}

function Metric({ label, value, detail }: { label: string; value: string; detail: string }) {
  return <div className="metric"><small>{label}</small><strong>{value}</strong><span>{detail}</span></div>
}

function Timeline({ observations, now }: { observations: Observation[]; now?: Date }) {
  const start = now?.getTime() ?? Date.now(), span = 48 * 3600_000
  return <div className="timeline"><div className="timeline-axis"><span>NOW</span><span>+12H</span><span>+24H</span><span>+36H</span><span>+48H</span></div><div className="timeline-track">
    {observations.map(item => { const left = Math.max(0, Math.min(100, ((new Date(item.start || 0).getTime() - start) / span) * 100)); const width = Math.max(0.8, ((new Date(item.end || 0).getTime() - new Date(item.start || 0).getTime()) / span) * 100); return <span key={item.id} className="timeline-event" style={{ left: `${left}%`, width: `${width}%` }}><span className="timeline-tooltip"><strong>{observationSatellite(item)}</strong><span>{frequency(observationFrequency(item))} · {item.transmitter_mode || 'Unknown mode'}</span><span>{formatUtc(item.start)} → {formatUtc(item.end)}</span><span>{observationDuration(item)} · Observation #{item.id}</span></span></span> })}
  </div></div>
}

function ScheduleTimeline({ observations, passes, submissionItems, targets }: { observations: Observation[]; passes: Pass[]; submissionItems: any[]; targets: Target[] }) {
  const start = Date.now(), span = 48 * 3600_000
  const submissionByPass = new Map(submissionItems.map(item => [`${item.target_id}:${new Date(item.start).getTime()}`, item]))
  const events = [
    ...observations.map(item => ({ key: `observation-${item.id}`, start: item.start, end: item.end, label: observationSatellite(item), frequency: observationFrequency(item), mode: item.transmitter_mode, state: 'booked', id: item.id })),
    ...passes.filter(item => !submissionByPass.has(`${item.target_id}:${new Date(item.start).getTime()}`)).map(item => { const target = targets.find(value => value.id === item.target_id); return { key: `plan-${item.target_id}-${item.start}`, start: item.start, end: item.end, label: item.satellite_name, frequency: target?.center_frequency, mode: target?.transmitter_description, state: 'planned', id: undefined } }),
    ...submissionItems.map(item => { const target = targets.find(value => value.id === item.target_id); return { key: `submission-${item.key || `${item.target_id}-${item.start}`}`, start: item.start, end: item.end, label: item.satellite_name || target?.satellite_name || target?.name || item.target_id, frequency: target?.center_frequency, mode: target?.transmitter_description, state: item.status === 'scheduled' ? 'scheduled' : item.status === 'failed' ? 'failed' : item.status === 'scheduling' ? 'scheduling' : 'planned', id: item.observation_id } }),
  ]
  return <div className="schedule-timeline"><div className="timeline-legend"><span className="booked">Booked</span><span className="planned">Planned</span><span className="scheduling">Scheduling</span><span className="scheduled">Success</span><span className="failed">Failed</span></div><div className="timeline"><div className="timeline-axis"><span>NOW</span><span>+12H</span><span>+24H</span><span>+36H</span><span>+48H</span></div><div className="timeline-track">{events.map(event => { const eventStart = new Date(event.start || 0).getTime(), eventEnd = new Date(event.end || 0).getTime(); if (eventEnd < start || eventStart > start + span) return null; const left = Math.max(0, Math.min(100, ((eventStart - start) / span) * 100)), width = Math.max(0.8, ((eventEnd - eventStart) / span) * 100); return <span key={event.key} className={`timeline-event ${event.state}`} style={{ left: `${left}%`, width: `${width}%` }}><span className="timeline-tooltip"><strong>{event.label}</strong><span>{frequency(event.frequency)} · {event.mode || 'Unknown mode'}</span><span>{formatUtc(event.start)} → {formatUtc(event.end)}</span><span>{durationBetween(event.start, event.end)} · {event.state}{event.id ? ` · Observation #${event.id}` : ''}</span></span></span> })}</div></div></div>
}

function Targets({ targets, onChanged, onNotify }: { targets: Target[]; onChanged: () => void; onNotify: Notify }) {
  const [editing, setEditing] = useState<Target | null | 'new'>(null)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set()), [draggingId, setDraggingId] = useState<string | null>(null)
  const reorder = async (next: Target[], message = 'Satellite priority order updated.') => { await api('/targets/reorder', { method: 'PUT', body: JSON.stringify({ ids: next.map(t => t.id) }) }); await onChanged(); onNotify(message, 'success') }
  const move = async (index: number, offset: number) => { const next = [...targets]; const destination = index + offset; if (destination < 0 || destination >= next.length) return; [next[index], next[destination]] = [next[destination], next[index]]; await reorder(next) }
  const toggleSelected = (id: string) => setSelectedIds(current => { const next = new Set(current); if (next.has(id)) next.delete(id); else next.add(id); return next })
  const moveSelectedToTop = async () => { if (!selectedIds.size) return; const selected = targets.filter(target => selectedIds.has(target.id)), remaining = targets.filter(target => !selectedIds.has(target.id)); await reorder([...selected, ...remaining], `${selected.length} selected satellites moved to the top.`); setSelectedIds(new Set()) }
  const deleteSelected = async () => { const selected = targets.filter(target => selectedIds.has(target.id)); if (!selected.length || !confirm(`Delete ${selected.length} selected satellites from the watch list? This cannot be undone.`)) return; await Promise.all(selected.map(target => api(`/targets/${target.id}`, { method: 'DELETE' }))); setSelectedIds(new Set()); await onChanged(); onNotify(`${selected.length} satellites deleted from the watch list.`, 'success') }
  const dropTarget = async (event: React.DragEvent<HTMLDivElement>, targetId: string) => { event.preventDefault(); if (!draggingId || draggingId === targetId) { setDraggingId(null); return } const moving = targets.find(target => target.id === draggingId); if (!moving) return; const next = targets.filter(target => target.id !== draggingId), targetIndex = next.findIndex(target => target.id === targetId), rect = event.currentTarget.getBoundingClientRect(), after = event.clientY > rect.top + rect.height / 2; next.splice(Math.max(0, targetIndex + (after ? 1 : 0)), 0, moving); setDraggingId(null); await reorder(next, `${moving.satellite_name || moving.name} moved.`) }
  const remove = async (id: string) => { if (!confirm('Delete this watch target?')) return; const name = targets.find(target => target.id === id)?.satellite_name || targets.find(target => target.id === id)?.name || 'Satellite'; await api(`/targets/${id}`, { method: 'DELETE' }); setSelectedIds(current => { const next = new Set(current); next.delete(id); return next }); await onChanged(); onNotify(`${name} deleted from the watch list.`, 'success') }
  return <div className="page"><PageHeader eyebrow="WATCH TARGETS" title="Satellite list" action={<div className="button-row"><button className="danger" disabled={!selectedIds.size} onClick={() => deleteSelected().catch(error => onNotify(String(error), 'error'))}>Delete selected ({selectedIds.size})</button><button className="ghost" disabled={!selectedIds.size} onClick={() => moveSelectedToTop().catch(error => onNotify(String(error), 'error'))}>Move selected to top ({selectedIds.size})</button><button className="primary" onClick={() => setEditing('new')}>Add satellite</button></div>} />
    <p className="page-intro">The list order is the scheduling priority: satellites nearer the top are considered first in list-based sort modes.</p>
    {targets.length > 0 && <div className="target-bulk-toolbar"><label><input type="checkbox" checked={selectedIds.size === targets.length} onChange={event => setSelectedIds(event.target.checked ? new Set(targets.map(target => target.id)) : new Set())} /> Select all</label><span>Drag the grip to reorder, or select several satellites and move them to the top.</span></div>}
    <div className="panel target-table">{targets.length === 0 && <div className="empty">No satellites yet. Add the first watch target.</div>}{targets.map((target, index) => <div className={`target-row ${draggingId === target.id ? 'dragging' : ''}`} key={target.id} onDragOver={event => { if (draggingId) { event.preventDefault(); event.dataTransfer.dropEffect = 'move' } }} onDrop={event => dropTarget(event, target.id).catch(error => onNotify(String(error), 'error'))}>
      <label className="target-select" title={`Select ${target.satellite_name || target.name}`}><input type="checkbox" checked={selectedIds.has(target.id)} onChange={() => toggleSelected(target.id)} /></label>
      <div className="order-controls"><span className="drag-handle" draggable onDragStart={event => { setDraggingId(target.id); event.dataTransfer.effectAllowed = 'move'; event.dataTransfer.setData('text/plain', target.id) }} onDragEnd={() => setDraggingId(null)} title="Drag to reorder">⋮⋮</span><button onClick={() => move(index, -1).catch(error => onNotify(String(error), 'error'))}>↑</button><span>{String(index + 1).padStart(2, '0')}</span><button onClick={() => move(index, 1).catch(error => onNotify(String(error), 'error'))}>↓</button></div>
      <div className="target-main"><div><strong>{target.satellite_name || target.name}</strong><small>{target.sat_id} · NORAD {target.norad_cat_id || '—'}</small></div><div className="tags">{target.requires_station_daylight && <span>Station daylight</span>}{target.min_peak_elevation != null && <span>Peak ≥ {target.min_peak_elevation}°</span>}{target.max_peak_elevation != null && <span>Peak ≤ {target.max_peak_elevation}°</span>}{target.min_azimuth != null && <span>Az {target.min_azimuth}–{target.max_azimuth}°</span>}</div></div>
      <div className="target-meta"><strong>{target.transmitter_description || target.transmitter_uuid}</strong><small>{frequency(target.center_frequency)}</small></div>
      <div className="row-actions"><button className="ghost" onClick={() => setEditing(target)}>Edit</button><button className="danger" onClick={() => remove(target.id).catch(e => onNotify(String(e), 'error'))}>Delete</button></div>
    </div>)}</div>{editing && <TargetEditor value={editing === 'new' ? undefined : editing} onClose={() => setEditing(null)} onSaved={async () => { const action = editing === 'new' ? 'added' : 'updated'; setEditing(null); await onChanged(); onNotify(`Satellite ${action} successfully.`, 'success') }} onNotify={onNotify} />}</div>
}

function TargetEditor({ value, onClose, onSaved, onNotify }: { value?: Target; onClose: () => void; onSaved: () => void; onNotify: Notify }) {
  const [satellites, setSatellites] = useState<any[]>([]), [loadingSatellites, setLoadingSatellites] = useState(true), [satelliteSearch, setSatelliteSearch] = useState(value?.satellite_name || value?.name || '')
  const [transmitters, setTransmitters] = useState<TransmitterInsight[]>([]), [loadingTransmitters, setLoadingTransmitters] = useState(false), [loadingInsights, setLoadingInsights] = useState(false), [insightError, setInsightError] = useState('')
  const transmitterRequest = useRef(0)
  const [form, setForm] = useState<any>(value || { name: '', sat_id: '', transmitter_uuid: '', priority: 1, enabled: true, requires_station_daylight: false, daylight_solar_elevation: -6 })
  const loadSatellites = async (force = false) => { setLoadingSatellites(true); try { const value = await api<any>(`/satellites${force ? '?force=true' : ''}`); const results = value.results || []; setSatellites(results); if (force) onNotify(`Satellite catalog updated: ${results.length} records.`, 'success') } catch (error) { onNotify(`Satellite catalog update failed: ${String(error)}`, 'error') } finally { setLoadingSatellites(false) } }
  useEffect(() => { void loadSatellites(false) }, [])
  const loadInsights = async (satId: string, requestId: number, force = false) => {
    setLoadingInsights(true); setInsightError('')
    try {
      const value = await api<any>(`/satellites/${satId}/transmitter-insights${force ? '?force=true' : ''}`)
      if (transmitterRequest.current !== requestId) return
      setTransmitters(value.results || [])
      if (force) onNotify('Transmitter statistics updated.', 'success')
    } catch (error) {
      if (transmitterRequest.current !== requestId) return
      setInsightError(`Network statistics unavailable: ${String(error)}`)
      if (force) onNotify(`Transmitter statistics update failed: ${String(error)}`, 'error')
    } finally { if (transmitterRequest.current === requestId) setLoadingInsights(false) }
  }
  const loadTransmitters = async (satId: string, requestId: number) => {
    setLoadingTransmitters(true); setInsightError('')
    try {
      const value = await api<any>(`/satellites/${satId}/transmitters`)
      if (transmitterRequest.current !== requestId) return
      const matching = (value.results || []).filter((item: any) => !item.sat_id || item.sat_id === satId)
      const active = matching.filter((item: any) => item.status === 'active'), available = active.length ? active : matching
      setTransmitters(available.map((item: any) => ({ ...item, network_stats: undefined, stats_max_good_count: 0, recent_good_count: 0, recommended: available.length === 1 })))
      setLoadingTransmitters(false)
      void loadInsights(satId, requestId)
    } catch (error) {
      if (transmitterRequest.current !== requestId) return
      setTransmitters([]); setLoadingTransmitters(false)
      onNotify(`Transmitter list update failed: ${String(error)}`, 'error')
    }
  }
  useEffect(() => {
    const requestId = ++transmitterRequest.current
    setTransmitters([]); setInsightError(''); setLoadingInsights(false)
    if (form.sat_id) void loadTransmitters(form.sat_id, requestId)
    return () => { if (transmitterRequest.current === requestId) transmitterRequest.current += 1 }
  }, [form.sat_id])
  const aliases = (satellite: any) => Array.isArray(satellite.names) ? satellite.names.join(', ') : satellite.names || satellite.aliases || satellite.alternative_names || ''
  const satelliteStatus = (satellite: any) => {
    const raw = String(satellite.status || 'unknown').trim().toLocaleLowerCase()
    if (raw === 'in orbit') return { label: 'In orbit', className: 'in-orbit' }
    if (raw === 're-entered' || raw === 'reentered') return { label: 'Re-entered', className: 're-entered' }
    if (raw === 'future') return { label: 'Future', className: 'future' }
    if (raw === 'launch failed') return { label: 'Launch failed', className: 'launch-failed' }
    return { label: raw ? raw.replace(/\b\w/g, value => value.toUpperCase()) : 'Unknown', className: 'unknown' }
  }
  const filteredSatellites = useMemo(() => { const keyword = satelliteSearch.trim().toLocaleLowerCase(); if (!keyword) return satellites; return satellites.filter(satellite => [satellite.sat_id, satellite.norad_cat_id, satellite.name, aliases(satellite)].some(value => String(value ?? '').toLocaleLowerCase().includes(keyword))) }, [satellites, satelliteSearch])
  const selectSatellite = (satellite: any) => { setSatelliteSearch(satellite.name || aliases(satellite) || satellite.sat_id); setForm({ ...form, sat_id: satellite.sat_id, transmitter_uuid: '', transmitter_success_rate: null, transmitter_good_count: null, transmitter_max_good_count: null }) }
  const number = (key: string, input: string) => setForm({ ...form, [key]: input === '' ? null : Number(input) })
  const save = async () => { const selected = satellites.find(s => s.sat_id === form.sat_id); const tx = transmitters.find(t => t.uuid === form.transmitter_uuid); const stats = tx?.network_stats; const preserveSnapshot = !tx && value?.transmitter_uuid === form.transmitter_uuid; const body = { ...form, name: form.name || selected?.name || 'Satellite', satellite_name: selected?.name || form.satellite_name, norad_cat_id: selected?.norad_cat_id || form.norad_cat_id, transmitter_description: tx?.description || form.transmitter_description, center_frequency: tx?.downlink_low || form.center_frequency, transmitter_success_rate: stats ? stats.success_rate / 100 : preserveSnapshot ? form.transmitter_success_rate ?? null : null, transmitter_good_count: stats?.good_count ?? (preserveSnapshot ? form.transmitter_good_count ?? null : null), transmitter_max_good_count: tx ? tx.stats_max_good_count : preserveSnapshot ? form.transmitter_max_good_count ?? null : null }; delete body.id; delete body.sort_order; delete body.failure_count; delete body.health_status; delete body.last_error; delete body.created_at; delete body.updated_at; await api(value ? `/targets/${value.id}` : '/targets', { method: value ? 'PUT' : 'POST', body: JSON.stringify(body) }); onSaved() }
  return <div className="modal-backdrop"><div className="modal"><div className="panel-title"><div><small>WATCH TARGET</small><h2>{value ? 'Edit satellite' : 'Add satellite'}</h2></div><button className="ghost" onClick={onClose}>Close</button></div>
    <section className="satellite-picker"><div className="picker-title"><label>Search satellites<input value={satelliteSearch} onChange={e => setSatelliteSearch(e.target.value)} placeholder="Name, alias, SatNOGS ID or NORAD ID" /></label><button className="ghost" disabled={loadingSatellites} onClick={() => loadSatellites(true)}>Refresh catalog</button></div>{form.sat_id && <div className="selected-satellite"><span>Selected: <strong>{satellites.find(s => s.sat_id === form.sat_id)?.name || form.satellite_name || form.name}</strong></span><button className="ghost" onClick={() => { setSatelliteSearch(''); setForm({ ...form, sat_id: '', transmitter_uuid: '' }); setTransmitters([]) }}>Clear</button></div>}{loadingSatellites ? <div className="catalog-loading"><span className="spinner" /> Loading satellite catalog…</div> : <><div className="satellite-results">{filteredSatellites.slice(0, 100).map(satellite => { const status = satelliteStatus(satellite); return <button className={form.sat_id === satellite.sat_id ? 'selected' : ''} key={satellite.sat_id} onClick={() => selectSatellite(satellite)}><div><strong>{satellite.name || aliases(satellite) || satellite.sat_id}</strong><small>NORAD {satellite.norad_cat_id || '—'} · {satellite.sat_id}</small>{aliases(satellite) && <small>Aliases: {aliases(satellite)}</small>}</div><span className="satellite-result-status"><span className={`satellite-status ${status.className}`}>{status.label}</span>{form.sat_id === satellite.sat_id && <span className="satellite-selected">Selected</span>}</span></button> })}</div>{!filteredSatellites.length && <div className="catalog-loading">No satellites match “{satelliteSearch}”.</div>}{filteredSatellites.length > 100 && <div className="catalog-limit">Showing first 100 of {filteredSatellites.length}; refine the search to narrow the list.</div>}</>}</section>
    <div className="form-grid"><label>Minimum horizon °<input type="number" value={form.min_elevation ?? ''} onChange={e => number('min_elevation', e.target.value)} /></label><label>Minimum peak °<input type="number" value={form.min_peak_elevation ?? ''} onChange={e => number('min_peak_elevation', e.target.value)} /></label><label>Maximum peak °<input type="number" value={form.max_peak_elevation ?? ''} onChange={e => number('max_peak_elevation', e.target.value)} /></label><label>Azimuth from °<input type="number" value={form.min_azimuth ?? ''} onChange={e => number('min_azimuth', e.target.value)} /></label><label>Azimuth to °<input type="number" value={form.max_azimuth ?? ''} onChange={e => number('max_azimuth', e.target.value)} /></label></div>
    {form.sat_id && <section className="transmitter-picker"><div className="picker-title"><div><small>TRANSMITTER EVIDENCE</small><strong>Select a transmitter</strong></div><button className="ghost" disabled={loadingTransmitters || loadingInsights || !transmitters.length} onClick={() => loadInsights(form.sat_id, transmitterRequest.current, true)}>Refresh stats</button></div>{loadingTransmitters && <div className="picker-loading"><span className="spinner" /> Loading transmitter list…</div>}{!loadingTransmitters && loadingInsights && <div className="picker-loading nonblocking"><span className="spinner" /> Transmitter list ready · loading Network statistics and two recent good-observation pages in the background…</div>}{!loadingTransmitters && insightError && <div className="picker-loading insight-warning">{insightError} · You can still select and save a transmitter.</div>}{!loadingTransmitters && !transmitters.length && <div className="picker-loading">No active transmitters found.</div>}{transmitters.map(tx => <button className={`transmitter-choice ${form.transmitter_uuid === tx.uuid ? 'selected' : ''}`} key={tx.uuid} onClick={() => setForm({ ...form, transmitter_uuid: tx.uuid })}><div className="tx-heading"><div><strong>{tx.description || tx.mode || tx.uuid}</strong><small>{tx.mode || 'Unknown mode'} · {frequency(tx.downlink_low)}</small></div>{tx.recommended && <span className="recommended">Recommended{transmitters.length > 1 ? ` · ${tx.recent_good_count} recent good` : ''}</span>}</div><TransmitterStatsBar transmitter={tx} loading={loadingInsights} /></button>)}</section>}
    <label className="check"><input type="checkbox" checked={form.requires_station_daylight} onChange={e => setForm({ ...form, requires_station_daylight: e.target.checked })} /> Only schedule when the station is in daylight</label>
    <div className="modal-actions"><button className="ghost" onClick={onClose}>Cancel</button><button className="primary" disabled={!form.sat_id || !form.transmitter_uuid} onClick={() => save().catch(e => onNotify(String(e), 'error'))}>Save target</button></div>
  </div></div>
}

function TransmitterStatsBar({ transmitter, loading = false }: { transmitter: TransmitterInsight; loading?: boolean }) {
  const stats = transmitter.network_stats
  if (!stats) return <div className="stats-missing">{loading ? 'Statistics loading in the background…' : 'Network statistics unavailable · selection remains available'}</div>
  const good = stats.good_count || 0, bad = stats.bad_count || 0, unknown = (stats.unknown_count || 0) + (stats.future_count || 0), total = Math.max(1, good + bad + unknown)
  const pct = (value: number) => `${(value / total) * 100}%`
  return <div className="tx-stats"><div className="ratio-bar" title={`Bad ${bad} · Unknown/future ${unknown} · Good ${good}`}><span className="ratio-bad" style={{ width: pct(bad) }} /><span className="ratio-unknown" style={{ width: pct(unknown) }} /><span className="ratio-good" style={{ width: pct(good) }} /></div><div className="ratio-legend"><span className="bad">Bad {stats.bad_rate}%</span><span className="unknown">Unknown {Math.round((unknown / total) * 100)}%</span><span className="good">Good {stats.success_rate}%</span><span>{stats.good_count.toLocaleString()} valid receptions</span></div></div>
}

function Schedule({ settings, targets, onNotify }: { settings: Settings; targets: Target[]; onNotify: Notify }) {
  const [plan, setPlan] = useState<any>(null), [draftPasses, setDraftPasses] = useState<Pass[]>([]), [planJob, setPlanJob] = useState<any>({ status: 'idle' }), [scheduleJob, setScheduleJob] = useState<any>({ status: 'idle' }), [result, setResult] = useState<any>(null)
  const [stationObservations, setStationObservations] = useState<Observation[]>([]), [timelineLoading, setTimelineLoading] = useState(false)
  const activePlanJob = useRef<string | null>(null), activeScheduleJob = useRef<string | null>(null), loadedPlanJob = useRef<string | null>(null), processedScheduleJob = useRef<string | null>(null), timelineRefreshInFlight = useRef(false), timelinePollTimer = useRef<number | null>(null)
  const refreshStationTimeline = async (force = false) => {
    if (timelineRefreshInFlight.current) return
    timelineRefreshInFlight.current = true; setTimelineLoading(true)
    try {
      const value = await api<any>(`/observations/overview${force ? '?force=true' : ''}`), items = value.results || []
      setStationObservations(items)
      if (value.cache?.refreshing) {
        if (timelinePollTimer.current) window.clearTimeout(timelinePollTimer.current)
        timelinePollTimer.current = window.setTimeout(() => { timelinePollTimer.current = null; void refreshStationTimeline(false).catch(error => onNotify(`Station timeline update failed: ${String(error)}`, 'error')) }, 15000)
      }
    } finally { timelineRefreshInFlight.current = false; setTimelineLoading(false) }
  }
  const updateJobs = async () => {
    try {
      const [nextPlanJob, nextScheduleJob] = await Promise.all([api<any>('/plans/status'), api<any>('/schedules/status')])
      setPlanJob(nextPlanJob); setScheduleJob(nextScheduleJob)
      if (nextPlanJob.status === 'completed' && nextPlanJob.result) {
        if (loadedPlanJob.current !== nextPlanJob.job_id) { setPlan(nextPlanJob.result); setDraftPasses([...(nextPlanJob.result.selected || [])]); loadedPlanJob.current = nextPlanJob.job_id }
        if (activePlanJob.current === nextPlanJob.job_id) { onNotify(`Plan calculated: ${nextPlanJob.result.selected?.length || 0} passes selected.`, 'success'); activePlanJob.current = null }
      } else if (nextPlanJob.status === 'failed' && activePlanJob.current === nextPlanJob.job_id) { onNotify(`Plan calculation failed: ${nextPlanJob.message}`, 'error'); activePlanJob.current = null }
      if (nextScheduleJob.status === 'completed' && nextScheduleJob.result) {
        setResult(nextScheduleJob.result)
        if (processedScheduleJob.current !== nextScheduleJob.job_id) {
          const resultItems = nextScheduleJob.result.items || []
          const keep = new Set(resultItems.filter((item: any) => item.status !== 'scheduled').map((item: any) => `${item.target_id}:${new Date(item.start).getTime()}`))
          const plannedByKey = new Map([...(plan?.selected || []), ...draftPasses].map((item: Pass) => [`${item.target_id}:${new Date(item.start).getTime()}`, item]))
          const additions: Observation[] = resultItems.filter((item: any) => item.status === 'scheduled' && item.observation_id).map((item: any) => {
            const planned = plannedByKey.get(`${item.target_id}:${new Date(item.start).getTime()}`), target = targets.find(value => value.id === item.target_id)
            return { id: Number(item.observation_id), start: item.start, end: item.end, satellite_name: item.satellite_name || planned?.satellite_name || target?.satellite_name || target?.name, sat_id: planned?.sat_id || target?.sat_id, transmitter_uuid: planned?.transmitter_uuid || target?.transmitter_uuid, transmitter_description: target?.transmitter_description, center_frequency: target?.center_frequency, max_altitude: planned?.peak_elevation, rise_azimuth: planned?.rise_azimuth, set_azimuth: planned?.set_azimuth, status: 'future' }
          })
          if (additions.length) setStationObservations(current => {
            const byId = new Map(current.map(item => [item.id, item]))
            additions.forEach(item => byId.set(item.id, { ...byId.get(item.id), ...item }))
            return activeUpcoming([...byId.values()]).sort((a, b) => new Date(a.start || 0).getTime() - new Date(b.start || 0).getTime())
          })
          setDraftPasses(current => current.filter(item => keep.has(`${item.target_id}:${new Date(item.start).getTime()}`)))
          processedScheduleJob.current = nextScheduleJob.job_id
        }
        if (activeScheduleJob.current === nextScheduleJob.job_id) { const canceled = nextScheduleJob.result.status === 'canceled'; onNotify(canceled ? `Scheduling stopped: ${nextScheduleJob.result.success_count || 0} succeeded, ${nextScheduleJob.result.pending_count || 0} remain.` : `Scheduling finished: ${nextScheduleJob.result.success_count || 0} succeeded, ${nextScheduleJob.result.failure_count || 0} failed.`, canceled ? 'info' : nextScheduleJob.result.failure_count ? 'error' : 'success'); activeScheduleJob.current = null }
      } else if (nextScheduleJob.status === 'failed' && activeScheduleJob.current === nextScheduleJob.job_id) { onNotify(`Scheduling failed: ${nextScheduleJob.message}`, 'error'); activeScheduleJob.current = null }
    } catch (error) { onNotify(`Cannot read background task status: ${String(error)}`, 'error') }
  }
  useEffect(() => { void updateJobs() }, [])
  useEffect(() => {
    void refreshStationTimeline(false).catch(error => onNotify(`Station timeline update failed: ${String(error)}`, 'error'))
    return () => { if (timelinePollTimer.current) window.clearTimeout(timelinePollTimer.current) }
  }, [])
  useEffect(() => {
    if (planJob.status !== 'running' && scheduleJob.status !== 'running') return
    const timer = window.setInterval(() => void updateJobs(), 1000)
    return () => window.clearInterval(timer)
  }, [planJob.status, scheduleJob.status])
  const build = async () => { try { const job: any = await api('/plans/start?force=true', { method: 'POST', body: JSON.stringify({}) }); activePlanJob.current = job.job_id; setPlanJob(job); onNotify('Plan calculation started in the background.', 'info') } catch (error) { onNotify(String(error), 'error') } }
  const startSchedule = async (passes: Pass[]) => { try { setResult(null); const job: any = await api('/schedules/start', { method: 'POST', body: JSON.stringify({ passes, trigger_type: 'manual' }) }); activeScheduleJob.current = job.job_id; setScheduleJob(job); onNotify('Observation submission started in the background.', 'info') } catch (error) { onNotify(String(error), 'error') } }
  const cancelSchedule = async () => { try { const job = await api<any>('/schedules/cancel', { method: 'POST' }); setScheduleJob(job); onNotify('Stop requested. The current API request will finish before submission stops.', 'info') } catch (error) { onNotify(`Cannot stop submission: ${String(error)}`, 'error') } }
  const submit = async () => { if (!draftPasses.length) { onNotify('The review list is empty. Recalculate the plan or keep at least one pass.', 'error'); return } if (confirm(`Submit the ${draftPasses.length} reviewed observations in the displayed order?`)) await startSchedule(draftPasses) }
  const movePass = (index: number, delta: number) => setDraftPasses(current => { const destination = index + delta; if (destination < 0 || destination >= current.length) return current; const next = [...current], [item] = next.splice(index, 1); next.splice(destination, 0, item); return next })
  const removePass = (index: number) => setDraftPasses(current => current.filter((_, itemIndex) => itemIndex !== index))
  const loading = planJob.status === 'running', submitting = scheduleJob.status === 'running'
  const skipReasons = useMemo(() => Object.entries((plan?.skipped || []).reduce((counts: Record<string, number>, item: any) => { const reason = item.reason || 'unknown'; counts[reason] = (counts[reason] || 0) + 1; return counts }, {})).sort((a: any, b: any) => b[1] - a[1]), [plan])
  const submissionItems = scheduleJob.items || result?.items || []
  return <div className="page"><PageHeader eyebrow="PLANNING DESK" title="Build an observation plan" action={<button className="primary" disabled={loading || submitting || !targets.length} onClick={build}>{loading ? 'Calculating…' : 'Recalculate passes'}</button>} />
    <section className="hero-grid"><Metric label="Engine" value={settings.prediction_engine === 'satnogs_predict' ? 'SatNOGS' : 'Skyfield'} detail={settings.comparison_enabled ? 'Comparison enabled' : 'Primary only'} /><Metric label="Sort mode" value={settings.sort_mode.replaceAll('_', ' ')} detail="Configured in Settings" /><Metric label="Planning horizon" value={`${settings.horizon_hours}H`} detail="All non-conflicting passes" /><Metric label="Enabled targets" value={String(targets.filter(t => t.enabled).length)} detail={`${settings.satellites_per_run} observations / API batch`} /></section>
    {loading && <JobProgress job={planJob} label="PLAN CALCULATION" />}{submitting && <JobProgress job={scheduleJob} label="OBSERVATION SUBMISSION" action={<button className="danger" disabled={scheduleJob.stage === 'canceling'} onClick={cancelSchedule}>{scheduleJob.stage === 'canceling' ? 'Stopping…' : 'Stop submission'}</button>} />}
    <section className="panel schedule-timeline-panel"><div className="panel-title"><div><small>STATION + CURRENT PLAN · 48 HOURS</small><h2>Scheduling timeline</h2></div>{timelineLoading && <span className="timeline-count">Updating station reservations…</span>}</div><ScheduleTimeline observations={stationObservations} passes={draftPasses} submissionItems={submissionItems} targets={targets} /></section>
    {!plan && !loading && <div className="panel empty">No cached plan is available. Calculate a preview before submitting observations.</div>}{plan && <div className="panel review-plan"><div className="panel-title"><div><small>REVIEW REQUIRED · {formatUtc(plan.start)} → {formatUtc(plan.end)}{planJob.cached ? ' · cached result' : ''}</small><h2>{draftPasses.length} ready to submit / {plan.selected.length} available</h2></div><button className="primary" disabled={!draftPasses.length || submitting || loading} onClick={submit}>{submitting ? 'Submitting…' : `Confirm and submit ${draftPasses.length}`}</button></div><p className="review-help">All non-conflicting passes are included by default. Remove unwanted passes or change their submission order before confirming.</p>{!plan.selected.length && <div className="result warning">No non-conflicting passes were selected. The reasons below explain why.</div>}<div className="skip-summary">{skipReasons.slice(0, 8).map(([reason, count]: any) => <span key={reason}><strong>{count}</strong>{String(reason).replaceAll('_', ' ')}</span>)}</div><div className="pass-list">{draftPasses.map((item: Pass, index: number) => <div className="pass-row review-row" key={`${item.target_id}-${item.start}`}><div className="pass-order"><strong>#{index + 1}</strong><span><button className="ghost" aria-label={`Move ${item.satellite_name} up`} disabled={submitting || index === 0} onClick={() => movePass(index, -1)}>↑</button><button className="ghost" aria-label={`Move ${item.satellite_name} down`} disabled={submitting || index === draftPasses.length - 1} onClick={() => movePass(index, 1)}>↓</button></span></div><div><strong>{item.satellite_name}</strong><small>{item.engine.replace('_', ' ')}</small></div><div><strong>{formatUtc(item.start)}</strong><small>{Math.round((new Date(item.end).getTime() - new Date(item.start).getTime()) / 1000)} sec</small></div><div><strong>{item.peak_elevation.toFixed(1)}° peak</strong><small>Az {item.rise_azimuth.toFixed(0)}° → {item.set_azimuth.toFixed(0)}°</small></div><MiniPolarPlot observation={{ id: index, max_altitude: item.peak_elevation, rise_azimuth: item.rise_azimuth, set_azimuth: item.set_azimuth }} /><button className="danger" disabled={submitting} onClick={() => removePass(index)}>Remove</button></div>)}{!draftPasses.length && plan.selected.length > 0 && <div className="empty">All passes were removed from this review list. Recalculate to restore them.</div>}</div></div>}
    {submissionItems.length > 0 && <div className={`panel schedule-result ${result?.failure_count || result?.status === 'canceled' || scheduleJob.status === 'failed' ? 'warning' : result ? 'success' : ''}`}><div className="panel-title"><div><small>{submitting ? 'LIVE SUBMISSION STATUS' : 'LAST SUBMISSION RESULT'}</small><h2>{result ? result.status === 'canceled' ? `Run canceled: ${result.success_count} scheduled, ${result.pending_count} remaining` : `Run ${result.status}: ${result.success_count} scheduled, ${result.failure_count} failed` : `${submissionItems.filter((item: any) => item.status === 'scheduled').length} / ${submissionItems.length} scheduled`}</h2></div>{result?.run_id && <span className="muted">{result.run_id}</span>}</div><div className="submission-status-list">{submissionItems.map((item: any, index: number) => <div className={`submission-status-row ${item.status}`} key={item.key || `${item.target_id}-${item.start}`}><span className="submission-index">#{index + 1}</span><div><strong>{item.satellite_name || item.target_id}</strong><small>{formatUtc(item.start)}</small></div><span className="submission-state">{item.status === 'waiting' ? 'Waiting' : item.status === 'retry_waiting' ? 'Retry queued' : item.status === 'scheduling' ? 'Scheduling…' : item.status === 'scheduled' ? `Scheduled${item.observation_id ? ` #${item.observation_id}` : ''}` : 'Failed'}</span>{item.error && <small className="submission-error">{item.error}</small>}</div>)}</div></div>}
  </div>
}

function JobProgress({ job, label, action }: { job: any; label: string; action?: React.ReactNode }) {
  const progress = job.progress || {}, current = progress.current ?? progress.page, total = progress.total
  const percentage = current != null && total ? Math.min(100, (current / total) * 100) : null
  return <section className="panel job-progress"><div className="job-progress-heading"><span className="spinner" /><div><small>{label} · {String(job.stage || 'working').replaceAll('_', ' ')}</small><strong>{job.message || 'Working in the background…'}</strong></div>{current != null && <span>{current}{total ? ` / ${total}` : ''}</span>}{action}</div><div className={`job-progress-bar ${percentage == null ? 'indeterminate' : ''}`}><span style={percentage == null ? undefined : { width: `${percentage}%` }} /></div>{progress.records != null && <small>{progress.records} records loaded</small>}<p>Safe to leave this page. The task continues on the server.</p></section>
}

type ReceptionSearchForm = {
  observationId: string
  satellite: string
  satId: string
  noradCatId: string
  mode: string
  transmitterUuid: string
  observer: string
  status: 'all' | 'good' | 'bad' | 'unknown' | 'failed'
}

const EMPTY_RECEPTION_SEARCH: ReceptionSearchForm = { observationId: '', satellite: '', satId: '', noradCatId: '', mode: '', transmitterUuid: '', observer: '', status: 'all' }

function ObservationList({ future, title, targets, selectedId, onNavigate, onNotify }: { future: boolean; title: string; targets: Target[]; selectedId: number | null; onNavigate: (page: Page, observationId?: number | null, replace?: boolean) => void; onNotify: (message: string, tone?: 'success' | 'error' | 'info') => void }) {
  const now = useClock()
  const [items, setItems] = useState<Observation[]>([]), [cursor, setCursor] = useState<string | null>(null), [loading, setLoading] = useState(false)
  const [receptionSearch, setReceptionSearch] = useState<ReceptionSearchForm>(EMPTY_RECEPTION_SEARCH)
  const [appliedReceptionSearch, setAppliedReceptionSearch] = useState<ReceptionSearchForm>(EMPTY_RECEPTION_SEARCH)
  const [progress, setProgress] = useState({ page: 0, records: 0 })
  const request = useRef<AbortController | null>(null)
  const serverRefreshPollTimer = useRef<number | null>(null)
  const pollAfterServerRefresh = () => {
    if (serverRefreshPollTimer.current) window.clearTimeout(serverRefreshPollTimer.current)
    serverRefreshPollTimer.current = window.setTimeout(() => {
      serverRefreshPollTimer.current = null
      if (future) void loadUpcoming(false, true)
      else void loadReceptionPage(true, false)
    }, 15000)
  }
  const loadUpcoming = async (force = false, silent = false) => {
    if (silent && request.current) return
    request.current?.abort()
    const controller = new AbortController()
    request.current = controller
    if (!silent) setLoading(true)
    try {
      const data = await api<any>(`/observations/overview${force ? '?force=true' : ''}`, { signal: controller.signal })
      const active = activeUpcoming(data.results || [])
      setItems(active); setProgress({ page: data.cache?.pages || 0, records: active.length })
      if (force) onNotify(`Upcoming observations updated: ${active.length} records.`, 'success')
    } catch (error) {
      if ((error as Error).name !== 'AbortError') {
        if (!silent) onNotify(`Upcoming refresh failed: ${String(error)}`, 'error')
      }
    } finally {
      if (request.current === controller) { request.current = null; setLoading(false) }
    }
  }
  const loadReceptionPage = async (reset = false, force = false, query: ReceptionSearchForm = appliedReceptionSearch) => {
    setLoading(true)
    try {
      const activeCursor = reset ? null : cursor, params = new URLSearchParams()
      if (activeCursor) params.set('cursor', activeCursor)
      if (force) params.set('force', 'true')
      if (query.observationId.trim()) params.set('observation_id', query.observationId.trim().replace(/^#/, ''))
      if (query.satellite.trim()) params.set('satellite', query.satellite.trim())
      if (query.satId.trim()) params.set('sat_id', query.satId.trim())
      if (query.noradCatId.trim()) params.set('norad_cat_id', query.noradCatId.trim())
      if (query.mode.trim()) params.set('transmitter_mode', query.mode.trim())
      if (query.transmitterUuid.trim()) params.set('transmitter_uuid', query.transmitterUuid.trim())
      if (query.observer.trim()) params.set('observer', query.observer.trim())
      if (query.status !== 'all') params.set('status', query.status)
      const data = await api<any>(`/observations/receptions${params.size ? `?${params}` : ''}`)
      const nextCursor = data.next_cursor || null
      setItems(previous => reset ? data.results : [...previous, ...data.results.filter((value: Observation) => !previous.some(item => item.id === value.id))])
      setCursor(nextCursor)
      if (data.cache?.refreshing) pollAfterServerRefresh()
      if (reset) onNotify(`Online Reception search completed: ${data.results.length} records loaded.`, 'success')
    } catch (error) { onNotify(`Reception archive update failed: ${String(error)}`, 'error') }
    finally { setLoading(false) }
  }
  const applyReceptionSearch = async (query: ReceptionSearchForm) => {
    setAppliedReceptionSearch(query); setItems([]); setCursor(null)
    await loadReceptionPage(true, false, query)
  }
  useEffect(() => {
    setItems([]); setCursor(null); setProgress({ page: 0, records: 0 })
    if (future) void loadUpcoming(false); else void loadReceptionPage(true, false)
    const poll = future ? window.setInterval(() => void loadUpcoming(false, true), 15000) : undefined
    return () => { window.clearInterval(poll); request.current?.abort(); if (serverRefreshPollTimer.current) window.clearTimeout(serverRefreshPollTimer.current) }
  }, [future])
  const receptionStatus = (item: Observation): 'good' | 'bad' | 'unknown' | 'failed' => { const value = String(item.vetted_status || item.status || '').toLocaleLowerCase(); return value === 'good' ? 'good' : value === 'bad' ? 'bad' : value === 'failed' ? 'failed' : 'unknown' }
  const visibleItems = future ? activeUpcoming(items, now.getTime()) : items
  if (selectedId != null) {
    const selectedIndex = visibleItems.findIndex(item => item.id === selectedId)
    const previousId = selectedIndex > 0 ? visibleItems[selectedIndex - 1].id : null
    const nextId = selectedIndex >= 0 && selectedIndex < visibleItems.length - 1 ? visibleItems[selectedIndex + 1].id : null
    const currentPage = future ? 'observations' : 'receptions'
    return <ObservationDetail observationId={selectedId} routePage={currentPage} previousId={previousId} nextId={nextId} targets={targets} onBack={() => onNavigate(currentPage)} onNavigate={(page, id, replace) => onNavigate(page, id, replace)} />
  }
  return <div className="page"><PageHeader eyebrow={future ? 'STATION QUEUE' : 'RECEIVED SIGNALS'} title={title} action={<button className="ghost" onClick={() => future ? loadUpcoming(true) : loadReceptionPage(true, true)}>{loading ? (future ? 'Restart refresh' : 'Refreshing…') : 'Refresh'}</button>} />
    {future && <section className="panel upcoming-timeline"><div className="panel-title"><div><small>48 HOUR WINDOW</small><h2>Observation timeline</h2></div><span className="timeline-count">{visibleItems.length} observations</span></div><Timeline observations={visibleItems} now={now} /></section>}
    {future && loading && <div className="fetch-progress"><span className="spinner" /><div><strong>{progress.page ? `Fetching page ${progress.page + 1}…` : 'Starting background update…'}</strong><small>{progress.page} page{progress.page === 1 ? '' : 's'} · {progress.records} observations loaded</small></div></div>}
    {!future && <section className="panel reception-search-panel"><div className="panel-title"><div><small>ONLINE QUERY</small><h2>Search SatNOGS receptions</h2></div><span className="timeline-count">{visibleItems.length} loaded result{visibleItems.length === 1 ? '' : 's'}</span></div><form onSubmit={event => { event.preventDefault(); void applyReceptionSearch(receptionSearch) }}><div className="reception-search-grid"><label>Observation ID(s)<input value={receptionSearch.observationId} onChange={event => setReceptionSearch({ ...receptionSearch, observationId: event.target.value })} placeholder="15286989 or comma-separated IDs" /></label><label>Satellite name / alias<input value={receptionSearch.satellite} onChange={event => setReceptionSearch({ ...receptionSearch, satellite: event.target.value })} placeholder="ISS, ZARYA, AO-91…" /></label><label>SatNOGS satellite ID<input value={receptionSearch.satId} onChange={event => setReceptionSearch({ ...receptionSearch, satId: event.target.value })} placeholder="XSKZ-5603-1870-9019-3066" /></label><label>NORAD catalog ID<input type="number" min="1" value={receptionSearch.noradCatId} onChange={event => setReceptionSearch({ ...receptionSearch, noradCatId: event.target.value })} placeholder="25544" /></label><label>Transmitter mode<input value={receptionSearch.mode} onChange={event => setReceptionSearch({ ...receptionSearch, mode: event.target.value })} placeholder="CW, GFSK, SSTV…" /></label><label>Transmitter UUID<input value={receptionSearch.transmitterUuid} onChange={event => setReceptionSearch({ ...receptionSearch, transmitterUuid: event.target.value })} placeholder="bSPmbvvAavnj9XHMim8yEc" /></label><label>Observer username or ID<input value={receptionSearch.observer} onChange={event => setReceptionSearch({ ...receptionSearch, observer: event.target.value })} placeholder="bi119ate5hxk" /></label></div><div className="reception-search-actions"><p>Name and alias are resolved through SatNOGS DB; the resulting filters are sent to the Network API.</p><div className="button-row"><button type="button" className="ghost" disabled={loading} onClick={() => { setReceptionSearch(EMPTY_RECEPTION_SEARCH); void applyReceptionSearch(EMPTY_RECEPTION_SEARCH) }}>Clear</button><button type="submit" className="primary" disabled={loading}>{loading ? 'Searching…' : 'Search online'}</button></div></div></form><div className="reception-filters" aria-label="Online Reception status search"><span>STATUS / API</span>{(['all', 'good', 'bad', 'unknown', 'failed'] as const).map(status => <button type="button" key={status} className={receptionSearch.status === status ? 'active' : ''} disabled={loading} onClick={() => { const query = { ...receptionSearch, status }; setReceptionSearch(query); void applyReceptionSearch(query) }}>{status}</button>)}<small>Changing status immediately starts a new Network API search.</small></div></section>}
    <div className="panel observation-list">{visibleItems.map(item => { const status = future ? 'scheduled' : receptionStatus(item); return <button className="observation-row" key={item.id} onClick={() => onNavigate(future ? 'observations' : 'receptions', item.id)}><div className="obs-id">#{item.id}</div><div><strong>{observationSatellite(item)}</strong><small>{item.transmitter_description || item.transmitter_mode || item.transmitter_uuid || 'Unknown transmitter'} · Observer: {item.observer || '—'}</small>{!future && <ReceptionAssetTags observation={item} />}</div><div><strong>{formatUtc(item.start)}</strong><small>to {formatUtc(item.end)}</small></div><div><strong>{degrees(item.max_altitude)}</strong><span className={`list-status ${status}`}>{status}</span></div><MiniPolarPlot observation={item} /><span className="detail-chevron">View detail →</span></button>})}{!visibleItems.length && !loading && <div className="empty">No Reception records were returned by this online query.</div>}{!items.length && loading && <div className="catalog-loading"><span className="spinner" /> Waiting for the first API page…</div>}</div>
    {!future && cursor && <button className="load-more" onClick={() => loadReceptionPage(false, false, appliedReceptionSearch)} disabled={loading}>{loading ? 'Loading…' : 'Load next API page'}</button>}
  </div>
}

type DemodDataEntry = NonNullable<Observation['demoddata']>[number]

function demodDataUrl(entry: DemodDataEntry): string | null {
  if (typeof entry === 'string') return entry || null
  return entry.payload_demod || entry.url || null
}

function demodDataName(entry: DemodDataEntry, index: number): string {
  if (typeof entry !== 'string' && entry.name) return entry.name
  const url = demodDataUrl(entry)
  if (!url) return `Data ${index + 1}`
  try {
    return decodeURIComponent(new URL(url).pathname.split('/').filter(Boolean).pop() || `Data ${index + 1}`)
  } catch {
    return `Data ${index + 1}`
  }
}

function isImageData(url: string): boolean {
  try { return /\.(png|jpe?g|gif|webp|bmp|svg)$/i.test(new URL(url).pathname) }
  catch { return false }
}

function ReceptionAssetTags({ observation }: { observation: Observation }) {
  const hasData = Boolean(observation.demoddata?.some(entry => demodDataUrl(entry)))
  if (!observation.payload && !observation.waterfall && !hasData) return null
  return <span className="reception-asset-tags" aria-label="Available reception files">
    {observation.payload && <span className="reception-asset-tag audio">Audio</span>}
    {observation.waterfall && <span className="reception-asset-tag waterfall">Waterfall</span>}
    {hasData && <span className="reception-asset-tag data">Data</span>}
  </span>
}

function asciiData(bytes: Uint8Array): string {
  let result = ''
  for (const byte of bytes) {
    if (byte === 9 || byte === 10 || byte === 13) result += String.fromCharCode(byte)
    else result += byte >= 32 && byte <= 126 ? String.fromCharCode(byte) : '.'
  }
  return result
}

function hexData(bytes: Uint8Array): string {
  const lines: string[] = []
  for (let offset = 0; offset < bytes.length; offset += 16) {
    const row = bytes.slice(offset, offset + 16)
    lines.push(`${offset.toString(16).padStart(8, '0')}  ${Array.from(row, byte => byte.toString(16).padStart(2, '0')).join(' ')}`)
  }
  return lines.join('\n')
}

function DemodDataPanel({ observationId, entries }: { observationId: number; entries: DemodDataEntry[] }) {
  const available = useMemo(() => entries.map((entry, originalIndex) => ({ entry, originalIndex, url: demodDataUrl(entry) })).filter((item): item is { entry: DemodDataEntry; originalIndex: number; url: string } => Boolean(item.url)), [entries])
  const [selected, setSelected] = useState(0), [mode, setMode] = useState<'ascii' | 'hex'>('ascii')
  const [bytes, setBytes] = useState<Uint8Array | null>(null), [loading, setLoading] = useState(false), [error, setError] = useState('')
  const cache = useRef(new Map<string, Uint8Array>())
  const current = available[selected] || null
  const image = current ? isImageData(current.url) : false
  useEffect(() => { if (selected >= available.length) setSelected(0) }, [available.length, selected])
  useEffect(() => {
    setBytes(null); setError('')
    if (!current || image) { setLoading(false); return }
    const cached = cache.current.get(current.url)
    if (cached) { setBytes(cached); setLoading(false); return }
    const controller = new AbortController()
    setLoading(true)
    fetch(`/api/observation-data?url=${encodeURIComponent(current.url)}`, { signal: controller.signal })
      .then(async response => { if (!response.ok) throw new Error(await response.text() || `${response.status} ${response.statusText}`); return new Uint8Array(await response.arrayBuffer()) })
      .then(value => { cache.current.set(current.url, value); setBytes(value) })
      .catch(reason => { if ((reason as Error).name !== 'AbortError') setError(String(reason)) })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [current?.url, image])
  const visibleBytes = useMemo(() => bytes?.slice(0, 512 * 1024) || null, [bytes])
  const content = useMemo(() => visibleBytes ? (mode === 'ascii' ? asciiData(visibleBytes) : hexData(visibleBytes)) : '', [visibleBytes, mode])
  return <section className="panel demod-data-panel"><div className="panel-title"><div><small>DECODED DATA</small><h2>Data</h2></div>{current && <a href={current.url} target="_blank" rel="noreferrer">Open original ↗</a>}</div>
    {!available.length ? <div className="empty">No decoded data was uploaded.</div> : <>
      <div className="demod-data-toolbar"><label>File<select value={selected} onChange={event => setSelected(Number(event.target.value))}>{available.map((item, index) => <option value={index} key={`${item.url}-${index}`}>{index + 1}. {demodDataName(item.entry, item.originalIndex)}</option>)}</select></label>{!image && <div className="demod-mode" aria-label="Data display mode"><button className={mode === 'ascii' ? 'active' : ''} onClick={() => setMode('ascii')}>ASCII</button><button className={mode === 'hex' ? 'active' : ''} onClick={() => setMode('hex')}>HEX</button></div>}<span>{available.length} file{available.length === 1 ? '' : 's'}</span></div>
      {image ? <a className="demod-image-link" href={current!.url} target="_blank" rel="noreferrer"><img src={current!.url} alt={`Decoded image for observation ${observationId}`} loading="lazy" /></a> : loading ? <div className="catalog-loading"><span className="spinner" /> Loading decoded data…</div> : error ? <div className="empty">Unable to load this data file: {error}</div> : <><pre className={`demod-data-content ${mode}`}>{content || 'This data file is empty.'}</pre>{bytes && bytes.length > 512 * 1024 && <p className="muted">Preview limited to the first 512 KiB. Open the original file to view all {bytes.length.toLocaleString()} bytes.</p>}</>}
    </>}
  </section>
}

function ObservationDetail({ observationId, routePage, previousId, nextId, targets, onBack, onNavigate }: { observationId: number; routePage: 'observations' | 'receptions'; previousId: number | null; nextId: number | null; targets: Target[]; onBack: () => void; onNavigate: (page: Page, observationId?: number | null, replace?: boolean) => void }) {
  const [item, setItem] = useState<Observation | null>(null), [loading, setLoading] = useState(true), [error, setError] = useState('')
  useEffect(() => { setLoading(true); setError(''); api<Observation>(`/observations/${observationId}`).then(value => { setItem(value); const resolvedPage = observationRoutePage(value); if (resolvedPage !== routePage) onNavigate(resolvedPage, observationId, true) }).catch(e => { setItem(null); setError(String(e)) }).finally(() => setLoading(false)) }, [observationId, routePage])
  const resolvedPage = item ? observationRoutePage(item) : routePage
  const future = resolvedPage === 'observations'
  const detailLabel = future ? 'UPCOMING DETAIL' : 'RECEPTION DETAIL'
  const detailActions = <div className="button-row"><button className="ghost" onClick={onBack}>← Back</button><button className="ghost" disabled={!previousId} onClick={() => previousId && onNavigate(resolvedPage, previousId)}>← Previous</button><button className="ghost" disabled={!nextId} onClick={() => nextId && onNavigate(resolvedPage, nextId)}>Next →</button>{!loading && item && <a className="ghost button-link" href={`https://network.satnogs.org/observations/${item.id}/`} target="_blank" rel="noreferrer">Open SatNOGS ↗</a>}</div>
  if (loading) return <div className="page"><PageHeader eyebrow={detailLabel} title={`Observation #${observationId}`} action={detailActions} /><div className="panel catalog-loading"><span className="spinner" /> Loading observation detail…</div></div>
  if (!item || error) return <div className="page"><PageHeader eyebrow={detailLabel} title={`Observation #${observationId}`} action={detailActions} /><div className="panel empty">{error || 'Observation not found.'}</div></div>
  const metadata = observationMetadata(item), radio = metadata?.radio, parameters = radio?.parameters || {}, demoddata = item.demoddata || []
  return <div className="page observation-detail"><PageHeader eyebrow={`${detailLabel} / #${item.id}`} title={observationSatellite(item)} subline={<SatelliteAliasTags observation={item} targets={targets} />} action={detailActions} />
    <section className="observation-detail-hero"><div><span className={`observation-status ${item.vetted_status === 'good' ? 'good' : item.vetted_status === 'bad' ? 'bad' : 'finished'}`}>{item.vetted_status || item.status || 'unknown'}</span><strong>{formatUtc(item.start)}</strong><small>{formatUtc(item.end)} · {observationDuration(item)}</small></div><div><small>TRANSMITTER</small><strong>{item.transmitter_description || item.transmitter_uuid || 'Unknown transmitter'}</strong><span>{frequency(observationFrequency(item))} · {item.transmitter_mode || 'Unknown mode'}{item.transmitter_baud ? ` · ${item.transmitter_baud.toLocaleString()} baud` : ''}</span></div><div><small>GROUND STATION</small><strong>{item.station_name || `Station ${item.ground_station || '—'}`}</strong><span>{item.station_lat ?? '—'}, {item.station_lng ?? '—'} · {item.station_alt ?? '—'} m</span></div></section>
    {future ? <section className="upcoming-detail-tracks"><div className="panel upcoming-detail-polar"><div className="panel-title"><div><small>PASS TRACK</small><h2>Polar plot</h2></div></div><PolarPlot observation={item} /></div><div className="panel upcoming-detail-map"><WorldTrackMap observation={item} /></div></section> : <><section className="reception-media-grid"><div className="panel reception-audio"><div className="panel-title"><div><small>AUDIO RECORDING</small><h2>Listen</h2></div></div>{item.payload ? <audio controls preload="metadata" src={item.payload} /> : <p className="muted">No audio was uploaded.</p>}</div><div className="panel reception-polar"><div className="panel-title"><div><small>PASS TRACK</small><h2>Polar plot</h2></div></div><PolarPlot observation={item} /></div></section><section className="panel waterfall-panel"><div className="panel-title"><div><small>SPECTRUM</small><h2>Full-size waterfall</h2></div>{item.waterfall && <a href={item.waterfall} target="_blank" rel="noreferrer">Open original / zoom ↗</a>}</div>{item.waterfall ? <a className="waterfall-image-link" href={item.waterfall} target="_blank" rel="noreferrer" title="Open the original image for browser zoom and panning"><img src={item.waterfall} alt={`Waterfall for observation ${item.id}`} loading="lazy" /></a> : <div className="empty">No waterfall was uploaded.</div>}</section><DemodDataPanel observationId={item.id} entries={demoddata} /></>}
    <section className="split reception-details"><div className="panel"><div className="panel-title"><div><small>PASS GEOMETRY</small><h2>Observation data</h2></div></div><dl className="detail-facts"><dt>Maximum elevation</dt><dd>{degrees(item.max_altitude)}</dd><dt>Rise azimuth</dt><dd>{degrees(item.rise_azimuth)}</dd><dt>Set azimuth</dt><dd>{degrees(item.set_azimuth)}</dd><dt>NORAD catalog ID</dt><dd>{item.norad_cat_id || '—'}</dd><dt>SatNOGS satellite ID</dt><dd>{item.sat_id || '—'}</dd><dt>Observer</dt><dd>{item.observer || '—'}</dd><dt>Client version</dt><dd>{item.client_version || '—'}</dd><dt>Radio</dt><dd>{radio?.name || '—'}{radio?.version ? ` ${radio.version}` : ''}</dd><dt>Receiver gain</dt><dd>{parameters.gain ? `${parameters.gain} dB` : '—'}</dd><dt>Sample rate</dt><dd>{parameters['samp-rate-rx'] || '—'}</dd></dl></div><div className="panel"><div className="panel-title"><div><small>ORBITAL ELEMENTS</small><h2>TLE used for observation</h2></div><span className="muted">{item.tle_source || 'Unknown source'}</span></div><pre className="tle-block">{[item.tle0, item.tle1, item.tle2].filter(Boolean).join('\n') || 'No TLE available.'}</pre>{!future && <div className="detail-assets"><a className={`ghost button-link ${item.payload ? '' : 'disabled'}`} href={item.payload || undefined} target="_blank" rel="noreferrer">Audio file</a><a className={`ghost button-link ${item.archive_url ? '' : 'disabled'}`} href={item.archive_url || undefined} target="_blank" rel="noreferrer">Archive</a></div>}</div></section>
  </div>
}

function observationMetadata(item: Observation): any {
  if (!item.client_metadata) return null
  if (typeof item.client_metadata === 'object') return item.client_metadata
  try { return JSON.parse(item.client_metadata) } catch { return null }
}

function observationDuration(item: Observation): string {
  return durationBetween(item.start, item.end)
}

function durationBetween(start?: string, end?: string): string {
  if (!start || !end) return '—'
  const seconds = Math.max(0, Math.round((new Date(end).getTime() - new Date(start).getTime()) / 1000))
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`
}

function SettingsPage({ value, config, onSaved, onNotify }: { value: Settings; config: any; onSaved: () => void; onNotify: Notify }) {
  const [form, setForm] = useState<Settings>(value), [importText, setImportText] = useState(''), [importFileName, setImportFileName] = useState('')
  useEffect(() => setForm(value), [value])
  const set = (key: keyof Settings, val: any) => setForm({ ...form, [key]: val })
  const save = async () => { await api('/settings', { method: 'PUT', body: JSON.stringify(form) }); await onSaved(); onNotify('Scheduler settings saved successfully.', 'success') }
  const subscribeToPush = async () => {
    if (!window.isSecureContext || !('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
      throw new Error('Web Push requires HTTPS (or localhost) and a supported browser.')
    }
    if (await Notification.requestPermission() !== 'granted') throw new Error('Notification permission was not granted.')
    await navigator.serviceWorker.register('/push-worker.js')
    const registration = await navigator.serviceWorker.ready
    const { key } = await api<{ key: string }>('/push/key')
    const subscription = await registration.pushManager.getSubscription() ||
      await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key })
    await api('/push/subscription', { method: 'POST', body: JSON.stringify(subscription) })
    onNotify('This browser is subscribed. Save settings to enable alerts.', 'success')
  }
  const exportFilename = () => { const now = new Date(), pad = (part: number) => String(part).padStart(2, '0'); return `SatScheduler-WatchList-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}.json` }
  const download = async () => { const payload = await api<any>('/export'); const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' }); const url = URL.createObjectURL(blob); const anchor = document.createElement('a'); anchor.href = url; anchor.download = exportFilename(); anchor.click(); URL.revokeObjectURL(url); onNotify(`Exported ${targetCount(payload) || 0} watch-list targets.`, 'success') }
  const targetCount = (payload: any) => Array.isArray(payload?.targets) ? payload.targets.length : Array.isArray(payload) ? payload.length : Array.isArray(payload?.watch_targets) ? payload.watch_targets.length : Array.isArray(payload?.watchTargets) ? payload.watchTargets.length : Array.isArray(payload?.androidWatchTargets) ? payload.androidWatchTargets.length : null
  const chooseFile = async (file?: File) => { if (!file) return; try { const text = await file.text(); const payload = JSON.parse(text); const count = targetCount(payload); if (count == null) throw new Error('This file does not contain a SatScheduler targets array.'); setImportText(JSON.stringify(payload, null, 2)); setImportFileName(`${file.name} · ${count} targets`) } catch (error) { setImportText(''); setImportFileName(''); onNotify(`Cannot read import file: ${String(error)}`, 'error') } }
  const importConfig = async () => { const payload = JSON.parse(importText), count = targetCount(payload); if (count == null) throw new Error('JSON does not contain a SatScheduler targets array.'); if (!confirm(`Import ${count} targets for station ${config?.station?.station_id || '—'} and replace the current watch list? Targets for other stations will be skipped.`)) return; const result = await api<{ imported: number; skipped_station_mismatch: number }>('/import?replace=true', { method: 'POST', body: JSON.stringify(payload) }); setImportText(''); setImportFileName(`Imported ${result.imported} · skipped ${result.skipped_station_mismatch} for station mismatch`); await onSaved(); onNotify(`Import completed: ${result.imported} targets imported, ${result.skipped_station_mismatch} skipped.`, 'success') }
  return <div className="page"><PageHeader eyebrow="SYSTEM CONFIGURATION" title="Scheduler settings" action={<button className="primary" onClick={() => save().catch(e => onNotify(String(e), 'error'))}>Save settings</button>} />
    <section className="panel"><div className="panel-title"><h2>Receiver monitoring</h2></div>
      <div className="form-grid">
        <label><input type="checkbox" checked={form.reception_auto_refresh_enabled} onChange={e => set('reception_auto_refresh_enabled', e.target.checked)} /> Refresh the latest Reception page on the server</label>
        {form.reception_auto_refresh_enabled && <NumberField label="Reception refresh hours" value={form.reception_auto_refresh_hours} min={1} max={24} onChange={value => set('reception_auto_refresh_hours', value)} />}
        <label><input type="checkbox" checked={form.reception_push_enabled} onChange={e => set('reception_push_enabled', e.target.checked)} /> Push alert after three consecutive Failed receptions</label>
      </div>
      {form.reception_push_enabled && <><p>Enable automatic Reception refresh for monitoring while the page is closed. Subscribe each browser separately; HTTPS or localhost is required.</p><button type="button" className="ghost" onClick={() => subscribeToPush().catch(e => onNotify(String(e), 'error'))}>Subscribe this browser</button></>}
    </section>
    <section className="split"><div className="panel"><div className="panel-title"><h2>Prediction and ranking</h2></div><div className="form-grid"><label>Primary engine<select value={form.prediction_engine} onChange={e => set('prediction_engine', e.target.value)}><option value="satnogs_predict">SatNOGS Predict</option><option value="skyfield">Direct Skyfield</option></select><small className="field-help">The engine used to calculate pass times, elevation and azimuth. This engine supplies the actual scheduling candidates.</small></label><label>Sort mode<select value={form.sort_mode} onChange={e => set('sort_mode', e.target.value)}><option value="list_priority">List priority</option><option value="list_priority_best_elevation">List priority + best elevation</option><option value="best_elevation">Best elevation only</option><option value="satnogs_default">SatNOG default mode</option></select><small className="field-help">Controls which candidate passes are considered first when passes conflict or a run limit is reached.</small></label></div><label className="check setting-check"><input type="checkbox" checked={form.comparison_enabled} onChange={e => set('comparison_enabled', e.target.checked)} /><span>Run the secondary prediction engine for comparison<small className="field-help">Calculates the same passes with the other engine and records timing differences. It does not change which engine schedules observations.</small></span></label><div className="setting-divider"><small>OVERVIEW DISPLAY</small><strong>Browser rendering and warnings</strong></div><label className="check setting-check setting-switch"><input type="checkbox" checked={form.overview_globe_enabled} onChange={e => set('overview_globe_enabled', e.target.checked)} /><span>Show ENCOM Globe on Overview<small className="field-help">Uses the real encom-globe WebGL renderer below the Polar plot. Disable this on low-power client devices if the page feels heavy.</small></span></label><label className="check setting-check setting-switch"><input type="checkbox" checked={form.reception_health_warning_enabled} onChange={e => set('reception_health_warning_enabled', e.target.checked)} /><span>Warn when the latest five Receptions have no Audio or Waterfall<small className="field-help">Shows a full-screen warning on Overview when all five latest reception records are missing both files. Enabled by default.</small></span></label></div>
      <div className="panel"><div className="panel-title"><div><small>AUTOMATIC BATCH SCHEDULING</small><h2>Automatic execution</h2></div></div><div className="form-grid"><label>Mode<select value={form.trigger_mode} onChange={e => set('trigger_mode', e.target.value)}><option value="disabled">Disabled</option><option value="daily">Daily, station local time</option><option value="interval">Every N hours</option></select><small className="field-help">Choose whether automatic planning is disabled, runs once per local day, or repeats at an hourly interval.</small></label>{form.trigger_mode === 'daily' && <label>Daily time<input type="time" value={form.daily_time_local} onChange={e => set('daily_time_local', e.target.value)} /><small className="field-help">Interpreted in the station timezone configured by Docker Compose.</small></label>}{form.trigger_mode === 'interval' && <NumberField label="Interval hours" help="The interval is measured between automatic runs." value={form.interval_hours} min={1} max={48} onChange={v => set('interval_hours', v)} />}<div className="setting-divider"><small>AUTOMATIC TIMELINE REFRESH</small><strong>Upcoming cache</strong></div><label className="check setting-check setting-switch"><input type="checkbox" checked={form.upcoming_auto_refresh_enabled} onChange={e => set('upcoming_auto_refresh_enabled', e.target.checked)} /><span>Automatically refresh Upcoming on the server<small className="field-help">Runs independently in the Docker service, including when no browser is open.</small></span></label>{form.upcoming_auto_refresh_enabled && <NumberField label="Upcoming refresh hours" help="The server fetches the complete station timeline every 1–24 hours." value={form.upcoming_auto_refresh_hours} min={1} max={24} step={1} onChange={v => set('upcoming_auto_refresh_hours', v)} />}</div></div></section>
    <section className="split"><div className="panel"><div className="panel-title"><h2>Planning, batch and API policy</h2></div><div className="form-grid"><NumberField label="Horizon hours" help="How far ahead both manual and automatic planning calculate. SatNOGS accepts at most 48 hours." value={form.horizon_hours} min={0.5} max={48} step={0.5} onChange={v => set('horizon_hours', v)} /><NumberField label="Lead time minutes" help="Starts the planning window this many minutes after calculation begins, avoiding observations too close to submit safely." value={form.lead_minutes} min={1} max={180} onChange={v => set('lead_minutes', v)} /><NumberField label="Satellites / run" help="Number of planned observations sent in each SatNOGS batch request. For example, 60 observations with a value of 15 are submitted as four API batches." value={form.satellites_per_run} min={1} max={50} onChange={v => set('satellites_per_run', v)} /><NumberField label="API request interval seconds" help="Minimum delay between real SatNOGS HTTP requests, including pagination and scheduling POSTs. It is not applied to local orbit calculations. 3–5 seconds is recommended to avoid HTTP 429." value={form.api_request_interval_seconds} min={0.5} max={30} step={0.5} onChange={v => set('api_request_interval_seconds', v)} /><NumberField label="Conflict buffer seconds" help="Safety margin applied only around reservations already present at the station. Planned passes are compared using their actual times. 300 seconds matches the iOS planner." value={form.conflict_buffer_seconds} min={0} max={3600} onChange={v => set('conflict_buffer_seconds', v)} /></div><label className="check setting-check"><input type="checkbox" checked={form.retry_individually} onChange={e => set('retry_individually', e.target.checked)} /><span>Retry failed batches one observation at a time<small className="field-help">All batch requests are attempted first. Afterwards, every observation from a failed batch is retried separately so one invalid pass does not block the rest.</small></span></label></div>
      <div className="panel"><div className="panel-title"><h2>Compose-managed station</h2></div><dl className="facts"><dt>API token</dt><dd>{config?.api_token_configured ? 'Configured' : 'Missing'}</dd><dt>Station</dt><dd>{config?.station?.station_id || 'Missing'}</dd><dt>Coordinates</dt><dd>{config?.station ? `${config.station.latitude}, ${config.station.longitude}, ${config.station.altitude_m} m` : 'Missing'}</dd><dt>Timezone</dt><dd>{config?.station?.timezone || 'UTC'}</dd></dl></div></section>
    <section className="panel"><div className="panel-title"><div><small>IOS-COMPATIBLE WATCH LIST</small><h2>Import and export</h2></div><button className="ghost" onClick={() => download().catch(e => onNotify(String(e), 'error'))}>Export JSON</button></div><div className="import-file"><label>Select a SatScheduler watch-list file<input type="file" accept=".json,application/json" onChange={e => { chooseFile(e.target.files?.[0]); e.target.value = '' }} /></label>{importFileName && <small>{importFileName}</small>}</div><textarea value={importText} onChange={e => { setImportText(e.target.value); setImportFileName(e.target.value ? 'Pasted JSON' : '') }} placeholder="Or paste an iOS-compatible SatScheduler JSON export here…" /><button className="primary" disabled={!importText.trim()} onClick={() => importConfig().catch(e => onNotify(String(e), 'error'))}>Replace watch list from JSON</button></section>
  </div>
}

function NumberField({ label, help, value, min, max, step, onChange }: { label: string; help?: string; value: number; min?: number; max?: number; step?: number; onChange: (v: number) => void }) { return <label>{label}<input type="number" value={value} min={min} max={max} step={step} onChange={e => onChange(Number(e.target.value))} />{help && <small className="field-help">{help}</small>}</label> }
