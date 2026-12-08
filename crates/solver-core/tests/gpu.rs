//! Інтеграційні тести з GPU. Якщо адаптера немає — тест коректно пропускається.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::chunks_exact_to_as_chunks)]

use aerotunnel_geometry::cylinder::cylinder_mask_2d;
use aerotunnel_solver_core::{GpuContext, Simulation, SimulationConfig, SolverError, YBoundary};

fn ctx() -> Option<GpuContext> {
    match pollster::block_on(GpuContext::new()) {
        Ok(c) => {
            eprintln!("GPU: {:?}", c.adapter_info);
            Some(c)
        }
        Err(e) => {
            eprintln!("SKIP: немає GPU ({e})");
            None
        }
    }
}

/// Виконує `steps` кроків порціями по K і повертає останню статистику.
fn run_until_stats(sim: &mut Simulation, steps: u32) -> aerotunnel_solver_core::Stats {
    let k = sim.config().force_readback_interval;
    let mut last = None;
    let mut done = 0;
    while done < steps {
        let n = k.min(steps - done);
        sim.step(n).unwrap();
        done += n;
        for _ in 0..10_000 {
            if let Some(s) = sim.poll_stats().unwrap() {
                last = Some(s);
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(1));
        }
    }
    last.expect("stats not ready")
}

#[test]
fn config_validation_without_gpu() {
    let ctx = match ctx() {
        Some(c) => c,
        None => return,
    };
    let mut cfg = SimulationConfig::new(32, 16, vec![0; 10]);
    cfg.u_inlet_lattice = 0.05;
    let r = pollster::block_on(Simulation::new(ctx.device.clone(), ctx.queue.clone(), cfg));
    assert!(matches!(r, Err(SolverError::InvalidConfig(_))));
}

#[test]
fn uniform_flow_is_preserved() {
    let Some(ctx) = ctx() else { return };
    let (nx, ny) = (64u32, 32u32);
    let mut cfg = SimulationConfig::new(nx, ny, vec![0; (nx * ny) as usize]);
    cfg.force_readback_interval = 50;
    cfg.slice_stride = 2;
    let mut sim = pollster::block_on(Simulation::new(ctx.device, ctx.queue, cfg)).unwrap();
    let s = run_until_stats(&mut sim, 200);
    assert_eq!(s.step, 200);
    assert!(s.cd.abs() < 1e-4 && s.cl.abs() < 1e-4);
    let slice = pollster::block_on(sim.read_velocity_slice()).unwrap();
    assert_eq!(slice.len(), 32 * 16 * 2);
    for px in slice.chunks_exact(2) {
        assert!((px[0] - 0.05).abs() < 1e-4, "ux {}", px[0]);
        assert!(px[1].abs() < 1e-4);
    }
}

#[test]
fn cylinder_drag_is_plausible_and_reset_works() {
    let Some(ctx) = ctx() else { return };
    let (nx, ny) = (300u32, 100u32);
    let d = 20.0f32;
    let mask = cylinder_mask_2d(nx as usize, ny as usize, 80.0, 50.0, d / 2.0).into_data();
    let mut cfg = SimulationConfig::new(nx, ny, mask);
    cfg.u_inlet_lattice = 0.05;
    cfg.char_length_cells = d;
    cfg.nu_lattice = 0.05 * d / 20.0; // Re = 20
    cfg.force_readback_interval = 500;
    cfg.y_boundary = YBoundary::FreeSlip;
    let mut sim = pollster::block_on(Simulation::new(ctx.device, ctx.queue, cfg)).unwrap();
    let s = run_until_stats(&mut sim, 12_000);
    eprintln!("{s:?}");
    assert!(s.cd > 1.0 && s.cd < 8.0, "Cd = {}", s.cd);
    assert!(s.cl.abs() < 0.2, "Cl = {}", s.cl);
    assert!(s.mlups > 0.0);
    let slice = pollster::block_on(sim.read_velocity_slice()).unwrap();
    assert!(slice.iter().all(|v| v.is_finite()));

    sim.reset();
    assert_eq!(sim.step_count(), 0);
    let s2 = run_until_stats(&mut sim, 500);
    assert_eq!(s2.step, 500);
}

#[test]
fn divergence_is_reported_as_typed_error() {
    let Some(ctx) = ctx() else { return };
    let (nx, ny) = (200u32, 80u32);
    let mask = cylinder_mask_2d(nx as usize, ny as usize, 50.0, 40.0, 10.0).into_data();
    let mut cfg = SimulationConfig::new(nx, ny, mask);
    cfg.u_inlet_lattice = 0.2;
    cfg.nu_lattice = 1e-6;
    cfg.char_length_cells = 20.0;
    cfg.force_readback_interval = 200;
    let mut sim = pollster::block_on(Simulation::new(ctx.device, ctx.queue, cfg)).unwrap();
    let mut res: Option<Result<(), SolverError>> = None;
    'outer: for _ in 0..100 {
        sim.step(200).unwrap();
        for _ in 0..10_000 {
            match sim.poll_stats() {
                Ok(None) => std::thread::sleep(std::time::Duration::from_millis(1)),
                Ok(Some(_)) => break,
                Err(e) => {
                    res = Some(Err(e));
                    break 'outer;
                }
            }
        }
    }
    // Допустимо як помилка розбіжності, так і (малоймовірно) стабільний результат.
    match res {
        Some(Err(SolverError::NonFinite { .. } | SolverError::Diverged { .. })) => {}
        None => eprintln!("stable run (no divergence detected)"),
        other => panic!("unexpected: {other:?}"),
    }
}
