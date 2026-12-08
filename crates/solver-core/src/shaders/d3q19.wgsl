// LBM D3Q19: злитий pull stream (функція collide_stream генерується з lattice.rs, розгорнута) + collide (TRT/BGK) з ГУ, редукція сил, макрополя,
// зрізи та трасери. Таблиці CX/CY/CZ/OPP/MIRY/MIRZ/W додаються з lattice.rs.
//
// Лейаут: SoA, f[q * n_cells + cell], cell = x + nx * (y + ny * z).
// Збережені значення — ПІСЛЯ зіткнення (post-collision).
// Одиниці: решіткові (dx = dt = 1, rho0 = 1, cs^2 = 1/3).

struct Params {
    nx: u32, ny: u32, nz: u32, n_cells: u32,
    row_stride: u32,   // потоків у одному ряду dispatch (64 * 65535)
    n_partials: u32,   // кількість workgroup-ів редукції
    y_mode: u32,       // стінки y: 0 periodic, 1 free-slip, 2 no-slip, 3 freestream
    z_mode: u32,       // стінки z (незалежно від y_mode)
    omega_p: f32, omega_m: f32,
    ux: f32, uy: f32,  // вектор швидкості набігаючого потоку (вже повернутий на alpha, beta)
    uz: f32,
    speed: f32,        // |u_in|
    cp_scale: f32,     // 2 / (3 U^2): Cp = (rho - 1) * cp_scale
    stride: u32,       // зниження роздільності зрізу
    slice_axis: u32,   // 0 xy, 1 xz, 2 yz
    slice_index: u32,
    slice_field: u32,  // 0 |u|, 1 ux, 2 uy, 3 uz, 4 cp, 5 |omega|, 6 omega_n (знакова, проєкція на нормаль зрізу)
    slice_format: u32, // 0 f32, 1 f16 (по два значення у слові)
    out_w: u32, out_h: u32,
    out_total: u32,    // out_w * out_h
    out_words: u32,    // слів у slice_out
    n_particles: u32,
    rng_seed: u32,
    particle_dt: f32,  // кроків решітки за один виклик адвекції
    max_age: f32,      // 0 = без обмеження віку
    risk_u2: f32,      // (7 nu)^2: поріг |u|^2 для Re_cell > 7
    pad1: u32, pad2: u32, pad3: u32,
}

@group(0) @binding(0) var<uniform> p: Params;
@group(0) @binding(1) var<storage, read> f_in: array<f32>;
@group(0) @binding(2) var<storage, read_write> f_out: array<f32>;
@group(0) @binding(3) var<storage, read> mask: array<u32>;          // 1 байт на комірку
@group(0) @binding(4) var<storage, read_write> partials: array<vec4<f32>>;
@group(0) @binding(5) var<storage, read_write> stats_out: array<vec4<f32>>;
@group(0) @binding(6) var<storage, read_write> slice_out: array<u32>;
@group(0) @binding(7) var tex_vel: texture_storage_3d<rgba16float, write>;
@group(0) @binding(8) var tex_vort: texture_storage_3d<rgba16float, write>;
@group(0) @binding(9) var tex_rho: texture_storage_3d<r32float, write>;
@group(0) @binding(10) var<storage, read_write> particles: array<vec4<f32>>;

fn linear_id(gid: vec3<u32>) -> u32 {
    return gid.x + gid.y * p.row_stride;
}

fn solid(id: u32) -> bool {
    return ((mask[id >> 2u] >> ((id & 3u) * 8u)) & 0xffu) != 0u;
}

fn cell_id(x: u32, y: u32, z: u32) -> u32 {
    return x + p.nx * (y + p.ny * z);
}

fn is_nonfinite(v: f32) -> bool {
    return (bitcast<u32>(v) & 0x7f800000u) == 0x7f800000u;
}

fn u_in() -> vec3<f32> {
    return vec3<f32>(p.ux, p.uy, p.uz);
}

fn feq(i: u32, rho: f32, u: vec3<f32>) -> f32 {
    let cu = f32(CX[i]) * u.x + f32(CY[i]) * u.y + f32(CZ[i]) * u.z;
    let usq = dot(u, u);
    return W[i] * rho * (1.0 + 3.0 * cu + 4.5 * cu * cu - 1.5 * usq);
}

// ---------------------------------------------------------------- init
@compute @workgroup_size(64)
fn init(@builtin(global_invocation_id) gid: vec3<u32>) {
    let id = linear_id(gid);
    if (id >= p.n_cells) { return; }
    let u = u_in();
    for (var i = 0u; i < 19u; i++) {
        f_out[i * p.n_cells + id] = feq(i, 1.0, u);
    }
}

// ---------------------------------------------------------------- step
@compute @workgroup_size(64)
fn step(@builtin(global_invocation_id) gid: vec3<u32>) {
    let id = linear_id(gid);
    let n = p.n_cells;
    if (id >= n) { return; }
    if (solid(id)) { return; }

    let nx = i32(p.nx);
    let x = i32(id % p.nx);
    let y = i32((id / p.nx) % p.ny);
    let z = i32(id / (p.nx * p.ny));

    // Вхід: задана швидкість (вектор), густина екстраполюється з колонки x = 1.
    if (x == 0) {
        var rho = 0.0;
        for (var i = 0u; i < 19u; i++) { rho += f_in[i * n + id + 1u]; }
        let u = u_in();
        for (var i = 0u; i < 19u; i++) { f_out[i * n + id] = feq(i, rho, u); }
        return;
    }
    // Вихід: zero-gradient.
    if (x == nx - 1) {
        for (var i = 0u; i < 19u; i++) { f_out[i * n + id] = f_in[i * n + id - 1u]; }
        return;
    }
    collide_stream(id, x, y, z);
}

// Pull однієї популяції `i` (усі аргументи, крім координат, — константи часу компіляції).
// Стінки y/z: 0 periodic, 1 free-slip (дзеркало), 2 no-slip (bounce-back),
// 3 freestream (рівновага при rho = 1, тангенціальна швидкість = U_inf, нормальна = локальна).
fn pull(i: u32, w: f32, cx: i32, cy: i32, cz: i32, opp: u32, my: u32, mz: u32, myz: u32,
        id: u32, x: i32, y: i32, z: i32, u_c: vec3<f32>) -> f32 {
    let n = p.n_cells;
    var sy = y - cy;
    var sz = z - cz;
    var mir_y = false;
    var mir_z = false;
    var bounce = false;
    var far_y = false;
    var far_z = false;
    var out_y = 0.0; // знак зовнішньої нормалі межі, що перетинається
    var out_z = 0.0;
    if (sy < 0 || sy >= i32(p.ny)) {
        if (p.y_mode == 0u) { sy = (sy + i32(p.ny)) % i32(p.ny); }
        else if (p.y_mode == 1u) { mir_y = true; }
        else if (p.y_mode == 2u) { bounce = true; }
        else { far_y = true; out_y = select(1.0, -1.0, sy < 0); }
    }
    if (sz < 0 || sz >= i32(p.nz)) {
        if (p.z_mode == 0u) { sz = (sz + i32(p.nz)) % i32(p.nz); }
        else if (p.z_mode == 1u) { mir_z = true; }
        else if (p.z_mode == 2u) { bounce = true; }
        else { far_z = true; out_z = select(1.0, -1.0, sz < 0); }
    }
    if (far_y || far_z) {
        // Тангенціальні компоненти = U_inf. Нормальна: при ВИТІКАННІ (u·n > 0) — локальна
        // (екстраполяція), при ВТІКАННІ — з U_inf (інакше позитивний зворотний зв'язок
        // «струмінь втікання» нестійкий).
        var u = u_in();
        if (far_y && out_y * u_c.y > 0.0) { u.y = u_c.y; }
        if (far_z && out_z * u_c.z > 0.0) { u.z = u_c.z; }
        let cu = f32(cx) * u.x + f32(cy) * u.y + f32(cz) * u.z;
        return w * (1.0 + 3.0 * cu + 4.5 * cu * cu - 1.5 * dot(u, u));
    }
    if (bounce) { return f_in[opp * n + id]; }
    if (mir_y && mir_z) { return f_in[myz * n + id]; }
    if (mir_y) { return f_in[my * n + id]; }
    if (mir_z) { return f_in[mz * n + id]; }
    let sid = cell_id(u32(x - cx), u32(sy), u32(sz));
    if (solid(sid)) { return f_in[opp * n + id]; }
    return f_in[i * n + sid];
}

// TRT-релаксація пари протилежних популяцій (a = f_i, b = f_{i+1}); при omega_m == omega_p — BGK.
fn trt_pair(a: f32, b: f32, w: f32, c: vec3<f32>, rho: f32, u: vec3<f32>, usq: f32) -> vec2<f32> {
    let cu = dot(c, u);
    let ep = w * rho * (1.0 + 4.5 * cu * cu - 1.5 * usq);
    let em = w * rho * 3.0 * cu;
    let fp = 0.5 * (a + b);
    let fm = 0.5 * (a - b);
    let dp = p.omega_p * (fp - ep);
    let dm = p.omega_m * (fm - em);
    return vec2<f32>(a - dp - dm, b - dp + dm);
}

// ------------------------------------------- редукція (сили, діагностика, маса)
// partials[2*wg]   = (Fx, Fy, Fz, кількість комірок з Re_cell > 7)
// partials[2*wg+1] = (nonfinite, unstable, sum(rho-1), fluid_count)
var<workgroup> sha: array<vec4<f32>, 64>;
var<workgroup> shb: array<vec4<f32>, 64>;

fn reduce_write(lid: u32, wid: vec3<u32>, a: vec4<f32>, b: vec4<f32>) {
    sha[lid] = a;
    shb[lid] = b;
    workgroupBarrier();
    for (var s = 32u; s > 0u; s = s >> 1u) {
        if (lid < s) {
            sha[lid] = sha[lid] + sha[lid + s];
            shb[lid] = shb[lid] + shb[lid + s];
        }
        workgroupBarrier();
    }
    // Останній ряд dispatch може містити зайві workgroup-и: поза n_partials не пишемо.
    let pidx = wid.x + wid.y * 65535u;
    if (lid == 0u && pidx < p.n_partials) {
        partials[2u * pidx] = sha[0];
        partials[2u * pidx + 1u] = shb[0];
    }
}

// Momentum exchange: для рідкої комірки та напрямку i, що веде у тверду комірку,
// сила на тіло = 2 * f*_i * c_i (f* — post-collision).
@compute @workgroup_size(64)
fn force_partials(
    @builtin(global_invocation_id) gid: vec3<u32>,
    @builtin(local_invocation_index) lid: u32,
    @builtin(workgroup_id) wid: vec3<u32>,
) {
    let id = linear_id(gid);
    let n = p.n_cells;
    var a = vec4<f32>(0.0);
    var b = vec4<f32>(0.0);
    if (id < n && !solid(id)) {
        let nx = i32(p.nx);
        let ny = i32(p.ny);
        let nz = i32(p.nz);
        let x = i32(id % p.nx);
        let y = i32((id / p.nx) % p.ny);
        let z = i32(id / (p.nx * p.ny));
        var rho = 0.0;
        var m = vec3<f32>(0.0);
        var F = vec3<f32>(0.0);
        for (var i = 0u; i < 19u; i++) {
            let fi = f_in[i * n + id];
            let c = vec3<f32>(f32(CX[i]), f32(CY[i]), f32(CZ[i]));
            rho += fi;
            m += fi * c;
            if (i == 0u) { continue; }
            let tx = x + CX[i];
            var ty = y + CY[i];
            var tz = z + CZ[i];
            if (tx < 0 || tx >= nx) { continue; }
            if (ty < 0 || ty >= ny) {
                if (p.y_mode == 0u) { ty = (ty + ny) % ny; } else { continue; }
            }
            if (tz < 0 || tz >= nz) {
                if (p.z_mode == 0u) { tz = (tz + nz) % nz; } else { continue; }
            }
            if (solid(cell_id(u32(tx), u32(ty), u32(tz)))) {
                F += 2.0 * fi * c;
            }
        }
        var bad_nf = 0.0;
        var bad_unstable = 0.0;
        var risk = 0.0;
        if (is_nonfinite(rho) || is_nonfinite(m.x) || is_nonfinite(m.y) || is_nonfinite(m.z)) {
            bad_nf = 1.0;
            F = vec3<f32>(0.0);
            rho = 1.0;
        } else {
            let u = m / rho;
            if (rho < 0.1 || rho > 10.0 || dot(u, u) > 0.33) { bad_unstable = 1.0; }
            if (dot(u, u) > p.risk_u2) { risk = 1.0; }
        }
        a = vec4<f32>(F, risk);
        b = vec4<f32>(bad_nf, bad_unstable, rho - 1.0, 1.0);
    }
    reduce_write(lid, wid, a, b);
}

// Діагностика маси: (0, 0, sum(rho-1), fluid_count).
@compute @workgroup_size(64)
fn mass_partials(
    @builtin(global_invocation_id) gid: vec3<u32>,
    @builtin(local_invocation_index) lid: u32,
    @builtin(workgroup_id) wid: vec3<u32>,
) {
    let id = linear_id(gid);
    let n = p.n_cells;
    var b = vec4<f32>(0.0);
    if (id < n && !solid(id)) {
        var rho = 0.0;
        for (var i = 0u; i < 19u; i++) { rho += f_in[i * n + id]; }
        b = vec4<f32>(0.0, 0.0, rho - 1.0, 1.0);
    }
    reduce_write(lid, wid, vec4<f32>(0.0), b);
}

var<workgroup> fa: array<vec4<f32>, 256>;
var<workgroup> fb: array<vec4<f32>, 256>;

@compute @workgroup_size(256)
fn force_final(@builtin(local_invocation_index) lid: u32) {
    var a = vec4<f32>(0.0);
    var b = vec4<f32>(0.0);
    for (var i = lid; i < p.n_partials; i += 256u) {
        a += partials[2u * i];
        b += partials[2u * i + 1u];
    }
    fa[lid] = a;
    fb[lid] = b;
    workgroupBarrier();
    for (var s = 128u; s > 0u; s = s >> 1u) {
        if (lid < s) {
            fa[lid] = fa[lid] + fa[lid + s];
            fb[lid] = fb[lid] + fb[lid + s];
        }
        workgroupBarrier();
    }
    if (lid == 0u) {
        stats_out[0] = fa[0];
        stats_out[1] = fb[0];
    }
}

// ------------------------------------------------------------ макрополя
// (ux, uy, uz, rho); тверді комірки: u = 0, rho = 1.
fn macro_at(x: u32, y: u32, z: u32) -> vec4<f32> {
    let id = cell_id(x, y, z);
    if (solid(id)) { return vec4<f32>(0.0, 0.0, 0.0, 1.0); }
    let n = p.n_cells;
    var rho = 0.0;
    var m = vec3<f32>(0.0);
    for (var i = 0u; i < 19u; i++) {
        let fi = f_in[i * n + id];
        rho += fi;
        m += fi * vec3<f32>(f32(CX[i]), f32(CY[i]), f32(CZ[i]));
    }
    return vec4<f32>(m / rho, rho);
}

// Вектор завихреності (центральні різниці; біля меж — односторонні).
fn vorticity(x: u32, y: u32, z: u32) -> vec3<f32> {
    let xm = select(x - 1u, x, x == 0u);
    let xp = select(x + 1u, x, x + 1u >= p.nx);
    let ym = select(y - 1u, y, y == 0u);
    let yp = select(y + 1u, y, y + 1u >= p.ny);
    let zm = select(z - 1u, z, z == 0u);
    let zp = select(z + 1u, z, z + 1u >= p.nz);
    let dux = (macro_at(xp, y, z).xyz - macro_at(xm, y, z).xyz) / f32(xp - xm);
    let duy = (macro_at(x, yp, z).xyz - macro_at(x, ym, z).xyz) / f32(yp - ym);
    let duz = (macro_at(x, y, zp).xyz - macro_at(x, y, zm).xyz) / f32(zp - zm);
    return vec3<f32>(duy.z - duz.y, duz.x - dux.z, dux.y - duy.x);
}

@compute @workgroup_size(4, 4, 4)
fn macro_fields(@builtin(global_invocation_id) g: vec3<u32>) {
    if (g.x >= p.nx || g.y >= p.ny || g.z >= p.nz) { return; }
    let id = cell_id(g.x, g.y, g.z);
    let is_solid = solid(id);
    let m = macro_at(g.x, g.y, g.z);
    var w = vec3<f32>(0.0);
    if (!is_solid) { w = vorticity(g.x, g.y, g.z); }
    textureStore(tex_vel, g, vec4<f32>(m.xyz, select(0.0, 1.0, is_solid)));
    textureStore(tex_vort, g, vec4<f32>(w, length(w)));
    textureStore(tex_rho, g, vec4<f32>(m.w, 0.0, 0.0, 0.0));
}

// ------------------------------------------------------------- зрізи
fn field_value(x: u32, y: u32, z: u32) -> f32 {
    let f = p.slice_field;
    if (f == 5u) { return length(vorticity(x, y, z)); }
    if (f == 6u) {
        // xy -> ωz, xz -> ωy, yz -> ωx
        let w = vorticity(x, y, z);
        if (p.slice_axis == 0u) { return w.z; }
        if (p.slice_axis == 1u) { return w.y; }
        return w.x;
    }
    let m = macro_at(x, y, z);
    if (f == 0u) { return length(m.xyz); }
    if (f == 1u) { return m.x; }
    if (f == 2u) { return m.y; }
    if (f == 3u) { return m.z; }
    return (m.w - 1.0) * p.cp_scale;
}

// Значення вихідного пікселя `o`: середнє по блоку stride x stride рідких комірок
// у площині зрізу; тверді комірки не враховуються (блок без рідини -> 0).
fn slice_value(o: u32) -> f32 {
    let ox = o % p.out_w;
    let oy = o / p.out_w;
    var sum = 0.0;
    var cnt = 0.0;
    for (var db = 0u; db < p.stride; db++) {
        for (var da = 0u; da < p.stride; da++) {
            let a = ox * p.stride + da;
            let b = oy * p.stride + db;
            var x = 0u; var y = 0u; var z = 0u;
            var inb = false;
            if (p.slice_axis == 0u) { inb = a < p.nx && b < p.ny; x = a; y = b; z = p.slice_index; }
            else if (p.slice_axis == 1u) { inb = a < p.nx && b < p.nz; x = a; z = b; y = p.slice_index; }
            else { inb = a < p.ny && b < p.nz; y = a; z = b; x = p.slice_index; }
            if (!inb) { continue; }
            if (solid(cell_id(x, y, z))) { continue; }
            sum += field_value(x, y, z);
            cnt += 1.0;
        }
    }
    return select(0.0, sum / cnt, cnt > 0.0);
}

@compute @workgroup_size(64)
fn slice_pack(@builtin(global_invocation_id) gid: vec3<u32>) {
    let w = linear_id(gid);
    if (w >= p.out_words) { return; }
    if (p.slice_format == 0u) {
        slice_out[w] = bitcast<u32>(slice_value(w));
    } else {
        let a = 2u * w;
        let b = a + 1u;
        var va = 0.0;
        var vb = 0.0;
        if (a < p.out_total) { va = slice_value(a); }
        if (b < p.out_total) { vb = slice_value(b); }
        let v = clamp(vec2<f32>(va, vb), vec2<f32>(-65504.0), vec2<f32>(65504.0));
        slice_out[w] = pack2x16float(v);
    }
}

// ------------------------------------------------------------- частинки
fn hash(x: u32) -> u32 {
    let s = x * 747796405u + 2891336453u;
    let w = ((s >> ((s >> 28u) + 4u)) ^ s) * 277803737u;
    return (w >> 22u) ^ w;
}

fn rand01(h: u32) -> f32 {
    return f32(h >> 8u) * (1.0 / 16777216.0);
}

fn dims_f() -> vec3<f32> {
    return vec3<f32>(f32(p.nx), f32(p.ny), f32(p.nz));
}

// Трилінійна інтерполяція швидкості; центри комірок у (i + 0.5).
fn sample_u(pos: vec3<f32>) -> vec3<f32> {
    let dims = dims_f();
    let q = clamp(pos - vec3<f32>(0.5), vec3<f32>(-1.0), dims);
    let b = floor(q);
    let fr = q - b;
    let i0 = vec3<i32>(b);
    let hi = vec3<i32>(i32(p.nx) - 1, i32(p.ny) - 1, i32(p.nz) - 1);
    var acc = vec3<f32>(0.0);
    for (var c = 0u; c < 8u; c++) {
        let d = vec3<i32>(i32(c & 1u), i32((c >> 1u) & 1u), i32((c >> 2u) & 1u));
        let ci = clamp(i0 + d, vec3<i32>(0), hi);
        let wx = select(1.0 - fr.x, fr.x, d.x == 1);
        let wy = select(1.0 - fr.y, fr.y, d.y == 1);
        let wz = select(1.0 - fr.z, fr.z, d.z == 1);
        acc += wx * wy * wz * macro_at(u32(ci.x), u32(ci.y), u32(ci.z)).xyz;
    }
    return acc;
}

fn spawn_inlet(id: u32) -> vec3<f32> {
    let h1 = hash(id * 3u + p.rng_seed * 2654435761u);
    let h2 = hash(h1 + 0x9e3779b9u);
    let h3 = hash(h2 + 0x85ebca6bu);
    return vec3<f32>(
        0.5 + rand01(h1),
        0.5 + rand01(h2) * (f32(p.ny) - 1.0),
        0.5 + rand01(h3) * (f32(p.nz) - 1.0),
    );
}

@compute @workgroup_size(64)
fn particles_init(@builtin(global_invocation_id) gid: vec3<u32>) {
    let id = linear_id(gid);
    if (id >= p.n_particles) { return; }
    let h1 = hash(id * 3u + p.rng_seed * 2654435761u + 17u);
    let h2 = hash(h1 + 0x9e3779b9u);
    let h3 = hash(h2 + 0x85ebca6bu);
    let dims = dims_f();
    let pos = vec3<f32>(
        0.5 + rand01(h1) * (dims.x - 2.0),
        0.5 + rand01(h2) * (dims.y - 1.0),
        0.5 + rand01(h3) * (dims.z - 1.0),
    );
    particles[id] = vec4<f32>(pos, 0.0);
}

fn bad3(v: vec3<f32>) -> bool {
    return is_nonfinite(v.x) || is_nonfinite(v.y) || is_nonfinite(v.z);
}

// RK2 (середня точка): x' = x + dt * u(x + 0.5 dt u(x)).
@compute @workgroup_size(64)
fn particles_advect(@builtin(global_invocation_id) gid: vec3<u32>) {
    let id = linear_id(gid);
    if (id >= p.n_particles) { return; }
    let q = particles[id];
    let dims = dims_f();
    var pos = q.xyz;
    var age = q.w;
    var respawn = bad3(pos);
    if (!respawn) {
        let dt = p.particle_dt;
        let v1 = sample_u(pos);
        let mid = clamp(pos + 0.5 * dt * v1, vec3<f32>(0.0), dims - vec3<f32>(1e-3));
        let v2 = sample_u(mid);
        pos = pos + dt * v2;
        age += dt;
        if (bad3(pos)) {
            respawn = true;
        } else if (pos.x >= dims.x - 1.0 || pos.x < 0.0 || pos.y < 0.0 || pos.y >= dims.y
                   || pos.z < 0.0 || pos.z >= dims.z) {
            respawn = true;
        } else if (solid(cell_id(u32(pos.x), u32(pos.y), u32(pos.z)))) {
            respawn = true;
        } else if (p.max_age > 0.0 && age > p.max_age) {
            respawn = true;
        }
    }
    if (respawn) {
        pos = spawn_inlet(id);
        age = 0.0;
    }
    particles[id] = vec4<f32>(pos, age);
}
