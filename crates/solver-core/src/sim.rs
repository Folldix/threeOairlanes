use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex, MutexGuard};
use std::task::{Context, Poll, Waker};

use bytemuck::{Pod, Zeroable};
use web_time::Instant;

use crate::config::{Collision, Lattice, SimulationConfig, Stats, YBoundary};
use crate::error::{Result, SolverError};

const WGSL_D2Q9: &str = include_str!("shaders/d2q9.wgsl");
pub(crate) const WG: u32 = 64;
pub(crate) const MAX_GROUPS_X: u32 = 65535;
/// Кількість потоків у "рядку" dispatch; має збігатися з логікою шейдера.
pub(crate) const ROW_STRIDE: u32 = WG * MAX_GROUPS_X;
/// Максимум кроків в одному command buffer.
pub(crate) const MAX_STEPS_PER_SUBMIT: u64 = 64;
/// Λ для TRT.
pub(crate) const TRT_MAGIC: f32 = 3.0 / 16.0;

#[repr(C)]
#[derive(Clone, Copy, Pod, Zeroable)]
struct Params {
    nx: u32,
    ny: u32,
    nz: u32,
    n_cells: u32,
    row_stride: u32,
    n_partials: u32,
    y_mode: u32,
    slice_z: u32,
    omega_p: f32,
    omega_m: f32,
    u_in: f32,
    stride: u32,
    out_nx: u32,
    out_ny: u32,
    pad0: u32,
    pad1: u32,
}

pub(crate) fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

/// Одноразовий слот для результату `map_async` (працює і нативно, і в WASM).
#[derive(Default)]
pub(crate) struct MapSlot {
    result: Mutex<Option<std::result::Result<(), String>>>,
    waker: Mutex<Option<Waker>>,
}

impl MapSlot {
    pub(crate) fn complete(&self, r: std::result::Result<(), String>) {
        *lock(&self.result) = Some(r);
        if let Some(w) = lock(&self.waker).take() {
            w.wake();
        }
    }
    pub(crate) fn take(&self) -> Option<std::result::Result<(), String>> {
        lock(&self.result).take()
    }
}

pub(crate) struct MapWait(pub(crate) Arc<MapSlot>);

impl Future for MapWait {
    type Output = std::result::Result<(), String>;
    fn poll(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Self::Output> {
        if let Some(r) = self.0.take() {
            return Poll::Ready(r);
        }
        *lock(&self.0.waker) = Some(cx.waker().clone());
        // Повторна перевірка, щоб не втратити пробудження.
        match self.0.take() {
            Some(r) => Poll::Ready(r),
            None => Poll::Pending,
        }
    }
}

struct Pending {
    slot: Arc<MapSlot>,
    generation: u64,
    step: u64,
}

pub(crate) fn groups_xy(groups: u32) -> (u32, u32) {
    (
        groups.clamp(1, MAX_GROUPS_X),
        groups.div_ceil(MAX_GROUPS_X).max(1),
    )
}

/// Зчитує `N` f32 з відображеного staging-буфера і **завжди** робить `unmap`.
pub(crate) fn read_mapped_f32<const N: usize>(buf: &wgpu::Buffer) -> Result<[f32; N]> {
    let res = buf
        .slice(..)
        .get_mapped_range()
        .map(|view| {
            let mut v = [0f32; N];
            for (dst, src) in v.iter_mut().zip(view.chunks_exact(4)) {
                *dst = f32::from_le_bytes([src[0], src[1], src[2], src[3]]);
            }
            v
        })
        .map_err(|e| SolverError::Readback(e.to_string()));
    buf.unmap();
    res
}

/// Те саме для довільного байтового діапазону `[0, bytes)`; завжди `unmap`.
pub(crate) fn read_mapped_bytes(buf: &wgpu::Buffer, bytes: u64) -> Result<Vec<u8>> {
    let res = buf
        .slice(..bytes)
        .get_mapped_range()
        .map(|view| view.to_vec())
        .map_err(|e| SolverError::Readback(e.to_string()));
    buf.unmap();
    res
}

pub(crate) fn buf_entry(binding: u32, b: &wgpu::Buffer) -> wgpu::BindGroupEntry<'_> {
    wgpu::BindGroupEntry {
        binding,
        resource: b.as_entire_binding(),
    }
}

/// LBM-симуляція на GPU (D2Q9). Усе поле лишається на GPU; назовні віддаються
/// лише скаляри ([`Stats`]) та зріз швидкості у зниженій роздільній здатності.
///
/// Потокова модель: не `Sync`; методи з `&mut self` слід викликати послідовно
/// (у вебі — з одного Web Worker).
pub struct Simulation {
    device: wgpu::Device,
    queue: wgpu::Queue,
    cfg: SimulationConfig,
    params: Params,
    params_buf: wgpu::Buffer,
    _bufs: [wgpu::Buffer; 2],
    _partials: wgpu::Buffer,
    stats_buf: wgpu::Buffer,
    stats_staging: wgpu::Buffer,
    slice_buf: wgpu::Buffer,
    slice_staging: wgpu::Buffer,
    p_step: wgpu::ComputePipeline,
    p_init: wgpu::ComputePipeline,
    p_force: wgpu::ComputePipeline,
    p_final: wgpu::ComputePipeline,
    p_slice: wgpu::ComputePipeline,
    p_mass: wgpu::ComputePipeline,
    bg_step: [wgpu::BindGroup; 2],
    bg_init: [wgpu::BindGroup; 2],
    bg_force: [wgpu::BindGroup; 2],
    bg_final: wgpu::BindGroup,
    bg_slice: [wgpu::BindGroup; 2],
    bg_mass: [wgpu::BindGroup; 2],
    mass_staging: wgpu::Buffer,
    /// Індекс буфера, що містить поточний стан.
    cur: usize,
    step_count: u64,
    generation: u64,
    pending: Option<Pending>,
    last_t: Instant,
    last_step: u64,
    n_groups: u32,
    lost: Arc<Mutex<Option<String>>>,
    gpu_error: Arc<Mutex<Option<String>>>,
}

impl Simulation {
    /// Створює симуляцію на наданому пристрої. Стан ініціалізується рівномірним
    /// потоком зі швидкістю входу.
    pub async fn new(
        device: wgpu::Device,
        queue: wgpu::Queue,
        config: SimulationConfig,
    ) -> Result<Self> {
        config.validate()?;
        let Lattice::D2Q9 = config.lattice;
        let n_cells = config.nx as usize * config.ny as usize * config.nz as usize;
        let q = config.lattice.q() as u64;
        let f_bytes = n_cells as u64 * q * 4;
        let limits = device.limits();
        if f_bytes > limits.max_storage_buffer_binding_size || f_bytes > limits.max_buffer_size {
            return Err(SolverError::InvalidConfig(format!(
                "сітка потребує {f_bytes} байт на буфер популяцій, ліміт пристрою {} байт",
                limits
                    .max_storage_buffer_binding_size
                    .min(limits.max_buffer_size)
            )));
        }
        let n_cells_u32 = u32::try_from(n_cells)
            .map_err(|_| SolverError::InvalidConfig("забагато комірок для u32".into()))?;

        let lost = Arc::new(Mutex::new(None));
        let gpu_error = Arc::new(Mutex::new(None));
        {
            let lost = lost.clone();
            device.set_device_lost_callback(move |reason, msg| {
                *lock(&lost) = Some(format!("{reason:?}: {msg}"));
            });
            let ge = gpu_error.clone();
            device.on_uncaptured_error(Arc::new(move |e: wgpu::Error| {
                *lock(&ge) = Some(e.to_string());
            }));
        }

        let oom_scope = device.push_error_scope(wgpu::ErrorFilter::OutOfMemory);
        let val_scope = device.push_error_scope(wgpu::ErrorFilter::Validation);

        let storage = |label: &str, size: u64, extra: wgpu::BufferUsages| {
            device.create_buffer(&wgpu::BufferDescriptor {
                label: Some(label),
                size,
                usage: wgpu::BufferUsages::STORAGE | extra,
                mapped_at_creation: false,
            })
        };
        let staging = |label: &str, size: u64| {
            device.create_buffer(&wgpu::BufferDescriptor {
                label: Some(label),
                size,
                usage: wgpu::BufferUsages::MAP_READ | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            })
        };

        let n_groups = n_cells_u32.div_ceil(WG);
        let (out_nx, out_ny) = config.slice_dims();
        let slice_bytes = out_nx as u64 * out_ny as u64 * 2 * 4;
        let tau = config.tau();
        let omega_p = 1.0 / tau;
        let omega_m = match config.collision {
            Collision::Bgk => omega_p,
            Collision::Trt => 1.0 / (0.5 + TRT_MAGIC / (tau - 0.5)),
        };
        let params = Params {
            nx: config.nx,
            ny: config.ny,
            nz: config.nz,
            n_cells: n_cells_u32,
            row_stride: ROW_STRIDE,
            n_partials: n_groups,
            y_mode: match config.y_boundary {
                YBoundary::Periodic => 0,
                YBoundary::FreeSlip => 1,
            },
            slice_z: config.nz / 2,
            omega_p,
            omega_m,
            u_in: config.u_inlet_lattice,
            stride: config.slice_stride,
            out_nx,
            out_ny,
            pad0: 0,
            pad1: 0,
        };

        let params_buf = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("params"),
            size: std::mem::size_of::<Params>() as u64,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let bufs = [
            storage("f_a", f_bytes, wgpu::BufferUsages::empty()),
            storage("f_b", f_bytes, wgpu::BufferUsages::empty()),
        ];
        let mask_buf = storage("mask", n_cells as u64 * 4, wgpu::BufferUsages::COPY_DST);
        let partials = storage(
            "partials",
            n_groups as u64 * 16,
            wgpu::BufferUsages::empty(),
        );
        let stats_buf = storage("stats", 16, wgpu::BufferUsages::COPY_SRC);
        let slice_buf = storage("slice", slice_bytes, wgpu::BufferUsages::COPY_SRC);
        let stats_staging = staging("stats_staging", 16);
        let slice_staging = staging("slice_staging", slice_bytes);
        let mass_staging = staging("mass_staging", 16);

        let mask_u32: Vec<u32> = config
            .obstacle_mask
            .iter()
            .map(|m| u32::from(*m != 0))
            .collect();
        queue.write_buffer(&mask_buf, 0, bytemuck::cast_slice(&mask_u32));
        queue.write_buffer(&params_buf, 0, bytemuck::bytes_of(&params));

        let module = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("d2q9"),
            source: wgpu::ShaderSource::Wgsl(WGSL_D2Q9.into()),
        });
        let pipe = |entry: &str| {
            device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
                label: Some(entry),
                layout: None,
                module: &module,
                entry_point: Some(entry),
                compilation_options: Default::default(),
                cache: None,
            })
        };
        let p_step = pipe("step");
        let p_init = pipe("init");
        let p_force = pipe("force_partials");
        let p_final = pipe("force_final");
        let p_slice = pipe("velocity_slice");
        let p_mass = pipe("mass_partials");

        let bg = |pl: &wgpu::ComputePipeline, entries: &[wgpu::BindGroupEntry<'_>]| {
            device.create_bind_group(&wgpu::BindGroupDescriptor {
                label: None,
                layout: &pl.get_bind_group_layout(0),
                entries,
            })
        };
        let bg_step = [0usize, 1].map(|k| {
            bg(
                &p_step,
                &[
                    buf_entry(0, &params_buf),
                    buf_entry(1, &bufs[k]),
                    buf_entry(2, &bufs[1 - k]),
                    buf_entry(3, &mask_buf),
                ],
            )
        });
        let bg_init = [0usize, 1].map(|k| {
            bg(
                &p_init,
                &[buf_entry(0, &params_buf), buf_entry(2, &bufs[k])],
            )
        });
        let bg_force = [0usize, 1].map(|k| {
            bg(
                &p_force,
                &[
                    buf_entry(0, &params_buf),
                    buf_entry(1, &bufs[k]),
                    buf_entry(3, &mask_buf),
                    buf_entry(4, &partials),
                ],
            )
        });
        let bg_final = bg(
            &p_final,
            &[
                buf_entry(0, &params_buf),
                buf_entry(4, &partials),
                buf_entry(5, &stats_buf),
            ],
        );
        let bg_slice = [0usize, 1].map(|k| {
            bg(
                &p_slice,
                &[
                    buf_entry(0, &params_buf),
                    buf_entry(1, &bufs[k]),
                    buf_entry(3, &mask_buf),
                    buf_entry(6, &slice_buf),
                ],
            )
        });

        let bg_mass = [0usize, 1].map(|k| {
            bg(
                &p_mass,
                &[
                    buf_entry(0, &params_buf),
                    buf_entry(1, &bufs[k]),
                    buf_entry(3, &mask_buf),
                    buf_entry(4, &partials),
                ],
            )
        });

        if let Some(e) = val_scope.pop().await {
            return Err(SolverError::Gpu(e.to_string()));
        }
        if let Some(e) = oom_scope.pop().await {
            return Err(SolverError::Gpu(e.to_string()));
        }

        let mut sim = Self {
            device,
            queue,
            cfg: config,
            params,
            params_buf,
            _bufs: bufs,
            _partials: partials,
            stats_buf,
            stats_staging,
            slice_buf,
            slice_staging,
            p_step,
            p_init,
            p_force,
            p_final,
            p_slice,
            p_mass,
            bg_step,
            bg_init,
            bg_force,
            bg_final,
            bg_slice,
            bg_mass,
            mass_staging,
            cur: 0,
            step_count: 0,
            generation: 0,
            pending: None,
            last_t: Instant::now(),
            last_step: 0,
            n_groups,
            lost,
            gpu_error,
        };
        sim.reset();
        Ok(sim)
    }

    /// Конфігурація, з якою створено симуляцію.
    pub fn config(&self) -> &SimulationConfig {
        &self.cfg
    }

    /// Розміри сітки `(nx, ny, nz)`.
    pub fn dims(&self) -> (u32, u32, u32) {
        (self.cfg.nx, self.cfg.ny, self.cfg.nz)
    }

    /// Розміри зрізу `(out_nx, out_ny)`; буфер містить `out_nx*out_ny*2` f32.
    pub fn slice_dims(&self) -> (u32, u32) {
        self.cfg.slice_dims()
    }

    /// Кількість виконаних кроків з моменту `new`/`reset`.
    pub fn step_count(&self) -> u64 {
        self.step_count
    }

    /// Поточна швидкість входу (решіткові одиниці).
    pub fn inlet_velocity(&self) -> f32 {
        self.params.u_in
    }

    /// Скидає поле до рівномірного потоку зі швидкістю входу; лічильник кроків = 0.
    /// Розрахунок, що був у польоті (читання сил), буде відкинуто.
    pub fn reset(&mut self) {
        let mut enc = self
            .device
            .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                label: Some("reset"),
            });
        let (gx, gy) = groups_xy(self.n_groups);
        for k in 0..2 {
            let mut pass = enc.begin_compute_pass(&Default::default());
            pass.set_pipeline(&self.p_init);
            pass.set_bind_group(0, &self.bg_init[k], &[]);
            pass.dispatch_workgroups(gx, gy, 1);
        }
        self.queue.submit([enc.finish()]);
        self.cur = 0;
        self.step_count = 0;
        self.last_step = 0;
        self.last_t = Instant::now();
        self.generation += 1;
    }

    /// Змінює швидкість входу на льоту (без перезапуску поля).
    pub fn set_inlet_velocity(&mut self, u: f32) -> Result<()> {
        if !(u.is_finite() && (0.0..=0.2).contains(&u)) {
            return Err(SolverError::InvalidConfig(
                "швидкість входу має бути в [0, 0.2]".into(),
            ));
        }
        self.params.u_in = u;
        self.queue
            .write_buffer(&self.params_buf, 0, bytemuck::bytes_of(&self.params));
        Ok(())
    }

    fn check_alive(&self) -> Result<()> {
        if let Some(m) = lock(&self.lost).clone() {
            return Err(SolverError::DeviceLost(m));
        }
        if let Some(m) = lock(&self.gpu_error).take() {
            return Err(SolverError::Gpu(m));
        }
        Ok(())
    }

    fn encode_steps(&mut self, enc: &mut wgpu::CommandEncoder, count: u64) {
        let (gx, gy) = groups_xy(self.n_groups);
        for _ in 0..count {
            let mut pass = enc.begin_compute_pass(&Default::default());
            pass.set_pipeline(&self.p_step);
            pass.set_bind_group(0, &self.bg_step[self.cur], &[]);
            pass.dispatch_workgroups(gx, gy, 1);
            drop(pass);
            self.cur ^= 1;
        }
    }

    fn encode_force_reduce(&self, enc: &mut wgpu::CommandEncoder) {
        let (gx, gy) = groups_xy(self.n_groups);
        {
            let mut pass = enc.begin_compute_pass(&Default::default());
            pass.set_pipeline(&self.p_force);
            pass.set_bind_group(0, &self.bg_force[self.cur], &[]);
            pass.dispatch_workgroups(gx, gy, 1);
        }
        {
            let mut pass = enc.begin_compute_pass(&Default::default());
            pass.set_pipeline(&self.p_final);
            pass.set_bind_group(0, &self.bg_final, &[]);
            pass.dispatch_workgroups(1, 1, 1);
        }
        enc.copy_buffer_to_buffer(&self.stats_buf, 0, &self.stats_staging, 0, 16);
    }

    /// Виконує `n` кроків. Асинхронне читання сил (редукція на GPU + `map_async`)
    /// запускається рівно на кроках, кратних `force_readback_interval`, якщо
    /// попереднє читання вже забрано через [`poll_stats`](Self::poll_stats).
    /// Не блокує очікуванням GPU.
    pub fn step(&mut self, n: u32) -> Result<()> {
        self.check_alive()?;
        let k = u64::from(self.cfg.force_readback_interval);
        let mut remaining = u64::from(n);
        while remaining > 0 {
            let to_boundary = k - (self.step_count % k);
            let chunk = remaining.min(to_boundary).min(MAX_STEPS_PER_SUBMIT);
            let mut enc = self
                .device
                .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                    label: Some("steps"),
                });
            self.encode_steps(&mut enc, chunk);
            self.step_count += chunk;
            let readback = self.step_count.is_multiple_of(k) && self.pending.is_none();
            if readback {
                self.encode_force_reduce(&mut enc);
            }
            self.queue.submit([enc.finish()]);
            if readback {
                let slot = Arc::new(MapSlot::default());
                let s2 = slot.clone();
                self.stats_staging
                    .slice(..)
                    .map_async(wgpu::MapMode::Read, move |r| {
                        s2.complete(r.map_err(|e| e.to_string()));
                    });
                self.pending = Some(Pending {
                    slot,
                    generation: self.generation,
                    step: self.step_count,
                });
            }
            remaining -= chunk;
        }
        // Неблокуюче просування колбеків (на WebGPU — no-op).
        let _ = self.device.poll(wgpu::PollType::Poll);
        Ok(())
    }

    /// Неблокуюче перевіряє, чи готове чергове читання сил.
    ///
    /// * `Ok(Some(stats))` — нові скаляри;
    /// * `Ok(None)` — ще не готово або читання не запитано;
    /// * `Err(NonFinite | Diverged)` — поле зіпсовано, UI має запропонувати `reset`.
    pub fn poll_stats(&mut self) -> Result<Option<Stats>> {
        self.check_alive()?;
        let _ = self.device.poll(wgpu::PollType::Poll);
        let Some(p) = self.pending.as_ref() else {
            return Ok(None);
        };
        let Some(res) = p.slot.take() else {
            return Ok(None);
        };
        let (generation, step) = (p.generation, p.step);
        self.pending = None;
        res.map_err(SolverError::Readback)?;
        // Staging завжди unmap-иться, навіть якщо get_mapped_range повернув помилку.
        let vals: [f32; 4] = read_mapped_f32::<4>(&self.stats_staging)?;
        if generation != self.generation {
            return Ok(None); // застаріле читання до reset()
        }
        let [fx, fy, nonfinite, unstable] = vals;
        if nonfinite > 0.5 || !fx.is_finite() || !fy.is_finite() {
            return Err(SolverError::NonFinite {
                step,
                cells: nonfinite.max(0.0) as u32,
            });
        }
        if unstable > 0.5 {
            return Err(SolverError::Diverged {
                step,
                cells: unstable as u32,
            });
        }
        let now = Instant::now();
        let dt = now.duration_since(self.last_t).as_secs_f64();
        let cells = f64::from(self.params.n_cells);
        let mlups = if dt > 0.0 {
            (cells * step.saturating_sub(self.last_step) as f64 / dt / 1e6) as f32
        } else {
            0.0
        };
        self.last_t = now;
        self.last_step = step;
        let u = self.params.u_in;
        let norm = 0.5 * u * u * self.cfg.char_length_cells;
        let (cd, cl) = if norm > 1e-12 {
            (fx / norm, fy / norm)
        } else {
            (0.0, 0.0)
        };
        Ok(Some(Stats {
            step,
            cd,
            cl,
            fx,
            fy,
            mlups,
        }))
    }

    /// Зріз поля швидкості (площина `z = nz/2`), знижена роздільна здатність.
    ///
    /// Формат: `Vec<f32>` довжиною `out_nx * out_ny * 2`, interleaved
    /// `(ux, uy)`, індекс `2 * (ox + out_nx * oy)`, `oy` зростає з y; одиниці —
    /// решіткові (`u / u_inlet` дає безрозмірну швидкість). Тверді комірки = 0.
    /// Кожен вихідний піксель — середнє по блоку `slice_stride²` рідких комірок.
    pub async fn read_velocity_slice(&mut self) -> Result<Vec<f32>> {
        self.check_alive()?;
        let (ox, oy) = self.cfg.slice_dims();
        let bytes = u64::from(ox) * u64::from(oy) * 8;
        let groups = (ox * oy).div_ceil(WG);
        let (gx, gy) = groups_xy(groups);
        let mut enc = self
            .device
            .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                label: Some("slice"),
            });
        {
            let mut pass = enc.begin_compute_pass(&Default::default());
            pass.set_pipeline(&self.p_slice);
            pass.set_bind_group(0, &self.bg_slice[self.cur], &[]);
            pass.dispatch_workgroups(gx, gy, 1);
        }
        enc.copy_buffer_to_buffer(&self.slice_buf, 0, &self.slice_staging, 0, bytes);
        self.queue.submit([enc.finish()]);

        let slot = Arc::new(MapSlot::default());
        let s2 = slot.clone();
        self.slice_staging
            .slice(..)
            .map_async(wgpu::MapMode::Read, move |r| {
                s2.complete(r.map_err(|e| e.to_string()));
            });
        #[cfg(not(target_arch = "wasm32"))]
        {
            let _ = self.device.poll(wgpu::PollType::wait_indefinitely());
        }
        MapWait(slot).await.map_err(SolverError::Readback)?;
        let raw = read_mapped_bytes(&self.slice_staging, bytes);
        self.check_alive()?;
        let out: Vec<f32> = raw?
            .chunks_exact(4)
            .map(|c| f32::from_le_bytes([c[0], c[1], c[2], c[3]]))
            .collect();
        Ok(out)
    }

    /// Діагностика: сумарна маса `sum(rho)` по рідких комірках та їх кількість
    /// `(mass, fluid_cells)`. Редукція виконується на GPU; на CPU повертаються
    /// лише два скаляри. Призначено для тестів збереження маси.
    pub async fn read_total_mass(&mut self) -> Result<(f64, u64)> {
        self.check_alive()?;
        let (gx, gy) = groups_xy(self.n_groups);
        let mut enc = self
            .device
            .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                label: Some("mass"),
            });
        {
            let mut pass = enc.begin_compute_pass(&Default::default());
            pass.set_pipeline(&self.p_mass);
            pass.set_bind_group(0, &self.bg_mass[self.cur], &[]);
            pass.dispatch_workgroups(gx, gy, 1);
        }
        {
            let mut pass = enc.begin_compute_pass(&Default::default());
            pass.set_pipeline(&self.p_final);
            pass.set_bind_group(0, &self.bg_final, &[]);
            pass.dispatch_workgroups(1, 1, 1);
        }
        enc.copy_buffer_to_buffer(&self.stats_buf, 0, &self.mass_staging, 0, 16);
        self.queue.submit([enc.finish()]);

        let slot = Arc::new(MapSlot::default());
        let s2 = slot.clone();
        self.mass_staging
            .slice(..)
            .map_async(wgpu::MapMode::Read, move |r| {
                s2.complete(r.map_err(|e| e.to_string()));
            });
        #[cfg(not(target_arch = "wasm32"))]
        {
            let _ = self.device.poll(wgpu::PollType::wait_indefinitely());
        }
        MapWait(slot).await.map_err(SolverError::Readback)?;
        let vals: [f32; 2] = read_mapped_f32::<2>(&self.mass_staging)?;
        self.check_alive()?;
        Ok((f64::from(vals[0]), vals[1] as u64))
    }
}
