"""Router Dashboard backend package."""

APP_NAME = "router_dashboard"


def get_routers():
    """Incidents API lives in apps/router_dashboard/backend/app/main.py (gfn_api)."""
    from apps.router_dashboard.backend.router import router
    return [router]
