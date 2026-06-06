# Router Status Timeline Architecture

## Purpose

Standalone React port of `router_dashboard/`: router + device downtime timeline, operator reports, CRM device tickets.

## Runtime Registration

- Frontend app name: `router_dashboard`
- User-facing label: Router Timeline
- Routes: `/`, `/router-dashboard`
- Required section: `router_dashboard`
- Frontend: `apps/router_dashboard/frontend/interface.js`
- Backend: `apps/router_dashboard/backend/`
- API proxy: `/incidents-api` → `gfn_api`, `/prom/` → Prometheus

## Backend (this app)

| Path | Role |
| --- | --- |
| `backend/app/main.py` | FastAPI — device incidents, reports, CRM, webhook, SSE |
| `backend/sql/init.sql` | Postgres schema |
| `backend/monitoring/prometheus/alert_rules.yml` | Prometheus recording + alert rules |
| `backend/monitoring/alertmanager/alertmanager.yml` | Webhook → API |
| `backend/Dockerfile` | API container build |

## Frontend (this app)

| Path | Role |
| --- | --- |
| `frontend/interface.js` | Routes, nav, RBAC section key, `documentTitle` |
| `frontend/pages/RouterDashboard.jsx` | React shell; mounts panel DOM + engine |
| `frontend/pages/RouterDashboard.css` | Full panel theme |
| `frontend/lib/timelineEngine.js` | Timeline logic |
| `frontend/lib/buildPanelData.js` | Prometheus → Grafana-like `data.series` |
| `frontend/lib/panelTemplate.html` | Panel markup |
| `frontend/api/client.js` | Shared `apiFetch`, `promFetch` |
| `frontend/api/routerTimeline.js` | Typed API wrappers |

## Data sources

- **Routers tab:** Prometheus `router_status4` + `router_status4_projects`
- **Devices tab:** `GET /incidents-api/router-timeline/device-incidents`
- **Reports:** `GET /incidents-api/router-timeline/reports`

## Time range

URL params `?from=` / `?to=` (Grafana-style `now-6h`, epoch ms). Default: last 24h.

## Build

```bash
cd runtimes/web && npm install && npm run build
```

## Platform integration

Apps are **auto-discovered** — no manual registry in `runtimes/web/`:

- Frontend: `import.meta.glob('apps/*/frontend/interface.js')`
- Backend Python: `apps/__init__.py` scans `apps/*/backend/`
- Docker: `GFN_APP` in `.env` selects which app's backend/sql/monitoring to run

See `apps/README.md` for the drag-and-drop contract.
