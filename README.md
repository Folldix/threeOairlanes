# AeroTunnel

Віртуальна аеродинамічна труба: єдине ядро LBM (D3Q19, TRT) на Rust + `wgpu` працює в браузері (WASM у Web Worker) і нативно в десктопі (Tauri 2); для еталонних розрахунків є асинхронний сервер OpenFOAM (`simpleFoam`, FastAPI + Celery + Docker).

## Структура

`crates/` (solver-core, geometry, solver-wasm) · `apps/web`, `apps/desktop/src-tauri` · `packages/` (domain, solver-backend, render, api-client, ui) · `server/` (api, worker) · `validation/` (еталонні кейси) · `e2e/` (Playwright) · `docs/`.
Докладно — [docs/architecture.md](docs/architecture.md); інструкції для агентів і інваріанти — [CLAUDE.md](CLAUDE.md).

## Швидкий старт

```bash
pnpm install
pnpm build:wasm        # збірка WASM-ядра (scripts/build-wasm.mjs)
pnpm dev               # веб-клієнт (Vite)

cargo test --workspace
pnpm --filter @aero-tunnel/domain test
pnpm lint && pnpm typecheck
pnpm e2e               # Playwright

# сервер (потрібен server/.env із паролями, див. server/docker-compose.yml)
docker compose -f server/docker-compose.yml up -d
server/api/.venv/Scripts/python -m pytest server/api/tests validation/tests   # Windows; на Linux/macOS: .venv/bin/python
```

## Документи

- [docs/architecture.md](docs/architecture.md) — архітектура
- [docs/validation-report.md](docs/validation-report.md) — звіт V&V
- [docs/release.md](docs/release.md) — випуск десктопної версії
- [validation/README.md](validation/README.md) — еталонні кейси та їх запуск
