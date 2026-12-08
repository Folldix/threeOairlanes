//! Решітка D3Q19: набір швидкостей, ваги, таблиці дзеркал. Єдине джерело істини:
//! з цих констант генерується WGSL-заголовок шейдера ([`wgsl_header`]), тож CPU-тести
//! перевіряють саме ті таблиці, що потрапляють на GPU.

/// Кількість дискретних швидкостей.
pub const Q: usize = 19;

/// Дискретні швидкості `c_i = (cx, cy, cz)`. Пари протилежних напрямків сусідні (`1,2`, `3,4`, ...).
pub const C: [[i32; 3]; Q] = [
    [0, 0, 0],
    [1, 0, 0],
    [-1, 0, 0],
    [0, 1, 0],
    [0, -1, 0],
    [0, 0, 1],
    [0, 0, -1],
    [1, 1, 0],
    [-1, -1, 0],
    [1, -1, 0],
    [-1, 1, 0],
    [1, 0, 1],
    [-1, 0, -1],
    [1, 0, -1],
    [-1, 0, 1],
    [0, 1, 1],
    [0, -1, -1],
    [0, 1, -1],
    [0, -1, 1],
];

/// Ваги: 1/3 (спокій), 1/18 (6 осьових), 1/36 (12 діагональних).
pub fn weight(i: usize) -> f32 {
    match i {
        0 => 1.0 / 3.0,
        1..=6 => 1.0 / 18.0,
        _ => 1.0 / 36.0,
    }
}

/// Індекс протилежного напрямку.
pub fn opposite(i: usize) -> usize {
    find(|c| [-c[0], -c[1], -c[2]], i)
}

/// Дзеркало відносно площини `y` (знак `cy` змінюється): free-slip на стінках y.
pub fn mirror_y(i: usize) -> usize {
    find(|c| [c[0], -c[1], c[2]], i)
}

/// Дзеркало відносно площини `z`.
pub fn mirror_z(i: usize) -> usize {
    find(|c| [c[0], c[1], -c[2]], i)
}

fn find(f: impl Fn([i32; 3]) -> [i32; 3], i: usize) -> usize {
    let t = f(C[i]);
    C.iter().position(|c| *c == t).unwrap_or(0)
}

/// Байти пам'яті на комірку: два буфери популяцій f32 x 19 + маска (1 байт).
pub const BYTES_PER_CELL_CORE: u64 = 2 * Q as u64 * 4 + 1;
/// Додатково при `macro_textures`: rgba16float (швидкість) + rgba16float (завихреність) + r32float (густина).
pub const BYTES_PER_CELL_MACRO_TEXTURES: u64 = 8 + 8 + 4;

/// WGSL-заголовок із таблицями решітки.
pub fn wgsl_header() -> String {
    let arr_i32 = |name: &str, f: &dyn Fn(usize) -> i32| {
        let v: Vec<String> = (0..Q).map(|i| f(i).to_string()).collect();
        format!("var<private> {name}: array<i32, {Q}> = array<i32, {Q}>({});\n", v.join(", "))
    };
    let arr_u32 = |name: &str, f: &dyn Fn(usize) -> usize| {
        let v: Vec<String> = (0..Q).map(|i| format!("{}u", f(i))).collect();
        format!("var<private> {name}: array<u32, {Q}> = array<u32, {Q}>({});\n", v.join(", "))
    };
    let w: Vec<String> = (0..Q).map(|i| format!("{:.9}", weight(i))).collect();
    let mut s = String::new();
    s.push_str(&arr_i32("CX", &|i| C[i][0]));
    s.push_str(&arr_i32("CY", &|i| C[i][1]));
    s.push_str(&arr_i32("CZ", &|i| C[i][2]));
    s.push_str(&arr_u32("OPP", &opposite));
    s.push_str(&arr_u32("MIRY", &mirror_y));
    s.push_str(&arr_u32("MIRZ", &mirror_z));
    s.push_str(&format!("var<private> W: array<f32, {Q}> = array<f32, {Q}>({});\n", w.join(", ")));
    s
}

/// Згенерований (розгорнутий) WGSL-код злитого stream+collide: усі індекси напрямків і
/// таблиці стають константами часу компіляції (без динамічної індексації private-масивів,
/// що на GPU призводить до local memory і падіння швидкості у рази).
pub fn wgsl_step_fn() -> String {
    use std::fmt::Write;
    let mut s = String::new();
    // Локальна швидкість комірки на відкритій межі (нормальна компонента freestream).
    s.push_str("fn wall_local_velocity(id: u32) -> vec3<f32> {\n\tlet n = p.n_cells;\n");
    let rho_sum: String = (0..Q).map(|i| format!("f_in[{i}u * n + id]")).collect::<Vec<_>>().join(" + ");
    let _ = writeln!(s, "\tlet rho = {rho_sum};");
    for (name, a) in [("mx", 0), ("my", 1), ("mz", 2)] {
        let mut t = String::from("0.0");
        for (i, c) in C.iter().enumerate() {
            match c[a] {
                0 => {}
                1 => {
                    let _ = write!(t, " + f_in[{i}u * n + id]");
                }
                _ => {
                    let _ = write!(t, " - f_in[{i}u * n + id]");
                }
            }
        }
        let _ = writeln!(s, "\tlet {name} = {t};");
    }
    s.push_str("\treturn vec3<f32>(mx, my, mz) / rho;\n}\n\n");
    s.push_str(
        "fn collide_stream(id: u32, x: i32, y: i32, z: i32) {\n\
         \tlet n = p.n_cells;\n\
         \tlet on_wall = y == 0 || y == i32(p.ny) - 1 || z == 0 || z == i32(p.nz) - 1;\n\
         \tvar u_c = vec3<f32>(0.0);\n\
         \tif (on_wall && (p.y_mode == 3u || p.z_mode == 3u)) {\n\
         \t\tu_c = wall_local_velocity(id);\n\
         \t}\n\
         \tvar f: array<f32, 19>;\n\
         \tf[0] = f_in[id];\n",
    );
    for (i, c) in C.iter().copied().enumerate().skip(1) {
        let _ = writeln!(
            s,
            "\tf[{i}] = pull({i}u, {w:.9}, {cx}, {cy}, {cz}, {o}u, {my}u, {mz}u, {myz}u, id, x, y, z, u_c);",
            w = weight(i),
            cx = c[0],
            cy = c[1],
            cz = c[2],
            o = opposite(i),
            my = mirror_y(i),
            mz = mirror_z(i),
            myz = mirror_z(mirror_y(i)),
        );
    }
    let sum = |sel: &dyn Fn(usize) -> i32| -> String {
        let mut t = String::new();
        for i in 0..Q {
            match sel(i) {
                0 => {}
                1 => {
                    let _ = write!(t, " + f[{i}]");
                }
                _ => {
                    let _ = write!(t, " - f[{i}]");
                }
            }
        }
        if t.is_empty() { "0.0".to_string() } else { t }
    };
    let rho: String = (0..Q).map(|i| format!("f[{i}]")).collect::<Vec<_>>().join(" + ");
    let _ = writeln!(s, "\tlet rho = {rho};");
    for (name, a) in [("mx", 0), ("my", 1), ("mz", 2)] {
        let _ = writeln!(s, "\tlet {name} = 0.0{};", sum(&|i| C[i][a]));
    }
    s.push_str("\tlet u = vec3<f32>(mx, my, mz) / rho;\n\tlet usq = dot(u, u);\n");
    let _ = writeln!(
        s,
        "\tf_out[id] = f[0] - p.omega_p * (f[0] - {w:.9} * rho * (1.0 - 1.5 * usq));",
        w = weight(0)
    );
    for i in (1..Q).step_by(2) {
        let c = C[i];
        let _ = writeln!(
            s,
            "\t{{ let r = trt_pair(f[{i}], f[{j}], {w:.9}, vec3<f32>({cx}.0, {cy}.0, {cz}.0), rho, u, usq); \
             f_out[{i}u * n + id] = r.x; f_out[{j}u * n + id] = r.y; }}",
            j = i + 1,
            w = weight(i),
            cx = c[0],
            cy = c[1],
            cz = c[2],
        );
    }
    s.push_str("}\n");
    s
}

#[cfg(test)]
#[allow(clippy::needless_range_loop)]
mod tests {
    use super::*;

    #[test]
    fn weights_and_moments() {
        let sw: f32 = (0..Q).map(weight).sum();
        assert!((sw - 1.0).abs() < 1e-6);
        for a in 0..3 {
            let m1: f32 = (0..Q).map(|i| weight(i) * C[i][a] as f32).sum();
            assert!(m1.abs() < 1e-7);
            let m2: f32 = (0..Q).map(|i| weight(i) * (C[i][a] * C[i][a]) as f32).sum();
            assert!((m2 - 1.0 / 3.0).abs() < 1e-6, "c_s^2");
        }
        let off: f32 = (0..Q).map(|i| weight(i) * (C[i][0] * C[i][1]) as f32).sum();
        assert!(off.abs() < 1e-7);
    }

    #[test]
    fn tables_are_involutions_and_unique() {
        for i in 0..Q {
            assert_eq!(opposite(opposite(i)), i);
            assert_eq!(mirror_y(mirror_y(i)), i);
            assert_eq!(mirror_z(mirror_z(i)), i);
            assert_eq!(mirror_y(mirror_z(i)), mirror_z(mirror_y(i)));
            let (c, o) = (C[i], C[opposite(i)]);
            assert_eq!([c[0] + o[0], c[1] + o[1], c[2] + o[2]], [0, 0, 0]);
            if i > 0 {
                assert_eq!(opposite(i), if i % 2 == 1 { i + 1 } else { i - 1 });
            }
            for j in 0..i {
                assert_ne!(C[i], C[j]);
            }
        }
        // 1 + 6 + 12 напрямків за нормою
        let n1 = C.iter().filter(|c| c.iter().map(|v| v.abs()).sum::<i32>() == 1).count();
        let n2 = C.iter().filter(|c| c.iter().map(|v| v.abs()).sum::<i32>() == 2).count();
        assert_eq!((n1, n2), (6, 12));
    }
}
