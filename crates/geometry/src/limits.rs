//! Жорсткі ліміти імпорту недовіреної геометрії (захист від DoS).
//!
//! Усі перевірки виконуються ДО алокації пам'яті під результат.

/// Максимальний розмір вхідного файлу за замовчуванням (512 МіБ).
pub const MAX_INPUT_BYTES: usize = 512 * 1024 * 1024;
/// Максимальна кількість трикутників після розгортання (5 млн ≈ 180 МБ вершин).
pub const MAX_TRIANGLES: u64 = 5_000_000;
/// Максимальна кількість рядків текстового формату (ASCII STL / OBJ).
pub const MAX_TEXT_LINES: usize = 60_000_000;
/// Максимальна кількість вершин OBJ (`v`).
pub const MAX_OBJ_VERTICES: usize = 20_000_000;
/// Максимальна глибина ієрархії вузлів GLB.
pub const MAX_GLB_DEPTH: usize = 64;
/// Максимальна кількість інстансів вузлів після розгортання сцени GLB.
pub const MAX_GLB_INSTANCES: u64 = 100_000;

/// Параметри лімітів імпорту.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ImportLimits {
    pub max_input_bytes: usize,
    pub max_triangles: u64,
    pub max_text_lines: usize,
    pub max_obj_vertices: usize,
    pub max_glb_depth: usize,
    pub max_glb_instances: u64,
}

impl Default for ImportLimits {
    fn default() -> Self {
        Self {
            max_input_bytes: MAX_INPUT_BYTES,
            max_triangles: MAX_TRIANGLES,
            max_text_lines: MAX_TEXT_LINES,
            max_obj_vertices: MAX_OBJ_VERTICES,
            max_glb_depth: MAX_GLB_DEPTH,
            max_glb_instances: MAX_GLB_INSTANCES,
        }
    }
}
