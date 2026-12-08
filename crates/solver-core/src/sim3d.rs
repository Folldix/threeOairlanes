//! 3D LBM D3Q19 на GPU: злитий collide+stream, макрополя у 3D-текстури, трасери,
//! редукція сил (Cd/Cl/Cs) та зрізи у зниженій роздільності.
//!
//! Усе поле лишається на GPU. Назовні: скаляри ([`Stats3D`]), 2D-зрізи
//! ([`SliceData`]) та компактний буфер позицій трасерів.

use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};

use bytemuck::{Pod, Zeroable};
use web_time::Instant;

use crate::config::Collision;
use crate::config3d::{
    Config3D, RE_CELL_TRT_RISK, SliceAxis, SliceData, SliceFormat, SliceRequest, Stats3D, WallBoundary,
    validate_angles, validate_inlet,
};
use crate::error::{Result, SolverError};
use crate::lattice::{self, Q};
use crate::sim::{
    MAX_STEPS_PER_SUBMIT, MapSlot, MapWait, ROW_STRIDE, TRT_MAGIC, WG, buf_entry, groups_xy, lock,
    read_mapped_bytes, read_mapped_f32,
};

fn tex_entry(binding: u32, v: &wgpu::TextureView) -> wgpu::BindGroupEntry<'_> {
    wgpu::BindGroupEntry {
        binding,
        resource: wgpu::BindingResource::TextureView(v),
    }
}

const WGSL_BODY: &str = include_str!("shaders/d3q19.wgsl");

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
    z_mode: u32,
    omega_p: f32,
    omega_m: f32,
    ux: f32,
    uy: f32,
    uz: f32,
    speed: f32,
    cp_scale: f32,
    stride: u32,
    slice_axis: u32,
    slice_index: u32,
    slice_field: u32,
    slice_format: u32,
    out_w: u32,
    out_h: u32,
    out_total: u32,
    out_words: u32,
    n_particles: u32,
    rng_seed: u32,
    particle_dt: f32,
    max_age: f32,
    /// Поріг `|u|²` для підрахунку комірок із `Re_cell > 7`: `(7ν)²`.
    risk_u2: f32,
    pad: [u32; 3],
}

/// 3D-текстури макрополів (на пристрої симуляції), оновлюються [`Simulation3D::run_macro_pass`].
///
/// * `velocity`: `rgba16float`, `(ux, uy, uz, solid)`, решіткові одиниці; `solid = 1` у тілі;
/// * `vorticity`: `rgba16float`, `(ωx, ωy, ωz, |ω|)`, решіткові одиниці (1/крок);
/// * `density`: `r32float`, `ρ` (для `Cp = 2(ρ−1)/(3U²)`; f16 тут не годиться: ~3 знаки
///   точності, а `ρ−1 ~ 1e-3`).
///
/// Усі — `D3`, розмір `nx × ny × nz`, usage: `STORAGE_BINDING | TEXTURE_BINDING | COPY_SRC`.
/// Формати обрано сумісними з WebGPU (write-only storage: `rgba16float`, `r32float`).
pub struct MacroTextures {
    pub velocity: wgpu::Texture,
    pub vorticity: wgpu::Texture,
    pub density: wgpu::Texture,
}

struct ParticleRes {
    buf: wgpu::Buffer,
    staging: wgpu::Buffer,
    p_advect: wgpu::ComputePipeline,
    p_init: wgpu::ComputePipeline,
    bg_init: wgpu::BindGroup,
    bg_advect: [wgpu::BindGroup; 2],
    groups: u32,
}

struct MacroRes {
    tex: MacroTextures,
    p_macro: wgpu::ComputePipeline,
    bg: [wgpu::BindGroup; 2],
}

struct Pending {
    slot: Arc<MapSlot>,
    generation: u64,
    step: u64,
    /// Швидкість входу та напрями вітрових осей на момент зняття.
    speed: f32,
    d: [f32; 3],
    l: [f32; 3],
    s: [f32; 3],
}

/// LBM-симуляція D3Q19 на GPU.
///
/// Не `Sync`; методи з `&mut self` викликати послідовно (у вебі — з одного Web Worker).
pub struct Simulation3D {
    device: wgpu::Device,
    queue: wgpu::Queue,
    cfg: Config3D,
    params: Params,
    params_buf: wgpu::Buffer,
    /// Кількість відправлених, але ще не завершених GPU порцій (`submit`).
    in_flight: Arc<AtomicU32>,
    _bufs: [wgpu::Buffer; 2],
    _mask: wgpu::Buffer,
    _partials: wgpu::Buffer,
    stats_buf: wgpu::Buffer,
    stats_staging: wgpu::Buffer,
    aux_staging: wgpu::Buffer,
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
    particles: Option<ParticleRes>,
    macros: Option<MacroRes>,
    cur: usize,
    step_count: u64,
    generation: u64,
    pending: Option<Pending>,
    last_t: Instant,
    last_step: u64,
    n_groups: u32,
    allocated_bytes: u64,
    lost: Arc<Mutex<Option<String>>>,
    gpu_error: Arc<Mutex<Option<String>>>,
}

fn wgsl_source() -> String {
    let mut s = lattice::wgsl_header();
    s.push_str(&lattice::wgsl_step_fn());
    s.push_str(WGSL_BODY);
    s
}

/// Максимум комірок, які вміщує буфер популяцій за лімітами пристрою.
pub fn max_cells_for_device(limits: &wgpu::Limits) -> u64 {
    let bytes = limits
        .max_storage_buffer_binding_size
        .min(limits.max_buffer_size);
    bytes / (Q as u64 * 4)
}

fn inlet_vector(speed: f32, alpha: f32, beta: f32) -> [f32; 3] {
    let d = aerotunnel_geometry::flow_direction(alpha, beta);
    [speed * d[0], speed * d[1], speed * d[2]]
}

fn cp_scale(speed: f32) -> f32 {
    if speed > 1e-6 {
        2.0 / (3.0 * speed * speed)
    } else {
        0.0
    }
}

impl Simulation3D {
    /// Створює симуляцію. Валідація розмірів/лімітів виконується ДО алокацій GPU-буферів;
    /// стан ініціалізується рівномірним потоком зі швидкістю входу (з урахуванням кутів).
    pub async fn new(
        device: wgpu::Device,
        queue: wgpu::Queue,
        config: Config3D,
    ) -> Result<Self> {
        config.validate()?;
        let limits = device.limits();
        let n_cells = Config3D::cells(config.nx, config.ny, config.nz).unwrap_or(u64::MAX);
        let max_cells = max_cells_for_device(&limits);
        if n_cells > max_cells {
            return Err(SolverError::OutOfMemory(format!(
                "сітка {}x{}x{} = {n_cells} комірок потребує {} байт на буфер популяцій, \
                 ліміт пристрою {} байт",
                config.nx,
                config.ny,
                config.nz,
                n_cells * Q as u64 * 4,
                max_cells * Q as u64 * 4
            )));
        }
        let max_tex = limits.max_texture_dimension_3d;
        if config.macro_textures && config.nx.max(config.ny).max(config.nz) > max_tex {
            return Err(SolverError::InvalidConfig(format!(
                "macro_textures: розмір сітки перевищує max_texture_dimension_3d = {max_tex}"
            )));
        }
        let n = n_cells as usize;
        let n_cells_u32 = n_cells as u32;
        let f_bytes = n_cells * Q as u64 * 4;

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
                size: size.max(16),
                usage: wgpu::BufferUsages::STORAGE | extra,
                mapped_at_creation: false,
            })
        };
        let staging = |label: &str, size: u64| {
            device.create_buffer(&wgpu::BufferDescriptor {
                label: Some(label),
                size: size.max(16),
                usage: wgpu::BufferUsages::MAP_READ | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            })
        };

        let n_groups = n_cells_u32.div_ceil(WG);
        let max_slice_px = [SliceAxis::Xy, SliceAxis::Xz, SliceAxis::Yz]
            .into_iter()
            .map(|a| {
                let (w, h) = config.slice_dims(a);
                u64::from(w) * u64::from(h)
            })
            .max()
            .unwrap_or(1);
        let slice_bytes = max_slice_px * 4;

        let tau = config.tau();
        let omega_p = 1.0 / tau;
        let omega_m = match config.collision {
            Collision::Bgk => omega_p,
            Collision::Trt => 1.0 / (0.5 + TRT_MAGIC / (tau - 0.5)),
        };
        let wall_code = |w: WallBoundary| match w {
            WallBoundary::Periodic => 0,
            WallBoundary::FreeSlip => 1,
            WallBoundary::NoSlip => 2,
            WallBoundary::Freestream => 3,
        };
        let (y_code, z_code) = (wall_code(config.wall_y()), wall_code(config.wall_z()));
        let uv = inlet_vector(
            config.u_inlet_lattice,
            config.angle_of_attack_deg,
            config.sideslip_deg,
        );
        let params = Params {
            nx: config.nx,
            ny: config.ny,
            nz: config.nz,
            n_cells: n_cells_u32,
            row_stride: ROW_STRIDE,
            n_partials: n_groups,
            y_mode: y_code,
            z_mode: z_code,
            omega_p,
            omega_m,
            ux: uv[0],
            uy: uv[1],
            uz: uv[2],
            speed: config.u_inlet_lattice,
            cp_scale: cp_scale(config.u_inlet_lattice),
            stride: config.slice_stride,
            slice_axis: 0,
            slice_index: 0,
            slice_field: 0,
            slice_format: 0,
            out_w: 1,
            out_h: 1,
            out_total: 1,
            out_words: 1,
            n_particles: config.particle_count,
            rng_seed: 1,
            particle_dt: 1.0,
            max_age: config.particle_lifetime_steps as f32,
            risk_u2: (RE_CELL_TRT_RISK * config.nu_lattice).powi(2),
            pad: [0; 3],
        };

        let params_buf = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("params3d"),
            size: std::mem::size_of::<Params>() as u64,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let bufs = [
            storage("f3_a", f_bytes, wgpu::BufferUsages::empty()),
            storage("f3_b", f_bytes, wgpu::BufferUsages::empty()),
        ];
        let mask_bytes = (n as u64).div_ceil(4) * 4;
        let mask_buf = storage("mask3", mask_bytes, wgpu::BufferUsages::COPY_DST);
        let partials = storage(
            "partials3",
            u64::from(n_groups) * 32,
            wgpu::BufferUsages::empty(),
        );
        let stats_buf = storage("stats3", 32, wgpu::BufferUsages::COPY_SRC);
        let slice_buf = storage("slice3", slice_bytes, wgpu::BufferUsages::COPY_SRC);
        let stats_staging = staging("stats3_staging", 32);
        let aux_staging = staging("aux3_staging", 32);
        let slice_staging = staging("slice3_staging", slice_bytes);

        // Маска: 1 байт на комірку, упакована little-endian по 4 у u32 (WGSL).
        let mut packed = vec![0u8; mask_bytes as usize];
        for (dst, src) in packed.iter_mut().zip(&config.obstacle_mask) {
            *dst = u8::from(*src != 0);
        }
        queue.write_buffer(&mask_buf, 0, &packed);
        drop(packed);
        queue.write_buffer(&params_buf, 0, bytemuck::bytes_of(&params));

        let module = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("d3q19"),
            source: wgpu::ShaderSource::Wgsl(wgsl_source().into()),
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
        let p_slice = pipe("slice_pack");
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

        let mut allocated = 2 * f_bytes + mask_bytes + u64::from(n_groups) * 32 + slice_bytes * 2;

        // Трасери.
        let particles = if config.particle_count > 0 {
            let bytes = u64::from(config.particle_count) * 16;
            let buf = device.create_buffer(&wgpu::BufferDescriptor {
                label: Some("particles"),
                size: bytes,
                usage: wgpu::BufferUsages::STORAGE
                    | wgpu::BufferUsages::VERTEX
                    | wgpu::BufferUsages::COPY_SRC,
                mapped_at_creation: false,
            });
            let st = staging("particles_staging", bytes);
            allocated += 2 * bytes;
            let p_pinit = pipe("particles_init");
            let p_advect = pipe("particles_advect");
            let bg_pinit = bg(&p_pinit, &[buf_entry(0, &params_buf), buf_entry(10, &buf)]);
            let bg_advect = [0usize, 1].map(|k| {
                bg(
                    &p_advect,
                    &[
                        buf_entry(0, &params_buf),
                        buf_entry(1, &bufs[k]),
                        buf_entry(3, &mask_buf),
                        buf_entry(10, &buf),
                    ],
                )
            });
            Some(ParticleRes {
                buf,
                staging: st,
                p_advect,
                p_init: p_pinit,
                bg_init: bg_pinit,
                bg_advect,
                groups: config.particle_count.div_ceil(WG),
            })
        } else {
            None
        };

        // Макро-текстури.
        let macros = if config.macro_textures {
            let mk = |label: &str, format: wgpu::TextureFormat| {
                device.create_texture(&wgpu::TextureDescriptor {
                    label: Some(label),
                    size: wgpu::Extent3d {
                        width: config.nx,
                        height: config.ny,
                        depth_or_array_layers: config.nz,
                    },
                    mip_level_count: 1,
                    sample_count: 1,
                    dimension: wgpu::TextureDimension::D3,
                    format,
                    usage: wgpu::TextureUsages::STORAGE_BINDING
                        | wgpu::TextureUsages::TEXTURE_BINDING
                        | wgpu::TextureUsages::COPY_SRC,
                    view_formats: &[],
                    texture_binding_view_dimension: None,
                })
            };
            let tex = MacroTextures {
                velocity: mk("macro_velocity", wgpu::TextureFormat::Rgba16Float),
                vorticity: mk("macro_vorticity", wgpu::TextureFormat::Rgba16Float),
                density: mk("macro_density", wgpu::TextureFormat::R32Float),
            };
            allocated += n_cells * lattice::BYTES_PER_CELL_MACRO_TEXTURES;
            let p_macro = pipe("macro_fields");
            let views = [
                tex.velocity.create_view(&Default::default()),
                tex.vorticity.create_view(&Default::default()),
                tex.density.create_view(&Default::default()),
            ];
            let bgm = [0usize, 1].map(|k| {
                bg(
                    &p_macro,
                    &[
                        buf_entry(0, &params_buf),
                        buf_entry(1, &bufs[k]),
                        buf_entry(3, &mask_buf),
                        tex_entry(7, &views[0]),
                        tex_entry(8, &views[1]),
                        tex_entry(9, &views[2]),
                    ],
                )
            });
            Some(MacroRes {
                tex,
                p_macro,
                bg: bgm,
            })
        } else {
            None
        };

        if let Some(e) = val_scope.pop().await {
            return Err(SolverError::Gpu(e.to_string()));
        }
        if let Some(e) = oom_scope.pop().await {
            return Err(SolverError::OutOfMemory(e.to_string()));
        }

        let mut sim = Self {
            device,
            queue,
            cfg: config,
            params,
            params_buf,
            in_flight: Arc::new(AtomicU32::new(0)),
            _bufs: bufs,
            _mask: mask_buf,
            _partials: partials,
            stats_buf,
            stats_staging,
            aux_staging,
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
            particles,
            macros,
            cur: 0,
            step_count: 0,
            generation: 0,
            pending: None,
            last_t: Instant::now(),
            last_step: 0,
            n_groups,
            allocated_bytes: allocated,
            lost,
            gpu_error,
        };
        sim.reset();
        Ok(sim)
    }

    /// Конфігурація (кути/швидкість на льоту відображаються у `angles()`/`inlet_velocity()`).
    pub fn config(&self) -> &Config3D {
        &self.cfg
    }

    /// `(nx, ny, nz)`.
    pub fn dims(&self) -> (u32, u32, u32) {
        (self.cfg.nx, self.cfg.ny, self.cfg.nz)
    }

    /// Розмір зрізу `(w, h)` для площини (з урахуванням `slice_stride`).
    pub fn slice_dims(&self, axis: SliceAxis) -> (u32, u32) {
        self.cfg.slice_dims(axis)
    }

    pub fn step_count(&self) -> u64 {
        self.step_count
    }

    /// Поточна швидкість входу `|u|` (решіткові одиниці).
    pub fn inlet_velocity(&self) -> f32 {
        self.params.speed
    }

    /// Поточні кути `(alpha_deg, beta_deg)`.
    pub fn angles(&self) -> (f32, f32) {
        (self.cfg.angle_of_attack_deg, self.cfg.sideslip_deg)
    }

    /// Фактично виділено відеопам'яті (байти, без службових дрібниць).
    pub fn allocated_bytes(&self) -> u64 {
        self.allocated_bytes
    }

    /// Макро-текстури (лише якщо `macro_textures = true`).
    pub fn macro_textures(&self) -> Option<&MacroTextures> {
        self.macros.as_ref().map(|m| &m.tex)
    }

    /// Буфер позицій трасерів на GPU: `array<vec4<f32>>`, `(x, y, z, age)`, у координатах
    /// комірок; usage `STORAGE | VERTEX | COPY_SRC` (для рендера на тому ж пристрої).
    pub fn particle_buffer(&self) -> Option<&wgpu::Buffer> {
        self.particles.as_ref().map(|p| &p.buf)
    }

    /// Пристрій (для споживачів на тому ж пристрої: рендер текстур/трасерів, тести).
    pub fn device(&self) -> &wgpu::Device {
        &self.device
    }

    pub fn queue(&self) -> &wgpu::Queue {
        &self.queue
    }

    fn write_params(&self) {
        self.queue
            .write_buffer(&self.params_buf, 0, bytemuck::bytes_of(&self.params));
    }

    fn refresh_inlet(&mut self) {
        let u = inlet_vector(
            self.params.speed,
            self.cfg.angle_of_attack_deg,
            self.cfg.sideslip_deg,
        );
        self.params.ux = u[0];
        self.params.uy = u[1];
        self.params.uz = u[2];
        self.params.cp_scale = cp_scale(self.params.speed);
        self.write_params();
    }

    /// Скидає поле до рівномірного потоку (поточні швидкість/кути); лічильник кроків = 0;
    /// трасери розсіюються по домену.
    pub fn reset(&mut self) {
        let mut enc = self
            .device
            .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                label: Some("reset3"),
            });
        let (gx, gy) = groups_xy(self.n_groups);
        for k in 0..2 {
            let mut pass = enc.begin_compute_pass(&Default::default());
            pass.set_pipeline(&self.p_init);
            pass.set_bind_group(0, &self.bg_init[k], &[]);
            pass.dispatch_workgroups(gx, gy, 1);
        }
        self.params.rng_seed = self.params.rng_seed.wrapping_add(1);
        self.write_params();
        if let Some(pr) = &self.particles {
            let mut pass = enc.begin_compute_pass(&Default::default());
            pass.set_pipeline(&pr.p_init);
            pass.set_bind_group(0, &pr.bg_init, &[]);
            let (px, py) = groups_xy(pr.groups);
            pass.dispatch_workgroups(px, py, 1);
        }
        self.queue.submit([enc.finish()]);
        self.cur = 0;
        self.step_count = 0;
        self.last_step = 0;
        self.last_t = Instant::now();
        self.generation += 1;
    }

    /// Змінює модуль швидкості входу на льоту (без реаллокації та перезапуску).
    pub fn set_inlet_velocity(&mut self, u: f32) -> Result<()> {
        validate_inlet(u)?;
        self.params.speed = u;
        self.cfg.u_inlet_lattice = u;
        self.refresh_inlet();
        Ok(())
    }

    /// Змінює кути атаки/ковзання (градуси, |кут| <= 60) на льоту: обертається ВЕКТОР
    /// швидкості на вході (маска і буфери не чіпаються). Нові умови поширюються
    /// по домену за ~`nx/u` кроків.
    pub fn set_angles(&mut self, alpha_deg: f32, beta_deg: f32) -> Result<()> {
        validate_angles(alpha_deg, beta_deg)?;
        self.cfg.angle_of_attack_deg = alpha_deg;
        self.cfg.sideslip_deg = beta_deg;
        self.refresh_inlet();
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

    fn encode_reduce(&self, enc: &mut wgpu::CommandEncoder, force: bool, dst: &wgpu::Buffer) {
        let (gx, gy) = groups_xy(self.n_groups);
        {
            let mut pass = enc.begin_compute_pass(&Default::default());
            if force {
                pass.set_pipeline(&self.p_force);
                pass.set_bind_group(0, &self.bg_force[self.cur], &[]);
            } else {
                pass.set_pipeline(&self.p_mass);
                pass.set_bind_group(0, &self.bg_mass[self.cur], &[]);
            }
            pass.dispatch_workgroups(gx, gy, 1);
        }
        {
            let mut pass = enc.begin_compute_pass(&Default::default());
            pass.set_pipeline(&self.p_final);
            pass.set_bind_group(0, &self.bg_final, &[]);
            pass.dispatch_workgroups(1, 1, 1);
        }
        enc.copy_buffer_to_buffer(&self.stats_buf, 0, dst, 0, 32);
    }

    /// Реєструє щойно відправлену порцію у лічильнику «в польоті».
    fn track_submit(&self) {
        self.in_flight.fetch_add(1, Ordering::AcqRel);
        let c = self.in_flight.clone();
        self.queue.on_submitted_work_done(move || {
            c.fetch_sub(1, Ordering::AcqRel);
        });
    }

    /// Скільки порцій кроків відправлено в чергу GPU й ще не завершено (backpressure).
    pub fn in_flight(&self) -> u32 {
        self.in_flight.load(Ordering::Acquire)
    }

    /// Чекає завершення УСІЇ відправленої роботи GPU (нативно блокує потік у `poll`,
    /// у WASM віддає керування циклу подій).
    pub async fn wait_idle(&self) -> Result<()> {
        self.check_alive()?;
        let slot = Arc::new(MapSlot::default());
        let s2 = slot.clone();
        self.queue.on_submitted_work_done(move || {
            s2.complete(Ok(()));
        });
        #[cfg(not(target_arch = "wasm32"))]
        {
            let _ = self.device.poll(wgpu::PollType::wait_indefinitely());
        }
        MapWait(slot).await.map_err(SolverError::Readback)?;
        self.check_alive()
    }

    /// Як [`step`](Self::step), але з обмеженням: якщо в польоті вже `max_in_flight` порцій,
    /// спершу чекає завершення GPU (`max_in_flight >= 1`). Повертається одразу після
    /// відправки, не чекаючи власної порції.
    pub async fn step_bounded(&mut self, n: u32, max_in_flight: u32) -> Result<()> {
        while self.in_flight() >= max_in_flight.max(1) {
            self.wait_idle().await?;
        }
        self.step(n)
    }

    /// Виконує `n` кроків. Читання сил (редукція на GPU + `map_async`) запускається на
    /// кроках, кратних `force_readback_interval`, якщо попереднє вже забрано через
    /// [`poll_stats`](Self::poll_stats). Не блокує очікуванням GPU.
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
                    label: Some("steps3"),
                });
            self.encode_steps(&mut enc, chunk);
            self.step_count += chunk;
            let readback = self.step_count.is_multiple_of(k) && self.pending.is_none();
            if readback {
                self.encode_reduce(&mut enc, true, &self.stats_staging);
            }
            self.queue.submit([enc.finish()]);
            self.track_submit();
            if readback {
                let slot = Arc::new(MapSlot::default());
                let s2 = slot.clone();
                self.stats_staging
                    .slice(..)
                    .map_async(wgpu::MapMode::Read, move |r| {
                        s2.complete(r.map_err(|e| e.to_string()));
                    });
                let d = aerotunnel_geometry::flow_direction(
                    self.cfg.angle_of_attack_deg,
                    self.cfg.sideslip_deg,
                );
                let l = aerotunnel_geometry::lift_direction(d);
                let s = aerotunnel_geometry::side_direction(d, l);
                self.pending = Some(Pending {
                    slot,
                    generation: self.generation,
                    step: self.step_count,
                    speed: self.params.speed,
                    d,
                    l,
                    s,
                });
            }
            remaining -= chunk;
        }
        let _ = self.device.poll(wgpu::PollType::Poll);
        Ok(())
    }

    /// Неблокуюче перевіряє, чи готове чергове читання сил.
    ///
    /// * `Ok(Some(stats))` — нові скаляри;
    /// * `Ok(None)` — ще не готово або не запитано;
    /// * `Err(NonFinite | Diverged)` — поле зіпсовано, UI має запропонувати `reset`.
    pub fn poll_stats(&mut self) -> Result<Option<Stats3D>> {
        self.check_alive()?;
        let _ = self.device.poll(wgpu::PollType::Poll);
        let Some(pend) = self.pending.as_ref() else {
            return Ok(None);
        };
        let Some(res) = pend.slot.take() else {
            return Ok(None);
        };
        let Some(p) = self.pending.take() else {
            return Ok(None);
        };
        res.map_err(SolverError::Readback)?;
        // Staging завжди unmap-иться (див. read_mapped_f32).
        let v: [f32; 8] = read_mapped_f32::<8>(&self.stats_staging)?;
        if p.generation != self.generation {
            return Ok(None); // застаріле читання до reset()
        }
        let (fx, fy, fz, nonfinite, unstable) = (v[0], v[1], v[2], v[4], v[5]);
        let risk_cells = v[3].max(0.0).round() as u32;
        if nonfinite > 0.5 || !(fx.is_finite() && fy.is_finite() && fz.is_finite()) {
            return Err(SolverError::NonFinite {
                step: p.step,
                cells: nonfinite.max(0.0) as u32,
            });
        }
        if unstable > 0.5 {
            return Err(SolverError::Diverged {
                step: p.step,
                cells: unstable as u32,
            });
        }
        let now = Instant::now();
        let dt = now.duration_since(self.last_t).as_secs_f64();
        let cells = f64::from(self.params.n_cells);
        let mlups = if dt > 0.0 {
            (cells * p.step.saturating_sub(self.last_step) as f64 / dt / 1e6) as f32
        } else {
            0.0
        };
        self.last_t = now;
        self.last_step = p.step;
        let re_cell = p.speed.abs() / self.cfg.nu_lattice;
        let norm = 0.5 * p.speed * p.speed * self.cfg.ref_area_cells;
        let coef = |a: [f32; 3]| {
            if norm > 1e-12 {
                (fx * a[0] + fy * a[1] + fz * a[2]) / norm
            } else {
                0.0
            }
        };
        Ok(Some(Stats3D {
            step: p.step,
            cd: coef(p.d),
            cl: coef(p.l),
            cs: coef(p.s),
            fx,
            fy,
            fz,
            mlups,
            re_cell,
            trt_risk_cells: risk_cells,
            trt_risk: re_cell > RE_CELL_TRT_RISK || risk_cells > 0,
        }))
    }

    async fn map_and_read(&self, staging: &wgpu::Buffer, bytes: u64) -> Result<Vec<u8>> {
        let slot = Arc::new(MapSlot::default());
        let s2 = slot.clone();
        staging
            .slice(..bytes)
            .map_async(wgpu::MapMode::Read, move |r| {
                s2.complete(r.map_err(|e| e.to_string()));
            });
        #[cfg(not(target_arch = "wasm32"))]
        {
            let _ = self.device.poll(wgpu::PollType::wait_indefinitely());
        }
        MapWait(slot).await.map_err(SolverError::Readback)?;
        let raw = read_mapped_bytes(staging, bytes);
        self.check_alive()?;
        raw
    }

    /// 2D-зріз поля у зниженій роздільності (повне 3D-поле на CPU не копіюється).
    ///
    /// Формат: рядок за рядком, `index = ox + w * oy`, `(w, h) = slice_dims(axis)`;
    /// осі виходу: XY -> (x, y), XZ -> (x, z), YZ -> (y, z). `F32` або `F16` (сирі біти
    /// half) за `config.slice_format`. Кожен піксель — середнє по блоку
    /// `slice_stride²` РІДКИХ комірок; блок без рідини (тіло) = 0.
    pub async fn read_slice(&mut self, req: SliceRequest) -> Result<SliceData> {
        self.check_alive()?;
        let dim = self.cfg.normal_dim(req.axis);
        if req.index >= dim {
            return Err(SolverError::InvalidConfig(format!(
                "індекс зрізу {} поза діапазоном 0..{dim}",
                req.index
            )));
        }
        let (w, h) = self.cfg.slice_dims(req.axis);
        let total = w * h;
        let f16 = self.cfg.slice_format == SliceFormat::F16;
        let words = if f16 { total.div_ceil(2) } else { total };
        self.params.slice_axis = req.axis.code();
        self.params.slice_index = req.index;
        self.params.slice_field = req.field.code();
        self.params.slice_format = u32::from(f16);
        self.params.out_w = w;
        self.params.out_h = h;
        self.params.out_total = total;
        self.params.out_words = words;
        self.write_params();

        let (gx, gy) = groups_xy(words.div_ceil(WG));
        let bytes = u64::from(words) * 4;
        let mut enc = self
            .device
            .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                label: Some("slice3"),
            });
        {
            let mut pass = enc.begin_compute_pass(&Default::default());
            pass.set_pipeline(&self.p_slice);
            pass.set_bind_group(0, &self.bg_slice[self.cur], &[]);
            pass.dispatch_workgroups(gx, gy, 1);
        }
        enc.copy_buffer_to_buffer(&self.slice_buf, 0, &self.slice_staging, 0, bytes);
        self.queue.submit([enc.finish()]);
        let raw = self.map_and_read(&self.slice_staging, bytes).await?;
        let total = total as usize;
        if f16 {
            let v: Vec<u16> = raw
                .chunks_exact(2)
                .take(total)
                .map(|c| u16::from_le_bytes([c[0], c[1]]))
                .collect();
            Ok(SliceData::F16(v))
        } else {
            let v: Vec<f32> = raw
                .chunks_exact(4)
                .take(total)
                .map(|c| f32::from_le_bytes([c[0], c[1], c[2], c[3]]))
                .collect();
            Ok(SliceData::F32(v))
        }
    }

    /// Прохід `macro`: оновлює 3D-текстури (ρ, u, ω). Без `macro_textures` -> `InvalidConfig`.
    pub fn run_macro_pass(&mut self) -> Result<()> {
        self.check_alive()?;
        let Some(m) = &self.macros else {
            return Err(SolverError::InvalidConfig(
                "macro_textures вимкнено у конфігурації".into(),
            ));
        };
        let mut enc = self
            .device
            .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                label: Some("macro3"),
            });
        {
            let mut pass = enc.begin_compute_pass(&Default::default());
            pass.set_pipeline(&m.p_macro);
            pass.set_bind_group(0, &m.bg[self.cur], &[]);
            pass.dispatch_workgroups(
                self.cfg.nx.div_ceil(4),
                self.cfg.ny.div_ceil(4),
                self.cfg.nz.div_ceil(4),
            );
        }
        self.queue.submit([enc.finish()]);
        Ok(())
    }

    /// Прохід `particles`: адвекція трасерів (RK2, трилінійна інтерполяція) на `steps`
    /// кроків решітки вперед (типово — кількість кроків, зроблених з попереднього виклику).
    /// Перевипуск на вході (x = 0.5..1.5, випадкові y, z) при виході з домену, влученні в
    /// тіло, NaN або перевищенні `particle_lifetime_steps`.
    pub fn advect_particles(&mut self, steps: f32) -> Result<()> {
        self.check_alive()?;
        if !(steps.is_finite() && steps > 0.0 && steps <= 1000.0) {
            return Err(SolverError::InvalidConfig(
                "steps для адвекції має бути в (0, 1000]".into(),
            ));
        }
        let Some(pr) = &self.particles else {
            return Err(SolverError::InvalidConfig(
                "particle_count = 0: трасери вимкнено".into(),
            ));
        };
        self.params.particle_dt = steps;
        self.params.rng_seed = self.params.rng_seed.wrapping_add(1);
        self.queue
            .write_buffer(&self.params_buf, 0, bytemuck::bytes_of(&self.params));
        let mut enc = self
            .device
            .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                label: Some("advect"),
            });
        {
            let mut pass = enc.begin_compute_pass(&Default::default());
            pass.set_pipeline(&pr.p_advect);
            pass.set_bind_group(0, &pr.bg_advect[self.cur], &[]);
            let (gx, gy) = groups_xy(pr.groups);
            pass.dispatch_workgroups(gx, gy, 1);
        }
        self.queue.submit([enc.finish()]);
        Ok(())
    }

    /// Читає позиції перших `min(max_count, particle_count)` трасерів.
    ///
    /// Формат: `Vec<f32>` довжиною `4 * count`, `[x, y, z, age]` на частинку; `x,y,z` —
    /// координати в комірках (0..nx, 0..ny, 0..nz; центр комірки `i` = `i + 0.5`), `age` — вік
    /// у кроках решітки. Це єдине, що віддається з GPU про частинки.
    pub async fn read_particles(&mut self, max_count: u32) -> Result<Vec<f32>> {
        self.check_alive()?;
        let Some(pr) = &self.particles else {
            return Err(SolverError::InvalidConfig(
                "particle_count = 0: трасери вимкнено".into(),
            ));
        };
        let count = max_count.min(self.cfg.particle_count);
        if count == 0 {
            return Ok(Vec::new());
        }
        let bytes = u64::from(count) * 16;
        let mut enc = self
            .device
            .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                label: Some("particles_read"),
            });
        enc.copy_buffer_to_buffer(&pr.buf, 0, &pr.staging, 0, bytes);
        self.queue.submit([enc.finish()]);
        let raw = self.map_and_read(&pr.staging, bytes).await?;
        Ok(raw
            .chunks_exact(4)
            .map(|c| f32::from_le_bytes([c[0], c[1], c[2], c[3]]))
            .collect())
    }

    /// Діагностика: `(mass, fluid_cells)`, `mass = Σρ` по рідких комірках (редукція на GPU).
    pub async fn read_total_mass(&mut self) -> Result<(f64, u64)> {
        self.check_alive()?;
        let mut enc = self
            .device
            .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                label: Some("mass3"),
            });
        self.encode_reduce(&mut enc, false, &self.aux_staging);
        self.queue.submit([enc.finish()]);
        let raw = self.map_and_read(&self.aux_staging, 32).await?;
        let v: Vec<f32> = raw
            .chunks_exact(4)
            .map(|c| f32::from_le_bytes([c[0], c[1], c[2], c[3]]))
            .collect();
        let dev = f64::from(v.get(6).copied().unwrap_or(0.0));
        let count = f64::from(v.get(7).copied().unwrap_or(0.0));
        Ok((count + dev, count as u64))
    }
}
