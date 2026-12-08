//! Парсер Wavefront OBJ: `v x y z [w]` та `f` (полігони тріангулюються віялом,
//! підтримуються `v`, `v/vt`, `v//vn`, `v/vt/vn` і від'ємні (відносні) індекси).
//! Решта директив (`vt`, `vn`, `g`, `o`, `usemtl`, ...) ігнорується.

use crate::error::GeometryError;
use crate::limits::ImportLimits;
use crate::mesh::TriMesh;

fn err(line: usize, msg: impl Into<String>) -> GeometryError {
    GeometryError::Obj {
        line,
        msg: msg.into(),
    }
}

/// Парсить OBJ з байтів (UTF-8).
pub fn parse_obj(data: &[u8]) -> Result<TriMesh, GeometryError> {
    parse_obj_with_limits(data, &ImportLimits::default())
}

/// OBJ з лімітами на байти, рядки, вершини та трикутники (після тріангуляції).
pub fn parse_obj_with_limits(
    data: &[u8],
    limits: &ImportLimits,
) -> Result<TriMesh, GeometryError> {
    if data.len() > limits.max_input_bytes {
        return Err(GeometryError::limit(
            "розмір OBJ, байт",
            data.len() as u64,
            limits.max_input_bytes as u64,
        ));
    }
    let max_out = limits.max_triangles.saturating_mul(3);
    let text = std::str::from_utf8(data).map_err(|e| err(0, e.to_string()))?;
    let mut verts: Vec<[f32; 3]> = Vec::new();
    let mut out: Vec<[f32; 3]> = Vec::new();
    let mut idx: Vec<usize> = Vec::new();
    for (ln, raw) in text.lines().enumerate() {
        let line = ln + 1;
        if line > limits.max_text_lines {
            return Err(GeometryError::limit(
                "рядків OBJ",
                line as u64,
                limits.max_text_lines as u64,
            ));
        }
        let l = raw.split('#').next().unwrap_or("").trim();
        let mut it = l.split_whitespace();
        match it.next() {
            Some("v") => {
                if verts.len() >= limits.max_obj_vertices {
                    return Err(GeometryError::limit(
                        "вершин OBJ",
                        verts.len() as u64 + 1,
                        limits.max_obj_vertices as u64,
                    ));
                }
                let mut v = [0.0f32; 3];
                for c in &mut v {
                    *c = it
                        .next()
                        .ok_or_else(|| err(line, "вершина має < 3 координат"))?
                        .parse::<f32>()
                        .map_err(|e| err(line, format!("координата: {e}")))?;
                }
                verts.push(v);
            }
            Some("f") => {
                idx.clear();
                for tok in it {
                    let head = tok.split('/').next().unwrap_or("");
                    let i: i64 = head
                        .parse()
                        .map_err(|e| err(line, format!("індекс '{tok}': {e}")))?;
                    let n = verts.len() as i64;
                    let abs = match i {
                        0 => return Err(err(line, "індекс 0 недопустимий (OBJ 1-базований)")),
                        i if i > 0 => i - 1,
                        i => n + i, // від'ємний: відносно поточної кількості вершин
                    };
                    if abs < 0 || abs >= n {
                        return Err(err(
                            line,
                            format!("індекс {i} поза діапазоном (вершин: {n})"),
                        ));
                    }
                    idx.push(abs as usize);
                }
                if idx.len() < 3 {
                    return Err(err(line, "грань має < 3 вершин"));
                }
                let add = 3 * (idx.len() as u64 - 2);
                if out.len() as u64 + add > max_out {
                    return Err(GeometryError::limit(
                        "трикутників OBJ",
                        (out.len() as u64 + add) / 3,
                        limits.max_triangles,
                    ));
                }
                for k in 1..idx.len() - 1 {
                    out.push(verts[idx[0]]);
                    out.push(verts[idx[k]]);
                    out.push(verts[idx[k + 1]]);
                }
            }
            _ => {}
        }
    }
    if out.is_empty() {
        return Err(GeometryError::EmptyMesh);
    }
    let mesh = TriMesh { vertices: out };
    mesh.aabb()?;
    Ok(mesh)
}

/// Серіалізація в OBJ (для тестів/експорту).
pub fn write_obj(mesh: &TriMesh) -> String {
    use std::fmt::Write;
    let mut s = String::new();
    for v in &mesh.vertices {
        let _ = writeln!(s, "v {} {} {}", v[0], v[1], v[2]);
    }
    for t in 0..mesh.triangle_count() {
        let _ = writeln!(s, "f {} {} {}", 3 * t + 1, 3 * t + 2, 3 * t + 3);
    }
    s
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quad_negative_and_slashes() {
        let s = "v 0 0 0\nv 1 0 0\nv 1 1 0\nv 0 1 0\n# c\nf 1/1/1 2//2 3 4\nf -4 -3 -2\n";
        let m = parse_obj(s.as_bytes()).map_err(|e| e.to_string());
        let m = match m {
            Ok(m) => m,
            Err(e) => panic!("{e}"),
        };
        assert_eq!(m.triangle_count(), 3);
        assert_eq!(m.vertices[3], [0.0, 0.0, 0.0]);
        assert_eq!(m.vertices[5], [0.0, 1.0, 0.0]);
        assert_eq!(m.vertices[6], [0.0, 0.0, 0.0]);
        assert_eq!(m.vertices[8], [1.0, 1.0, 0.0]);
    }

    #[test]
    fn limits_are_enforced() {
        let s = "v 0 0 0\nv 1 0 0\nv 1 1 0\nv 0 1 0\nf 1 2 3 4\n";
        let lim = ImportLimits {
            max_triangles: 1,
            ..ImportLimits::default()
        };
        assert!(matches!(
            parse_obj_with_limits(s.as_bytes(), &lim),
            Err(GeometryError::LimitExceeded { .. })
        ));
        let lim = ImportLimits {
            max_obj_vertices: 2,
            ..ImportLimits::default()
        };
        assert!(matches!(
            parse_obj_with_limits(s.as_bytes(), &lim),
            Err(GeometryError::LimitExceeded { .. })
        ));
        let lim = ImportLimits {
            max_text_lines: 2,
            ..ImportLimits::default()
        };
        assert!(matches!(
            parse_obj_with_limits(s.as_bytes(), &lim),
            Err(GeometryError::LimitExceeded { .. })
        ));
    }

    #[test]
    fn errors_are_typed() {
        assert!(matches!(
            parse_obj(b"v 0 0 0\nf 1 2 3\n"),
            Err(GeometryError::Obj { line: 2, .. })
        ));
        assert!(matches!(
            parse_obj(b"v 0 0\n"),
            Err(GeometryError::Obj { line: 1, .. })
        ));
        assert!(matches!(parse_obj(b"v 0 0 0\n"), Err(GeometryError::EmptyMesh)));
        assert!(parse_obj(b"v 0 0 0\nf 0 0 0\n").is_err());
    }
}
