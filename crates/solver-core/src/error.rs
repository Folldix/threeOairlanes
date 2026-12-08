use thiserror::Error;

/// Типізовані помилки ядра розв'язувача.
#[derive(Debug, Error)]
pub enum SolverError {
    /// GPU-адаптер недоступний (немає WebGPU/Vulkan/DX12/Metal).
    #[error("GPU-адаптер недоступний: {0}")]
    AdapterUnavailable(String),
    /// Не вдалося створити логічний пристрій.
    #[error("не вдалося створити GPU-пристрій: {0}")]
    DeviceRequest(String),
    /// Пристрій втрачено (драйвер, TDR, закриття вкладки).
    #[error("GPU-пристрій втрачено: {0}")]
    DeviceLost(String),
    /// Помилка валідації GPU (шейдер, буфер, пайплайн).
    #[error("помилка GPU: {0}")]
    Gpu(String),
    /// Недостатньо відеопам'яті для сітки/буферів.
    #[error("недостатньо відеопам'яті: {0}")]
    OutOfMemory(String),
    /// Некоректна конфігурація.
    #[error("некоректна конфігурація: {0}")]
    InvalidConfig(String),
    /// У полі з'явилися NaN/Inf.
    #[error("NaN/Inf у полі розподілу на кроці ~{step} ({cells} комірок)")]
    NonFinite { step: u64, cells: u32 },
    /// Розбіжність: від'ємна/завелика густина або |u| > c_s-межі.
    #[error("розбіжність розв'язку на кроці ~{step} ({cells} нестабільних комірок)")]
    Diverged { step: u64, cells: u32 },
    /// Помилка відображення (map) буфера для читання.
    #[error("помилка читання буфера: {0}")]
    Readback(String),
}

/// Зручний псевдонім.
pub type Result<T, E = SolverError> = std::result::Result<T, E>;

impl SolverError {
    /// Стабільний машиночитний код варіанта (для UI/IPC).
    pub fn kind(&self) -> &'static str {
        match self {
            SolverError::AdapterUnavailable(_) => "AdapterUnavailable",
            SolverError::DeviceRequest(_) => "DeviceRequest",
            SolverError::DeviceLost(_) => "DeviceLost",
            SolverError::Gpu(_) => "Gpu",
            SolverError::OutOfMemory(_) => "OutOfMemory",
            SolverError::InvalidConfig(_) => "InvalidConfig",
            SolverError::NonFinite { .. } => "NonFinite",
            SolverError::Diverged { .. } => "Diverged",
            SolverError::Readback(_) => "Readback",
        }
    }
}
