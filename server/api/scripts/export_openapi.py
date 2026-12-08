"""Generate server/api/openapi.json without starting the server.

Usage: python scripts/export_openapi.py [output_path]
"""
import json
import os
import sys
from pathlib import Path

os.environ.setdefault("CELERY_ENABLED", "false")
ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from app.main import app  # noqa: E402

out = Path(sys.argv[1]) if len(sys.argv) > 1 else ROOT / "openapi.json"
out.write_text(json.dumps(app.openapi(), indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
print(f"Wrote {out}")
