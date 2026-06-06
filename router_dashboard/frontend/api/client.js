const API_BASE = import.meta.env.VITE_INCIDENTS_API_BASE || '/incidents-api'
const PROM_BASE = import.meta.env.VITE_PROM_API_BASE || '/prom'

export function getIncidentsApiBase() {
  return String(API_BASE).replace(/\/+$/, '')
}

export function getPromApiBase() {
  return String(PROM_BASE).replace(/\/+$/, '')
}

export async function apiFetch(path, options = {}) {
  const base = getIncidentsApiBase()
  const url = path.startsWith('http') ? path : `${base}${path.startsWith('/') ? path : `/${path}`}`
  const headers = {
    Accept: 'application/json',
    ...(options.body && !(options.body instanceof FormData)
      ? { 'Content-Type': 'application/json' }
      : {}),
    ...(options.headers || {}),
  }
  const res = await fetch(url, {
    method: options.method || 'GET',
    headers,
    credentials: 'include',
    cache: 'no-store',
    body: options.body != null
      ? (typeof options.body === 'string' ? options.body : JSON.stringify(options.body))
      : undefined,
  })
  if (!res.ok) {
    let detail = ''
    try {
      detail = await res.text()
    } catch (_e) {
      /* ignore */
    }
    throw new Error(detail || `HTTP ${res.status}`)
  }
  if (res.status === 204) return null
  return res.json()
}

export async function promFetch(path, params = {}) {
  const base = getPromApiBase()
  const qs = new URLSearchParams(params)
  const url = `${base}${path.startsWith('/') ? path : `/${path}`}?${qs}`
  const res = await fetch(url, { credentials: 'include', cache: 'no-store' })
  if (!res.ok) throw new Error(`Prometheus HTTP ${res.status}`)
  const payload = await res.json()
  if (payload.status !== 'success') {
    throw new Error(payload.error || 'Prometheus query failed')
  }
  return payload.data
}
