//! Геометрія AeroTunnel: парсинг STL, трикутна сітка, AABB та вокселізація
//! на регулярній декартовій сітці. Без залежностей від GPU/DOM.

#![allow(clippy::chunks_exact_to_as_chunks)]

pub mod cylinder;
pub mod error;
pub mod mesh;
pub mod stl;
pub mod voxel;

pub use error::GeometryError;
pub use mesh::{Aabb, TriMesh};
pub use voxel::{GridSpec, VoxelGrid, voxelize};
