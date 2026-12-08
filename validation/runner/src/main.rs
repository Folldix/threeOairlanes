//! Запуск еталонних кейсів валідації на LBM-ядрі (`aerotunnel-solver-core`, wgpu).
//!
//! ```text
//! validation-runner run <cases/x.json> [--out results/x.json] [--only run_id,run_id]
//! validation-runner gen-stl <out_dir>
//! ```
//!
//! Вихід — JSON: для кожного прогону tail-середні Cd/Cl/Cs, розкид, MLUPS, помилка
//! (`NonFinite`/`Diverged`) та проріджена історія сил. Код виходу 0, навіть якщо окремий
//! прогін розійшовся (це результат валідації, а не збій раннера); 2 — немає GPU.
mod shapes;

use aerotunnel_geometry::{
    GridSpec, PlaceSpec, TriMesh, analyze, place_in_grid, rotate_model_for_angles, stl, voxelize,
};
use aerotunnel_solver_core::{
    Config3D, GpuContext, Simulation3D, SolverError, Stats3D, WallBoundary,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::error::Error;
use std::time::{Duration, Instant};

type BoxErr = Box<dyn Error>;

#[derive(Debug, Deserialize)]
struct CaseFile {
    case: String,
    runs: Vec<RunSpec>,
}

#[derive(Debug, Clone, Deserialize)]
struct RunSpec {
    id: String,
    /// "sphere" | "naca0012" | "ahmed"
    geometry: String,
    re: f32,
    /// Характерна довжина L у комірках (D сфери / хорда / довжина тіла).
    length_cells: f32,
    #[serde(default = "default_u")]
    u_lat: f32,
    grid: [u32; 3],
    /// Центр AABB моделі, комірки.
    center: [f32; 3],
    #[serde(default)]
    alpha_deg: f32,
    #[serde(default)]
    slant_deg: f32,
    /// "free_slip" | "freestream" | "no_slip"
    #[serde(default = "default_wall")]
    wall: String,
    steps: u32,
    #[serde(default = "default_k")]
    readback: u32,
    /// Лінійний розгін швидкості входу від 0 до `u_lat` за стільки кроків (0 = імпульсний старт).
    /// Імпульсний старт при малому τ породжує ударну хвилю, що валить розв'язок (NonFinite).
    #[serde(default)]
    ramp_steps: u32,
    /// Частка кінця історії для усереднення.
    #[serde(default = "default_tail")]
    tail_fraction: f32,
}

fn default_u() -> f32 {
    0.05
}
fn default_wall() -> String {
    "free_slip".into()
}
fn default_k() -> u32 {
    250
}
fn default_tail() -> f32 {
    0.4
}

#[derive(Debug, Serialize)]
struct Sample {
    step: u64,
    cd: f32,
    cl: f32,
    cs: f32,
}

fn mean_std(v: &[f32]) -> (f64, f64) {
    if v.is_empty() {
        return (f64::NAN, f64::NAN);
    }
    let n = v.len() as f64;
    let m = v.iter().map(|&x| f64::from(x)).sum::<f64>() / n;
    let var = v.iter().map(|&x| (f64::from(x) - m).powi(2)).sum::<f64>() / n;
    (m, var.sqrt())
}

/// Побудова маски та опорної площі. Повертає (маска, A_ref у комірках²).
/// Повертає (маска, A_ref, кількість твердих комірок, фронтальна площа для блокування).
fn build_mask(spec: &RunSpec) -> Result<(Vec<u8>, f32, f32, f32), BoxErr> {
    let [nx, ny, nz] = spec.grid;
    let mut mesh: TriMesh = match spec.geometry.as_str() {
        "sphere" => {
            let r = spec.length_cells / 2.0;
            aerotunnel_geometry::primitives::sphere_mesh([0.0; 3], r, 64, 96)
        }
        // Квазі-2D: крило на всю ширину домену (z ∈ [-1, nz+1] у одиницях хорди масштабується нижче).
        "naca0012" => {
            let span = (nz as f32 + 2.0) / spec.length_cells;
            shapes::naca0012(-1.0 / spec.length_cells, span - 1.0 / spec.length_cells)
        }
        "ahmed" => shapes::ahmed(spec.slant_deg, 0.0, 389.0),
        g => return Err(format!("невідома геометрія: {g}").into()),
    };
    let scale = place_in_grid(
        &mut mesh,
        &PlaceSpec {
            length_cells: spec.length_cells,
            center_cells: spec.center,
        },
    )?;
    let _ = scale;
    // Кут атаки профілю задається поворотом моделі навколо чверті хорди (потік лишається вздовж +x):
    // `Freestream`-стінки дають паразитний опір на торцях крила, що впирається в бічні стінки
    // (див. validation/README.md, «Знайдені проблеми»), тому для квазі-2D крила використовуємо free-slip.
    if spec.geometry == "naca0012" && spec.alpha_deg != 0.0 {
        let pivot = [
            spec.center[0] - spec.length_cells / 4.0,
            spec.center[1],
            spec.center[2],
        ];
        rotate_model_for_angles(&mut mesh, spec.alpha_deg, 0.0, Some(pivot))?;
    }
    // Фронтальна площа/планформа. NACA: A = хорда * розмах (планформа), інакше проєкція на ⟂ потоку.
    let frontal = analyze(&mesh, [1.0, 0.0, 0.0])?.frontal_area;
    let a_ref = if spec.geometry == "naca0012" {
        spec.length_cells * nz as f32
    } else {
        frontal
    };
    let grid = voxelize(&mesh, &GridSpec::unit(nx as usize, ny as usize, nz as usize))?;
    let solid = grid.count_solid() as f32;
    Ok((grid.into_data(), a_ref, solid, frontal))
}

fn run_one(ctx: &GpuContext, spec: &RunSpec) -> Result<Value, BoxErr> {
    let [nx, ny, nz] = spec.grid;
    let (mask, a_ref, solid, frontal) = build_mask(spec)?;
    let mut cfg = Config3D::new(nx, ny, nz, mask);
    cfg.u_inlet_lattice = spec.u_lat;
    cfg.nu_lattice = spec.u_lat * spec.length_cells / spec.re;
    cfg.char_length_cells = spec.length_cells;
    cfg.ref_area_cells = a_ref;
    cfg.force_readback_interval = spec.readback;
    // α для NACA реалізується поворотом геометрії (див. build_mask); для інших кейсів не використовується.
    cfg.wall_boundary = match spec.wall.as_str() {
        "free_slip" => WallBoundary::FreeSlip,
        "freestream" => WallBoundary::Freestream,
        "no_slip" => WallBoundary::NoSlip,
        w => return Err(format!("невідома умова на стінках: {w}").into()),
    };
    let tau = cfg.tau();
    let header = json!({
        "id": spec.id, "geometry": spec.geometry, "re": spec.re, "alpha_deg": spec.alpha_deg,
        "slant_deg": spec.slant_deg,
        "grid": spec.grid, "length_cells": spec.length_cells, "u_lat": spec.u_lat,
        "nu_lat": cfg.nu_lattice, "tau": tau, "ref_area_cells": a_ref, "solid_cells": solid,
        "blockage": frontal / (ny as f32 * nz as f32), "wall": spec.wall, "steps": spec.steps,
    });
    let mut sim = pollster::block_on(Simulation3D::new(ctx.device.clone(), ctx.queue.clone(), cfg))?;

    let started = Instant::now();
    let mut samples: Vec<Stats3D> = Vec::new();
    let mut error: Option<SolverError> = None;
    let mut done = 0u32;
    'outer: while done < spec.steps {
        let n = spec.readback.min(spec.steps - done);
        if spec.ramp_steps > 0 && done <= spec.ramp_steps {
            let f = (done as f32 / spec.ramp_steps as f32).clamp(0.02, 1.0);
            if let Err(e) = sim.set_inlet_velocity(spec.u_lat * f) {
                error = Some(e);
                break;
            }
        }
        if let Err(e) = sim.step(n) {
            error = Some(e);
            break;
        }
        done += n;
        let deadline = Instant::now() + Duration::from_secs(60);
        while Instant::now() < deadline {
            match sim.poll_stats() {
                Ok(Some(s)) => {
                    if !(s.cd.is_finite() && s.cl.is_finite() && s.cs.is_finite()) {
                        error = Some(SolverError::NonFinite { step: s.step, cells: 0 });
                        break 'outer;
                    }
                    samples.push(s);
                    break;
                }
                Ok(None) => std::thread::sleep(Duration::from_millis(1)),
                Err(e) => {
                    error = Some(e);
                    break 'outer;
                }
            }
        }
    }
    let wall_s = started.elapsed().as_secs_f64();
    let tail_n = ((samples.len() as f32 * spec.tail_fraction).ceil() as usize).clamp(1, samples.len().max(1));
    let tail = &samples[samples.len().saturating_sub(tail_n)..];
    let (cd, cd_sd) = mean_std(&tail.iter().map(|s| s.cd).collect::<Vec<_>>());
    let (cl, cl_sd) = mean_std(&tail.iter().map(|s| s.cl).collect::<Vec<_>>());
    let (cs, cs_sd) = mean_std(&tail.iter().map(|s| s.cs).collect::<Vec<_>>());
    // Дрейф: різниця середніх Cd у першій/другій половині хвоста (індикатор незбіжності).
    let half = tail.len() / 2;
    let drift = if half >= 1 {
        let (a, _) = mean_std(&tail[..half].iter().map(|s| s.cd).collect::<Vec<_>>());
        let (b, _) = mean_std(&tail[half..].iter().map(|s| s.cd).collect::<Vec<_>>());
        (b - a).abs() / b.abs().max(1e-9)
    } else {
        f64::NAN
    };
    let stride = (samples.len() / 120).max(1);
    let history: Vec<Sample> = samples
        .iter()
        .step_by(stride)
        .map(|s| Sample { step: s.step, cd: s.cd, cl: s.cl, cs: s.cs })
        .collect();
    let (status, err_json) = match &error {
        None => ("ok", Value::Null),
        Some(e) => ("failed", json!({"kind": e.kind(), "message": e.to_string()})),
    };
    eprintln!(
        "[{}] {status} steps={done} Cd={cd:.4} Cl={cl:.4} Cs={cs:.4} wall={wall_s:.1}s",
        spec.id
    );
    let mut out = header;
    if let Value::Object(m) = &mut out {
        m.insert("status".into(), json!(status));
        m.insert("error".into(), err_json);
        m.insert("steps_done".into(), json!(done));
        m.insert("cd".into(), json!(cd));
        m.insert("cl".into(), json!(cl));
        m.insert("cs".into(), json!(cs));
        m.insert("cd_std".into(), json!(cd_sd));
        m.insert("cl_std".into(), json!(cl_sd));
        m.insert("cs_std".into(), json!(cs_sd));
        m.insert("cd_drift_rel".into(), json!(drift));
        m.insert("mlups".into(), json!(samples.last().map_or(0.0, |s| s.mlups)));
        m.insert("wall_seconds".into(), json!(wall_s));
        m.insert("history".into(), json!(history));
    }
    Ok(out)
}

fn gen_stl(dir: &str) -> Result<(), BoxErr> {
    std::fs::create_dir_all(dir)?;
    let items: [(&str, TriMesh); 3] = [
        ("naca0012_chord1m_span0.25m.stl", shapes::naca0012(0.0, 0.25)),
        ("ahmed_25deg_mm.stl", shapes::ahmed(25.0, 0.0, 389.0)),
        ("ahmed_35deg_mm.stl", shapes::ahmed(35.0, 0.0, 389.0)),
    ];
    for (name, mesh) in items {
        let path = format!("{dir}/{name}");
        std::fs::write(&path, stl::write_binary(&mesh))?;
        eprintln!("{path}: {} трикутників", mesh.triangle_count());
    }
    Ok(())
}

fn arg_val(args: &[String], flag: &str) -> Option<String> {
    args.iter().position(|a| a == flag).and_then(|i| args.get(i + 1)).cloned()
}

fn real_main() -> Result<i32, BoxErr> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some("gen-stl") => {
            gen_stl(args.get(1).map_or("validation/geometry", String::as_str))?;
            Ok(0)
        }
        Some("run") => {
            let path = args.get(1).ok_or("usage: run <case.json> [--out f] [--only a,b]")?;
            let case: CaseFile = serde_json::from_slice(&std::fs::read(path)?)?;
            let only: Option<Vec<String>> =
                arg_val(&args, "--only").map(|s| s.split(',').map(str::to_owned).collect());
            let ctx = match pollster::block_on(GpuContext::new()) {
                Ok(c) => c,
                Err(e) => {
                    eprintln!("GPU недоступний: {e}");
                    return Ok(2);
                }
            };
            let mut results = Vec::new();
            for spec in case.runs.iter().filter(|r| only.as_ref().is_none_or(|o| o.contains(&r.id))) {
                match run_one(&ctx, spec) {
                    Ok(v) => results.push(v),
                    Err(e) => {
                        eprintln!("[{}] помилка підготовки: {e}", spec.id);
                        results.push(json!({"id": spec.id, "status": "failed",
                            "error": {"kind": "Setup", "message": e.to_string()}}));
                    }
                }
            }
            let doc = json!({
                "case": case.case,
                "solver": "aerotunnel-solver-core (LBM D3Q19, TRT, wgpu)",
                "adapter": ctx.adapter_info.name,
                "runs": results,
            });
            let text = serde_json::to_string_pretty(&doc)?;
            match arg_val(&args, "--out") {
                Some(out) => std::fs::write(out, text)?,
                None => println!("{text}"),
            }
            Ok(0)
        }
        _ => {
            eprintln!("usage: validation-runner run <case.json> [--out f] [--only ids] | gen-stl <dir>");
            Ok(1)
        }
    }
}

fn main() {
    match real_main() {
        Ok(0) => {}
        Ok(code) => std::process::exit(code),
        Err(e) => {
            eprintln!("помилка: {e}");
            std::process::exit(1);
        }
    }
}
