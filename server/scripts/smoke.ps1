# Full-cycle smoke test (see smoke.sh). Usage: server\scripts\smoke.ps1 [-Kind cylinder|cube] [-Steps 60]
param([string]$Kind = "cylinder", [int]$Steps = 60)
$ErrorActionPreference = "Stop"
Set-Location (Join-Path $PSScriptRoot "..")
docker compose up -d
$port = if ($env:PROXY_PORT) { $env:PROXY_PORT } else { "8080" }
while (-not (try { (Invoke-WebRequest "http://localhost:$port/api/health" -UseBasicParsing).StatusCode -eq 200 } catch { $false })) { Start-Sleep 2 }
python scripts/smoke.py --base "http://localhost:$port" --kind $Kind --steps $Steps
docker compose down
