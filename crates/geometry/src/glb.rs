//! Імпорт/експорт GLB (glTF 2.0 binary): усі mesh-примітиви режимів
//! TRIANGLES/STRIP/FAN (атрибут `POSITION` + необов'язкові `indices`),
//! з урахуванням ієрархії трансформацій вузлів (TRS або matrix).
//! Зовнішні буфери (`uri`) не підтримуються — лише вбудований BIN-чанк.
//!
//! Осі glTF: Y-up, правосторонні; ми використовуємо координати як є.

use gltf::buffer::Source;
use gltf::mesh::Mode;

use crate::error::GeometryError;
use crate::limits::ImportLimits;
use crate::mesh::TriMesh;

type M4 = [[f32; 4]; 4];

const IDENTITY: M4 = [
    [1.0, 0.0, 0.0, 0.0],
    [0.0, 1.0, 0.0, 0.0],
    [0.0, 0.0, 1.0, 0.0],
    [0.0, 0.0, 0.0, 1.0],
];

fn glb_err(m: impl std::fmt::Display) -> GeometryError {
    GeometryError::Glb(m.to_string())
}

/// `a * b` для column-major матриць (`m[стовпець][рядок]`).
fn mul(a: &M4, b: &M4) -> M4 {
    let mut r = [[0.0f32; 4]; 4];
    for (c, col) in r.iter_mut().enumerate() {
        for (row, cell) in col.iter_mut().enumerate() {
            *cell = (0..4).map(|k| a[k][row] * b[c][k]).sum();
        }
    }
    r
}

/// Парсить GLB у трикутну сітку (усі вузли обраної сцени, з трансформаціями)
/// зі стандартними лімітами.
pub fn parse_glb(data: &[u8]) -> Result<TriMesh, GeometryError> {
    parse_glb_with_limits(data, &ImportLimits::default())
}

#[derive(Clone, Copy)]
enum NodeState {
    Unvisited,
    InProgress,
    /// (трикутників у піддереві, інстансів вузлів, висота піддерева)
    Done(u64, u64, usize),
}

/// Кількість трикутників примітиву за метаданими акцесорів (без читання буферів).
fn prim_triangles(prim: &gltf::Primitive<'_>, max_tris: u64) -> Result<u64, GeometryError> {
    let mode = prim.mode();
    if !matches!(mode, Mode::Triangles | Mode::TriangleStrip | Mode::TriangleFan) {
        return Ok(0);
    }
    let pos = prim
        .get(&gltf::Semantic::Positions)
        .map(|a| a.count() as u64)
        .unwrap_or(0);
    let cap = max_tris.saturating_mul(3).saturating_add(2);
    // Занадто великий акцесор позицій не має зчитуватися у Vec.
    if pos > cap {
        return Err(GeometryError::limit("вершин у POSITION", pos, cap));
    }
    let n = prim.indices().map(|a| a.count() as u64).unwrap_or(pos);
    Ok(match mode {
        Mode::Triangles => n / 3,
        _ => n.saturating_sub(2),
    })
}

fn node_triangles(node: &gltf::Node<'_>, max_tris: u64) -> Result<u64, GeometryError> {
    let mut t = 0u64;
    if let Some(mesh) = node.mesh() {
        for p in mesh.primitives() {
            t = t.saturating_add(prim_triangles(&p, max_tris)?);
        }
    }
    Ok(t)
}

/// Підраховує розгорнуту сцену БЕЗ розгортання: мемоізація по вузлах робить обхід
/// лінійним навіть для DAG (де дерево-обхід експоненційний), цикл -> помилка.
fn analyze_node(
    node: &gltf::Node<'_>,
    depth: usize,
    limits: &ImportLimits,
    memo: &mut [NodeState],
) -> Result<(u64, u64, usize), GeometryError> {
    if depth > limits.max_glb_depth {
        return Err(glb_err("занадто глибока ієрархія вузлів"));
    }
    let idx = node.index();
    match memo.get(idx).copied() {
        Some(NodeState::InProgress) => return Err(glb_err("цикл в ієрархії вузлів")),
        Some(NodeState::Done(t, i, h)) => {
            if depth + h > limits.max_glb_depth {
                return Err(glb_err("занадто глибока ієрархія вузлів"));
            }
            return Ok((t, i, h));
        }
        Some(NodeState::Unvisited) => {}
        None => return Err(glb_err("індекс вузла поза діапазоном")),
    }
    memo[idx] = NodeState::InProgress;
    let mut tris = node_triangles(node, limits.max_triangles)?;
    let mut inst = 1u64;
    let mut height = 0usize;
    for child in node.children() {
        let (t, i, h) = analyze_node(&child, depth + 1, limits, memo)?;
        tris = tris.saturating_add(t);
        inst = inst.saturating_add(i);
        height = height.max(h + 1);
        if tris > limits.max_triangles {
            return Err(GeometryError::limit(
                "трикутників GLB після розгортання сцени",
                tris,
                limits.max_triangles,
            ));
        }
        if inst > limits.max_glb_instances {
            return Err(GeometryError::limit(
                "інстансів вузлів GLB",
                inst,
                limits.max_glb_instances,
            ));
        }
    }
    memo[idx] = NodeState::Done(tris, inst, height);
    Ok((tris, inst, height))
}

/// Парсить GLB з явними лімітами. Очікувана кількість трикутників і інстансів
/// рахується до алокації та до фактичного розгортання.
pub fn parse_glb_with_limits(
    data: &[u8],
    limits: &ImportLimits,
) -> Result<TriMesh, GeometryError> {
    if data.len() > limits.max_input_bytes {
        return Err(GeometryError::limit(
            "розмір GLB, байт",
            data.len() as u64,
            limits.max_input_bytes as u64,
        ));
    }
    let g = gltf::Gltf::from_slice(data).map_err(glb_err)?;
    let blob = g.blob.as_deref();
    let doc = &g.document;
    let mut out = TriMesh::default();

    let scene = doc.default_scene().or_else(|| doc.scenes().next());
    let mut memo = vec![NodeState::Unvisited; doc.nodes().len()];
    let mut total_tris = 0u64;
    let mut total_inst = 0u64;
    let roots: Vec<gltf::Node<'_>> = match &scene {
        Some(sc) => sc.nodes().collect(),
        None => doc.nodes().collect(),
    };
    for node in &roots {
        if scene.is_some() {
            let (t, i, _) = analyze_node(node, 0, limits, &mut memo)?;
            total_tris = total_tris.saturating_add(t);
            total_inst = total_inst.saturating_add(i);
        } else {
            // Без сцен: усі mesh-вузли без батьківських перетворень.
            total_tris = total_tris
                .saturating_add(node_triangles(node, limits.max_triangles)?);
            total_inst = total_inst.saturating_add(1);
        }
        if total_tris > limits.max_triangles {
            return Err(GeometryError::limit(
                "трикутників GLB після розгортання сцени",
                total_tris,
                limits.max_triangles,
            ));
        }
        if total_inst > limits.max_glb_instances {
            return Err(GeometryError::limit(
                "інстансів вузлів GLB",
                total_inst,
                limits.max_glb_instances,
            ));
        }
    }
    let expected = usize::try_from(total_tris.saturating_mul(3))
        .map_err(|_| GeometryError::OutOfMemory(total_tris.saturating_mul(36)))?;
    out.vertices
        .try_reserve_exact(expected)
        .map_err(|_| GeometryError::OutOfMemory(total_tris.saturating_mul(36)))?;

    if scene.is_some() {
        for node in &roots {
            visit(node, &IDENTITY, blob, &mut out, 0, limits)?;
        }
    } else {
        for node in &roots {
            visit_one(node, &IDENTITY, blob, &mut out, limits)?;
        }
    }
    if out.vertices.is_empty() {
        return Err(GeometryError::EmptyMesh);
    }
    out.aabb()?;
    Ok(out)
}

fn visit(
    node: &gltf::Node<'_>,
    parent: &M4,
    blob: Option<&[u8]>,
    out: &mut TriMesh,
    depth: usize,
    limits: &ImportLimits,
) -> Result<(), GeometryError> {
    // Глибина/цикли/розмір вже перевірені analyze_node; тут — страховка.
    if depth > limits.max_glb_depth {
        return Err(glb_err("занадто глибока ієрархія вузлів"));
    }
    let m = mul(parent, &node.transform().matrix());
    visit_one(node, &m, blob, out, limits)?;
    for child in node.children() {
        visit(&child, &m, blob, out, depth + 1, limits)?;
    }
    Ok(())
}

fn visit_one(
    node: &gltf::Node<'_>,
    world: &M4,
    blob: Option<&[u8]>,
    out: &mut TriMesh,
    limits: &ImportLimits,
) -> Result<(), GeometryError> {
    let Some(mesh) = node.mesh() else {
        return Ok(());
    };
    for prim in mesh.primitives() {
        let mode = prim.mode();
        if !matches!(mode, Mode::Triangles | Mode::TriangleStrip | Mode::TriangleFan) {
            continue;
        }
        let reader = prim.reader(|b| match b.source() {
            Source::Bin => blob,
            Source::Uri(_) => None,
        });
        let positions: Vec<[f32; 3]> = reader
            .read_positions()
            .ok_or_else(|| glb_err("POSITION відсутній або буфер недоступний (зовнішні uri не підтримуються)"))?
            .collect();
        let indices: Vec<u32> = match reader.read_indices() {
            Some(i) => i.into_u32().collect(),
            None => (0..positions.len() as u32).collect(),
        };
        let at = |i: u32| -> Result<[f32; 3], GeometryError> {
            positions
                .get(i as usize)
                .copied()
                .ok_or_else(|| glb_err(format!("індекс {i} поза діапазоном POSITION")))
        };
        let start = out.vertices.len();
        if (start as u64) / 3 + prim_triangles(&prim, limits.max_triangles)? > limits.max_triangles {
            return Err(GeometryError::limit(
                "трикутників GLB",
                (start as u64) / 3,
                limits.max_triangles,
            ));
        }
        match mode {
            Mode::Triangles => {
                for tri in indices.chunks_exact(3) {
                    for &i in tri {
                        out.vertices.push(at(i)?);
                    }
                }
            }
            Mode::TriangleStrip => {
                for k in 2..indices.len() {
                    let (a, b, c) = if k % 2 == 0 {
                        (indices[k - 2], indices[k - 1], indices[k])
                    } else {
                        (indices[k - 1], indices[k - 2], indices[k])
                    };
                    out.vertices.extend([at(a)?, at(b)?, at(c)?]);
                }
            }
            _ => {
                for k in 2..indices.len() {
                    out.vertices
                        .extend([at(indices[0])?, at(indices[k - 1])?, at(indices[k])?]);
                }
            }
        }
        for v in &mut out.vertices[start..] {
            let (x, y, z) = (v[0], v[1], v[2]);
            for r in 0..3 {
                v[r] = world[0][r] * x + world[1][r] * y + world[2][r] * z + world[3][r];
            }
        }
    }
    Ok(())
}

/// Серіалізує сітку у мінімальний GLB (один вузол, один примітив, лише POSITION).
pub fn write_glb(mesh: &TriMesh) -> Result<Vec<u8>, GeometryError> {
    let bb = mesh.aabb()?;
    let n = mesh.vertices.len();
    let byte_len = n * 12;
    let json = format!(
        concat!(
            "{{\"asset\":{{\"version\":\"2.0\"}},\"scene\":0,\"scenes\":[{{\"nodes\":[0]}}],",
            "\"nodes\":[{{\"mesh\":0}}],",
            "\"meshes\":[{{\"primitives\":[{{\"attributes\":{{\"POSITION\":0}},\"mode\":4}}]}}],",
            "\"accessors\":[{{\"bufferView\":0,\"componentType\":5126,\"count\":{n},\"type\":\"VEC3\",",
            "\"min\":[{a},{b},{c}],\"max\":[{d},{e},{f}]}}],",
            "\"bufferViews\":[{{\"buffer\":0,\"byteLength\":{bl},\"target\":34962}}],",
            "\"buffers\":[{{\"byteLength\":{bl}}}]}}"
        ),
        n = n,
        a = bb.min[0],
        b = bb.min[1],
        c = bb.min[2],
        d = bb.max[0],
        e = bb.max[1],
        f = bb.max[2],
        bl = byte_len
    );
    let mut bin = Vec::with_capacity(byte_len + 3);
    for v in &mesh.vertices {
        for c in v {
            bin.extend_from_slice(&c.to_le_bytes());
        }
    }
    pack(json, bin)
}

/// Збирає GLB із JSON-чанка та BIN-чанка (з вирівнюванням до 4 байт).
fn pack(json: String, mut bin: Vec<u8>) -> Result<Vec<u8>, GeometryError> {
    let mut json_bytes = json.into_bytes();
    while !json_bytes.len().is_multiple_of(4) {
        json_bytes.push(b' ');
    }
    while !bin.len().is_multiple_of(4) {
        bin.push(0);
    }
    let total = 12 + 8 + json_bytes.len() + 8 + bin.len();
    let total_u32 = u32::try_from(total).map_err(|_| glb_err("GLB > 4 ГБ"))?;
    let mut out = Vec::with_capacity(total);
    out.extend_from_slice(b"glTF");
    out.extend_from_slice(&2u32.to_le_bytes());
    out.extend_from_slice(&total_u32.to_le_bytes());
    out.extend_from_slice(&(json_bytes.len() as u32).to_le_bytes());
    out.extend_from_slice(&0x4E4F_534Au32.to_le_bytes()); // "JSON"
    out.extend_from_slice(&json_bytes);
    out.extend_from_slice(&(bin.len() as u32).to_le_bytes());
    out.extend_from_slice(&0x004E_4942u32.to_le_bytes()); // "BIN\0"
    out.extend_from_slice(&bin);
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrip() {
        let m = TriMesh::from_triangles(vec![
            [[0.0, 0.0, 0.0], [1.0, 0.0, 0.0], [0.0, 1.0, 2.0]],
            [[0.0, 0.0, 1.0], [1.0, 0.0, 1.0], [0.0, 3.0, 1.0]],
        ]);
        let bytes = write_glb(&m).map_err(|e| e.to_string());
        let bytes = match bytes {
            Ok(b) => b,
            Err(e) => panic!("{e}"),
        };
        assert_eq!(parse_glb(&bytes), Ok(m));
    }

    /// DAG: 24 рівні вузлів, кожен має двох дітей, що вказують на ОДИН наступний вузол
    /// (2^24 шляхів до листка з мешем) — дерево-обхід дав би мільярди вершин.
    fn dag_glb(levels: usize, cycle: bool) -> Vec<u8> {
        let mut bin = Vec::new();
        for v in [[0f32, 0., 0.], [1., 0., 0.], [0., 1., 0.]] {
            for c in v {
                bin.extend_from_slice(&c.to_le_bytes());
            }
        }
        let mut nodes = Vec::new();
        for i in 0..levels {
            nodes.push(format!("{{\"children\":[{},{}]}}", i + 1, i + 1));
        }
        let leaf = if cycle {
            "{\"mesh\":0,\"children\":[0]}".to_string()
        } else {
            "{\"mesh\":0}".to_string()
        };
        nodes.push(leaf);
        let json = format!(
            concat!(
                "{{\"asset\":{{\"version\":\"2.0\"}},\"scene\":0,\"scenes\":[{{\"nodes\":[0]}}],",
                "\"nodes\":[{nodes}],",
                "\"meshes\":[{{\"primitives\":[{{\"attributes\":{{\"POSITION\":0}}}}]}}],",
                "\"accessors\":[{{\"bufferView\":0,\"componentType\":5126,\"count\":3,\"type\":\"VEC3\",\"min\":[0,0,0],\"max\":[1,1,0]}}],",
                "\"bufferViews\":[{{\"buffer\":0,\"byteLength\":36}}],",
                "\"buffers\":[{{\"byteLength\":36}}]}}"
            ),
            nodes = nodes.join(",")
        );
        match pack(json, bin) {
            Ok(g) => g,
            Err(e) => panic!("{e}"),
        }
    }

    #[test]
    fn dag_bomb_is_rejected_fast() {
        let glb = dag_glb(24, false);
        assert!(glb.len() < 4096);
        let t = std::time::Instant::now();
        let r = parse_glb(&glb);
        assert!(
            matches!(r, Err(GeometryError::LimitExceeded { .. })),
            "{r:?}"
        );
        assert!(t.elapsed().as_secs_f32() < 1.0);
    }

    #[test]
    fn small_dag_is_expanded() {
        // 3 рівні => 2^3 = 8 інстансів листка => 8 трикутників.
        let m = parse_glb(&dag_glb(3, false));
        assert_eq!(m.map(|m| m.triangle_count()), Ok(8));
    }

    #[test]
    fn cycle_is_rejected() {
        assert!(matches!(
            parse_glb(&dag_glb(2, true)),
            Err(GeometryError::Glb(_))
        ));
    }

    #[test]
    fn depth_limit() {
        let lim = ImportLimits {
            max_glb_depth: 2,
            ..ImportLimits::default()
        };
        assert!(matches!(
            parse_glb_with_limits(&dag_glb(5, false), &lim),
            Err(GeometryError::Glb(_))
        ));
    }

    #[test]
    fn garbage_is_error() {
        assert!(matches!(parse_glb(b"nope"), Err(GeometryError::Glb(_))));
    }

    /// Індексований примітив + ієрархія вузлів (translation батька, scale дитини).
    #[test]
    fn indexed_with_node_transforms() {
        // 4 вершини, 2 трикутники (u16-індекси).
        let pos: [[f32; 3]; 4] = [[0., 0., 0.], [1., 0., 0.], [1., 1., 0.], [0., 1., 0.]];
        let mut bin = Vec::new();
        for v in pos {
            for c in v {
                bin.extend_from_slice(&c.to_le_bytes());
            }
        }
        for i in [0u16, 1, 2, 0, 2, 3] {
            bin.extend_from_slice(&i.to_le_bytes());
        }
        let json = concat!(
            "{\"asset\":{\"version\":\"2.0\"},\"scene\":0,\"scenes\":[{\"nodes\":[0]}],",
            "\"nodes\":[{\"translation\":[10,0,0],\"children\":[1]},{\"mesh\":0,\"scale\":[2,2,2]}],",
            "\"meshes\":[{\"primitives\":[{\"attributes\":{\"POSITION\":0},\"indices\":1}]}],",
            "\"accessors\":[{\"bufferView\":0,\"componentType\":5126,\"count\":4,\"type\":\"VEC3\",\"min\":[0,0,0],\"max\":[1,1,0]},",
            "{\"bufferView\":1,\"componentType\":5123,\"count\":6,\"type\":\"SCALAR\"}],",
            "\"bufferViews\":[{\"buffer\":0,\"byteLength\":48},{\"buffer\":0,\"byteOffset\":48,\"byteLength\":12}],",
            "\"buffers\":[{\"byteLength\":60}]}"
        );
        let glb = pack(json.to_string(), bin).map_err(|e| e.to_string());
        let glb = match glb {
            Ok(g) => g,
            Err(e) => panic!("{e}"),
        };
        let m = parse_glb(&glb).map_err(|e| e.to_string());
        let m = match m {
            Ok(m) => m,
            Err(e) => panic!("{e}"),
        };
        assert_eq!(m.triangle_count(), 2);
        let bb = m.aabb().map_err(|e| e.to_string());
        let bb = match bb {
            Ok(b) => b,
            Err(e) => panic!("{e}"),
        };
        assert_eq!(bb.min, [10.0, 0.0, 0.0]);
        assert_eq!(bb.max, [12.0, 2.0, 0.0]);
    }
}
