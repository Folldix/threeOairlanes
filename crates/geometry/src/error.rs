use thiserror::Error;

/// Помилки геометричного шару.
#[derive(Debug, Error, PartialEq)]
pub enum GeometryError {
    #[error("STL: файл занадто короткий ({0} байт)")]
    StlTooShort(usize),
    #[error(
        "STL: розмір файлу {actual} не відповідає заявленим {triangles} трикутникам (очікувано {expected})"
    )]
    StlSizeMismatch {
        triangles: u32,
        expected: usize,
        actual: usize,
    },
    #[error("STL: некоректний ASCII-запис: {0}")]
    StlAscii(String),
    #[error("OBJ: рядок {line}: {msg}")]
    Obj { line: usize, msg: String },
    #[error("GLB: {0}")]
    Glb(String),
    #[error("перевищено ліміт імпорту ({what}): {value} > {limit}")]
    LimitExceeded {
        what: &'static str,
        value: u64,
        limit: u64,
    },
    #[error("невідомий або непідтримуваний формат геометрії: {0}")]
    UnsupportedFormat(String),
    #[error("сітка не містить трикутників")]
    EmptyMesh,
    #[error("нескінченні або NaN-координати у вершині {0}")]
    NonFiniteVertex(usize),
    #[error("вироджена геометрія: {0}")]
    Degenerate(String),
    #[error("некоректна сітка вокселізації: {0}")]
    InvalidGrid(String),
    #[error("сітка {cells} комірок перевищує ліміт {limit}")]
    GridTooLarge { cells: u64, limit: u64 },
    #[error("недостатньо пам'яті для маски на {0} байт")]
    OutOfMemory(u64),
}

impl GeometryError {
    pub(crate) fn limit(what: &'static str, value: u64, limit: u64) -> Self {
        GeometryError::LimitExceeded { what, value, limit }
    }

    /// Стабільний машиночитний код варіанта (для UI/IPC).
    pub fn kind(&self) -> &'static str {
        match self {
            GeometryError::StlTooShort(_)
            | GeometryError::StlSizeMismatch { .. }
            | GeometryError::StlAscii(_) => "Stl",
            GeometryError::Obj { .. } => "Obj",
            GeometryError::Glb(_) => "Glb",
            GeometryError::LimitExceeded { .. } => "LimitExceeded",
            GeometryError::UnsupportedFormat(_) => "UnsupportedFormat",
            GeometryError::EmptyMesh => "EmptyMesh",
            GeometryError::NonFiniteVertex(_) => "NonFiniteVertex",
            GeometryError::Degenerate(_) => "Degenerate",
            GeometryError::InvalidGrid(_) => "InvalidGrid",
            GeometryError::GridTooLarge { .. } => "GridTooLarge",
            GeometryError::OutOfMemory(_) => "OutOfMemory",
        }
    }
}
