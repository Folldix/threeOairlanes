//! LBM-ядро AeroTunnel на `wgpu` + WGSL (нативно та у WebGPU/WASM).
//!
//! * [`Simulation3D`] — основне 3D-ядро D3Q19 (макрополя, зрізи, трасери, Cd/Cl/Cs);
//! * [`Simulation`] — 2D D2Q9 (режим 2D, валідація, десктоп-прототип).
//!
//! Усі обчислення виконуються на GPU. Назовні віддаються лише скаляри, зрізи у зниженій
//! роздільності та компактний буфер позицій частинок.
//!
//! ```ignore
//! let ctx = GpuContext::new().await?;
//! let mut sim = Simulation::new(ctx.device, ctx.queue, config).await?;
//! sim.step(100)?;
//! if let Some(stats) = sim.poll_stats()? { /* Cd, Cl, MLUPS */ }
//! let slice = sim.read_velocity_slice().await?;
//! ```

#![allow(clippy::chunks_exact_to_as_chunks)]

pub mod config;
pub mod config3d;
pub mod context;
pub mod error;
pub mod lattice;
pub mod sim;
pub mod sim3d;

pub use config::{Collision, Lattice, SimulationConfig, Stats, YBoundary};
pub use config3d::{
    Config3D, SliceAxis, SliceData, SliceField, SliceFormat, SliceRequest, Stats3D, WallBoundary,
    f16_bits_to_f32,
};
pub use context::GpuContext;
pub use error::{Result, SolverError};
pub use sim::Simulation;
pub use sim3d::{MacroTextures, Simulation3D, max_cells_for_device};
