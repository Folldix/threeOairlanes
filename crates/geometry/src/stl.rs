//! Парсер STL: бінарний (основний) та простий ASCII.

use crate::error::GeometryError;
use crate::limits::ImportLimits;
use crate::mesh::TriMesh;

const HEADER: usize = 80;
const REC: usize = 50;

/// `true`, якщо дані виглядають як ASCII STL (починаються з `solid` і не
/// відповідають розміру бінарного формату).
pub fn is_ascii_stl(data: &[u8]) -> bool {
    if !data.starts_with(b"solid") {
        return false;
    }
    if data.len() >= HEADER + 4 {
        let n = u32::from_le_bytes([data[80], data[81], data[82], data[83]]) as usize;
        if HEADER
            .saturating_add(4)
            .saturating_add(n.saturating_mul(REC))
            == data.len()
        {
            return false; // бінарний файл, що випадково починається з "solid"
        }
    }
    true
}

/// Парсить STL (автоматично визначає бінарний/ASCII формат).
pub fn parse_stl(data: &[u8]) -> Result<TriMesh, GeometryError> {
    parse_stl_with_limits(data, &ImportLimits::default())
}

/// Те саме з явними лімітами.
pub fn parse_stl_with_limits(
    data: &[u8],
    limits: &ImportLimits,
) -> Result<TriMesh, GeometryError> {
    if data.len() > limits.max_input_bytes {
        return Err(GeometryError::limit(
            "розмір STL, байт",
            data.len() as u64,
            limits.max_input_bytes as u64,
        ));
    }
    if is_ascii_stl(data) {
        parse_ascii_with_limits(data, limits)
    } else {
        parse_binary_with_limits(data, limits)
    }
}

/// Парсить бінарний STL.
pub fn parse_binary(data: &[u8]) -> Result<TriMesh, GeometryError> {
    parse_binary_with_limits(data, &ImportLimits::default())
}

/// Бінарний STL з лімітами: заявлена кількість перевіряється до алокації.
pub fn parse_binary_with_limits(
    data: &[u8],
    limits: &ImportLimits,
) -> Result<TriMesh, GeometryError> {
    if data.len() < HEADER + 4 {
        return Err(GeometryError::StlTooShort(data.len()));
    }
    let n = u32::from_le_bytes([data[80], data[81], data[82], data[83]]);
    let expected = (HEADER + 4).saturating_add((n as usize).saturating_mul(REC));
    if data.len() < expected {
        return Err(GeometryError::StlSizeMismatch {
            triangles: n,
            expected,
            actual: data.len(),
        });
    }
    if u64::from(n) > limits.max_triangles {
        return Err(GeometryError::limit(
            "трикутників STL",
            u64::from(n),
            limits.max_triangles,
        ));
    }
    if n == 0 {
        return Err(GeometryError::EmptyMesh);
    }
    let f = |b: &[u8]| f32::from_le_bytes([b[0], b[1], b[2], b[3]]);
    let mut vertices = Vec::with_capacity(n as usize * 3);
    for rec in data[HEADER + 4..expected].chunks_exact(REC) {
        // 12 байт нормалі пропускаємо, далі 3 вершини, 2 байти атрибутів.
        for v in 0..3 {
            let o = 12 + v * 12;
            vertices.push([f(&rec[o..]), f(&rec[o + 4..]), f(&rec[o + 8..])]);
        }
    }
    let mesh = TriMesh { vertices };
    mesh.aabb()?; // перевірка на скінченність
    Ok(mesh)
}

/// Парсить ASCII STL (рядки `vertex x y z`).
pub fn parse_ascii(data: &[u8]) -> Result<TriMesh, GeometryError> {
    parse_ascii_with_limits(data, &ImportLimits::default())
}

/// ASCII STL з лімітами на байти, рядки та трикутники.
pub fn parse_ascii_with_limits(
    data: &[u8],
    limits: &ImportLimits,
) -> Result<TriMesh, GeometryError> {
    if data.len() > limits.max_input_bytes {
        return Err(GeometryError::limit(
            "розмір STL, байт",
            data.len() as u64,
            limits.max_input_bytes as u64,
        ));
    }
    let max_vertices = limits.max_triangles.saturating_mul(3);
    let text = std::str::from_utf8(data).map_err(|e| GeometryError::StlAscii(e.to_string()))?;
    let mut vertices = Vec::new();
    for (ln, line) in text.lines().enumerate() {
        if ln >= limits.max_text_lines {
            return Err(GeometryError::limit(
                "рядків ASCII STL",
                ln as u64 + 1,
                limits.max_text_lines as u64,
            ));
        }
        let mut it = line.split_whitespace();
        if it.next() != Some("vertex") {
            continue;
        }
        if vertices.len() as u64 >= max_vertices {
            return Err(GeometryError::limit(
                "трикутників STL",
                vertices.len() as u64 / 3 + 1,
                limits.max_triangles,
            ));
        }
        let mut v = [0.0f32; 3];
        for c in &mut v {
            *c = it
                .next()
                .ok_or_else(|| GeometryError::StlAscii(format!("неповна вершина: {line}")))?
                .parse::<f32>()
                .map_err(|e| GeometryError::StlAscii(format!("{e}: {line}")))?;
        }
        vertices.push(v);
    }
    if vertices.is_empty() {
        return Err(GeometryError::EmptyMesh);
    }
    if vertices.len() % 3 != 0 {
        return Err(GeometryError::StlAscii(format!(
            "кількість вершин {} не кратна 3",
            vertices.len()
        )));
    }
    let mesh = TriMesh { vertices };
    mesh.aabb()?;
    Ok(mesh)
}

/// Серіалізує сітку в бінарний STL (для тестів та експорту).
pub fn write_binary(mesh: &TriMesh) -> Vec<u8> {
    let n = mesh.triangle_count();
    let mut out = vec![0u8; HEADER];
    out.extend_from_slice(&(n as u32).to_le_bytes());
    for t in mesh.triangles() {
        out.extend_from_slice(&[0u8; 12]);
        for v in t {
            for c in v {
                out.extend_from_slice(&c.to_le_bytes());
            }
        }
        out.extend_from_slice(&[0u8; 2]);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tri() -> TriMesh {
        TriMesh::from_triangles(vec![[[0.0, 0.0, 0.0], [1.0, 0.0, 0.0], [0.0, 1.0, 2.0]]])
    }

    #[test]
    fn binary_roundtrip() {
        let bytes = write_binary(&tri());
        assert_eq!(bytes.len(), 84 + 50);
        assert!(!is_ascii_stl(&bytes));
        assert_eq!(parse_stl(&bytes), Ok(tri()));
    }

    #[test]
    fn binary_starting_with_solid_is_binary() {
        let mut bytes = write_binary(&tri());
        bytes[..5].copy_from_slice(b"solid");
        assert!(!is_ascii_stl(&bytes));
        assert!(parse_stl(&bytes).is_ok());
    }

    #[test]
    fn truncated_is_error() {
        let bytes = write_binary(&tri());
        assert!(matches!(
            parse_binary(&bytes[..100]),
            Err(GeometryError::StlSizeMismatch { .. })
        ));
        assert!(matches!(
            parse_binary(&bytes[..10]),
            Err(GeometryError::StlTooShort(10))
        ));
    }

    #[test]
    fn ascii_parses() {
        let s = "solid t\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 2\nendloop\nendfacet\nendsolid t\n";
        assert_eq!(parse_stl(s.as_bytes()), Ok(tri()));
    }

    #[test]
    fn binary_declared_count_over_limit_is_rejected_before_alloc() {
        let mut bytes = write_binary(&tri());
        bytes[80..84].copy_from_slice(&u32::MAX.to_le_bytes());
        assert!(matches!(
            parse_binary(&bytes),
            Err(GeometryError::StlSizeMismatch { .. })
        ));
        let lim = ImportLimits {
            max_triangles: 0,
            ..ImportLimits::default()
        };
        assert!(matches!(
            parse_binary_with_limits(&write_binary(&tri()), &lim),
            Err(GeometryError::LimitExceeded { .. })
        ));
    }

    #[test]
    fn ascii_limits() {
        let s = "solid t\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 2\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 2\n";
        let lim = ImportLimits {
            max_triangles: 1,
            ..ImportLimits::default()
        };
        assert!(matches!(
            parse_stl_with_limits(s.as_bytes(), &lim),
            Err(GeometryError::LimitExceeded { .. })
        ));
        let lim = ImportLimits {
            max_text_lines: 3,
            ..ImportLimits::default()
        };
        assert!(matches!(
            parse_stl_with_limits(s.as_bytes(), &lim),
            Err(GeometryError::LimitExceeded { .. })
        ));
        let lim = ImportLimits {
            max_input_bytes: 10,
            ..ImportLimits::default()
        };
        assert!(matches!(
            parse_stl_with_limits(s.as_bytes(), &lim),
            Err(GeometryError::LimitExceeded { .. })
        ));
    }

    #[test]
    fn ascii_bad_is_error() {
        let s = "solid t\nvertex 0 0\n";
        assert!(matches!(
            parse_stl(s.as_bytes()),
            Err(GeometryError::StlAscii(_))
        ));
    }
}
