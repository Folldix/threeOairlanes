import * as THREE from "three";
import { STLLoader } from "three/examples/jsm/loaders/STLLoader.js";
import { OBJLoader } from "three/examples/jsm/loaders/OBJLoader.js";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import { colormapRgb } from "./colormap";

export type ModelFormat = "stl" | "obj" | "glb";

/** Усі меші сцени -> одна неіндексована геометрія лише з `position` (світові координати вузлів). */
function collect(root: THREE.Object3D): THREE.BufferGeometry {
  root.updateMatrixWorld(true);
  const parts: THREE.BufferGeometry[] = [];
  root.traverse((o) => {
    if (!(o instanceof THREE.Mesh)) return;
    const src = o.geometry as THREE.BufferGeometry;
    const g = src.index ? src.toNonIndexed() : src.clone();
    for (const name of Object.keys(g.attributes)) if (name !== "position") g.deleteAttribute(name);
    g.applyMatrix4(o.matrixWorld);
    parts.push(g);
  });
  if (parts.length === 0) throw new Error("Модель не містить трикутних мешів");
  const merged = parts.length === 1 ? parts[0]! : mergeGeometries(parts, false);
  if (!merged) throw new Error("Не вдалося об'єднати меші моделі");
  return merged;
}

/** Парсинг моделі для ВІДОБРАЖЕННЯ (розрахунок/вокселізація йдуть у WASM-воркері). */
export async function loadModelGeometry(bytes: ArrayBuffer, format: ModelFormat): Promise<THREE.BufferGeometry> {
  switch (format) {
    case "stl": {
      const g = new STLLoader().parse(bytes);
      g.deleteAttribute("normal");
      return g.index ? g.toNonIndexed() : g;
    }
    case "obj":
      return collect(new OBJLoader().parse(new TextDecoder().decode(bytes)));
    case "glb": {
      const gltf = await new GLTFLoader().parseAsync(bytes, "");
      return collect(gltf.scene);
    }
  }
}

export interface PlacementSpec {
  zUp: boolean;
  /** Довжина моделі вздовж x у комірках. */
  lengthCells: number;
  center: [number, number, number];
}

/** Дзеркалить `zUpToYUp` + `place` з геометрії ядра: (x,y,z)->(x,z,-y); довжина по x = lengthCells; центр AABB -> center. */
export function placeModelGeometry(src: THREE.BufferGeometry, p: PlacementSpec): { geometry: THREE.BufferGeometry; scale: number } {
  const g = src.clone();
  if (p.zUp) g.applyMatrix4(new THREE.Matrix4().set(1, 0, 0, 0, 0, 0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1));
  g.computeBoundingBox();
  const bb = g.boundingBox!;
  const size = bb.getSize(new THREE.Vector3());
  const scale = size.x > 0 ? p.lengthCells / size.x : 1;
  const c = bb.getCenter(new THREE.Vector3());
  g.translate(-c.x, -c.y, -c.z);
  g.scale(scale, scale, scale);
  g.translate(p.center[0], p.center[1], p.center[2]);
  g.computeVertexNormals();
  g.computeBoundingSphere();
  return { geometry: g, scale };
}

/** Одинична (кешована) геометрія для відображення: центр AABB у початку, нормалі пораховано один раз. */
export interface DisplayModel {
  geometry: THREE.BufferGeometry;
  /** Розмір AABB (одиниці моделі, Y-up) — для масштабу довжини вздовж x. */
  size: [number, number, number];
}

const Z_UP_TO_Y_UP = new THREE.Matrix4().set(1, 0, 0, 0, 0, 0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1);

function finishDisplay(g: THREE.BufferGeometry): DisplayModel {
  g.computeBoundingBox();
  const bb = g.boundingBox!;
  const size = bb.getSize(new THREE.Vector3());
  const c = bb.getCenter(new THREE.Vector3());
  g.translate(-c.x, -c.y, -c.z);
  g.computeVertexNormals();
  g.computeBoundingSphere();
  return { geometry: g, size: [size.x, size.y, size.z] };
}

/** З позицій воркера (Y-up, 9 float на трикутник; масив переходить у власність геометрії). */
export function displayModelFromPositions(positions: Float32Array): DisplayModel {
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  return finishDisplay(g);
}

/** Запасний шлях (десктоп): розбір three-лоадером; `zUp` дзеркалить `zUpToYUp` ядра. */
export async function loadDisplayModel(bytes: ArrayBuffer, format: ModelFormat, zUp: boolean): Promise<DisplayModel> {
  const g = await loadModelGeometry(bytes, format);
  if (zUp) g.applyMatrix4(Z_UP_TO_Y_UP);
  return finishDisplay(g);
}

/** Масштаб і центр розміщення одиничної геометрії (дзеркалить `place` ядра). */
export function displayPlacement(m: DisplayModel, p: { lengthCells: number; center: [number, number, number] }): { scale: number; position: [number, number, number] } {
  const sx = m.size[0];
  return { scale: sx > 0 ? p.lengthCells / sx : 1, position: [p.center[0], p.center[1], p.center[2]] };
}

export interface CpSurface {
  mesh: THREE.Mesh;
  /** Діапазон Cp з `extras.cp_range` або min/max атрибута. */
  cpRange: [number, number];
}

/**
 * Серверна поверхня Cp (GLB, атрибут `_CP` на вершинах). `unitScale` — множник одиниць GLB -> комірки (1/dx).
 * Колір — дивергентна шкала, симетрична відносно нуля (білий = Cp 0).
 */
export async function loadCpSurface(bytes: ArrayBuffer, unitScale = 1): Promise<CpSurface> {
  const gltf = await new GLTFLoader().parseAsync(bytes, "");
  const extras = (gltf.parser.json as { extras?: { cp_range?: [number, number] } }).extras;
  let mesh: THREE.Mesh | null = null;
  gltf.scene.traverse((o) => {
    if (!mesh && o instanceof THREE.Mesh && (o.geometry as THREE.BufferGeometry).getAttribute("_cp")) mesh = o;
  });
  const found = mesh as THREE.Mesh | null;
  if (!found) throw new Error("GLB не містить атрибута _CP");
  gltf.scene.updateMatrixWorld(true);
  const geom = (found.geometry as THREE.BufferGeometry).clone();
  geom.applyMatrix4(found.matrixWorld);
  geom.scale(unitScale, unitScale, unitScale);
  geom.computeVertexNormals();
  const cp = geom.getAttribute("_cp");
  let lo = Infinity;
  let hi = -Infinity;
  for (let i = 0; i < cp.count; i++) {
    const v = cp.getX(i);
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  const range: [number, number] = extras?.cp_range ?? [lo, hi];
  const m = Math.max(Math.abs(range[0]), Math.abs(range[1]), 1e-6);
  const colors = new Float32Array(cp.count * 3);
  for (let i = 0; i < cp.count; i++) {
    const [r, g, b] = colormapRgb("diverging", 0.5 + (0.5 * cp.getX(i)) / m);
    colors[3 * i] = r / 255;
    colors[3 * i + 1] = g / 255;
    colors[3 * i + 2] = b / 255;
  }
  geom.setAttribute("color", new THREE.BufferAttribute(colors, 3));
  const material = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.8, metalness: 0, side: THREE.DoubleSide });
  return { mesh: new THREE.Mesh(geom, material), cpRange: range };
}
