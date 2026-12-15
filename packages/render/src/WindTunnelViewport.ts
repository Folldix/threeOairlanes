import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { TransformControls } from "three/examples/jsm/controls/TransformControls.js";
import { buildLut, type ColormapName, type FieldScale } from "./colormap";

/** Фон в'юпорта за замовчуванням (темна тема). */
export const VIEWPORT_BG = "#1E1F22";
export const VIEWPORT_BG_LIGHT = "#F2F3F5";

export type ViewportTheme = "dark" | "light";
export type SliceAxis = "xy" | "xz" | "yz";

/** Розміри труби в комірках (одиниці сцени = комірки; x — потік, y — вертикаль, z — розмах). */
export interface TunnelDims { nx: number; ny: number; nz: number }

export type ModelSpec =
  | { kind: "sphere"; cx: number; cy: number; cz: number; r: number }
  | { kind: "cylinder"; cx: number; cy: number; r: number; z0: number; z1: number }
  /**
   * Геометрія вже в комірках (див. `placeModelGeometry`), або — з `scale`/`position` — спільна одинична геометрія
   * (центр у початку), розміщена трансформацією меша: зміна швидкості/сітки не перевантажує вершини.
   * `shared: true` — в'юпорт не звільняє геометрію (належить кешу).
   */
  | { kind: "mesh"; geometry: THREE.BufferGeometry; scale?: number; position?: [number, number, number]; shared?: boolean };

export interface CameraState {
  position: [number, number, number];
  target: [number, number, number];
}

export interface ViewportOptions {
  theme?: ViewportTheme;
  /** false: без перетягування площини і гізмо (напр. порівняння результатів). */
  interactive?: boolean;
  /** Межа кутів α, β, які можна задати гізмо (градуси). Типово 60° — межа локального ядра LBM. */
  maxAngleDeg?: number;
}

const THEME = {
  dark: { bg: VIEWPORT_BG, wire: 0x7a7f87, face: 0x9aa0a8, model: 0xb9bec6, particle: 0x9ecbff, arrow: 0xf5c542 },
  light: { bg: VIEWPORT_BG_LIGHT, wire: 0x4a4f57, face: 0x6b7280, model: 0x6b7280, particle: 0x1f4e8c, arrow: 0xb45309 },
} as const;

const FIELD_VERT = /* glsl */ `
varying vec2 vUv;
void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`;

// значення * scale -> t = (v - min)/(max - min) -> LUT. NaN (сервер: поза областю) — прозорий піксель.
const FIELD_FRAG = /* glsl */ `
precision highp float;
uniform sampler2D uField;
uniform sampler2D uLut;
uniform float uMin;
uniform float uMax;
uniform float uScale;
uniform float uOpacity;
varying vec2 vUv;
void main() {
  float v = texture2D(uField, vUv).r;
  if (isnan(v)) discard;
  float t = clamp((v * uScale - uMin) / (uMax - uMin), 0.0, 1.0);
  gl_FragColor = vec4(texture2D(uLut, vec2(t, 0.5)).rgb, uOpacity);
}`;

const PARTICLE_VERT = /* glsl */ `
attribute float age;
uniform float uSize;
uniform float uLife;
varying float vFade;
void main() {
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  gl_Position = projectionMatrix * mv;
  gl_PointSize = uSize;
  float a = uLife > 0.0 ? clamp(age / uLife, 0.0, 1.0) : 0.0;
  vFade = (1.0 - smoothstep(0.85, 1.0, a)) * smoothstep(0.0, 0.03, a + 0.03);
}`;
const PARTICLE_FRAG = /* glsl */ `
precision highp float;
uniform vec3 uColor;
varying float vFade;
void main() {
  vec2 d = gl_PointCoord - 0.5;
  if (dot(d, d) > 0.25) discard;
  gl_FragColor = vec4(uColor, 0.85 * vFade);
}`;

const dispose = (o: THREE.Object3D): void => {
  o.traverse((c) => {
    const m = c as THREE.Mesh;
    if (!m.userData["sharedGeometry"]) m.geometry?.dispose();
    const mat = m.material as THREE.Material | THREE.Material[] | undefined;
    if (Array.isArray(mat)) mat.forEach((x) => x.dispose());
    else mat?.dispose();
  });
};

/** 3D-в'юпорт віртуальної труби на three.js. Рендер за вимогою (dirty-flag) — без марної роботи GPU. */
export class WindTunnelViewport {
  private renderer: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  private camera = new THREE.PerspectiveCamera(45, 1, 0.5, 20000);
  private controls: OrbitControls;
  private gizmo: TransformControls | null = null;
  private gizmoPivot = new THREE.Object3D();
  private theme: ViewportTheme;
  private interactive: boolean;
  private maxAngleDeg: number;

  private dims: TunnelDims = { nx: 1, ny: 1, nz: 1 };
  private tunnel = new THREE.Group();
  private modelGroup = new THREE.Group();
  private modelCenter = new THREE.Vector3();
  private arrow: THREE.ArrowHelper;
  private alpha = 0;
  private beta = 0;

  private slicePlane: THREE.Mesh;
  private sliceMaterial: THREE.ShaderMaterial;
  private sliceAxis: SliceAxis = "xz";
  private sliceIndex = 0;
  private sliceTexture: THREE.DataTexture | null = null;
  private sliceData: Float32Array | null = null;
  private lut: THREE.DataTexture;
  private lutName: ColormapName = "viridis";
  private floatLinear: boolean;

  private points: THREE.Points | null = null;
  private pointsMaterial: THREE.ShaderMaterial;
  private pointCapacity = 0;
  private cpObject: THREE.Object3D | null = null;

  private raycaster = new THREE.Raycaster();
  private dragging = false;
  private sliceListeners = new Set<(index: number) => void>();
  private angleListeners = new Set<(alpha: number, beta: number) => void>();
  private cameraListeners = new Set<(s: CameraState) => void>();
  private applyingCamera = false;

  private raf = 0;
  private dirty = true;
  private disposed = false;
  private fitted = false;
  private resizeObs: ResizeObserver;
  private cleanup: Array<() => void> = [];

  constructor(private container: HTMLElement, opts: ViewportOptions = {}) {
    this.theme = opts.theme ?? "dark";
    this.interactive = opts.interactive ?? true;
    this.maxAngleDeg = opts.maxAngleDeg ?? 60;
    this.renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    container.appendChild(this.renderer.domElement);
    const el = this.renderer.domElement;
    el.style.display = "block";
    el.style.touchAction = "none";
    this.floatLinear = this.renderer.extensions.has("OES_texture_float_linear");

    this.scene.add(new THREE.AmbientLight(0xffffff, 0.9));
    const dir = new THREE.DirectionalLight(0xffffff, 1.6);
    dir.position.set(-1, 2, 1.5);
    this.scene.add(dir);
    this.scene.add(this.tunnel, this.modelGroup);

    this.lut = new THREE.DataTexture(buildLut("viridis", 256), 256, 1, THREE.RGBAFormat, THREE.UnsignedByteType);
    this.lut.minFilter = this.lut.magFilter = THREE.LinearFilter;
    this.lut.needsUpdate = true;
    this.sliceMaterial = new THREE.ShaderMaterial({
      vertexShader: FIELD_VERT,
      fragmentShader: FIELD_FRAG,
      side: THREE.DoubleSide,
      transparent: true,
      uniforms: {
        uField: { value: null },
        uLut: { value: this.lut },
        uMin: { value: 0 },
        uMax: { value: 1.5 },
        uScale: { value: 1 },
        uOpacity: { value: 1 },
      },
    });
    this.slicePlane = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), this.sliceMaterial);
    this.slicePlane.matrixAutoUpdate = false;
    this.slicePlane.visible = false;
    this.scene.add(this.slicePlane);

    this.pointsMaterial = new THREE.ShaderMaterial({
      vertexShader: PARTICLE_VERT,
      fragmentShader: PARTICLE_FRAG,
      transparent: true,
      depthWrite: false,
      uniforms: {
        uSize: { value: 2.5 * Math.min(window.devicePixelRatio, 2) },
        uLife: { value: 0 },
        uColor: { value: new THREE.Color(THEME[this.theme].particle) },
      },
    });

    this.arrow = new THREE.ArrowHelper(new THREE.Vector3(1, 0, 0), new THREE.Vector3(), 10, THEME[this.theme].arrow, 3, 1.6);
    this.scene.add(this.arrow);

    this.controls = new OrbitControls(this.camera, el);
    this.controls.enableDamping = false;
    this.controls.addEventListener("change", () => {
      this.dirty = true;
      if (!this.applyingCamera) this.emitCamera();
    });

    if (this.interactive) this.initInteraction(el);

    this.resizeObs = new ResizeObserver(() => this.resize());
    this.resizeObs.observe(container);
    this.applyTheme();
    this.setTunnel(this.dims);
    this.resize();
    const frame = (): void => {
      if (this.disposed) return;
      this.raf = requestAnimationFrame(frame);
      if (!this.dirty) return;
      this.dirty = false;
      this.renderer.render(this.scene, this.camera);
    };
    frame();
  }

  // ------------------------------------------------------------ труба / модель

  setTunnel(d: TunnelDims): void {
    const changed = d.nx !== this.dims.nx || d.ny !== this.dims.ny || d.nz !== this.dims.nz;
    this.dims = d;
    for (const c of [...this.tunnel.children]) {
      this.tunnel.remove(c);
      dispose(c);
    }
    const box = new THREE.BoxGeometry(d.nx, d.ny, d.nz);
    const t = THEME[this.theme];
    const edges = new THREE.LineSegments(
      new THREE.EdgesGeometry(box),
      new THREE.LineBasicMaterial({ color: t.wire, transparent: true, opacity: 0.8 }),
    );
    const walls = new THREE.Mesh(
      box,
      new THREE.MeshBasicMaterial({ color: t.face, transparent: true, opacity: 0.05, side: THREE.BackSide, depthWrite: false }),
    );
    this.tunnel.add(edges, walls);
    this.tunnel.position.set(d.nx / 2, d.ny / 2, d.nz / 2);
    this.camera.far = Math.max(d.nx, d.ny, d.nz) * 20;
    this.camera.updateProjectionMatrix();
    this.updateSlicePlane();
    this.updateFlowArrow();
    if (changed || !this.fitted) this.setCameraView(1);
    this.dirty = true;
  }

  setModel(m: ModelSpec | null): void {
    for (const c of [...this.modelGroup.children]) {
      this.modelGroup.remove(c);
      dispose(c);
    }
    if (m) {
      const mat = new THREE.MeshStandardMaterial({ color: THEME[this.theme].model, roughness: 0.55, metalness: 0.1, side: THREE.DoubleSide });
      let mesh: THREE.Mesh;
      if (m.kind === "sphere") {
        mesh = new THREE.Mesh(new THREE.SphereGeometry(m.r, 48, 32), mat);
        mesh.position.set(m.cx, m.cy, m.cz);
        this.modelCenter.set(m.cx, m.cy, m.cz);
      } else if (m.kind === "cylinder") {
        const h = m.z1 - m.z0;
        const g = new THREE.CylinderGeometry(m.r, m.r, h, 64, 1);
        g.rotateX(Math.PI / 2); // вісь уздовж z
        mesh = new THREE.Mesh(g, mat);
        mesh.position.set(m.cx, m.cy, (m.z0 + m.z1) / 2);
        this.modelCenter.set(m.cx, m.cy, (m.z0 + m.z1) / 2);
      } else {
        mesh = new THREE.Mesh(m.geometry, mat);
        if (m.shared) mesh.userData["sharedGeometry"] = true;
        if (m.scale !== undefined) mesh.scale.setScalar(m.scale);
        if (m.position) {
          mesh.position.set(...m.position);
          this.modelCenter.set(...m.position);
        } else {
          m.geometry.computeBoundingBox();
          m.geometry.boundingBox!.getCenter(this.modelCenter);
        }
      }
      this.modelGroup.add(mesh);
    } else {
      this.modelCenter.set(this.dims.nx * 0.3, this.dims.ny / 2, this.dims.nz / 2);
    }
    this.gizmoPivot.position.copy(this.modelCenter);
    this.updateFlowArrow();
    this.dirty = true;
  }

  // ------------------------------------------------------------ потік / гізмо

  /** Кути потоку (°): стрілка і гізмо. Повертає вектор напряму потоку. */
  setFlow(alphaDeg: number, betaDeg: number): void {
    this.alpha = alphaDeg;
    this.beta = betaDeg;
    this.gizmoPivot.rotation.set(0, THREE.MathUtils.degToRad(betaDeg), THREE.MathUtils.degToRad(alphaDeg), "YZX");
    this.updateFlowArrow();
  }

  private flowDir(): THREE.Vector3 {
    const a = THREE.MathUtils.degToRad(this.alpha);
    const b = THREE.MathUtils.degToRad(this.beta);
    return new THREE.Vector3(Math.cos(a) * Math.cos(b), Math.sin(a), -Math.cos(a) * Math.sin(b)); // як flow_direction у ядрі
  }

  private updateFlowArrow(): void {
    const d = this.flowDir();
    const len = Math.max(this.dims.nx * 0.14, 6);
    const origin = this.modelCenter.clone().addScaledVector(d, -(len + Math.max(this.dims.nx * 0.12, 4)));
    this.arrow.position.copy(origin);
    this.arrow.setDirection(d);
    this.arrow.setLength(len, len * 0.3, len * 0.16);
    this.dirty = true;
  }

  // ------------------------------------------------------------ площина зрізу

  setSliceVisible(v: boolean): void {
    this.slicePlane.visible = v;
    this.dirty = true;
  }

  setSlice(axis: SliceAxis, index: number): void {
    this.sliceAxis = axis;
    this.sliceIndex = index;
    this.updateSlicePlane();
  }

  private normalSize(axis: SliceAxis = this.sliceAxis): number {
    return axis === "xy" ? this.dims.nz : axis === "xz" ? this.dims.ny : this.dims.nx;
  }

  private axisVectors(): { u: THREE.Vector3; v: THREE.Vector3; n: THREE.Vector3; w: number; h: number } {
    const { nx, ny, nz } = this.dims;
    switch (this.sliceAxis) {
      case "xy": return { u: new THREE.Vector3(1, 0, 0), v: new THREE.Vector3(0, 1, 0), n: new THREE.Vector3(0, 0, 1), w: nx, h: ny };
      case "xz": return { u: new THREE.Vector3(1, 0, 0), v: new THREE.Vector3(0, 0, 1), n: new THREE.Vector3(0, 1, 0), w: nx, h: nz };
      case "yz": return { u: new THREE.Vector3(0, 1, 0), v: new THREE.Vector3(0, 0, 1), n: new THREE.Vector3(1, 0, 0), w: ny, h: nz };
    }
  }

  private updateSlicePlane(): void {
    const { u, v, n, w, h } = this.axisVectors();
    const pos = new THREE.Vector3(this.dims.nx / 2, this.dims.ny / 2, this.dims.nz / 2);
    const idx = Math.min(Math.max(this.sliceIndex, 0), this.normalSize() - 1);
    // центр площини: середина по u,v; координата вздовж нормалі = idx + 0.5
    const nAxis = n.x ? "x" : n.y ? "y" : "z";
    pos[nAxis] = idx + 0.5;
    const m = new THREE.Matrix4().makeBasis(u.clone().multiplyScalar(w), v.clone().multiplyScalar(h), n);
    m.setPosition(pos);
    this.slicePlane.matrix.copy(m);
    this.slicePlane.matrixWorldNeedsUpdate = true;
    this.slicePlane.updateMatrixWorld(true);
    this.dirty = true;
  }

  /** Шкала поля: колірна карта, діапазон [min, max] для `value * scale`. */
  setColorScale(s: Pick<FieldScale, "colormap" | "min" | "max" | "scale">): void {
    if (s.colormap !== this.lutName) {
      this.lutName = s.colormap;
      this.lut.image.data!.set(buildLut(s.colormap, 256));
      this.lut.needsUpdate = true;
    }
    const u = this.sliceMaterial.uniforms;
    u["uMin"]!.value = s.min;
    u["uMax"]!.value = s.max;
    u["uScale"]!.value = s.scale;
    this.dirty = true;
  }

  /** `data` — скалярне поле f32, `width*height`, індекс `ox + width*oy`. Текстура виділяється лише при зміні розмірів. */
  setSliceField(width: number, height: number, data: Float32Array): void {
    if (!this.sliceTexture || this.sliceTexture.image.width !== width || this.sliceTexture.image.height !== height) {
      this.sliceTexture?.dispose();
      this.sliceData = new Float32Array(width * height);
      const t = new THREE.DataTexture(this.sliceData, width, height, THREE.RedFormat, THREE.FloatType);
      t.minFilter = t.magFilter = this.floatLinear ? THREE.LinearFilter : THREE.NearestFilter;
      t.generateMipmaps = false;
      this.sliceTexture = t;
      this.sliceMaterial.uniforms["uField"]!.value = t;
    }
    this.sliceData!.set(data.length === this.sliceData!.length ? data : data.subarray(0, this.sliceData!.length));
    this.sliceTexture.needsUpdate = true;
    this.dirty = true;
  }

  onSliceIndexChange(cb: (index: number) => void): () => void {
    this.sliceListeners.add(cb);
    return () => this.sliceListeners.delete(cb);
  }

  onFlowAnglesChange(cb: (alphaDeg: number, betaDeg: number) => void): () => void {
    this.angleListeners.add(cb);
    return () => this.angleListeners.delete(cb);
  }

  // ------------------------------------------------------------ частинки / Cp

  setParticleLifetime(steps: number): void {
    this.pointsMaterial.uniforms["uLife"]!.value = steps;
  }

  /** `data` — stride 4 `[x,y,z,age]` у комірках (center = i + 0.5); `null` ховає. */
  setParticles(data: Float32Array | null, count = data ? data.length >> 2 : 0): void {
    if (!data || count === 0) {
      if (this.points) this.points.visible = false;
      this.dirty = true;
      return;
    }
    if (!this.points || this.pointCapacity !== data.length) {
      if (this.points) {
        this.scene.remove(this.points);
        this.points.geometry.dispose();
      }
      const buf = new THREE.InterleavedBuffer(data, 4);
      buf.setUsage(THREE.DynamicDrawUsage);
      const g = new THREE.BufferGeometry();
      g.setAttribute("position", new THREE.InterleavedBufferAttribute(buf, 3, 0));
      g.setAttribute("age", new THREE.InterleavedBufferAttribute(buf, 1, 3));
      g.boundingSphere = new THREE.Sphere(new THREE.Vector3(this.dims.nx / 2, this.dims.ny / 2, this.dims.nz / 2), Math.hypot(this.dims.nx, this.dims.ny, this.dims.nz));
      this.points = new THREE.Points(g, this.pointsMaterial);
      this.points.frustumCulled = false;
      this.pointCapacity = data.length;
      this.scene.add(this.points);
    } else {
      const attr = this.points.geometry.getAttribute("position") as THREE.InterleavedBufferAttribute;
      attr.data.array = data;
      attr.data.needsUpdate = true;
    }
    this.points.geometry.setDrawRange(0, count);
    this.points.visible = true;
    this.dirty = true;
  }

  /** Поверхня Cp (меш із `loadCpSurface`); `null` прибирає. */
  setCpSurface(mesh: THREE.Object3D | null): void {
    if (this.cpObject) {
      this.scene.remove(this.cpObject);
      dispose(this.cpObject);
    }
    this.cpObject = mesh;
    if (mesh) this.scene.add(mesh);
    this.dirty = true;
  }

  setModelVisible(v: boolean): void {
    this.modelGroup.visible = v;
    this.dirty = true;
  }

  // ------------------------------------------------------------ камера

  /** 1 — ізометрія, 2 — збоку (x–y), 3 — зверху (x–z), 4 — спереду (проти потоку). */
  setCameraView(n: 1 | 2 | 3 | 4): void {
    const { nx, ny, nz } = this.dims;
    const c = new THREE.Vector3(nx / 2, ny / 2, nz / 2);
    const D = Math.max(nx, ny * 1.2, nz * 1.2) * 1.15;
    const offs: Record<number, [number, number, number]> = {
      1: [0.85, 0.6, 1.1],
      2: [0, 0, 1.5],
      3: [0, 1.5, 1e-3],
      4: [-1.5, 0.05, 0],
    };
    const o = offs[n]!;
    this.applyCamera({
      position: [c.x + o[0] * D, c.y + o[1] * D, c.z + o[2] * D],
      target: [c.x, c.y, c.z],
    });
    this.fitted = true;
  }

  getCameraState(): CameraState {
    const p = this.camera.position;
    const t = this.controls.target;
    return { position: [p.x, p.y, p.z], target: [t.x, t.y, t.z] };
  }

  /** Застосувати стан камери (для синхронізації двох в'юпортів) без повторної розсилки. */
  setCameraState(s: CameraState): void {
    this.applyCamera(s, true);
  }

  private applyCamera(s: CameraState, silent = false): void {
    this.applyingCamera = silent;
    this.camera.position.set(...s.position);
    this.controls.target.set(...s.target);
    this.controls.update();
    this.applyingCamera = false;
    this.dirty = true;
    if (!silent) this.emitCamera();
  }

  onCameraChange(cb: (s: CameraState) => void): () => void {
    this.cameraListeners.add(cb);
    return () => this.cameraListeners.delete(cb);
  }

  private emitCamera(): void {
    const s = this.getCameraState();
    for (const l of this.cameraListeners) l(s);
  }

  // ------------------------------------------------------------ тема / знімок

  setTheme(theme: ViewportTheme): void {
    this.theme = theme;
    this.applyTheme();
    this.setTunnel(this.dims);
    this.modelGroup.traverse((o) => {
      const m = (o as THREE.Mesh).material as THREE.MeshStandardMaterial | undefined;
      m?.color?.set(THEME[theme].model);
    });
  }

  private applyTheme(): void {
    const t = THEME[this.theme];
    this.renderer.setClearColor(t.bg);
    (this.pointsMaterial.uniforms["uColor"]!.value as THREE.Color).set(t.particle);
    this.arrow.setColor(t.arrow);
    this.dirty = true;
  }

  /** PNG-знімок поточного кадру. */
  screenshot(): Promise<Blob> {
    this.renderer.render(this.scene, this.camera);
    return new Promise((resolve, reject) =>
      this.renderer.domElement.toBlob((b) => (b ? resolve(b) : reject(new Error("toBlob: порожній знімок"))), "image/png"),
    );
  }

  // ------------------------------------------------------------ взаємодія

  private initInteraction(el: HTMLCanvasElement): void {
    const gizmo = new TransformControls(this.camera, el);
    gizmo.setMode("rotate");
    gizmo.showX = false;
    gizmo.setSize(0.7);
    gizmo.setRotationSnap(THREE.MathUtils.degToRad(1));
    gizmo.attach(this.gizmoPivot);
    this.scene.add(this.gizmoPivot, gizmo.getHelper());
    gizmo.addEventListener("dragging-changed", (e) => {
      this.controls.enabled = !(e as unknown as { value: boolean }).value;
      this.dirty = true;
    });
    gizmo.addEventListener("objectChange", () => {
      const e = new THREE.Euler().setFromQuaternion(this.gizmoPivot.quaternion, "YZX");
      const lim = this.maxAngleDeg;
      const clamp = (r: number) => Math.min(lim, Math.max(-lim, Math.round(THREE.MathUtils.radToDeg(r))));
      const beta = clamp(e.y);
      const alpha = clamp(e.z);
      this.setFlow(alpha, beta);
      for (const l of this.angleListeners) l(alpha, beta);
    });
    this.gizmo = gizmo;

    const ndc = (ev: PointerEvent): THREE.Vector2 => {
      const r = el.getBoundingClientRect();
      return new THREE.Vector2(((ev.clientX - r.left) / r.width) * 2 - 1, -(((ev.clientY - r.top) / r.height) * 2 - 1));
    };
    const hitsPlane = (ev: PointerEvent): boolean => {
      if (!this.slicePlane.visible) return false;
      this.raycaster.setFromCamera(ndc(ev), this.camera);
      return this.raycaster.intersectObject(this.slicePlane, false).length > 0;
    };
    const onDown = (ev: PointerEvent): void => {
      if (ev.button !== 0 || this.gizmo?.dragging || this.gizmo?.axis) return; // axis — курсор над кільцем гізмо
      if (!hitsPlane(ev)) return;
      this.dragging = true;
      this.controls.enabled = false;
      el.setPointerCapture(ev.pointerId);
      ev.stopPropagation();
    };
    const onMove = (ev: PointerEvent): void => {
      if (!this.dragging) {
        if (!this.gizmo?.dragging) el.style.cursor = hitsPlane(ev) ? "grab" : "";
        return;
      }
      el.style.cursor = "grabbing";
      this.raycaster.setFromCamera(ndc(ev), this.camera);
      const ray = this.raycaster.ray;
      const { n } = this.axisVectors();
      // найближча до променя точка на прямій P0 + n*t (P0 — центр труби)
      const p0 = new THREE.Vector3(this.dims.nx / 2, this.dims.ny / 2, this.dims.nz / 2);
      const w0 = p0.clone().sub(ray.origin);
      const b = n.dot(ray.direction);
      const d = n.dot(w0);
      const e = ray.direction.dot(w0);
      const den = 1 - b * b;
      if (Math.abs(den) < 1e-4) return; // промінь ∥ нормалі
      const t = (b * e - d) / den;
      const nAxis = n.x ? p0.x : n.y ? p0.y : p0.z;
      const idx = Math.min(Math.max(Math.round(nAxis + t - 0.5), 0), this.normalSize() - 1);
      if (idx !== this.sliceIndex) {
        this.setSlice(this.sliceAxis, idx);
        for (const l of this.sliceListeners) l(idx);
      }
    };
    const onUp = (ev: PointerEvent): void => {
      if (!this.dragging) return;
      this.dragging = false;
      this.controls.enabled = true;
      el.releasePointerCapture(ev.pointerId);
      el.style.cursor = "";
    };
    // capture-фаза: перехопити до OrbitControls
    el.addEventListener("pointerdown", onDown, true);
    el.addEventListener("pointermove", onMove);
    el.addEventListener("pointerup", onUp);
    el.addEventListener("pointercancel", onUp);
    this.cleanup.push(() => {
      el.removeEventListener("pointerdown", onDown, true);
      el.removeEventListener("pointermove", onMove);
      el.removeEventListener("pointerup", onUp);
      el.removeEventListener("pointercancel", onUp);
    });
  }

  private resize(): void {
    const w = this.container.clientWidth;
    const h = this.container.clientHeight;
    if (w === 0 || h === 0) return;
    this.renderer.setSize(w, h);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.dirty = true;
  }

  dispose(): void {
    this.disposed = true;
    cancelAnimationFrame(this.raf);
    this.resizeObs.disconnect();
    for (const c of this.cleanup) c();
    this.gizmo?.detach();
    this.gizmo?.dispose();
    this.controls.dispose();
    this.sliceTexture?.dispose();
    this.lut.dispose();
    this.sliceMaterial.dispose();
    this.slicePlane.geometry.dispose();
    this.pointsMaterial.dispose();
    this.points?.geometry.dispose();
    this.arrow.dispose();
    this.setCpSurface(null);
    for (const g of [this.tunnel, this.modelGroup]) g.children.forEach(dispose);
    this.renderer.dispose();
    // Звільняємо WebGL-контекст одразу: браузер тримає обмежену кількість (~16) живих контекстів,
    // а в'юпорти створюються щоразу при переході між екранами і для порівняння A/B.
    this.renderer.forceContextLoss();
    this.renderer.domElement.remove();
  }
}
