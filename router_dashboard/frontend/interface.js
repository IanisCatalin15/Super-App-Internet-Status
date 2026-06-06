export const APP_NAME = 'router_dashboard'
export const documentTitle = 'Router Timeline — Aurora'

export const routes = [
  { path: '/router-dashboard', component: () => import('./pages/RouterDashboard.jsx') },
  { path: '/', component: () => import('./pages/RouterDashboard.jsx') },
]

export const requiredSections = ['router_dashboard']

export const navItems = [
  {
    label: 'Router Timeline',
    path: '/router-dashboard',
    section: 'router_dashboard',
    icon: 'LayoutDashboard',
  },
]
