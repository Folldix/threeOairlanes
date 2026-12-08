//! LBM-ядро AeroTunnel на `wgpu` + WGSL (нативно та у WebGPU/WASM).
//!
//! Усі обчислення (collide+stream, редукція сил, зріз швидкості) виконуються на
//! GPU. Назовні віддаються лише скаляри ([`Stats`]) та зріз `Vec<f32>`.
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
pub mod context;
pub mod error;
pub mod sim;

pub use config::{Collision, Lattice, SimulationConfig, Stats, YBoundary};
pub use context::GpuContext;
pub use error::{Result, SolverError};
pub use sim::Simulation;
