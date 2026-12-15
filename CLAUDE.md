# AeroTunnel — Інструкції проєкту

Віртуальна аеродинамічна труба: єдине ядро LBM-розв'язувача на Rust + wgpu (WASM для вебу та нативний потік для Tauri) і тонкий асинхронний сервер OpenFOAM для еталонних розрахунків.

## Структура монорепозиторію

- `crates/solver-core` — LBM-фізика на `wgpu` + WGSL-шейдери (спільні для вебу та десктопу).
- `crates/geometry` — парсинг STL (бінарний і ASCII), OBJ та GLB, ліміти імпорту, вокселізація, вітрові осі α/β.
- `crates/solver-wasm` — `wasm-bindgen` обгортка для браузера (працює у Web Worker).
- `apps/web` — веб-клієнт (React + Vite) та сторінка завантаження десктопної версії.
- `apps/desktop/src-tauri` — нативна оболонка Tauri 2 (окремий потік симуляції, Tauri Channels, deep links `aerotunnel://`).
- `packages/ui` — спільні React-компоненти (Tailwind + Radix/shadcn) та Zustand store.
- `packages/domain` — моделі `Case`, `Project`, `Run`, `Result`, перерахунок фізичних ↔ решіткових одиниць, формули $C_d/C_l$, оцінка пам'яті сітки (чистий TS без залежностей від DOM/Tauri).
- `packages/solver-backend` — інтерфейс `SolverBackend` та дві реалізації: `WasmBackend` і `TauriBackend`.
- `packages/render` — візуалізація полів на `three.js` (зрізи, лінії струму, частинки, поверхня $C_p$).
- `packages/api-client` — REST + WebSocket клієнт і TypeScript-типи, згенеровані з OpenAPI.
- `server/api` — FastAPI (REST, WebSocket `/ws/runs/{id}`, видача підписаних URL у MinIO).
- `server/worker` — Celery-воркери з OpenFOAM (`snappyHexMesh`, `simpleFoam`) та `pvpython` для постобробки.
- `validation/` — еталонні кейси для перевірки фізики (сфера, NACA 0012, Ahmed body); циліндр (стійкість, збереження маси) — у GPU-тестах `crates/solver-core/tests`.
- `e2e/` — Playwright-тести веб-клієнта; `docs/` — архітектура, звіт V&V, випуск десктопу.

## Архітектурні інваріанти (ОБОВ'ЯЗКОВО)

1. **Напрямок залежностей у клієнті (суворо згори вниз):**
   `UI (apps/*, packages/ui)` -> `Store` -> `Domain (packages/domain)` -> `Adapters (solver-backend, render, api-client)` -> `Rust Core (crates/*)`.
   - У `packages/domain` ЗАБОРОНЕНО імпортувати `three`, `react`, `@tauri-apps/*` або браузерні API (`window`, `IndexedDB`).
   - UI та Store взаємодіють із фізикою виключно через абстракцію `SolverBackend`.

2. **Продуктивність GPU та IPC:**
   - Усі обчислення (`collide+stream`, редукція сил, адвекція частинок) залишаються на GPU.
   - ЗАБОРОНЕНО переганяти великі 3D-поля на CPU або серіалізувати масиви зрізів у JSON.
   - Назовні з ядра передаються лише: скаляри (`step`, `MLUPS`, `Cd`, `Cl`), зрізи у зниженій роздільній здатності (`Float16`/`Float32` бінарні масиви через Tauri Channels або SharedArrayBuffer) та поверхня $C_p$ (glTF/GLB з атрибутом на вершинах).
   - Асинхронне читання сил (`mapAsync`) виконувати раз на $K$ кадрів, а не на кожному кроці симуляції.

3. **Єдиний контракт даних:**
   - Сутність `Case` є єдиним джерелом правди для вебу, десктопу та сервера.
   - Джерело схеми — Pydantic-моделі у `server/api`. Клієнтські типи в `packages/api-client` оновлюються генерацією з OpenAPI (не дублювати інтерфейси вручну).

4. **Потоки виконання та надійність:**
   - У вебі WASM-ядро працює виключно у Web Worker; у Tauri — в окремому нативному потоці Rust. Головний потік UI ніколи не блокується.
   - У Rust-бібліотеках (`crates/*`) уникати `.unwrap()` / `.expect()` — повертати типізовані помилки, щоб UI міг перехопити втрату GPU-пристрою або розбіжність (`NaN`).

5. **Візуальна мова та UI:**
   - Тема в'юпорта за замовчуванням темна (`#1E1F22`).
   - Шкала швидкості: перцептивно рівномірна (`viridis` або `inferno`), ніколи не `jet`/`rainbow`.
   - Шкала тиску $C_p$ та завихреності: дивергентна синьо-біло-червона (нуль у центрі).
   - Для числових показників у реальному часі ($C_d$, $C_l$, MLUPS, FPS) використовувати `font-variant-numeric: tabular-nums`.

## Команди розробки та перевірки

- **Rust (ядро та геометрія):**
  `cargo test --workspace`
  `cargo clippy --workspace --all-targets -- -D warnings` (як у CI)
- **WASM-збірка:**
  `pnpm build:wasm` — `wasm-pack build crates/solver-wasm --target web` + копіювання `pkg` у `apps/web/src/wasm/pkg` (без цього `pnpm typecheck` не знайде `@aero-tunnel/wasm-pkg`).
- **Frontend / Packages:**
  `pnpm install`
  `pnpm test` (domain + solver-backend) або `pnpm --filter @aero-tunnel/domain test`
  `pnpm lint && pnpm typecheck`
- **Backend (локальний стенд):**
  `docker compose -f server/docker-compose.yml up -d`
  `pytest server/api/tests`

## Правила роботи агентів

- Перед зміною архітектурних модулів перевіряй, чи не порушується ізоляція `packages/domain` та `SolverBackend`.
- Після завершення будь-якої фічі або рефакторингу викликай субагента `code-reviewer` для перевірки `git diff` на витоки GPU-буферів, порушення меж шарів і синхронність контрактів.