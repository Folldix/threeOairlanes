//! Tauri-команди. Керування симуляцією неблокуюче (повідомлення в канал потоку);
//! важка робота (парсинг/вокселізація/файли/діалоги) — в `spawn_blocking`.

use std::sync::Arc;

use serde_json::Value;
use tauri::ipc::{Channel, InvokeBody, InvokeResponseBody, Request};
use tauri::{AppHandle, State};
use tauri_plugin_dialog::DialogExt;

use crate::deeplink::{DeepLinkPayload, PendingDeepLink};
use crate::geometry_store::{
    GeometryInfoDto, GeometryStore, LoadedGeometry, MaskStore, load_from_bytes, load_from_path,
};
use crate::gpu_info::{self, GpuInfoDto};
use crate::project::{self, GeometryMeta, OpenedProject};
use crate::protocol::{ParamsDto, SimConfigDto, SliceRequestDto};
use crate::sim_thread::{BytesSink, Command, SimHandle};

fn send(state: &State<'_, SimHandle>, cmd: Command) -> Result<(), String> {
    if state.send(cmd) {
        Ok(())
    } else {
        Err("потік симуляції не запущено".to_owned())
    }
}

fn sink(ch: Channel<InvokeResponseBody>) -> BytesSink {
    Box::new(move |bytes| {
        if let Err(e) = ch.send(InvokeResponseBody::Raw(bytes)) {
            eprintln!("binary channel: {e}");
        }
    })
}

fn lock_err<T>(_: T) -> String {
    "внутрішня помилка: mutex отруєно".to_owned()
}

/// Ініціалізує 3D-ядро (асинхронно у потоці). Готовність — `sim://state` `{state:"ready",...}`,
/// помилка — `sim://error` + `{state:"error"}`.
/// `slices` — Channel зрізів (ASLC v2); `particles` — Channel частинок (APRT v1; обов'язковий аргумент, не використовується при `particleCount = 0`).
#[tauri::command]
pub fn init_simulation(
    state: State<'_, SimHandle>,
    geometry: State<'_, GeometryStore>,
    masks: State<'_, MaskStore>,
    config: SimConfigDto,
    slices: Channel<InvokeResponseBody>,
    particles: Channel<InvokeResponseBody>,
) -> Result<(), String> {
    let mesh = if config.geometry.is_some() {
        let g = geometry.0.lock().map_err(lock_err)?;
        g.as_ref().map(|g| (Arc::clone(&g.mesh), g.closed))
    } else {
        None
    };
    let mask = if config.use_stored_mask == Some(true) {
        masks.0.lock().map_err(lock_err)?.clone()
    } else {
        None
    };
    send(
        &state,
        Command::Init {
            config: Box::new(config),
            mesh,
            slices: sink(slices),
            particles: Some(sink(particles)),
            mask,
        },
    )
}

#[tauri::command]
pub fn start(state: State<'_, SimHandle>) -> Result<(), String> {
    send(&state, Command::Start)
}

#[tauri::command]
pub fn pause(state: State<'_, SimHandle>) -> Result<(), String> {
    send(&state, Command::Pause)
}

#[tauri::command]
pub fn reset(state: State<'_, SimHandle>) -> Result<(), String> {
    send(&state, Command::Reset)
}

#[tauri::command]
pub fn set_params(state: State<'_, SimHandle>, params: ParamsDto) -> Result<(), String> {
    send(&state, Command::SetParams(params))
}

/// Запит зрізу `{axis, index, field}`; новий зріз надсилається одразу і далі з частотою ~15 Гц.
#[tauri::command]
pub fn set_slice(state: State<'_, SimHandle>, request: SliceRequestDto) -> Result<(), String> {
    send(&state, Command::SetSlice(request))
}

/// Вмикає/вимикає потік частинок (канал `particles`) і обмежує кількість.
#[tauri::command]
pub fn set_particles(
    state: State<'_, SimHandle>,
    enabled: bool,
    max_count: Option<u32>,
) -> Result<(), String> {
    send(&state, Command::SetParticles { enabled, max_count })
}

/// Зберігає довільну маску перешкоди: тіло — сирий `Uint8Array` довжиною `nx*ny*nz`
/// (`x + nx*(y + ny*z)`, 1 = тверде). Далі `init_simulation` з `useStoredMask: true`.
///
/// `async`: команда виконується в async-рантаймі, а не в головному потоці UI. Тіло запиту
/// належить IPC-шару (`Request` позичає його), тож рівно ОДНЕ копіювання у власний буфер
/// неминуче; далі буфер переїжджає (move) у `spawn_blocking` для перевірки й збереження в
/// `Arc` — без повторних клонів і без блокування рантайму.
#[tauri::command]
pub async fn load_obstacle_mask(
    masks: State<'_, MaskStore>,
    request: Request<'_>,
) -> Result<u64, String> {
    let InvokeBody::Raw(raw) = request.body() else {
        return Err("очікувалось бінарне тіло (Uint8Array)".into());
    };
    if raw.is_empty() {
        return Err("порожня маска".into());
    }
    let bytes: Vec<u8> = raw.to_vec();
    let arc = blocking(move || {
        // Верхня межа: 32-бітна адресація D3Q19 (n * 19 < 2^32).
        if bytes.len() as u64 > u64::from(u32::MAX) / 19 {
            return Err(format!("маска завелика: {} байт", bytes.len()));
        }
        Ok(Arc::new(bytes))
    })
    .await?;
    let n = arc.len() as u64;
    *masks.0.lock().map_err(lock_err)? = Some(arc);
    Ok(n)
}

/// Звільняє GPU-ресурси симуляції. Подія `sim://state` `{state:"disposed"}`.
#[tauri::command]
pub fn dispose(state: State<'_, SimHandle>) -> Result<(), String> {
    send(&state, Command::Dispose)
}

#[tauri::command]
pub async fn get_gpu_info() -> Result<GpuInfoDto, String> {
    gpu_info::query().await
}

async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| format!("фонове завдання: {e}"))?
}

fn store_geometry(store: &GeometryStore, loaded: LoadedGeometry) -> Result<(), String> {
    *store.0.lock().map_err(lock_err)? = Some(loaded);
    Ok(())
}

/// Завантажує модель з диска (парсинг + замкненість + L/A). `zUp` — Z-вгору -> Y-вгору.
#[tauri::command]
pub async fn load_geometry(
    store: State<'_, GeometryStore>,
    path: String,
    z_up: Option<bool>,
    alpha_deg: Option<f32>,
    beta_deg: Option<f32>,
) -> Result<GeometryInfoDto, String> {
    let angles = (alpha_deg.unwrap_or(0.0), beta_deg.unwrap_or(0.0));
    let (loaded, info) =
        blocking(move || load_from_path(&path, z_up.unwrap_or(false), angles)).await?;
    store_geometry(&store, loaded)?;
    Ok(info)
}

/// Завантажує модель з байтів: тіло запиту — сирий `Uint8Array` (без JSON),
/// заголовки: `x-file-name`, `x-format` (stl|obj|glb, необов'язково), `x-z-up` (`1`/`true`),
/// `x-alpha`, `x-beta` (градуси; для напряму потоку при вимірюванні L/A).
#[tauri::command]
pub async fn load_geometry_bytes(
    store: State<'_, GeometryStore>,
    request: Request<'_>,
) -> Result<GeometryInfoDto, String> {
    let InvokeBody::Raw(raw) = request.body() else {
        return Err("очікувалось бінарне тіло (Uint8Array)".into());
    };
    let bytes = raw.clone();
    let name = request
        .headers()
        .get("x-file-name")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("model.stl")
        .to_owned();
    let z_up = request
        .headers()
        .get("x-z-up")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v == "1" || v.eq_ignore_ascii_case("true"));
    let hdr = |k: &str| request.headers().get(k).and_then(|v| v.to_str().ok()).map(str::to_owned);
    let format = hdr("x-format");
    let num = |k: &str| hdr(k).and_then(|v| v.parse::<f32>().ok()).unwrap_or(0.0);
    let angles = (num("x-alpha"), num("x-beta"));
    let (loaded, info) =
        blocking(move || load_from_bytes(&name, bytes, format.as_deref(), z_up, None, angles)).await?;
    store_geometry(&store, loaded)?;
    Ok(info)
}

/// Позиції вершин активної моделі для відображення: сирі байти (Float32 LE, `[x,y,z]` на вершину,
/// 3 вершини на трикутник, одиниці моделі після `zUp`), без JSON. Парсинг уже виконано в Rust.
#[tauri::command]
pub async fn take_display_mesh(
    store: State<'_, GeometryStore>,
) -> Result<tauri::ipc::Response, String> {
    // Під mutex лише клонуємо Arc; копіювання вершин (до сотень МБ) — у фоновому потоці,
    // щоб не блокувати головний потік (async-команда + spawn_blocking).
    let mesh = {
        let g = store.0.lock().map_err(lock_err)?;
        match g.as_ref() {
            Some(g) => Arc::clone(&g.mesh),
            None => return Err("геометрію не завантажено".into()),
        }
    };
    let bytes = blocking(move || {
        let b: &[u8] = bytemuck::cast_slice(&mesh.vertices);
        Ok(b.to_vec())
    })
    .await?;
    Ok(tauri::ipc::Response::new(bytes))
}

/// Нативний діалог вибору STL/OBJ/GLB. `null`, якщо скасовано.
#[tauri::command]
pub async fn pick_geometry_file(app: AppHandle) -> Result<Option<String>, String> {
    pick(app, "Моделі (STL, OBJ, GLB)", &["stl", "obj", "glb"], None).await
}

/// Діалог відкриття `.aero`.
#[tauri::command]
pub async fn pick_project_open(app: AppHandle) -> Result<Option<String>, String> {
    pick(app, "Проєкт AeroTunnel", &["aero"], None).await
}

/// Діалог збереження `.aero`.
#[tauri::command]
pub async fn pick_project_save(
    app: AppHandle,
    default_name: Option<String>,
) -> Result<Option<String>, String> {
    let name = default_name.unwrap_or_else(|| "project.aero".to_owned());
    pick(app, "Проєкт AeroTunnel", &["aero"], Some(name)).await
}

async fn pick(
    app: AppHandle,
    label: &'static str,
    ext: &'static [&'static str],
    save_name: Option<String>,
) -> Result<Option<String>, String> {
    blocking(move || {
        let b = app.dialog().file().add_filter(label, ext);
        let picked = match save_name {
            Some(n) => b.set_file_name(n).blocking_save_file(),
            None => b.blocking_pick_file(),
        };
        picked
            .map(|p| {
                p.into_path()
                    .map(|p| p.to_string_lossy().into_owned())
                    .map_err(|e| e.to_string())
            })
            .transpose()
    })
    .await
}

/// Зберігає `.aero`. `embedGeometry` — вбудувати байти моделі (base64); інакше лише шлях.
/// Повертає фактичний шлях (з розширенням `.aero`).
#[tauri::command]
pub async fn save_project(
    store: State<'_, GeometryStore>,
    path: String,
    case: Value,
    embed_geometry: Option<bool>,
) -> Result<String, String> {
    let geometry = store.0.lock().map_err(lock_err)?.clone();
    blocking(move || {
        let file = project::build_file(case, geometry.as_ref(), embed_geometry.unwrap_or(false));
        let path = project::with_extension(&path);
        project::write_file(&path, &file)?;
        Ok(path)
    })
    .await
}

/// Відкриває `.aero`; модель (вбудована або за шляхом) одразу стає активною.
#[tauri::command]
pub async fn open_project(
    store: State<'_, GeometryStore>,
    path: String,
) -> Result<OpenedProject, String> {
    let (opened, loaded) = blocking(move || {
        let file = project::read_file(&path)?;
        let mut loaded = None;
        let mut info = None;
        let mut warning = None;
        let mut meta = None;
        if let Some(g) = &file.geometry {
            meta = Some(GeometryMeta {
                name: g.name.clone(),
                format: g.format.clone(),
                z_up: g.z_up,
                embedded: g.data_base64.is_some(),
                path: g.path.clone(),
            });
            let (res, w) = project::restore_geometry(g);
            warning = w;
            if let Some((l, i)) = res {
                loaded = Some(l);
                info = Some(i);
            }
        }
        Ok((
            OpenedProject {
                version: file.version,
                case: file.case,
                geometry: meta,
                geometry_info: info,
                geometry_warning: warning,
            },
            loaded,
        ))
    })
    .await?;
    if let Some(l) = loaded {
        store_geometry(&store, l)?;
    }
    Ok(opened)
}

/// Забирає deep link, що запустив застосунок (холодний старт), якщо фронт ще не слухав подію.
#[tauri::command]
pub fn take_pending_deeplink(
    pending: State<'_, PendingDeepLink>,
) -> Result<Option<DeepLinkPayload>, String> {
    Ok(pending.0.lock().map_err(lock_err)?.take())
}
