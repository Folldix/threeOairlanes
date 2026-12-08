use crate::error::{Result, SolverError};

/// Решітка. Зараз реалізовано лише D2Q9; D3Q19 буде додано як новий варіант
/// (шейдер та розміри буферів вибираються за `Lattice`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
#[non_exhaustive]
pub enum Lattice {
    #[default]
    D2Q9,
}

impl Lattice {
    /// Кількість дискретних швидкостей.
    pub fn q(self) -> u32 {
        match self {
            Lattice::D2Q9 => 9,
        }
    }
}

/// Оператор зіткнення.
#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub enum Collision {
    /// Однорелаксаційний BGK.
    Bgk,
    /// Two-relaxation-time з "магічним" параметром Λ = 3/16 (точніша стінка).
    #[default]
    Trt,
}

/// Умова на верхній/нижній межах (вісь y).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum YBoundary {
    #[default]
    Periodic,
    /// Дзеркальне відбиття (free-slip).
    FreeSlip,
}

/// Конфігурація симуляції. Усі величини — у решіткових одиницях (dx = dt = 1).
#[derive(Debug, Clone)]
pub struct SimulationConfig {
    pub lattice: Lattice,
    pub nx: u32,
    pub ny: u32,
    /// Для 2D завжди 1.
    pub nz: u32,
    /// Решіткова кінематична в'язкість; τ = 3ν + 0.5.
    pub nu_lattice: f32,
    /// Швидкість на вході (напрямок +x), типово 0.02..0.1.
    pub u_inlet_lattice: f32,
    /// Маска перешкоди, `nx*ny*nz` байт (1 = тверде), індекс `x + nx*(y + ny*z)`.
    pub obstacle_mask: Vec<u8>,
    /// Характерна довжина у комірках (діаметр) для нормування Cd/Cl.
    pub char_length_cells: f32,
    /// Раз на скільки кроків запускати редукцію сил і асинхронне читання (K).
    pub force_readback_interval: u32,
    pub collision: Collision,
    pub y_boundary: YBoundary,
    /// Крок зниження роздільної здатності зрізу (1 = повна). Вихід: ceil(n/stride).
    pub slice_stride: u32,
}

impl SimulationConfig {
    /// Конфігурація з розумними типовими значеннями.
    pub fn new(nx: u32, ny: u32, obstacle_mask: Vec<u8>) -> Self {
        Self {
            lattice: Lattice::D2Q9,
            nx,
            ny,
            nz: 1,
            nu_lattice: 0.02,
            u_inlet_lattice: 0.05,
            obstacle_mask,
            char_length_cells: 1.0,
            force_readback_interval: 100,
            collision: Collision::Trt,
            y_boundary: YBoundary::Periodic,
            slice_stride: 1,
        }
    }

    /// Решітковий час релаксації τ.
    pub fn tau(&self) -> f32 {
        3.0 * self.nu_lattice + 0.5
    }

    /// Число Рейнольдса Re = u·D/ν.
    pub fn reynolds(&self) -> f32 {
        self.u_inlet_lattice * self.char_length_cells / self.nu_lattice
    }

    /// Розмір виходу зрізу `(out_nx, out_ny)`.
    pub fn slice_dims(&self) -> (u32, u32) {
        let s = self.slice_stride.max(1);
        (self.nx.div_ceil(s), self.ny.div_ceil(s))
    }

    pub(crate) fn validate(&self) -> Result<()> {
        let bad = |m: &str| Err(SolverError::InvalidConfig(m.to_string()));
        if self.nx < 4 || self.ny < 3 {
            return bad("nx >= 4 та ny >= 3");
        }
        if self.nz != 1 {
            return bad("D2Q9 вимагає nz == 1");
        }
        let n = (self.nx as usize)
            .checked_mul(self.ny as usize)
            .and_then(|v| v.checked_mul(self.nz as usize));
        let Some(n) = n else {
            return bad("розмір сітки переповнює usize");
        };
        if self.obstacle_mask.len() != n {
            return Err(SolverError::InvalidConfig(format!(
                "obstacle_mask має {} байт, очікувано {n}",
                self.obstacle_mask.len()
            )));
        }
        if !(self.nu_lattice.is_finite() && self.nu_lattice > 0.0) {
            return bad("nu_lattice має бути > 0");
        }
        if !(self.u_inlet_lattice.is_finite()
            && self.u_inlet_lattice >= 0.0
            && self.u_inlet_lattice <= 0.2)
        {
            return bad("u_inlet_lattice має бути в [0, 0.2] (обмеження малих чисел Маха)");
        }
        if !(self.char_length_cells.is_finite() && self.char_length_cells > 0.0) {
            return bad("char_length_cells має бути > 0");
        }
        if self.force_readback_interval == 0 {
            return bad("force_readback_interval >= 1");
        }
        if self.slice_stride == 0 {
            return bad("slice_stride >= 1");
        }
        let w = self.nx as usize;
        for y in 0..self.ny as usize {
            if self.obstacle_mask[y * w] != 0 || self.obstacle_mask[y * w + w - 1] != 0 {
                return bad("перешкода не може торкатися входу (x=0) або виходу (x=nx-1)");
            }
        }
        Ok(())
    }
}

/// Скалярна статистика, що віддається назовні.
#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub struct Stats {
    /// Крок, на якому зроблено зняття сил.
    pub step: u64,
    pub cd: f32,
    pub cl: f32,
    /// Сили на тіло у решіткових одиницях (на одиницю глибини).
    pub fx: f32,
    pub fy: f32,
    /// Мільйони оновлень комірок за секунду (за часом між читаннями).
    pub mlups: f32,
}
