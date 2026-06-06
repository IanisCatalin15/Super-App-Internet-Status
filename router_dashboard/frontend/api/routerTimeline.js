import { apiFetch } from './client'

export function fetchRouterReports() {
  return apiFetch('/router-timeline/reports')
}

export function fetchDeviceIncidents(params = {}) {
  const qs = new URLSearchParams()
  Object.entries(params).forEach(([key, value]) => {
    if (value != null && value !== '') qs.set(key, String(value))
  })
  const suffix = qs.toString() ? `?${qs}` : ''
  return apiFetch(`/router-timeline/device-incidents${suffix}`)
}

export function createRouterReport(body) {
  return apiFetch('/router-timeline/reports', { method: 'POST', body })
}

export function updateRouterReport(id, body) {
  return apiFetch(`/router-timeline/reports/${id}`, { method: 'PATCH', body })
}

export function deleteRouterReport(id) {
  return apiFetch(`/router-timeline/reports/${id}`, { method: 'DELETE' })
}
