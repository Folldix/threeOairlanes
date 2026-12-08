//! Перевірка замкненості (manifold): кожне ребро має належати рівно двом
//! трикутникам. Вершини зварюються за квантованими координатами.

use std::collections::HashMap;

use crate::error::GeometryError;
use crate::mesh::TriMesh;

/// Звіт про топологію сітки.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct ClosedReport {
    /// `true`, якщо немає відкритих і неманифолдних ребер.
    pub closed: bool,
    /// Ребра, що належать лише одному трикутнику (отвори).
    pub open_edges: usize,
    /// Ребра, що належать > 2 трикутникам.
    pub non_manifold_edges: usize,
    /// Ребра з двома трикутниками однакової орієнтації (суперечлива орієнтація
    /// нормалей; на парність-вокселізацію не впливає).
    pub orientation_conflicts: usize,
    /// Трикутники з двома і більше зваренними вершинами (ігноруються).
    pub degenerate_triangles: usize,
    /// Кількість унікальних вершин після зварювання.
    pub unique_vertices: usize,
}

/// Аналізує топологію. `weld_tolerance` — абсолютна відстань зварювання вершин;
/// `None` -> `1e-6 * діагональ AABB`.
pub fn check_closed(
    mesh: &TriMesh,
    weld_tolerance: Option<f32>,
) -> Result<ClosedReport, GeometryError> {
    let bb = mesh.aabb()?;
    let s = bb.size();
    let diag = (s[0] * s[0] + s[1] * s[1] + s[2] * s[2]).sqrt();
    let tol = weld_tolerance.unwrap_or(1e-6 * diag).max(f32::MIN_POSITIVE);
    let inv = 1.0 / f64::from(tol);

    let mut ids: HashMap<[i64; 3], u32> = HashMap::new();
    let mut vid = Vec::with_capacity(mesh.vertices.len());
    for v in &mesh.vertices {
        let key = [
            (f64::from(v[0]) * inv).round() as i64,
            (f64::from(v[1]) * inv).round() as i64,
            (f64::from(v[2]) * inv).round() as i64,
        ];
        let next = ids.len() as u32;
        vid.push(*ids.entry(key).or_insert(next));
    }

    // (кількість, прямі напрямки a<b, зворотні)
    let mut edges: HashMap<(u32, u32), (u32, u32, u32)> = HashMap::new();
    let mut degenerate = 0usize;
    for t in vid.chunks_exact(3) {
        if t[0] == t[1] || t[1] == t[2] || t[0] == t[2] {
            degenerate += 1;
            continue;
        }
        for (a, b) in [(t[0], t[1]), (t[1], t[2]), (t[2], t[0])] {
            let (key, fwd) = if a < b { ((a, b), true) } else { ((b, a), false) };
            let e = edges.entry(key).or_insert((0, 0, 0));
            e.0 += 1;
            if fwd {
                e.1 += 1;
            } else {
                e.2 += 1;
            }
        }
    }
    let mut r = ClosedReport {
        degenerate_triangles: degenerate,
        unique_vertices: ids.len(),
        ..Default::default()
    };
    for (n, f, b) in edges.values() {
        match *n {
            1 => r.open_edges += 1,
            2 => {
                if *f != 1 || *b != 1 {
                    r.orientation_conflicts += 1;
                }
            }
            _ => r.non_manifold_edges += 1,
        }
    }
    r.closed = r.open_edges == 0 && r.non_manifold_edges == 0 && !edges.is_empty();
    Ok(r)
}
