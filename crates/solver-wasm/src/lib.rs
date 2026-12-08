//! `wasm-bindgen` обгортка LBM-ядра для запуску у Web Worker.
//!
//! JS API (клас `Solver`):
//!
//! * `static async init(config: object, obstacleMask?: Uint8Array): Promise<Solver>`
//! * `step(n: number): void`
//! * `stats(): Stats | undefined` — неблокуюче; скаляри `step, cd, cl, fx, fy, mlups`
//! * `async velocitySlice(): Promise<Float32Array>` — бінарний зріз (interleaved ux,uy)
//! * `setInletVelocity(u: number): void`, `reset(): void`
//! * `dims(): Uint32Array [nx, ny, nz]`, `sliceDims(): Uint32Array [w, h]`
//! * `stepCount(): number`
//!
//! Помилки — `Error` з повідомленням `[Kind] текст`, де `Kind` — один із
//! `AdapterUnavailable | DeviceRequest | DeviceLost | Gpu | InvalidConfig |
//! NonFinite | Diverged | Readback | Config`.
//!
//! Методи з `&mut self` (особливо async `velocitySlice`) не можна викликати
//! конкурентно: серіалізуйте виклики у воркері.

use aerotunnel_geometry::cylinder::cylinder_mask_2d;
use aerotunnel_solver_core::{
    Collision, GpuContext, Simulation, SimulationConfig, SolverError, YBoundary,
};
use js_sys::{Float32Array, Uint8Array, Uint32Array};
use serde::Deserialize;
use wasm_bindgen::prelude::*;

/// Циліндр-шорткат для конфігурації (координати в комірках).
#[derive(Deserialize)]
struct CylinderCfg {
    cx: f32,
    cy: f32,
    r: f32,
}

/// Конфігурація з JS (camelCase). Якщо `obstacleMask` не передано окремо, береться
/// `cylinder`, інакше перешкоди немає.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct JsConfig {
    nx: u32,
    ny: u32,
    nu_lattice: Option<f32>,
    u_inlet: Option<f32>,
    char_length_cells: Option<f32>,
    force_readback_interval: Option<u32>,
    /// "trt" (типово) | "bgk"
    collision: Option<String>,
    /// "periodic" (типово) | "freeSlip"
    y_boundary: Option<String>,
    slice_stride: Option<u32>,
    cylinder: Option<CylinderCfg>,
}

fn js_err(kind: &str, msg: impl std::fmt::Display) -> JsError {
    JsError::new(&format!("[{kind}] {msg}"))
}

fn solver_err(e: SolverError) -> JsError {
    js_err(e.kind(), &e)
}

/// Скалярна статистика (без великих масивів).
#[wasm_bindgen]
pub struct Stats {
    /// Крок, на якому знято сили.
    pub step: f64,
    pub cd: f32,
    pub cl: f32,
    pub fx: f32,
    pub fy: f32,
    pub mlups: f32,
}

/// LBM-розв'язувач (D2Q9) на WebGPU.
#[wasm_bindgen]
pub struct Solver {
    sim: Simulation,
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
        let (nx, ny) = (c.nx as usize, c.ny as usize);
        let mask = match (obstacle_mask, &c.cylinder) {
            (Some(m), _) => m.to_vec(),
            (None, Some(cy)) => cylinder_mask_2d(nx, ny, cy.cx, cy.cy, cy.r).into_data(),
            (None, None) => vec![0u8; nx * ny],
        };
        let mut cfg = SimulationConfig::new(c.nx, c.ny, mask);
        if let Some(v) = c.nu_lattice {
            cfg.nu_lattice = v;
        }
        if let Some(v) = c.u_inlet {
            cfg.u_inlet_lattice = v;
        }
        if let Some(v) = c.char_length_cells {
            cfg.char_length_cells = v;
        } else if let Some(cy) = &c.cylinder {
            cfg.char_length_cells = 2.0 * cy.r;
        }
        if let Some(v) = c.force_readback_interval {
            cfg.force_readback_interval = v;
        }
        if let Some(v) = c.slice_stride {
            cfg.slice_stride = v;
        }
        cfg.collision = match c.collision.as_deref() {
            None | Some("trt") => Collision::Trt,
            Some("bgk") => Collision::Bgk,
            Some(o) => return Err(js_err("Config", format!("collision: {o}"))),
        };
        cfg.y_boundary = match c.y_boundary.as_deref() {
            None | Some("periodic") => YBoundary::Periodic,
            Some("freeSlip") => YBoundary::FreeSlip,
            Some(o) => return Err(js_err("Config", format!("yBoundary: {o}"))),
        };
        let ctx = GpuContext::new().await.map_err(solver_err)?;
        let sim = Simulation::new(ctx.device, ctx.queue, cfg)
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
            fx: s.fx,
            fy: s.fy,
            mlups: s.mlups,
        }))
    }

    /// Зріз швидкості: `Float32Array` довжиною `sliceW*sliceH*2`, interleaved
    /// `(ux, uy)` у решіткових одиницях, індекс `2*(ox + sliceW*oy)`.
    #[wasm_bindgen(js_name = velocitySlice)]
    pub async fn velocity_slice(&mut self) -> Result<Float32Array, JsError> {
        let v = self.sim.read_velocity_slice().await.map_err(solver_err)?;
        Ok(Float32Array::from(v.as_slice()))
    }

    #[wasm_bindgen(js_name = setInletVelocity)]
    pub fn set_inlet_velocity(&mut self, u: f32) -> Result<(), JsError> {
        self.sim.set_inlet_velocity(u).map_err(solver_err)
    }

    pub fn reset(&mut self) {
        self.sim.reset();
    }

    /// `[nx, ny, nz]`.
    pub fn dims(&self) -> Uint32Array {
        let (a, b, c) = self.sim.dims();
        Uint32Array::from(&[a, b, c][..])
    }

    /// `[sliceW, sliceH]`.
    #[wasm_bindgen(js_name = sliceDims)]
    pub fn slice_dims(&self) -> Uint32Array {
        let (a, b) = self.sim.slice_dims();
        Uint32Array::from(&[a, b][..])
    }

    #[wasm_bindgen(js_name = stepCount)]
    pub fn step_count(&self) -> f64 {
        self.sim.step_count() as f64
    }
}
