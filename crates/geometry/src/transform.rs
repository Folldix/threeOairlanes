//! Конвенція осей/кутів AeroTunnel та підготовка моделі до сітки.
//!
//! # Осі (правосторонні)
//!
//! * `x` — вздовж потоку (вхід при `x = 0`, потік у `+x`);
//! * `y` — вертикаль (вгору, Y-up як у glTF);
//! * `z` — розмах (поперечна вісь, `z = x × y`; для спостерігача, що дивиться
//!   за потоком, `+z` — праворуч).
//!
//! # Кути (напрям набігаючого потоку в системі моделі)
//!
//! `d(α, β) = R_y(β) · R_z(α) · x̂ = (cos α cos β, sin α, −cos α sin β)`,
//! де `R_z`, `R_y` — звичайні праві повороти.
//!
//! * `α` — кут атаки (обертання навколо поперечної осі `z`). `α > 0`: потік
//!   набігає знизу (ніс моделі «піднятий», підйомна сила в `+y`).
//! * `β` — кут ковзання (обертання навколо вертикальної осі `y`). `β > 0`:
//!   вітер із боку `+z` (потік отримує компоненту `−z`).
//!
//! Солвер реалізує кути **обертанням вектора швидкості на вході**, а не
//! моделі (маска лишається незмінною, без повторної вокселізації). Для
//! еквівалентного повороту самої моделі (напр. для експорту/візуалізації)
//! служить [`rotate_model_for_angles`] (`v' = Rᵀ v` навколо центру AABB).

use crate::error::GeometryError;
use crate::mesh::{Mat3, TriMesh};

/// Одиничний вектор напряму потоку для кутів `α`, `β` (градуси).
pub fn flow_direction(alpha_deg: f32, beta_deg: f32) -> [f32; 3] {
    let (a, b) = (alpha_deg.to_radians(), beta_deg.to_radians());
    [a.cos() * b.cos(), a.sin(), -a.cos() * b.sin()]
}

/// Матриця `R = R_y(β) · R_z(α)`, така що `R · x̂ = flow_direction(α, β)`.
pub fn flow_rotation(alpha_deg: f32, beta_deg: f32) -> Mat3 {
    let (a, b) = (alpha_deg.to_radians(), beta_deg.to_radians());
    let (sa, ca, sb, cb) = (a.sin(), a.cos(), b.sin(), b.cos());
    // R_y(β) = [[cb,0,sb],[0,1,0],[-sb,0,cb]]; R_z(α) = [[ca,-sa,0],[sa,ca,0],[0,0,1]]
    [
        [cb * ca, -cb * sa, sb],
        [sa, ca, 0.0],
        [-sb * ca, sb * sa, cb],
    ]
}

/// Одиничний напрям підйомної сили: перпендикулярний потоку, у площині
/// `(d, ŷ)`, з додатною `y`-компонентою. Для виродженого випадку (`d ∥ ŷ`) — `−x̂`.
pub fn lift_direction(d: [f32; 3]) -> [f32; 3] {
    let dy = d[1];
    let l = [-dy * d[0], 1.0 - dy * dy, -dy * d[2]];
    let n = (l[0] * l[0] + l[1] * l[1] + l[2] * l[2]).sqrt();
    if n < 1e-6 {
        [-1.0, 0.0, 0.0]
    } else {
        [l[0] / n, l[1] / n, l[2] / n]
    }
}

/// Одиничний напрям бокової сили `s = d × l` (при α = β = 0 це `+z`).
pub fn side_direction(d: [f32; 3], l: [f32; 3]) -> [f32; 3] {
    [
        d[1] * l[2] - d[2] * l[1],
        d[2] * l[0] - d[0] * l[2],
        d[0] * l[1] - d[1] * l[0],
    ]
}

/// Обертає модель на `Rᵀ` навколо `pivot` (за замовчуванням — центр AABB), так що
/// потік уздовж `+x` у новій системі еквівалентний потоку `flow_direction(α, β)` у старій.
pub fn rotate_model_for_angles(
    mesh: &mut TriMesh,
    alpha_deg: f32,
    beta_deg: f32,
    pivot: Option<[f32; 3]>,
) -> Result<(), GeometryError> {
    let p = match pivot {
        Some(p) => p,
        None => mesh.aabb()?.center(),
    };
    let r = flow_rotation(alpha_deg, beta_deg);
    let rt: Mat3 = std::array::from_fn(|i| std::array::from_fn(|j| r[j][i]));
    mesh.translate([-p[0], -p[1], -p[2]]);
    mesh.apply_mat3(&rt);
    mesh.translate(p);
    Ok(())
}

/// Параметри розміщення моделі у розрахунковій сітці.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PlaceSpec {
    /// Бажана довжина моделі вздовж потоку (`x`) у комірках -> характерна довжина `L`.
    pub length_cells: f32,
    /// Куди помістити центр AABB моделі (у комірках).
    pub center_cells: [f32; 3],
}

/// Масштабує (рівномірно) так, що розмір AABB по `x` = `length_cells`, і зсуває
/// центр AABB у `center_cells`. Повертає масштаб (комірок на одиницю моделі).
pub fn place_in_grid(mesh: &mut TriMesh, spec: &PlaceSpec) -> Result<f32, GeometryError> {
    let bb = mesh.aabb()?;
    let lx = bb.size()[0];
    if !(lx.is_finite() && lx > 0.0) {
        return Err(GeometryError::Degenerate(
            "розмір моделі вздовж x дорівнює нулю".into(),
        ));
    }
    if !(spec.length_cells.is_finite() && spec.length_cells > 0.0) {
        return Err(GeometryError::InvalidGrid("length_cells має бути > 0".into()));
    }
    let s = spec.length_cells / lx;
    let c = bb.center();
    mesh.translate([-c[0], -c[1], -c[2]]);
    mesh.scale(s);
    mesh.translate(spec.center_cells);
    Ok(s)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rotation_maps_x_to_direction_and_is_orthonormal() {
        for (a, b) in [(0.0, 0.0), (10.0, 0.0), (0.0, 15.0), (12.0, -7.0)] {
            let r = flow_rotation(a, b);
            let d = flow_direction(a, b);
            for i in 0..3 {
                assert!((r[i][0] - d[i]).abs() < 1e-6);
            }
            for i in 0..3 {
                for j in 0..3 {
                    let dot: f32 = (0..3).map(|k| r[k][i] * r[k][j]).sum();
                    assert!((dot - f32::from(u8::from(i == j))).abs() < 1e-5);
                }
            }
        }
    }

    #[test]
    fn signs_and_wind_axes() {
        let d = flow_direction(10.0, 0.0);
        assert!(d[1] > 0.0, "α>0 -> потік має +y");
        let d = flow_direction(0.0, 10.0);
        assert!(d[2] < 0.0, "β>0 -> потік має -z");
        let d = flow_direction(0.0, 0.0);
        let l = lift_direction(d);
        let s = side_direction(d, l);
        assert!((l[1] - 1.0).abs() < 1e-6 && (s[2] - 1.0).abs() < 1e-6);
        let d = flow_direction(20.0, 10.0);
        let l = lift_direction(d);
        let dot: f32 = (0..3).map(|i| d[i] * l[i]).sum();
        assert!(dot.abs() < 1e-5 && l[1] > 0.0);
    }
}
