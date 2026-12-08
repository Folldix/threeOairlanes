//! `wasm-bindgen` обгортка LBM-ядра (D3Q19) і геометрії для запуску у Web Worker.
//!
//! # JS API
//!
//! ## Клас `Solver`
//!
//! * `static async init(config: SolverConfig, obstacleMask?: Uint8Array): Promise<Solver>`
//!   — `obstacleMask`: `nx*ny*nz` байт, `i = x + nx*(y + ny*z)`, 1 = тверде. Альтернатива —
//!   `config.sphere = {cx, cy, cz, r}` (комірки). Розмір сітки валідується ДО алокації маски.
//! * `step(n: number): void` — не чекає GPU; читання сил раз на `forceReadbackInterval` кроків.
//!   Без backpressure: для циклу у воркері використовуйте `stepAsync`.
//! * `async stepAsync(n: number, maxInFlight?: number): Promise<void>` — backpressure: якщо в
//!   черзі GPU уже `maxInFlight` (типово 2, мін. 1) незавершених порцій, спершу чекає
//!   (`queue.onSubmittedWorkDone`), потім відправляє `n` кроків і повертається одразу
//!   (не чекаючи власної порції). Типовий цикл воркера: `while (running) { await
//!   solver.stepAsync(8); const s = solver.stats(); if (s) postMessage(s); }`.
//! * `async waitIdle(): Promise<void>` — чекає завершення всієї відправленої роботи GPU.
//! * `inFlight(): number` — кількість відправлених, але не завершених порцій.
//! * `stats(): Stats | undefined` — неблокуюче: `step, cd, cl, cs, fx, fy, fz, mlups, reCell,
//!   trtRisk, trtRiskCells`. `reCell = |u_in|/ν`; `trtRisk` — `reCell > 7` або на GPU знайдено
//!   комірки з локальним `|u|/ν > 7`.
//! * `warnings(): string[]` — нефатальні попередження конфігурації (напр. `Re_cell > 7`);
//!   `reCell(): number` — коміркове число Рейнольдса за поточною швидкістю входу.
//! * `async slice({axis: "xy"|"xz"|"yz", index: number, field: "speed"|"ux"|"uy"|"uz"|"cp"|"vorticity"|"vorticityN"})
//!   : Promise<Float32Array | Uint16Array>` — `Uint16Array` (сирі біти IEEE half), якщо
//!   `sliceFormat: "f16"`. Розмір `sliceDims(axis)`, індекс `ox + w*oy`.
//! * `advectParticles(steps: number): void`, `async particles(maxCount?: number): Promise<Float32Array>`
//!   — `[x, y, z, age]` на частинку (stride 4, комірки, вік у кроках).
//! * `setInletVelocity(u)`, `setAngles(alphaDeg, betaDeg)`, `reset()`, `stepCount()`,
//!   `dims(): Uint32Array [nx,ny,nz]`, `sliceDims(axis): Uint32Array [w,h]`,
//!   `angles(): Float32Array [alpha,beta]`, `memoryBytes(): number`.
//!
//! ## Геометрія (без сервера)
//!
//! * `parseGeometry(bytes: Uint8Array, format?: "stl"|"obj"|"glb"): Geometry` (без `format` —
//!   автовизначення);
//! * `Geometry.geometryInfo(alphaDeg?, betaDeg?): GeometryInfo` — `triangles, aabb{min,max},
//!   size, length (L), frontalArea (A), volume, closed, openEdges, nonManifoldEdges,
//!   orientationConflicts, degenerateTriangles` (одиниці моделі);
//! * `Geometry.zUpToYUp()`, `Geometry.place(lengthCells, cx, cy, cz): number` (масштаб),
//!   `Geometry.rotateForAngles(alphaDeg, betaDeg)` (поворот моделі, еквівалентний кутам потоку),
//!   `Geometry.voxelize(nx, ny, nz): Uint8Array` (маска для `Solver.init`),
//!   `Geometry.triangleCount()`, `Geometry.positions(): Float32Array` (вершини, 9 float на трикутник).
//!
//! Помилки — `Error` з повідомленням `[Kind] текст`; `Kind` — один із
//! `AdapterUnavailable | DeviceRequest | DeviceLost | Gpu | OutOfMemory | InvalidConfig |
//! NonFinite | Diverged | Readback | Config` (солвер) та
//! `Stl | Obj | Glb | LimitExceeded | UnsupportedFormat | EmptyMesh | NonFiniteVertex | Degenerate | InvalidGrid |
//! GridTooLarge` (геометрія).
//!
//! Методи з `&mut self` (особливо async) не можна викликати конкурентно: серіалізуйте
//! виклики у воркері.

use aerotunnel_geometry::{
    GeometryError, GeometryFormat, GridSpec, PlaceSpec, TriMesh, analyze_angles, parse_geometry,
    place_in_grid, rotate_model_for_angles, voxelize,
};
use aerotunnel_solver_core::sim3d::max_cells_for_device;
use aerotunnel_solver_core::{
    Collision, Config3D, GpuContext, Simulation3D, SliceAxis, SliceData, SliceField, SliceFormat,
    SliceRequest, SolverError, WallBoundary,
};
use js_sys::{Float32Array, Uint8Array, Uint16Array, Uint32Array};
use serde::{Deserialize, Serialize};
use wasm_bindgen::prelude::*;

/// Сфера-шорткат для конфігурації (координати в комірках).
#[derive(Deserialize)]
struct SphereCfg {
    cx: f32,
    cy: f32,
    cz: f32,
    r: f32,
}

/// Конфігурація з JS (camelCase).
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct JsConfig {
    nx: u32,
    ny: u32,
    nz: u32,
    nu_lattice: Option<f32>,
    u_inlet: Option<f32>,
    angle_of_attack_deg: Option<f32>,
    sideslip_deg: Option<f32>,
    /// "freeSlip" (типово) | "noSlip" | "periodic" | "freestream" (для обох осей y та z)
    wall_boundary: Option<String>,
    /// Перевизначення для стінок y (той самий набір значень); без нього = `wallBoundary`.
    wall_boundary_y: Option<String>,
    /// Перевизначення для стінок z; без нього = `wallBoundary`.
    wall_boundary_z: Option<String>,
    char_length_cells: Option<f32>,
    ref_area_cells: Option<f32>,
    force_readback_interval: Option<u32>,
    slice_stride: Option<u32>,
    /// "f32" (типово) | "f16"
    slice_format: Option<String>,
    particle_count: Option<u32>,
    particle_lifetime_steps: Option<u32>,
    /// "trt" (типово) | "bgk"
    collision: Option<String>,
    /// 3D-текстури макрополів (корисно лише для споживачів на тому ж пристрої).
    macro_textures: Option<bool>,
    sphere: Option<SphereCfg>,
}

fn js_err(kind: &str, msg: impl std::fmt::Display) -> JsError {
    JsError::new(&format!("[{kind}] {msg}"))
}

fn solver_err(e: SolverError) -> JsError {
    js_err(e.kind(), &e)
}

fn geom_err(e: GeometryError) -> JsError {
    js_err(e.kind(), &e)
}

/// Скалярна статистика (без великих масивів). `cd/cl/cs` — у вітрових осях, `fx/fy/fz` — в
/// осях труби (x — потік, y — вертикаль, z — розмах), решіткові одиниці.
#[wasm_bindgen]
pub struct Stats {
    /// Крок, на якому знято сили.
    pub step: f64,
    pub cd: f32,
    pub cl: f32,
    pub cs: f32,
    pub fx: f32,
    pub fy: f32,
    pub fz: f32,
    pub mlups: f32,
    /// Коміркове число Рейнольдса `|u_in|/ν` (поріг ризику TRT = 7).
    #[wasm_bindgen(js_name = reCell)]
    pub re_cell: f32,
    /// `reCell > 7` або знайдено комірки з локальним `|u|/ν > 7`.
    #[wasm_bindgen(js_name = trtRisk)]
    pub trt_risk: bool,
    /// Кількість рідких комірок із локальним `|u|/ν > 7` (рахується на GPU).
    #[wasm_bindgen(js_name = trtRiskCells)]
    pub trt_risk_cells: u32,
}

/// LBM-розв'язувач D3Q19 на WebGPU.
#[wasm_bindgen]
pub struct Solver {
    sim: Simulation3D,
}

fn parse_wall(s: Option<&str>, name: &str) -> Result<Option<WallBoundary>, JsError> {
    Ok(match s {
        None => None,
        Some("freeSlip") => Some(WallBoundary::FreeSlip),
        Some("noSlip") => Some(WallBoundary::NoSlip),
        Some("periodic") => Some(WallBoundary::Periodic),
        Some("freestream") => Some(WallBoundary::Freestream),
        Some(o) => return Err(js_err("Config", format!("{name}: {o}"))),
    })
}

fn parse_axis(s: &str) -> Result<SliceAxis, JsError> {
    SliceAxis::parse(s).map_err(solver_err)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct JsSliceReq {
    axis: String,
    index: u32,
    field: String,
}

fn sphere_mask(nx: usize, ny: usize, nz: usize, s: &SphereCfg) -> Vec<u8> {
    let mut m = vec![0u8; nx * ny * nz];
    let r2 = s.r * s.r;
    for z in 0..nz {
        for y in 0..ny {
            for x in 0..nx {
                let (dx, dy, dz) = (
                    x as f32 + 0.5 - s.cx,
                    y as f32 + 0.5 - s.cy,
                    z as f32 + 0.5 - s.cz,
                );
                if dx * dx + dy * dy + dz * dz <= r2 {
                    m[x + nx * (y + ny * z)] = 1;
                }
            }
        }
    }
    m
}

#[wasm_bindgen]
impl Solver {
    /// Створює WebGPU-пристрій і симуляцію.
    #[wasm_bindgen(js_name = init)]
    pub async fn init(
        config: JsValue,
        obstacle_mask: Option<Uint8Array>,
    ) -> Result<Solver, JsError> {
        let c: JsConfig =
            serde_wasm_bindgen::from_value(config).map_err(|e| js_err("Config", e))?;
        // 1) Розмір — checked_mul, без алокацій.
        let n = Config3D::cells(c.nx, c.ny, c.nz)
            .ok_or_else(|| js_err("InvalidConfig", "розмір сітки переповнює u64"))?;
        // 2) Пристрій та його ліміти, потім валідація розміру ДО маски.
        let ctx = GpuContext::new().await.map_err(solver_err)?;
        let max_cells = max_cells_for_device(&ctx.device.limits());
        Config3D::validate_dims_only(c.nx, c.ny, c.nz, max_cells).map_err(solver_err)?;
        let n_usize = usize::try_from(n).map_err(|_| js_err("OutOfMemory", "сітка завелика"))?;
        // 3) Маска.
        let mask = match (obstacle_mask, &c.sphere) {
            (Some(m), _) => {
                if m.length() as usize != n_usize {
                    return Err(js_err(
                        "InvalidConfig",
                        format!("obstacleMask має {} байт, очікувано {n}", m.length()),
                    ));
                }
                m.to_vec()
            }
            (None, Some(s)) => sphere_mask(c.nx as usize, c.ny as usize, c.nz as usize, s),
            (None, None) => vec![0u8; n_usize],
        };
        let mut cfg = Config3D::new(c.nx, c.ny, c.nz, mask);
        if let Some(v) = c.nu_lattice {
            cfg.nu_lattice = v;
        }
        if let Some(v) = c.u_inlet {
            cfg.u_inlet_lattice = v;
        }
        if let Some(v) = c.angle_of_attack_deg {
            cfg.angle_of_attack_deg = v;
        }
        if let Some(v) = c.sideslip_deg {
            cfg.sideslip_deg = v;
        }
        if let Some(v) = c.char_length_cells {
            cfg.char_length_cells = v;
        } else if let Some(s) = &c.sphere {
            cfg.char_length_cells = 2.0 * s.r;
        }
        if let Some(v) = c.ref_area_cells {
            cfg.ref_area_cells = v;
        } else if let Some(s) = &c.sphere {
            cfg.ref_area_cells = std::f32::consts::PI * s.r * s.r;
        }
        if let Some(v) = c.force_readback_interval {
            cfg.force_readback_interval = v;
        }
        if let Some(v) = c.slice_stride {
            cfg.slice_stride = v;
        }
        if let Some(v) = c.particle_count {
            cfg.particle_count = v;
        }
        if let Some(v) = c.particle_lifetime_steps {
            cfg.particle_lifetime_steps = v;
        }
        if let Some(v) = c.macro_textures {
            cfg.macro_textures = v;
        }
        cfg.collision = match c.collision.as_deref() {
            None | Some("trt") => Collision::Trt,
            Some("bgk") => Collision::Bgk,
            Some(o) => return Err(js_err("Config", format!("collision: {o}"))),
        };
        cfg.wall_boundary = parse_wall(c.wall_boundary.as_deref(), "wallBoundary")?
            .unwrap_or(WallBoundary::FreeSlip);
        cfg.wall_boundary_y = parse_wall(c.wall_boundary_y.as_deref(), "wallBoundaryY")?;
        cfg.wall_boundary_z = parse_wall(c.wall_boundary_z.as_deref(), "wallBoundaryZ")?;
        cfg.slice_format = match c.slice_format.as_deref() {
            None | Some("f32") => SliceFormat::F32,
            Some("f16") => SliceFormat::F16,
            Some(o) => return Err(js_err("Config", format!("sliceFormat: {o}"))),
        };
        let sim = Simulation3D::new(ctx.device, ctx.queue, cfg)
            .await
            .map_err(solver_err)?;
        Ok(Solver { sim })
    }

    /// Виконує `n` кроків (не чекає GPU).
    pub fn step(&mut self, n: u32) -> Result<(), JsError> {
        self.sim.step(n).map_err(solver_err)
    }

    /// Нова статистика або `undefined`, якщо читання ще не готове.
    pub fn stats(&mut self) -> Result<Option<Stats>, JsError> {
        Ok(self.sim.poll_stats().map_err(solver_err)?.map(|s| Stats {
            step: s.step as f64,
            cd: s.cd,
            cl: s.cl,
            cs: s.cs,
            fx: s.fx,
            fy: s.fy,
            fz: s.fz,
            mlups: s.mlups,
            re_cell: s.re_cell,
            trt_risk: s.trt_risk,
            trt_risk_cells: s.trt_risk_cells,
        }))
    }

    /// Backpressure-версія `step`: чекає, якщо в черзі GPU уже `maxInFlight` (типово 2)
    /// незавершених порцій; відправляє `n` кроків і повертається, не чекаючи власної порції.
    #[wasm_bindgen(js_name = stepAsync)]
    pub async fn step_async(&mut self, n: u32, max_in_flight: Option<u32>) -> Result<(), JsError> {
        self.sim
            .step_bounded(n, max_in_flight.unwrap_or(2))
            .await
            .map_err(solver_err)
    }

    /// Чекає завершення всієї відправленої роботи GPU.
    #[wasm_bindgen(js_name = waitIdle)]
    pub async fn wait_idle(&self) -> Result<(), JsError> {
        self.sim.wait_idle().await.map_err(solver_err)
    }

    /// Кількість відправлених, але ще не завершених порцій кроків.
    #[wasm_bindgen(js_name = inFlight)]
    pub fn in_flight(&self) -> u32 {
        self.sim.in_flight()
    }

    /// Нефатальні попередження конфігурації (напр. `Re_cell > 7`), `string[]`.
    pub fn warnings(&self) -> Vec<String> {
        self.sim.config().validate_warnings()
    }

    /// Коміркове число Рейнольдса за поточною швидкістю входу.
    #[wasm_bindgen(js_name = reCell)]
    pub fn re_cell(&self) -> f32 {
        self.sim.config().cell_reynolds()
    }

    /// 2D-зріз; див. опис модуля. Повертає `Float32Array` або `Uint16Array` (f16-біти).
    pub async fn slice(&mut self, request: JsValue) -> Result<JsValue, JsError> {
        let r: JsSliceReq =
            serde_wasm_bindgen::from_value(request).map_err(|e| js_err("Config", e))?;
        let req = SliceRequest {
            axis: parse_axis(&r.axis)?,
            index: r.index,
            field: SliceField::parse(&r.field).map_err(solver_err)?,
        };
        let data = self.sim.read_slice(req).await.map_err(solver_err)?;
        Ok(match data {
            SliceData::F32(v) => Float32Array::from(v.as_slice()).into(),
            SliceData::F16(v) => Uint16Array::from(v.as_slice()).into(),
        })
    }

    /// Адвекція трасерів на `steps` кроків решітки вперед (на GPU).
    #[wasm_bindgen(js_name = advectParticles)]
    pub fn advect_particles(&mut self, steps: f32) -> Result<(), JsError> {
        self.sim.advect_particles(steps).map_err(solver_err)
    }

    /// Позиції трасерів: `Float32Array` `[x, y, z, age]` × `min(maxCount, particleCount)`.
    pub async fn particles(&mut self, max_count: Option<u32>) -> Result<Float32Array, JsError> {
        let v = self
            .sim
            .read_particles(max_count.unwrap_or(u32::MAX))
            .await
            .map_err(solver_err)?;
        Ok(Float32Array::from(v.as_slice()))
    }

    #[wasm_bindgen(js_name = setInletVelocity)]
    pub fn set_inlet_velocity(&mut self, u: f32) -> Result<(), JsError> {
        self.sim.set_inlet_velocity(u).map_err(solver_err)
    }

    /// Кути атаки/ковзання (градуси) на льоту: обертається вектор швидкості на вході.
    #[wasm_bindgen(js_name = setAngles)]
    pub fn set_angles(&mut self, alpha_deg: f32, beta_deg: f32) -> Result<(), JsError> {
        self.sim.set_angles(alpha_deg, beta_deg).map_err(solver_err)
    }

    pub fn reset(&mut self) {
        self.sim.reset();
    }

    /// `[nx, ny, nz]`.
    pub fn dims(&self) -> Uint32Array {
        let (a, b, c) = self.sim.dims();
        Uint32Array::from(&[a, b, c][..])
    }

    /// `[w, h]` зрізу для площини `"xy" | "xz" | "yz"`.
    #[wasm_bindgen(js_name = sliceDims)]
    pub fn slice_dims(&self, axis: &str) -> Result<Uint32Array, JsError> {
        let (w, h) = self.sim.slice_dims(parse_axis(axis)?);
        Ok(Uint32Array::from(&[w, h][..]))
    }

    /// `[alphaDeg, betaDeg]`.
    pub fn angles(&self) -> Float32Array {
        let (a, b) = self.sim.angles();
        Float32Array::from(&[a, b][..])
    }

    #[wasm_bindgen(js_name = stepCount)]
    pub fn step_count(&self) -> f64 {
        self.sim.step_count() as f64
    }

    /// Виділено відеопам'яті, байт.
    #[wasm_bindgen(js_name = memoryBytes)]
    pub fn memory_bytes(&self) -> f64 {
        self.sim.allocated_bytes() as f64
    }
}

// ----------------------------------------------------------------- геометрія

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AabbDto {
    min: [f32; 3],
    max: [f32; 3],
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct GeometryInfoDto {
    triangles: usize,
    aabb: AabbDto,
    size: [f32; 3],
    /// Характерна довжина вздовж потоку `L` (одиниці моделі).
    length: f32,
    /// Фронтальна площа `A` (одиниці моделі²).
    frontal_area: f32,
    volume: f64,
    closed: bool,
    open_edges: usize,
    non_manifold_edges: usize,
    orientation_conflicts: usize,
    degenerate_triangles: usize,
}

/// Розпарсена геометрія (трикутна сітка у пам'яті WASM).
#[wasm_bindgen]
pub struct Geometry {
    mesh: TriMesh,
}

/// Парсить STL/OBJ/GLB. `format` — `"stl" | "obj" | "glb"`; без нього — автовизначення.
#[wasm_bindgen(js_name = parseGeometry)]
pub fn parse_geometry_js(bytes: &[u8], format: Option<String>) -> Result<Geometry, JsError> {
    let fmt = match format.as_deref() {
        Some(f) => GeometryFormat::from_name(f).map_err(geom_err)?,
        None => GeometryFormat::detect(bytes),
    };
    let mesh = parse_geometry(bytes, fmt).map_err(geom_err)?;
    Ok(Geometry { mesh })
}

#[wasm_bindgen]
impl Geometry {
    #[wasm_bindgen(js_name = triangleCount)]
    pub fn triangle_count(&self) -> u32 {
        self.mesh.triangle_count() as u32
    }

    /// Позиції вершин у поточному стані (після `zUpToYUp`/`place`): `Float32Array` довжини
    /// `9 * triangleCount()`, трикутники без індексації `[x0,y0,z0, x1,y1,z1, x2,y2,z2, ...]`.
    /// Для відображення: воркер віддає масив main-потоку як Transferable (без другого парсингу).
    pub fn positions(&self) -> Float32Array {
        let flat: Vec<f32> = self.mesh.vertices.iter().flatten().copied().collect();
        Float32Array::from(flat.as_slice())
    }

    /// Z-up (CAD) -> Y-up: `(x, y, z) -> (x, z, -y)`.
    #[wasm_bindgen(js_name = zUpToYUp)]
    pub fn z_up_to_y_up(&mut self) {
        self.mesh.z_up_to_y_up();
    }

    /// Масштабує так, що довжина моделі вздовж `x` = `lengthCells`, центр AABB -> `(cx,cy,cz)`
    /// (комірки). Повертає масштаб.
    pub fn place(
        &mut self,
        length_cells: f32,
        cx: f32,
        cy: f32,
        cz: f32,
    ) -> Result<f32, JsError> {
        place_in_grid(
            &mut self.mesh,
            &PlaceSpec {
                length_cells,
                center_cells: [cx, cy, cz],
            },
        )
        .map_err(geom_err)
    }

    /// Обертає саму модель, еквівалентно кутам потоку (див. `geometry::transform`).
    #[wasm_bindgen(js_name = rotateForAngles)]
    pub fn rotate_for_angles(&mut self, alpha_deg: f32, beta_deg: f32) -> Result<(), JsError> {
        rotate_model_for_angles(&mut self.mesh, alpha_deg, beta_deg, None).map_err(geom_err)
    }

    /// `L`, `A`, AABB, замкненість, відкриті ребра, об'єм. `alphaDeg/betaDeg` — кути потоку
    /// (типово 0): `L` і `A` рахуються відносно напряму потоку.
    #[wasm_bindgen(js_name = geometryInfo)]
    pub fn geometry_info(
        &self,
        alpha_deg: Option<f32>,
        beta_deg: Option<f32>,
    ) -> Result<JsValue, JsError> {
        let i = analyze_angles(&self.mesh, alpha_deg.unwrap_or(0.0), beta_deg.unwrap_or(0.0))
            .map_err(geom_err)?;
        let dto = GeometryInfoDto {
            triangles: i.triangles,
            aabb: AabbDto {
                min: i.aabb.min,
                max: i.aabb.max,
            },
            size: i.aabb.size(),
            length: i.length,
            frontal_area: i.frontal_area,
            volume: i.volume,
            closed: i.topology.closed,
            open_edges: i.topology.open_edges,
            non_manifold_edges: i.topology.non_manifold_edges,
            orientation_conflicts: i.topology.orientation_conflicts,
            degenerate_triangles: i.topology.degenerate_triangles,
        };
        serde_wasm_bindgen::to_value(&dto).map_err(|e| js_err("Config", e))
    }

    /// Вокселізація на сітку `nx*ny*nz` (початок у 0, комірка = 1) -> маска `Uint8Array`
    /// (`x + nx*(y + ny*z)`, 1 = тверде). Розмір валідується до алокації.
    pub fn voxelize(&self, nx: u32, ny: u32, nz: u32) -> Result<Uint8Array, JsError> {
        let g = voxelize(
            &self.mesh,
            &GridSpec::unit(nx as usize, ny as usize, nz as usize),
        )
        .map_err(geom_err)?;
        Ok(Uint8Array::from(g.data()))
    }
}
