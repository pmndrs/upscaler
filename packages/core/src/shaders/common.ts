/**
 * Shared WGSL chunks: the per-frame constants UBO (binding 0 of every pass)
 * and color/depth helpers used across passes.
 *
 * The `FsrConstants` layout must stay in sync with the TS-side writer in
 * `internal/ConstantsBuffer.ts` — offsets are documented on both sides.
 */

//* Flag Bits (must match ConstantsBuffer.ts)
export const FLAG_RESET = 1;
export const FLAG_REVERSED_DEPTH = 2;
export const FLAG_PERSPECTIVE = 4;
export const FLAG_INPUT_REINHARD = 8;
export const FLAG_INPUT_DISPLAY = 16;
export const FLAG_LOCKS = 32;
export const FLAG_AUTO_EXPOSURE = 64;
export const FLAG_SHADING_CHANGE = 128;
export const FLAG_REACTIVE = 256;
export const FLAG_RCAS_DENOISE = 512;
export const FLAG_EXTERNAL_EXPOSURE = 1024;
// Consumed only by the standalone moments pass (its own constants buffer).
export const FLAG_MOMENTS_YCOCG = 2048;
// Consumed only by the shading-change pass (declared in shadingChange.ts, not
// in WGSL_CONSTANTS, so the shared chunk and every other shader stay as they
// are): the detector's first frame after turning on seeds its luma history and
// block memory and reports no change (UpscalerCore's optionalPassTransition).
export const FLAG_SHADING_PRIME = 4096;

/** Per-frame constants uniform block. Binding 0 in every FSR pass. */
export const WGSL_CONSTANTS = /* wgsl */ `
struct FsrConstants {
    renderSize      : vec2f,  // offset  0 — jittered render resolution (px)
    displaySize     : vec2f,  // offset  8 — output resolution (px)
    renderSizeInv   : vec2f,  // offset 16
    displaySizeInv  : vec2f,  // offset 24
    jitter          : vec2f,  // offset 32 — current sub-pixel offset (render px, top-left origin)
    jitterPrev      : vec2f,  // offset 40
    motionScale     : vec2f,  // offset 48 — NDC velocity delta -> UV delta (0.5, -0.5)
    depthNearFar    : vec2f,  // offset 56 — camera near/far for linearization
    sharpness       : f32,    // offset 64 — RCAS attenuation 0..1 (1 = sharpest)
    maxAccumulation : f32,    // offset 68 — max history sample count
    exposure        : f32,    // offset 72 — pre-exposure before invertible tonemap
    deltaTime       : f32,    // offset 76 — seconds
    flags           : u32,    // offset 80 — FLAG_* bits
    frameIndex      : u32,    // offset 84
    debugMode       : u32,    // offset 88 — DebugView
    _pad            : u32,    // offset 92
}
@group(0) @binding(0) var<uniform> C : FsrConstants;

const FLAG_RESET : u32 = 1u;
const FLAG_REVERSED_DEPTH : u32 = 2u;
const FLAG_PERSPECTIVE : u32 = 4u;
const FLAG_INPUT_REINHARD : u32 = 8u;
const FLAG_INPUT_DISPLAY : u32 = 16u;
const FLAG_LOCKS : u32 = 32u;
const FLAG_AUTO_EXPOSURE : u32 = 64u;
const FLAG_SHADING_CHANGE : u32 = 128u;
const FLAG_REACTIVE : u32 = 256u;
const FLAG_RCAS_DENOISE : u32 = 512u;
const FLAG_EXTERNAL_EXPOSURE : u32 = 1024u;

fn hasFlag(bit : u32) -> bool { return (C.flags & bit) != 0u; }
`;

/**
 * Round-to-nearest-even before a store into an rgba16float storage texture. WebGPU leaves the rounding of such a store to the implementation, and
 * Chrome on Metal (Apple M5 Pro, Chrome 159) and on D3D12 (RTX 3060 and Intel UHD, Chrome 158) TRUNCATES toward zero (half the values land one
 * ulp low, mean relative error -3.4e-4). A history that is re-stored every frame (the accumulated colour, the lock state) then settles about
 * 0.5 ulp / alpha below its mean (alpha 1/32: -1.1 %). A value that is already an exact f16 can't round again, so after this the store is exact
 * on every platform, and where the store already rounds to nearest the stored bytes are unchanged.
 *
 * The rounding is done on the f32 bits, not with `unpack2x16float(pack2x16float(v))`: `pack2x16float` itself truncates on D3D12 (HLSL
 * `f32tof16`), so that form was a no-op there (pmndrs/pathtracer#27). Normal f16 range: add half an f16 ulp minus one (0xfff, 13 dropped bits)
 * plus the lowest kept bit (ties to even), then clear the 13 bits; a carry into the exponent is the correct rounding up to the next binade.
 * f16 subnormals (|x| < 2^-14): a multiple of 2^-24, `round` is ties-to-even. Clamped to the finite f16 range first, so nothing rounds to
 * inf (65504 is exact); NaN / inf bit patterns are passed through untouched. TS twin and boundary tests: `f16.test.ts`.
 */
export const WGSL_F16 = /* wgsl */ `
fn rn16(v : vec4f) -> vec4f {
    let c = clamp(v, vec4f(-65504.0), vec4f(65504.0));
    let u = bitcast<vec4u>(c);
    let a = u & vec4u(0x7fffffffu);
    let normal = bitcast<vec4f>((u & vec4u(0x80000000u)) | ((a + vec4u(0xfffu) + ((a >> vec4u(13u)) & vec4u(1u))) & vec4u(0xffffe000u)));
    let tiny = round(c * 16777216.0) * (1.0 / 16777216.0);
    return select(select(normal, tiny, a < vec4u(0x38800000u)), c, a >= vec4u(0x7f800000u));
}
`;

/**
 * `half` arithmetic: 16 bits where the device has `shader-f16`, 32 where it does
 * not, from one body of WGSL. `enable` has to come first in a module, so this is
 * the first chunk of a shader that uses it.
 * @param f16 - Whether the device has `shader-f16`
 * @returns WGSL that declares `half` and `half3`
 */
export function wgslHalf(f16: boolean): string {
    const type = f16 ? 'f16' : 'f32';
    return `${f16 ? 'enable f16;\n' : ''}alias half = ${type};
alias half3 = vec3<${type}>;
`;
}

/** Luma + YCoCg color space helpers (YCoCg gives tighter AABBs for history clamping). */
export const WGSL_COLOR = /* wgsl */ `
fn luma(c : vec3f) -> f32 {
    return dot(c, vec3f(0.2126, 0.7152, 0.0722));
}

fn rgbToYCoCg(c : vec3f) -> vec3f {
    return vec3f(
         0.25 * c.r + 0.5 * c.g + 0.25 * c.b,
         0.5  * c.r             - 0.5  * c.b,
        -0.25 * c.r + 0.5 * c.g - 0.25 * c.b,
    );
}

fn yCoCgToRgb(c : vec3f) -> vec3f {
    return vec3f(
        c.x + c.y - c.z,
        c.x       + c.z,
        c.x - c.y - c.z,
    );
}
`;

/**
 * Invertible tonemap pair (FSR2's `Tonemap`/`InverseTonemap`).
 *
 * Temporal accumulation happens in this compressed space so HDR fireflies
 * cannot dominate the running average; the final pass inverts it before the
 * display transform.
 */
export const WGSL_TONEMAP = /* wgsl */ `
fn tonemapInvertible(c : vec3f) -> vec3f {
    return c / (1.0 + max(max(c.r, c.g), max(c.b, 0.0)));
}

fn tonemapInvert(c : vec3f) -> vec3f {
    let m = min(max(max(c.r, c.g), max(c.b, 0.0)), 0.999);
    return c / (1.0 - m);
}
`;

/**
 * Depth linearization for three's WebGPU projection conventions
 * (see Matrix4.makePerspective — both standard and reversed [0,1] depth).
 * Returns positive view-space distance; orthographic depth interpolates
 * linearly between near/far already.
 */
export const WGSL_DEPTH = /* wgsl */ `
fn linearizeDepth(d : f32) -> f32 {
    let near = C.depthNearFar.x;
    let far = C.depthNearFar.y;
    if (!hasFlag(FLAG_PERSPECTIVE)) {
        let t = select(d, 1.0 - d, hasFlag(FLAG_REVERSED_DEPTH));
        return near + t * (far - near);
    }
    if (hasFlag(FLAG_REVERSED_DEPTH)) {
        return (far * near) / (near + d * (far - near));
    }
    return (far * near) / (far - d * (far - near));
}
`;
