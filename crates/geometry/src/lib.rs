//! Геометрія AeroTunnel: парсинг STL/OBJ/GLB, трикутна сітка, трансформації та
//! конвенція осей/кутів, характерні `L`/`A`, перевірка замкненості та
//! вокселізація на регулярній декартовій сітці. Без залежностей від GPU/DOM.
//!
//! Типовий конвеєр:
//! `parse_geometry` -> (`z_up_to_y_up`) -> `place_in_grid` -> `analyze` ->
//! `voxelize` -> маска для `solver-core`.

#![allow(clippy::chunks_exact_to_as_chunks)]

pub mod cylinder;
pub mod error;
pub mod format;
pub mod glb;
pub mod limits;
pub mod measure;
pub mod mesh;
pub mod obj;
pub mod primitives;
pub mod stl;
pub mod topology;
pub mod transform;
pub mod voxel;

pub use error::GeometryError;
pub use format::{GeometryFormat, parse_geometry, parse_geometry_with_limits};
pub use limits::ImportLimits;
pub use measure::{GeometryInfo, analyze, analyze_angles, frontal_area, length_along};
pub use mesh::{Aabb, Mat3, TriMesh};
pub use topology::{ClosedReport, check_closed};
pub use transform::{
    PlaceSpec, flow_direction, flow_rotation, lift_direction, place_in_grid,
    rotate_model_for_angles, side_direction,
};
pub use voxel::{
    GridSpec, MAX_VOXEL_CELLS, VoxelGrid, VoxelReport, checked_cells, voxelize,
    voxelize_with_report,
};
