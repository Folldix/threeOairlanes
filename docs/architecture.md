# Архітектура AeroTunnel

Документ описує реалізовану архітектуру за станом коду в репозиторії (шляхи вказано відносно кореня). Те, чого в коді немає, позначено явно як обмеження.

## 1. Огляд

AeroTunnel — віртуальна аеродинамічна труба. Користувач завантажує модель (STL/OBJ/GLB), задає трубу й потік, запускає розрахунок і дивиться поля (зрізи, лінії струму, частинки) та коефіцієнти $C_d/C_l/C_s$. Є **три рівні виконання** з одним спільним контрактом даних (`Case`):

1. **Браузер (WebGPU)** — швидкий локальний LBM D3Q19 у WASM у Web Worker.
2. **Десктоп (Tauri 2)** — те саме ядро LBM, але нативно (окремий потік Rust, `wgpu` на Vulkan/DX12/Metal), без обмежень браузера на буфери.
3. **Сервер (OpenFOAM)** — еталонний розрахунок `simpleFoam` у Docker, асинхронно (FastAPI + Celery).

Єдине ядро LBM (`crates/solver-core`) компілюється і в WASM (`crates/solver-wasm`), і в нативний бінарник Tauri (`apps/desktop/src-tauri`). Фізика й WGSL-шейдери не дублюються.

| Каталог | Роль |
|---|---|
| `crates/solver-core` | LBM D3Q19 на `wgpu`, шейдер `src/shaders/d3q19.wgsl` (є також D2Q9: `d2q9.wgsl`) |
| `crates/geometry` | парсинг STL/OBJ/GLB, ліміти імпорту, вокселізація, кути/вітрові осі (`transform.rs`) |
| `crates/solver-wasm` | `wasm-bindgen`-обгортка (`Solver`, `stepAsync`, `parseGeometry`) |
| `apps/web` | React + Vite клієнт |
| `apps/desktop/src-tauri` | Tauri 2: `sim_thread.rs`, `protocol.rs`, `deeplink.rs`, `gpu_info.rs` |
| `packages/domain` | чистий TS: `Case`, одиниці, $C_d/C_l$, пам'ять, пресети сітки, deep link |
| `packages/solver-backend` | порт `SolverBackend` + адаптери `WasmBackend`, `TauriBackend` |
| `packages/render` | `three.js`: в'юпорт, колірні шкали, завантаження моделі |
| `packages/api-client` | REST/WS-клієнт і типи, згенеровані з OpenAPI |
| `packages/ui` | React-компоненти та Zustand-store |
| `server/api`, `server/worker` | FastAPI, Celery + OpenFOAM/ParaView |
| `validation/` | еталонна валідація (див. `docs/validation-report.md`) |

## 2. Клієнтська архітектура: «порти і адаптери», 4 шари

```mermaid
flowchart TD
    UI["UI: apps/web, packages/ui (React, Tailwind, Radix)"]
    ST["Store: packages/ui/src/store.ts, serverStore.ts (Zustand)"]
    DOM["Domain: packages/domain (чистий TS)"]
    PORT(["Порт: інтерфейс SolverBackend"])
    AD1["Adapter: solver-backend (WasmBackend, TauriBackend)"]
    AD2["Adapter: render (three.js)"]
    AD3["Adapter: api-client (REST, WebSocket, типи з OpenAPI)"]
    CORE["Rust Core: crates/solver-core, crates/geometry, crates/solver-wasm"]
    SRV["Сервер: server/api (Pydantic, OpenAPI)"]

    UI --> ST
    ST --> DOM
    DOM --> PORT
    PORT --> AD1
    DOM --> AD2
    DOM --> AD3
    AD1 --> CORE
    AD3 -. "HTTP/WS" .-> SRV
    SRV -. "openapi.json + gen:api" .-> AD3
```

Шари зверху вниз: **UI → Store → Domain → Adapters → Rust Core**. Домен містить правила (одиниці, формули, оцінка пам'яті, пресети); адаптери — реалізації портів до зовнішнього світу (GPU-ядро, three.js, мережа). Порт `SolverBackend` оголошено в `packages/solver-backend/src/types.ts` (методи `init`, `start`, `pause`, `reset`, `setInletVelocity`, `setAngles`, `setSliceRequest`, `setParticles`, `onScalars`, `onSlice`, `onParticles`, `onError`, `dispose` тощо). UI та Store не знають, який бекенд працює: `createBackend()` (`packages/solver-backend/src/createBackend.ts`) обирає `TauriBackend`, якщо у `window` є `__TAURI_INTERNALS__`, інакше `WasmBackend`.

### Правила залежностей і як вони примусово перевіряються

| Правило | Механізм |
|---|---|
| `packages/domain` не імпортує `three`, `react`, `react-dom`, `@tauri-apps/*` | ESLint `no-restricted-imports` у `eslint.config.js` (блок `files: packages/domain/**/*.ts`) |
| `packages/domain` не використовує `window`, `document`, `navigator`, `indexedDB`, `localStorage`, `fetch` | ESLint `no-restricted-globals` (той самий блок). Тому `deeplink.ts` має власні `utf8Encode` і `base64UrlEncode` замість `TextEncoder`/`btoa` |
| `packages/domain` не може залежати від адаптерів | `packages/domain/package.json` не має runtime-залежностей; єдина залежність — `@aero-tunnel/api-client` у `devDependencies` заради **типів** (`import type { ... } from "@aero-tunnel/api-client/types"`). Через строгу ізоляцію pnpm інші пакети workspace із домену не резолвляться |
| UI/Store не імпортують WASM-ядро напряму | ESLint `no-restricted-imports` для `apps/web/src/**` і `packages/ui/src/**` (шаблони `@aero-tunnel/wasm-pkg`, `**/wasm/pkg/*`). Імпорт `@aero-tunnel/wasm-pkg` дозволений лише у воркері `packages/solver-backend/src/wasm/worker.ts` |
| Типові імпорти не потрапляють у runtime-граф | `@typescript-eslint/consistent-type-imports: error` (усюди) — змушує писати `import type`, тож залежність «лише за типом» не тягне модуль у збірку |
| Типи API не дублюються вручну | `packages/api-client/src/schema.d.ts` генерується (`pnpm gen:api` -> `openapi-typescript ../../server/api/openapi.json`) і виключений з лінтингу |
| Rust: без `.unwrap()`/`.expect()` у бібліотеках | угода проєкту (`CLAUDE.md`); помилки типізовані — `SolverError` (`crates/solver-core/src/error.rs`) з машиночитним `kind()` |

Чесне обмеження: напрямок «UI → Store → Domain → Adapters» як **повний** порядок у ESLint не закодований. Автоматично перевіряються чистота домену, заборона прямого доступу UI до WASM і `import type`; решта (наприклад, що `render` не імпортує `ui`) тримається структурою залежностей у `package.json` (`render` залежить лише від `three`; `solver-backend` — від `@tauri-apps/*`) і код-рев'ю.

## 3. Три рівні виконання

```mermaid
flowchart LR
    subgraph Client["Клієнт (apps/web)"]
        UI2["UI + Store + Domain"]
    end
    subgraph Browser["Рівень 1: браузер WebGPU"]
        W["Web Worker: solver-wasm, solver-core"]
        GPU1[("GPU через WebGPU")]
        W --> GPU1
    end
    subgraph Desktop["Рівень 2: десктоп Tauri 2"]
        T["sim_thread.rs: нативний потік, solver-core"]
        GPU2[("GPU через wgpu: Vulkan, DX12, Metal")]
        T --> GPU2
    end
    subgraph Server["Рівень 3: сервер OpenFOAM"]
        PX["Caddy proxy :8080"]
        API["FastAPI"]
        PG[("PostgreSQL")]
        RD[("Redis: broker, події, прапор скасування")]
        WK["Celery worker, concurrency 1"]
        MT["Celery maintenance + beat: reaper, purge"]
        DK["Docker: simpleFoam, pvpython, network none"]
        S3[("MinIO")]
        PX --> API
        API --> PG
        API --> RD
        API --> S3
        RD --> WK
        WK --> PG
        WK --> DK
        WK --> S3
        MT --> PG
        MT --> DK
    end
    UI2 -- "postMessage, Transferable" --> W
    UI2 -- "invoke + Tauri Channels, ASLC v2 / APRT v1" --> T
    UI2 -- "REST + WS, підписані URL" --> PX
```

### Коли який рівень

| Рівень | Коли обирати | Обмеження |
|---|---|---|
| Браузер | швидка оцінка, нема встановлення; сітки в межах лімітів WebGPU | ліміти `maxStorageBufferBindingSize`/`maxBufferSize`: комірок не більше `min(ліміти) / 76 Б` (`maxCellsForLimits` у `packages/domain/src/memory.ts`); недоступний без WebGPU (помилка `WebGpuUnavailable`) |
| Десктоп | великі сітки, довгі прогони, стабільний MLUPS | потрібне встановлення; обсяг VRAM визначається через DXGI (Windows) або евристику `4 * max_buffer_size` на інших ОС |
| Сервер | еталонні Cd/Cl для порівняння, високі Re, де LBM TRT нестійкий | асинхронний (хвилини-десятки хвилин), 1 активний прогін на користувача, ліміт часу `RUN_TIMEOUT_S` (30 хв) |

**VRAM-пресети.** У вебі `presets.ts` рахує для кожного пресета (`low` 16, `medium` 24, `high` 36, `ultra` 48 комірок на довжину $L$) план сітки і блокує ті, що не вміщуються в ліміт пристрою (`reason: ... > ліміт пристрою ...`). У десктопі `gpu_info.rs` повертає `maxCells = min(ліміт буфера популяцій, 0.7 * VRAM / 153 Б)` і розблоковує пресети за кількістю комірок: `draft` 0.5 млн, `low` 2 млн, `medium` 8 млн, `high` 20 млн, `ultra` 60 млн. Якщо потрібна сітка не влазить у локальний пристрій, користувач переходить на сервер (екран `Server.tsx`) або десктоп.

**Deep link.** `packages/domain/src/deeplink.ts` формує `aerotunnel://open?case=<base64url(JSON Case)>`; веб-версія використовує його, щоб відкрити кейс у встановленому десктопі. `apps/desktop/src-tauri/src/deeplink.rs` розбирає схему: значення, що починається з `ey`, декодується як base64url у JSON (до 256 КіБ) — `Inline`; інакше це id серверного кейсу `[A-Za-z0-9_-]{1,128}` — `Remote`. Подія `deeplink://open`; запит, що прийшов до підписки фронта (холодний старт), зберігається в `PendingDeepLink`.

## 4. Конвеєр кадру LBM D3Q19

Одиниці — решіткові ($\Delta x = \Delta t = 1$, $c_s^2 = 1/3$). Перерахунок фізичних величин у решіткові робить `packages/domain/src/units.ts` ($\tau = 3\nu_{lat} + 0.5$, $Ma = u_{lat}\sqrt{3}$; попередження: $Ma > 0.1$, $\tau < 0.51$; $u_{lat} \le 0.2$).

```mermaid
sequenceDiagram
    participant UI as UI / Store
    participant BE as SolverBackend (worker або sim_thread)
    participant CORE as Simulation3D (solver-core)
    participant GPU as GPU (d3q19.wgsl)

    UI->>BE: init(config, geometry), start()
    loop кожну ітерацію циклу
        BE->>CORE: step_bounded(n, max_in_flight) / stepAsync
        CORE->>GPU: encode: n x collide+stream (TRT, ГУ)
        alt крок кратний K і попереднє читання забрано
            CORE->>GPU: force_partials + force_final (редукція)
            GPU-->>CORE: map_async на stats_staging (32 Б)
        end
        BE->>CORE: poll_stats() без блокування
        CORE-->>BE: Stats3D: Cd, Cl, Cs, MLUPS, Re_cell, trt_risk
        opt зріз запрошено
            BE->>CORE: read_slice(axis, index, field)
            CORE->>GPU: slice_pack (f32 або f16)
            GPU-->>BE: w x h елементів
        end
        opt увімкнено частинки
            BE->>CORE: advect_particles(steps)
            CORE->>GPU: particles_advect (RK2)
        end
        BE-->>UI: скаляри, ASLC-зріз, APRT-частинки
    end
    Note over CORE,BE: NonFinite, Diverged, DeviceLost -> SolverError.kind() -> onError
```

Відповідність кроків файлам:

| Етап | Де |
|---|---|
| collide+stream (злитий pull-stream, TRT з магічним параметром $\Lambda = 3/16$; BGK — окремий режим) | `crates/solver-core/src/shaders/d3q19.wgsl` (`step`, `collide_stream`, `trt_pair`); `TRT_MAGIC` у `src/sim.rs` |
| Вхід: задана швидкість, $\rho$ екстраполюється з колонки $x=1$; вихід: zero-gradient | `step` у `d3q19.wgsl` |
| Стінки y/z: `periodic`, `free-slip` (дзеркало), `no-slip` (bounce-back), `freestream` (рівновага при $\rho=1$, тангенціальна швидкість $= U_\infty$, нормальна — з комірки при витіканні) | функція `pull` у `d3q19.wgsl`; `WallBoundary` у `config3d.rs` |
| Тіло: bounce-back на твердих комірках; сила — momentum exchange $F = 2 f_i^{*} c_i$ | `pull`, `force_partials` |
| Макрополя (швидкість, густина, завихреність центральними різницями) | `macro_fields`, `run_macro_pass` у `sim3d.rs` |
| Частинки (трасери): трилінійна інтерполяція, RK2 середньої точки | `particles_init`, `particles_advect`, `advect_particles` |
| Редукція сил на GPU раз на $K$ кроків | `Simulation3D::step` (`force_readback_interval`), `encode_reduce`; читання лише 32 байтів через `map_async`, `poll_stats` не блокує |
| Зрізи: `slice_pack`, середнє по блоку `slice_stride²` рідких комірок; `f32` або `f16` | `slice_value`, `slice_pack`; `Simulation3D::read_slice` |
| Backpressure | `Simulation3D::in_flight`, `step_bounded`; у WASM `stepAsync(n, maxInFlight)` (типово 2), воркер `packages/solver-backend/src/wasm/worker.ts` (`MAX_IN_FLIGHT`); у Tauri — кроки з очікуванням `on_submitted_work_done` у `sim_thread.rs` |
| Детекція збоїв | `poll_stats` повертає `Err(NonFinite{step,cells})` (NaN/Inf у силах або в полі), `Err(Diverged{step,cells})`; `check_alive()` повертає `DeviceLost`/`Gpu` |
| $Re_{cell}$ і ризик TRT | `re_cell = |u_in| / nu_lattice`; `trt_risk = re_cell > RE_CELL_TRT_RISK (7.0)` або є комірки з локальним $|u|/\nu > 7$ (`risk_u2` у шейдері); у `Config3D` є попередження «Re_cell = … > 7: ризик нестійкості/осциляцій TRT» |

Коефіцієнти: $C_d = F\cdot d / (\tfrac12 u^2 A_{ref})$, де $d$, $l$, $s$ — вітрові осі; для кутів $\alpha$, $\beta$ див. розділ 6. Дзеркальна реалізація в TS (`packages/domain/src/coefficients.ts`: `windAxes`, `windAxisCoefficients`) покрита юніт-тестами домену; у ядрі коефіцієнти рахуються в `poll_stats`.

## 5. Життєвий цикл серверної задачі

```mermaid
stateDiagram-v2
    [*] --> queued : POST /api/cases/id/runs (202)
    queued --> meshing : worker claim
    queued --> cancelled : DELETE (умовно, лише з queued)
    queued --> failed : черга недоступна (503) або reaper queued SLA
    meshing --> solving : blockMesh, snappyHexMesh завершено
    solving --> postprocessing : simpleFoam завершено
    postprocessing --> done : pvpython, завантаження артефактів
    meshing --> failed : помилка, таймаут, reaper
    solving --> failed : помилка, таймаут, reaper
    postprocessing --> failed : помилка, таймаут, reaper
    meshing --> cancelled : прапор скасування
    solving --> cancelled : прапор скасування
    postprocessing --> cancelled : прапор скасування
    done --> [*]
    failed --> [*]
    cancelled --> [*]
```

```mermaid
sequenceDiagram
    participant C as Клієнт
    participant A as FastAPI
    participant R as Redis / Celery
    participant W as Worker (pipeline.execute_run)
    participant D as Docker (network none)
    participant DB as PostgreSQL
    participant S as MinIO
    participant M as Maintenance (reaper)

    C->>A: POST /api/geometries (метадані)
    A-->>C: підписаний PUT URL
    C->>S: PUT STL
    C->>A: POST /api/geometries/id/complete
    A->>S: copy у staging, потокова валідація + SHA-256
    A->>DB: Geometry valid, sha256
    C->>A: POST /api/cases/id/runs
    A->>DB: add_run_if_under_limit (1 активний)
    A->>R: send_task(task_id = run_id)
    A-->>C: 202 Run queued
    C->>A: WS /ws/runs/id
    R->>W: run_openfoam_case(run_id)
    W->>DB: transition_run queued -> meshing (claim)
    par heartbeat-потік
        loop кожні HEARTBEAT_INTERVAL_S
            W->>DB: transition_run без змін (updated_at)
        end
    and конвеєр
        W->>D: blockMesh, snappyHexMesh
        W->>D: simpleFoam
        W->>R: події з залишками, кроком
        W->>D: pvpython
        W->>S: слайси, GLB з _CP, force_history.csv, VTK, run.log
    end
    W->>DB: save_result, transition_run -> done
    W->>R: подія done (Cd, Cl)
    R-->>A: pub/sub
    A-->>C: WS подія
    M->>DB: reap_orphans, reap_stuck_queued (раз на REAPER_INTERVAL_S)
```

Реалізація (файли `server/api/app/*.py`, `server/worker/worker/*.py`):

- **Геометрія.** Клієнт отримує підписаний `PUT` URL (`/api/geometries`), завантажує STL напряму в MinIO. `complete` робить серверну копію у staging-ключ, недоступний клієнту для запису, видаляє клієнтський ключ і за один потоковий прохід валідує STL (ліміти `MAX_STL_BYTES` = 100 МіБ, `MAX_STL_TRIANGLES` = 2 000 000) та рахує SHA-256. Об'єкт зберігається за вмістом (`geometry_key(id, sha256)`). `createRun` записує `geometry_sha256` у `Run`; воркер перед запуском перевіряє збіг хешу в БД, SHA-256 фактичних байтів і відмовляється працювати при розбіжності (`step_prepare`).
- **Ліміт 1 активного прогону.** `add_run_if_under_limit` — атомарні «порахувати активні + вставити»: advisory lock на користувача в PostgreSQL (`pg_advisory_xact_lock`), процесний lock у SQLite. Перевищення — `409`. Якщо `send_task` не вдався — `503`, а `Run` умовно переводиться в `failed` («Task queue unavailable»), тож слот звільняється.
- **Атомарні умовні переходи.** `Repository.transition_run(run_id, expected_from, stale_before, **changes)` (`repository.py`, чисте рішення в `plan_transition`): змінюється лише рядок із дозволеним поточним статусом (за замовчуванням — будь-який нетермінальний, тож завершений прогін не «воскресає»); `stale_before` вимагає, щоб heartbeat `updated_at` лишався старшим за поріг; зміни зливаються в збережений рядок. У PostgreSQL рядок блокується `SELECT ... FOR UPDATE`, запис — `UPDATE ... WHERE status = :seen` із перевіркою `rowcount`. 0 рядків = `None`.
- **Claim.** `execute_run` переводить `queued -> meshing` умовно; при програші (скасування, reaper, дубль доставки) нічого не створюється — ні робочого каталогу, ні контейнера.
- **Heartbeat.** Окремий потік `_heartbeat_loop` кожні `HEARTBEAT_INTERVAL_S` (типово 20 с) оновлює `updated_at` незалежно від виводу контейнера (мовчазні стадії `snappyHexMesh`). Якщо умовне оновлення зачепило 0 рядків — `ctx.lost` виставляється, і watchdog контейнера (`should_cancel`) його зупиняє; пайплайн кидає `RunLost`, не пише результат і лише прикріплює `run.log`.
- **Reaper** (`reaper.py`, запускається задачею Celery beat у контейнері `maintenance` кожні `REAPER_INTERVAL_S` = 60 с, а також при старті API/воркера). `reap_orphans`: прогін у `meshing/solving/postprocessing` без heartbeat довше `REAPER_STALE_MINUTES` (10 хв) і не підтверджений живим Celery-задачею; або без heartbeat довше 2 хв, якщо брокер позитивно каже, що задачі немає. Запис умовний (`expected_from=RUNNING`, `stale_before=cutoff`), тож воркер, що завершився або «побив серцем» між читанням і записом, перемагає. Повідомлення: `Run orphaned: no heartbeat for N min ...`.
- **Queued SLA.** `reap_stuck_queued`: прогін у `queued` старший за `REAPER_QUEUED_SLA_MINUTES` (30 хв), якого немає серед відомих Celery id (inspect `active/reserved/scheduled` + список у Redis), стає `failed` з повідомленням «Задачу втрачено чергою, запустіть повторно». Якщо відповісти не змогли (inspect без відповіді, Redis недоступний) — лише довгий `REAPER_QUEUED_HARD_SLA_MINUTES` (240 хв). Запис умовний на `queued`.
- **Скасування.** `DELETE /api/runs/{id}`: (1) прапор у Redis (`request_cancel`, воркер опитує його під час контейнера), (2) `revoke` задачі, (3) якщо прогін ще `queued` — умовний перехід у `cancelled`. Якщо воркер встиг захопити прогін, він скасовується кооперативно через прапор.
- **Результат.** `GET /api/runs/{id}/result` повертає 404, поки статус не `done` (результат воркера, що програв гонку, ніколи не показується).
- **Артефакти.** Слайси (JSON-заголовок + `float32` бінарник), `model_cp.glb` із атрибутом `_CP` на вершинах, `force_history.csv`, VTK, `run.log` (зберігається і для `failed/cancelled`). Підписані GET-посилання формуються при читанні.
- **Retention.** Правило життєвого циклу бакета: видалення через `RETENTION_DAYS` = 30 днів (`ensure_bucket`, зворотне читання правила перевіряється, інакше помилка), плюс резервна задача `purge_expired_artifacts` (кожні `PURGE_INTERVAL_S`, типово 6 год). Робочі каталоги покинутих прогонів прибирає `cleanup_workdirs`.
- **WebSocket** `/ws/runs/{id}`: спочатку знімок зі стану БД, далі події з Redis; при простої 5 с стан перечитується з БД і надсилається, якщо змінився (закриває вікно між знімком і підпискою).

## 6. Контракт даних

- **Єдине джерело правди — Pydantic-моделі** у `server/api/app/models.py` (`Case`/`CaseCreate`, `FlowSpec`, `ReferenceSpec`, `SolverSpec`, `Run`, `Result`, `RunEvent`, `Geometry`). `ConfigDict(extra="forbid")`, фізичні величини — `PositiveFloat`/`FiniteFloat` (без `NaN`/`Inf`).
- FastAPI експортує OpenAPI (`server/api/openapi.json`); `pnpm gen:api` генерує `packages/api-client/src/schema.d.ts`; `packages/api-client/src/types.ts` перекидає з нього псевдоніми. Типи вручну не дублюються.
- Одиниці в `Case` — SI (м, с, кг, м/с). Решіткові одиниці з'являються лише на межі з ядром (`packages/domain/src/units.ts`).

### Конвенція осей і кутів $(d, l, s)$

Система тіла: $x$ — уздовж потоку, $y$ — вгору, $z$ — розмах. Для кутів атаки $\alpha$ і ковзання $\beta$ (однакова конвенція в `crates/geometry/src/transform.rs`, `server/api/app/models.py` (`FlowSpec`), `server/worker/worker/foam_config.py` (`flow_directions`) і `packages/domain/src/coefficients.ts`):

- напрям потоку $d = (\cos\alpha\cos\beta,\ \sin\alpha,\ -\cos\alpha\sin\beta)$, $C_d = F\cdot d$;
- підйомна $l = \mathrm{normalize}(\hat y - (\hat y\cdot d)\,d)$ — перпендикулярна $d$, у площині $(d, \hat y)$, з додатною $y$-компонентою, $C_l = F\cdot l$;
- бічна $s = d \times l$ (при нульових кутах це $+z$), $C_s = F\cdot s$;
- $\alpha > 0$: потік іде знизу (є $+y$-компонента), підйомна сила додатна; $\beta > 0$: вітер із $+z$.

Узгодженість LBM ↔ OpenFOAM перевіряється тестом `validation/tests/test_direction_convention.py` (еталонні вектори з Rust у `tests/fixtures/flow_directions.json`). Кут $\alpha$ у LBM можна реалізувати обертанням вектора входу (`freestream` на y) або поворотом моделі (`rotate_model_for_angles`) — див. `docs/validation-report.md`.

**Межі кутів.** Контракт `Case` (і сервер OpenFOAM) приймає $|\alpha|, |\beta| \le 90°$. Локальне ядро LBM приймає лише $|\alpha|, |\beta| \le 60°$ (`validate_angles` у `crates/solver-core/src/config3d.rs`), тому клієнтський план (`caseToSolverPlan`) для ширших кутів дає блокуючу помилку з порадою рахувати на сервері (`LBM_MAX_ANGLE_DEG` у `packages/domain/src/case.ts`); гізмо в'юпорта обмежене тими самими ±60°, а store не надсилає в ядро «наживо» кути поза межею.

### Положення моделі в трубі

Домен будує `planGrid` (`packages/domain/src/presets.ts`): довжина по X — `(upstream + 1 + downstream) · L`, поперечні розміри — `lateral ×` габарит моделі. Центр моделі за замовчуванням — `defaultModelCenter(domain, tunnel)`: по X у пропорції `(upstream + 0.5) : (upstream + 1 + downstream)`, тож відстань від входу до передньої кромки дорівнює `upstream · L`; по Y і Z — посередині. Налаштування труби (`TunnelOptions`) живуть у store і передаються в `caseToSolverPlan(..., { tunnel })`; самі по собі вони в `Case` не зберігаються. Сервер розміщує тіло за власною конвенцією (`domain_of` у `server/worker/worker/foam_config.py`: тіло в початку координат, домен `x ∈ [-0.3 L_x, 0.7 L_x]`), тому для нестандартних `upstream`/`downstream` положення моделі в LBM і OpenFOAM може відрізнятися.

### Зовнішні кейси

Кейс із deep link `aerotunnel://open?case=…` або з файлу `.aero` може сформувати будь-хто, тому перед передачею в store він проходить структурну перевірку `parseCaseCreate` (`packages/domain/src/caseGuard.ts`): обов'язкові поля й типи, відкидання зайвих ключів, типові значення необов'язкових полів потоку. Некоректний кейс не відкривається, користувач бачить пояснення.

## 7. Інваріанти продуктивності та формати даних

**Не покидає GPU:** `collide+stream`, редукція сил, макрополя, адвекція частинок; повне 3D-поле на CPU не копіюється й у JSON не серіалізується. Назовні виходять:

| Що | Розмір/формат | Канал |
|---|---|---|
| Скаляри `step`, `Cd`, `Cl`, `Cs`, `Fx..Fz`, `MLUPS`, `Re_cell`, `trtRisk` | 32 Б з GPU (`stats_staging`), раз на $K$ кроків | Tauri event `sim://stats`; у вебі `postMessage` |
| Зрізи | `ASLC v2`: 32-байтовий заголовок little-endian (magic `ASLC`, версія, вісь, поле, dtype `f32`/`f16`, індекс, ширина, висота, крок `u64`) + $w\times h$ елементів | Tauri Channel (`InvokeResponseBody`, `sink()` у `commands.rs`), декодер `packages/solver-backend/src/tauri/protocol.ts`; у вебі — повідомлення воркера `{type:"slice", width, height, step, format, data}` із Transferable `ArrayBuffer` (без заголовка ASLC) |
| Частинки | `APRT v1`: 24-байтовий заголовок + `count * 4` значень `f32` `[x, y, z, age]` | Channel (APRT) / Transferable `ArrayBuffer` у вебі |
| Поверхня $C_p$ (сервер) | GLB з атрибутом `_CP` на вершинах | підписаний URL MinIO |
| Слайси OpenFOAM | JSON-заголовок + `float32` бінарник, перевіряються `verify_slice` | підписані URL MinIO |

Читання сил — раз на $K$ кроків (`force_readback_interval`), а не щокроку; нове читання стартує, лише коли попереднє забрано. Backpressure (`step_bounded`/`stepAsync`) не дає черзі GPU необмежено рости.

**Пам'ять сітки D3Q19.** $2\times19\times4 = 152$ Б (дві копії популяцій $f$, ping-pong, `f32`) + 1 Б маски = **153 Б/комірку** (`BYTES_PER_CELL_CORE` у `crates/solver-core/src/lattice.rs` і `packages/domain/src/memory.ts`; перевіряється `memory.test.ts`); текстури макрополів — ще +20 Б/комірку (3D-текстури: 8 + 8 + 4 Б). Один буфер популяцій — 76 Б/комірку, він же обмежений `maxStorageBufferBindingSize` і `maxBufferSize`, звідси ліміт комірок для браузера. Приклад: 128³ = 2.1 млн комірок ≈ 321 МБ.

## 8. Безпека

- **Ліміти імпорту геометрії** (клієнт, `crates/geometry/src/limits.rs`): файл до 512 МіБ, до 5 млн трикутників, до 60 млн рядків тексту (ASCII STL/OBJ), до 20 млн вершин OBJ, глибина вузлів GLB 64, до 100 000 інстансів GLB. Перевірки виконуються до алокації пам'яті під результат. Сервер має власні, жорсткіші ліміти: STL до 100 МіБ і 2 млн трикутників (`MAX_STL_BYTES`, `MAX_STL_TRIANGLES`), лише STL (`POST /api/geometries` відхиляє інші формати з 422); перевірка streaming із раннім зупинком; Caddy обмежує тіло запитів до API 1 МБ, а завантаження в S3 — `MAX_UPLOAD_BYTES` (110 МБ).
- **Цілісність геометрії.** SHA-256 фіксується при `complete`, прив'язується до `Run` і перевіряється воркером; підміна об'єкта в сховищі після валідації не потрапляє в розв'язувач.
- **CSP** (Tauri, `apps/desktop/src-tauri/tauri.conf.json`): `default-src 'self'`, `script-src 'self' 'wasm-unsafe-eval'` (потрібно для WASM), `object-src 'none'`, `frame-ancestors 'none'`, `form-action 'none'`, `connect-src` — лише `'self'`, `ipc:` і хост API (для релізу задається `AERO_API_HOST`, див. `docs/release.md`). `devCsp` додає localhost-адреси та `'unsafe-inline'` лише для `tauri dev`.
- **Ізоляція контейнерів OpenFOAM/ParaView** (`server/worker/worker/runner.py`): `network_mode=none` (іншого значення `DockerRunner` не приймає, `ValueError`), `cap_drop=ALL`, `no-new-privileges`, read-only rootfs із tmpfs (`/tmp` з `noexec`), користувач `1000:1000`, ліміти CPU/RAM (`mem_limit == memswap_limit`, без swap), `pids_limit=512`; у командний рядок потрапляють лише згенеровані імена файлів. Мережа `internal` у `server/docker-compose.yml` ізольована; S3 API назовні не публікується (лише через Caddy), консоль MinIO — на loopback.
- **Відомий ризик:** воркер монтує Docker-сокет хоста (еквівалент root на хості). Мітигації описані в докстрингу `runner.py` (фіксовані образи й прапори; для продакшену — rootless Docker або socket proxy).
- **Автентифікація** — заглушка: користувач = заголовок `X-User-Id` (`anonymous`, якщо немає); справжньої автентифікації ще немає.
