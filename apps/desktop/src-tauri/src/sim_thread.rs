//! Виділений нативний потік 3D-симуляції. Увесь GPU-стан (`Simulation3D`) живе лише тут;
//! власний цикл, не прив'язаний до частоти кадрів WebView.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender, TryRecvError};
use std::time::{Duration, Instant};

use aerotunnel_geometry::{
    GridSpec, PlaceSpec, TriMesh, analyze_angles, place_in_grid, voxelize,
};
use aerotunnel_solver_core::{
    Config3D, GpuContext, Simulation3D, SliceAxis, SliceField, SliceRequest, SolverError,
    WallBoundary, max_cells_for_device,
};

use crate::protocol::{
    ErrorEvent, PARTICLE_STRIDE, ParamsDto, SimConfigDto, SliceDims, SliceMeta, SliceRequestDto,
    StateEvent, StatsEvent, encode_particles, encode_slice,
};

/// Кроків решітки за одну ітерацію циклу.
const STEPS_PER_TICK: u32 = 10;
/// ~15 Гц для зрізів і частинок, ~10 Гц для скалярів.
const SLICE_INTERVAL: Duration = Duration::from_millis(66);
const PARTICLE_INTERVAL: Duration = Duration::from_millis(66);
const STATS_INTERVAL: Duration = Duration::from_millis(100);

/// Події, що йдуть назовні як Tauri-події.
#[derive(Debug, Clone)]
pub enum Event {
    Stats(StatsEvent),
    Error(ErrorEvent),
    State(StateEvent),
}

pub type EventFn = Arc<dyn Fn(Event) + Send + Sync>;
/// Приймач сирих байтів (Tauri Channel).
pub type BytesSink = Box<dyn Fn(Vec<u8>) + Send>;

pub enum Command {
    Init {
        config: Box<SimConfigDto>,
        /// Модель (сітка, чи замкнена) для `config.geometry`.
        mesh: Option<(Arc<TriMesh>, bool)>,
        slices: BytesSink,
        particles: Option<BytesSink>,
        /// Маска для `config.useStoredMask`.
        mask: Option<Arc<Vec<u8>>>,
    },
    Start,
    Pause,
    Reset,
    SetParams(ParamsDto),
    SetSlice(SliceRequestDto),
    /// Увімкнути/вимкнути потік частинок і ліміт кількості.
    SetParticles { enabled: bool, max_count: Option<u32> },
    /// Звільнити GPU-ресурси (потік лишається живим).
    Dispose,
    Shutdown,
}

pub struct SimHandle {
    tx: Sender<Command>,
}

impl SimHandle {
    /// Неблокуюча відправка команди; `false`, якщо потік уже завершився.
    pub fn send(&self, cmd: Command) -> bool {
        self.tx.send(cmd).is_ok()
    }
}

impl Drop for SimHandle {
    fn drop(&mut self) {
        let _ = self.tx.send(Command::Shutdown);
    }
}

pub fn spawn(events: EventFn) -> Result<SimHandle, std::io::Error> {
    let (tx, rx) = mpsc::channel();
    std::thread::Builder::new()
        .name("aerotunnel-sim".into())
        .spawn(move || run(&events, &rx))?;
    Ok(SimHandle { tx })
}

fn emit_solver_error(ev: &EventFn, e: &SolverError) {
    ev(Event::Error(ErrorEvent::from_solver(e)));
}

struct Active {
    sim: Simulation3D,
    slices: BytesSink,
    particles: Option<BytesSink>,
    particles_enabled: bool,
    particle_max: u32,
    req: SliceRequest,
    running: bool,
    in_flight: Arc<AtomicBool>,
    last_slice: Instant,
    last_particles: Instant,
    last_stats: Instant,
    pending_stats: Option<StatsEvent>,
}

fn cylinder_mask(nx: u32, ny: u32, nz: u32, c: &crate::protocol::CylinderCfg) -> Vec<u8> {
    let (nxu, nyu, nzu) = (nx as usize, ny as usize, nz as usize);
    let mut mask = vec![0u8; nxu * nyu * nzu];
    let r2 = c.r * c.r;
    for z in 0..nzu {
        let zc = z as f32 + 0.5;
        if zc < c.z0 || zc > c.z1 {
            continue;
        }
        for y in 0..nyu {
            let dy = y as f32 + 0.5 - c.cy;
            for x in 0..nxu {
                let dx = x as f32 + 0.5 - c.cx;
                if dx * dx + dy * dy <= r2 {
                    mask[x + nxu * (y + nyu * z)] = 1;
                }
            }
        }
    }
    mask
}

/// Грубі L (протяжність по x) і A (проєкція на YZ) довільної маски; лише якщо довжина збігається.
fn mask_extents(m: &[u8], nx: u32, ny: u32, nz: u32, solid: f32) -> (f32, f32) {
    let (nxu, nyu, nzu) = (nx as usize, ny as usize, nz as usize);
    if m.len() != nxu * nyu * nzu || solid == 0.0 {
        return (1.0, 1.0); // валідація Config3D поверне точну помилку
    }
    let (mut x0, mut x1) = (usize::MAX, 0usize);
    let mut yz = vec![false; nyu * nzu];
    for z in 0..nzu {
        for y in 0..nyu {
            for x in 0..nxu {
                if m[x + nxu * (y + nyu * z)] != 0 {
                    x0 = x0.min(x);
                    x1 = x1.max(x);
                    yz[y + nyu * z] = true;
                }
            }
        }
    }
    let area = yz.iter().filter(|b| **b).count() as f32;
    ((x1 - x0 + 1) as f32, area.max(1.0))
}

fn invalid(m: impl Into<String>) -> SolverError {
    SolverError::InvalidConfig(m.into())
}

fn sphere_mask(nx: u32, ny: u32, nz: u32, c: (f32, f32, f32), r: f32) -> Vec<u8> {
    let (nxu, nyu, nzu) = (nx as usize, ny as usize, nz as usize);
    let mut mask = vec![0u8; nxu * nyu * nzu];
    let r2 = r * r;
    for z in 0..nzu {
        let dz = z as f32 + 0.5 - c.2;
        for y in 0..nyu {
            let dy = y as f32 + 0.5 - c.1;
            for x in 0..nxu {
                let dx = x as f32 + 0.5 - c.0;
                if dx * dx + dy * dy + dz * dz <= r2 {
                    mask[x + nxu * (y + nyu * z)] = 1;
                }
            }
        }
    }
    mask
}

/// Конфіг + маска. Розмір сітки перевіряється ДО виділення маски.
fn build_config(
    dto: &SimConfigDto,
    mesh: Option<&(Arc<TriMesh>, bool)>,
    stored_mask: Option<&Arc<Vec<u8>>>,
    max_cells: u64,
) -> Result<(Config3D, Option<f32>), SolverError> {
    Config3D::validate_dims_only(dto.nx, dto.ny, dto.nz, max_cells)?;
    let mut placement_scale = None;
    let chosen = [
        dto.sphere.is_some(),
        dto.cylinder.is_some(),
        dto.geometry.is_some(),
        dto.use_stored_mask == Some(true),
    ]
    .iter()
    .filter(|b| **b)
    .count();
    if chosen != 1 {
        return Err(invalid("потрібно задати рівно одне з: sphere, cylinder, geometry, useStoredMask"));
    }
    let (mask, char_len, ref_area) = match (&dto.sphere, &dto.cylinder, &dto.geometry) {
        (Some(s), None, None) => {
            if !(s.r.is_finite() && s.r > 0.0) {
                return Err(invalid("радіус сфери має бути > 0"));
            }
            let mask = sphere_mask(dto.nx, dto.ny, dto.nz, (s.cx, s.cy, s.cz), s.r);
            (mask, 2.0 * s.r, std::f32::consts::PI * s.r * s.r)
        }
        (None, Some(c), None) => {
            if !(c.r.is_finite() && c.r > 0.0) {
                return Err(invalid("радіус циліндра має бути > 0"));
            }
            let mask = cylinder_mask(dto.nx, dto.ny, dto.nz, c);
            let span = (c.z1.min(dto.nz as f32) - c.z0.max(0.0)).max(1.0);
            (mask, 2.0 * c.r, 2.0 * c.r * span)
        }
        (None, None, Some(p)) => {
            let (mesh, closed) =
                mesh.ok_or_else(|| invalid("геометрію не завантажено (load_geometry)"))?;
            if !closed {
                return Err(invalid(
                    "сітка моделі не замкнена (є отвори/неманифолдні ребра)",
                ));
            }
            let mut m = (**mesh).clone();
            let g = |e: aerotunnel_geometry::GeometryError| invalid(e.to_string());
            // Кути α/β реалізуються лише обертанням вектора входу (як у WASM),
            // модель не обертаємо, інакше кут застосовується двічі.
            let scale = place_in_grid(
                &mut m,
                &PlaceSpec {
                    length_cells: p.length_cells,
                    center_cells: p.center_cells,
                },
            )
            .map_err(g)?;
            placement_scale = Some(scale);
            let info = analyze_angles(&m, dto.angle_of_attack_deg, dto.sideslip_deg).map_err(g)?;
            let spec = GridSpec::unit(dto.nx as usize, dto.ny as usize, dto.nz as usize);
            let grid = voxelize(&m, &spec).map_err(g)?;
            (grid.into_data(), p.length_cells, info.frontal_area)
        }
        (None, None, None) => {
            let m = stored_mask.ok_or_else(|| invalid("маску не завантажено (load_obstacle_mask)"))?;
            // Довжина перевіряється в Config3D::validate (nx*ny*nz).
            let solid = m.iter().filter(|b| **b != 0).count() as f32;
            let (l, a) = mask_extents(m, dto.nx, dto.ny, dto.nz, solid);
            ((**m).clone(), l, a)
        }
        _ => return Err(invalid("потрібно задати рівно одне джерело перешкоди")),
    };
    let mut cfg = Config3D::new(dto.nx, dto.ny, dto.nz, mask);
    cfg.nu_lattice = dto.nu_lattice;
    cfg.u_inlet_lattice = dto.u_inlet;
    cfg.angle_of_attack_deg = dto.angle_of_attack_deg;
    cfg.sideslip_deg = dto.sideslip_deg;
    cfg.char_length_cells = dto.char_length_cells.unwrap_or(char_len);
    cfg.ref_area_cells = dto.ref_area_cells.unwrap_or(ref_area);
    if let Some(w) = dto.wall_boundary {
        cfg.wall_boundary = w.into();
    }
    cfg.wall_boundary_y = dto.wall_boundary_y.map(Into::into);
    cfg.wall_boundary_z = dto.wall_boundary_z.map(Into::into);
    if let Some(c) = dto.collision {
        cfg.collision = c.into();
    }
    if let Some(k) = dto.force_readback_interval {
        cfg.force_readback_interval = k;
    }
    if let Some(s) = dto.slice_stride {
        cfg.slice_stride = s;
    }
    if let Some(f) = dto.slice_format {
        cfg.slice_format = f.into();
    }
    if let Some(n) = dto.particle_count {
        cfg.particle_count = n;
    }
    if let Some(n) = dto.particle_lifetime_steps {
        cfg.particle_lifetime_steps = n;
    }
    // Кут атаки дає вертикальну (y), кут ковзання — бічну (z) нормальну компоненту потоку:
    // відповідні стінки мають бути відкритими.
    if (cfg.angle_of_attack_deg != 0.0 && cfg.wall_y() != WallBoundary::Freestream)
        || (cfg.sideslip_deg != 0.0 && cfg.wall_z() != WallBoundary::Freestream)
    {
        return Err(invalid(
            "для ненульових кутів потрібно wallBoundary = \"freestream\" (y для α, z для β)",
        ));
    }
    Ok((cfg, placement_scale))
}

fn init(
    ev: &EventFn,
    dto: &SimConfigDto,
    mesh: Option<&(Arc<TriMesh>, bool)>,
    stored_mask: Option<&Arc<Vec<u8>>>,
    slices: BytesSink,
    particles: Option<BytesSink>,
) -> Result<Active, SolverError> {
    let ctx = pollster::block_on(GpuContext::new())?;
    let adapter = ctx.adapter_info.name.clone();
    let backend = format!("{:?}", ctx.adapter_info.backend);
    let max_cells = max_cells_for_device(&ctx.device.limits());
    let (cfg, placement_scale) = build_config(dto, mesh, stored_mask, max_cells)?;
    let (char_len, ref_area) = (cfg.char_length_cells, cfg.ref_area_cells);
    let warnings = cfg.validate_warnings();
    let has_particles = cfg.particle_count > 0;
    let particle_count = cfg.particle_count;
    let sim = pollster::block_on(Simulation3D::new(ctx.device, ctx.queue, cfg))?;
    let (nx, ny, nz) = sim.dims();
    let d = |a| {
        let (w, h) = sim.slice_dims(a);
        [w, h]
    };
    ev(Event::State(StateEvent::Ready {
        nx,
        ny,
        nz,
        slice_dims: SliceDims {
            xy: d(SliceAxis::Xy),
            xz: d(SliceAxis::Xz),
            yz: d(SliceAxis::Yz),
        },
        adapter,
        backend,
        allocated_bytes: sim.allocated_bytes(),
        char_length_cells: char_len,
        ref_area_cells: ref_area,
        placement_scale,
        warnings,
    }));
    Ok(Active {
        sim,
        slices,
        particles: if has_particles { particles } else { None },
        particles_enabled: true,
        particle_max: particle_count,
        req: SliceRequest {
            axis: SliceAxis::Xy,
            index: nz / 2,
            field: SliceField::Speed,
        },
        running: false,
        in_flight: Arc::new(AtomicBool::new(false)),
        last_slice: Instant::now(),
        last_particles: Instant::now(),
        last_stats: Instant::now(),
        pending_stats: None,
    })
}

fn send_slice(a: &mut Active) -> Result<(), SolverError> {
    let data = pollster::block_on(a.sim.read_slice(a.req))?;
    let (w, h) = a.sim.slice_dims(a.req.axis);
    let meta = SliceMeta {
        axis: a.req.axis,
        field: a.req.field,
        index: a.req.index,
        width: w,
        height: h,
        step: a.sim.step_count(),
    };
    (a.slices)(encode_slice(&meta, &data));
    a.last_slice = Instant::now();
    Ok(())
}

fn send_particles(a: &mut Active) -> Result<(), SolverError> {
    let Some(sink) = &a.particles else {
        return Ok(());
    };
    if !a.particles_enabled {
        return Ok(());
    }
    let n = a.particle_max.min(a.sim.config().particle_count);
    let data = pollster::block_on(a.sim.read_particles(n))?;
    debug_assert_eq!(data.len() % PARTICLE_STRIDE as usize, 0);
    sink(encode_particles(a.sim.step_count(), &data));
    a.last_particles = Instant::now();
    Ok(())
}

/// Один тік: кроки (з backpressure за `on_submitted_work_done`), скаляри, зріз, частинки.
fn tick(ev: &EventFn, a: &mut Active) -> Result<(), SolverError> {
    let _ = a.sim.device().poll(wgpu::PollType::Poll);
    if a.in_flight.load(Ordering::Acquire) {
        std::thread::sleep(Duration::from_millis(1));
    } else {
        a.sim.step(STEPS_PER_TICK)?;
        if a.particles.is_some() && a.particles_enabled {
            a.sim.advect_particles(STEPS_PER_TICK as f32)?;
        }
        a.in_flight.store(true, Ordering::Release);
        let flag = a.in_flight.clone();
        a.sim
            .queue()
            .on_submitted_work_done(move || flag.store(false, Ordering::Release));
    }
    if let Some(s) = a.sim.poll_stats()? {
        a.pending_stats = Some(s.into());
    }
    if a.last_stats.elapsed() >= STATS_INTERVAL {
        if let Some(s) = a.pending_stats.take() {
            ev(Event::Stats(s));
        }
        a.last_stats = Instant::now();
    }
    if a.last_slice.elapsed() >= SLICE_INTERVAL {
        send_slice(a)?;
    }
    if a.last_particles.elapsed() >= PARTICLE_INTERVAL {
        send_particles(a)?;
    }
    Ok(())
}

fn apply_slice_request(a: &mut Active, dto: &SliceRequestDto) -> Result<(), SolverError> {
    let axis = SliceAxis::parse(&dto.axis)?;
    let field = SliceField::parse(&dto.field)?;
    let (nx, ny, nz) = a.sim.dims();
    let limit = match axis {
        SliceAxis::Xy => nz,
        SliceAxis::Xz => ny,
        SliceAxis::Yz => nx,
    };
    if dto.index >= limit {
        return Err(invalid(format!(
            "індекс зрізу {} поза межами 0..{limit}",
            dto.index
        )));
    }
    a.req = SliceRequest {
        axis,
        index: dto.index,
        field,
    };
    Ok(())
}

/// Зупиняє симуляцію після помилки ядра (стан `error`, без перезапису на `paused`).
fn fail(ev: &EventFn, a: &mut Active, e: &SolverError) {
    a.running = false;
    emit_solver_error(ev, e);
    ev(Event::State(StateEvent::Error));
}

/// `false` -> завершити потік.
fn handle(ev: &EventFn, active: &mut Option<Active>, cmd: Command) -> bool {
    match cmd {
        Command::Shutdown => return false,
        Command::Init {
            config,
            mesh,
            slices,
            particles,
            mask,
        } => {
            *active = None; // звільнити попередні GPU-ресурси до створення нових
            match init(ev, &config, mesh.as_ref(), mask.as_ref(), slices, particles) {
                Ok(mut a) => {
                    // Початковий зріз, щоб UI одразу мав кадр.
                    if let Err(e) = send_slice(&mut a) {
                        emit_solver_error(ev, &e);
                    }
                    *active = Some(a);
                }
                Err(e) => {
                    emit_solver_error(ev, &e);
                    ev(Event::State(StateEvent::Error));
                }
            }
        }
        Command::Dispose => {
            *active = None;
            ev(Event::State(StateEvent::Disposed));
        }
        Command::Start => match active.as_mut() {
            Some(a) => {
                a.running = true;
                ev(Event::State(StateEvent::Running));
            }
            None => ev(Event::Error(ErrorEvent::internal(
                "симуляцію не ініціалізовано",
            ))),
        },
        Command::Pause => {
            if let Some(a) = active.as_mut() {
                a.running = false;
                ev(Event::State(StateEvent::Paused));
            }
        }
        Command::Reset => {
            if let Some(a) = active.as_mut() {
                a.sim.reset();
                a.pending_stats = None;
                match send_slice(a) {
                    Ok(()) => {
                        if !a.running {
                            ev(Event::State(StateEvent::Paused));
                        }
                    }
                    Err(e) => fail(ev, a, &e),
                }
            }
        }
        Command::SetParams(p) => {
            if let Some(a) = active.as_mut() {
                let mut res = Ok(());
                if let Some(u) = p.inlet_velocity {
                    res = a.sim.set_inlet_velocity(u);
                }
                if res.is_ok() && (p.angle_of_attack_deg.is_some() || p.sideslip_deg.is_some()) {
                    let (ca, cb) = a.sim.angles();
                    res = a.sim.set_angles(
                        p.angle_of_attack_deg.unwrap_or(ca),
                        p.sideslip_deg.unwrap_or(cb),
                    );
                }
                if let Err(e) = res {
                    emit_solver_error(ev, &e);
                }
            }
        }
        Command::SetParticles { enabled, max_count } => {
            if let Some(a) = active.as_mut() {
                a.particles_enabled = enabled;
                if let Some(m) = max_count {
                    a.particle_max = m;
                }
                if enabled && let Err(e) = send_particles(a) {
                    fail(ev, a, &e);
                }
            }
        }
        Command::SetSlice(dto) => {
            if let Some(a) = active.as_mut() {
                match apply_slice_request(a, &dto) {
                    Ok(()) => {
                        if let Err(e) = send_slice(a) {
                            fail(ev, a, &e);
                        }
                    }
                    Err(e) => emit_solver_error(ev, &e),
                }
            }
        }
    }
    true
}

fn run(ev: &EventFn, rx: &Receiver<Command>) {
    let mut active: Option<Active> = None;
    loop {
        let running = active.as_ref().is_some_and(|a| a.running);
        let cmd = if running {
            match rx.try_recv() {
                Ok(c) => Some(c),
                Err(TryRecvError::Empty) => None,
                Err(TryRecvError::Disconnected) => break,
            }
        } else {
            match rx.recv_timeout(Duration::from_millis(250)) {
                Ok(c) => Some(c),
                Err(RecvTimeoutError::Timeout) => None,
                Err(RecvTimeoutError::Disconnected) => break,
            }
        };
        if let Some(cmd) = cmd {
            if !handle(ev, &mut active, cmd) {
                break;
            }
            continue;
        }
        if let Some(a) = active.as_mut()
            && a.running
            && let Err(e) = tick(ev, a)
        {
            fail(ev, a, &e);
        }
    }
    drop(active);
    ev(Event::State(StateEvent::Disposed));
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::{SLICE_HEADER_LEN, SLICE_MAGIC};
    use std::sync::Mutex;

    #[test]
    fn validates_dims_before_mask_allocation() {
        let dto: SimConfigDto = serde_json::from_str(
            r#"{"nx":100000,"ny":100000,"nz":100000,"nuLattice":0.02,"uInlet":0.05,
                "sphere":{"cx":1,"cy":1,"cz":1,"r":1}}"#,
        )
        .expect("json");
        // Без валідації це був би запит на ~64e18 байт; тут має бути помилка без алокації.
        assert!(matches!(
            build_config(&dto, None, None, 1_000_000),
            Err(SolverError::OutOfMemory(_))
        ));
    }

    #[test]
    fn cylinder_and_stored_mask_configs() {
        let cyl: SimConfigDto = serde_json::from_str(
            r#"{"nx":32,"ny":16,"nz":16,"nuLattice":0.02,"uInlet":0.05,
                "cylinder":{"cx":10,"cy":8,"r":3,"z0":0,"z1":16}}"#,
        )
        .expect("json");
        let (cfg, scale) = build_config(&cyl, None, None, 1 << 30).expect("cylinder");
        assert!(scale.is_none());
        assert!(cfg.obstacle_mask.contains(&1));
        assert!((cfg.char_length_cells - 6.0).abs() < 1e-6);

        let m: SimConfigDto = serde_json::from_str(
            r#"{"nx":32,"ny":16,"nz":16,"nuLattice":0.02,"uInlet":0.05,"useStoredMask":true}"#,
        )
        .expect("json");
        assert!(build_config(&m, None, None, 1 << 30).is_err());
        let mut mask = vec![0u8; 32 * 16 * 16];
        mask[10 + 32 * (8 + 16 * 8)] = 1;
        let mask = Arc::new(mask);
        assert!(build_config(&m, None, Some(&mask), 1 << 30).is_ok());
    }

    #[test]
    fn angles_require_freestream() {
        let dto: SimConfigDto = serde_json::from_str(
            r#"{"nx":32,"ny":16,"nz":16,"nuLattice":0.02,"uInlet":0.05,"angleOfAttackDeg":5,
                "sphere":{"cx":10,"cy":8,"cz":8,"r":3}}"#,
        )
        .expect("json");
        assert!(matches!(
            build_config(&dto, None, None, 1 << 30),
            Err(SolverError::InvalidConfig(_))
        ));
    }

    /// Smoke на реальному GPU: потік симуляції видає зріз і частинки. Без GPU — перевіряє помилку.
    #[test]
    fn thread_smoke_emits_slice_and_particles() {
        let events: Arc<Mutex<Vec<Event>>> = Arc::default();
        let evs = events.clone();
        let ev: EventFn = Arc::new(move |e| {
            if let Ok(mut g) = evs.lock() {
                g.push(e);
            }
        });
        let handle = spawn(ev).expect("spawn");
        let (stx, srx) = mpsc::channel::<Vec<u8>>();
        let (ptx, prx) = mpsc::channel::<Vec<u8>>();
        let dto: SimConfigDto = serde_json::from_str(
            r#"{"nx":64,"ny":32,"nz":32,"nuLattice":0.02,"uInlet":0.05,
                "particleCount":256,"sliceFormat":"f16","forceReadbackInterval":10,
                "sphere":{"cx":20,"cy":16,"cz":16,"r":5}}"#,
        )
        .expect("json");
        assert!(handle.send(Command::Init {
            config: Box::new(dto),
            mesh: None,
            mask: None,
            slices: Box::new(move |b| {
                let _ = stx.send(b);
            }),
            particles: Some(Box::new(move |b| {
                let _ = ptx.send(b);
            })),
        }));
        let Ok(first) = srx.recv_timeout(Duration::from_secs(60)) else {
            let g = events.lock().expect("lock");
            assert!(
                g.iter().any(|e| matches!(e, Event::Error(_))),
                "ні зрізу, ні помилки"
            );
            return;
        };
        assert_eq!(
            u32::from_le_bytes([first[0], first[1], first[2], first[3]]),
            SLICE_MAGIC
        );
        assert_eq!(first[8], 1, "dtype f16");
        assert!(first.len() > SLICE_HEADER_LEN);
        assert!(handle.send(Command::SetSlice(SliceRequestDto {
            axis: "xz".into(),
            index: 16,
            field: "cp".into(),
        })));
        assert!(handle.send(Command::Start));
        let part = prx.recv_timeout(Duration::from_secs(30)).expect("particles");
        assert_eq!(&part[0..4], b"APRT");
        let mut saw_xz = false;
        for _ in 0..50 {
            if let Ok(b) = srx.recv_timeout(Duration::from_secs(5))
                && b[6] == 1
                && b[7] == 4
            {
                saw_xz = true;
                break;
            }
        }
        assert!(saw_xz, "зріз xz/cp не отримано");
        assert!(handle.send(Command::Dispose));
        drop(handle);
    }
}
