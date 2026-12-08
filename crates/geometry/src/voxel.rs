//! Вокселізація трикутної сітки на регулярній декартовій сітці: ray-parity
//! вздовж осі x у центрах комірок (scanline). Трикутники растеризуються у
//! площині (y,z) за правилом top-left з канонічним порядком ребер (без
//! подвійного/пропущеного підрахунку на спільних ребрах і вершинах), а центри
//! колонок зсунуті на ~1e-5 комірки, щоб осьово-вирівняні грані не потрапляли
//! точно на межу. Нативно шари по `z` обробляються паралельно (rayon).

use crate::error::GeometryError;
use crate::mesh::TriMesh;

/// Верхня межа кількості комірок маски (захист від переповнення/OOM).
pub const MAX_VOXEL_CELLS: u64 = 1 << 31;

/// Перевіряє розмір сітки (`checked_mul`, ліміт) ДО будь-якого виділення пам'яті.
pub fn checked_cells(nx: usize, ny: usize, nz: usize) -> Result<usize, GeometryError> {
    if nx == 0 || ny == 0 || nz == 0 {
        return Err(GeometryError::InvalidGrid("нульовий розмір".into()));
    }
    let cells = (nx as u64)
        .checked_mul(ny as u64)
        .and_then(|v| v.checked_mul(nz as u64))
        .ok_or(GeometryError::GridTooLarge {
            cells: u64::MAX,
            limit: MAX_VOXEL_CELLS,
        })?;
    if cells > MAX_VOXEL_CELLS {
        return Err(GeometryError::GridTooLarge {
            cells,
            limit: MAX_VOXEL_CELLS,
        });
    }
    usize::try_from(cells).map_err(|_| GeometryError::GridTooLarge {
        cells,
        limit: MAX_VOXEL_CELLS,
    })
}

/// Зсув центрів колонок (в одиницях комірки), прибирає виродження на гранях.
const JITTER_Y: f64 = 1.3e-5;
const JITTER_Z: f64 = 0.7e-5;

/// Результат вокселізації.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct VoxelReport {
    pub solid_cells: u64,
    /// Колонки з непарною кількістю перетинів (ознака незамкненої сітки).
    pub odd_columns: u64,
}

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
    /// Лише для малих сіток (може панікувати при переповненні); для довільних
    /// розмірів використовуйте [`VoxelGrid::try_new`].
    pub fn new(nx: usize, ny: usize, nz: usize) -> Self {
        Self {
            nx,
            ny,
            nz,
            data: vec![0; nx.saturating_mul(ny).saturating_mul(nz)],
        }
    }

    /// Виділяє нульову маску після валідації розміру; не абортить при OOM.
    pub fn try_new(nx: usize, ny: usize, nz: usize) -> Result<Self, GeometryError> {
        let n = checked_cells(nx, ny, nz)?;
        let mut data: Vec<u8> = Vec::new();
        data.try_reserve_exact(n)
            .map_err(|_| GeometryError::OutOfMemory(n as u64))?;
        data.resize(n, 0);
        Ok(Self { nx, ny, nz, data })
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
    voxelize_with_report(mesh, spec).map(|(g, _)| g)
}

type Tri = [[f64; 3]; 3];

/// Як [`voxelize`], додатково повертає [`VoxelReport`].
pub fn voxelize_with_report(
    mesh: &TriMesh,
    spec: &GridSpec,
) -> Result<(VoxelGrid, VoxelReport), GeometryError> {
    // 1) Валідація розміру ДО виділення пам'яті.
    let n = checked_cells(spec.nx, spec.ny, spec.nz)?;
    if !(spec.cell.is_finite() && spec.cell > 0.0) {
        return Err(GeometryError::InvalidGrid(
            "розмір комірки має бути > 0".into(),
        ));
    }
    mesh.aabb()?;
    let (nx, ny, nz) = (spec.nx, spec.ny, spec.nz);
    let h = spec.cell;
    let o = spec.origin;

    // 2) Трикутники в одиницях комірок + розкладання по шарах z.
    let tris: Vec<Tri> = mesh
        .triangles()
        .map(|t| {
            std::array::from_fn(|i| {
                std::array::from_fn(|a| f64::from((t[i][a] - o[a]) / h))
            })
        })
        .collect();
    let mut layers: Vec<Vec<u32>> = vec![Vec::new(); nz];
    for (ti, p) in tris.iter().enumerate() {
        let zmin = p[0][2].min(p[1][2]).min(p[2][2]);
        let zmax = p[0][2].max(p[1][2]).max(p[2][2]);
        let k0 = (zmin - 1.5).ceil().max(0.0) as usize;
        let k1 = ((zmax + 0.5).floor() as i64).min(nz as i64 - 1);
        if k1 < 0 || k0 >= nz {
            continue;
        }
        for layer in &mut layers[k0..=(k1 as usize)] {
            layer.push(ti as u32);
        }
    }

    // 3) Шари незалежні -> паралельно (нативно).
    let mut grid = VoxelGrid::try_new(nx, ny, nz)?;
    let plane = nx * ny;
    debug_assert_eq!(plane * nz, n);
    let odd_total = run_layers(&mut grid.data, plane, &layers, &tris, nx, ny);
    let report = VoxelReport {
        solid_cells: grid.count_solid() as u64,
        odd_columns: odd_total,
    };
    Ok((grid, report))
}

#[cfg(not(target_arch = "wasm32"))]
fn run_layers(
    data: &mut [u8],
    plane: usize,
    layers: &[Vec<u32>],
    tris: &[Tri],
    nx: usize,
    ny: usize,
) -> u64 {
    use rayon::prelude::*;
    data.par_chunks_mut(plane)
        .enumerate()
        .map(|(k, out)| voxelize_layer(k, &layers[k], tris, nx, ny, out))
        .sum()
}

#[cfg(target_arch = "wasm32")]
fn run_layers(
    data: &mut [u8],
    plane: usize,
    layers: &[Vec<u32>],
    tris: &[Tri],
    nx: usize,
    ny: usize,
) -> u64 {
    data.chunks_mut(plane)
        .enumerate()
        .map(|(k, out)| voxelize_layer(k, &layers[k], tris, nx, ny, out))
        .sum()
}

/// Один шар `z = k`: перетини колонок (y) -> парність -> заповнення. Повертає
/// кількість колонок з непарною кількістю перетинів.
fn voxelize_layer(
    k: usize,
    layer: &[u32],
    tris: &[Tri],
    nx: usize,
    ny: usize,
    out: &mut [u8],
) -> u64 {
    if layer.is_empty() {
        return 0;
    }
    let mut cols: Vec<Vec<f64>> = vec![Vec::new(); ny];
    let qz = k as f64 + 0.5 + JITTER_Z;
    for &ti in layer {
        let p = &tris[ti as usize];
        let zmin = p[0][2].min(p[1][2]).min(p[2][2]);
        let zmax = p[0][2].max(p[1][2]).max(p[2][2]);
        if qz < zmin || qz > zmax {
            continue;
        }
        let ymin = p[0][1].min(p[1][1]).min(p[2][1]);
        let ymax = p[0][1].max(p[1][1]).max(p[2][1]);
        let j0 = (ymin - 0.5 - JITTER_Y).ceil().max(0.0) as usize;
        let j1 = (((ymax - 0.5 - JITTER_Y).floor()) as i64).min(ny as i64 - 1);
        if j1 < 0 {
            continue;
        }
        let area = edge(&p[0], &p[1], p[2][1], p[2][2]);
        if area == 0.0 {
            continue;
        }
        for (j, col) in cols.iter_mut().enumerate().take(j1 as usize + 1).skip(j0) {
            let qy = j as f64 + 0.5 + JITTER_Y;
            let w0 = edge(&p[1], &p[2], qy, qz);
            let w1 = edge(&p[2], &p[0], qy, qz);
            let w2 = edge(&p[0], &p[1], qy, qz);
            if inside(w0, area, &p[1], &p[2])
                && inside(w1, area, &p[2], &p[0])
                && inside(w2, area, &p[0], &p[1])
            {
                col.push((w0 * p[0][0] + w1 * p[1][0] + w2 * p[2][0]) / area);
            }
        }
    }
    let mut odd = 0u64;
    for (j, xs) in cols.iter_mut().enumerate() {
        if xs.len() % 2 == 1 {
            odd += 1;
        }
        xs.sort_by(|a, b| a.total_cmp(b));
        let row = &mut out[j * nx..(j + 1) * nx];
        for pair in xs.chunks_exact(2) {
            // Центр комірки i = i + 0.5 лежить у [pair0, pair1).
            let a = (pair[0] - 0.5).ceil().max(0.0) as usize;
            let b = (pair[1] - 0.5).ceil();
            if b <= 0.0 {
                continue;
            }
            let b = (b as usize).min(nx);
            if a < b {
                row[a..b].fill(1);
            }
        }
    }
    odd
}

/// Знакова площа `(b-a)×(q-a)` у площині (y,z). Для канонічності (точна
/// антисиметрія між сусідніми трикутниками) ребро обчислюється в лексикографічному
/// порядку кінців.
#[inline]
fn edge(a: &[f64; 3], b: &[f64; 3], qy: f64, qz: f64) -> f64 {
    if (a[1], a[2]) <= (b[1], b[2]) {
        (b[1] - a[1]) * (qz - a[2]) - (b[2] - a[2]) * (qy - a[1])
    } else {
        -((a[1] - b[1]) * (qz - b[2]) - (a[2] - b[2]) * (qy - b[1]))
    }
}

/// Включно/виключно за правилом top-left (на нулі — за напрямком ребра).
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
