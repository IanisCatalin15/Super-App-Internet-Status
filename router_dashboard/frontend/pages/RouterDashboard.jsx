import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import panelHtml from '../lib/panelTemplate.html?raw'
import { buildPanelData } from '../lib/buildPanelData'
import { destroyTimeline, initTimeline } from '../lib/timelineEngine'
import './RouterDashboard.css'

export default function RouterDashboard() {
  const panelRef = useRef(null)
  const mountedRef = useRef(false)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)

  useLayoutEffect(() => {
    if (!panelRef.current || panelRef.current.dataset.panelMounted === '1') return
    panelRef.current.innerHTML = panelHtml
    panelRef.current.dataset.panelMounted = '1'
  }, [])

  useEffect(() => {
    let cancelled = false

    async function boot() {
      setLoading(true)
      setError(null)
      try {
        const data = await buildPanelData()
        if (cancelled || !panelRef.current) return
        if (!panelRef.current.querySelector('.timeline-panel')) {
          panelRef.current.innerHTML = panelHtml
        }
        initTimeline(data, panelRef.current)
        mountedRef.current = true
      } catch (err) {
        if (!cancelled) setError(err?.message || 'Failed to load router timeline')
      } finally {
        if (!cancelled) setLoading(false)
      }
    }

    boot()
    return () => {
      cancelled = true
      if (mountedRef.current) {
        destroyTimeline()
        mountedRef.current = false
        if (panelRef.current) {
          delete panelRef.current.dataset.panelMounted
        }
      }
    }
  }, [])

  return (
    <div className="router-dashboard-shell">
      {loading && (
        <div className="router-dashboard-status">Loading router timeline…</div>
      )}
      {error && (
        <div className="router-dashboard-status router-dashboard-status--error">{error}</div>
      )}
      <div ref={panelRef} className="router-dashboard-root" />
    </div>
  )
}
