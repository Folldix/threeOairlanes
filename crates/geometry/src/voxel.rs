//! Вокселізація трикутної сітки на регулярній декартовій сітці (ray-parity
//! вздовж осі x у центрах комірок).

use crate::error::GeometryError;
use crate::mesh::TriMesh;

/// Регулярна сітка в світових координатах.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct GridSpec {
    pub nx: usize,
    pub ny: usize,
    pub nz: usize,
    /// Світові координати нижнього кута комірки (0,0,0).
    pub origin: [f32; 3],
    /// Розмір комірки (куб).
    pub cell: f32,
}

impl GridSpec {
    /// Сітка з початком у нулі та одиничною коміркою.
    pub fn unit(nx: usize, ny: usize, nz: usize) -> Self {
        Self {
            nx,
            ny,
            nz,
            origin: [0.0; 3],
            cell: 1.0,
        }
    }
}

/// Маска зайнятості: 1 = тверда комірка, 0 = рідина.
/// Індексація: `i = x + nx * (y + ny * z)`.
#[derive(Debug, Clone, PartialEq)]
pub struct VoxelGrid {
    nx: usize,
    ny: usize,
    nz: usize,
    data: Vec<u8>,
}

impl VoxelGrid {
    pub fn new(nx: usize, ny: usize, nz: usize) -> Self {
        Self {
            nx,
            ny,
            nz,
            data: vec![0; nx * ny * nz],
        }
    }

    pub fn dims(&self) -> (usize, usize, usize) {
        (self.nx, self.ny, self.nz)
    }

    pub fn data(&self) -> &[u8] {
        &self.data
    }

    pub fn into_data(self) -> Vec<u8> {
        self.data
    }

    #[inline]
    pub fn index(&self, x: usize, y: usize, z: usize) -> usize {
        x + self.nx * (y + self.ny * z)
    }

    pub fn get(&self, x: usize, y: usize, z: usize) -> bool {
        self.data.get(self.index(x, y, z)).is_some_and(|v| *v != 0)
    }

    /// Встановлює комірку; координати поза сіткою ігноруються.
    pub fn set(&mut self, x: usize, y: usize, z: usize, solid: bool) {
        if x < self.nx && y < self.ny && z < self.nz {
            let i = self.index(x, y, z);
            self.data[i] = u8::from(solid);
        }
    }

    pub fn count_solid(&self) -> usize {
        self.data.iter().filter(|v| **v != 0).count()
    }

    /// Упаковка у бітову маску (LSB-first, 32 біти на слово).
    pub fn to_bitset(&self) -> Vec<u32> {
        let mut out = vec![0u32; self.data.len().div_ceil(32)];
        for (i, v) in self.data.iter().enumerate() {
            if *v != 0 {
                out[i / 32] |= 1 << (i % 32);
            }
        }
        out
    }
}

/// Вокселізує замкнену сітку. Комірка суцільна, якщо її центр лежить усередині.
pub fn voxelize(mesh: &TriMesh, spec: &GridSpec) -> Result<VoxelGrid, GeometryError> {
    if spec.nx == 0 || spec.ny == 0 || spec.nz == 0 {
        return Err(GeometryError::InvalidGrid("нульовий розмір".into()));
    }
    if !(spec.cell.is_finite() && spec.cell > 0.0) {
        return Err(GeometryError::InvalidGrid(
            "розмір комірки має бути > 0".into(),
        ));
    }
    mesh.aabb()?;
    let (nx, ny, nz) = (spec.nx, spec.ny, spec.nz);
    // Перетин по x для кожної колонки (y,z).
    let mut cols: Vec<Vec<f32>> = vec![Vec::new(); ny * nz];
    let h = spec.cell;
    let o = spec.origin;

    for tri in mesh.triangles() {
        // Координати в одиницях комірок.
        let p: [[f64; 3]; 3] =
            std::array::from_fn(|i| std::array::from_fn(|a| f64::from((tri[i][a] - o[a]) / h)));
        let (ymin, ymax) = (
            p[0][1].min(p[1][1]).min(p[2][1]),
            p[0][1].max(p[1][1]).max(p[2][1]),
        );
        let (zmin, zmax) = (
            p[0][2].min(p[1][2]).min(p[2][2]),
            p[0][2].max(p[1][2]).max(p[2][2]),
        );
        let j0 = ((ymin - 0.5).ceil().max(0.0)) as usize;
        let k0 = ((zmin - 0.5).ceil().max(0.0)) as usize;
        let j1 = (((ymax - 0.5).floor()) as i64).min(ny as i64 - 1);
        let k1 = (((zmax - 0.5).floor()) as i64).min(nz as i64 - 1);
        if j1 < 0 || k1 < 0 {
            continue;
        }
        // Орієнтована площа трикутника в проєкції на (y,z).
        let area = edge(&p[0], &p[1], &p[2]);
        if area == 0.0 {
            continue;
        }
        for k in k0..=(k1 as usize) {
            for j in j0..=(j1 as usize) {
                let (qy, qz) = (j as f64 + 0.5, k as f64 + 0.5);
                let w0 = edge2(&p[1], &p[2], qy, qz);
                let w1 = edge2(&p[2], &p[0], qy, qz);
                let w2 = edge2(&p[0], &p[1], qy, qz);
                // Правило вершин, що не допускає подвійного підрахунку на ребрах.
                if inside(w0, area, &p[1], &p[2])
                    && inside(w1, area, &p[2], &p[0])
                    && inside(w2, area, &p[0], &p[1])
                {
                    let x = (w0 * p[0][0] + w1 * p[1][0] + w2 * p[2][0]) / area;
                    cols[j + ny * k].push(x as f32);
                }
            }
        }
    }

    let mut grid = VoxelGrid::new(nx, ny, nz);
    for k in 0..nz {
        for j in 0..ny {
            let xs = &mut cols[j + ny * k];
            xs.sort_by(|a, b| a.total_cmp(b));
            for pair in xs.chunks_exact(2) {
                // Комірка i має центр i+0.5 у діапазоні [pair0, pair1).
                let a = ((pair[0] - 0.5).ceil().max(0.0)) as usize;
                let b = (pair[1] - 0.5).ceil();
                if b <= 0.0 {
                    continue;
                }
                let b = (b as usize).min(nx);
                for i in a..b {
                    grid.set(i, j, k, true);
                }
            }
        }
    }
    Ok(grid)
}

#[inline]
fn edge(a: &[f64; 3], b: &[f64; 3], c: &[f64; 3]) -> f64 {
    edge2(a, b, c[1], c[2])
}

/// Знакова площа (b-a)×(q-a) у площині (y,z).
#[inline]
fn edge2(a: &[f64; 3], b: &[f64; 3], qy: f64, qz: f64) -> f64 {
    (b[1] - a[1]) * (qz - a[2]) - (b[2] - a[2]) * (qy - a[1])
}

/// Включно/виключно за правилом top-left (спрощено: на нулі — за напрямком ребра).
#[inline]
fn inside(w: f64, area: f64, a: &[f64; 3], b: &[f64; 3]) -> bool {
    if w != 0.0 {
        return (w > 0.0) == (area > 0.0);
    }
    let dy = b[1] - a[1];
    let dz = b[2] - a[2];
    if area > 0.0 {
        dy > 0.0 || (dy == 0.0 && dz > 0.0)
    } else {
        dy < 0.0 || (dy == 0.0 && dz < 0.0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cube(lo: f32, hi: f32) -> TriMesh {
        let v = |x: f32, y: f32, z: f32| [x, y, z];
        let c = [
            v(lo, lo, lo),
            v(hi, lo, lo),
            v(hi, hi, lo),
            v(lo, hi, lo),
            v(lo, lo, hi),
            v(hi, lo, hi),
            v(hi, hi, hi),
            v(lo, hi, hi),
        ];
        let q = [
            [0, 3, 2, 1],
            [4, 5, 6, 7],
            [0, 1, 5, 4],
            [2, 3, 7, 6],
            [1, 2, 6, 5],
            [0, 4, 7, 3],
        ];
        let mut t = Vec::new();
        for f in q {
            t.push([c[f[0]], c[f[1]], c[f[2]]]);
            t.push([c[f[0]], c[f[2]], c[f[3]]]);
        }
        TriMesh::from_triangles(t)
    }

    #[test]
    fn cube_volume_exact() {
        let spec = GridSpec::unit(10, 10, 10);
        let g = voxelize(&cube(2.0, 6.0), &spec).map_err(|e| e.to_string());
        let g = match g {
            Ok(g) => g,
            Err(e) => panic!("{e}"),
        };
        assert_eq!(g.count_solid(), 64);
        assert!(g.get(2, 2, 2) && g.get(5, 5, 5));
        assert!(!g.get(1, 2, 2) && !g.get(6, 5, 5));
    }

    #[test]
    fn invalid_grid_is_error() {
        assert!(voxelize(&cube(0.0, 1.0), &GridSpec::unit(0, 1, 1)).is_err());
        assert!(voxelize(&TriMesh::default(), &GridSpec::unit(1, 1, 1)).is_err());
    }

    #[test]
    fn bitset_packs() {
        let mut g = VoxelGrid::new(40, 1, 1);
        g.set(0, 0, 0, true);
        g.set(33, 0, 0, true);
        assert_eq!(g.to_bitset(), vec![1, 2]);
    }
}
