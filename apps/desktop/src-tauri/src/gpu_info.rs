//! `get_gpu_info`: адаптер, бекенд, оцінка VRAM, ліміт комірок і доступні пресети сітки.
//!
//! Точність VRAM:
//! * Windows: DXGI `DedicatedVideoMemory` (точно для дискретних GPU; для інтегрованих додається
//!   половина `SharedSystemMemory`) -> `vramSource = "dxgi"`.
//! * Інші ОС / адаптер не знайдено: евристика `4 * max_buffer_size` (wgpu не дає VRAM; нижня
//!   оцінка, часто занижена) -> `vramSource = "heuristic"`.
//!
//! `maxCells = min(ліміт буфера популяцій пристрою, 0.7 * vram / 153 Б)`.

use aerotunnel_solver_core::{GpuContext, max_cells_for_device};
use aerotunnel_solver_core::lattice::BYTES_PER_CELL_CORE;
use serde::Serialize;

/// Пресети сітки (id, кількість комірок). Розблоковується, якщо `cells <= maxCells`.
pub const PRESETS: [(&str, u64); 5] = [
    ("draft", 500_000),
    ("low", 2_000_000),
    ("medium", 8_000_000),
    ("high", 20_000_000),
    ("ultra", 60_000_000),
];

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GpuInfoDto {
    pub adapter: String,
    pub backend: String,
    pub vram_bytes: u64,
    pub vram_source: String,
    pub max_cells: u64,
    pub presets_unlocked: Vec<String>,
}

pub fn presets_for(max_cells: u64) -> Vec<String> {
    PRESETS
        .iter()
        .filter(|(_, c)| *c <= max_cells)
        .map(|(id, _)| (*id).to_owned())
        .collect()
}

pub fn max_cells_from(vram: u64, device_limit: u64) -> u64 {
    let by_vram = (vram as f64 * 0.7 / BYTES_PER_CELL_CORE as f64) as u64;
    by_vram.min(device_limit)
}

pub async fn query() -> Result<GpuInfoDto, String> {
    let ctx = GpuContext::new().await.map_err(|e| e.to_string())?;
    let info = &ctx.adapter_info;
    let limits = ctx.device.limits();
    let integrated = matches!(info.device_type, wgpu::DeviceType::IntegratedGpu);
    let (vram, source) = match crate::vram::dxgi_memory(info.vendor, info.device) {
        Some(m) if integrated => (m.dedicated + m.shared / 2, "dxgi"),
        Some(m) => (m.dedicated, "dxgi"),
        None => (limits.max_buffer_size.saturating_mul(4), "heuristic"),
    };
    let max_cells = max_cells_from(vram, max_cells_for_device(&limits));
    Ok(GpuInfoDto {
        adapter: info.name.clone(),
        backend: format!("{:?}", info.backend),
        vram_bytes: vram,
        vram_source: source.to_owned(),
        max_cells,
        presets_unlocked: presets_for(max_cells),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn presets_monotonic() {
        assert!(presets_for(100).is_empty());
        assert_eq!(presets_for(8_000_000), ["draft", "low", "medium"]);
        assert_eq!(max_cells_from(153 * 1000, u64::MAX), 700);
        assert_eq!(max_cells_from(u64::MAX / 4, 5), 5);
    }
}
