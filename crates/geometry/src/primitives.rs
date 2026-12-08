//! Замкнені еталонні поверхні (для тестів, демо та валідації): сфера і паралелепіпед.
//! Нормалі спрямовані назовні (додатний підписаний об'єм).

use crate::mesh::TriMesh;

/// UV-сфера: `n_lat` поясів по широті (>= 2) і `n_lon` по довготі (>= 3); вісь полюсів — `y`.
pub fn sphere_mesh(center: [f32; 3], radius: f32, n_lat: usize, n_lon: usize) -> TriMesh {
    let (n_lat, n_lon) = (n_lat.max(2), n_lon.max(3));
    // Вершина (i, j): i in 0..=n_lat — широта від північного (+y) полюса, j — довгота.
    let p = |i: usize, j: usize| -> [f32; 3] {
        let th = std::f32::consts::PI * i as f32 / n_lat as f32;
        if i == 0 {
            return [center[0], center[1] + radius, center[2]];
        }
        if i == n_lat {
            return [center[0], center[1] - radius, center[2]];
        }
        let ph = std::f32::consts::TAU * (j % n_lon) as f32 / n_lon as f32;
        [
            center[0] + radius * th.sin() * ph.cos(),
            center[1] + radius * th.cos(),
            center[2] + radius * th.sin() * ph.sin(),
        ]
    };
    let mut tris = Vec::with_capacity(2 * n_lat * n_lon);
    for i in 0..n_lat {
        for j in 0..n_lon {
            let (a, b, c, d) = (p(i, j), p(i, j + 1), p(i + 1, j + 1), p(i + 1, j));
            // Орієнтація: нормалі назовні (перевірено тестом на signed_volume > 0).
            if i != 0 {
                tris.push([a, b, d]);
            }
            if i != n_lat - 1 {
                tris.push([b, c, d]);
            }
        }
    }
    TriMesh::from_triangles(tris)
}

/// Осьово-вирівняний паралелепіпед `[lo, hi]`.
pub fn box_mesh(lo: [f32; 3], hi: [f32; 3]) -> TriMesh {
    let c = [
        [lo[0], lo[1], lo[2]],
        [hi[0], lo[1], lo[2]],
        [hi[0], hi[1], lo[2]],
        [lo[0], hi[1], lo[2]],
        [lo[0], lo[1], hi[2]],
        [hi[0], lo[1], hi[2]],
        [hi[0], hi[1], hi[2]],
        [lo[0], hi[1], hi[2]],
    ];
    let q = [
        [0, 3, 2, 1],
        [4, 5, 6, 7],
        [0, 1, 5, 4],
        [2, 3, 7, 6],
        [1, 2, 6, 5],
        [0, 4, 7, 3],
    ];
    let mut t = Vec::with_capacity(12);
    for f in q {
        t.push([c[f[0]], c[f[1]], c[f[2]]]);
        t.push([c[f[0]], c[f[2]], c[f[3]]]);
    }
    TriMesh::from_triangles(t)
}
