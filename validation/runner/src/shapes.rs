//! Параметричні замкнені поверхні еталонних кейсів (NACA 0012, тіло Ахмеда).
//! Профіль лежить у площині `xy` (x — потік, y — вертикаль) і екструдується вздовж `z`.
//! Така ж геометрія записується у STL (`validation-runner gen-stl`).

use aerotunnel_geometry::TriMesh;

/// Екструзія зіркоподібного (відносно центроїда) контуру CCW у `xy` вздовж `z`.
fn extrude(poly: &[[f32; 2]], z0: f32, z1: f32) -> TriMesh {
    let n = poly.len();
    let cx = poly.iter().map(|p| p[0]).sum::<f32>() / n as f32;
    let cy = poly.iter().map(|p| p[1]).sum::<f32>() / n as f32;
    let mut tris = Vec::with_capacity(4 * n);
    for i in 0..n {
        let [xa, ya] = poly[i];
        let [xb, yb] = poly[(i + 1) % n];
        tris.push([[xa, ya, z0], [xb, yb, z0], [xb, yb, z1]]);
        tris.push([[xa, ya, z0], [xb, yb, z1], [xa, ya, z1]]);
        tris.push([[cx, cy, z1], [xa, ya, z1], [xb, yb, z1]]);
        tris.push([[cx, cy, z0], [xb, yb, z0], [xa, ya, z0]]);
    }
    TriMesh::from_triangles(tris)
}

/// NACA 0012 (замкнена задня кромка, t = 0.12), хорда 1 (x: 0..1), центр хорди на y = 0.
pub fn naca0012(z0: f32, z1: f32) -> TriMesh {
    const N: usize = 80;
    let t = 0.12f32;
    let yt = |x: f32| {
        5.0 * t * (0.2969 * x.sqrt() - 0.126 * x - 0.3516 * x * x + 0.2843 * x.powi(3) - 0.1036 * x.powi(4))
    };
    let xs: Vec<f32> = (0..=N)
        .map(|i| 0.5 * (1.0 - (std::f32::consts::PI * i as f32 / N as f32).cos()))
        .collect();
    let mut poly: Vec<[f32; 2]> = xs.iter().rev().map(|&x| [x, yt(x)]).collect(); // TE -> LE (верх)
    poly.extend(xs[1..N].iter().map(|&x| [x, -yt(x)])); // LE -> TE (низ)
    extrude(&poly, z0, z1)
}

/// Тіло Ахмеда (Ahmed 1984), мм: L = 1044, H = 288, W = 389, радіус носа 100, довжина скосу 222 мм.
/// Без стійок і кліренсу (див. validation/README.md); центр бази — початок координат XY.
pub fn ahmed(slant_deg: f32, z0: f32, z1: f32) -> TriMesh {
    let (l, h, r, slant_len) = (1044.0f32, 288.0f32, 100.0f32, 222.0f32);
    let arc = |cx: f32, cy: f32, a0: f32, a1: f32, n: usize| -> Vec<[f32; 2]> {
        (0..=n)
            .map(|i| {
                let a = (a0 + (a1 - a0) * i as f32 / n as f32).to_radians();
                [cx + r * a.cos(), cy + r * a.sin()]
            })
            .collect()
    };
    let rear_top = h - slant_len * slant_deg.to_radians().tan();
    let mut poly = vec![[r, 0.0], [l, 0.0], [l, rear_top], [l - slant_len, h]];
    poly.extend(arc(r, h - r, 90.0, 180.0, 10));
    let mut low = arc(r, r, 180.0, 270.0, 10);
    low.pop();
    poly.extend(low);
    extrude(&poly, z0, z1)
}
