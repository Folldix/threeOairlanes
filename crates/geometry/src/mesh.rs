use crate::error::GeometryError;

/// Осево-вирівняний обмежувальний паралелепіпед.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Aabb {
    pub min: [f32; 3],
    pub max: [f32; 3],
}

impl Aabb {
    /// Розмір по кожній осі.
    pub fn size(&self) -> [f32; 3] {
        [
            self.max[0] - self.min[0],
            self.max[1] - self.min[1],
            self.max[2] - self.min[2],
        ]
    }

    /// Центр коробки.
    pub fn center(&self) -> [f32; 3] {
        [
            0.5 * (self.min[0] + self.max[0]),
            0.5 * (self.min[1] + self.max[1]),
            0.5 * (self.min[2] + self.max[2]),
        ]
    }
}

/// Трикутна сітка: незалежні трикутники (по три вершини), без індексації.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct TriMesh {
    /// Вершини; `vertices.len() == 3 * triangle_count()`.
    pub vertices: Vec<[f32; 3]>,
}

impl TriMesh {
    pub fn from_triangles(tris: Vec<[[f32; 3]; 3]>) -> Self {
        Self {
            vertices: tris.into_iter().flatten().collect(),
        }
    }

    pub fn triangle_count(&self) -> usize {
        self.vertices.len() / 3
    }

    /// Ітератор по трикутниках.
    pub fn triangles(&self) -> impl Iterator<Item = [[f32; 3]; 3]> + '_ {
        self.vertices.chunks_exact(3).map(|c| [c[0], c[1], c[2]])
    }

    /// AABB сітки; помилка, якщо сітка порожня або має нескінченні вершини.
    pub fn aabb(&self) -> Result<Aabb, GeometryError> {
        if self.vertices.is_empty() {
            return Err(GeometryError::EmptyMesh);
        }
        let mut min = [f32::INFINITY; 3];
        let mut max = [f32::NEG_INFINITY; 3];
        for (i, v) in self.vertices.iter().enumerate() {
            if !v.iter().all(|c| c.is_finite()) {
                return Err(GeometryError::NonFiniteVertex(i));
            }
            for a in 0..3 {
                min[a] = min[a].min(v[a]);
                max[a] = max[a].max(v[a]);
            }
        }
        Ok(Aabb { min, max })
    }

    /// Зсув усіх вершин.
    pub fn translate(&mut self, d: [f32; 3]) {
        for v in &mut self.vertices {
            for a in 0..3 {
                v[a] += d[a];
            }
        }
    }

    /// Рівномірне масштабування відносно початку координат.
    pub fn scale(&mut self, s: f32) {
        for v in &mut self.vertices {
            for c in v.iter_mut() {
                *c *= s;
            }
        }
    }
}
