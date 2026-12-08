//! Інтеграційні тести геометрії: формати, замкненість, L/A, вокселізація, кути.
#![allow(clippy::unwrap_used, clippy::expect_used)]

use aerotunnel_geometry::primitives::{box_mesh, sphere_mesh};
use aerotunnel_geometry::*;

#[test]
fn formats_roundtrip_for_sphere() {
    let m = sphere_mesh([0.0; 3], 2.0, 16, 24);
    let stl_bytes = stl::write_binary(&m);
    let obj_text = obj::write_obj(&m);
    let glb_bytes = glb::write_glb(&m).unwrap();
    for (bytes, fmt) in [
        (stl_bytes.as_slice(), GeometryFormat::Stl),
        (obj_text.as_bytes(), GeometryFormat::Obj),
        (glb_bytes.as_slice(), GeometryFormat::Glb),
    ] {
        assert_eq!(GeometryFormat::detect(bytes), fmt);
        let p = parse_geometry(bytes, fmt).unwrap();
        assert_eq!(p.triangle_count(), m.triangle_count(), "{fmt:?}");
        let (a, b) = (p.aabb().unwrap(), m.aabb().unwrap());
        for i in 0..3 {
            assert!((a.min[i] - b.min[i]).abs() < 1e-5 && (a.max[i] - b.max[i]).abs() < 1e-5);
        }
    }
    assert!(GeometryFormat::from_name(".GLB").is_ok());
    assert!(GeometryFormat::from_name("fbx").is_err());
}

#[test]
fn closedness_report() {
    let m = sphere_mesh([0.0; 3], 1.0, 12, 16);
    let r = check_closed(&m, None).unwrap();
    assert!(r.closed, "{r:?}");
    assert_eq!((r.open_edges, r.non_manifold_edges, r.orientation_conflicts), (0, 0, 0));
    assert!(m.signed_volume() > 0.0);
    assert!(box_mesh([0.0; 3], [1.0; 3]).signed_volume() > 0.0);

    // Видаляємо один трикутник -> 3 відкриті ребра.
    let mut open = m.clone();
    open.vertices.truncate(open.vertices.len() - 3);
    let r = check_closed(&open, None).unwrap();
    assert!(!r.closed);
    assert_eq!(r.open_edges, 3, "{r:?}");

    // Дубль трикутника -> неманифолдні ребра.
    let mut dup = box_mesh([0.0; 3], [1.0; 3]);
    let first: Vec<_> = dup.vertices[..3].to_vec();
    dup.vertices.extend(first);
    let r = check_closed(&dup, None).unwrap();
    assert!(!r.closed && r.non_manifold_edges == 3, "{r:?}");
}

#[test]
fn length_and_frontal_area_sphere_and_cube() {
    let r = 3.0f32;
    let s = sphere_mesh([5.0, -2.0, 1.0], r, 64, 96);
    let info = analyze(&s, [1.0, 0.0, 0.0]).unwrap();
    let a_exact = std::f32::consts::PI * r * r;
    assert!((info.length - 2.0 * r).abs() < 0.01 * 2.0 * r, "L = {}", info.length);
    // Дискретна сфера трохи менша за аналітичну; допуск 1.5 %.
    assert!((info.frontal_area - a_exact).abs() / a_exact < 0.015, "A = {}", info.frontal_area);
    let v_exact = 4.0 / 3.0 * std::f64::consts::PI * f64::from(r).powi(3);
    assert!((info.volume - v_exact).abs() / v_exact < 0.02);
    assert!(info.topology.closed);

    // Куб 2 x 3 x 4: потік уздовж x -> A = 3*4, L = 2; уздовж y -> A = 2*4, L = 3.
    let c = box_mesh([0.0; 3], [2.0, 3.0, 4.0]);
    let i = analyze(&c, [1.0, 0.0, 0.0]).unwrap();
    assert!((i.length - 2.0).abs() < 1e-5 && (i.frontal_area - 12.0).abs() < 0.05, "{i:?}");
    let i = analyze(&c, [0.0, 1.0, 0.0]).unwrap();
    assert!((i.length - 3.0).abs() < 1e-5 && (i.frontal_area - 8.0).abs() < 0.05, "{i:?}");
    // Діагональний потік: A куба-одиниці уздовж (1,1,1) = sqrt(3).
    let u = box_mesh([0.0; 3], [1.0; 3]);
    let a = frontal_area(&u, [1.0, 1.0, 1.0], 2048).unwrap();
    assert!((a - 3f32.sqrt()).abs() < 0.01, "A = {a}");
}

#[test]
fn voxelize_sphere_matches_analytic_volume() {
    let n = 64usize;
    let r = 20.0f32;
    let s = sphere_mesh([32.0, 32.0, 32.0], r, 96, 128);
    let (g, rep) = voxelize_with_report(&s, &GridSpec::unit(n, n, n)).unwrap();
    let v = std::f64::consts::PI * 4.0 / 3.0 * f64::from(r).powi(3);
    let got = g.count_solid() as f64;
    eprintln!("sphere voxels {got} vs {v}");
    assert!((got - v).abs() / v < 0.01, "{got} vs {v}");
    assert_eq!(rep.odd_columns, 0);
    assert_eq!(rep.solid_cells as f64, got);
    // Центральна комірка тверда, кут — ні.
    assert!(g.get(32, 32, 32) && !g.get(0, 0, 0));
}

#[test]
fn voxelize_box_aligned_to_cell_faces_is_exact_and_open_mesh_reported() {
    // Грані точно на межах комірок і ребра точно на центрах колонок.
    let b = box_mesh([2.0, 2.0, 2.0], [6.0, 7.0, 5.0]);
    let (g, rep) = voxelize_with_report(&b, &GridSpec::unit(10, 10, 10)).unwrap();
    assert_eq!(g.count_solid(), 4 * 5 * 3);
    assert_eq!(rep.odd_columns, 0);
    // Ребра/вершини на центрах (півцілі координати): жодних подвійних підрахунків.
    let b = box_mesh([2.5, 2.5, 2.5], [6.5, 6.5, 6.5]);
    let (_, rep) = voxelize_with_report(&b, &GridSpec::unit(10, 10, 10)).unwrap();
    assert_eq!(rep.odd_columns, 0);
    // Відкрита сітка -> непарні колонки.
    let mut o = box_mesh([2.0; 3], [6.0; 3]);
    o.vertices.truncate(o.vertices.len() - 6); // без однієї грані
    let (_, rep) = voxelize_with_report(&o, &GridSpec::unit(10, 10, 10)).unwrap();
    assert!(rep.odd_columns > 0);
}

#[test]
fn grid_size_validated_before_allocation() {
    let b = box_mesh([0.0; 3], [1.0; 3]);
    let huge = GridSpec::unit(1 << 20, 1 << 20, 1 << 20);
    assert!(matches!(voxelize(&b, &huge), Err(GeometryError::GridTooLarge { .. })));
    let ovf = GridSpec::unit(usize::MAX, 2, 2);
    assert!(matches!(voxelize(&b, &ovf), Err(GeometryError::GridTooLarge { .. })));
    assert!(VoxelGrid::try_new(1 << 20, 1 << 20, 1 << 20).is_err());
}

#[test]
fn place_and_rotate_conventions() {
    let mut m = box_mesh([0.0; 3], [4.0, 2.0, 2.0]);
    let s = place_in_grid(
        &mut m,
        &PlaceSpec { length_cells: 40.0, center_cells: [50.0, 30.0, 20.0] },
    )
    .unwrap();
    assert!((s - 10.0).abs() < 1e-5);
    let bb = m.aabb().unwrap();
    assert!((bb.size()[0] - 40.0).abs() < 1e-4 && (bb.center()[1] - 30.0).abs() < 1e-4);

    // Модель-«стрілка» вздовж x: після rotate для α=90° її довжина вздовж x -> 0 (перпендикулярна).
    let mut plate = box_mesh([0.0; 3], [10.0, 0.5, 4.0]);
    rotate_model_for_angles(&mut plate, 90.0, 0.0, None).unwrap();
    let l = length_along(&plate, [1.0, 0.0, 0.0]).unwrap();
    assert!(l < 1.0, "L={l}");
    // Еквівалентність: пластина під α, потік по x == пластина без повороту, потік d(α,β).
    let base = box_mesh([0.0; 3], [10.0, 0.5, 4.0]);
    let mut rot = base.clone();
    rotate_model_for_angles(&mut rot, 20.0, 5.0, Some([0.0; 3])).unwrap();
    let a1 = frontal_area(&rot, [1.0, 0.0, 0.0], 1024).unwrap();
    let a2 = frontal_area(&base, flow_direction(20.0, 5.0), 1024).unwrap();
    assert!((a1 - a2).abs() / a2 < 0.02, "{a1} vs {a2}");
}

#[test]
fn stl_ascii_and_bad_inputs_are_typed_errors() {
    assert!(matches!(parse_geometry(b"glTFxxxx", GeometryFormat::Glb), Err(GeometryError::Glb(_))));
    assert!(matches!(parse_geometry(&[], GeometryFormat::Stl), Err(GeometryError::StlTooShort(0))));
    // Заявлено u32::MAX трикутників: без переповнення — помилка розміру.
    let mut bytes = vec![0u8; 84];
    bytes[80..84].copy_from_slice(&u32::MAX.to_le_bytes());
    assert!(matches!(
        parse_geometry(&bytes, GeometryFormat::Stl),
        Err(GeometryError::StlSizeMismatch { .. })
    ));
    assert_eq!(GeometryError::EmptyMesh.kind(), "EmptyMesh");
}
