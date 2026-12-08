#!/usr/bin/env bash
# Full-cycle smoke test: blockMesh -> snappyHexMesh -> simpleFoam -> pvpython -> MinIO artifacts.
# Prereqs: Docker, server/.env (cp .env.example .env and edit), images built:
#   docker compose -f server/docker-compose.yml build api worker && docker compose -f server/docker-compose.yml --profile images build paraview
#   docker pull opencfd/openfoam-default:2406
# Usage: server/scripts/smoke.sh [cylinder|cube] [extra smoke.py args...]
set -euo pipefail
cd "$(dirname "$0")/.."
KIND="${1:-cylinder}"; shift || true
docker compose up -d
until curl -fs "http://localhost:${PROXY_PORT:-8080}/api/health" >/dev/null; do sleep 2; done
python3 scripts/smoke.py --base "http://localhost:${PROXY_PORT:-8080}" --kind "$KIND" "$@"
docker compose down   # volumes are kept
