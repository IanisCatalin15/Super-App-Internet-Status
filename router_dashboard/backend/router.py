"""Placeholder router — incidents API is apps/router_dashboard/backend/app/main.py."""

from fastapi import APIRouter

router = APIRouter(prefix="/api/router-dashboard", tags=["router_dashboard"])


@router.get("/health")
def health():
    return {"ok": True, "app": "router_dashboard"}
