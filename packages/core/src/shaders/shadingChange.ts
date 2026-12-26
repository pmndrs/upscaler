import { WGSL_COLOR, WGSL_CONSTANTS } from './common';
import { assembleShader } from './wgsl';

/**
 * Shading-change detection — the concept of FSR3's signed luma-difference
 * pyramid (the source resolver's "coarse mip" detector), fused into one
 * dispatch (one thread per 4×4 render block).
 *
 * The pass averages current luma and last frame's reprojected luma over
 * 4×4 / 8×8 render blocks and compares the *means* per scale, each gated by a scale-matched noise floor.
 * Per texel, the previous value is the closest one in the reprojected
 * bilinear footprint's tap range (see `readQuad`). Averaging before the ratio is the point:
 * block-mean luma is stable under sub-pixel jitter and aliasing, so genuine
 * shading changes (a light turning on, an animated material) move the means
 * while alias flicker does not. (Two rejected designs, measured on GPU: the
 * source-style mean-of-per-texel-signed-ratios floors at ~0.10 on a still
 * jittered scene because the ratio metric weights the darker side of any
 * residual more — a coherent bias averaging cannot cancel; point-sampled
 * reprojection without the jitter-delta alignment is worse still.) The
 * strongest gated scale is the response — replacing the 3×3-neighborhood
 * variance heuristic, which false-positived on high-frequency content under
 * heavy motion.
 *
 * Block memory (NEXT-STEPS §14): content past the render Nyquist (fine
 * line-pair bars, a Siemens star's centre) aliases into patterns larger than a
 * block, so on a still camera a whole block mean can swing between values it
 * has already taken on earlier jitter phases — one previous frame cannot tell
 * that recurrence from a change. Each 4×4 and 8×8 block keeps its last
 * SHADING_MEMORY_SLOTS raw means (FSR 3.1's "luma instability" idea), and a
 * mean inside their [min, max] reads as no change, unless this frame's jump
 * from the previous mean is larger than any jump the memory holds (see
 * `memoryDistance`). Blocks that moved, were disoccluded or reset restart
 * their memory, so under motion the detector is unchanged.
 *
 * Structure (why this diverges from the source's SPD + resolve pass pair): one
 * 8×8 workgroup with a 4×4 render block per thread covers 32×32 render pixels,
 * so every reduction scale is workgroup-local and each block is resolved once. A
 * thread works out the four texels of a 2×2 quad side by side: a texel at a
 * time, the same thread took three times as long on an iPhone. Each signed
 * difference is evaluated once into workgroup memory and the mip means + resolve
 * happen in-register; the source-style candidate re-evaluated differences per
 * mip with per-tap 1×1 frame-info reloads and measured 0.225 ms against this
 * pass's target of a fraction of that. The pass also writes this frame's luma
 * history (host-domain) for the next frame's comparison.
 *
 * Relight: the pass also estimates how much the light on each 4×4 block changed,
 * for accumulate to scale its history by. Every 2×2 quad votes with the stops its
 * mean moved by, flat quads the loudest, and a block takes its own votes together
 * with its 16×16 tile's. A change counts when it lies outside what jitter could
 * show, or when the whole tile moves one way. Where the memory shows a block's
 * mean jumping as much every frame, its average drift stands in for the jump.
 *
 * Bindings:
 * - 1: scene color, render size (linear HDR, host domain)
 * - 2: luma history in, render size (r32float; last frame's host-domain luma)
 * - 3: dilated motion, render size (UV delta in .xy)
 * - 4: exposure, 1×1 (r = conditioning, b = host pre-exposure)
 * - 5: previous frame's exposure, 1×1
 * - 6: luma history out (r32float storage, render size)
 * - 7: shading-change response out (r32float storage, ceil(render/2); a 4×4
 *      block's four texels hold the same value)
 * - 8: reconstruct's masks, render size (.r = disocclusion; neutralizes texels)
 * - 9: block memory in (rgba32uint, ⌈w/4⌉ × (⌈h/4⌉ + ⌈h/8⌉): the 4×4 blocks'
 *      rows, then the 8×8 blocks' rows; 8 f16 means per texel)
 * - 10: block memory out (rgba32uint storage, same layout)
 * - 11: relight out (rgba16float storage, ⌈render/4⌉; r = how much brighter the
 *       light on the 4×4 block is than last frame, less one; 0 where nothing
 *       shows it changed)
 */
export const SHADING_CHANGE_SHADER = assembleShader(
    WGSL_CONSTANTS,
    WGSL_COLOR,
    /* wgsl */ `
@group(0) @binding(1) var inputColor : texture_2d<f32>;
@group(0) @binding(2) var lumaHistoryIn : texture_2d<f32>;
@group(0) @binding(3) var dilatedMotion : texture_2d<f32>;
@group(0) @binding(4) var exposureTex : texture_2d<f32>;
@group(0) @binding(5) var exposurePrevTex : texture_2d<f32>;
@group(0) @binding(6) var lumaHistoryOut : texture_storage_2d<r32float, write>;
@group(0) @binding(7) var shadingChangeOut : texture_storage_2d<r32float, write>;
@group(0) @binding(8) var masks : texture_2d<f32>;
@group(0) @binding(9) var blockMemoryIn : texture_2d<u32>;
@group(0) @binding(10) var blockMemoryOut : texture_storage_2d<rgba32uint, write>;
@group(0) @binding(11) var relightOut : texture_storage_2d<rgba16float, write>;

// Per-thread 4×4 block state: x = current-luma sum, y = reprojected previous-luma
// sum, z = current-luma² sum, w = previous-luma² sum (each frame's own
// within-block spread, for the block's coefficient of variation).
// Luma is averaged BEFORE taking any ratio: per-texel relative differences are
// asymmetric (the darker side of any jitter/alias residue always yields the
// larger ratio), so their signed mean carries a coherent bias on
// high-frequency content — measured as a 0.07–0.10 still-scene floor.
var<workgroup> tileSums : array<vec4f, 64>;
// 1 where any texel of the thread's block moved, was disoccluded or reset: the
// block's memory describes other content and restarts.
var<workgroup> tileMoving : array<f32, 64>;
// The sum of the votes of each block's quads on how the light changed (relightVote).
var<workgroup> tileVotes : array<vec4f, 64>;
// This frame's reset: the CPU flag or the exposure pass's resolved reset (.a,
// which folds in the app's GPU reset signal), or this pass's own priming.
// Set once at the top of main.
var<private> frameReset : bool;

// The detector's first frame after turning on mid-history (a late compile or
// a runtime toggle — UpscalerCore never restarts history for either): its
// luma history and block memory are stale, so it runs as on a reset — every
// texel compares neutrally (response 0) and every block restarts its memory
// from the current mean — while the rest of the frame keeps its history.
// Local to this pass (like moments.ts's bit): WGSL_CONSTANTS stays unchanged.
const FLAG_SHADING_PRIME : u32 = 4096u;

// Per-scale base noise floors for the relative difference of block means.
// Only the 4×4 and 8×8 scales contribute to the response — this is the
// "coarse mip" of the roadmap item: 2×2 means of a thin feature still swing
// under sub-pixel jitter no matter the floor (measured as per-block speckle on
// grid intersections and silhouettes), while a genuinely changing small
// feature still moves its containing 4×4 mean.
const SHADING_FLOOR_MID : f32 = 0.08;    // 4×4 render-texel means
const SHADING_FLOOR_COARSE : f32 = 0.04; // 8×8
// Adaptive part: jitter/alias flicker of a block mean scales with the block's
// own luma contrast, so the floor grows with its coefficient of variation.
// Flat regions (cv ≈ 0) stay maximally sensitive; a checkerboard block
// (cv ≈ 1) is inherently ambiguous and defers to the variance-clip path. A
// block whose luma sits in a few texels over black (sub-texel wires, issue
// #22) reads cv ≈ √(N/m − 1) for m lit texels of N — its whole mean can come
// and go with the jitter phase, and this term keeps it from firing.
const SHADING_FLOOR_CV : f32 = 0.35;

//* Block memory (NEXT-STEPS §14, measured on Q18).
// 8 means: 4 left a quarter of the Q18 false positives (0.52 % of the frame vs
// 0.12 %), because 4 consecutive jitter phases rarely span a block's full
// alias swing.
const SHADING_MEMORY_SLOTS : u32 = 8u;
// The range is trusted only when this frame's jump from the previous mean is
// at most this × the largest jump between stored means. Alias flicker repeats
// jumps of its own size; a ramp's are small, so a step right after one (Q9
// f180) is not hidden inside the ramp's range (without the gate it lost two
// thirds of its response). At 1.0 a sixth of the false positives come back on
// Q18 (0.75 % vs 0.12 %) — the newest of 8 jumps is the largest one time in 8.
const SHADING_MEMORY_JUMP_GAIN : f32 = 1.5;
// Render-px motion above which a block's stored means describe other content.
const SHADING_MEMORY_STILL_PX : f32 = 0.05;

//* Relight
// The ratio of this frame's light to the last one's, for accumulate to scale
// its history by. The variance box is as wide as the texture is contrasty, so
// it lets stale light through on exactly the busy texels and rings them.
// Contrast at which a flat quad's weight stops growing.
const RELIGHT_GRAIN : f32 = 0.02;
// Weight the wider area's reading carries against a block's own: about that of
// one flat quad, so plain wall speaks for the busy blocks beside it.
const RELIGHT_PRIOR : f32 = 2000.0;
// Share of the change that must lie outside what jitter alone could show...
const RELIGHT_PROOF_LO : f32 = 0.15;
const RELIGHT_PROOF_HI : f32 = 0.45;
// ...or how far a 16×16 tile's quads must agree on its direction: light moves
// them all one way, jitter some up and some down. Counted only above the noise
// a tile of that contrast has.
const RELIGHT_AGREE_LO : f32 = 0.5;
const RELIGHT_AGREE_HI : f32 = 0.8;
const RELIGHT_NOISE : f32 = 1.0;
// Stops too small to act on, and the most to act on.
const RELIGHT_LO : f32 = 0.003;
const RELIGHT_HI : f32 = 0.009;
const RELIGHT_MAX : f32 = 4.0;
// A jump this × a block's usual one is a change of light, not shimmer.
const RELIGHT_JUMP_LO : f32 = 2.5;
const RELIGHT_JUMP_HI : f32 = 4.5;
// Net ÷ total travel of a block's jumps from which they are a fade.
const RELIGHT_FADE_LO : f32 = 0.6;
const RELIGHT_FADE_HI : f32 = 0.9;
// A drift counts from this × the usual jump. Shimmer alone averages to about 0.15.
const RELIGHT_DRIFT_LO : f32 = 0.2;
const RELIGHT_DRIFT_HI : f32 = 0.45;

struct Quad {
    sums : vec4f,   // as tileSums
    votes : vec4f,  // relightVote's
    moving : bool,  // any texel moved, was disoccluded or reset
}

// This frame's luma of a texel, which it also writes to the history.
fn readLuma(origin : vec2i, coord : vec2i, offset : vec2i) -> f32 {
    let hostLuma = luma(textureLoad(inputColor, coord, 0).rgb);
    textureStore(lumaHistoryOut, origin + offset, vec4f(hostLuma, 0.0, 0.0, 0.0));
    return hostLuma;
}

// Last frame's luma at four texels.
fn readHistory(x : vec4i, y : vec4i) -> vec4f {
    return vec4f(
        textureLoad(lumaHistoryIn, vec2i(x.x, y.x), 0).r, textureLoad(lumaHistoryIn, vec2i(x.y, y.y), 0).r,
        textureLoad(lumaHistoryIn, vec2i(x.z, y.z), 0).r, textureLoad(lumaHistoryIn, vec2i(x.w, y.w), 0).r,
    );
}

// Sums a 2×2 quad's current luma, the previous frame's luma reprojected to the
// same world position (jitter-delta compensated; the compared value is clamped
// into the bilinear footprint's tap range — see below), and both squared.
// Reset/offscreen texels contribute neutrally
// (prev = cur), and disoccluded texels are neutralized toward it — their
// previous luma belongs to another surface, and disocclusion already discards
// that history downstream.
fn readQuad(origin : vec2i, hostRatio : f32, conditioning : f32) -> Quad {
    let maxCoord = vec2i(C.renderSize) - 1;
    let x = clamp(origin.x + vec4i(0, 1, 0, 1), vec4i(0), vec4i(maxCoord.x));
    let y = clamp(origin.y + vec4i(0, 0, 1, 1), vec4i(0), vec4i(maxCoord.y));
    let motion = transpose(mat4x2f(
        textureLoad(dilatedMotion, vec2i(x.x, y.x), 0).xy, textureLoad(dilatedMotion, vec2i(x.y, y.y), 0).xy,
        textureLoad(dilatedMotion, vec2i(x.z, y.z), 0).xy, textureLoad(dilatedMotion, vec2i(x.w, y.w), 0).xy,
    ));
    let disocclusion = clamp(vec4f(
        textureLoad(masks, vec2i(x.x, y.x), 0).r, textureLoad(masks, vec2i(x.y, y.y), 0).r,
        textureLoad(masks, vec2i(x.z, y.z), 0).r, textureLoad(masks, vec2i(x.w, y.w), 0).r,
    ), vec4f(0.0), vec4f(1.0));

    // Off-screen tested on the motion-only reprojection, as in reconstruct.ts:
    // the jitter shift alone must not push border texels out of detection.
    let motionU = (vec4f(x) + 0.5) * C.renderSizeInv.x - motion[0];
    let motionV = (vec4f(y) + 0.5) * C.renderSizeInv.y - motion[1];
    let unknown = vec4<bool>(frameReset) | (motionU < vec4f(0.0)) | (motionV < vec4f(0.0)) |
        (motionU > vec4f(1.0)) | (motionV > vec4f(1.0));
    // Texel i samples the scene at i + jitter, so the previous frame's
    // equivalent position shifts by the jitter delta.
    let shift = (C.jitter - C.jitterPrev) * C.renderSizeInv;
    let posX = (motionU + shift.x) * C.renderSize.x - 0.5;
    let posY = (motionV + shift.y) * C.renderSize.y - 0.5;
    let baseX = floor(posX);
    let baseY = floor(posY);
    let x0 = clamp(vec4i(baseX), vec4i(0), vec4i(maxCoord.x));
    let y0 = clamp(vec4i(baseY), vec4i(0), vec4i(maxCoord.y));
    let x1 = clamp(vec4i(baseX) + 1, vec4i(0), vec4i(maxCoord.x));
    let y1 = clamp(vec4i(baseY) + 1, vec4i(0), vec4i(maxCoord.y));
    let l00 = readHistory(x0, y0);
    let l10 = readHistory(x1, y0);
    let l01 = readHistory(x0, y1);
    let l11 = readHistory(x1, y1);

    // History stays in the caller's host domain; host + conditioning are
    // applied to both sides of the comparison only.
    let current = conditioning * vec4f(
        readLuma(origin, vec2i(x.x, y.x), vec2i(0, 0)), readLuma(origin, vec2i(x.y, y.y), vec2i(1, 0)),
        readLuma(origin, vec2i(x.z, y.z), vec2i(0, 1)), readLuma(origin, vec2i(x.w, y.w), vec2i(1, 1)),
    );
    // Last frame never sampled this exact position — only the four texels
    // around it, under a different jitter. An aliased edge between them can
    // land on either side, so no interpolation recovers the true value; the
    // honest prior is the whole tap range. Comparing against the closest value
    // in it reads 0 wherever jitter alone explains the difference, while a
    // genuine change (current outside its neighbours' range) still registers.
    // Interpolating instead left a measured ~0.7% still-scene firing floor on
    // edges and ~2% under SSGI's rotating pattern (example 09); this reads 0%
    // and 0.06%, with light-step detection unchanged.
    let scale = hostRatio * conditioning;
    let hidden = select(disocclusion, vec4f(1.0), unknown);
    let tapMin = min(min(l00, l10), min(l01, l11)) * scale;
    let tapMax = max(max(l00, l10), max(l01, l11)) * scale;
    let previous = mix(clamp(current, tapMin, tapMax), current, hidden);
    // The spread term keeps the interpolated value: it measures last frame's
    // own within-block contrast (issue #22's two-sided floor), which the
    // closest-value prior would collapse toward the current frame.
    let fractionX = posX - baseX;
    let reprojected = mix(mix(l00, l10, fractionX), mix(l01, l11, fractionX), posY - baseY) * scale;
    let previousSq = mix(reprojected * reprojected, current * current, hidden);

    var quad : Quad;
    quad.sums = vec4f(dot(current, vec4f(1.0)), dot(previous, vec4f(1.0)), dot(current, current), dot(previousSq, vec4f(1.0)));
    let moveX = motion[0] * C.renderSize.x;
    let moveY = motion[1] * C.renderSize.y;
    let still = (moveX * moveX + moveY * moveY < vec4f(SHADING_MEMORY_STILL_PX * SHADING_MEMORY_STILL_PX)) &
        (disocclusion < vec4f(0.5));
    quad.moving = frameReset || !all(still);
    let least = mix(tapMin, current, hidden);
    let most = mix(tapMax, current, hidden);
    // Past the edge every texel repeats the last one, which would read as the
    // flattest wall there is and outvote the whole tile.
    if (any(origin >= maxCoord)) { return quad; }
    quad.votes = relightVote(
        quad.sums.x,
        vec2f(min(min(current.x, current.y), min(current.z, current.w)), max(max(current.x, current.y), max(current.z, current.w))),
        dot(mix(reprojected, current, hidden), vec4f(1.0)),
        vec2f(min(min(least.x, least.y), min(least.z, least.w)), max(max(most.x, most.y), max(most.z, most.w))),
    );
    return quad;
}

// Relative distance of two non-negative values (1 − min/max); 0 for two blacks.
fn relativeDistance(a : f32, b : f32) -> f32 {
    let maximum = max(a, b);
    if (maximum <= 1.0e-8) { return 0.0; }
    return 1.0 - min(a, b) / maximum;
}

// Slot i of a block's memory: 8 f16 means, two per word, slot 0 the newest.
fn memorySlot(words : vec4u, index : u32) -> f32 {
    let pair = unpack2x16float(words[index / 2u]);
    return select(pair.x, pair.y, (index & 1u) == 1u);
}

// How far the block's current mean is from what its memory explains: the
// distance to the stored means' [min, max], or 1 (memory does not apply, the
// previous-frame comparison alone decides) when this frame's jump exceeds
// SHADING_MEMORY_JUMP_GAIN × the largest jump the memory holds. An all-zero
// memory (allocation, or the detector re-enabled) suppresses nothing on its
// first frame, since every jump from 0 is 1 and it holds none; memoryUpdate
// then restarts it rather than keeping its zeros.
fn memoryDistance(words : vec4u, current : f32) -> f32 {
    var lo = 3.0e38;
    var hi = -3.0e38;
    var flicker = 0.0;
    var newer = memorySlot(words, 0u);
    for (var i = 0u; i < SHADING_MEMORY_SLOTS; i++) {
        let value = memorySlot(words, i);
        lo = min(lo, value);
        hi = max(hi, value);
        flicker = max(flicker, relativeDistance(newer, value));
        newer = value;
    }
    if (relativeDistance(current, memorySlot(words, 0u)) > SHADING_MEMORY_JUMP_GAIN * flicker) {
        return 1.0;
    }
    return relativeDistance(current, clamp(current, lo, hi));
}

fn halfBits(value : f32) -> u32 {
    return pack2x16float(vec2f(min(value, 65000.0), 0.0)) & 0xffffu;
}

// Pushes the current mean into slot 0 — a 16-bit funnel shift across the four
// words drops the oldest — or restarts the memory from it. An all-zero memory
// is empty and restarts too: pushed instead, its zeros would stay in the range
// for 8 frames with a stored jump of 1 (m vs 0), so the jump gate never trips
// and any darkening inside [0, m] reads as no change (measured: Q18's light
// step fully hidden 2–4 frames after re-enabling the detector, NEXT-STEPS §14).
// For a genuinely black block a restart to zeros is the same memory.
fn memoryUpdate(words : vec4u, current : f32, restart : bool) -> vec4u {
    let bits = halfBits(current);
    if (restart || all(words == vec4u(0u))) {
        let both = bits | (bits << 16u);
        return vec4u(both, both, both, both);
    }
    return vec4u(
        (words.x << 16u) | bits,
        (words.y << 16u) | (words.x >> 16u),
        (words.z << 16u) | (words.y >> 16u),
        (words.w << 16u) | (words.z >> 16u),
    );
}

// Relative difference of two block means, gated by the scale's base floor
// plus the block's own contrast-scaled flicker allowance. The contrast is the
// within-frame spread of BOTH frames over their joint mean. Measuring it on
// the current frame alone made the gate one-sided: a thin bright feature that
// this jitter phase missed leaves a block with no spread (cv = 0, base floor
// only) against a previous frame that hit it, so the block fired at full
// strength exactly when its content vanished (issue #22, NEXT-STEPS §9 — the
// same artefact was most of the still-scene block speckle on Q1/Q12 and the
// motion false positives on Q4). The between-frame shift is deliberately left
// out of the spread, so a genuine change on a flat surface does not raise its
// own floor. The memory distance can only lower the difference, so it is only
// worked out for a block that is over its floor without it.
fn scaleResponse(sums : vec4f, count : f32, floorBase : f32, words : vec4u, mean : f32, moving : bool) -> f32 {
    let maximum = max(sums.x, sums.y);
    if (maximum <= 1.0e-5) { return 0.0; }
    let means = sums.xy / count;
    let variances = max(sums.zw / count - means * means, vec2f(0.0));
    let cv = sqrt(0.5 * (variances.x + variances.y)) / max(0.5 * (means.x + means.y), 1.0e-4);
    let floorValue = floorBase + SHADING_FLOOR_CV * cv;
    var relative = 1.0 - min(sums.x, sums.y) / maximum;
    if (relative <= floorValue) { return 0.0; }
    if (!moving) { relative = min(relative, memoryDistance(words, mean)); }
    return smoothstep(floorValue, floorValue * 3.0, relative);
}

// A quad's weighted vote: the stops it changed by, the part of that its two
// frames' ranges leave no overlap for, its size, and the weight. Both frames'
// contrast sets the weight. Judged by one alone, a speck that appears counts
// and one that vanishes does not, and a still picture drifts darker.
fn relightVote(now : f32, nowRange : vec2f, was : f32, wasRange : vec2f) -> vec4f {
    let black = 1.0e-5;
    let spread = (nowRange.y - nowRange.x) / max(now * 0.25, black) + (wasRange.y - wasRange.x) / max(was * 0.25, black);
    let apart = max(log2(max(nowRange.x, black) / max(wasRange.y, black)), 0.0) +
        min(log2(max(nowRange.y, black) / max(wasRange.x, black)), 0.0);
    let stops = log2(max(now, black) / max(was, black));
    return vec4f(stops, apart, abs(stops), 1.0) / (spread * spread + RELIGHT_GRAIN * RELIGHT_GRAIN);
}

// A block's change of light in stops, from its own votes and those around it.
fn relightStops(mid : vec4f, coarse : vec4f, wide : vec4f) -> f32 {
    var votes = wide / max(wide.w, 1.0e-6);
    let agreement = abs(votes.x) / max(votes.z, 1.0e-6);
    let noise = RELIGHT_NOISE * inverseSqrt(max(wide.w, 1.0));
    let heard = smoothstep(noise, 2.0 * noise, abs(votes.x));
    votes = (coarse + RELIGHT_PRIOR * votes) / (coarse.w + RELIGHT_PRIOR);
    votes = (mid + RELIGHT_PRIOR * votes) / (mid.w + RELIGHT_PRIOR);
    let stops = votes.x;
    let apart = smoothstep(RELIGHT_PROOF_LO, RELIGHT_PROOF_HI, votes.y / select(stops, 1.0, abs(stops) < 1.0e-4));
    let agreed = smoothstep(RELIGHT_AGREE_LO, RELIGHT_AGREE_HI, agreement) * heard;
    return clamp(stops, -RELIGHT_MAX, RELIGHT_MAX) * max(apart, agreed) * smoothstep(RELIGHT_LO, RELIGHT_HI, abs(stops));
}

// What a block's memory says of its latest jump: x = how ordinary it is among
// the stored ones, y = the mean of the ordinary jumps, z = the usual size of
// one, both in stops. Shimmer goes back and forth, so it cancels in that mean
// where a steady drift stays. The usual size is a mean of roots, which a few
// light changes hardly raise.
fn relightTrend(words : vec4u, current : f32) -> vec3f {
    let newest = vec4f(unpack2x16float(words.x), unpack2x16float(words.y));
    let oldest = vec4f(unpack2x16float(words.z), unpack2x16float(words.w));
    let newer0 = vec4f(current, newest.xyz);
    let newer1 = vec4f(newest.w, oldest.xyz);
    let jumps0 = (newer0 - newest) / max(max(newer0, newest), vec4f(1.0e-6));
    let jumps1 = (newer1 - oldest) / max(max(newer1, oldest), vec4f(1.0e-6));
    let root = (dot(sqrt(abs(jumps0.yzw)), vec3f(1.0)) + dot(sqrt(abs(jumps1)), vec4f(1.0))) / 7.0;
    let usual = max(root * root, 1.0e-5);
    let ordinary0 = 1.0 - smoothstep(vec4f(RELIGHT_JUMP_LO * usual), vec4f(RELIGHT_JUMP_HI * usual), abs(jumps0));
    let ordinary1 = 1.0 - smoothstep(vec4f(RELIGHT_JUMP_LO * usual), vec4f(RELIGHT_JUMP_HI * usual), abs(jumps1));
    let net = dot(jumps0, ordinary0) + dot(jumps1, ordinary1);
    let travel = dot(abs(jumps0), ordinary0) + dot(abs(jumps1), ordinary1);
    let count = dot(ordinary0, vec4f(1.0)) + dot(ordinary1, vec4f(1.0));
    // Jumps that all go one way are a fade. A fast one outruns its mean.
    let fade = smoothstep(RELIGHT_FADE_LO, RELIGHT_FADE_HI, abs(net) / max(travel, 1.0e-6)) *
        smoothstep(SHADING_FLOOR_COARSE, 2.0 * SHADING_FLOOR_COARSE, abs(jumps0.x));
    return vec3f(ordinary0.x * (1.0 - fade), vec2f(net / max(count, 1.0), usual) * 1.4427);
}

@compute @workgroup_size(8, 8)
fn main(
    @builtin(global_invocation_id) gid : vec3u,
    @builtin(local_invocation_id) lid : vec3u,
    @builtin(local_invocation_index) lidx : u32,
) {
    // Hoisted once per invocation — the source-style candidate reloaded these
    // 1×1 texels inside every reduction tap, which dominated its cost.
    let frameInfo = textureLoad(exposureTex, vec2i(0), 0);
    frameReset = hasFlag(FLAG_RESET) || hasFlag(FLAG_SHADING_PRIME) || frameInfo.a > 0.5;
    let hostPrev = textureLoad(exposurePrevTex, vec2i(0), 0).b;
    let hostRatio = select(1.0, frameInfo.b / hostPrev, hostPrev > 1.0e-4 && frameInfo.b > 1.0e-4);
    let conditioning = max(frameInfo.r, 1.0e-4);
    // Block memory is kept free of both exposures, so it survives their changes.
    let memoryScale = 1.0 / (conditioning * select(1.0, frameInfo.b, frameInfo.b > 1.0e-4));

    //* Block Sums + Luma History (4×4 render block per thread, by 2×2 quads)
    let origin = vec2i(gid.xy) * 4;
    var sums1 = vec4f(0.0);
    var votes1 = vec4f(0.0);
    var moving1 = false;
    for (var i = 0; i < 4; i++) {
        let quad = readQuad(origin + vec2i(i & 1, i >> 1u) * 2, hostRatio, conditioning);
        sums1 += quad.sums;
        votes1 += quad.votes;
        moving1 = moving1 || quad.moving;
    }
    tileSums[lidx] = sums1;
    tileMoving[lidx] = select(0.0, 1.0, moving1);
    tileVotes[lidx] = votes1;
    workgroupBarrier();

    // Grid guards sit AFTER the barrier: every invocation must reach it
    // (uniform control flow), and out-of-range texture writes above are no-ops.
    if (any(vec2f(gid.xy) >= C.renderSize)) { return; }
    let outputSize = vec2u(textureDimensions(shadingChangeOut));
    if (any(gid.xy * 2u >= outputSize)) { return; }

    //* Coarse Sums (workgroup-local: 8×8 render)
    let base2 = (lid.xy / 2u) * 2u;
    var sums2 = vec4f(0.0);
    var moving2 = 0.0;
    var votes2 = vec4f(0.0);
    for (var i = 0u; i < 4u; i++) {
        let index = (base2.y + (i >> 1u)) * 8u + base2.x + (i & 1u);
        sums2 += tileSums[index];
        moving2 = max(moving2, tileMoving[index]);
        votes2 += tileVotes[index];
    }

    //* Block Memory — one thread per block advances it: each its own 4×4, and the
    //* top-left of four their 8×8. Ping-ponged, so no read races a write.
    let midRows = i32(ceil(C.renderSize.y / 4.0));
    let midCoord = vec2i(gid.xy);
    let coarseCoord = vec2i(gid.xy / 2u) + vec2i(0, midRows);
    let midWords = textureLoad(blockMemoryIn, midCoord, 0);
    let coarseWords = textureLoad(blockMemoryIn, coarseCoord, 0);
    let midMean = sums1.x / 16.0 * memoryScale;
    let coarseMean = sums2.x / 64.0 * memoryScale;
    textureStore(blockMemoryOut, midCoord, memoryUpdate(midWords, midMean, moving1));
    if (all((lid.xy & vec2u(1u)) == vec2u(0u))) {
        textureStore(blockMemoryOut, coarseCoord, memoryUpdate(coarseWords, coarseMean, moving2 > 0.5));
    }

    //* Relight — from the 16×16 tile around the block as well.
    let base3 = (lid.xy / 4u) * 4u;
    var votes3 = vec4f(0.0);
    for (var i = 0u; i < 16u; i++) {
        votes3 += tileVotes[(base3.y + (i >> 2u)) * 8u + base3.x + (i & 3u)];
    }
    var stops = relightStops(votes1, votes2, votes3);
    // Where the jump is an ordinary one, follow the drift instead.
    let tileCoarse = vec2i(gid.xy / 4u) * 2 + vec2i(0, midRows);
    var ordinary = 0.0;
    var drift = 0.0;
    var usual = 0.0;
    for (var block = 0u; block < 4u; block++) {
        let corner = vec2u(block & 1u, block >> 1u);
        let index = (base3.y + corner.y * 2u) * 8u + base3.x + corner.x * 2u;
        if (max(max(tileMoving[index], tileMoving[index + 1u]), max(tileMoving[index + 8u], tileMoving[index + 9u])) > 0.5) { continue; }
        let mean = (tileSums[index].x + tileSums[index + 1u].x + tileSums[index + 8u].x + tileSums[index + 9u].x) / 64.0;
        let weight = tileVotes[index].w + tileVotes[index + 1u].w + tileVotes[index + 8u].w + tileVotes[index + 9u].w;
        let words = textureLoad(blockMemoryIn, tileCoarse + vec2i(corner), 0);
        let trend = relightTrend(words, mean * memoryScale);
        ordinary += weight * trend.x;
        drift += weight * trend.x * trend.y;
        usual += weight * trend.x * trend.z;
    }
    drift /= max(ordinary, 1.0e-6);
    usual /= max(ordinary, 1.0e-6);
    drift *= smoothstep(RELIGHT_LO, RELIGHT_HI, abs(drift));
    drift *= smoothstep(RELIGHT_DRIFT_LO, RELIGHT_DRIFT_HI, abs(drift) / max(usual, 1.0e-6));
    stops = mix(stops, drift, ordinary / max(votes3.w, 1.0e-6));
    textureStore(relightOut, midCoord, vec4f(exp2(stops) - 1.0, 0.0, 0.0, 0.0));

    //* Resolve — strongest floor-gated mean-ratio across the coarse scales.
    let response = max(
        scaleResponse(sums1, 16.0, SHADING_FLOOR_MID, midWords, midMean, moving1),
        scaleResponse(sums2, 64.0, SHADING_FLOOR_COARSE, coarseWords, coarseMean, moving2 > 0.5),
    );
    // The guide keeps a texel per 2×2 (docs/temporal-guides.md).
    let value = vec4f(response, 0.0, 0.0, 1.0);
    let texel = vec2i(gid.xy) * 2;
    textureStore(shadingChangeOut, texel, value);
    textureStore(shadingChangeOut, texel + vec2i(1, 0), value);
    textureStore(shadingChangeOut, texel + vec2i(0, 1), value);
    textureStore(shadingChangeOut, texel + vec2i(1, 1), value);
}
`,
);
