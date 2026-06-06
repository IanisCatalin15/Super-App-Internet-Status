"""Registered app backend packages (auto-discovered from apps/*/backend/)."""

from pathlib import Path


def _discover_app_backends():
    apps_dir = Path(__file__).resolve().parent
    names = []
    for entry in sorted(apps_dir.iterdir()):
        if not entry.is_dir() or entry.name.startswith('_'):
            continue
        if (entry / 'backend' / '__init__.py').is_file():
            names.append(f'apps.{entry.name}.backend')
    return tuple(names)


ACTIVE_APP_MODULES = _discover_app_backends()
