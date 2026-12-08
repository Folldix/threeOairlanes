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
    GridSpec, PlaceSpec, TriMesh, analyze, flow_direction, lift_direction, place_in_grid,
    rotate_model_for_angles, side_direction, stl, voxelize,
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
    /// "free_slip" | "freestream" | "no_slip" | "periodic" — умова на бічних стінках (y і z).
    #[serde(default = "default_wall")]
    wall: String,
    /// Перевизначення для стінок y (інакше `wall`).
    #[serde(default)]
    wall_y: Option<String>,
    /// Перевизначення для стінок z (інакше `wall`).
    #[serde(default)]
    wall_z: Option<String>,
    /// Як реалізується α: "rotate_model" (типово; повертає геометрію, потік уздовж +x) або
    /// "inlet" (обертання вектора входу, маска незмінна; потрібен `wall_y = freestream`).
    #[serde(default = "default_alpha_mode")]
    alpha_mode: String,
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
fn default_alpha_mode() -> String {
    "rotate_model".into()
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
    if spec.geometry == "naca0012" && spec.alpha_deg != 0.0 && spec.alpha_mode == "rotate_model" {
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
    // α: або поворот геометрії (build_mask), або обертання вектора входу (alpha_mode = "inlet").
    let wall = |w: &str| -> Result<WallBoundary, BoxErr> {
        Ok(match w {
            "free_slip" => WallBoundary::FreeSlip,
            "freestream" => WallBoundary::Freestream,
            "no_slip" => WallBoundary::NoSlip,
            "periodic" => WallBoundary::Periodic,
            w => return Err(format!("невідома умова на стінках: {w}").into()),
        })
    };
    cfg.wall_boundary = wall(&spec.wall)?;
    cfg.wall_boundary_y = spec.wall_y.as_deref().map(wall).transpose()?;
    cfg.wall_boundary_z = spec.wall_z.as_deref().map(wall).transpose()?;
    match spec.alpha_mode.as_str() {
        "rotate_model" => {}
        "inlet" => cfg.angle_of_attack_deg = spec.alpha_deg,
        m => return Err(format!("невідомий alpha_mode: {m}").into()),
    }
    let tau = cfg.tau();
    let header = json!({
        "id": spec.id, "geometry": spec.geometry, "re": spec.re, "alpha_deg": spec.alpha_deg,
        "slant_deg": spec.slant_deg,
        "grid": spec.grid, "length_cells": spec.length_cells, "u_lat": spec.u_lat,
        "nu_lat": cfg.nu_lattice, "tau": tau, "ref_area_cells": a_ref, "solid_cells": solid,
        "blockage": frontal / (ny as f32 * nz as f32), "wall": spec.wall, "steps": spec.steps,
        "wall_y": spec.wall_y.clone().unwrap_or_else(|| spec.wall.clone()),
        "wall_z": spec.wall_z.clone().unwrap_or_else(|| spec.wall.clone()),
        "alpha_mode": spec.alpha_mode, "re_cell": cfg.cell_reynolds(),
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

/// Опорні кути (α, β), градуси, для звірки конвенції з `server/worker/foam_config.py::flow_directions`.
const DIRECTION_ANGLES: [(f32, f32); 12] = [
    (0.0, 0.0),
    (8.0, 0.0),
    (-8.0, 0.0),
    (10.0, 0.0),
    (0.0, 10.0),
    (0.0, -10.0),
    (8.0, 5.0),
    (-8.0, 5.0),
    (8.0, -5.0),
    (20.0, 10.0),
    (-15.0, -25.0),
    (45.0, 30.0),
];

/// `[{alpha, beta, d, l, s}]` для набору кутів (формули з `crates/geometry/src/transform.rs`).
fn directions_json(angles: &[(f32, f32)]) -> Value {
    let items: Vec<Value> = angles
        .iter()
        .map(|&(a, b)| {
            let d = flow_direction(a, b);
            let l = lift_direction(d);
            let s = side_direction(d, l);
            json!({"alpha": a, "beta": b, "d": d, "l": l, "s": s})
        })
        .collect();
    json!({"source": "crates/geometry/src/transform.rs", "angles": items})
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
        Some("directions") => {
            // directions [a,b ...] [--out f]; без кутів — опорний набір.
            let mut angles: Vec<(f32, f32)> = Vec::new();
            for a in args.iter().skip(1).take_while(|a| !a.starts_with("--")) {
                let (x, y) = a.split_once(',').ok_or("кути у форматі alpha,beta")?;
                angles.push((x.parse()?, y.parse()?));
            }
            if angles.is_empty() {
                angles = DIRECTION_ANGLES.to_vec();
            }
            let text = serde_json::to_string_pretty(&directions_json(&angles))?;
            match arg_val(&args, "--out") {
                Some(out) => std::fs::write(out, text + "\n")?,
                None => println!("{text}"),
            }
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
            eprintln!("usage: validation-runner run <case.json> [--out f] [--only ids] | gen-stl <dir> | directions [a,b ...] [--out f]");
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

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;

    fn fixture() -> Value {
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../tests/fixtures/flow_directions.json");
        serde_json::from_slice(&std::fs::read(path).expect("fixture")).expect("json")
    }

    /// Еталонні вектори (`validation/tests/fixtures/flow_directions.json`) збігаються з Rust-формулами.
    /// Той самий файл перевіряє pytest проти `foam_config.flow_directions` (OpenFOAM).
    #[test]
    fn fixture_matches_rust_transform() {
        let fresh = directions_json(&DIRECTION_ANGLES);
        let (a, b) = (fixture(), fresh);
        let (a, b) = (a["angles"].as_array().expect("arr"), b["angles"].as_array().expect("arr"));
        assert_eq!(a.len(), b.len());
        for (x, y) in a.iter().zip(b) {
            for k in ["d", "l", "s"] {
                for i in 0..3 {
                    let (u, v) = (x[k][i].as_f64().expect("f"), y[k][i].as_f64().expect("f"));
                    assert!((u - v).abs() < 1e-6, "{k}[{i}] {u} != {v} для {x}");
                }
            }
        }
    }

    #[test]
    fn lift_is_positive_y_for_positive_alpha() {
        for a in [2.0_f32, 8.0, 20.0] {
            let d = flow_direction(a, 0.0);
            assert!(d[1] > 0.0);
            assert!(lift_direction(d)[1] > 0.0);
        }
    }

    /// Малий квазі-2D NACA 0012 (c = 24, Re = 100) для перевірки знаку Cl.
    fn naca(id: &str, alpha: f32, mode: &str) -> RunSpec {
        serde_json::from_value(json!({
            "id": id, "geometry": "naca0012", "re": 100.0, "length_cells": 24.0,
            "grid": [288, 144, 8], "center": [96.0, 72.0, 4.0], "alpha_deg": alpha,
            "wall": "freestream", "wall_y": "freestream", "wall_z": "periodic",
            "alpha_mode": mode, "steps": 9000, "readback": 250
        }))
        .expect("spec")
    }

    /// GPU: знак Cl збігається з конвенцією (α > 0 -> Cl > 0, α < 0 -> Cl < 0; той самий знак,
    /// що й у OpenFOAM `liftDir`) при обох способах задання α: обертання входу (y = freestream,
    /// z = periodic) і поворот моделі. Без GPU тест пропускається.
    #[test]
    fn lift_sign_follows_alpha_for_both_alpha_modes() {
        let Ok(ctx) = pollster::block_on(GpuContext::new()) else {
            eprintln!("GPU недоступний — тест пропущено");
            return;
        };
        let cl = |id: &str, a: f32, mode: &str| -> f64 {
            let v = run_one(&ctx, &naca(id, a, mode)).expect("run");
            assert_eq!(v["status"], "ok", "{id}: {v}");
            v["cl"].as_f64().expect("cl")
        };
        for mode in ["inlet", "rotate_model"] {
            let (p, m, z) = (cl("p8", 8.0, mode), cl("m8", -8.0, mode), cl("z0", 0.0, mode));
            eprintln!("{mode}: Cl(+8)={p:.4} Cl(-8)={m:.4} Cl(0)={z:.4}");
            assert!(p > 0.1, "{mode}: Cl(+8°) = {p}");
            assert!(m < -0.1, "{mode}: Cl(-8°) = {m}");
            assert!(z.abs() < 0.02, "{mode}: Cl(0°) = {z}");
            assert!((p + m).abs() < 0.05 * p.abs().max(m.abs()) + 0.01, "{mode}: антисиметрія {p} vs {m}");
        }
    }

    /// GPU: обидва способи задання α дають узгоджені Cl при α = +8°. На грубій сітці (c = 24) поворот
    /// моделі занижує Cl через східчасту вокселізацію (на c = 40 → 64 різниця спадає, див. README), тому
    /// допуск за Cl широкий (0.12), а Cd має збігатися (0.05).
    #[test]
    fn alpha_by_inlet_rotation_matches_model_rotation() {
        let Ok(ctx) = pollster::block_on(GpuContext::new()) else {
            return;
        };
        let get = |mode: &str| {
            let v = run_one(&ctx, &naca("x", 8.0, mode)).expect("run");
            (v["cl"].as_f64().expect("cl"), v["cd"].as_f64().expect("cd"))
        };
        let (a, b) = (get("inlet"), get("rotate_model"));
        eprintln!("inlet (Cl, Cd) = {a:?}, rotate_model = {b:?}");
        assert!(a.0 > 0.1 && b.0 > 0.1, "обидва Cl > 0");
        assert!((a.0 - b.0).abs() < 0.12, "Cl: {} vs {}", a.0, b.0);
        assert!((a.1 - b.1).abs() < 0.05, "Cd: {} vs {}", a.1, b.1);
    }
}
