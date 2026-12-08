//! Файли проєкту `.aero`.
//!
//! JSON (UTF-8):
//! ```json
//! { "format": "aerotunnel-project", "version": 1, "appVersion": "0.1.0", "savedAt": 1700000000,
//!   "case": { ... довільний JSON Case ... },
//!   "geometry": null | { "name": "car.stl", "format": "stl", "zUp": true, "size": 12345,
//!                        "path": "C:/models/car.stl" | null, "dataBase64": "..." | null } }
//! ```
//! `dataBase64` є лише при вбудовуванні; інакше зберігається посилання `path`.
//! Версії > 1 відхиляються. Запис атомарний (tmp + rename).

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::geometry_store::{GeometryInfoDto, LoadedGeometry, format_name, load_from_bytes, load_from_path};

pub const FORMAT: &str = "aerotunnel-project";
pub const VERSION: u32 = 1;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ProjectGeometry {
    pub name: String,
    pub format: String,
    #[serde(default)]
    pub z_up: bool,
    pub size: u64,
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub data_base64: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ProjectFile {
    pub format: String,
    pub version: u32,
    #[serde(default)]
    pub app_version: String,
    #[serde(default)]
    pub saved_at: u64,
    pub case: Value,
    #[serde(default)]
    pub geometry: Option<ProjectGeometry>,
}

/// Метадані геометрії у відповіді `open_project`.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GeometryMeta {
    pub name: String,
    pub format: String,
    pub z_up: bool,
    pub embedded: bool,
    pub path: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenedProject {
    pub version: u32,
    pub case: Value,
    pub geometry: Option<GeometryMeta>,
    /// Інфо про модель, якщо її вдалося завантажити (вона одразу стає активною).
    pub geometry_info: Option<GeometryInfoDto>,
    pub geometry_warning: Option<String>,
}

pub fn build_file(case: Value, geometry: Option<&LoadedGeometry>, embed: bool) -> ProjectFile {
    let saved_at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs());
    ProjectFile {
        format: FORMAT.to_owned(),
        version: VERSION,
        app_version: env!("CARGO_PKG_VERSION").to_owned(),
        saved_at,
        case,
        geometry: geometry.map(|g| ProjectGeometry {
            name: g.name.clone(),
            format: format_name(g.format).to_owned(),
            z_up: g.z_up,
            size: g.bytes.len() as u64,
            path: g.source_path.clone(),
            data_base64: embed.then(|| STANDARD.encode(g.bytes.as_slice())),
        }),
    }
}

pub fn with_extension(path: &str) -> String {
    if path.to_ascii_lowercase().ends_with(".aero") {
        path.to_owned()
    } else {
        format!("{path}.aero")
    }
}

pub fn write_file(path: &str, file: &ProjectFile) -> Result<(), String> {
    let path = with_extension(path);
    let json = serde_json::to_vec(file).map_err(|e| e.to_string())?;
    let tmp = format!("{path}.tmp");
    std::fs::write(&tmp, json).map_err(|e| format!("{tmp}: {e}"))?;
    std::fs::rename(&tmp, &path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("{path}: {e}")
    })
}

pub fn read_file(path: &str) -> Result<ProjectFile, String> {
    let bytes = std::fs::read(path).map_err(|e| format!("{path}: {e}"))?;
    let file: ProjectFile = serde_json::from_slice(&bytes).map_err(|e| format!("некоректний .aero: {e}"))?;
    if file.format != FORMAT {
        return Err(format!("не файл проєкту AeroTunnel (format = {})", file.format));
    }
    if file.version == 0 || file.version > VERSION {
        return Err(format!("непідтримувана версія проєкту {} (підтримується ≤ {VERSION})", file.version));
    }
    Ok(file)
}

/// Відновлює геометрію з файлу проєкту (вбудовану або за посиланням).
pub fn restore_geometry(
    g: &ProjectGeometry,
) -> (Option<(LoadedGeometry, GeometryInfoDto)>, Option<String>) {
    if let Some(b64) = &g.data_base64 {
        let res = STANDARD
            .decode(b64)
            .map_err(|e| format!("base64 геометрії: {e}"))
            .and_then(|bytes| load_from_bytes(&g.name, bytes, Some(&g.format), g.z_up, g.path.clone(), (0.0, 0.0)));
        return match res {
            Ok(v) => (Some(v), None),
            Err(e) => (None, Some(e)),
        };
    }
    match &g.path {
        Some(p) => match load_from_path(p, g.z_up, (0.0, 0.0)) {
            Ok(v) => (Some(v), None),
            Err(e) => (None, Some(format!("геометрію за посиланням не завантажено: {e}"))),
        },
        None => (None, Some("у проєкті немає ні вбудованої геометрії, ні шляху".into())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trip_without_geometry() {
        let dir = std::env::temp_dir().join(format!("aero-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("mkdir");
        let path = dir.join("p").to_string_lossy().into_owned();
        let case = serde_json::json!({"name":"x","nx":10});
        write_file(&path, &build_file(case.clone(), None, false)).expect("write");
        let back = read_file(&with_extension(&path)).expect("read");
        assert_eq!(back.case, case);
        assert_eq!(back.version, VERSION);
        assert!(back.geometry.is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn rejects_future_version_and_foreign_format() {
        let dir = std::env::temp_dir().join(format!("aero-test2-{}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("mkdir");
        let p = dir.join("a.aero");
        std::fs::write(&p, r#"{"format":"aerotunnel-project","version":99,"case":{}}"#).expect("w");
        assert!(read_file(&p.to_string_lossy()).is_err());
        std::fs::write(&p, r#"{"format":"other","version":1,"case":{}}"#).expect("w");
        assert!(read_file(&p.to_string_lossy()).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
