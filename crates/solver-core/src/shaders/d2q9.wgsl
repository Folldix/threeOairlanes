// LBM D2Q9: злитий pull stream + collide (TRT/BGK), bounce-back, inlet/outlet,
// periodic/free-slip по y, редукція сил (momentum exchange), діагностика та зріз.
//
// Лейаут розподільних функцій: SoA, f[q * n_cells + cell], cell = x + nx * y.
// Збережені значення — ПІСЛЯ зіткнення (post-collision).
// Одиниці: решіткові (dx = dt = 1, rho0 = 1).

struct Params {
    nx: u32,
    ny: u32,
    nz: u32,
    n_cells: u32,
    row_stride: u32,   // кількість потоків у одному ряду dispatch (64 * 65535)
    n_partials: u32,
    y_mode: u32,       // 0 = periodic, 1 = free-slip
    slice_z: u32,
    omega_p: f32,
    omega_m: f32,
    u_in: f32,
    stride: u32,       // крок зменшення роздільної здатності зрізу
    out_nx: u32,
    out_ny: u32,
    pad0: u32,
    pad1: u32,
}

@group(0) @binding(0) var<uniform> p: Params;
@group(0) @binding(1) var<storage, read> f_in: array<f32>;
@group(0) @binding(2) var<storage, read_write> f_out: array<f32>;
@group(0) @binding(3) var<storage, read> mask: array<u32>;
@group(0) @binding(4) var<storage, read_write> partials: array<vec4<f32>>;
@group(0) @binding(5) var<storage, read_write> stats_out: array<vec4<f32>>;
@group(0) @binding(6) var<storage, read_write> slice_out: array<f32>;

var<private> CX: array<i32, 9> = array<i32, 9>(0, 1, 0, -1, 0, 1, -1, -1, 1);
var<private> CY: array<i32, 9> = array<i32, 9>(0, 0, 1, 0, -1, 1, 1, -1, -1);
var<private> OPP: array<u32, 9> = array<u32, 9>(0u, 3u, 4u, 1u, 2u, 7u, 8u, 5u, 6u);
var<private> MIRY: array<u32, 9> = array<u32, 9>(0u, 1u, 4u, 3u, 2u, 8u, 7u, 6u, 5u);
var<private> W: array<f32, 9> = array<f32, 9>(
    0.44444444, 0.11111111, 0.11111111, 0.11111111, 0.11111111,
    0.02777778, 0.02777778, 0.02777778, 0.02777778);

fn feq(i: u32, rho: f32, ux: f32, uy: f32) -> f32 {
    let cu = f32(CX[i]) * ux + f32(CY[i]) * uy;
    let usq = ux * ux + uy * uy;
    return W[i] * rho * (1.0 + 3.0 * cu + 4.5 * cu * cu - 1.5 * usq);
}

fn linear_id(gid: vec3<u32>) -> u32 {
    return gid.x + gid.y * p.row_stride;
}

fn is_nonfinite(v: f32) -> bool {
    // Перевірка за бітами: стійка до оптимізацій "fast-math".
    return (bitcast<u32>(v) & 0x7f800000u) == 0x7f800000u;
}

// ---------------------------------------------------------------- init
@compute @workgroup_size(64)
fn init(@builtin(global_invocation_id) gid: vec3<u32>) {
    let id = linear_id(gid);
    if (id >= p.n_cells) { return; }
    for (var i = 0u; i < 9u; i++) {
        f_out[i * p.n_cells + id] = feq(i, 1.0, p.u_in, 0.0);
    }
}

// ---------------------------------------------------------------- step
@compute @workgroup_size(64)
fn step(@builtin(global_invocation_id) gid: vec3<u32>) {
    let id = linear_id(gid);
    let n = p.n_cells;
    if (id >= n) { return; }
    if (mask[id] != 0u) { return; }

    let nx = i32(p.nx);
    let ny = i32(p.ny);
    let x = i32(id % p.nx);
    let y = i32((id / p.nx) % p.ny);

    // Вхід: задана швидкість, густина екстраполюється з сусідньої колонки.
    if (x == 0) {
        var rho = 0.0;
        for (var i = 0u; i < 9u; i++) { rho += f_in[i * n + id + 1u]; }
        for (var i = 0u; i < 9u; i++) { f_out[i * n + id] = feq(i, rho, p.u_in, 0.0); }
        return;
    }
    // Вихід: zero-gradient.
    if (x == nx - 1) {
        for (var i = 0u; i < 9u; i++) { f_out[i * n + id] = f_in[i * n + id - 1u]; }
        return;
    }

    // Pull-streaming + bounce-back + free-slip.
    var f: array<f32, 9>;
    for (var i = 0u; i < 9u; i++) {
        let sx = x - CX[i];
        var sy = y - CY[i];
        if (sy < 0 || sy >= ny) {
            if (p.y_mode == 0u) {
                sy = (sy + ny) % ny;
            } else {
                f[i] = f_in[MIRY[i] * n + id];
                continue;
            }
        }
        let sid = u32(sx) + p.nx * u32(sy);
        if (mask[sid] != 0u) {
            f[i] = f_in[OPP[i] * n + id];
        } else {
            f[i] = f_in[i * n + sid];
        }
    }

    // Макроскопічні величини.
    var rho = 0.0;
    var mx = 0.0;
    var my = 0.0;
    for (var i = 0u; i < 9u; i++) {
        rho += f[i];
        mx += f[i] * f32(CX[i]);
        my += f[i] * f32(CY[i]);
    }
    let inv = 1.0 / rho;
    let ux = mx * inv;
    let uy = my * inv;

    // TRT (при omega_m == omega_p вироджується у BGK).
    for (var i = 0u; i < 9u; i++) {
        let j = OPP[i];
        let fp = 0.5 * (f[i] + f[j]);
        let fm = 0.5 * (f[i] - f[j]);
        let ei = feq(i, rho, ux, uy);
        let ej = feq(j, rho, ux, uy);
        let ep = 0.5 * (ei + ej);
        let em = 0.5 * (ei - ej);
        f_out[i * n + id] = f[i] - p.omega_p * (fp - ep) - p.omega_m * (fm - em);
    }
}

// ------------------------------------------- редукція сил + діагностика
// Momentum exchange: для рідкої комірки та напрямку i, що веде у тверду
// комірку, сила на тіло = 2 * f*_i * c_i (f* — post-collision).
var<workgroup> sh: array<vec4<f32>, 64>;

@compute @workgroup_size(64)
fn force_partials(
    @builtin(global_invocation_id) gid: vec3<u32>,
    @builtin(local_invocation_index) lid: u32,
    @builtin(workgroup_id) wid: vec3<u32>,
) {
    let id = linear_id(gid);
    let n = p.n_cells;
    var acc = vec4<f32>(0.0);
    if (id < n && mask[id] == 0u) {
        let nx = i32(p.nx);
        let ny = i32(p.ny);
        let x = i32(id % p.nx);
        let y = i32((id / p.nx) % p.ny);
        var rho = 0.0;
        var mx = 0.0;
        var my = 0.0;
        var fx = 0.0;
        var fy = 0.0;
        for (var i = 0u; i < 9u; i++) {
            let fi = f_in[i * n + id];
            rho += fi;
            mx += fi * f32(CX[i]);
            my += fi * f32(CY[i]);
            if (i == 0u) { continue; }
            let tx = x + CX[i];
            var ty = y + CY[i];
            if (tx < 0 || tx >= nx) { continue; }
            if (ty < 0 || ty >= ny) {
                if (p.y_mode == 0u) { ty = (ty + ny) % ny; } else { continue; }
            }
            if (mask[u32(tx) + p.nx * u32(ty)] != 0u) {
                fx += 2.0 * fi * f32(CX[i]);
                fy += 2.0 * fi * f32(CY[i]);
            }
        }
        var bad_nf = 0.0;
        var bad_unstable = 0.0;
        if (is_nonfinite(rho) || is_nonfinite(mx) || is_nonfinite(my)) {
            bad_nf = 1.0;
        } else {
            let ux = mx / rho;
            let uy = my / rho;
            if (rho < 0.1 || rho > 10.0 || ux * ux + uy * uy > 0.33) { bad_unstable = 1.0; }
        }
        if (bad_nf > 0.0) { fx = 0.0; fy = 0.0; }
        acc = vec4<f32>(fx, fy, bad_nf, bad_unstable);
    }
    sh[lid] = acc;
    workgroupBarrier();
    for (var s = 32u; s > 0u; s = s >> 1u) {
        if (lid < s) { sh[lid] = sh[lid] + sh[lid + s]; }
        workgroupBarrier();
    }
    // Останній ряд dispatch може містити зайві workgroup-и: індекс поза partials
    // не записуємо (захист від запису за межі на великих сітках).
    let pidx = wid.x + wid.y * 65535u;
    if (lid == 0u && pidx < p.n_partials) {
        partials[pidx] = sh[0];
    }
}

var<workgroup> sh2: array<vec4<f32>, 256>;

@compute @workgroup_size(256)
fn force_final(@builtin(local_invocation_index) lid: u32) {
    var acc = vec4<f32>(0.0);
    for (var i = lid; i < p.n_partials; i += 256u) { acc += partials[i]; }
    sh2[lid] = acc;
    workgroupBarrier();
    for (var s = 128u; s > 0u; s = s >> 1u) {
        if (lid < s) { sh2[lid] = sh2[lid] + sh2[lid + s]; }
        workgroupBarrier();
    }
    if (lid == 0u) { stats_out[0] = sh2[0]; }
}

// ------------------------------------------------------------- зріз
// Вихід: interleaved (ux, uy), out_nx * out_ny, рядок за рядком (y зростає).
// Блок stride x stride усереднюється по рідких комірках; тверді -> 0.
@compute @workgroup_size(64)
fn velocity_slice(@builtin(global_invocation_id) gid: vec3<u32>) {
    let o = linear_id(gid);
    if (o >= p.out_nx * p.out_ny) { return; }
    let n = p.n_cells;
    let ox = o % p.out_nx;
    let oy = o / p.out_nx;
    var sx = 0.0;
    var sy = 0.0;
    var cnt = 0.0;
    for (var dy = 0u; dy < p.stride; dy++) {
        for (var dx = 0u; dx < p.stride; dx++) {
            let x = ox * p.stride + dx;
            let y = oy * p.stride + dy;
            if (x >= p.nx || y >= p.ny) { continue; }
            let id = x + p.nx * (y + p.ny * p.slice_z);
            if (mask[id] != 0u) { continue; }
            var rho = 0.0;
            var mx = 0.0;
            var my = 0.0;
            for (var i = 0u; i < 9u; i++) {
                let fi = f_in[i * n + id];
                rho += fi;
                mx += fi * f32(CX[i]);
                my += fi * f32(CY[i]);
            }
            sx += mx / rho;
            sy += my / rho;
            cnt += 1.0;
        }
    }
    if (cnt > 0.0) { sx = sx / cnt; sy = sy / cnt; }
    slice_out[2u * o] = sx;
    slice_out[2u * o + 1u] = sy;
}

// ------------------------------------------------------------ маса (діагностика)
// partials[wg] = (sum rho по рідких комірках, кількість рідких комірок, 0, 0);
// далі зводиться force_final. Лише для тестів збереження маси.
@compute @workgroup_size(64)
fn mass_partials(
    @builtin(global_invocation_id) gid: vec3<u32>,
    @builtin(local_invocation_index) lid: u32,
    @builtin(workgroup_id) wid: vec3<u32>,
) {
    let id = linear_id(gid);
    let n = p.n_cells;
    var acc = vec4<f32>(0.0);
    if (id < n && mask[id] == 0u) {
        var rho = 0.0;
        for (var i = 0u; i < 9u; i++) { rho += f_in[i * n + id]; }
        acc = vec4<f32>(rho, 1.0, 0.0, 0.0);
    }
    sh[lid] = acc;
    workgroupBarrier();
    for (var s = 32u; s > 0u; s = s >> 1u) {
        if (lid < s) { sh[lid] = sh[lid] + sh[lid + s]; }
        workgroupBarrier();
    }
    // Останній ряд dispatch може містити зайві workgroup-и: індекс поза partials
    // не записуємо (захист від запису за межі на великих сітках).
    let pidx = wid.x + wid.y * 65535u;
    if (lid == 0u && pidx < p.n_partials) {
        partials[pidx] = sh[0];
    }
}
