import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { buildViridisLut } from "./colormap";

export const VIEWPORT_BG = "#1E1F22";

export interface ViewportDomain {
  /** Розміри домену, м. */
  sizeX: number;
  sizeY: number;
  /** Циліндр-перешкода, м (необов'язково). */
  cylinder?: { cx: number; cy: number; r: number };
}

const VERT = /* glsl */ `
varying vec2 vUv;
void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`;

// |u|/U_in -> viridis LUT. Тверді комірки (u = 0) отримують колір 0 (фон шкали).
const FRAG = /* glsl */ `
precision highp float;
uniform sampler2D uField;
uniform sampler2D uLut;
uniform float uInvScale;
uniform float uMax;
varying vec2 vUv;
void main() {
  vec2 u = texture2D(uField, vUv).rg;
  float t = clamp(length(u) * uInvScale / uMax, 0.0, 1.0);
  gl_FragColor = vec4(texture2D(uLut, vec2(t, 0.5)).rgb, 1.0);
}`;

/** 2D-в'юпорт: площина з DataTexture (RG32F) + viridis, без перевиділення при оновленні. */
export class FieldViewport {
  private renderer: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  private camera = new THREE.OrthographicCamera(-1, 1, 1, -1, -10, 10);
  private controls: OrbitControls;
  private material: THREE.ShaderMaterial;
  private plane: THREE.Mesh;
  private obstacle: THREE.Group | null = null;
  private texture: THREE.DataTexture | null = null;
  private texData: Float32Array | null = null;
  private lut: THREE.DataTexture;
  private domain: ViewportDomain = { sizeX: 1, sizeY: 1 };
  private raf = 0;
  private dirty = true;
  private resizeObs: ResizeObserver;
  private disposed = false;
  private fitted = false;

  constructor(private container: HTMLElement) {
    this.renderer = new THREE.WebGLRenderer({ antialias: true });
    this.renderer.setClearColor(VIEWPORT_BG);
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    container.appendChild(this.renderer.domElement);
    this.renderer.domElement.style.display = "block";

    this.lut = new THREE.DataTexture(buildViridisLut(256), 256, 1, THREE.RGBAFormat, THREE.UnsignedByteType);
    this.lut.minFilter = this.lut.magFilter = THREE.LinearFilter;
    this.lut.needsUpdate = true;

    this.material = new THREE.ShaderMaterial({
      vertexShader: VERT,
      fragmentShader: FRAG,
      uniforms: {
        uField: { value: null },
        uLut: { value: this.lut },
        uInvScale: { value: 1 },
        uMax: { value: 1.5 },
      },
    });
    this.plane = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), this.material);
    this.scene.add(this.plane);

    this.camera.position.set(0, 0, 5);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableRotate = false; // 2D-режим; для 3D увімкнемо обертання
    this.controls.screenSpacePanning = true;
    this.controls.mouseButtons = { LEFT: THREE.MOUSE.PAN, MIDDLE: THREE.MOUSE.DOLLY, RIGHT: THREE.MOUSE.PAN };
    this.controls.addEventListener("change", () => (this.dirty = true));

    this.resizeObs = new ResizeObserver(() => this.resize());
    this.resizeObs.observe(container);
    this.resize();
    this.setDomain(this.domain);
    const frame = (): void => {
      if (this.disposed) return;
      this.raf = requestAnimationFrame(frame);
      if (!this.dirty) return;
      this.dirty = false;
      this.controls.update();
      this.renderer.render(this.scene, this.camera);
    };
    frame();
  }

  setDomain(d: ViewportDomain): void {
    this.domain = d;
    this.plane.scale.set(d.sizeX, d.sizeY, 1);
    if (this.obstacle) {
      this.scene.remove(this.obstacle);
      this.obstacle.traverse((o) => {
        if (o instanceof THREE.Mesh || o instanceof THREE.LineLoop) {
          o.geometry.dispose();
          (o.material as THREE.Material).dispose();
        }
      });
      this.obstacle = null;
    }
    if (d.cylinder) {
      const g = new THREE.Group();
      const disc = new THREE.Mesh(
        new THREE.CircleGeometry(d.cylinder.r, 96),
        new THREE.MeshBasicMaterial({ color: "#2B2D31" }),
      );
      const pts = Array.from({ length: 97 }, (_, i) => {
        const a = (i / 96) * Math.PI * 2;
        return new THREE.Vector3(Math.cos(a) * d.cylinder!.r, Math.sin(a) * d.cylinder!.r, 0);
      });
      const ring = new THREE.LineLoop(
        new THREE.BufferGeometry().setFromPoints(pts),
        new THREE.LineBasicMaterial({ color: "#8A8D93" }),
      );
      g.add(disc, ring);
      g.position.set(d.cylinder.cx - d.sizeX / 2, d.cylinder.cy - d.sizeY / 2, 0.1);
      this.scene.add(g);
      this.obstacle = g;
    }
    this.fitCamera();
    this.dirty = true;
  }

  /** Масштаб шкали: значення поля, що відповідає t=1 (за замовчуванням 1.5 U_in). */
  setScale(uInlet: number, maxRatio = 1.5): void {
    this.material.uniforms["uInvScale"]!.value = uInlet > 0 ? 1 / uInlet : 1;
    this.material.uniforms["uMax"]!.value = maxRatio;
    this.dirty = true;
  }

  /** `data` — interleaved (ux,uy) f32, w*h*2. Текстура виділяється лише при зміні розмірів. */
  updateField(width: number, height: number, data: Float32Array): void {
    if (!this.texture || this.texture.image.width !== width || this.texture.image.height !== height) {
      this.texture?.dispose();
      this.texData = new Float32Array(width * height * 2);
      const t = new THREE.DataTexture(this.texData, width, height, THREE.RGFormat, THREE.FloatType);
      const linear = this.renderer.extensions.has("OES_texture_float_linear");
      t.minFilter = t.magFilter = linear ? THREE.LinearFilter : THREE.NearestFilter;
      t.generateMipmaps = false;
      this.texture = t;
      this.material.uniforms["uField"]!.value = t;
    }
    this.texData!.set(data);
    this.texture.needsUpdate = true;
    this.dirty = true;
  }

  private updateFrustum(): void {
    const w = this.container.clientWidth || 1;
    const h = this.container.clientHeight || 1;
    this.camera.left = -w / 2;
    this.camera.right = w / 2;
    this.camera.top = h / 2;
    this.camera.bottom = -h / 2;
    this.camera.updateProjectionMatrix();
  }

  private fitCamera(): void {
    this.updateFrustum();
    const w = this.container.clientWidth || 1;
    const h = this.container.clientHeight || 1;
    this.camera.zoom = Math.min(w / this.domain.sizeX, h / this.domain.sizeY) * 0.95;
    this.camera.position.set(0, 0, 5);
    this.controls.target.set(0, 0, 0);
    this.camera.updateProjectionMatrix();
    this.fitted = (this.container.clientWidth || 0) > 0;
  }

  private resize(): void {
    const w = this.container.clientWidth;
    const h = this.container.clientHeight;
    if (w === 0 || h === 0) return;
    this.renderer.setSize(w, h);
    if (this.fitted) this.updateFrustum();
    else this.fitCamera();
    this.dirty = true;
  }

  dispose(): void {
    this.disposed = true;
    cancelAnimationFrame(this.raf);
    this.resizeObs.disconnect();
    this.controls.dispose();
    this.texture?.dispose();
    this.lut.dispose();
    this.material.dispose();
    this.plane.geometry.dispose();
    this.setDomain({ sizeX: this.domain.sizeX, sizeY: this.domain.sizeY });
    this.renderer.dispose();
    this.renderer.domElement.remove();
  }
}
