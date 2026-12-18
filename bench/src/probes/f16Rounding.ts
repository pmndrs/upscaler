import { WGSL_F16 } from '@pmndrs/upscaler-core/shaders/common';

/**
 * f16 store rounding probe (pmndrs/pathtracer#27), driven by `scripts/verify-f16-rounding.mjs` over CDP.
 *
 * WebGPU leaves the rounding of an f32 `textureStore` into rgba16float to the implementation. Chrome on Metal and on D3D12 truncates toward
 * zero; `pack2x16float` rounds to nearest on Metal but truncates on D3D12 too (HLSL `f32tof16`). Three lanes, each through a real
 * rgba16float store:
 * - `plain`: the value as is;
 * - `pack`: `unpack2x16float(pack2x16float(clamp(v)))`, the 0.6.1 `rn16` (frozen copy below);
 * - `bits`: the shipped `rn16` (`WGSL_F16`, integer round-to-nearest-even on the f32 bits).
 *
 * Part 1 stores 65536 values (random f32 across the f16 range incl. subnormals and both signs, then exact ties between neighbouring halves
 * and their f32 neighbours) and counts the stored halves that equal round-to-nearest-even / round-toward-zero.
 * Part 2 is the drift that matters for the accumulate pass: an exponential history `h += (x - h) / 32` over a noisy constant per texel,
 * re-stored every frame through each lane, against the same history kept in rgba32float; mean relative offset over the last 64 frames.
 */

const PACK_RN16 = /* wgsl */ `
fn rn16pack(v : vec4f) -> vec4f {
    let c = clamp(v, vec4f(-65504.0), vec4f(65504.0));
    return vec4f(unpack2x16float(pack2x16float(c.xy)), unpack2x16float(pack2x16float(c.zw)));
}
`;

const N = 65536;
const W = 256;
const H = N / W;
const DRIFT_FRAMES = 256;
const DRIFT_TAIL = 64;
const ALPHA = 1 / 32;

const STORE_WGSL = /* wgsl */ `
${WGSL_F16}
${PACK_RN16}
@group(0) @binding(0) var<storage, read> values : array<f32>;
@group(0) @binding(1) var out : texture_storage_2d<rgba16float, write>;
@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) gid : vec3u) {
    let v = values[gid.y * ${W}u + gid.x];
    textureStore(out, vec2i(gid.xy), vec4f(v, rn16pack(vec4f(v)).x, rn16(vec4f(v)).x, 0.0));
}
`;

const DRIFT_WGSL = /* wgsl */ `
${WGSL_F16}
${PACK_RN16}
struct Params { frame : u32, accumulate : u32, amplitude : f32, pad : f32 }
@group(0) @binding(0) var<uniform> P : Params;
@group(0) @binding(1) var prev16 : texture_2d<f32>;
@group(0) @binding(2) var next16 : texture_storage_2d<rgba16float, write>;
@group(0) @binding(3) var prev32 : texture_2d<f32>;
@group(0) @binding(4) var next32 : texture_storage_2d<rgba32float, write>;
@group(0) @binding(5) var<storage, read_write> sums : array<vec4f>;
fn hash(x : u32) -> u32 {
    var h = x * 0x9e3779b9u;
    h ^= h >> 16u; h *= 0x7feb352du; h ^= h >> 15u; h *= 0x846ca68bu; h ^= h >> 16u;
    return h;
}
fn unit(x : u32) -> f32 { return (f32(hash(x) >> 8u) + 0.5) / 16777216.0; }
@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) gid : vec3u) {
    let i = gid.y * ${W}u + gid.x;
    // Per-texel mean: mantissa uniform in [1, 2), binades 2^-6 .. 2^1 (tonemapped colour range).
    let mean = (1.0 + unit(i * 3u + 1u)) * exp2(f32(hash(i * 3u + 2u) % 8u) - 6.0);
    let x = mean * (1.0 + P.amplitude * (2.0 * unit(i * 7919u + P.frame * 104729u + 17u) - 1.0));
    var h = textureLoad(prev16, vec2i(gid.xy), 0);
    var r = textureLoad(prev32, vec2i(gid.xy), 0).x;
    if (P.frame == 0u) { h = vec4f(x); r = x; }
    let a = ${ALPHA};
    let hp = h.x + (x - h.x) * a;
    let hk = h.y + (x - h.y) * a;
    let hb = h.z + (x - h.z) * a;
    let rr = r + (x - r) * a;
    textureStore(next16, vec2i(gid.xy), vec4f(hp, rn16pack(vec4f(hk)).x, rn16(vec4f(hb)).x, 0.0));
    textureStore(next32, vec2i(gid.xy), vec4f(rr, 0.0, 0.0, 0.0));
    if (P.accumulate != 0u) {
        // Offsets of the values as STORED (read back next frame) are what the next frame sees; use this frame's input history (h, r).
        sums[i] += vec4f(h.x / r - 1.0, h.y / r - 1.0, h.z / r - 1.0, 0.0);
    }
}
`;

const f32 = new Float32Array(1);
const u32 = new Uint32Array(f32.buffer);
function bitsOf(x: number): number {
    f32[0] = x;
    return u32[0] as number;
}
function fromBits(b: number): number {
    u32[0] = b >>> 0;
    return f32[0] as number;
}
function halfToFloat(h: number): number {
    const sign = h & 0x8000 ? -1 : 1;
    const exp = (h >> 10) & 0x1f;
    const man = h & 0x3ff;
    if (exp === 0x1f) return man ? NaN : sign * Infinity;
    return sign * (exp === 0 ? man * 2 ** -24 : (1 + man / 1024) * 2 ** (exp - 15));
}
/** Round-to-nearest-even and round-toward-zero of an f32 (clamped to the finite f16 range) to binary16, in f64 arithmetic. */
function candidates(v: number): { rtne: number; rtz: number } {
    const x = Math.min(Math.max(v, -65504), 65504); // rn16 clamps first; only the plain lane can overflow
    if (x === 0) return { rtne: x, rtz: x };
    const e = Math.max(((bitsOf(Math.abs(x)) >>> 23) & 0xff) - 127, -14);
    const q = 2 ** (e - 10);
    const r = Math.abs(x) / q;
    const n = Math.floor(r);
    const fr = r - n;
    const up = fr > 0.5 || (fr === 0.5 && n % 2 === 1) ? n + 1 : n;
    const s = x < 0 ? -1 : 1;
    return { rtne: s * up * q, rtz: s * n * q };
}

function testValues(): Float32Array<ArrayBuffer> {
    const values = new Float32Array(N);
    let s = 0x1234567;
    const rnd = () => {
        s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
        return s;
    };
    // Random f32 bit patterns, exponents 2^-26 .. 2^15 (f16 subnormals through the top binade), either sign.
    for (let i = 0; i < N / 2; i++) {
        const exp = 101 + (rnd() % 42);
        values[i] = fromBits(((rnd() & 0x80000000) | (exp << 23) | (rnd() & 0x7fffff)) >>> 0);
    }
    // Ties between neighbouring halves (and the f32 values just below / above), positive halves 0 .. 0x7bfe in a stride.
    let k = N / 2;
    for (let b = 0; k + 3 <= N && b < 0x7bff; b += 3) {
        const mid = Math.fround((halfToFloat(b) + halfToFloat(b + 1)) / 2);
        values[k++] = mid;
        values[k++] = fromBits(bitsOf(mid) - 1);
        values[k++] = fromBits(bitsOf(mid) + 1);
    }
    return values;
}

interface LaneStats {
    rtne: number;
    rtz: number;
    both: number;
    neither: number;
    meanRelError: number;
    tiesRtne: number;
    /** Values off round-to-nearest-even, split at the f16 normal boundary 2^-14. */
    offNormal: number;
    offSubnormal: number;
}

async function run(options: { amplitude?: number } = {}) {
    const amplitude = options.amplitude ?? 0.5;
    const errors: string[] = [];
    const adapter = await navigator.gpu?.requestAdapter();
    if (!adapter) throw new Error('No WebGPU adapter');
    const device = await adapter.requestDevice();
    device.addEventListener('uncapturederror', (event) => errors.push((event as GPUUncapturedErrorEvent).error.message));

    //* Part 1: stores
    const values = testValues();
    const valueBuffer = device.createBuffer({ size: N * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(valueBuffer, 0, values);
    const storeTex = device.createTexture({
        size: [W, H],
        format: 'rgba16float',
        usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC,
    });
    device.pushErrorScope('validation');
    const storeModule = device.createShaderModule({ code: STORE_WGSL });
    const info = await storeModule.getCompilationInfo();
    for (const m of info.messages) if (m.type === 'error') errors.push(`store WGSL ${m.lineNum}:${m.linePos} ${m.message}`);
    const storePipe = await device.createComputePipelineAsync({ layout: 'auto', compute: { module: storeModule, entryPoint: 'main' } });
    const storeGroup = device.createBindGroup({
        layout: storePipe.getBindGroupLayout(0),
        entries: [
            { binding: 0, resource: { buffer: valueBuffer } },
            { binding: 1, resource: storeTex.createView() },
        ],
    });
    const readback = device.createBuffer({ size: W * 8 * H, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    let encoder = device.createCommandEncoder();
    let pass = encoder.beginComputePass();
    pass.setPipeline(storePipe);
    pass.setBindGroup(0, storeGroup);
    pass.dispatchWorkgroups(W / 8, H / 8);
    pass.end();
    encoder.copyTextureToBuffer({ texture: storeTex }, { buffer: readback, bytesPerRow: W * 8 }, [W, H]);
    device.queue.submit([encoder.finish()]);
    await readback.mapAsync(GPUMapMode.READ);
    const halves = new Uint16Array(readback.getMappedRange().slice(0));
    readback.unmap();

    const lanes = ['plain', 'pack', 'bits'] as const;
    const stats: Record<string, LaneStats> = {};
    for (const [laneIndex, lane] of lanes.entries()) {
        const st: LaneStats = { rtne: 0, rtz: 0, both: 0, neither: 0, meanRelError: 0, tiesRtne: 0, offNormal: 0, offSubnormal: 0 };
        let relCount = 0;
        let ties = 0;
        for (let i = 0; i < N; i++) {
            const x = values[i] as number;
            const got = halfToFloat(halves[i * 4 + laneIndex] as number);
            const c = candidates(x);
            const ne = Object.is(got, c.rtne) || got === c.rtne;
            const z = got === c.rtz;
            if (!ne) {
                if (Math.abs(x) < 2 ** -14) st.offSubnormal++;
                else st.offNormal++;
            }
            if (ne && z) st.both++;
            else if (ne) st.rtne++;
            else if (z) st.rtz++;
            else st.neither++;
            if (i < N / 2 && Math.abs(x) >= 2 ** -14 && Math.abs(x) <= 65504) {
                st.meanRelError += (got - x) / x;
                relCount++;
            }
            if (i >= N / 2 && (i - N / 2) % 3 === 0) {
                ties++;
                if (got === c.rtne) st.tiesRtne++;
            }
        }
        st.meanRelError /= relCount;
        st.tiesRtne /= ties;
        for (const key of ['rtne', 'rtz', 'both', 'neither'] as const) st[key] /= N;
        stats[lane] = st;
    }

    //* Part 2: history drift
    const tex16 = [0, 1].map(() =>
        device.createTexture({ size: [W, H], format: 'rgba16float', usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING }),
    );
    const tex32 = [0, 1].map(() =>
        device.createTexture({ size: [W, H], format: 'rgba32float', usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING }),
    );
    const sums = device.createBuffer({ size: N * 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
    const sumsRead = device.createBuffer({ size: N * 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const driftModule = device.createShaderModule({ code: DRIFT_WGSL });
    for (const m of (await driftModule.getCompilationInfo()).messages)
        if (m.type === 'error') errors.push(`drift WGSL ${m.lineNum}:${m.linePos} ${m.message}`);
    const driftPipe = await device.createComputePipelineAsync({ layout: 'auto', compute: { module: driftModule, entryPoint: 'main' } });
    const params = Array.from({ length: DRIFT_FRAMES }, (_, frame) => {
        const buffer = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
        const data = new ArrayBuffer(16);
        new Uint32Array(data, 0, 2).set([frame, frame >= DRIFT_FRAMES - DRIFT_TAIL ? 1 : 0]);
        new Float32Array(data, 8, 1)[0] = amplitude;
        device.queue.writeBuffer(buffer, 0, data);
        return buffer;
    });
    encoder = device.createCommandEncoder();
    for (let frame = 0; frame < DRIFT_FRAMES; frame++) {
        const src = frame & 1;
        const dst = src ^ 1;
        const group = device.createBindGroup({
            layout: driftPipe.getBindGroupLayout(0),
            entries: [
                { binding: 0, resource: { buffer: params[frame] as GPUBuffer } },
                { binding: 1, resource: (tex16[src] as GPUTexture).createView() },
                { binding: 2, resource: (tex16[dst] as GPUTexture).createView() },
                { binding: 3, resource: (tex32[src] as GPUTexture).createView() },
                { binding: 4, resource: (tex32[dst] as GPUTexture).createView() },
                { binding: 5, resource: { buffer: sums } },
            ],
        });
        pass = encoder.beginComputePass();
        pass.setPipeline(driftPipe);
        pass.setBindGroup(0, group);
        pass.dispatchWorkgroups(W / 8, H / 8);
        pass.end();
    }
    encoder.copyBufferToBuffer(sums, 0, sumsRead, 0, N * 16);
    device.queue.submit([encoder.finish()]);
    await sumsRead.mapAsync(GPUMapMode.READ);
    const sumData = new Float32Array(sumsRead.getMappedRange().slice(0));
    sumsRead.unmap();
    const drift: Record<string, number> = {};
    for (const [laneIndex, lane] of lanes.entries()) {
        let total = 0;
        for (let i = 0; i < N; i++) total += sumData[i * 4 + laneIndex] as number;
        drift[lane] = total / (N * DRIFT_TAIL);
    }
    const scopeError = await device.popErrorScope();
    if (scopeError) errors.push(scopeError.message);
    await device.queue.onSubmittedWorkDone();
    device.destroy();
    const { vendor, architecture, description } = adapter.info;
    return {
        adapter: [vendor, architecture, description].filter(Boolean).join(' '),
        values: N,
        stats,
        drift: { frames: DRIFT_FRAMES, tail: DRIFT_TAIL, alpha: ALPHA, amplitude, meanRelOffset: drift },
        errors,
    };
}

declare global {
    interface Window {
        __f16RoundingProbe?: { run: typeof run };
    }
}
window.__f16RoundingProbe = { run };
