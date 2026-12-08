//! Бічні стінки: freestream (відкрита межа) проти free-slip на квазі-2D пластині та сфері.
#![allow(clippy::unwrap_used, clippy::expect_used)]

use aerotunnel_geometry::primitives::{box_mesh, sphere_mesh};
use aerotunnel_geometry::{GridSpec, analyze, voxelize};
use aerotunnel_solver_core::{Config3D, GpuContext, Simulation3D, SolverError, Stats3D, WallBoundary};

fn walls(cfg: &mut Config3D, y: WallBoundary, z: WallBoundary) {
    cfg.wall_boundary = y;
    cfg.wall_boundary_y = Some(y);
    cfg.wall_boundary_z = Some(z);
}

fn run(sim: &mut Simulation3D, steps: u32) -> Result<Vec<Stats3D>, SolverError> {
    let k = sim.config().force_readback_interval;
    let mut out = Vec::new();
    let mut done = 0;
    while done < steps {
        let n = k.min(steps - done);
        sim.step(n)?;
        done += n;
        for _ in 0..30_000 {
            if let Some(s) = sim.poll_stats()? {
                out.push(s);
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(1));
        }
    }
    Ok(out)
}

fn mean_tail(v: &[Stats3D], f: impl Fn(&Stats3D) -> f32) -> f32 {
    let t = &v[v.len() / 2..];
    t.iter().map(&f).sum::<f32>() / t.len() as f32
}

/// Квазі-2D пластина (перпендикулярна потоку) на всю ширину z; повертає (Cd, Cl).
fn plate(ny: u32, nz: u32, h: f32, y: WallBoundary, z: WallBoundary) -> Option<(f32, f32)> {
    let ctx = pollster::block_on(GpuContext::new()).ok()?;
    let nx = 192u32;
    let c = ny as f32 / 2.0;
    let m = box_mesh([40.0, c - h / 2.0, 0.0], [44.0, c + h / 2.0, nz as f32]);
    let mask = voxelize(&m, &GridSpec::unit(nx as usize, ny as usize, nz as usize))
        .unwrap()
        .into_data();
    let mut cfg = Config3D::new(nx, ny, nz, mask);
    cfg.u_inlet_lattice = 0.05;
    cfg.char_length_cells = h;
    cfg.ref_area_cells = h * nz as f32;
    cfg.nu_lattice = 0.05 * h / 30.0; // Re = 30
    cfg.force_readback_interval = 250;
    walls(&mut cfg, y, z);
    let mut sim = pollster::block_on(Simulation3D::new(ctx.device, ctx.queue, cfg)).unwrap();
    let st = run(&mut sim, 12_000).expect("без NaN/Diverged");
    Some((mean_tail(&st, |s| s.cd), mean_tail(&st, |s| s.cl)))
}

fn sphere(y: WallBoundary, z: WallBoundary) -> Option<f32> {
    let ctx = pollster::block_on(GpuContext::new()).ok()?;
    let (nx, ny, nz) = (160u32, 80u32, 80u32);
    let d = 16.0f32;
    let mesh = sphere_mesh([48.0, 40.0, 40.0], d / 2.0, 48, 64);
    let info = analyze(&mesh, [1.0, 0.0, 0.0]).unwrap();
    let mask = voxelize(&mesh, &GridSpec::unit(nx as usize, ny as usize, nz as usize))
        .unwrap()
        .into_data();
    let mut cfg = Config3D::new(nx, ny, nz, mask);
    cfg.u_inlet_lattice = 0.05;
    cfg.char_length_cells = d;
    cfg.ref_area_cells = info.frontal_area;
    cfg.nu_lattice = 0.05 * d / 20.0;
    cfg.force_readback_interval = 250;
    walls(&mut cfg, y, z);
    let mut sim = pollster::block_on(Simulation3D::new(ctx.device, ctx.queue, cfg)).unwrap();
    let st = run(&mut sim, 10_000).expect("без NaN/Diverged");
    Some(mean_tail(&st, |s| s.cd))
}

/// Квазі-2D пластина (Re = 30, h = 12, блокування 12.5 %): відкриті стінки y (z періодичні)
/// мають давати Cd ближче до «необмеженого» еталона (ny = 192), ніж free-slip.
/// До виправлення (Діріхле u = U_inf на y/z) ця конфігурація давала Cd ~ 5.6 проти ~ 2.2.
#[test]
fn freestream_walls_have_low_parasitic_drag() {
    use WallBoundary::{FreeSlip, Freestream, Periodic};
    let Some((reference, _)) = plate(192, 8, 12.0, FreeSlip, Periodic) else {
        return;
    };
    let (fs, _) = plate(96, 8, 12.0, FreeSlip, Periodic).unwrap();
    let (fr, fr_cl) = plate(96, 8, 12.0, Freestream, Periodic).unwrap();
    eprintln!(
        "plate Cd: reference(ny=192)={reference:.3} freeslip={fs:.3} freestream={fr:.3} Cl={fr_cl:.2e}"
    );
    assert!((fr - reference).abs() < 0.08 * reference, "fr={fr} ref={reference}");
    assert!((fr - fs).abs() < 0.15 * fs, "fr={fr} fs={fs}");
    assert!(fr <= fs, "freestream не має давати більший опір, ніж free-slip");
    assert!(fr_cl.abs() < 1e-3);
    // Роздільні режими y/z: z = freeSlip також стійкий.
    let (fr_fs, _) = plate(96, 8, 12.0, Freestream, FreeSlip).unwrap();
    assert!((fr_fs - reference).abs() < 0.15 * reference, "fr/fs = {fr_fs}");
}

/// Сфера (Re = 20): freestream на всіх стінках не гірший за free-slip (до виправлення: 3.04 проти 2.98).
#[test]
fn sphere_with_freestream_walls_is_no_worse() {
    use WallBoundary::{FreeSlip, Freestream};
    let Some(fs) = sphere(FreeSlip, FreeSlip) else { return };
    let fr = sphere(Freestream, Freestream).unwrap();
    eprintln!("sphere Re=20 Cd: freeslip={fs:.3} freestream={fr:.3}");
    assert!((2.2..3.4).contains(&fr), "Cd = {fr}");
    assert!(fr <= fs * 1.02, "fr={fr} fs={fs}");
}
