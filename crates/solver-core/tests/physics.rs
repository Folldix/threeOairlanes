//! Фізичні тести ядра: збереження маси та стабільність/Cd/Cl обтікання циліндра.
//! Без GPU-адаптера тести пропускаються.
#![allow(clippy::unwrap_used, clippy::expect_used)]

use aerotunnel_geometry::cylinder::cylinder_mask_2d;
use aerotunnel_solver_core::{
    GpuContext, Simulation, SimulationConfig, SolverError, Stats, YBoundary,
};

fn ctx() -> Option<GpuContext> {
    match pollster::block_on(GpuContext::new()) {
        Ok(c) => Some(c),
        Err(e) => {
            eprintln!("SKIP: немає GPU ({e})");
            None
        }
    }
}

fn mass(sim: &mut Simulation) -> (f64, u64) {
    pollster::block_on(sim.read_total_mass()).unwrap()
}

/// Виконує `steps` кроків; повертає усі отримані Stats (по одному на K кроків).
fn run(sim: &mut Simulation, steps: u32) -> Result<Vec<Stats>, SolverError> {
    let k = sim.config().force_readback_interval;
    let mut out = Vec::new();
    let mut done = 0;
    while done < steps {
        let n = k.min(steps - done);
        sim.step(n)?;
        done += n;
        for _ in 0..20_000 {
            if let Some(s) = sim.poll_stats()? {
                out.push(s);
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(1));
        }
    }
    Ok(out)
}

#[allow(clippy::too_many_arguments)]
fn cylinder_sim(
    ctx: GpuContext,
    (nx, ny): (u32, u32),
    (cx, cy, d): (f32, f32, f32),
    re: f32,
    u: f32,
    k: u32,
    ybc: YBoundary,
    mutate_mask: impl FnOnce(&mut [u8]),
) -> Simulation {
    let mut mask = cylinder_mask_2d(nx as usize, ny as usize, cx, cy, d / 2.0).into_data();
    mutate_mask(&mut mask);
    let mut cfg = SimulationConfig::new(nx, ny, mask);
    cfg.u_inlet_lattice = u;
    cfg.char_length_cells = d;
    cfg.nu_lattice = u * d / re;
    cfg.force_readback_interval = k;
    cfg.y_boundary = ybc;
    pollster::block_on(Simulation::new(ctx.device, ctx.queue, cfg)).unwrap()
}

/// u_inlet = 0 з циліндром: стан спокою має зберігатися, маса — до округлення f32.
/// (Повністю закритий ящик неможливий: `validate` забороняє тверді x=0/x=nx-1.)
#[test]
fn mass_and_state_stay_at_rest_with_cylinder() {
    let Some(ctx) = ctx() else { return };
    let (nx, ny) = (160u32, 80u32);
    let mask = cylinder_mask_2d(nx as usize, ny as usize, 60.0, 40.0, 8.0).into_data();
    let mut cfg = SimulationConfig::new(nx, ny, mask);
    cfg.u_inlet_lattice = 0.0;
    cfg.nu_lattice = 0.02;
    cfg.char_length_cells = 16.0;
    cfg.force_readback_interval = 1000;
    let mut sim = pollster::block_on(Simulation::new(ctx.device, ctx.queue, cfg)).unwrap();
    let (m0, n0) = mass(&mut sim);
    assert!(n0 > 0);
    assert!((m0 / n0 as f64 - 1.0).abs() < 1e-6, "початкова rho = {}", m0 / n0 as f64);
    let st = run(&mut sim, 5000).unwrap();
    let (m1, n1) = mass(&mut sim);
    assert_eq!(n0, n1);
    let rel = (m1 - m0).abs() / m0;
    eprintln!("rest: M0={m0:.3} M1={m1:.3} rel drift={rel:.3e}");
    assert!(rel < 1e-6, "дрейф маси {rel:e}");
    assert!(st.iter().all(|s| s.fx.abs() < 1e-4 && s.fy.abs() < 1e-4));
    let slice = pollster::block_on(sim.read_velocity_slice()).unwrap();
    assert!(slice.iter().all(|v| v.abs() < 1e-6));
}

/// Відкритий домен із циліндром: маса стабілізується (вихід/вхід у балансі).
#[test]
fn mass_stabilises_with_inflow() {
    let Some(ctx) = ctx() else { return };
    let (nx, ny) = (300u32, 100u32);
    let mut sim = cylinder_sim(
        ctx,
        (nx, ny),
        (80.0, 50.0, 20.0),
        20.0,
        0.05,
        500,
        YBoundary::FreeSlip,
        |_| {},
    );
    let (m0, n) = mass(&mut sim);
    run(&mut sim, 4000).unwrap();
    let (m1, _) = mass(&mut sim);
    run(&mut sim, 4000).unwrap();
    let (m2, _) = mass(&mut sim);
    run(&mut sim, 4000).unwrap();
    let (m3, _) = mass(&mut sim);
    let total = (m3 - m0).abs() / m0;
    let d1 = (m2 - m1).abs() / m0;
    let d2 = (m3 - m2).abs() / m0;
    eprintln!("inflow: n={n} M0={m0:.2} M={m1:.2},{m2:.2},{m3:.2} total={total:.3e} d1={d1:.3e} d2={d2:.3e}");
    // Перехідний процес (акустика, стисливість) зсуває масу не більше ніж на 1e-3 ...
    assert!(total < 1e-3, "зсув маси {total:e}");
    // ... і релаксація монотонно сповільнюється: дрейф за 4000 кроків спадає і мізерний.
    assert!(d2 < d1, "маса не стабілізується: {d1:e} -> {d2:e}");
    assert!(d2 < 1e-4, "дрейф маси у квазістаціонарі {d2:e}");
}

fn mean_tail(v: &[Stats], f: impl Fn(&Stats) -> f32) -> f32 {
    let t = &v[v.len() / 2..];
    t.iter().map(&f).sum::<f32>() / t.len() as f32
}

#[test]
fn cylinder_re20_is_stable_steady_and_symmetric() {
    let Some(ctx) = ctx() else { return };
    let mut sim = cylinder_sim(
        ctx,
        (400, 120),
        (100.0, 60.0, 20.0),
        20.0,
        0.05,
        250,
        YBoundary::FreeSlip,
        |_| {},
    );
    let st = run(&mut sim, 20_000).expect("без NaN/Diverged");
    let cd = mean_tail(&st, |s| s.cd);
    let cl = mean_tail(&st, |s| s.cl);
    let cd_last = st.last().unwrap().cd;
    let cd_prev = st[st.len() - 9].cd;
    eprintln!("Re=20: Cd={cd:.4} Cl={cl:.2e} (blockage 1/6); steadiness {}", (cd_last - cd_prev).abs());
    // Необмежений циліндр Re=20: Cd ≈ 2.05 (Tritton/Dennis-Chang). Блокування D/H = 1/6 зі
    // free-slip стінками піднімає Cd приблизно на 10-30 % (Schäfer-Turek 2D-1 з no-slip
    // стінками і блокуванням 0.24 дає 5.58 за іншою нормалізацією — тут не порівнюємо).
    assert!((2.5..3.1).contains(&cd), "Cd = {cd}");
    assert!(cl.abs() < 0.02, "Cl = {cl}");
    assert!((cd_last - cd_prev).abs() < 0.02, "потік не стаціонарний");
}

#[test]
fn cylinder_re100_is_stable_with_plausible_drag() {
    let Some(ctx) = ctx() else { return };
    let mut sim = cylinder_sim(
        ctx,
        (500, 150),
        (120.0, 75.0, 20.0),
        100.0,
        0.05,
        250,
        YBoundary::FreeSlip,
        |_| {},
    );
    let st = run(&mut sim, 30_000).expect("без NaN/Diverged");
    assert!(st.iter().all(|s| s.cd.is_finite() && s.cl.is_finite()));
    let cd = mean_tail(&st, |s| s.cd);
    let cl_max = st[st.len() / 2..].iter().fold(0f32, |a, s| a.max(s.cl.abs()));
    eprintln!("Re=100: Cd={cd:.4} max|Cl|={cl_max:.3}");
    // Необмежений Re=100: <Cd> ≈ 1.3-1.4; блокування 0.13 -> до ~1.8.
    assert!((1.1..2.0).contains(&cd), "Cd = {cd}");
    assert!(cl_max < 1.0, "max|Cl| = {cl_max}");
}

/// Блокування: Cd(Re=20) має спадати до необмеженого значення ≈ 2.05 зі зменшенням D/H.
#[test]
fn cylinder_re20_drag_decreases_with_lower_blockage() {
    let Some(ctx) = ctx() else { return };
    let mut sim = cylinder_sim(
        ctx,
        (400, 240),
        (100.0, 120.0, 20.0),
        20.0,
        0.05,
        250,
        YBoundary::FreeSlip,
        |_| {},
    );
    let st = run(&mut sim, 16_000).expect("без NaN/Diverged");
    let cd = mean_tail(&st, |s| s.cd);
    eprintln!("Re=20 blockage 1/12: Cd={cd:.4}");
    assert!(cd > 2.05 && cd < 2.8, "Cd = {cd}");
}
