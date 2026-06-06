# Apps — drag & drop modules

Published to [Super-App-Internet-Status](https://github.com/IanisCatalin15/Super-App-Internet-Status) — copy this folder into a super-app's `apps/` directory.

Copy a folder here to add a page to the super-app. **Do not edit `runtimes/web/`** for a new app.

## Layout

```
apps/<app_name>/
├── frontend/
│   ├── interface.js      # required — routes, nav, metadata
│   ├── pages/
│   ├── api/
│   └── lib/
└── backend/              # optional — API, sql, monitoring
    ├── app/main.py
    ├── sql/
    └── monitoring/
```

## Minimal `frontend/interface.js`

```javascript
export const APP_NAME = 'my_app'
export const documentTitle = 'My App — Aurora'

export const routes = [
  { path: '/my-app', component: () => import('./pages/MyApp.jsx') },
]

export const requiredSections = ['my_app']

export const navItems = [
  { label: 'My App', path: '/my-app', section: 'my_app', icon: 'LayoutDashboard' },
]
```

Restart `npm run dev` — the shell auto-discovers `apps/*/frontend/interface.js`.

## Backend (optional)

If the app ships an API:

1. Add `backend/` with `Dockerfile`, `app/main.py`, etc.
2. Set in `.env`: `GFN_APP=my_app`
3. `docker compose up -d --build`

Python RBAC: `apps/__init__.py` auto-registers `apps/*/backend/` packages.

## Checklist

- [ ] `frontend/interface.js` with `APP_NAME`, `routes`, `documentTitle`
- [ ] Page component under `frontend/pages/`
- [ ] (optional) `backend/` + `GFN_APP` in `.env`
