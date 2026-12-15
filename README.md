# AeroTunnel

Віртуальна аеродинамічна труба: єдине ядро LBM (D3Q19, TRT) на Rust + `wgpu` працює в браузері (WASM у Web Worker) і нативно в десктопі (Tauri 2); для еталонних розрахунків є асинхронний сервер OpenFOAM (`simpleFoam`, FastAPI + Celery + Docker).

## Структура

`crates/` (solver-core, geometry, solver-wasm) · `apps/web`, `apps/desktop/src-tauri` · `packages/` (domain, solver-backend, render, api-client, ui) · `server/` (api, worker) · `validation/` (еталонні кейси) · `e2e/` (Playwright) · `docs/`.
Докладно — [docs/architecture.md](docs/architecture.md); інструкції для агентів і інваріанти — [CLAUDE.md](CLAUDE.md).

## Локальний стенд однією командою

Потрібні Docker (запущений), Node 24 + pnpm, Rust + wasm-pack. Потім:

```bash
pnpm stack                    # server/.env з прикладу, образи OpenFOAM/ParaView, docker compose up -d --build, WASM, веб на :5173
pnpm stack -- --server-only   # лише серверний стек (http://localhost:8080 через Caddy)
pnpm stack -- --down          # зупинити серверний стек (томи зберігаються)
```

Перший запуск тягне образ OpenFOAM (кілька ГБ). `server/.env`, створений з `.env.example`, має тестові паролі — лише для локальної роботи.

## Швидкий старт

```bash
pnpm install
pnpm build:wasm        # збірка WASM-ядра (scripts/build-wasm.mjs)
pnpm dev               # веб-клієнт (Vite)

cargo test --workspace
pnpm test              # юніт-тести domain і solver-backend (Vitest)
pnpm lint && pnpm typecheck   # typecheck потребує зібраного WASM (pnpm build:wasm)
pnpm e2e               # Playwright

# сервер вручну: cp server/.env.example server/.env; docker compose -f server/docker-compose.yml --profile images build paraview
docker compose -f server/docker-compose.yml up -d --build
server/api/.venv/Scripts/python -m pytest server/api/tests validation/tests   # Windows; на Linux/macOS: .venv/bin/python
```

## Як користуватися

1. **Старт** — оберіть приклад (сфера, циліндр, NACA 0012, Ahmed body) або завантажте власну модель STL / OBJ / GLB. Парсинг і вокселізація йдуть у WASM-воркері, тож інтерфейс не блокується.
2. **Редактор** — майстер із п'яти кроків: модель (довжина, Z-up) → труба (відстань до моделі й за нею в L, поперечний множник) → потік (U, α, β, ν) → сітка (пресети з оцінкою VRAM; недоступні для пристрою вимкнено) → запуск. Кути α, β для локального LBM — до ±60°, більші — лише на сервері.
3. **Керування**: Пробіл — старт/пауза, R — скинути, 1–4 — ракурси камери, P — режим презентації. Площину зрізу можна перетягувати мишею прямо у в'юпорті, кути — кільцями гізмо.
4. **Результати** — збережені прогони (кнопка «Зберегти прогін» або автоматично після `max_steps`) порівнюються попарно A/B із синхронними камерами; експорт CSV, VTK і PNG.
5. **Сервер** — той самий кейс рахується в OpenFOAM для еталонного Cd/Cl; прогрес, залишки й лог приходять через WebSocket (з автоматичним перепідключенням; кнопка «Оновити стан» перечитує задачу вручну).

## Документи

- [docs/architecture.md](docs/architecture.md) — архітектура
- [docs/validation-report.md](docs/validation-report.md) — звіт V&V
- [docs/release.md](docs/release.md) — випуск десктопної версії
- [validation/README.md](validation/README.md) — еталонні кейси та їх запуск
