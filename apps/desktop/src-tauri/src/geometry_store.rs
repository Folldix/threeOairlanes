//! Завантаження та зберігання геометрії (парсинг + перевірка замкненості на Rust).

use std::sync::{Arc, Mutex};

use aerotunnel_geometry::{GeometryFormat, TriMesh, analyze, flow_direction, parse_geometry};
use serde::Serialize;

/// Максимальний розмір файлу моделі.
pub const MAX_GEOMETRY_BYTES: usize = 256 * 1024 * 1024;

/// Завантажена модель (сирі байти зберігаються для вбудовування в `.aero`).
#[derive(Clone)]
pub struct LoadedGeometry {
    pub name: String,
    pub format: GeometryFormat,
    pub z_up: bool,
    pub bytes: Arc<Vec<u8>>,
    /// Сітка після `z_up_to_y_up` (якщо `z_up`), у одиницях моделі.
    pub mesh: Arc<TriMesh>,
    pub closed: bool,
    pub source_path: Option<String>,
}

/// Довільна маска перешкоди (`nx*ny*nz`, 1 = тверде), передана сирими байтами.
#[derive(Default)]
pub struct MaskStore(pub Mutex<Option<Arc<Vec<u8>>>>);

#[derive(Default)]
pub struct GeometryStore(pub Mutex<Option<LoadedGeometry>>);

pub fn format_name(f: GeometryFormat) -> &'static str {
    match f {
        GeometryFormat::Stl => "stl",
        GeometryFormat::Obj => "obj",
        GeometryFormat::Glb => "glb",
    }
}

/// Звіт про модель (одиниці моделі; потік уздовж +x, α=β=0).
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GeometryInfoDto {
    pub name: String,
    pub format: String,
    pub triangles: usize,
    pub aabb_min: [f32; 3],
    pub aabb_max: [f32; 3],
    pub size: [f32; 3],
    /// Довжина вздовж потоку (x).
    pub length: f32,
    /// Фронтальна площа (проєкція на площину YZ).
    pub frontal_area: f32,
    pub volume: f64,
    pub closed: bool,
    pub open_edges: usize,
    pub non_manifold_edges: usize,
    pub orientation_conflicts: usize,
    pub degenerate_triangles: usize,
    pub unique_vertices: usize,
}

/// Парсить байти, перевіряє замкненість і міряє L/A.
pub fn load_from_bytes(
    name: &str,
    bytes: Vec<u8>,
    format_hint: Option<&str>,
    z_up: bool,
    source_path: Option<String>,
    angles: (f32, f32),
) -> Result<(LoadedGeometry, GeometryInfoDto), String> {
    if bytes.is_empty() {
        return Err("порожній файл".into());
    }
    if bytes.len() > MAX_GEOMETRY_BYTES {
        return Err(format!("файл завеликий (> {} МіБ)", MAX_GEOMETRY_BYTES >> 20));
    }
    let ext = name.rsplit_once('.').map(|(_, e)| e);
    let format = match format_hint.or(ext).map(GeometryFormat::from_name) {
        Some(Ok(f)) => f,
        _ => GeometryFormat::detect(&bytes),
    };
    let mut mesh = parse_geometry(&bytes, format).map_err(|e| e.to_string())?;
    if z_up {
        mesh.z_up_to_y_up();
    }
    let info = analyze(&mesh, flow_direction(angles.0, angles.1)).map_err(|e| e.to_string())?;
    let dto = GeometryInfoDto {
        name: name.to_owned(),
        format: format_name(format).to_owned(),
        triangles: info.triangles,
        aabb_min: info.aabb.min,
        aabb_max: info.aabb.max,
        size: info.aabb.size(),
        length: info.length,
        frontal_area: info.frontal_area,
        volume: info.volume,
        closed: info.topology.closed,
        open_edges: info.topology.open_edges,
        non_manifold_edges: info.topology.non_manifold_edges,
        orientation_conflicts: info.topology.orientation_conflicts,
        degenerate_triangles: info.topology.degenerate_triangles,
        unique_vertices: info.topology.unique_vertices,
    };
    let loaded = LoadedGeometry {
        name: name.to_owned(),
        format,
        z_up,
        bytes: Arc::new(bytes),
        mesh: Arc::new(mesh),
        closed: info.topology.closed,
        source_path,
    };
    Ok((loaded, dto))
}

/// Читає файл з диска й завантажує.
pub fn load_from_path(
    path: &str,
    z_up: bool,
    angles: (f32, f32),
) -> Result<(LoadedGeometry, GeometryInfoDto), String> {
    let meta = std::fs::metadata(path).map_err(|e| format!("{path}: {e}"))?;
    if meta.len() > MAX_GEOMETRY_BYTES as u64 {
        return Err(format!("файл завеликий (> {} МіБ)", MAX_GEOMETRY_BYTES >> 20));
    }
    let bytes = std::fs::read(path).map_err(|e| format!("{path}: {e}"))?;
    let name = std::path::Path::new(path)
        .file_name()
        .map_or_else(|| path.to_owned(), |n| n.to_string_lossy().into_owned());
    load_from_bytes(&name, bytes, None, z_up, Some(path.to_owned()), angles)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// ASCII STL одиничного тетраедра (замкнений).
    const TETRA: &str = "solid t
facet normal 0 0 -1
outer loop
vertex 0 0 0
vertex 0 1 0
vertex 1 0 0
endloop
endfacet
facet normal 0 -1 0
outer loop
vertex 0 0 0
vertex 1 0 0
vertex 0 0 1
endloop
endfacet
facet normal -1 0 0
outer loop
vertex 0 0 0
vertex 0 0 1
vertex 0 1 0
endloop
endfacet
facet normal 1 1 1
outer loop
vertex 1 0 0
vertex 0 1 0
vertex 0 0 1
endloop
endfacet
endsolid t
";

    #[test]
    fn loads_closed_tetrahedron() {
        let (g, info) = load_from_bytes("t.stl", TETRA.as_bytes().to_vec(), None, false, None, (0.0, 0.0))
            .expect("parse");
        assert!(g.closed && info.closed);
        assert_eq!(info.triangles, 4);
        assert_eq!(info.format, "stl");
    }

    #[test]
    fn rejects_empty() {
        assert!(load_from_bytes("x.stl", Vec::new(), None, false, None, (0.0, 0.0)).is_err());
    }
}
