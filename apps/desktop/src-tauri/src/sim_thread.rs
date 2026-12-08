//! Виділений нативний потік симуляції. Увесь GPU-стан (`Simulation`) живе лише тут.

use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender, TryRecvError};
use std::time::{Duration, Instant};

use aerotunnel_solver_core::{GpuContext, Simulation, SimulationConfig, SolverError};
use serde::Serialize;
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::{AppHandle, Emitter};

use crate::protocol::{
    encode_slice, ErrorEvent, ParamsDto, SimConfigDto, StateEvent, StatsEvent, EVENT_ERROR,
    EVENT_STATE, EVENT_STATS,
};

/// Кроків за одну ітерацію циклу між перевірками команд.
const STEPS_PER_TICK: u32 = 10;
/// ~30 Гц для зрізів, ~10 Гц для скалярів.
const SLICE_INTERVAL: Duration = Duration::from_millis(33);
const STATS_INTERVAL: Duration = Duration::from_millis(100);

pub enum Command {
    Init {
        config: SimConfigDto,
        slices: Channel<InvokeResponseBody>,
    },
    Start,
    Pause,
    Reset,
    SetParams(ParamsDto),
    Shutdown,
}

/// Дескриптор потоку (кладеться у Tauri State).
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

pub fn spawn(app: AppHandle) -> Result<SimHandle, std::io::Error> {
    let (tx, rx) = mpsc::channel();
    std::thread::Builder::new()
        .name("aerotunnel-sim".into())
        .spawn(move || run(app, rx))?;
    Ok(SimHandle { tx })
}

fn emit<S: Serialize + Clone>(app: &AppHandle, event: &str, payload: S) {
    if let Err(e) = app.emit(event, payload) {
        eprintln!("emit {event}: {e}");
    }
}

fn emit_solver_error(app: &AppHandle, e: &SolverError) {
    emit(app, EVENT_ERROR, ErrorEvent::from_solver(e));
}

struct Active {
    sim: Simulation,
    slices: Channel<InvokeResponseBody>,
    running: bool,
    last_slice: Instant,
    last_stats: Instant,
    pending_stats: Option<StatsEvent>,
}

fn build_config(dto: &SimConfigDto) -> Result<SimulationConfig, SolverError> {
    if dto.nx == 0 || dto.ny == 0 || dto.cylinder.r <= 0.0 {
        return Err(SolverError::InvalidConfig(
            "nx, ny та радіус мають бути > 0".into(),
        ));
    }
    let mask = aerotunnel_geometry::cylinder::cylinder_mask_2d(
        dto.nx as usize,
        dto.ny as usize,
        dto.cylinder.cx,
        dto.cylinder.cy,
        dto.cylinder.r,
    )
    .into_data();
    let mut cfg = SimulationConfig::new(dto.nx, dto.ny, mask);
    cfg.nu_lattice = dto.nu_lattice;
    cfg.u_inlet_lattice = dto.u_inlet;
    cfg.char_length_cells = 2.0 * dto.cylinder.r;
    if let Some(k) = dto.force_readback_interval {
        cfg.force_readback_interval = k.max(1);
    }
    if let Some(s) = dto.slice_stride {
        cfg.slice_stride = s.max(1);
    }
    Ok(cfg)
}

fn init(
    app: &AppHandle,
    dto: &SimConfigDto,
    slices: Channel<InvokeResponseBody>,
) -> Result<Active, SolverError> {
    let cfg = build_config(dto)?;
    let (nx, ny) = (cfg.nx, cfg.ny);
    let ctx = pollster::block_on(GpuContext::new())?;
    let adapter = ctx.adapter_info.name.clone();
    let backend = format!("{:?}", ctx.adapter_info.backend);
    let sim = pollster::block_on(Simulation::new(ctx.device, ctx.queue, cfg))?;
    let (sw, sh) = sim.slice_dims();
    emit(
        app,
        EVENT_STATE,
        StateEvent::Ready {
            nx,
            ny,
            slice_width: sw,
            slice_height: sh,
            adapter,
            backend,
        },
    );
    Ok(Active {
        sim,
        slices,
        running: false,
        last_slice: Instant::now(),
        last_stats: Instant::now(),
        pending_stats: None,
    })
}

fn send_slice(a: &mut Active) -> Result<(), SolverError> {
    let (w, h) = a.sim.slice_dims();
    let data = pollster::block_on(a.sim.read_velocity_slice())?;
    let bytes = encode_slice(w, h, a.sim.step_count(), &data);
    if let Err(e) = a.slices.send(InvokeResponseBody::Raw(bytes)) {
        // Канал закрито (вікно/перезавантаження) — не фатально для ядра.
        eprintln!("slice channel: {e}");
    }
    a.last_slice = Instant::now();
    Ok(())
}

/// Один тік симуляції: кроки, скаляри, (за таймером) зріз.
fn tick(app: &AppHandle, a: &mut Active) -> Result<(), SolverError> {
    a.sim.step(STEPS_PER_TICK)?;
    if let Some(s) = a.sim.poll_stats()? {
        a.pending_stats = Some(s.into());
    }
    if a.last_stats.elapsed() >= STATS_INTERVAL {
        if let Some(s) = a.pending_stats.take() {
            emit(app, EVENT_STATS, s);
        }
        a.last_stats = Instant::now();
    }
    if a.last_slice.elapsed() >= SLICE_INTERVAL {
        send_slice(a)?;
    }
    Ok(())
}

fn run(app: AppHandle, rx: Receiver<Command>) {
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
            match cmd {
                Command::Shutdown => break,
                Command::Init { config, slices } => {
                    active = None; // звільнити попередні GPU-ресурси
                    match init(&app, &config, slices) {
                        Ok(a) => active = Some(a),
                        Err(e) => emit_solver_error(&app, &e),
                    }
                }
                Command::Start => {
                    if let Some(a) = active.as_mut() {
                        a.running = true;
                        emit(&app, EVENT_STATE, StateEvent::Running);
                    } else {
                        emit(&app, EVENT_ERROR, ErrorEvent::internal("симуляцію не ініціалізовано"));
                    }
                }
                Command::Pause => {
                    if let Some(a) = active.as_mut() {
                        a.running = false;
                        emit(&app, EVENT_STATE, StateEvent::Paused);
                    }
                }
                Command::Reset => {
                    if let Some(a) = active.as_mut() {
                        a.sim.reset();
                        a.pending_stats = None;
                        if let Err(e) = send_slice(a) {
                            emit_solver_error(&app, &e);
                        }
                    }
                }
                Command::SetParams(p) => {
                    if let (Some(a), Some(u)) = (active.as_mut(), p.inlet_velocity)
                        && let Err(e) = a.sim.set_inlet_velocity(u)
                    {
                        emit_solver_error(&app, &e);
                    }
                }
            }
            continue;
        }

        if let Some(a) = active.as_mut()
            && a.running
            && let Err(e) = tick(&app, a)
        {
            // NaN/DeviceLost/розбіжність: зупиняємо, повідомляємо UI, без паніки.
            a.running = false;
            emit_solver_error(&app, &e);
            emit(&app, EVENT_STATE, StateEvent::Paused);
        }
    }
    emit(&app, EVENT_STATE, StateEvent::Disposed);
}
