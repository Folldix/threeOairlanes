//! Характеристики моделі: характерна довжина `L`, фронтальна площа `A`
//! (растеризація проєкції), топологія та об'єм.
//!
//! * `L` — протяжність моделі **вздовж напряму потоку** (для `α = β = 0` це розмір
//!   AABB по `x`; для профілю — хорда).
//! * `A` — площа проєкції моделі на площину, перпендикулярну потоку: піксельна
//!   растеризація (центр пікселя всередині будь-якого трикутника); похибка
//!   ~ O(1/resolution) (сфера при 1024 px: < 0.3 %).

use crate::error::GeometryError;
use crate::mesh::{Aabb, TriMesh};
use crate::topology::{ClosedReport, check_closed};
use crate::transform::flow_direction;

/// Типова роздільна здатність растеризації фронтальної площі (пікселів по більшій стороні).
pub const DEFAULT_PROJECTION_RESOLUTION: u32 = 1024;
const MAX_PROJECTION_RESOLUTION: u32 = 4096;

fn dot(a: [f32; 3], b: [f32; 3]) -> f32 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

fn normalize(d: [f32; 3]) -> Result<[f32; 3], GeometryError> {
    let n = dot(d, d).sqrt();
    if !(n.is_finite() && n > 1e-6) {
        return Err(GeometryError::Degenerate("нульовий напрям потоку".into()));
    }
    Ok([d[0] / n, d[1] / n, d[2] / n])
}

/// Протяжність моделі вздовж напряму `dir` (у одиницях моделі).
pub fn length_along(mesh: &TriMesh, dir: [f32; 3]) -> Result<f32, GeometryError> {
    mesh.aabb()?;
    let d = normalize(dir)?;
    let (mut lo, mut hi) = (f32::INFINITY, f32::NEG_INFINITY);
    for v in &mesh.vertices {
        let t = dot(*v, d);
        lo = lo.min(t);
        hi = hi.max(t);
    }
    Ok(hi - lo)
}

/// Площа проєкції на площину, перпендикулярну `dir` (одиниці моделі²).
pub fn frontal_area(
    mesh: &TriMesh,
    dir: [f32; 3],
    resolution: u32,
) -> Result<f32, GeometryError> {
    mesh.aabb()?;
    let d = normalize(dir)?;
    let res = resolution.clamp(16, MAX_PROJECTION_RESOLUTION) as usize;
    // Ортонормований базис (e1, e2) площини ⟂ d.
    let helper = if d[0].abs() < 0.9 { [1.0, 0.0, 0.0] } else { [0.0, 1.0, 0.0] };
    let c = [
        d[1] * helper[2] - d[2] * helper[1],
        d[2] * helper[0] - d[0] * helper[2],
        d[0] * helper[1] - d[1] * helper[0],
    ];
    let e1 = normalize(c)?;
    let e2 = [
        d[1] * e1[2] - d[2] * e1[1],
        d[2] * e1[0] - d[0] * e1[2],
        d[0] * e1[1] - d[1] * e1[0],
    ];
    let pts: Vec<[f64; 2]> = mesh
        .vertices
        .iter()
        .map(|v| [f64::from(dot(*v, e1)), f64::from(dot(*v, e2))])
        .collect();
    let (mut lo, mut hi) = ([f64::INFINITY; 2], [f64::NEG_INFINITY; 2]);
    for p in &pts {
        for a in 0..2 {
            lo[a] = lo[a].min(p[a]);
            hi[a] = hi[a].max(p[a]);
        }
    }
    let ext = (hi[0] - lo[0]).max(hi[1] - lo[1]);
    if ext <= 0.0 {
        return Ok(0.0);
    }
    let px = ext / res as f64;
    let w = ((hi[0] - lo[0]) / px).ceil() as usize + 1;
    let h = ((hi[1] - lo[1]) / px).ceil() as usize + 1;
    let mut bitmap = vec![false; w * h];
    for t in pts.chunks_exact(3) {
        let area = (t[1][0] - t[0][0]) * (t[2][1] - t[0][1])
            - (t[1][1] - t[0][1]) * (t[2][0] - t[0][0]);
        if area == 0.0 {
            continue;
        }
        let (mut tlo, mut thi) = ([f64::INFINITY; 2], [f64::NEG_INFINITY; 2]);
        for p in t {
            for a in 0..2 {
                tlo[a] = tlo[a].min(p[a]);
                thi[a] = thi[a].max(p[a]);
            }
        }
        // Пікселі, центри яких (lo + (i+0.5)·px) потрапляють у bbox трикутника.
        let i0 = (((tlo[0] - lo[0]) / px - 0.5).ceil().max(0.0)) as usize;
        let j0 = (((tlo[1] - lo[1]) / px - 0.5).ceil().max(0.0)) as usize;
        let i1 = ((((thi[0] - lo[0]) / px - 0.5).floor()) as i64).min(w as i64 - 1);
        let j1 = ((((thi[1] - lo[1]) / px - 0.5).floor()) as i64).min(h as i64 - 1);
        if i1 < 0 || j1 < 0 {
            continue;
        }
        for j in j0..=(j1 as usize) {
            for i in i0..=(i1 as usize) {
                let q = [lo[0] + (i as f64 + 0.5) * px, lo[1] + (j as f64 + 0.5) * px];
                let e = |a: &[f64; 2], b: &[f64; 2]| {
                    (b[0] - a[0]) * (q[1] - a[1]) - (b[1] - a[1]) * (q[0] - a[0])
                };
                let (w0, w1, w2) = (e(&t[1], &t[2]), e(&t[2], &t[0]), e(&t[0], &t[1]));
                let inside = if area > 0.0 {
                    w0 >= 0.0 && w1 >= 0.0 && w2 >= 0.0
                } else {
                    w0 <= 0.0 && w1 <= 0.0 && w2 <= 0.0
                };
                if inside {
                    bitmap[i + w * j] = true;
                }
            }
        }
    }
    let count = bitmap.iter().filter(|b| **b).count();
    Ok((count as f64 * px * px) as f32)
}

/// Зведена інформація про геометрію (одиниці моделі, якщо не вказано інше).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct GeometryInfo {
    pub triangles: usize,
    pub aabb: Aabb,
    /// Характерна довжина вздовж потоку `L`.
    pub length: f32,
    /// Фронтальна площа `A` (проєкція ⟂ потоку).
    pub frontal_area: f32,
    /// Об'єм (за теоремою про дивергенцію; лише для замкненої сітки; інакше 0).
    pub volume: f64,
    pub topology: ClosedReport,
}

/// Повний аналіз для напряму потоку `flow_dir` (див. [`flow_direction`]).
pub fn analyze(mesh: &TriMesh, flow_dir: [f32; 3]) -> Result<GeometryInfo, GeometryError> {
    let aabb = mesh.aabb()?;
    let topology = check_closed(mesh, None)?;
    Ok(GeometryInfo {
        triangles: mesh.triangle_count(),
        aabb,
        length: length_along(mesh, flow_dir)?,
        frontal_area: frontal_area(mesh, flow_dir, DEFAULT_PROJECTION_RESOLUTION)?,
        volume: if topology.closed { mesh.signed_volume().abs() } else { 0.0 },
        topology,
    })
}

/// [`analyze`] для кутів `α`, `β` (градуси).
pub fn analyze_angles(
    mesh: &TriMesh,
    alpha_deg: f32,
    beta_deg: f32,
) -> Result<GeometryInfo, GeometryError> {
    analyze(mesh, flow_direction(alpha_deg, beta_deg))
}
