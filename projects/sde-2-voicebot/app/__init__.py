# Allow access to shared team reasoning modules and repository-root packages.
from pathlib import Path
import sys

_repo_root = Path(__file__).resolve().parents[3]
_shared_app = _repo_root / "app"
_project_src = Path(__file__).resolve().parents[1] / "src"

for _path in (_project_src, _repo_root):
    if _path.is_dir() and str(_path) not in sys.path:
        sys.path.append(str(_path))

if _shared_app.is_dir():
    if str(_shared_app) not in __path__:
        __path__.append(str(_shared_app))
