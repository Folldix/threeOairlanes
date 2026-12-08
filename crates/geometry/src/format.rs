//! Єдина точка входу для імпорту геометрії з байтів.

use crate::error::GeometryError;
use crate::mesh::TriMesh;
use crate::{glb, obj, stl};

/// Підтримувані формати.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GeometryFormat {
    Stl,
    Obj,
    Glb,
}

impl GeometryFormat {
    /// З рядка (`"stl" | "obj" | "glb"`, регістр і крапка не важливі).
    pub fn from_name(s: &str) -> Result<Self, GeometryError> {
        match s.trim_start_matches('.').to_ascii_lowercase().as_str() {
            "stl" => Ok(Self::Stl),
            "obj" => Ok(Self::Obj),
            "glb" => Ok(Self::Glb),
            o => Err(GeometryError::UnsupportedFormat(o.to_string())),
        }
    }

    /// Визначення за вмістом: `glTF` магічне число -> GLB; текст із `v `/`f ` -> OBJ; інакше STL.
    pub fn detect(data: &[u8]) -> Self {
        if data.starts_with(b"glTF") {
            return Self::Glb;
        }
        if !data.starts_with(b"solid") {
            let head = &data[..data.len().min(4096)];
            if let Ok(t) = std::str::from_utf8(head)
                && t.lines().any(|l| {
                    let l = l.trim_start();
                    l.starts_with("v ") || l.starts_with("f ") || l.starts_with("o ")
                })
            {
                return Self::Obj;
            }
        }
        Self::Stl
    }
}

/// Парсить геометрію заданого формату.
pub fn parse_geometry(data: &[u8], format: GeometryFormat) -> Result<TriMesh, GeometryError> {
    match format {
        GeometryFormat::Stl => stl::parse_stl(data),
        GeometryFormat::Obj => obj::parse_obj(data),
        GeometryFormat::Glb => glb::parse_glb(data),
    }
}
