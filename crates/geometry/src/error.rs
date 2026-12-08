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
    #[error("STL: сітка не містить трикутників")]
    EmptyMesh,
    #[error("STL: нескінченні або NaN-координати у вершині {0}")]
    NonFiniteVertex(usize),
    #[error("некоректна сітка вокселізації: {0}")]
    InvalidGrid(String),
}
