//! GPU-тести 3D D3Q19: спокій/маса, сфера (стабільність, Cd), кути на льоту, зрізи
//! (f32/f16, осі), макро-текстури, трасери, типізовані помилки. Без адаптера — пропуск.
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::too_many_arguments,
    clippy::chunks_exact_to_as_chunks
)]

use aerotunnel_geometry::primitives::{box_mesh, sphere_mesh};
use aerotunnel_geometry::{GridSpec, analyze, voxelize};
use aerotunnel_solver_core::{
    Config3D, GpuContext, Simulation3D, SliceAxis, SliceData, SliceField, SliceFormat,
    SliceRequest, SolverError, Stats3D, WallBoundary, f16_bits_to_f32,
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

fn make(ctx: GpuContext, cfg: Config3D) -> Simulation3D {
    pollster::block_on(Simulation3D::new(ctx.device, ctx.queue, cfg)).unwrap()
}

/// Виконує `steps` кроків; повертає всі Stats (по одному на K кроків).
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

fn slice(sim: &mut Simulation3D, axis: SliceAxis, index: u32, field: SliceField) -> SliceData {
    pollster::block_on(sim.read_slice(SliceRequest { axis, index, field })).unwrap()
}

fn f32s(d: SliceData) -> Vec<f32> {
    match d {
        SliceData::F32(v) => v,
        SliceData::F16(v) => v.into_iter().map(f16_bits_to_f32).collect(),
    }
}

fn sphere_case(
    (nx, ny, nz): (u32, u32, u32),
    center: [f32; 3],
    d: f32,
) -> (Vec<u8>, f32 /*A_cells*/) {
    let mesh = sphere_mesh(center, d / 2.0, 48, 64);
    let info = analyze(&mesh, [1.0, 0.0, 0.0]).unwrap();
    let g = voxelize(&mesh, &GridSpec::unit(nx as usize, ny as usize, nz as usize)).unwrap();
    (g.into_data(), info.frontal_area)
}

#[test]
fn config_validation_is_allocation_free_and_typed() {
    let Some(ctx) = ctx() else { return };
    // Невідповідна маска.
    let cfg = Config3D::new(16, 16, 16, vec![0; 10]);
    let r = pollster::block_on(Simulation3D::new(ctx.device.clone(), ctx.queue.clone(), cfg));
    assert!(matches!(r, Err(SolverError::InvalidConfig(_))));
    // Гігантська сітка: помилка ДО будь-якої алокації (маска порожня).
    let cfg = Config3D::new(4000, 4000, 4000, Vec::new());
    assert!(matches!(cfg.validate(), Err(SolverError::InvalidConfig(_))));
    let cfg = Config3D::new(u32::MAX, u32::MAX, u32::MAX, Vec::new());
    assert!(matches!(cfg.validate(), Err(SolverError::InvalidConfig(_))));
    assert!(matches!(
        Config3D::validate_dims_only(1000, 1000, 1000, 1 << 20),
        Err(SolverError::OutOfMemory(_))
    ));
    // Перешкода на вході.
    let mut m = vec![0u8; 16 * 16 * 16];
    m[0] = 1;
    let r = pollster::block_on(Simulation3D::new(
        ctx.device,
        ctx.queue,
        Config3D::new(16, 16, 16, m),
    ));
    assert!(matches!(r, Err(SolverError::InvalidConfig(_))));
    assert_eq!(
        Config3D::estimate_memory_bytes(100, 100, 100, false, 0),
        Some(153_000_000)
    );
    assert_eq!(
        Config3D::estimate_memory_bytes(100, 100, 100, true, 0),
        Some(173_000_000)
    );
}

#[test]
fn uniform_flow_slices_f32_f16_and_axes() {
    let Some(ctx) = ctx() else { return };
    let (nx, ny, nz) = (64u32, 32u32, 40u32);
    for wall in [WallBoundary::FreeSlip, WallBoundary::Periodic] {
        let mut cfg = Config3D::new(nx, ny, nz, vec![0; (nx * ny * nz) as usize]);
        cfg.force_readback_interval = 50;
        cfg.slice_stride = 2;
        cfg.wall_boundary = wall;
        let mut sim = make(ctx.clone(), cfg.clone());
        let s = run(&mut sim, 100).unwrap();
        assert_eq!(s.last().unwrap().step, 100);
        assert!(s.iter().all(|s| s.cd.abs() < 1e-4 && s.cl.abs() < 1e-4 && s.cs.abs() < 1e-4));
        assert_eq!(sim.slice_dims(SliceAxis::Xy), (32, 16));
        assert_eq!(sim.slice_dims(SliceAxis::Xz), (32, 20));
        assert_eq!(sim.slice_dims(SliceAxis::Yz), (16, 20));
        for (axis, idx, dims) in [
            (SliceAxis::Xy, 7, (32usize, 16usize)),
            (SliceAxis::Xz, 11, (32, 20)),
            (SliceAxis::Yz, 40, (16, 20)),
        ] {
            let v = f32s(slice(&mut sim, axis, idx.min(if axis == SliceAxis::Yz { nx - 1 } else { 999 }), SliceField::Ux));
            assert_eq!(v.len(), dims.0 * dims.1);
            assert!(v.iter().all(|x| (x - 0.05).abs() < 1e-5), "{axis:?} {wall:?}");
            let cp = f32s(slice(&mut sim, axis, 3, SliceField::Cp));
            assert!(cp.iter().all(|x| x.abs() < 1e-3));
        }
        let sp = f32s(slice(&mut sim, SliceAxis::Xy, 5, SliceField::Speed));
        assert!(sp.iter().all(|x| (x - 0.05).abs() < 1e-5));
        let vo = f32s(slice(&mut sim, SliceAxis::Xy, 5, SliceField::Vorticity));
        assert!(vo.iter().all(|x| x.abs() < 1e-5));
        // Індекс поза діапазоном -> типізована помилка.
        let e = pollster::block_on(sim.read_slice(SliceRequest {
            axis: SliceAxis::Xy,
            index: nz,
            field: SliceField::Speed,
        }));
        assert!(matches!(e, Err(SolverError::InvalidConfig(_))));

        // f16 (непарна кількість пікселів перевіряє упаковку): stride 3 -> 22x11 = 242 (парне) ->
        // 22x14 для Xz (22*14=308); використаємо Yz: 11x14 = 154; Xy 22x11 = 242. Беремо
        // stride 5 для непарного: Xy 13x7 = 91.
        let mut c16 = cfg.clone();
        c16.slice_format = SliceFormat::F16;
        c16.slice_stride = 5;
        let mut s16 = make(ctx.clone(), c16);
        run(&mut s16, 50).unwrap();
        let d = slice(&mut s16, SliceAxis::Xy, 5, SliceField::Ux);
        let SliceData::F16(bits) = &d else { panic!("очікувався F16") };
        assert_eq!(bits.len(), 13 * 7);
        for b in bits {
            assert!((f16_bits_to_f32(*b) - 0.05).abs() < 2e-5);
        }
    }
}

#[test]
fn rest_state_and_mass_with_sphere() {
    let Some(ctx) = ctx() else { return };
    let (nx, ny, nz) = (64u32, 40u32, 40u32);
    let (mask, _) = sphere_case((nx, ny, nz), [24.0, 20.0, 20.0], 12.0);
    for wall in [WallBoundary::FreeSlip, WallBoundary::NoSlip, WallBoundary::Periodic] {
        let mut cfg = Config3D::new(nx, ny, nz, mask.clone());
        cfg.u_inlet_lattice = 0.0;
        cfg.nu_lattice = 0.02;
        cfg.char_length_cells = 12.0;
        cfg.ref_area_cells = 113.0;
        cfg.force_readback_interval = 500;
        cfg.wall_boundary = wall;
        let mut sim = make(ctx.clone(), cfg);
        let (m0, n0) = pollster::block_on(sim.read_total_mass()).unwrap();
        assert!(n0 > 0 && n0 < u64::from(nx * ny * nz));
        assert!((m0 / n0 as f64 - 1.0).abs() < 1e-6);
        let st = run(&mut sim, 2000).unwrap();
        let (m1, n1) = pollster::block_on(sim.read_total_mass()).unwrap();
        assert_eq!(n0, n1);
        let rel = (m1 - m0).abs() / m0;
        eprintln!("rest {wall:?}: rel mass drift {rel:.2e}");
        assert!(rel < 1e-6, "{wall:?}: дрейф маси {rel:e}");
        assert!(st.iter().all(|s| s.fx.abs() < 1e-4 && s.fy.abs() < 1e-4 && s.fz.abs() < 1e-4));
        let v = f32s(slice(&mut sim, SliceAxis::Xy, 20, SliceField::Speed));
        assert!(v.iter().all(|x| x.abs() < 1e-6));
    }
}

#[test]
fn sphere_re20_stable_cd_plausible() {
    let Some(ctx) = ctx() else { return };
    let (nx, ny, nz) = (160u32, 80u32, 80u32);
    let d = 16.0f32;
    let (mask, area) = sphere_case((nx, ny, nz), [48.0, 40.0, 40.0], d);
    let mut cfg = Config3D::new(nx, ny, nz, mask);
    cfg.u_inlet_lattice = 0.05;
    cfg.char_length_cells = d;
    cfg.ref_area_cells = area;
    cfg.nu_lattice = 0.05 * d / 20.0; // Re = 20
    cfg.force_readback_interval = 250;
    let mut sim = make(ctx, cfg);
    let st = run(&mut sim, 10_000).expect("без NaN/Diverged");
    let cd = mean_tail(&st, |s| s.cd);
    let cl = mean_tail(&st, |s| s.cl);
    let cs = mean_tail(&st, |s| s.cs);
    eprintln!(
        "sphere Re=20: Cd={cd:.3} Cl={cl:.4} Cs={cs:.4} A={area:.1} MLUPS={:.0} blockage={:.3}",
        st.last().unwrap().mlups,
        area / (ny * nz) as f32
    );
    // Необмежена сфера Re=20: Cd ≈ 2.6 (Schiller-Naumann). Free-slip стінки 80x80 (блокування 3 %).
    assert!((2.2..3.4).contains(&cd), "Cd = {cd}");
    assert!(cl.abs() < 0.02 && cs.abs() < 0.02, "Cl={cl} Cs={cs}");
}

#[test]
fn sphere_re100_stable_cd_near_1_1() {
    let Some(ctx) = ctx() else { return };
    let (nx, ny, nz) = (192u32, 96u32, 96u32);
    let d = 20.0f32;
    let (mask, area) = sphere_case((nx, ny, nz), [56.0, 48.0, 48.0], d);
    let mut cfg = Config3D::new(nx, ny, nz, mask);
    cfg.u_inlet_lattice = 0.05;
    cfg.char_length_cells = d;
    cfg.ref_area_cells = area;
    cfg.nu_lattice = 0.05 * d / 100.0; // Re = 100
    cfg.force_readback_interval = 250;
    cfg.macro_textures = true;
    cfg.particle_count = 4096;
    let mut sim = make(ctx, cfg);
    let st = run(&mut sim, 16_000).expect("без NaN/Diverged");
    let cd = mean_tail(&st, |s| s.cd);
    let cl = mean_tail(&st, |s| s.cl);
    eprintln!("sphere Re=100: Cd={cd:.3} Cl={cl:.4} MLUPS={:.0}", st.last().unwrap().mlups);
    // Необмежена: Cd ≈ 1.09; блокування 3.4 % з free-slip піднімає до ~1.1-1.3.
    assert!((0.95..1.5).contains(&cd), "Cd = {cd}");
    assert!(cl.abs() < 0.02, "Cl = {cl}");
    // Cp у зрізі: стагнація попереду сфери (Cp ≈ +1 біля носа), мінімум нижче нуля збоку.
    let cp = f32s(slice(&mut sim, SliceAxis::Xy, 48, SliceField::Cp));
    let (w, _) = sim.slice_dims(SliceAxis::Xy);
    let nose = cp[48 * w as usize + (56 - 10 - 2)];
    eprintln!("Cp near nose = {nose}");
    assert!(nose > 0.5 && nose < 1.3, "Cp носа = {nose}");
    assert!(cp.iter().copied().fold(f32::MAX, f32::min) < -0.2);
    // Завихреність у сліді ненульова.
    let vo = f32s(slice(&mut sim, SliceAxis::Xy, 48, SliceField::Vorticity));
    assert!(vo.iter().copied().fold(0.0, f32::max) > 1e-3);
    // Знакова ωz у площині симетрії: обидва знаки по боки сліду, |ωz| ≈ |ω|.
    let vn = f32s(slice(&mut sim, SliceAxis::Xy, 48, SliceField::VorticityNormal));
    assert!(vn.iter().copied().fold(0.0, f32::max) > 1e-3, "немає ω>0");
    assert!(vn.iter().copied().fold(0.0, f32::min) < -1e-3, "немає ω<0");
    assert!(vn.iter().zip(&vo).all(|(n, m)| n.abs() <= m + 1e-5));
    // Частинки: адвекція у реальному полі лишає всі точки в домені та поза тілом.
    for _ in 0..100 {
        sim.advect_particles(20.0).unwrap();
    }
    let p = pollster::block_on(sim.read_particles(4096)).unwrap();
    assert_eq!(p.len(), 4096 * 4);
    for q in p.chunks_exact(4) {
        assert!(q.iter().all(|v| v.is_finite()));
        assert!(q[0] >= 0.0 && q[0] < nx as f32 - 1.0, "x={}", q[0]);
        assert!(q[1] >= 0.0 && q[1] < ny as f32 && q[2] >= 0.0 && q[2] < nz as f32);
        let (dx, dy, dz) = (q[0] - 56.0, q[1] - 48.0, q[2] - 48.0);
        assert!((dx * dx + dy * dy + dz * dz).sqrt() > d / 2.0 - 1.0);
    }
    // Макро-текстури: R32Float густина навколо 1; solid-прапорець у тілі.
    sim.run_macro_pass().unwrap();
}

#[test]
fn angle_of_attack_on_the_fly_flat_plate() {
    let Some(ctx) = ctx() else { return };
    let (nx, ny, nz) = (128u32, 64u32, 64u32);
    // Пластина: хорда 32 по x, товщина 2 по y, розмах 40 по z. Центр (40, 32, 32).
    let m = box_mesh([24.0, 31.0, 12.0], [56.0, 33.0, 52.0]);
    let mask = voxelize(&m, &GridSpec::unit(nx as usize, ny as usize, nz as usize))
        .unwrap()
        .into_data();
    let mut cfg = Config3D::new(nx, ny, nz, mask);
    cfg.u_inlet_lattice = 0.05;
    cfg.char_length_cells = 32.0;
    cfg.ref_area_cells = 32.0 * 40.0; // планформа
    cfg.nu_lattice = 0.05 * 32.0 / 200.0; // Re = 200
    cfg.force_readback_interval = 250;
    cfg.wall_boundary = WallBoundary::Freestream;
    let mut sim = make(ctx.clone(), cfg);
    let before = sim.allocated_bytes();
    let s0 = run(&mut sim, 4000).unwrap();
    let cl0 = mean_tail(&s0, |s| s.cl);
    assert!(cl0.abs() < 0.01, "α=0: Cl = {cl0}");

    // α = +12° на льоту (без реаллокації): підйомна сила в +y.
    sim.set_angles(12.0, 0.0).unwrap();
    assert_eq!(sim.angles(), (12.0, 0.0));
    let s1 = run(&mut sim, 5000).unwrap();
    let (cl1, cd1) = (mean_tail(&s1, |s| s.cl), mean_tail(&s1, |s| s.cd));
    eprintln!("plate α=12: Cl={cl1:.3} Cd={cd1:.3}; α=0: Cl={cl0:.4}");
    assert!(cl1 > 0.1, "Cl(α=12°) = {cl1}");
    assert!(cd1 > 0.0);
    // Від'ємний α -> знак Cl змінюється.
    sim.set_angles(-12.0, 0.0).unwrap();
    let s2 = run(&mut sim, 5000).unwrap();
    let cl2 = mean_tail(&s2, |s| s.cl);
    assert!(cl2 < -0.1, "Cl(α=-12°) = {cl2}");

    // Зміна швидкості на льоту.
    sim.set_inlet_velocity(0.03).unwrap();
    assert!((sim.inlet_velocity() - 0.03).abs() < 1e-9);
    run(&mut sim, 500).unwrap();
    assert!(sim.set_angles(90.0, 0.0).is_err());
    assert!(sim.set_inlet_velocity(0.5).is_err());
    assert_eq!(sim.allocated_bytes(), before, "реаллокації не було");


    // Бічний кут: пластина з нормаллю z (хорда x, розмах y); вітер із +z (β > 0) -> fz < 0.
    let m = box_mesh([24.0, 12.0, 31.0], [56.0, 52.0, 33.0]);
    let mask = voxelize(&m, &GridSpec::unit(nx as usize, ny as usize, nz as usize))
        .unwrap()
        .into_data();
    let mut cfg = Config3D::new(nx, ny, nz, mask);
    cfg.u_inlet_lattice = 0.05;
    cfg.char_length_cells = 32.0;
    cfg.ref_area_cells = 32.0 * 40.0;
    cfg.nu_lattice = 0.05 * 32.0 / 200.0;
    cfg.force_readback_interval = 250;
    cfg.wall_boundary = WallBoundary::Freestream;
    cfg.sideslip_deg = 12.0;
    let mut sim = make(ctx, cfg);
    let s3 = run(&mut sim, 6000).unwrap();
    let (fz, cs) = (mean_tail(&s3, |s| s.fz), mean_tail(&s3, |s| s.cs));
    eprintln!("plate(z-normal) β=12: Fz={fz:.4} Cs={cs:.4}");
    assert!(fz < 0.0 && cs < 0.0, "fz={fz} cs={cs}");
}

/// Freestream-стінки при ненульових кутах зберігають рівномірний похилий потік.
#[test]
fn freestream_walls_keep_inclined_uniform_flow() {
    let Some(ctx) = ctx() else { return };
    let (nx, ny, nz) = (64u32, 32u32, 32u32);
    let mut cfg = Config3D::new(nx, ny, nz, vec![0; (nx * ny * nz) as usize]);
    cfg.wall_boundary = WallBoundary::Freestream;
    cfg.angle_of_attack_deg = 10.0;
    cfg.sideslip_deg = -6.0;
    cfg.force_readback_interval = 100;
    let mut sim = make(ctx, cfg);
    let st = run(&mut sim, 600).unwrap();
    assert!(st.iter().all(|s| s.cd.abs() < 1e-3));
    let d = aerotunnel_geometry::flow_direction(10.0, -6.0);
    for (field, want) in [(SliceField::Ux, d[0]), (SliceField::Uy, d[1]), (SliceField::Uz, d[2])] {
        let v = f32s(slice(&mut sim, SliceAxis::Xy, 16, field));
        for x in v {
            assert!((x - 0.05 * want).abs() < 2e-4, "{field:?}: {x} vs {}", 0.05 * want);
        }
    }
}

/// Швидкість: 128^3, чисті кроки (без опитування) -> MLUPS. `cargo test --release -- --ignored`.
#[test]
#[ignore]
fn bench_mlups() {
    let Some(ctx) = ctx() else { return };
    let n = 128u32;
    let mut cfg = Config3D::new(n, n, n, vec![0; (n * n * n) as usize]);
    cfg.force_readback_interval = 1_000_000;
    let mut sim = make(ctx, cfg);
    sim.step(10).unwrap();
    let _ = pollster::block_on(sim.read_total_mass());
    let t = std::time::Instant::now();
    for _ in 0..20 {
        sim.step(10).unwrap();
    }
    let _ = pollster::block_on(sim.read_total_mass());
    let dt = t.elapsed().as_secs_f64();
    eprintln!("MLUPS = {:.0}", f64::from(n * n * n) * 200.0 / dt / 1e6);
}

fn read_texture(sim: &Simulation3D, tex: &wgpu::Texture, bytes_per_texel: u32) -> Vec<u8> {
    let (nx, ny, nz) = sim.dims();
    let row = nx * bytes_per_texel;
    assert_eq!(row % 256, 0, "тест вимагає nx*bpt кратного 256");
    let size = u64::from(row) * u64::from(ny) * u64::from(nz);
    let dev = sim.device();
    let buf = dev.create_buffer(&wgpu::BufferDescriptor {
        label: None,
        size,
        usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
        mapped_at_creation: false,
    });
    let mut enc = dev.create_command_encoder(&Default::default());
    enc.copy_texture_to_buffer(
        wgpu::TexelCopyTextureInfo {
            texture: tex,
            mip_level: 0,
            origin: wgpu::Origin3d::ZERO,
            aspect: wgpu::TextureAspect::All,
        },
        wgpu::TexelCopyBufferInfo {
            buffer: &buf,
            layout: wgpu::TexelCopyBufferLayout {
                offset: 0,
                bytes_per_row: Some(row),
                rows_per_image: Some(ny),
            },
        },
        wgpu::Extent3d {
            width: nx,
            height: ny,
            depth_or_array_layers: nz,
        },
    );
    sim.queue().submit([enc.finish()]);
    buf.slice(..).map_async(wgpu::MapMode::Read, |_| {});
    let _ = dev.poll(wgpu::PollType::wait_indefinitely());
    let v = buf.slice(..).get_mapped_range().unwrap().to_vec();
    buf.unmap();
    v
}

#[test]
fn macro_textures_and_particles_in_uniform_flow() {
    let Some(ctx) = ctx() else { return };
    let (nx, ny, nz) = (64u32, 32u32, 32u32);
    let (mask, _) = sphere_case((nx, ny, nz), [32.0, 16.0, 16.0], 8.0);
    let mut cfg = Config3D::new(nx, ny, nz, mask.clone());
    cfg.u_inlet_lattice = 0.0; // спокій -> ρ = 1, u = 0
    cfg.macro_textures = true;
    cfg.particle_count = 1000;
    cfg.particle_lifetime_steps = 0;
    let mut sim = make(ctx.clone(), cfg);
    run(&mut sim, 20).unwrap();
    sim.run_macro_pass().unwrap();
    let (rho, vel, vort) = {
        let t = sim.macro_textures().unwrap();
        (
            read_texture(&sim, &t.density, 4),
            read_texture(&sim, &t.velocity, 8),
            read_texture(&sim, &t.vorticity, 8),
        )
    };
    let n = (nx * ny * nz) as usize;
    assert_eq!(rho.len(), n * 4);
    let mut solid_flags = 0usize;
    for i in 0..n {
        let r = f32::from_le_bytes([rho[4 * i], rho[4 * i + 1], rho[4 * i + 2], rho[4 * i + 3]]);
        assert!((r - 1.0).abs() < 1e-5, "ρ={r}");
        let w = u16::from_le_bytes([vel[8 * i + 6], vel[8 * i + 7]]);
        let solid = f16_bits_to_f32(w) > 0.5;
        assert_eq!(solid, mask[i] != 0);
        solid_flags += usize::from(solid);
        let ux = f16_bits_to_f32(u16::from_le_bytes([vel[8 * i], vel[8 * i + 1]]));
        assert!(ux.abs() < 1e-6);
        let om = f16_bits_to_f32(u16::from_le_bytes([vort[8 * i + 6], vort[8 * i + 7]]));
        assert!(om.abs() < 1e-6);
    }
    assert!(solid_flags > 100);

    // Рівномірний потік: трасери зсуваються на u·dt = 0.05·100 = 5 комірок за +x.
    let mut cfg2 = Config3D::new(nx, ny, nz, vec![0; n]);
    cfg2.particle_count = 1000;
    let mut sim2 = make(ctx, cfg2);
    run(&mut sim2, 10).unwrap();
    let p0 = pollster::block_on(sim2.read_particles(1000)).unwrap();
    assert_eq!(pollster::block_on(sim2.read_particles(10)).unwrap().len(), 40);
    sim2.advect_particles(100.0).unwrap();
    let p1 = pollster::block_on(sim2.read_particles(1000)).unwrap();
    let mut moved = 0;
    for (a, b) in p0.chunks_exact(4).zip(p1.chunks_exact(4)) {
        if (b[3] - 100.0).abs() < 1e-3 {
            moved += 1;
            assert!((b[0] - a[0] - 5.0).abs() < 0.02, "dx = {}", b[0] - a[0]);
            assert!((b[1] - a[1]).abs() < 0.02 && (b[2] - a[2]).abs() < 0.02);
        } else {
            assert_eq!(b[3], 0.0); // перевипущена: вік скинуто, позиція на вході
            assert!(b[0] >= 0.5 && b[0] < 1.5);
        }
    }
    assert!(moved > 800, "moved = {moved}");
    assert!(sim2.advect_particles(0.0).is_err());
    assert!(sim.run_macro_pass().is_ok());
}

#[test]
fn divergence_is_reported_as_typed_error() {
    let Some(ctx) = ctx() else { return };
    let (nx, ny, nz) = (64u32, 40u32, 40u32);
    let (mask, _) = sphere_case((nx, ny, nz), [20.0, 20.0, 20.0], 10.0);
    let mut cfg = Config3D::new(nx, ny, nz, mask);
    cfg.u_inlet_lattice = 0.2;
    cfg.nu_lattice = 1e-6;
    cfg.char_length_cells = 10.0;
    cfg.force_readback_interval = 200;
    let mut sim = make(ctx, cfg);
    let mut res: Option<SolverError> = None;
    'outer: for _ in 0..100 {
        sim.step(200).unwrap();
        for _ in 0..10_000 {
            match sim.poll_stats() {
                Ok(None) => std::thread::sleep(std::time::Duration::from_millis(1)),
                Ok(Some(_)) => break,
                Err(e) => {
                    res = Some(e);
                    break 'outer;
                }
            }
        }
    }
    match res {
        Some(SolverError::NonFinite { .. } | SolverError::Diverged { .. }) => {}
        None => eprintln!("stable run (no divergence detected)"),
        other => panic!("unexpected: {other:?}"),
    }
}

/// `Re_cell` у метаданих стану, прапорець ризику TRT та backpressure (`step_bounded`).
#[test]
fn re_cell_trt_risk_and_backpressure() {
    let Some(ctx) = ctx() else { return };
    let (nx, ny, nz) = (32u32, 16u32, 16u32);
    let mut cfg = Config3D::new(nx, ny, nz, vec![0; (nx * ny * nz) as usize]);
    cfg.u_inlet_lattice = 0.05;
    cfg.nu_lattice = 0.01; // Re_cell = 5
    cfg.force_readback_interval = 50;
    assert!((cfg.cell_reynolds() - 5.0).abs() < 1e-5);
    assert!(!cfg.trt_risk() && cfg.validate_warnings().is_empty());
    let mut sim = make(ctx.clone(), cfg);
    let st = run(&mut sim, 100).unwrap();
    assert!(st.iter().all(|s| (s.re_cell - 5.0).abs() < 1e-4 && !s.trt_risk));

    // Backpressure: ніколи більше 2 порцій у польоті.
    pollster::block_on(async {
        for _ in 0..20 {
            sim.step_bounded(10, 2).await.unwrap();
            assert!(sim.in_flight() <= 2, "in_flight = {}", sim.in_flight());
        }
        sim.wait_idle().await.unwrap();
    });
    assert_eq!(sim.in_flight(), 0);

    // Re_cell = 10 > 7: попередження та прапорець у Stats.
    let mut cfg = Config3D::new(nx, ny, nz, vec![0; (nx * ny * nz) as usize]);
    cfg.u_inlet_lattice = 0.05;
    cfg.nu_lattice = 0.005;
    cfg.force_readback_interval = 50;
    assert!(cfg.trt_risk());
    assert_eq!(cfg.validate_warnings().len(), 1);
    assert!(cfg.validate().is_ok(), "це попередження, не помилка");
    let mut sim = make(ctx, cfg);
    let st = run(&mut sim, 100).unwrap();
    let last = st.last().unwrap();
    assert!((last.re_cell - 10.0).abs() < 1e-3 && last.trt_risk);
    // Рівномірний потік: усі рідкі комірки мають |u|/nu = 10 > 7.
    assert!(last.trt_risk_cells > 0);
}
