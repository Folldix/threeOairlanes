//! Конфігурація 3D-розв'язувача D3Q19 та типи зрізів/статистики.

use crate::config::Collision;
use crate::error::{Result, SolverError};
use crate::lattice::{BYTES_PER_CELL_CORE, BYTES_PER_CELL_MACRO_TEXTURES};

/// Максимальна швидкість входу (обмеження малих чисел Маха).
pub const MAX_INLET: f32 = 0.2;
/// Поріг коміркового числа Рейнольдса `Re_cell = |u|/ν` (решіткові одиниці), вище якого
/// TRT/BGK втрачає стійкість/точність (ν < |u|/7, тобто τ → 0.5).
pub const RE_CELL_TRT_RISK: f32 = 7.0;
/// Максимальна кількість частинок.
pub const MAX_PARTICLES: u32 = 1 << 20;

/// Умова на стінках труби (площини `y = 0, ny-1` та `z = 0, nz-1`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum WallBoundary {
    /// Дзеркальне відбиття (ковзання без тертя) — типово для віртуальної труби.
    #[default]
    FreeSlip,
    /// Прилипання (halfway bounce-back).
    NoSlip,
    /// Періодичність (квазі-необмежений потік; для валідації).
    Periodic,
    /// Дальнє поле (відкрита межа): вхідні популяції = рівновага з `ρ = 1` (тиск `p∞`),
    /// ТАНГЕНЦІАЛЬНИМИ компонентами швидкості набігаючого потоку (з урахуванням кутів
    /// атаки/ковзання) та НОРМАЛЬНОЮ компонентою, екстрапольованою зсередини
    /// (нульовий градієнт, Neumann). Нормальна швидкість не нав'язується, тож збурення
    /// (витіснення тілом, слід) вільно виходять через межу, а рівномірний похилий потік
    /// (ненульова нормальна компонента `U sin α`) зберігається. Раніше на межі задавався
    /// повний вектор `U∞` (Діріхле), що блокувало витіснення й давало паразитний опір.
    /// ОБОВ'ЯЗКОВО для ненульових кутів: у закритій трубі (free/no-slip) вертикальний потік
    /// маси через стінки неможливий, тож обертання вектора входу не дає ефективного кута атаки.
    Freestream,
}

/// Формат зрізу.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum SliceFormat {
    #[default]
    F32,
    /// IEEE half; віддається як `u16`-біти (`Uint16Array`).
    F16,
}

/// Площина зрізу. Перша/друга осі = осі виходу (рядок за рядком).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SliceAxis {
    /// Площина XY при фіксованому `z = index`; вихід: `a = x`, `b = y`.
    Xy,
    /// Площина XZ при фіксованому `y = index`; вихід: `a = x`, `b = z`.
    Xz,
    /// Площина YZ при фіксованому `x = index`; вихід: `a = y`, `b = z`.
    Yz,
}

impl SliceAxis {
    pub(crate) fn code(self) -> u32 {
        match self {
            SliceAxis::Xy => 0,
            SliceAxis::Xz => 1,
            SliceAxis::Yz => 2,
        }
    }
    /// З рядка `"xy" | "xz" | "yz"`.
    pub fn parse(s: &str) -> Result<Self> {
        match s {
            "xy" => Ok(Self::Xy),
            "xz" => Ok(Self::Xz),
            "yz" => Ok(Self::Yz),
            o => Err(SolverError::InvalidConfig(format!("slice axis: {o}"))),
        }
    }
}

/// Поле для зрізу.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SliceField {
    /// `|u|`, решіткові одиниці (поділіть на `u_inlet` для безрозмірного).
    Speed,
    Ux,
    Uy,
    Uz,
    /// `Cp = (p - p∞) / (0.5 ρ∞ U²)`, `p = ρ/3`, `p∞ = 1/3`, `U` — поточна швидкість входу.
    Cp,
    /// `|ω|`, решіткові одиниці (1/крок); `ω* = ω·L/U` — безрозмірна.
    Vorticity,
    /// Знакова проєкція `ω` на нормаль зрізу (xy -> ωz, xz -> ωy, yz -> ωx), решіткові одиниці.
    VorticityNormal,
}

impl SliceField {
    pub(crate) fn code(self) -> u32 {
        match self {
            SliceField::Speed => 0,
            SliceField::Ux => 1,
            SliceField::Uy => 2,
            SliceField::Uz => 3,
            SliceField::Cp => 4,
            SliceField::Vorticity => 5,
            SliceField::VorticityNormal => 6,
        }
    }
    /// З рядка `"speed" | "ux" | "uy" | "uz" | "cp" | "vorticity" | "vorticityN"`.
    pub fn parse(s: &str) -> Result<Self> {
        match s {
            "speed" => Ok(Self::Speed),
            "ux" => Ok(Self::Ux),
            "uy" => Ok(Self::Uy),
            "uz" => Ok(Self::Uz),
            "cp" => Ok(Self::Cp),
            "vorticity" => Ok(Self::Vorticity),
            "vorticityN" => Ok(Self::VorticityNormal),
            o => Err(SolverError::InvalidConfig(format!("slice field: {o}"))),
        }
    }
}

/// Запит зрізу.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SliceRequest {
    pub axis: SliceAxis,
    /// Індекс комірки вздовж осі, перпендикулярної площині (повна роздільність сітки, `0..dim`).
    pub index: u32,
    pub field: SliceField,
}

/// Дані зрізу.
#[derive(Debug, Clone, PartialEq)]
pub enum SliceData {
    F32(Vec<f32>),
    /// IEEE 754 half, сирі біти.
    F16(Vec<u16>),
}

impl SliceData {
    pub fn len(&self) -> usize {
        match self {
            SliceData::F32(v) => v.len(),
            SliceData::F16(v) => v.len(),
        }
    }
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

/// Конфігурація 3D-симуляції (решіткові одиниці: dx = dt = 1, ρ₀ = 1).
///
/// Осі: `x` — потік, `y` — вертикаль, `z` — розмах (див. `aerotunnel_geometry::transform`).
#[derive(Debug, Clone)]
pub struct Config3D {
    pub nx: u32,
    pub ny: u32,
    pub nz: u32,
    /// Решіткова кінематична в'язкість; `τ = 3ν + 0.5`.
    pub nu_lattice: f32,
    /// Модуль швидкості набігаючого потоку на вході (0..=0.2).
    pub u_inlet_lattice: f32,
    /// Кут атаки (градуси): обертання вектора швидкості на вході навколо `z`.
    pub angle_of_attack_deg: f32,
    /// Кут ковзання (градуси): обертання навколо `y`.
    pub sideslip_deg: f32,
    /// Маска перешкоди `nx*ny*nz` байт (1 = тверде), індекс `x + nx*(y + ny*z)`.
    pub obstacle_mask: Vec<u8>,
    /// Характерна довжина `L` у комірках (для Re).
    pub char_length_cells: f32,
    /// Опорна площа `A` у комірках² (для Cd/Cl/Cs).
    pub ref_area_cells: f32,
    /// Раз на скільки кроків запускати редукцію сил і `map_async` (K).
    pub force_readback_interval: u32,
    pub collision: Collision,
    pub wall_boundary: WallBoundary,
    /// Перевизначення умови на стінках `y` (`None` = `wall_boundary`).
    pub wall_boundary_y: Option<WallBoundary>,
    /// Перевизначення умови на стінках `z` (`None` = `wall_boundary`).
    pub wall_boundary_z: Option<WallBoundary>,
    /// Крок зниження роздільності зрізу (усереднення блоків `stride²`).
    pub slice_stride: u32,
    pub slice_format: SliceFormat,
    /// Кількість трасерів (0 = вимкнено).
    pub particle_count: u32,
    /// Максимальний вік трасера у кроках решітки (0 = необмежений); після нього — перевипуск на вході.
    pub particle_lifetime_steps: u32,
    /// Створити 3D-текстури макрополів (ρ, u, ω) для споживачів на тому ж пристрої.
    pub macro_textures: bool,
}

impl Config3D {
    pub fn new(nx: u32, ny: u32, nz: u32, obstacle_mask: Vec<u8>) -> Self {
        Self {
            nx,
            ny,
            nz,
            nu_lattice: 0.02,
            u_inlet_lattice: 0.05,
            angle_of_attack_deg: 0.0,
            sideslip_deg: 0.0,
            obstacle_mask,
            char_length_cells: 1.0,
            ref_area_cells: 1.0,
            force_readback_interval: 100,
            collision: Collision::Trt,
            wall_boundary: WallBoundary::FreeSlip,
            wall_boundary_y: None,
            wall_boundary_z: None,
            slice_stride: 1,
            slice_format: SliceFormat::F32,
            particle_count: 0,
            particle_lifetime_steps: 0,
            macro_textures: false,
        }
    }

    /// `τ = 3ν + 0.5`.
    pub fn tau(&self) -> f32 {
        3.0 * self.nu_lattice + 0.5
    }

    /// `Re = U·L/ν`.
    pub fn reynolds(&self) -> f32 {
        self.u_inlet_lattice * self.char_length_cells / self.nu_lattice
    }

    /// Ефективна умова на стінках `y`.
    pub fn wall_y(&self) -> WallBoundary {
        self.wall_boundary_y.unwrap_or(self.wall_boundary)
    }

    /// Ефективна умова на стінках `z`.
    pub fn wall_z(&self) -> WallBoundary {
        self.wall_boundary_z.unwrap_or(self.wall_boundary)
    }

    /// Комірковe число Рейнольдса за швидкістю входу: `Re_cell = |u|·Δx/ν` (Δx = 1).
    pub fn cell_reynolds(&self) -> f32 {
        self.u_inlet_lattice.abs() / self.nu_lattice
    }

    /// `true`, якщо `Re_cell` за входом перевищує [`RE_CELL_TRT_RISK`].
    pub fn trt_risk(&self) -> bool {
        self.cell_reynolds() > RE_CELL_TRT_RISK
    }

    /// Нефатальні попередження (UI показує їх, але симуляцію не блокує).
    pub fn validate_warnings(&self) -> Vec<String> {
        let mut w = Vec::new();
        let re = self.cell_reynolds();
        if re.is_finite() && re > RE_CELL_TRT_RISK {
            w.push(format!(
                "Re_cell = {re:.1} > {RE_CELL_TRT_RISK}: ризик нестійкості/осциляцій TRT \
                 (зменшіть швидкість входу, збільште в'язкість або подрібніть сітку)"
            ));
        }
        if self.tau() < 0.51 {
            w.push(format!("τ = {:.4} близько до 0.5: низька стійкість", self.tau()));
        }
        w
    }

    /// Кількість комірок без переповнення (`None` при переповненні `u64`).
    pub fn cells(nx: u32, ny: u32, nz: u32) -> Option<u64> {
        u64::from(nx)
            .checked_mul(u64::from(ny))?
            .checked_mul(u64::from(nz))
    }

    /// Оцінка відеопам'яті: `(комірки) * (153 B [+ 20 B текстури]) + частинки (16 B) + зріз`.
    /// Повертає `None` при переповненні.
    pub fn estimate_memory_bytes(
        nx: u32,
        ny: u32,
        nz: u32,
        macro_textures: bool,
        particles: u32,
    ) -> Option<u64> {
        let n = Self::cells(nx, ny, nz)?;
        let per = BYTES_PER_CELL_CORE
            + if macro_textures {
                BYTES_PER_CELL_MACRO_TEXTURES
            } else {
                0
            };
        n.checked_mul(per)?
            .checked_add(u64::from(particles) * 16 * 2)
    }

    /// Розмір виходу зрізу `(w, h)` для площини.
    pub fn slice_dims(&self, axis: SliceAxis) -> (u32, u32) {
        let s = self.slice_stride.max(1);
        let (a, b) = match axis {
            SliceAxis::Xy => (self.nx, self.ny),
            SliceAxis::Xz => (self.nx, self.nz),
            SliceAxis::Yz => (self.ny, self.nz),
        };
        (a.div_ceil(s), b.div_ceil(s))
    }

    /// Довжина dim вздовж осі, перпендикулярної площині.
    pub(crate) fn normal_dim(&self, axis: SliceAxis) -> u32 {
        match axis {
            SliceAxis::Xy => self.nz,
            SliceAxis::Xz => self.ny,
            SliceAxis::Yz => self.nx,
        }
    }

    /// Валідація БЕЗ жодних виділень (спершу `checked_mul`, потім довжина маски).
    pub fn validate(&self) -> Result<()> {
        let bad = |m: &str| Err(SolverError::InvalidConfig(m.to_string()));
        if self.nx < 4 || self.ny < 3 || self.nz < 3 {
            return bad("потрібно nx >= 4, ny >= 3, nz >= 3");
        }
        let Some(n) = Self::cells(self.nx, self.ny, self.nz) else {
            return bad("розмір сітки переповнює u64");
        };
        if n > u64::from(u32::MAX) / 19 {
            return Err(SolverError::InvalidConfig(format!(
                "{n} комірок: забагато для 32-бітної адресації D3Q19"
            )));
        }
        if self.obstacle_mask.len() as u64 != n {
            return Err(SolverError::InvalidConfig(format!(
                "obstacle_mask має {} байт, очікувано {n}",
                self.obstacle_mask.len()
            )));
        }
        self.validate_params()?;
        let (w, h) = (self.nx as usize, self.ny as usize * self.nz as usize);
        for r in 0..h {
            if self.obstacle_mask[r * w] != 0 || self.obstacle_mask[r * w + w - 1] != 0 {
                return bad("перешкода не може торкатися входу (x=0) або виходу (x=nx-1)");
            }
        }
        Ok(())
    }

    /// Валідація розмірів і числових параметрів без маски (для перевірки до алокації маски).
    pub fn validate_dims_only(nx: u32, ny: u32, nz: u32, max_cells: u64) -> Result<u64> {
        if nx < 4 || ny < 3 || nz < 3 {
            return Err(SolverError::InvalidConfig(
                "потрібно nx >= 4, ny >= 3, nz >= 3".into(),
            ));
        }
        let n = Self::cells(nx, ny, nz)
            .ok_or_else(|| SolverError::InvalidConfig("розмір сітки переповнює u64".into()))?;
        if n > max_cells {
            return Err(SolverError::OutOfMemory(format!(
                "{nx}x{ny}x{nz} = {n} комірок > ліміт {max_cells} для цього пристрою"
            )));
        }
        Ok(n)
    }

    pub(crate) fn validate_params(&self) -> Result<()> {
        let bad = |m: &str| Err(SolverError::InvalidConfig(m.to_string()));
        if !(self.nu_lattice.is_finite() && self.nu_lattice > 0.0) {
            return bad("nu_lattice має бути > 0");
        }
        validate_inlet(self.u_inlet_lattice)?;
        validate_angles(self.angle_of_attack_deg, self.sideslip_deg)?;
        if !(self.char_length_cells.is_finite() && self.char_length_cells > 0.0) {
            return bad("char_length_cells має бути > 0");
        }
        if !(self.ref_area_cells.is_finite() && self.ref_area_cells > 0.0) {
            return bad("ref_area_cells має бути > 0");
        }
        if self.force_readback_interval == 0 {
            return bad("force_readback_interval >= 1");
        }
        if self.slice_stride == 0 {
            return bad("slice_stride >= 1");
        }
        if self.particle_count > MAX_PARTICLES {
            return bad("particle_count > 1048576");
        }
        Ok(())
    }
}

pub(crate) fn validate_inlet(u: f32) -> Result<()> {
    if !(u.is_finite() && (0.0..=MAX_INLET).contains(&u)) {
        return Err(SolverError::InvalidConfig(format!(
            "швидкість входу має бути в [0, {MAX_INLET}]"
        )));
    }
    Ok(())
}

pub(crate) fn validate_angles(alpha: f32, beta: f32) -> Result<()> {
    if !(alpha.is_finite() && beta.is_finite() && alpha.abs() <= 60.0 && beta.abs() <= 60.0) {
        return Err(SolverError::InvalidConfig(
            "кути атаки/ковзання мають бути в [-60, 60] градусів".into(),
        ));
    }
    Ok(())
}

/// Скалярна статистика 3D (вісі сил — вітрові; див. [`Stats3D::fx`]).
#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub struct Stats3D {
    /// Крок, на якому зроблено зняття сил.
    pub step: u64,
    /// Коефіцієнт опору: `F·d̂ / (0.5 U² A)`, `d̂` — напрям набігаючого потоку.
    pub cd: f32,
    /// Коефіцієнт підйомної сили: вздовж `l̂ ⟂ d̂` у площині `(d̂, ŷ)`.
    pub cl: f32,
    /// Коефіцієнт бічної сили: вздовж `ŝ = d̂ × l̂` (при α=β=0 це `+z`).
    pub cs: f32,
    /// Повна сила на тіло у **осях труби/моделі** (x — потік, y — вертикаль, z — розмах),
    /// решіткові одиниці (ρ₀·dx⁴/dt²).
    pub fx: f32,
    pub fy: f32,
    pub fz: f32,
    /// Мільйони оновлень комірок/с.
    pub mlups: f32,
    /// Комірковe число Рейнольдса за швидкістю входу: `|u_in|/ν`.
    pub re_cell: f32,
    /// Кількість рідких комірок, де локальне `|u|/ν` перевищує поріг [`RE_CELL_TRT_RISK`]
    /// (рахується на GPU у редукції сил).
    pub trt_risk_cells: u32,
    /// `re_cell > 7` або є комірки з локальним перевищенням порогу.
    pub trt_risk: bool,
}

/// Допоміжне: IEEE half -> f32 (для споживачів `SliceData::F16` у тестах/нативі).
pub fn f16_bits_to_f32(h: u16) -> f32 {
    let s = u32::from(h >> 15) << 31;
    let e = u32::from((h >> 10) & 0x1f);
    let m = u32::from(h & 0x3ff);
    let bits = match (e, m) {
        (0, 0) => s,
        (0, m) => {
            // субнормальне -> нормалізуємо
            let mut e2 = 127 - 15 + 1;
            let mut m2 = m;
            while m2 & 0x400 == 0 {
                m2 <<= 1;
                e2 -= 1;
            }
            s | (e2 << 23) | ((m2 & 0x3ff) << 13)
        }
        (31, 0) => s | 0x7f80_0000,
        (31, m) => s | 0x7fc0_0000 | (m << 13),
        (e, m) => s | ((e + 127 - 15) << 23) | (m << 13),
    };
    f32::from_bits(bits)
}
