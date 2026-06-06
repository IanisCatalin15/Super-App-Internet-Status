import { promFetch } from '../api/client'

const QUERIES = {
  X: 'max by (store, ONT_Primary, ONT_Backup) (router_status4)',
  AI: 'max by (store, ONT_Primary, ONT_Backup) (router_status4_projects)',
  XX: `max by (store, ONT_Primary, ONT_Backup) (
    {__name__=~"router_status4(_projects)?", ONT_Backup=~"(?i)^down$", ONT_Primary=~"(?i)^up$"} * 0 + 1
  )`,
}

function arrayAsVector(arr) {
  return {
    length: arr.length,
    get: (i) => arr[i],
    toArray: () => arr.slice(),
  }
}

function parseRangeFromUrl() {
  const now = Date.now()
  const params = new URLSearchParams(window.location.search)
  const fromRaw = params.get('from')
  const toRaw = params.get('to') || 'now'

  let toMs = now
  if (toRaw !== 'now') {
    const n = Number(toRaw)
    if (Number.isFinite(n)) toMs = n
  }

  let fromMs = toMs - 24 * 60 * 60 * 1000
  if (fromRaw) {
    const n = Number(fromRaw)
    if (Number.isFinite(n)) {
      fromMs = n
    } else {
      const match = /^now-(\d+)([hd])$/.exec(fromRaw)
      if (match) {
        const value = Number(match[1])
        const unit = match[2]
        fromMs = toMs - (unit === 'd' ? value * 86400000 : value * 3600000)
      }
    }
  }

  return { fromMs, toMs, raw: { from: String(fromMs), to: toRaw === 'now' ? 'now' : String(toMs) } }
}

function promMatrixToSeries(result, refId) {
  if (!Array.isArray(result)) return []
  return result.map((entry) => {
    const values = Array.isArray(entry.values) ? entry.values : []
    const times = []
    const nums = []
    values.forEach(([ts, val]) => {
      times.push(Number(ts) * 1000)
      nums.push(Number(val))
    })
    const labels = { ...(entry.metric || {}) }
    delete labels.__name__
    return {
      refId,
      fields: [
        { name: 'Time', type: 'time', values: arrayAsVector(times) },
        {
          name: 'Value',
          type: 'number',
          values: arrayAsVector(nums),
          labels,
        },
      ],
    }
  })
}

async function fetchPromSeries(refId, query, startSec, endSec, stepSec) {
  const data = await promFetch('/query_range', {
    query,
    start: String(startSec),
    end: String(endSec),
    step: String(stepSec),
  })
  return promMatrixToSeries(data.result, refId)
}

function resolveWebUser() {
  const name = localStorage.getItem('grafana_custom_panel_reporter_name') || 'Web User'
  const login = localStorage.getItem('grafana_custom_panel_reporter_login') || 'web-user'
  return { login, name, displayName: name }
}

export async function buildPanelData() {
  const { fromMs, toMs, raw } = parseRangeFromUrl()
  const startSec = Math.floor(fromMs / 1000)
  const endSec = Math.floor(toMs / 1000)
  const rangeSec = Math.max(endSec - startSec, 60)
  const stepSec = Math.max(30, Math.floor(rangeSec / 3500))

  const [seriesX, seriesAI, seriesXX] = await Promise.all([
    fetchPromSeries('X', QUERIES.X, startSec, endSec, stepSec),
    fetchPromSeries('AI', QUERIES.AI, startSec, endSec, stepSec),
    fetchPromSeries('XX', QUERIES.XX, startSec, endSec, stepSec).catch(() => []),
  ])

  const user = resolveWebUser()
  return {
    series: [...seriesX, ...seriesAI, ...seriesXX],
    request: {
      range: {
        from: new Date(fromMs),
        to: new Date(toMs),
        raw,
      },
      user,
    },
  }
}
