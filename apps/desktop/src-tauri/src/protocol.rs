//! Типи IPC: конфіг з фронта, скаляри, помилки, бінарні формати зрізу (ASLC v2) і частинок (APRT v1).

#[cfg(target_endian = "big")]
compile_error!("бінарні формати IPC — little-endian; big-endian хости не підтримуються");

use aerotunnel_solver_core::{
    Collision, SliceAxis, SliceData, SliceField, SliceFormat, SolverError, Stats3D, WallBoundary,
};
use serde::{Deserialize, Serialize};

/// Назви подій Tauri.
pub const EVENT_STATS: &str = "sim://stats";
pub const EVENT_ERROR: &str = "sim://error";
pub const EVENT_STATE: &str = "sim://state";

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SphereCfg {
    pub cx: f32,
    pub cy: f32,
    pub cz: f32,
    pub r: f32,
}

/// Циліндр віссю вздовж z (екструзія 2D-диска), `z0..z1` — діапазон комірок по z (z1 ексклюзивно).
#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CylinderCfg {
    pub cx: f32,
    pub cy: f32,
    pub r: f32,
    pub z0: f32,
    pub z1: f32,
}

/// Розміщення завантаженої моделі в сітці (див. `aerotunnel_geometry::transform`).
#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlacementCfg {
    /// Довжина моделі вздовж потоку (x) у комірках = характерна довжина L.
    pub length_cells: f32,
    /// Центр AABB моделі в комірках.
    pub center_cells: [f32; 3],
}

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum WallBoundaryDto {
    FreeSlip,
    NoSlip,
    Periodic,
    Freestream,
}

impl From<WallBoundaryDto> for WallBoundary {
    fn from(w: WallBoundaryDto) -> Self {
        match w {
            WallBoundaryDto::FreeSlip => WallBoundary::FreeSlip,
            WallBoundaryDto::NoSlip => WallBoundary::NoSlip,
            WallBoundaryDto::Periodic => WallBoundary::Periodic,
            WallBoundaryDto::Freestream => WallBoundary::Freestream,
        }
    }
}

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CollisionDto {
    Trt,
    Bgk,
}

impl From<CollisionDto> for Collision {
    fn from(c: CollisionDto) -> Self {
        match c {
            CollisionDto::Trt => Collision::Trt,
            CollisionDto::Bgk => Collision::Bgk,
        }
    }
}

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SliceFormatDto {
    F32,
    F16,
}

impl From<SliceFormatDto> for SliceFormat {
    fn from(f: SliceFormatDto) -> Self {
        match f {
            SliceFormatDto::F32 => SliceFormat::F32,
            SliceFormatDto::F16 => SliceFormat::F16,
        }
    }
}

/// Конфіг 3D-симуляції (дзеркально до WASM-конфігу), camelCase JSON.
/// Рівно одне з `sphere` / `cylinder` / `geometry` / `useStoredMask` має бути задано.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SimConfigDto {
    pub nx: u32,
    pub ny: u32,
    pub nz: u32,
    pub nu_lattice: f32,
    pub u_inlet: f32,
    #[serde(default)]
    pub angle_of_attack_deg: f32,
    #[serde(default)]
    pub sideslip_deg: f32,
    pub wall_boundary: Option<WallBoundaryDto>,
    /// Перевизначення для стінок y (без нього = `wallBoundary`).
    pub wall_boundary_y: Option<WallBoundaryDto>,
    /// Перевизначення для стінок z (без нього = `wallBoundary`).
    pub wall_boundary_z: Option<WallBoundaryDto>,
    pub collision: Option<CollisionDto>,
    /// Для сфери типово `2r`; для моделі — з розміщення.
    pub char_length_cells: Option<f32>,
    /// Для сфери типово `π r²`; для моделі — виміряна фронтальна площа.
    pub ref_area_cells: Option<f32>,
    pub force_readback_interval: Option<u32>,
    pub slice_stride: Option<u32>,
    pub slice_format: Option<SliceFormatDto>,
    pub particle_count: Option<u32>,
    pub particle_lifetime_steps: Option<u32>,
    pub sphere: Option<SphereCfg>,
    pub cylinder: Option<CylinderCfg>,
    /// Маска, раніше передана командою `load_obstacle_mask` (сирі байти, `nx*ny*nz`).
    pub use_stored_mask: Option<bool>,
    /// Використати модель, раніше завантажену `load_geometry*`/`open_project`.
    pub geometry: Option<PlacementCfg>,
}

/// Запит зрізу (`set_slice`).
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SliceRequestDto {
    /// "xy" | "xz" | "yz"
    pub axis: String,
    pub index: u32,
    /// "speed" | "ux" | "uy" | "uz" | "cp" | "vorticity" | "vorticityN"
    pub field: String,
}

/// Параметри, що змінюються на льоту.
#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ParamsDto {
    pub inlet_velocity: Option<f32>,
    pub angle_of_attack_deg: Option<f32>,
    pub sideslip_deg: Option<f32>,
}

/// Скаляри (подія `sim://stats`).
#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StatsEvent {
    pub step: u64,
    pub cd: f32,
    pub cl: f32,
    pub cs: f32,
    pub fx: f32,
    pub fy: f32,
    pub fz: f32,
    pub mlups: f32,
    /// Коміркове число Рейнольдса `|u_in|/ν`.
    pub re_cell: f32,
    /// `reCell > 7` або є комірки з локальним `|u|/ν > 7`.
    pub trt_risk: bool,
}

impl From<Stats3D> for StatsEvent {
    fn from(s: Stats3D) -> Self {
        Self {
            step: s.step,
            cd: s.cd,
            cl: s.cl,
            cs: s.cs,
            fx: s.fx,
            fy: s.fy,
            fz: s.fz,
            mlups: s.mlups,
            re_cell: s.re_cell,
            trt_risk: s.trt_risk,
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

/// Розміри виходу зрізу для кожної площини `[w, h]`.
#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
pub struct SliceDims {
    pub xy: [u32; 2],
    pub xz: [u32; 2],
    pub yz: [u32; 2],
}

/// Стан потоку (подія `sim://state`).
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "state", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum StateEvent {
    Ready {
        nx: u32,
        ny: u32,
        nz: u32,
        slice_dims: SliceDims,
        adapter: String,
        backend: String,
        allocated_bytes: u64,
        char_length_cells: f32,
        ref_area_cells: f32,
        #[serde(skip_serializing_if = "Option::is_none")]
        placement_scale: Option<f32>,
        /// Нефатальні попередження конфігурації (напр. `Re_cell > 7`).
        warnings: Vec<String>,
    },
    Running,
    Paused,
    /// Помилка ядра; симуляція зупинена (потрібен `reset` або повторний `init`).
    Error,
    /// GPU-ресурси звільнено (`dispose`).
    Disposed,
}

// ---------------------------------------------------------------------------------------------
// Бінарні формати
// ---------------------------------------------------------------------------------------------

/// Magic "ASLC".
pub const SLICE_MAGIC: u32 = u32::from_le_bytes(*b"ASLC");
pub const SLICE_VERSION: u16 = 2;
pub const SLICE_HEADER_LEN: usize = 32;

/// Magic "APRT".
pub const PARTICLE_MAGIC: u32 = u32::from_le_bytes(*b"APRT");
pub const PARTICLE_VERSION: u16 = 1;
pub const PARTICLE_HEADER_LEN: usize = 24;
/// f32 на частинку: `[x, y, z, age]`.
pub const PARTICLE_STRIDE: u32 = 4;

pub fn axis_code(a: SliceAxis) -> u8 {
    match a {
        SliceAxis::Xy => 0,
        SliceAxis::Xz => 1,
        SliceAxis::Yz => 2,
    }
}

pub fn field_code(f: SliceField) -> u8 {
    match f {
        SliceField::Speed => 0,
        SliceField::Ux => 1,
        SliceField::Uy => 2,
        SliceField::Uz => 3,
        SliceField::Cp => 4,
        SliceField::Vorticity => 5,
        SliceField::VorticityNormal => 6,
    }
}

/// Метадані зрізу для заголовка.
#[derive(Debug, Clone, Copy)]
pub struct SliceMeta {
    pub axis: SliceAxis,
    pub field: SliceField,
    pub index: u32,
    pub width: u32,
    pub height: u32,
    pub step: u64,
}

/// ASLC v2: 32-байтовий заголовок (little-endian) + скалярне поле `w*h` (f32 або f16-біти).
///
/// ```text
/// off  size  field
///  0    4    magic   = "ASLC"
///  4    2    version = 2
///  6    1    axis    0=xy 1=xz 2=yz
///  7    1    field   0=speed 1=ux 2=uy 3=uz 4=cp 5=vorticity 6=vorticityN
///  8    1    dtype   0=f32 1=f16
///  9    3    reserved = 0
/// 12    4    index   (u32, комірка вздовж нормалі площини)
/// 16    4    width
/// 20    4    height
/// 24    8    step    (u64)
/// 32    ...  w*h елементів, рядок за рядком (a швидкий), 4 (f32) або 2 (f16) байти
/// ```
pub fn encode_slice(meta: &SliceMeta, data: &SliceData) -> Vec<u8> {
    let (dtype, payload): (u8, &[u8]) = match data {
        SliceData::F32(v) => (0, bytemuck::cast_slice(v)),
        SliceData::F16(v) => (1, bytemuck::cast_slice(v)),
    };
    let mut out = Vec::with_capacity(SLICE_HEADER_LEN + payload.len());
    out.extend_from_slice(&SLICE_MAGIC.to_le_bytes());
    out.extend_from_slice(&SLICE_VERSION.to_le_bytes());
    out.push(axis_code(meta.axis));
    out.push(field_code(meta.field));
    out.push(dtype);
    out.extend_from_slice(&[0, 0, 0]);
    out.extend_from_slice(&meta.index.to_le_bytes());
    out.extend_from_slice(&meta.width.to_le_bytes());
    out.extend_from_slice(&meta.height.to_le_bytes());
    out.extend_from_slice(&meta.step.to_le_bytes());
    out.extend_from_slice(payload);
    out
}

/// APRT v1: 24-байтовий заголовок + `count * stride` f32 LE.
///
/// ```text
/// off  size  field
///  0    4    magic   = "APRT"
///  4    2    version = 1
///  6    2    reserved = 0
///  8    4    count   (кількість частинок)
/// 12    4    stride  (f32 на частинку, зараз 4: x, y, z, age)
/// 16    8    step    (u64)
/// 24    ...  count*stride f32; x,y,z у комірках, age у кроках решітки
/// ```
pub fn encode_particles(step: u64, data: &[f32]) -> Vec<u8> {
    let count = (data.len() / PARTICLE_STRIDE as usize) as u32;
    let payload: &[u8] = bytemuck::cast_slice(data);
    let mut out = Vec::with_capacity(PARTICLE_HEADER_LEN + payload.len());
    out.extend_from_slice(&PARTICLE_MAGIC.to_le_bytes());
    out.extend_from_slice(&PARTICLE_VERSION.to_le_bytes());
    out.extend_from_slice(&[0, 0]);
    out.extend_from_slice(&count.to_le_bytes());
    out.extend_from_slice(&PARTICLE_STRIDE.to_le_bytes());
    out.extend_from_slice(&step.to_le_bytes());
    out.extend_from_slice(payload);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn u32_at(b: &[u8], o: usize) -> u32 {
        u32::from_le_bytes([b[o], b[o + 1], b[o + 2], b[o + 3]])
    }

    #[test]
    fn slice_v2_f32_layout() {
        let meta = SliceMeta {
            axis: SliceAxis::Xz,
            field: SliceField::Cp,
            index: 9,
            width: 2,
            height: 1,
            step: 77,
        };
        let b = encode_slice(&meta, &SliceData::F32(vec![1.0, -2.5]));
        assert_eq!(&b[0..4], b"ASLC");
        assert_eq!(u16::from_le_bytes([b[4], b[5]]), 2);
        assert_eq!((b[6], b[7], b[8]), (1, 4, 0));
        assert_eq!(u32_at(&b, 12), 9);
        assert_eq!((u32_at(&b, 16), u32_at(&b, 20)), (2, 1));
        assert_eq!(u64::from_le_bytes(b[24..32].try_into().unwrap_or([0; 8])), 77);
        assert_eq!(b.len(), SLICE_HEADER_LEN + 8);
        assert_eq!(f32::from_le_bytes([b[36], b[37], b[38], b[39]]), -2.5);
    }

    #[test]
    fn slice_v2_f16_layout() {
        let meta = SliceMeta {
            axis: SliceAxis::Yz,
            field: SliceField::Vorticity,
            index: 0,
            width: 3,
            height: 1,
            step: 1,
        };
        let b = encode_slice(&meta, &SliceData::F16(vec![0x3c00, 0, 0xbc00]));
        assert_eq!((b[6], b[7], b[8]), (2, 5, 1));
        assert_eq!(b.len(), SLICE_HEADER_LEN + 6);
        assert_eq!(u16::from_le_bytes([b[32], b[33]]), 0x3c00);
    }

    #[test]
    fn particles_layout() {
        let b = encode_particles(5, &[1.0, 2.0, 3.0, 4.0, 5.0, 6.0, 7.0, 8.0]);
        assert_eq!(&b[0..4], b"APRT");
        assert_eq!(u32_at(&b, 8), 2);
        assert_eq!(u32_at(&b, 12), 4);
        assert_eq!(b.len(), PARTICLE_HEADER_LEN + 32);
        assert_eq!(f32::from_le_bytes([b[24], b[25], b[26], b[27]]), 1.0);
    }

    #[test]
    fn config_denies_unknown_fields() {
        let ok = r#"{"nx":64,"ny":32,"nz":32,"nuLattice":0.02,"uInlet":0.05,
            "wallBoundary":"freestream","collision":"trt","sliceFormat":"f16",
            "sphere":{"cx":16,"cy":16,"cz":16,"r":5}}"#;
        assert!(serde_json::from_str::<SimConfigDto>(ok).is_ok());
        let bad = r#"{"nx":64,"ny":32,"nz":32,"nuLattice":0.02,"uInlet":0.05,"bogus":1}"#;
        assert!(serde_json::from_str::<SimConfigDto>(bad).is_err());
    }
}
