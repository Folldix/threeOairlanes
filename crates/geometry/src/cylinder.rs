//! Генератори тестового циліндра: аналітична 2D-маска та трикутна сітка.

use crate::mesh::TriMesh;
use crate::voxel::VoxelGrid;

/// Аналітична 2D-маска кругового циліндра (nz = 1). Центр `(cx, cy)` та радіус
/// `r` — у координатах комірок (центр комірки `i` лежить у `i + 0.5`).
pub fn cylinder_mask_2d(nx: usize, ny: usize, cx: f32, cy: f32, r: f32) -> VoxelGrid {
    let mut g = VoxelGrid::new(nx, ny, 1);
    for y in 0..ny {
        for x in 0..nx {
            let dx = x as f32 + 0.5 - cx;
            let dy = y as f32 + 0.5 - cy;
            if dx * dx + dy * dy <= r * r {
                g.set(x, y, 0, true);
            }
        }
    }
    g
}

/// Закрита трикутна сітка циліндра з віссю вздовж z.
pub fn cylinder_mesh(center: [f32; 2], radius: f32, z0: f32, z1: f32, segments: usize) -> TriMesh {
    let n = segments.max(3);
    let p = |i: usize| {
        let a = std::f32::consts::TAU * (i % n) as f32 / n as f32;
        [center[0] + radius * a.cos(), center[1] + radius * a.sin()]
    };
    let mut tris = Vec::with_capacity(n * 4);
    for i in 0..n {
        let (a, b) = (p(i), p(i + 1));
        // бічна поверхня
        tris.push([[a[0], a[1], z0], [b[0], b[1], z0], [b[0], b[1], z1]]);
        tris.push([[a[0], a[1], z0], [b[0], b[1], z1], [a[0], a[1], z1]]);
        // торці
        tris.push([
            [center[0], center[1], z0],
            [b[0], b[1], z0],
            [a[0], a[1], z0],
        ]);
        tris.push([
            [center[0], center[1], z1],
            [a[0], a[1], z1],
            [b[0], b[1], z1],
        ]);
    }
    TriMesh::from_triangles(tris)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::voxel::{GridSpec, voxelize};

    #[test]
    fn analytic_area_close_to_pi_r2() {
        let g = cylinder_mask_2d(200, 100, 60.0, 50.0, 20.0);
        let area = g.count_solid() as f32;
        let exact = std::f32::consts::PI * 400.0;
        assert!((area - exact).abs() / exact < 0.02, "area {area}");
    }

    #[test]
    fn mesh_voxelization_matches_analytic() {
        let mesh = cylinder_mesh([60.0, 50.0], 20.0, -1.0, 2.0, 256);
        let spec = GridSpec::unit(200, 100, 1);
        let vg = match voxelize(&mesh, &spec) {
            Ok(v) => v,
            Err(e) => panic!("{e}"),
        };
        let an = cylinder_mask_2d(200, 100, 60.0, 50.0, 20.0);
        let diff = vg
            .data()
            .iter()
            .zip(an.data())
            .filter(|(a, b)| a != b)
            .count();
        assert!(diff <= 12, "diff {diff}");
        assert!(vg.count_solid() > 1200);
    }
}
