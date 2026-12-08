// Генерує приклади геометрії (бінарний STL, Y-up: x — потік, y — вертикаль, z — розмах) у apps/web/public/examples.
// Запуск: node scripts/gen-examples.mjs
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const out = resolve(dirname(fileURLToPath(import.meta.url)), "../apps/web/public/examples");
mkdirSync(out, { recursive: true });

/** Екструзія опуклого (зіркоподібного) контуру CCW у площині xy вздовж z; кришки віялом із центроїда. */
function extrude(poly, z0, z1) {
  const tris = [];
  const n = poly.length;
  const cx = poly.reduce((s, p) => s + p[0], 0) / n;
  const cy = poly.reduce((s, p) => s + p[1], 0) / n;
  for (let i = 0; i < n; i++) {
    const [xa, ya] = poly[i];
    const [xb, yb] = poly[(i + 1) % n];
    tris.push([[xa, ya, z0], [xb, yb, z0], [xb, yb, z1]], [[xa, ya, z0], [xb, yb, z1], [xa, ya, z1]]);
    tris.push([[cx, cy, z1], [xa, ya, z1], [xb, yb, z1]]); // +z
    tris.push([[cx, cy, z0], [xb, yb, z0], [xa, ya, z0]]); // -z
  }
  return tris;
}

function writeStl(name, tris) {
  const buf = Buffer.alloc(84 + tris.length * 50);
  buf.write(`AeroTunnel example ${name}`, 0, "ascii");
  buf.writeUInt32LE(tris.length, 80);
  let o = 84;
  for (const [a, b, c] of tris) {
    const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    const v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
    const nrm = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
    const l = Math.hypot(...nrm) || 1;
    for (const x of nrm) { buf.writeFloatLE(x / l, o); o += 4; }
    for (const p of [a, b, c]) for (const x of p) { buf.writeFloatLE(x, o); o += 4; }
    buf.writeUInt16LE(0, o); o += 2;
  }
  writeFileSync(resolve(out, `${name}.stl`), buf);
  console.log(`${name}.stl: ${tris.length} трикутників, ${buf.length} Б`);
}

// NACA 0012 (замкнена задня кромка), хорда 1, розмах 1.5
{
  const N = 40;
  const t = 0.12;
  const yt = (x) => 5 * t * (0.2969 * Math.sqrt(x) - 0.126 * x - 0.3516 * x * x + 0.2843 * x ** 3 - 0.1036 * x ** 4);
  const xs = Array.from({ length: N + 1 }, (_, i) => 0.5 * (1 - Math.cos((Math.PI * i) / N))); // 0..1, згущення до кромок
  const upper = xs.map((x) => [x, yt(x)]).reverse(); // TE -> LE
  const lower = xs.slice(1, -1).map((x) => [x, -yt(x)]); // LE -> TE (без дублів кромок)
  writeStl("naca0012", extrude([...upper, ...lower], 0, 1.5));
}

// Ahmed body 25° (мм): L 1044, W 389, H 288, радіус носа 100, задній скіс 222 мм
{
  const L = 1044, H = 288, R = 100, slantLen = 222, slantDeg = 25;
  const arc = (cx, cy, a0, a1, n = 10) =>
    Array.from({ length: n + 1 }, (_, i) => {
      const a = ((a0 + ((a1 - a0) * i) / n) * Math.PI) / 180;
      return [cx + R * Math.cos(a), cy + R * Math.sin(a)];
    });
  const rearTop = H - slantLen * Math.tan((slantDeg * Math.PI) / 180);
  const poly = [
    [R, 0], [L, 0], [L, rearTop], [L - slantLen, H],
    ...arc(R, H - R, 90, 180).slice(0),   // верхній передній радіус
    ...arc(R, R, 180, 270).slice(0, -1),  // нижній передній радіус (кінцева точка = початок контуру)
  ];
  writeStl("ahmed", extrude(poly, 0, 389));
}
