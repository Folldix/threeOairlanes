//! Типи IPC: конфіг з фронта, скаляри, помилки та бінарний формат зрізу.

use aerotunnel_solver_core::{SolverError, Stats};
use serde::{Deserialize, Serialize};

/// Назви подій Tauri.
pub const EVENT_STATS: &str = "sim://stats";
pub const EVENT_ERROR: &str = "sim://error";
pub const EVENT_STATE: &str = "sim://state";

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CylinderCfg {
    pub cx: f32,
    pub cy: f32,
    pub r: f32,
}

/// Конфіг симуляції (дзеркально до WASM-конфігу), camelCase у JSON.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SimConfigDto {
    pub nx: u32,
    pub ny: u32,
    pub nu_lattice: f32,
    pub u_inlet: f32,
    pub cylinder: CylinderCfg,
    pub force_readback_interval: Option<u32>,
    pub slice_stride: Option<u32>,
}

/// Параметри, що змінюються на льоту.
#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParamsDto {
    pub inlet_velocity: Option<f32>,
}

/// Скаляри (подія `sim://stats`).
#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StatsEvent {
    pub step: u64,
    pub cd: f32,
    pub cl: f32,
    pub fx: f32,
    pub fy: f32,
    pub mlups: f32,
}

impl From<Stats> for StatsEvent {
    fn from(s: Stats) -> Self {
        Self {
            step: s.step,
            cd: s.cd,
            cl: s.cl,
            fx: s.fx,
            fy: s.fy,
            mlups: s.mlups,
        }
    }
}

/// Помилка ядра (подія `sim://error`).
#[derive(Debug, Clone, Serialize)]
pub struct ErrorEvent {
    pub kind: String,
    pub message: String,
}

impl ErrorEvent {
    pub fn from_solver(e: &SolverError) -> Self {
        Self {
            kind: e.kind().to_owned(),
            message: e.to_string(),
        }
    }
    pub fn internal(msg: impl Into<String>) -> Self {
        Self {
            kind: "Internal".to_owned(),
            message: msg.into(),
        }
    }
}

/// Стан потоку (подія `sim://state`).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase", tag = "state")]
pub enum StateEvent {
    /// Ядро ініціалізовано; розміри зрізу та адаптер.
    Ready {
        nx: u32,
        ny: u32,
        #[serde(rename = "sliceWidth")]
        slice_width: u32,
        #[serde(rename = "sliceHeight")]
        slice_height: u32,
        adapter: String,
        backend: String,
    },
    Running,
    Paused,
    Disposed,
}

/// Magic "ASLC" (bytes 41 53 4C 43), читається як u32 LE.
pub const SLICE_MAGIC: u32 = u32::from_le_bytes(*b"ASLC");
pub const SLICE_VERSION: u16 = 1;
/// Тип 1 = швидкість, interleaved (ux, uy) f32.
pub const SLICE_KIND_VELOCITY: u16 = 1;
pub const SLICE_HEADER_LEN: usize = 24;

/// Кодує зріз: 24-байтовий заголовок (усе little-endian) + `f32` LE дані.
///
/// ```text
/// off  size  field
///  0    4    magic   = "ASLC"
///  4    2    version = 1
///  6    2    kind    = 1 (velocity ux,uy)
///  8    4    width
/// 12    4    height
/// 16    8    step (u64)
/// 24    w*h*2*4  Float32 LE, interleaved (ux,uy), row-major, y зростає
/// ```
pub fn encode_slice(width: u32, height: u32, step: u64, data: &[f32]) -> Vec<u8> {
    let mut out = Vec::with_capacity(SLICE_HEADER_LEN + data.len() * 4);
    out.extend_from_slice(&SLICE_MAGIC.to_le_bytes());
    out.extend_from_slice(&SLICE_VERSION.to_le_bytes());
    out.extend_from_slice(&SLICE_KIND_VELOCITY.to_le_bytes());
    out.extend_from_slice(&width.to_le_bytes());
    out.extend_from_slice(&height.to_le_bytes());
    out.extend_from_slice(&step.to_le_bytes());
    for v in data {
        out.extend_from_slice(&v.to_le_bytes());
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn header_layout() {
        let b = encode_slice(2, 1, 7, &[1.0, 2.0, 3.0, 4.0]);
        assert_eq!(&b[0..4], b"ASLC");
        assert_eq!(b.len(), SLICE_HEADER_LEN + 16);
        assert_eq!(u64::from_le_bytes([b[16], b[17], b[18], b[19], b[20], b[21], b[22], b[23]]), 7);
    }
}
