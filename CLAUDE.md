# @pmndrs/upscaler — Claude Code Instructions & Handoff

FSR1 spatial + FSR2/3-style **temporal** upscaling for three.js `WebGPURenderer`, as hand-written **WGSL compute passes**. WebGPU-only, TypeScript, no TSL, no WebGL fallback. Extracted from the homefig monorepo into this standalone repo (`pmndrs/upscaler`).

---

## ⚠️ READ FIRST: current status

**The pipeline now runs correctly on a real GPU** (verified 2026-07-07 on Apple Metal-3
via headless Chrome + CDP). All four bench modes — native, bilinear, FSR1 spatial, FSR3
temporal — render correctly, and all four debug views (motion vectors, disocclusion,
depth, accumulation age) are validated. First-GPU-boot surfaced exactly two bugs, both
now fixed (see "landmines defused" #7–#8 below).

**Renamed to `@pmndrs/upscaler`** (2026-07-10, for the move to the Poimandres org):
every public `FSR3*`/`fsr3*` identifier dropped the AMD product mark — `Upscaler`,
`UpscalePass`, `UpscalerNode`, `upscale()`/`upscaleScene()`/`upscaleSpatial()`,
`QualityMode`/`DebugView`, `UpscalerConfig`/`DispatchInputs`/`RuntimeSettings`/`UpscalePath`.
**Attribution stays** — `LICENSE` keeps AMD's MIT notice, the README credits FidelityFX
FSR (nominative fair use), and internal WGSL port names (`FsrEasuF`, `FsrConstants`,
`FLAG_*`) are kept verbatim for provenance. Re-verified on GPU the same day (bench all
modes + examples 01/05/07/09) under the new names; the reactive-on-node + external-exposure
features shipped this session are GPU-clean too.

Still true: the unit tests are GPU-free (pure math + shader-string structure); the
fidelity/tuning of the temporal path (accumulation, disocclusion thresholds, motion
convention) is correct enough to render cleanly but **not tuned** — the "landmines still
live" section remains the guide for visual regressions.

**Parity program concluded (2026-07-21):** the three source-style FSR 3.1.5 candidate
graphs were GPU-verified and A/B-benchmarked against production — **+36% / +6.5% /
+76% GPU compute with no visual win**; none adopted. Consumer-facing rationale in
`docs/research/PARITY.md`; evidence + decisions in `bench/docs/PARITY-DECISIONS.md` /
`PARITY-CANDIDATES.md`. **Post-parity
items 1–3 landed the same day** (see `bench/docs/NEXT-STEPS.md` for evidence):
(1) RCAS now sharpens in conditioned tonemap space, inverting once — **−34% RCAS,
−5.7% total** with capture-identical output; the old form is frozen as
`RCAS_PER_TAP_SHADER` under the `rcas-fsr315-limiter` bench identity. (2) Host
pre-exposure (`preExposureTexture`) is honored end-to-end — DeltaPreExposure history
correction + host-invariant auto-exposure metering, validated on the new **Q11**
scenario, byte-identical when absent. (3) The reconstruct pass uses AMD's
viewport/depth-scaled disocclusion (per-tap confidence voting) inside the fused
single pass — **superseded 2026-10-05 (issue #67)** by the reconstructed-previous-depth
scatter + separate depth clip; see "landmines defused" #11. **Item 4 (the multi-scale shading-change detector) landed the same session**: the
3×3-neighborhood shading heuristic is replaced by `shadingChange.ts` — a fused
multi-scale block-mean detector (0.044 ms, 5× cheaper than the candidate's
two-pass form, measurably fewer false positives under motion; five GPU tuning
iterations documented in NEXT-STEPS). Nothing from the parity program remains
open. Candidate
A/B runs: `node scripts/run-benchmark.mjs --smoke --variant <A> --comparison <B>`
(see `--help`).

If you touch shaders/passes, re-verify on a real GPU. A dependency-free way to do it
headlessly (no Playwright): launch Chrome with `--headless=new --enable-unsafe-webgpu
--remote-debugging-port=N`, drive it over the DevTools Protocol (Node 22 has a native
`WebSocket`), collect `Log.entryAdded` (WGSL validation errors surface here) +
`Runtime.consoleAPICalled`, and `Page.captureScreenshot`. lil-gui dropdowns are real
`<select>` elements you can set + dispatch `change` on to flip modes/debug views.

```bash
pnpm install
pnpm dev           # http://localhost:5199 — open in Chrome/Edge 113+ (real WebGPU)
```

When something breaks after an edit, expect failures in this order of likelihood:
1. **WGSL validation errors** at pipeline creation (binding types, storage formats, struct layout). The browser console prints exact line/column — these are quick.
2. **Bind-group / layout mismatches** — a pass's `createBindGroup` entry order must match its WGSL `@binding` order.
3. **Visual wrongness** even when it runs: black output, garbage history, smearing, wrong colors. Use the debug views (below) to localize before touching shader math.

Don't trust "it builds" as "it works." Drive the real bench.

Bench caveat (measured 2026-07-21): benchmark runs launched from a scratchpad
**git worktree** read ~3× slower absolute GPU times, uniformly across all passes
(the GPU never leaves its low power state — likely cold-vite frame delivery).
A/B comparisons *within* that environment are valid; never compare worktree
absolutes against repo-run records. Also: a `node_modules` **symlink** in a
worktree isn't matched by the root `.gitignore`'s `node_modules/` pattern
(trailing slash ≠ symlink) and crashes the benchmark's working-tree digest —
`.git/info/exclude` carries a slash-less `node_modules` entry for this.

---

## Commands

```bash
pnpm dev           # interactive bench (Vite, port 5199)
pnpm examples      # standalone example gallery (Vite, port 5300)
pnpm test          # vitest — jitter math, quality presets, WGSL module assembly
pnpm typecheck     # tsc --noEmit
pnpm lint          # eslint
pnpm build         # library build → dist/ (vite lib + tsc declarations)
pnpm verify:packed-subpaths   # packed tarball: per-subpath engine isolation + one consumer per engine (GPU-free)

# pnpm installs and runs (strict node_modules: an undeclared import fails). The
# npm CLI still packs, versions and publishes (Trusted Publishing is npm OIDC);
# scripts reach it through scripts/npm-command.mjs, never via npm_execpath under pnpm.

# Releasing (docs/releasing.md). Merges to main NEVER publish. Releases need no
# local step: Actions → Publish to npm → Run workflow (version: auto | patch |
# minor | major | X.Y.Z, optional preid), or a vX.Y.Z tag on main (e.g. Releases →
# Draft a new release). Both run .github/workflows/publish.yml. Optional local path:
npm run release -- --dry-run   # next version from Conventional Commits + included commits
npm run release                # gate → `npm version` commit + annotated tag (local only)
# Agents: NEVER push a v* tag, run/dispatch the publish workflow, or pass
# `npm run release -- --push` unless the maintainer explicitly asks.

# How to run/read a benchmark, the Q0-Q20 (+Q30) scenario catalogue, and the device
# setup: bench/docs/BENCHMARKING.md

# Still-scene convergence meter (GPU, headless Chrome + CDP): consecutive +
# same-jitter-phase frame diffs plus debug-view PNGs on a deterministic
# scenario. Q12 = cornell + point-light shadow dither (consumer report 3 repro).
node scripts/measure-convergence.mjs --scenario Q12 --ratio 2

# The same for ALPHA: drives examples/15-transparent-canvas frozen + still and
# reads the output texture back (exact alpha, no compositing). --settings merges
# RuntimeSettings, e.g. '{"detectShadingChanges":false}' to isolate the detector.
node scripts/measure-alpha-convergence.mjs --ratio 3

# Dark-scene HDR highlight ceiling (issue #49): emissive 0.25–64 squares in
# three sizes, exact rgba16float readback vs native, per conditioning exposure.
node scripts/measure-exposure-ceiling.mjs --exposures auto,80,8,1

# Exposure metering A/B (NEXT-STEPS §16): frozen single-lane form vs the
# 64-lane tree sum: cold compile time, f16/f32 readback deltas on synthetic
# inputs and per-frame exposure on bench scenes, ABBA GPU timestamps.
node scripts/measure-exposure-parallel.mjs

# GPU-timing overhead (issue #70): wall-clock throughput with gpuTiming on vs
# off, ABBA-interleaved with a noise floor. A 4th condition field decomposes the
# cost (writes | resolve | sampled:N | none = A/A control). Needs a quiet GPU;
# the clean run is still owed — protocol in bench/docs/NEXT-STEPS.md §13.
node scripts/measure-timer-overhead.mjs --conditions temporal:2:dispatch,temporal:2:dispatch:none --attach-only

# Split frame in one host encoder (issue #96): encodeGuides + encodeUpscale in
# one submit vs two submits, exact output + dilated-depth readback. --software
# runs it on Chrome's SwiftShader adapter (no GPU needed; the comparison is exact).
node scripts/verify-split-encoder.mjs

# Receding-camera disocclusion (issue #67): Q19 (dolly back/forward, orbit,
# slide, scene receding under a still camera) through the disocclusion and
# accumulation-age views, per variant, summarized per segment.
node scripts/measure-receding-disocclusion.mjs --variants baseline,reconstruct-cross-frame-v1

# Upscaler motion probe (EXPERIMENTAL): the bench's consumer of @pmndrs/motion-vectors
# (npm devDependency): warping error per upscale path and velocity source (three,
# the package's node, camera motion from depth), the GPU cut detector, and cut
# resets on Q19/Q10. The motion lab itself lives in pmndrs/motion-vectors.
node scripts/measure-motion-upscaler.mjs

# Reset correctness + the GPU reset signal (issue #102): Q10's cut through four
# reset modes (none / scripted reset:true / resetTexture = @pmndrs/motion-vectors'
# CutDetector flag / an all-zero resetTexture), exact output hashes per frame;
# `mode@split`, `mode@guides` cover the split frame and the guides path.
node scripts/measure-reset-signal.mjs --modes none,scripted,gpu,zero,gpu@split

# Late optional passes (NEXT-STEPS §18): holds the shading detector / every-texel
# metering until --release (a slow DXC compile) and diffs vs always-ready and vs
# the old restart, per frame. --toggle a,b re-enables detectShadingChanges instead.
node scripts/measure-late-ready.mjs --scenario Q10 --hold shadingChange,everyTexel --release 40

# Flicker UNDER MOTION (reference-free): WarpingError on the output, judged through
# the package's MotionVectors node, per Q19/Q4/Q3 segment. The still-scene meters'
# motion counterpart; --comparison A/Bs two bench variants in one run (~1 min).
# It reads SHARPER as WORSE (bilinear warp; the 2×2 reference reads above native):
# A/B with --judge display --warp error (error vs the reference is warped; NEXT-STEPS §20).
node scripts/measure-motion-stability.mjs --modes native,bilinear,spatial,temporal --heat

# Linear view-depth input (issue #97): the raw example's scene fed as hardware
# depth and as every linear/re-encoded form, exact guide + output readback vs
# positive linear r32float; then reconstruct's GPU time per mode (ABBA).
node scripts/verify-linear-depth.mjs

# History-resample overshoot (issue #118): Q20 (dim wall, HDR hot spots, camera
# pan), exact output + history readback; hot = output above 4x the still max,
# per condition (auto / fixed exposure). Must read 0 hot pixels.
node scripts/measure-history-overshoot.mjs --conditions 'auto;fixed'

# Forced conditioning-exposure step (issue #99): fixed exposure E0 -> E1 on a
# still scene, rgba16float output vs a run at E1 throughout (an ideal
# accumulator shows nothing). Pre-#99: --variant accumulate-uncorrected-conditioning-v1.
node scripts/measure-exposure-step.mjs --scenario Q12 --steps '1>4;4>1;1>1.1'

# Disocclusion guide vs exact ground truth (issue #102): rasterized truth
# (ids + world positions + visible-surface planes under the same jittered
# projection), #102's classes (interior / band / wrong-surface) per variant on
# Q3/Q4/Q19/Q30 (Q30 = dense procedural geometry), plus the output's error vs a
# 2x2 reference per class. --validate checks the truth itself (Q1 still, slide).
node scripts/measure-disocclusion-truth.mjs --validate --error Q3,Q19,Q30

# Sub-pixel emitter retention (issue #51): Q17 per-emitter output energy vs the
# input's own coverage, flicker, lock/disocclusion/shading activity and a
# switch-off ghost. Use auto-exposure off for attribution (AE pins at its cap here).
node scripts/measure-emitter-retention.mjs --settings '{"autoExposure":false}'
```

CI (`.github/workflows/ci.yml`) runs lint → typecheck → test → build → `verify:packed-guides` (build-only) → `verify:packed-subpaths` on push/PR. The last one packs the tarball, checks each subpath's JS + `.d.ts` import graph names only its own engine (`/core`: none), and typechecks + bundles a fresh consumer per engine with **only** that engine installed — so an engine import leaking into another subpath (e.g. three into the shared chunk) fails CI. No GPU in CI, so tests are deliberately GPU-free (pure math + shader-string structure). **Keep it that way** — don't add tests that need a device to CI; they'll hang or fail.

---

## Repo layout

pnpm workspace. One package is published (`@pmndrs/upscaler`, the repo root); the
engine code lives in private workspace packages that the root build bundles in.

```
src/                   — the PUBLISHED package's entries only (re-exports, no logic)
  index.ts             — `@pmndrs/upscaler` → the three surface (back-compat)
  three.ts             — `@pmndrs/upscaler/three`
  core.ts              — `@pmndrs/upscaler/core` (engine-free UpscalerCore for raw WebGPU / new adapters)
packages/
  core/                — @pmndrs/upscaler-core (private): engine-free, GPUDevice-only.
                         MUST NOT import three (or any engine).
    src/index.ts       — public core surface (`@pmndrs/upscaler/core`)
    src/UpscalerCore.ts — THE pass orchestration (start here): GPUDevice + GPUTexture inputs +
                         plain FrameCamera data; publishes output/guides through a TextureAllocator
    src/MomentsCore.ts — the standalone moments pass on a bare device
    src/textures.ts    — TextureAllocator / CoreTexture: the engine seam for published textures
    src/types.ts       — QualityMode, DebugView, UpscalerConfig, RuntimeSettings, FrameCamera, and the
                         dispatch/guide types generic over the engine's texture type
    src/math/          — halton, jitter sequencing, resolution presets (all unit-tested)
    src/shaders/
      common.ts        — shared WGSL chunks: FsrConstants UBO, color/depth/tonemap helpers, FLAG_* bits
      wgsl.ts          — assembleShader() dedup concatenator (WGSL has no #include)
      blit / easu / rcas / reconstruct / shadingChange / accumulate / luminancePyramid / generateReactive / debug .ts  — the passes
      reconstructVariants.ts — bench-only: frozen pre-#67 cross-frame depth clip + its camera-compensated variant (never imported by the library)
      README.md        — per-pass fidelity vs FidelityFX reference + debugging guide
    src/internal/
      ConstantsBuffer.ts — CPU writer for the FsrConstants UBO (layout MUST match common.ts)
      ComputePass.ts   — thin compute-pipeline + bind-group wrapper
      EveryTexelExposure.ts — every-texel auto-exposure metering on @pmndrs/downsampler (renders ≤ 2^19 texels)
      GpuTimer.ts      — timestamp-query profiler (degrades to no-op)
  three/               — @pmndrs/upscaler-three (private): the three.js WebGPURenderer adapter
    src/index.ts       — the three public surface (what `@pmndrs/upscaler` exports)
    src/Upscaler.ts    — the three low-level API: wraps UpscalerCore (texture lookup, camera jitter, FrameCamera)
    src/MomentsPass.ts — three wrapper over MomentsCore
    src/UpscalePass.ts — high-level public drop-in (MRT/jitter/present recipe; ex-UpscalePresenter)
    src/UpscalerNode.ts — the same recipe as TSL nodes: upscale(color, depth, velocity, camera), upscaleScene(), upscaleSpatial()
    src/types.ts       — three-texture dispatch/guide types; re-exports core's enums/config
    src/math/viewOffset.ts — jitter ↔ camera.view composition
    src/internal/threeWebGPU.ts — getDevice() / getGPUTexture(): the three-internals bridge
    src/internal/textureAllocator.ts — the core's allocator for three (StorageTexture + initTexture)
  babylon/             — @pmndrs/upscaler-babylon (private, EXPERIMENTAL): Babylon.js WebGPUEngine adapter
    src/Upscaler.ts    — wraps UpscalerCore: InternalTexture lookup, jitter via Babylon's TAAMaterialManager
                         (clip-space plugin → camera + velocity stay jitter-free), flushFramebuffer() before each submit
    src/FrameGraphUpscaleTask.ts — the frame-graph task (owns the jitter window; declares inputs as task dependencies)
    src/internal/babylonWebGPU.ts — the two private Babylon fields (engine._device, _hardwareTexture.underlyingResource)
    src/internal/conventions.ts — flipped-RTT jitter sign + motionScale [-1,-1] + FrameCamera (docs/babylon.md)
    src/internal/textureAllocator.ts — wrapWebGPUTexture + updateWrappedWebGPUTexture (the wrap alone has no sampling view)
  pixi/                — @pmndrs/upscaler-pixi (private, EXPERIMENTAL): pixi.js v8 WebGPURenderer adapter, spatial path verified
    src/Upscaler.ts    — wraps UpscalerCore: getGpuSource() lookup; dispatch() between renders, encode() inside one
                         (finishRenderPass + pixi's frame encoder); the temporal path needs app-supplied depth/motion/FrameCamera
    src/internal/textureAllocator.ts — storage TextureSource, autoGarbageCollect off, freed with unload() (destroy() warns)
bench/                 — Vite test bench (own vite.config.ts, own tsconfig include)
  src/main.ts          — boot, UI state, stats, render loop
  src/BenchPipeline.ts — render target + velocity MRT wiring, dispatch, present quad (THE integration reference)
  src/BenchScene.ts    — aliasing-torture scene
  src/BenchUI.ts       — lil-gui panel
examples/              — standalone example gallery (own vite.config.ts, port 5300)
  shared/UpscalePresenter.ts — re-export shim of the library's UpscalePass (used by 01–05; 15 imports UpscalePass directly)
  shared/boot.ts, props.ts — WebGPU bootstrap + shared scene props
  01-hello … 16-spatial-node — single-purpose demos (see examples/README.md).
                         07/08 = the upscaleScene() node; 09 = the composable upscale()
                         node driving a full SSGI+SSR stack in one post graph; 16 =
                         upscaleSpatial().
  webgpu/hello         — no engine: `@pmndrs/upscaler/core` on a bare GPUDevice (one-submit encode);
                         the executable reference for docs/engine-contract.md
  babylon/hello        — the Babylon adapter in a frame graph (geometry renderer → FrameGraphUpscaleTask → image processing)
  pixi/hello           — the pixi adapter: half-res AA RenderTexture → FSR1 → Sprite (spatial/bilinear/native)
  pixi3d/hello         — the same under a pixi-3d View3D (`@pixi/3d` from npm, a devDependency)
docs/                  — maintained consumer/contributor docs (index: docs/README.md);
  research/            — live research (PARITY.md, PAPER-NOTES.md)
  archive/             — historical specs/handoffs/plans, NOT normative
```

**Packaging rules (the monorepo split, 2026-10; plan: core + three/babylon/pixi adapters):**
- Workspace packages export TypeScript **source** (`exports: { ".": "./src/index.ts", "./*": "./src/*.ts" }`) — no per-package build. Cross-package imports use the package name (`@pmndrs/upscaler-core/shaders/rcas`), never a `../../packages/...` relative path.
- The root build (`vite.config.ts` multi-entry + `rollup.dts.config.mjs`) bundles the private packages into `dist/` with one shared chunk, so every subpath sees the same classes. `scripts/verify-artifacts.mjs` fails the build if `dist/` names an `@pmndrs/upscaler-*` package (a consumer could not resolve it).
- A new public subpath = a `src/<name>.ts` entry + `package.json` `exports` + both build configs' inputs + `tsconfig.json` `paths`.
- `packages/core` must stay engine-free: anything that needs `three` belongs in `packages/three`. Its one runtime dependency, `@pmndrs/downsampler` (engine-free, zero deps), is a `dependency` of the published package too, **pinned to exactly `0.1.1`** (its generated WGSL is our exposure metering: a bump re-runs NEXT-STEPS §17's checks, or shows the generated WGSL and layout are byte-identical, as 0.1.0 → 0.1.1 was on 2026-11-28), and **external** in both builds (`verify-packed-subpaths` allows `@pmndrs/downsampler/webgpu` from every entry and installs it in each consumer). Core uses only its pure generator (`createScalarKernel`), never the `ScalarReduction` class, which compiles synchronously. An eslint `no-restricted-imports` rule fails on three/Babylon/pixi (or another workspace package) imported from core.
- `docs/engine-contract.md` is the core's contract for any driver (device, inputs, `FrameCamera`, jitter + motion conventions, allocator, submit order); a change to any of those updates it. GPU-verified on `examples/webgpu/hello` 2026-10-19 (all four modes + debug views clean; jitter sign A/B'd against native: the documented sign 13.6 mean-abs vs native, flipped 16.7 ≈ bilinear 16.2).
- **Babylon adapter (experimental, 2026-10-19, `docs/babylon.md`):** inputs stay in Babylon's Y-flipped render-target layout (no flip pass) — the jitter clip offset is `(−2x/w, −2y/h)` and `motionScale` is `[-1, -1]` for Babylon's LINEAR velocity (`0.5·(prev − cur)` NDC). Both signs are GPU-verified (jitter A/B vs native: 14.2 mean-abs, flipped 16.7, bilinear 15.1; motion: disocclusion thin trailing edges under orbit). If Babylon ever stops flipping RTTs (`_ubInvertY`), both invert. Jitter goes through `TAAMaterialManager` (never the camera — a projection jitter leaks into Babylon's velocity, which uses the jittered `scene.getTransformMatrix()` for both endpoints). `@babylonjs/core` and `three` are optional peers of the facade.
- **pixi adapter (experimental, 2026-10-19, `docs/pixi.md`):** public pixi API only. pixi submits one encoder per `renderer.render()` (in `postrender`), so `dispatch()` (own submit) goes *between* renders; inside a render use `encode()`. A pixi `Application` renders its own `app.stage` after ticker callbacks — present the output on a Sprite in `app.stage`, or a manual `renderer.render` to the canvas gets overwritten (black frame). `renderer.extract` can't read float textures (reads zeros) — check rgba16float targets by drawing them into an rgba8 RT. pixi-3d (`@pixi/3d`, [pixijs/3d](https://github.com/pixijs/3d)) went public on npm at 0.1.0 (2026-11-12) and is an ordinary devDependency; the closed-beta vendor setup is gone. Don't `await app.init()` at a module's top level in a pixi-3d page (production-build deadlock, `docs/pixi.md`).
- Adapters are thin: an engine's `Upscaler` resolves its textures to `GPUTexture`s, fills a `FrameCamera`, applies `core.beginFrame()`'s jitter to its camera, and passes an allocator. Logic that doesn't need the engine goes in core. Bench-only knobs (`_rcasShader`, `_crossFrameReconstruct`, …) stay `_`-prefixed internal options on both layers and are never exported from an index.

Read `packages/core/src/UpscalerCore.ts`, `packages/three/src/Upscaler.ts` and `bench/src/BenchPipeline.ts` together first — the last is the canonical example of how the three `Upscaler` (a thin wrapper over the core) is meant to be driven. `examples/shared/UpscalePresenter.ts` is the same recipe packaged as a reusable helper; `examples/06-screenspace-gi` is the reference for feeding FSR3 the output of a TSL post-processing graph (GTAO/SSR/SSGI) rendered at reduced resolution.

---

## Architecture (the load-bearing decisions)

- **Raw WebGPU on three's device.** We grab `renderer.backend.device` and dispatch our own compute passes on our own `GPUCommandEncoder`, submitted **between** three's scene render and the presentation draw. Queue ordering guarantees correctness with zero explicit sync. Not TSL — deliberately, so the WGSL reads like AMD's originals and we control performance.
- **three internals we depend on** (all in `packages/three/src/internal/threeWebGPU.ts`, verified against **three r184**, re-verified on **r186.1** 2026-10-02 and **r187.0** 2026-11-20):
  - `renderer.backend.device` → the `GPUDevice`
  - `renderer.backend.get(texture).texture` → the raw `GPUTexture` behind a three texture
  - These are **private**. `threeWebGPU.ts` throws loudly if the shape changes. **If you bump three, re-verify these two accessors first** — they're the most likely thing to break on upgrade.
- **Output is a three `StorageTexture`** — the upscaler writes into it, the caller samples it like any texture. Presenting is ordinary three code (a fullscreen quad).
- **One 256-byte constants UBO layout** (`ConstantsBuffer` ↔ `WGSL_CONSTANTS` in `common.ts`), bound at `@group(0) @binding(0)` in every pass. `UpscalerCore` keeps **two buffers, one per frame stage** (#96): the guides passes (reconstruct, depth clip) bind `_constantsEarly`, everything after binds `_constantsLate`, each written once per frame. `queue.writeBuffer` lands before anything in an encoder executes, so with one shared buffer a split frame recorded into a single encoder ran its guides on the upscale stage's constants. A new pass must bind the buffer of the stage that encodes it (`UpscalerCore.test.ts` checks every bind group; `scripts/verify-split-encoder.mjs` checks it on a device). **The two layouts must stay byte-for-byte in sync** — f32/u32 indices in `ConstantsBuffer.ts` map to documented byte offsets in the WGSL struct. If you add/reorder a field, change **both** or everything silently corrupts.
- **Color spaces:** temporal accumulation happens in invertible-tonemap space (`c/(1+max(c))`, FSR2's firefly guard), then RCAS/blit reverse that conditioning and write `rgba16float` in the caller's linear/HDR domain. The upscaler never applies ACES, an output transfer function, or another presentation transform. EASU leaves its caller-provided input domain unchanged. Presentation belongs to the consuming renderer/post graph. **Spatial RCAS conditions too:** FSR1's limiter assumes [0,1], so on EASU's linear/HDR output `hitMax` disabled sharpening wherever the cross ring straddled 1.0 (and divides 0/0 on a flat 1.0 ring). Production RCAS conditions the spatial taps with the same invertible tonemap, then inverts once, anchored on the linear center and capped (see the lobe ceiling below). Raw input is unbounded, and without those two guards it clips at ~1000 and turns isolated peaks into ~1000× fireflies. See `packages/core/src/shaders/README.md` → "RCAS load domain (spatial path)". **Temporal RCAS shares the gain cap (issue #32, 2026-10-02).** Pre-exposure does not bound a peaky history (first frame, reset, disocclusion, a sub-pixel emitter that only rasterizes on some jitter phases). The uncapped single inversion turned these into fireflies: 1754 from a lone 16 on the first frame, and 316 / 423 on converged Q1 / Q2 highlights whose neighbours read ~5 / ~11. 8-bit captures can't see this regression (everything above ~4 saturates white under ACES), so read back the rgba16float output. **Both caps are now one lobe ceiling (issue #50, 2026-10-03).** Below the firefly range, the single inversion still overshot converged HDR plateau edges by ~2×: a 64 plateau corner read 127 at sharpness 1, where linear RCAS reads 64–87 (≤ 1.36×). Post-#55 history: the fix reads 1.61–1.73× at sharpness 1 and 1.30× at 0.8. The conditioned limiter keeps the result below conditioned 1, which is linear infinity. Both paths now cap at the conditioned lobe applied in linear space against the darkest ring tap: `eLin + 4·|lobe|·rcpL·max(eLin − inv(mn4), 0)`. With a non-negative ring min it is never looser than the old `maxGain` cap, which it replaces. A uniform ring makes it exact linear RCAS; brighter ring taps loosen it. Bench Q0/Q1/Q2/Q12 change 35–2745 of 921,600 px per frame (≤ 22/255 presented) and stay bit-exact elsewhere; the cost is ~+5% RCAS (frame-paired). Don't swap it for a "renormalize HDR neighbourhoods to white 1" scheme. Auto-exposure puts ordinary highlights above exposed 1, so that scheme moved ~8% of pixels, and a history texel at ~1 inverted to f16 max (`bench/docs/NEXT-STEPS.md` §12).
- **Jitter/velocity:** projection is jittered through the camera's view offset (same mechanism as three's TRAA). Motion vectors must be **jitter-free**, so the scene's `velocity` node gets `upscaler.unjitteredProjectionMatrix` (a stable Matrix4 instance whose contents refresh each `beginFrame`). Since r187 (three#34565) `VelocityNode` copies that matrix into its own per-camera uniform once per `NodeFrame` frame, at its first draw — so `beginFrame` must run before the frame's first velocity draw (both surfaces already do; a still-camera Motion Vectors view is the check). The same per-frame cache means a `velocity.setProjectionMatrix(...)` swap mid-frame only lands next frame: when `UpscalerNode._setJitterActive` flips jitter ownership (a view-offset conflict appearing or clearing), that frame's motion still uses the previous projection — at most one frame of slightly wrong motion, accepted. **The jitter composes with an app-set view offset** (tiled/multi-screen: `math/viewOffset.ts` scales it by `view.width / renderWidth` so it stays one render pixel) and `endFrame` restores the pre-frame `camera.view` exactly — never `clearViewOffset()` unconditionally, and never `setViewOffset()` (it also overwrites a perspective camera's `aspect`). The unjittered matrix keeps the app's offset. (three's own TRAA/TAAU still clobber an app offset.) **The public `jitter` / `jitterPrevious` / `jitterPhase` getters (#68) are the single source for the constants UBO's `jitter`/`jitterPrev`** — `_writeConstants` reads them, so what an app reads and what the shaders reconcile against cannot disagree; keep it that way. `beginFrame` advances before applying, so a fresh history starts at phase 1 (don't "fix" this: it shifts every recorded capture's phase alignment). **A frame only consumes a phase when it dispatches (#92):** a `beginFrame` with no `dispatch`/`encode`/`dispatchGuides`/`encodeGuides` before the next `beginFrame` (an on-demand overlay-only redraw: the node's pipeline hooks fire, `updateBefore` is held) is stepped back by that next `beginFrame` (`_frameUndispatched` → `JitterSequence.retreat()`), so `jitterPrevious` stays the phase the history holds; `resetHistory`/`configure` clear the flag. It is lazy on purpose — the imperative recipe calls `endFrame` *before* `dispatch`, so `endFrame` can't decide. Tests that step jitter must dispatch (`realFrame` in `Upscaler.jitter.test.ts`). The TSL node mirrors the value into `jitterNode` (a `_`-prefixed uniform behind a getter, so three's child walk doesn't adopt it) in its before-pipeline hook.

---

## Landmines already defused (don't re-break these)

These were discovered by reading three's source; they're non-obvious and easy to regress:

1. **MRT routes by texture `.name`.** `renderer.setMRT(mrt({ output, velocity }))` matches attachments to render-target textures *by name*. The RT's `textures[0].name` / `[1].name` **must** be `'output'` / `'velocity'`. See `BenchPipeline.configure`.
2. **`StorageTexture` defaults `generateMipmaps = true`** → three allocates a mip chain and the storage view breaks. The output texture sets `generateMipmaps = false`, and storage views are pinned to `{ baseMipLevel: 0, mipLevelCount: 1 }` (`_outputView()`). Keep both.
3. **Combined depth-stencil formats need a depth-only view** (`{ aspect: 'depth-only' }`) to bind as `texture_depth_2d`. `_encodeTemporal` branches on `format.includes('stencil')`.
4. **Reversed depth:** we read `renderer.reversedDepthBuffer` and set a flag; `linearizeDepth` in `common.ts` handles both conventions + ortho. If depth debug view is full-screen-flashing, this flag is the suspect.
5. **Present quad setup:** `depthTest/depthWrite/fog = false` on the quad material. The FSR output is linear/HDR, so the renderer's normal output transform should run when presenting to screen. The examples choose `ACESFilmicToneMapping` + `SRGBColorSpace`; library users own that policy.
6. **Bench Vite needs `build.target: 'esnext'`** — `main.ts` uses top-level `await renderer.init()`. Automated bench runs also pin three's internal animation loop off (`_animation.stop()` **and** a no-op `start()`): r187 restarts that loop from every `render()`/`compute()` (three#35278), and its rAF ticks advance the pinned `NodeFrame` ("Pinned NodeFrame expected frameId …").
7. **MRT output count must match the RT attachment count.** Rendering the scene into a `count: 2` `RenderTarget` while `setMRT(null)` (or an MRT without the velocity output) leaves **color attachment 0 unwritten → black output**. This is why non-temporal bench modes were black on first GPU boot. Fix: size the RT to the mode (temporal → `count: 2` + `mrt({ output, velocity })`; everything else → `count: 1` + `mrt({ output })`). See `BenchPipeline.configure`/`render`. **Any integration (incl. examples / `UpscalePresenter`) must keep these two counts in lockstep.**
8. **WGSL parses `a < b, c > d` as a template argument list.** `select(d < bestDepth, d > bestDepth, reversed)` failed to compile (`parsed as template list`). Wrap comparisons that put `<` … `>` in one expression in parentheses: `select((d < bestDepth), (d > bestDepth), reversed)`. Watch for this whenever a shader compares with both `<` and `>` nearby.
9. **WGSL reserves more keywords than you expect.** `target` is reserved (also `filter`, `sampler_state`, `enum`, `typedef`, `mat`, …) — a `let target = …` fails with `'target' is a reserved keyword`, and the whole pipeline then cascades into `Invalid ComputePipeline` / `Invalid BindGroup` warnings that hide the one real error. When a new pass invalidates the whole `upscale` command buffer, grep the console for `reserved keyword` / `parsing WGSL` first. (`luminancePyramid.ts` hit this on first GPU boot — `target` → `targetExposure`.) The structural unit tests can't catch this; only a real device parse does.

10. **three r186 removed `RenderPipeline.context`** (mrdoob/three.js#34025, issue #19). The node's jitter hooks used to assign `renderPipeline.context.onBefore/AfterRenderPipeline`; on r186 that throws in `setup()`. r186's contract: the TSL events `OnBeforeRenderPipeline`/`OnAfterRenderPipeline` (stack nodes — call them **inside `setup()`** or `Stack()` silently drops them) push into per-build callback arrays, and the node that offsets the camera claims `builder.context.renderPipelineState.viewOffsetOwner`. All of it lives in `internal/renderPipelineHooks.ts` (GPU-free tested): events are feature-detected off three's runtime `TSL` object from `three/webgpu` (never a named `three/tsl` import — that's a link error on r184/r185), with the r184/r185 context-slot path kept as a **deprecated fallback that warns once**. Rules a change must keep: (a) **first claimant wins** — if TRAA/TAAU/temporalReproject already owns the view offset, `upscale()` warns once and runs *un*jittered (`_jitterActive=false` → upscaler `jitter:false`, velocity projection released to the owner); never overwrite another node's hooks, never silently drop jitter; (b) callbacks are pushed, not assigned, so a re-setup against the same context data must not register twice (owner identity check → `'installed'`); (c) `_frameOpen` guards begin/end — r186 runs the before-callbacks *before* the material build that registers them, so the first frame after a rebuild gets an `endFrame` with no `beginFrame`; (d) when the node is built outside the pipeline graph (`'none'`, e.g. inside r185 TRAA's private resolve material) it warns and runs unjittered rather than pinning velocity to a never-refreshed matrix. GPU-verified 2026-10-02 on r186.1: examples 07/08/09/10/11/13 show exactly one upscaler callback per array, one begin/end per frame, 32 distinct jitter phases, view offset cleared after each render; a `traa(upscaleScene(...))` harness hits the conflict warning; r185.1 fallback renders with the deprecation warning. **r187 (2026-11-20, issue #23):** TRAA/TAAU now `build()` their inputs before claiming `viewOffsetOwner` ("register inputs ahead of consumers"), but `traa()` `convertToTexture`s its input into an RTT whose material builds outside the pipeline graph, so `traa(upscaleScene(...))` still has TRAA claim first and the conflict warning fires (GPU-verified, same as r186.1). r187 also deprecates `TempNode` (warns on every construction): both nodes extend `Node`, whose r187 `isCacheable` + `usageCount > 1` caching matches what `TempNode` did.

11. **The depth clip compares against a same-frame reconstructed previous depth (issue #67, 2026-10-05).** `reconstruct.ts` dilates and `atomicMin`-scatters this frame's linear depth (u32 bits — positive floats order like their bits) into the bilinear footprint of each pixel's previous position; a separate `DEPTH_CLIP_SHADER` pass gathers that footprint. Both sides are current-frame depths, so camera *and* object motion along the view axis cancel. The previous cross-frame form (current depth vs last frame's dilated depth) disoccluded every surface a camera moved away from — 97% of a frontal wall on a 0.3-unit dolly-out — and every object receding from a still camera; it is frozen as the `reconstruct-cross-frame-v1` bench identity (`reconstructVariants.ts`). Rules a change must keep: (a) scatter and gather use the **same footprint** — motion-only previous position (`uv − motion`, no jitter-delta term: any common offset cancels) and the same `DEPTH_TAP_WEIGHT_FLOOR`, or a pixel misses its own scatter; (b) the two scatter buffers ping-pong in `_encodeGuides` (encoded exactly once per frame, monolithic or split), start filled with `+inf` bits at allocation, and the depth clip empties its own slot of the *next* buffer **before** its off-screen early return — no clear dispatch exists, so a skipped write leaves a stale nearer depth that disoccludes next frame; (c) the 3×3 depth relief travels to the depth clip in `dilatedMotion.z` (a reserved guide channel). Cost on an idle GPU (#79): **+6 µs at ratio 3, +13 µs at ratio 2, +133 µs at ratio 1** (NativeAA, ~2.5× pixel-linear — likely the 8 MB ping-pong buffers spilling cache); essentially all pass-split overhead (second dispatch + barrier + round-trip of depth/motion); the atomics are ~free, and folding the clear into the depth clip removed a separate clear pass (NEXT-STEPS §15). The camera-matrix alternative (`reconstruct-camera-v1`, ~0 µs) fixes camera motion only. **Keep the relief widening and the best-tap vote (measured, #79):** dropping the relief adds 10–50% false motion disocclusion on slopes; upstream's weighted-mean vote rings *both* sides of every moving silhouette (2–8× the disocclusion). **Our tolerance is ≈2.8× tighter than upstream's** — `ffx_fsr2_depth_clip.h`'s `fHalfViewportWidth` is actually `length(RenderSize())` (the full diagonal), times `Kfov`; our port took the name literally. Loosening it measured only 3–6% fewer disoccluded pixels in motion, no regression; it needs the FOV in `FsrConstants` (re-fingerprints every shader), so fold it into the next UBO change. Under the scatter still scenes never disocclude, so Q1/Q12 can't separate depth-clip forms — gate them on Q19 motion segments (`--stride 1` for flicker).

---

12. **A reset is one GPU-side verdict, read by every pass that honours it (issue #102, 2026-11-20).** The depth clip used to ignore `FLAG_RESET`, so a reset frame's published `disocclusion` reflected same-frame reprojection (13 % of Q10's cut frame flagged instead of all of it); it now writes 1 everywhere on a reset. The optional `resetTexture` input (`.r > 0.5`, e.g. `@pmndrs/motion-vectors`' `CutDetector.flag`) is consumed with no readback: the depth clip reads it (binding 6), and the exposure pass (binding 7) folds it with `FLAG_RESET` into the exposure texel's **`.a`**, which shading change and accumulate read (`hasFlag(FLAG_RESET) || frameInfo.a > 0.5`) at zero extra fetches. No flag bit and no UBO change: an absent signal binds the zero dummy (`_reactiveDummy`, now allocated on every path incl. `guides`), which reads as "no reset". Rules: (a) a pass that honours `FLAG_RESET` must also honour the resolved signal — `shaders.test.ts` fails on a bare `hasFlag(FLAG_RESET)`; (b) the depth clip's next-buffer clear stays unconditional and first (the scatter holds no other cross-frame state, so that clear is what keeps a reset from leaking a stale nearer depth); the reset is applied as a store-time `select`, not an early return, so its fetch overlaps the pass's loads; (c) a split frame takes the signal at `dispatchGuides()` (`_frameResetSignal`) and the late stage reuses it unless `dispatchUpscale()` gets its own; (d) the depth-clip variants bind the same seven entries; (e) **every exposure form binds binding 7** — the 64-lane taps, the frozen serial identity `exposure-serial-v1` (`LUMINANCE_PYRAMID_SERIAL_SHADER`: its metering loop is frozen, but it shares `EXPOSURE_HEAD`/`EXPOSURE_PUBLISH`, so its fingerprint moved `30144ae9` → `a1719dab`, byte-identical to the pre-parallel production shader with the signal) and the every-texel/every-quad kernels (`@group(1)` binding 7 — the downsampler owns `@group(0)` — in `SHARED_ENTRIES` and `EveryTexelExposureFrame.reset`); the `.a` store lives only in `EXPOSURE_PUBLISH`, so `finish` inherits it (`shaders.test.ts` → "binds the signal in every exposure form"). Frozen bench identities keep their old reset handling by design: `shading-frame-pair-v1` (`bench/src/candidates/shaders/shadingChangeRange.ts`) reads bare `hasFlag(FLAG_RESET)`, and `reconstruct-cross-frame-v1` ignores resets — under a `resetTexture` they miss the GPU signal (accumulate/exposure still honour it). GPU-verified on Q10 (ratio 2): CutDetector-driven reset byte-identical to `reset: true` on all 120 frames, monolithic = split = guides path, absent/zero signal byte-identical to main.

13. **An optional pass switching in never restarts history (NEXT-STEPS §18, 2026-11-20).** The shading detector, every-texel metering and debug pass compile async outside `isReady`; `_startDispatch` used to set `_pendingReset` when one turned on (and on re-enabling `detectShadingChanges`), so a slow DXC compile popped the whole frame seconds into a session (Q10 mid-orbit: 97.7 % of pixels, mean 6.0e-3, max 0.81). Now `optionalPassTransition()` decides: the detector's first active frame sets `FLAG_SHADING_PRIME` (4096, declared only in `shadingChange.ts`) — the pass runs as on a reset (neutral compare → response 0, every block's memory restarts, luma history written) and accumulate gets `FLAG_SHADING_CHANGE` off that frame; the metering form just changes (the exposure eases from its stored value / holds in the dead-band); the debug view needs nothing. Measured switch-in frames: churn equal to always-ready (Q12/Q10 shading byte-identical or ≤6e-6); Q9/Q18 steps fire unchanged after priming. Only a step landing *on* the priming frame is missed by the detector (the clip handles it). Don't reintroduce a reset for "consistency" — the only genuine restarts are the first frame, `resetHistory()`/`configure()`, `reset`, `resetTexture`. Re-measure with `scripts/measure-late-ready.mjs`; the bench-only `_holdOptionalPass` hook fakes a late compile.

14. **Linear view depth is a reconstruct *pipeline variant*, not a flag (issue #97, 2026-11-27).** `UpscalerConfig.depthMode: 'linear'` takes a float texture whose `.r` is view distance. Binding 1 must change type (`texture_depth_2d` → `texture_2d<f32>`), so the mode has to select a pipeline at configure time anyway; a `FLAG_*` bit or UBO field would buy nothing and re-fingerprint every shader. `RECONSTRUCT_LINEAR_SHADER` is generated from `RECONSTRUCT_BODY` by exact-count `substitute()` calls that throw at module load on a miss, so a production edit to a substituted line fails loudly instead of shipping a variant that still reads hardware depth. Rules: (a) reconstruct is the **only** pass that reads scene depth (dilated depth is linear from there on). A new pass that reads raw depth needs a linear variant too; (b) `loadViewDepth` drops the sign bit (positive distance and negative view Z both work, no flag) and maps 0/inf/NaN to `C.depthNearFar.y` with **bit tests**, because a fast-math WGSL compiler may fold float NaN/inf compares; (c) the hardware path keeps its text, fingerprint (`193dec98`) and pipeline cache key. The pass name stays `upscale-reconstruct` for timing in both modes; the pipeline label is `reconstruct-linear`; (d) the bench cross-frame identities are hardware-only (`configure` throws). GPU-verified (`scripts/verify-linear-depth.mjs`, Apple Metal-3, 48 moving frames): standard-perspective hardware depth vs its linear conversion **bit-identical** in dilated depth, disocclusion and output; negative view Z and the guides path bit-identical; reversed perspective / ortho / reversed ortho and a 0/inf/NaN background within 1.5e-5 relative depth (encoding rounding). Reversed ortho is the one with visible output deltas: depth32float near 1 ties neighbouring texels, so dilation picks a different neighbour's motion. Q10 default path byte-identical to main on all 120 frames (`measure-reset-signal.mjs --reference`).

## Landmines still live (unverified — prime suspects when it misbehaves)

- **Deformed geometry needs another velocity source (2026-11-28, NEXT-STEPS §24).** three's `velocity` reports `positionNode`/morph/displacement deformation as motion; on bench Q21 the *held* deformers lose 5.4–5.8 dB PSNR and boil (tErr 3.9–4.2 vs 0.14 /255 per frame) — rigid objects are unaffected. `UpscalePass` / `upscaleScene()` / `upscale()` take `velocityNode` (`velocitySource.ts`): a node, or a producer `{ velocity, projectionMatrix, beginFrame? }` such as `@pmndrs/motion-vectors`' `MotionVectors.for(renderer)`, matched **structurally** — never import that package from `packages/*` (it stays a bench/examples devDependency). Rules: the MRT output stays named `velocity` (landmine #1); the surface sets the producer's `projectionMatrix` to `unjitteredProjectionMatrix` (`null` from `_setJitterActive(false)`, same as three's node) and calls `beginFrame()` once per upscaler frame (UpscalePass: per temporal `draw`; node: in the before-pipeline hook, so not with `jitter: false`). Default (three's `velocity`) is unchanged. Bench knob `?velocity=motion-vectors` (`--velocity` on measure-reference-quality / measure-motion-stability). The motion probe can't A/B three vs the node on deformers: installing the node patches the position stage three's velocity reads too.
- **Motion vector sign/scale.** `motionScale = (0.5, -0.5)` converts the `velocity` node's NDC delta to a UV delta, and reprojection is `prevUV = uv - motion`. **Corroborated against three's own `TAAUNode`** (2026-07-08), which uses the identical `velocity.xy * vec2(0.5, -0.5)` scale and `historyUV = uv - offset` reprojection, plus the same `setViewOffset` jitter in render-pixel units — so this is no longer a guess. Still the first thing to re-check if history smears or tears under camera motion; **Motion Vectors debug view is your friend.**
- **Accumulation tuning.** Catmull-Rom history filter, YCoCg variance-clip gamma (`CLIP_GAMMA = 1.0`), disocclusion weight falloffs, **and the luminance-lock constants (`LOCK_*`)** in `accumulate.ts` are sensible defaults, not tuned. Ghosting → tighten (lower `LOCK_CLAMP_RELAX`/`LOCK_HISTORY_BOOST`, raise the peak/contrast thresholds); instability/shimmer or thin features dimming → loosen. Use `DebugView.Locks` to see where locks form. **Two convergence rules learned from consumer report 3 (2026-07-24, NEXT-STEPS §5) — do not re-break:** (1) never age `sampleCount` by clip magnitude (an earlier `clipAmount` aging made still-scene convergence unreachable — rolling age moiré); (2) the blend stores the *clipped* history, so still+converged+quiet pixels get a `STILL_CLAMP_RELAX`(×9) widened box or each jitter phase's variance box re-snaps the buffer forever (phase-locked frame diff 0.18 vs 0.02 shipped). Ghosting on *still* scenes after a missed lighting change → lower `STILL_CLAMP_RELAX` before touching anything else; motion is unaffected (relax fades out above 0.5 texel/frame). **Keep it at 8 (measured 2026-10-02, NEXT-STEPS §8, Q15 + `scripts/measure-drift-lag.mjs`):** under lighting drift too slow for the shading detector, the lag cost is a *step* at 0→4 (Q15 lag 5.3 → 9.6 frames), then nearly flat (+10% to 8, +5% to 16), while Q1 same-phase churn keeps falling. Lowering it buys back little lag and gives up convergence. If drift lag ever matters, gate the relax on a slow-drift term instead of retuning. Setting it to 0 is safe: `alphaRelax` divides by `max(STILL_CLAMP_RELAX, 1e-6)`. Measure drift lag with auto-exposure off, because adapting exposure re-decodes conditioned history and masks 30–45% of the lag.
  **History resample de-ring (issue #118, NEXT-STEPS §21) — keep the upper bound:** `sampleHistoryCatmullRom` bounds its colour by the 2×2 history texels around the sample. Clamped only from below, the Catmull-Rom lobes overshot a highlight that pre-exposure had lifted near 1 in tonemap space past `tonemapInvert`'s 0.999 cap → ~1000/exposure hot pixels under camera motion (Q20: 4.5/frame, output max 489 vs input 14.6). The variance clip does **not** cover this (on a skewed 3×3, mean + σ exceeds the brightest tap). Don't swap the bound for the five bilinear taps to save the four loads (−0.06 to −0.31 dB under Q4 motion, +1.3 % Q19 warp error), and don't clamp `.a` (the age's exact reprojection). Gate: `scripts/measure-history-overshoot.mjs` must read 0 hot pixels. Cost: +17 µs on a 460 µs accumulate (+3.7 %, worktree A/B); a branch-gated upper-only form saves only 2.5 µs of that, so don't bother.
  **Sub-pixel emitters (issue #51, NEXT-STEPS §11, Q17 + `scripts/measure-emitter-retention.mjs`):** (3) `clipToAABB` keeps its epsilon on the *extents* (`(extents + 1e-6) / max(|dir|, 1e-6)`) — with it only on `|dir|`, a zero-extent axis (Co/Cg of any exactly achromatic 3×3: black/empty backgrounds, greyscale content) gave `t = 0` and snapped history to the box mean every frame, i.e. no accumulation at all there. Fixed 2026-10-03. With that fixed, an emitter smaller than a render texel **fades** over black just as it already did over texture: on a miss phase σ = 0, so no σ multiplier (lock ×13, still relax ×9) can keep its history, and `lockShading` breaks its lock every miss. That drop-out is **measured, not fixed**: three mechanisms erased it independently — the clip, reconstruct's false disocclusion on hit→miss transitions (#54, dominant for floating emitters) and shading-change false positives over black (#22, gone since #52). A miss-phase lock hold (break only while present + additive `mix(clipped, history, hold)` on still pixels) was built and rejected: it is a switch-off ghost by construction (10–17 frames on mature locks), it stipples Q1's sub-pixel picket gaps, and it does nothing for floating emitters until #54 lands. Re-measure it after that, with Q17 at auto-exposure off: even at #53's `EXPOSURE_MAX` 8, AE pins on Q17's mostly-black frame and the conditioning bias masks retention (1.5 px disc 0.28 vs 0.76 with AE off).
- **Shading-change tuning** (`shadingChange.ts`: `SHADING_FLOOR_MID/COARSE/CV`; `accumulate.ts`: `SHADING_AGE`) — GPU-tuned on Q1/Q4/Q9/Q11 (2026-07-21) but still constants, not laws. Ghosting after a genuine lighting change → lower the floors; flat steadily-lit surfaces shimmering → raise them (raise `SHADING_FLOOR_CV` if the noise sits on textured regions). `DebugView.ShadingChange` should be near-black on a still scene — check it before suspecting the accumulate blend. Slow ramps deliberately don't fire (1-frame comparison; the blend tracks ramps — verified no lag on Q9). **Keep the `cv` floor two-sided (issue #22, NEXT-STEPS §9, 2026-10-03):** it is the pooled within-block spread of *both* frames over their joint mean. Measured on the current frame alone, a block whose sub-texel content the jitter phase missed read cv = 0 against a previous frame that hit it, and fired at full strength. That was Q16's sparse wires (2.4 % / 4.5 % of the frame firing at ratio 2 / 3 → 0.04 % / 0.07 %), and also most of the "baseline" still-scene speckle on Q1/Q12 (0.43 % → 0.02 %) and Q4's motion false positives (0.47 % → 0.02 %). The genuine Q9 steps fire within 2 %. Two rejected forms: a bilinear-tap second moment costs the steps 3–4 %, and `max(cv_cur, cv_prev)` leaves residue and loses 7 % on Q9 f180. The between-frame shift must stay out of the spread, or a flat surface's real change raises its own floor. Measure with `measure-convergence.mjs --shading-frames 32` (it sRGB-decodes the view). Known trade: sparse fans now converge like everything else, so after a genuine sub-floor step on them they fade ~12–17 % slower in integrated error than when false fires kept them part-aged.
  **Keep the block memory jump-gated (fine lines, NEXT-STEPS §14, 2026-10-05):** past the render Nyquist (line pairs near 1 render px, a star centre) the pattern aliases into moiré larger than a block, so a whole 4×4 / 8×8 mean flips between jitter phases on a still camera — no spatial floor can see that, and #58's footprint clamp doesn't either (its range is 2×2 texels). Each block keeps its last `SHADING_MEMORY_SLOTS` (8) means in a ping-ponged rgba32uint memory; a mean inside their [min, max] is not a change. Bench Q18 (resolution chart): 3.30 % / 5.63 % of the frame firing at ratio 2 / 3 → 0.12 % / 0.20 %, bar-region accumulation age young-fraction 8.6 % / 24 % → 0–3 % (detector off: 0). Rules: (1) the range only applies when this frame's jump from the newest mean is ≤ `SHADING_MEMORY_JUMP_GAIN` (1.5) × the largest jump in the memory — an ungated range swallowed the Q9 f180 step that follows a ramp (mean v 0.353 → 0.119; gated 0.351), and at gain 1.0 Q18 kept 0.75 %; (2) blocks with motion > 0.05 render px, disocclusion or reset restart their memory, so under motion the detector is exactly the frame-pair one (Q4 unchanged); (3) an all-zero memory is *empty*: `memoryUpdate` restarts it from the current mean (`restart || all(words == vec4u(0u))`). Pushed instead, it kept `[m, 0×7]` with a stored jump of 1, so the gate never tripped and any darkening hid for up to 8 frames (Q18's light step read 0 % 2–4 frames after re-enabling the detector, which is when `Upscaler` zeroes the memory; `scripts/measure-shading-restart.mjs`). Since §18 that first frame is also a *priming* frame (`FLAG_SHADING_PRIME`), which restarts every block from the current mean anyway; the zeroing stays for bench override shaders without the bit. 4 slots leave 5× the residue (0.52 %); nearest-single-mean and an EMA reference are weaker (0.81 % / 2.3 %). Cost: +8–14 % of this pass, every ABBA repetition positive (+5–24 µs in a slow worktree), within noise of the compute sum. The frozen pre-memory detector is bench identity `shading-frame-pair-v1`.
- **Auto-exposure constants** (`luminancePyramid.ts`: `EXPOSURE_KEY`, `EXPOSURE_MIN/MAX`, `ADAPT_SPEED`) are defaults. Because exposure is divided back out before display, the *visible* effect is subtle (better accumulation stability, not a brightness change). If a scene pulses in brightness, `ADAPT_SPEED` is the suspect; if the image goes flat/washed on a very bright or dark scene, check the min/max clamp. `DebugView.Exposure` should read near mid-grey — verify there before suspecting the accumulate math. **`EXPOSURE_MAX` is the dark-scene highlight ceiling (issue #49, NEXT-STEPS §10) — keep it at 8:** history stores `x/(1+x)` of the pre-exposed color in f16 and `tonemapInvert` clamps at 0.999, so nothing resolves above `999 / exposure`, plateaus quantize in ~`(1+x)/2048` relative steps below that, and sub-pixel highlights average to their coverage regardless of brightness. At the old 80 a black-background scene clipped every highlight above 12.5 and read sub-pixel 0.25 and 64 emitters identically (0.019). 8 is the smallest power of two above every bench scene's metered exposure (Q12 6.8), so Q0/Q1/Q2/Q9/Q11/Q12 are bit-identical; the cost is that dim scenes (log-average < 0.0225) condition darker than mid-grey, so `DebugView.Exposure` reads dark there by design and dim thin features lock less. Don't key exposure to the metered taps' max instead — the 32×32 taps never see small or sub-pixel lights. Measure with `scripts/measure-exposure-ceiling.mjs` (rgba16float readback). **Adaptation dead-band (`ADAPT_DEADBAND_STOPS` = 1/16 stop, 2026-10-08):** the metering taps read the *jittered* input, so on a still scene the log-average wobbles with the jitter phase; easing toward that moving target (plus f16 rounding of the stored exposure) re-conditioned history every frame — low-level contour shimmer across smooth gradients, most visible on dark scenes with large flat regions. The dead-band holds the stored exposure exactly while the target stays within 1/16 stop. Measured: pmndrs/denoiser `three-temporal` (effects off, ratio 2, still) whole-frame temporal std 0.00035 → 0.00008 (auto-exposure off: 0.00006); Q12 convergence mean 0.0224 → 0.0167 (max 0.0637 → 0.0235); Q1 unchanged (0.1049 → 0.1047); Q15 drift lag unchanged (full meanAbs 3.507 → 3.515, ghost 0.2687 → 0.2688). Don't remove it to "fix" a residual offset — exposure is divided back out, resting ≤1/16 stop off target is invisible. **Metering is size-gated (2026-11-20, NEXT-STEPS §17):** up to 2^19 render texels (≈960×540) it is the log-average of *every* texel (`internal/EveryTexelExposure.ts`: `@pmndrs/downsampler`'s generated scalar-reduction WGSL with the same epilogue as `finish`, compiled with `createComputePipelineAsync` through `ComputePass`'s queue and dispatched by us); above, the 1024 taps. It is optional like the shading detector: compiled only once a configuration inside the gate exists, never in `isReady`, awaited by `prepare()`, taps until ready, then switched in **without** a history restart (the stored exposure eases to the new target, §18); layouts/buffers in validation + internal + OOM scopes, and any failure warns once and keeps the taps for the instance (the `GpuTimer` #31 pattern). Keep `EXPOSURE_PUBLISH` the single place the exposure texel is written — both forms share it. The taps' jitter wobble grows as the render shrinks and crossed the dead-band at 640×360 (Q12 r3: an f16-ulp exposure step every ~27 frames, phase-locked residual 2–22× the fixed-exposure floor on Q12/Q18); every texel stays under 0.045 stops and sits on that floor. Every texel costs bandwidth (+3–4 µs at ≤ 960×540, +15–39 µs at 1280×720–1920×1080, worktree), where the taps are already steady — keep the gate. **Keep the dead-band** with every texel too (without it Q12 r3 still drifted: 4 moves / 143 frames). Its weak case is sub-texel emitters over black (Q17, 0.044 stops, pinned at `EXPOSURE_MAX` there); the 2×2-quad form (`exposure-every-quad-v1`) is worse there (0.126). A device without 256-invocation workgroups keeps the taps. A/B with the `exposure-taps-v1` / `exposure-every-texel-v1` identities (one form at every size) and `measure-exposure-parallel.mjs --part scenes --variants …` (per-frame exposure readback + wobble stats); the convergence meter needs a pair one jitter period apart (`--pairs 34` at ratio 2, `74` at 3) for the phase-locked residual.
- ~~**Depth separation threshold** in `reconstruct.ts` is a guess~~ — **structure superseded 2026-10-05** (issue #67, defused #11: same-frame scatter replaced the cross-frame gather; the AMD tolerance, relief widening and best-tap vote carried over; Q1/Q12 convergence unchanged, Q3 now outlines rotating knots the gather missed). History of the gather form: **resolved 2026-07-21**: replaced by AMD's viewport/depth-scaled formulation (`1.37e-5 · halfViewportWidth · maxDepth`, per-bilinear-tap confidence voting from `ffx_fsr2_depth_clip.h`), GPU-validated on Q3 (thin stable outlines, still scenes quiet, age resets confined to trails). **Amended 2026-07-22** (grazing-plane flicker found via example 12): reprojection is jitter-delta-compensated; tolerance is widened by the dilation ring's own depth relief (cross-frame gather must absorb one-texel slope mismatch that upstream's same-frame scatter sidesteps). **Amended again 2026-07-24** (still-camera silhouette flicker, consumer report 3): every valid tap votes — taps at/behind the current surface vote full confidence — and the **best tap wins** (max aggregation, not a weighted mean of positive separations only; the 07-22 "skip, never veto" semantics still let one boundary-quantization-straddling tap fully disocclude a still edge every phase). Genuine trails still read ~1 (all taps on the old occluder). Still no scene-tuned constants. Convergence regressions: measure with `scripts/measure-convergence.mjs` (Q1/Q12) before touching anything; evidence in `bench/docs/NEXT-STEPS.md` §5.
- **GPU timing is opt-in** (`gpuTiming`, default off since #70 — nothing in the pipeline reads it, and it costs GPU time every frame). The bench (`createProductionUpscaler`) and the examples with a timing readout (02/12/13/16) pass `gpuTiming: true`; anything new that reads `gpuTimings` or the private `_timer` must too, or it sees an empty map / a null timer. `gpuTimings` holds only the latest frame's passes (#69): samples merge within one frame (a split frame's early submit is held until the late one reads back) and `configure()` resets the timer.
- **`timestamp-query`** may be absent; `GpuTimer` no-ops gracefully, but confirm the GPU-ms readout actually appears where supported.
- **`GpuTimer` allocation can fail even with `timestamp-query` present** (OOM on a shared GPU, #31). WebGPU reports that asynchronously and hands back an *invalid* query set — any `timestampWrites`/`resolveQuerySet` against it invalidates the whole `upscale` command buffer → black output. So the timer allocates inside `out-of-memory` + `validation` error scopes and attaches **no** timestamp work until both pop clean (first frame or so is untimed); any allocation or `mapAsync` failure disables it for the instance's lifetime with one `console.warn`. Don't attach timestamp work from anywhere that bypasses `beginFrame`'s ready gate.

---

## Debugging protocol (visual)

`settings.debugView` (`DebugView`) renders pipeline internals instead of the final image (temporal path only). The bench and `UpscalePass.present()` draw debug views with `renderer.toneMapping = NoToneMapping` (#45: `WebGPURenderer` ignores `material.toneMapped`), so a value `v` reads as its sRGB encoding; a TSL pipeline must switch tone mapping off itself (example 11 does). When something's wrong, check **in this order** — each rules out an upstream stage:

1. **Motion vectors** — static scene + moving camera should be smooth gradients, no per-object noise. Per-object flashing ⇒ previous model matrices not tracked (velocity node bypassed, or MRT not wired).
2. **Disocclusion** — thin, stable outlines around moving silhouettes (one all-white frame = a reset, by design since #102). Full-screen flashing ⇒ depth linearization / reversed-depth flag wrong, or a `resetTexture` firing every frame.
3. **Accumulation age** — should saturate to white within ~1s when still, reset along disocclusion trails. Never whitening ⇒ history not persisting (ping-pong or reset logic).
4. **Locks** — lights up on thin high-contrast features (grid lines, wire/fence edges, specular silhouettes), black on flat surfaces. All-black ⇒ thresholds too high (thin features dim); lit everywhere ⇒ too low (ghosting).
5. **Exposure** — exposed scene luma should read near mid-grey everywhere, except on dim scenes (log-average < 0.0225), which read dark by design since `EXPOSURE_MAX` = 8 (#53). All-black on a scene that isn't dim / all-white ⇒ exposure pinned at its max/min clamp, or invalid input luma.
6. **Shading change** — black on a static steadily-lit scene; fires as clean single-frame spikes on light steps (moving specular, animating light). Lit everywhere while still ⇒ `SHADING_FLOOR_*` too low (see `shadingChange.ts`).
7. **Reactivity** — the caller's reactive mask (white on flagged transparents/particles, black on opaque). Empty/misaligned ⇒ the mask isn't authored/passed right.

Full guide in `packages/core/src/shaders/README.md`.

---

## Feature status (all shipped & GPU-verified)

The pipeline is feature-complete. This section records each feature's mechanism and its
traps — the "why" a future change must not break. The examples double as the validation
harness: locks on `04-aliasing-torture`, the reactive mask on `05-transparency` (its
explicit acceptance test), RCAS denoise on `06-screenspace-gi`.

**Temporal fidelity:**
- **Luminance-stability locks.** Persistent display-res lock buffer in `accumulate.ts` (r = lifetime, g = locked luma, b = shading-change factor, a = resolved caller alpha — see Alpha passthrough below), reprojected through motion; detects thin luminance outliers, grows a lock while present, breaks on disocclusion/shading change, then widens the rectification AABB + boosts history for locked pixels. Toggle `settings.lockThinFeatures` (`FLAG_LOCKS`); inspect via `DebugView.Locks`. Tuning constants (top of `accumulate.ts`) are defaults, not final — tighten if thin features ghost, loosen if they still dim.
- **Auto-exposure.** `luminancePyramid.ts` reduces the scene to a single log-average luminance (one-workgroup 32×32-tap reduction; no mip chain — nothing consumes intermediate mips) → a pre-exposure eased over time (eye-adaptation). `accumulate.ts` pre-exposes the input before the invertible tonemap; `rcas.ts`/`blit.ts` divide it back out before display — so HDR scenes of very different brightness accumulate in the same well-conditioned range **without changing final brightness**. Toggle `settings.autoExposure` (`FLAG_AUTO_EXPOSURE`); inspect via `DebugView.Exposure`. Constants (top of `luminancePyramid.ts`: key/min/max/adapt-speed) are defaults.
  - **External exposure input.** An app that meters its own exposure feeds it via `dispatch({ exposureTexture })` (value in the red texel, any float format); it overrides both auto and fixed exposure and is still divided back out before display (conditions accumulation, not brightness). Wired as binding 5 of the pyramid pass behind `FLAG_EXTERNAL_EXPOSURE` (the 1024 bit) and funnelled through the same single `select`, so downstream passes are untouched. The shading-change detector reads that selected conditioning exposure (`.r`) like every other pass; the metered `avgLum` (`.g`) is published, but no shader reads it. Bound to the reactive dummy as a placeholder when absent. **Supplied exposure ⇒ no metering (#98, NEXT-STEPS §22):** with `FLAG_AUTO_EXPOSURE` off or `FLAG_EXTERNAL_EXPOSURE` on, the core dispatches the taps pipeline (never the every-texel pair) and a uniform branch at its top publishes `.r`/`.b`/`.a` exactly as the epilogue would, with `.g` = 0 ("not metered"), and returns before the metering barriers (−8–17 µs worktree). A change to the epilogue's `.r`/`.b`/`.a` must change `publishProvidedExposure` too. **Conditioning-exposure history correction (#99, NEXT-STEPS §23):** under the same condition (fixed or external exposure), accumulate folds `exposure / previous.r` into the host DeltaPreExposure ratio (binding 11 is already loaded; no UBO change), so an app's one-frame exposure step doesn't pop (Q20 8→1: +157 % and 15 hot px → floor). **Never under auto-exposure:** it moves old history toward the new lighting; correcting it measured +55 % Q15 drift lag, +10 % Q9, no flicker gain (`accumulate-conditioning-correction-v1`). Also on the composable node as `options.exposureTexture` (mirrors FSR3's `exposure` dispatch resource).
  - **Host pre-exposure (`preExposureTexture`).** DeltaPreExposure history correction + host-invariant auto-exposure metering (auto-exposure must not chase a step the app already metered — skipping this reads as a ~2s full-screen false shading change). Validated on the Q11 bench scenario; byte-identical output when the input is absent.
- **Shading-change detector** (multi-scale form, 2026-07-21). `shadingChange.ts` (one fused half-res dispatch) compares jitter-aligned block-mean luma at 4×4/8×8 render scales against a 1-frame luma history, with contrast-adaptive noise floors and disocclusion neutralization, and (2026-10-05) a per-block memory of the last 8 means that ignores aliasing's recurring values on a still camera; the response ages **non-locked** history via accumulate's `SHADING_AGE` path so changed surfaces re-converge. Costs 0.044 ms at ratio 2; zero when off (pass not dispatched). A lock fully suppresses the aging — and note the detector must NOT drive lock-breaking: a thin bright feature's history always disagrees with its block mean, so feeding `shadingChange` into the lock-break would break every lock (regression caught in GPU verification 2026-07-08; locks keep their own self-referential break term). Toggle `settings.detectShadingChanges` (`FLAG_SHADING_CHANGE`); inspect via `DebugView.ShadingChange` (packed into the locks buffer's `.b`).
- **GPU reset signal** (issue #102). `dispatch({ resetTexture })` / `dispatchGuides({ resetTexture })`, `UpscalePass.setResetSignal({ texture, update })` (texture and producer set/cleared together, so a stale `.r = 1` can't reset every frame — that would be permanent aliasing/flicker; `update` runs on the temporal path only), and the `resetTexture` option of `upscale()` / `temporalGuides()`. **TSL caveat:** in a graph the scene pass renders inside the pipeline and the node dispatches from `updateBefore`, so a detector updated outside the graph reads last frame's depth and the reset lands one frame late; same-frame needs the producer as a graph dep (no helper yet; documented in inputs-and-contracts). Producer-agnostic (the core never imports `@pmndrs/motion-vectors`; the bench probe does, as a devDependency). Mechanism and rules: landmine defused #12; recipe: `docs/inputs-and-contracts.md` → Resets and camera cuts.
- **Reactive-mask input.** Optional `dispatch({ reactive })` render-res mask (red = reactivity); flagged pixels suppress locks, keep near-zero accumulation, and snap to the current frame (`REACTIVE_STRENGTH` in `accumulate.ts`). No mask → a 1×1 zero texture is bound and `FLAG_REACTIVE` stays off (zero cost). `UpscalePresenter.setReactiveMask()` threads it through; `examples/05-transparency` authors one by rendering the transparents' coverage and is the acceptance demo. Inspect via `DebugView.Reactivity`. **Node parity:** `upscale()` / `UpscalerNode` take `options.reactive` and `options.reactiveOpaqueColor` texture nodes (registered as graph deps so the opaque buffer renders in-pipeline, jittered, aligned with color). No dedicated node demo — it reuses the GPU-verified reactive dispatch (example 05, imperative) + the proven graph-dep mechanism (examples 07/09), so worst case on a plumbing miss is a silent no-op, not a crash.
- **Reactive-mask authoring helper.** `dispatch({ reactiveOpaqueColor })` auto-generates the mask from the opaque-vs-final color diff (`generateReactive.ts`, FSR2's `GenerateReactiveMask`); no explicit `reactive` mask needed. `UpscalePresenter.setReactiveOpaqueColor()` threads it; `examples/05-transparency` offers manual-coverage vs auto-diff. Caveat: jitter the opaque pass like the final or high-contrast edges leave faint reactivity (sub-pixel misalignment).
- **RCAS denoise variant.** `rcas.ts` has FSR1's `FSR_RCAS_DENOISE` path (attenuate the sharpening lobe on lone luma outliers so grain from noisy inputs isn't amplified), gated by `settings.rcasDenoise` (`FLAG_RCAS_DENOISE`, off by default). Pairs with an upstream spatial denoiser; `examples/06-screenspace-gi` toggles it on for the reduced-res SSR/GI.

**Alpha (RGBA) passthrough** (2026-08-25, issue #15; made unconditional in the PR #18
review). Every path preserves the input's alpha instead of writing 1.0, so a transparent
canvas stays transparent through the upscale. EASU filters RGBA with one kernel; RCAS
sharpens RGB and passes the center tap's alpha; the temporal path resolves alpha with the
accumulate pass's own Lanczos taps and blend weight. **The mechanism to not re-break:** the
history texture's `.a` is the accumulation age, so resolved alpha is stored in the **locks
texture's spare `.a`** (public as `guides.lockStatus.a`) and read by RCAS/blit through a
dedicated binding (rcas 4, blit 5; bound to the color input itself on the bilinear/spatial
paths, so one code path covers all three). This keeps the age on its exact Catmull-Rom
reprojection — the delicate, measured part — and costs no extra fetch while locks are on,
since the lock path already samples `locksIn` at `prevUV`.
**Unconditional — no option, no RGB-only builds** (like three's `FSR1Node`). An earlier
draft had an `alpha` option defaulting to `renderer.alpha` plus byte-identical opaque
builds; since three's `WebGPURenderer` defaults to `alpha: true`, that default selected the
RGBA builds for nearly everyone, and with alpha-1 inputs the RGBA builds already produce
identical RGB and alpha exactly 1 (EASU's dering clamp and accumulate's alpha box pin to
[1, 1], RCAS passes center alpha, blit samples a constant 1). Don't reintroduce a flag for
the ~33 µs it saved. **Every RCAS form declares binding 4** (production, the frozen
`RCAS_PER_TAP_SHADER` / `RCAS_LEGACY_SHADER` bench identities, the load-strategy
experiments), because `_encodeRcas` always binds five entries — an `_rcasShader` override
without it fails bind-group creation; `shaders.test.ts` enforces it.
**Behaviour change vs 0.2:** with a default renderer (`alpha: true`, clear alpha 0) and no
`scene.background`/opaque clear color, empty regions are now transparent through the
upscale (matching three without the upscaler). The examples run on three's default canvas
(`examples/shared/boot.ts` no longer forces `alpha: false`) and every opaque example paints
`scene.background`. Post graphs that scale the upscaled `vec4` by a scalar now scale alpha
too — example 08's vignette multiplies by `vec4(vec3(v), 1)` for that reason (a bare
`.mul(v)` faded its edges to transparent over the page). Measured cost (interleaved ABBA, 2026-08-25, before the option was
removed): **~33 µs flat** — +14.6 µs accumulate, +18.1 µs RCAS — which is +3.6% / +5.1% /
+5.5% of compute at ratio 1 / 2 / 3 (display-res work, so it does not scale with ratio).
Evidence + the rejected history/locks-swap alternative: `bench/docs/NEXT-STEPS.md` §6.
**Alpha rectification** is the local 3×3 alpha range (not a variance AABB), **relaxed by
color's own still-scene signal** — `mix(clamp(h, min, max), h, stillRelax /
max(STILL_CLAMP_RELAX, 1e-6))` — because a sub-texel feature's all-0/all-1 jitter phases would
otherwise re-snap converged coverage every cycle (convergence rule 2, for alpha).
Measured with `scripts/measure-alpha-convergence.mjs` (NEXT-STEPS §6): a minority share
of the still-scene shimmer on example 15's sub-texel wires; most of it is shared with
color (shading-change detector firing along the wires), and color's relative flicker
exceeds alpha's — re-measure there before touching the alpha resolve.
GPU-verified across `UpscalePass`, the TSL nodes, and the raw `Upscaler`; the acceptance
demos are `examples/14-pathtracer-alpha` (spatial) and `examples/15-transparent-canvas`
(temporal). Note `UpscalePass`'s present quad is `transparent: true` + `NoBlending` — an
opaque material resolves alpha to 1, and a full-screen present wants an overwrite, not a
composite.

**Public surfaces** (both GPU-verified):
- **`UpscalePass`** (`packages/three/src/UpscalePass.ts`) — the imperative drop-in (graduated from `UpscalePresenter`, which is now a re-export shim). Bakes in the MRT/jitter/velocity/present recipe. Covers renderer-agnostic / non-graph use.
- **TSL nodes** (`packages/three/src/UpscalerNode.ts`, native TSL, no pmndrs dep) — "the future" surface. **One node, one code path** — modelled on three's own `FSR1Node` / `TAAUNode`:
  - **`upscale(color, depth, velocity, camera, options)`** (`UpscalerNode`) — the composable node, consumes reduced-res texture nodes and outputs the upscaled result. **The key mechanism** (this is what a first attempt got wrong and rendered black): the inputs must be *graph dependencies* so three renders them in-graph, in dependency order, before this node's `updateBefore`. three discovers child nodes by walking the node's **own non-`_`-prefixed** properties (`Node._getChildren`) — our fields are `_`-prefixed, so `setup()` registers the inputs explicitly into `builder.getNodeProperties(this)` (exactly as `FSR1Node` does with `properties.textureNode`). With that, jitter (applied via the `onBeforeRenderPipeline` hook, like `TAAUNode`) lands because the inputs render *inside* the post render. Texture/pass color inputs go through `convertToTexture` untouched (a no-op — reduced-res pass outputs keep their size; the caller controls input resolution). A **composite** color (and composite `reactive`/`reactiveOpaqueColor`) is materialised by `internal/renderResolutionInput.ts` instead — never by plain `convertToTexture`, whose auto-resized RTT sizes from the drawing buffer and made the upscaler run at ratio 1 against render-size depth/velocity (S5, 2026-11-20). Its `RenderResolutionInputNode` re-derives its size every frame before rendering from the depth (else velocity) node: `Math.floor(drawingBuffer × pass.getResolutionScale())` for a pass texture node (PassNode's exact arithmetic, XR included), a plain texture's last size (may lag one frame on resize), or drawing buffer / ratio with neither (`upscaleSpatial`). Its type is set in `setup()` from `renderer.getOutputBufferType()` as `PassNode.setup()` does (it overrides `pass()`'s own `type`), floored at half float. The node owns and disposes it. `UpscalerConfig` has `renderWidth`/`renderHeight` so the node matches an externally-sized input exactly.
  - **`upscaleScene(scene, camera, options)`** — a thin convenience, **not** a separate class: it builds `pass(scene, camera)` with a `{ output, velocity }` MRT at `1/ratio` and hands the texture nodes to `upscale(...)` — the same shape as three's `taau(pass.getTextureNode('output'), …)`. So the scene renders in-graph as an FSR3 input, jitter and all. `post.outputNode = upscaleScene(scene, camera)`. Examples `07-tsl-node`, `08-tsl-compose` (`.mul(vignette)`); the full SSGI/SSR stack is `09-kitchen-sink`.
  - **`upscaleSpatial(color, options)`** — color-only **spatial** (FSR1/EASU) node for inputs with no motion data: no depth/velocity/camera, no history, no reconstruction. A thin facade over `path: 'spatial'` with a stand-in camera (EASU reprojects nothing; `_writeConstants` still stages `near`/`far`, which the shader ignores, so any finite values keep NaN out of the UBO). It exists so the "I only have a color texture" case has a clean door instead of `upscale(color, null, null, camera, { path: 'spatial' })` — and so defaulting the *temporal* node to jitter-on isn't a trap.
  - **Jitter default = ON for temporal** (`UpscalerConfig.jitter`, `UpscalerNodeOptions.jitter`): jitter buys *reconstruction* (detail beyond render res) but only if the input is re-rendered under the jittered projection each frame. Because a composable node's inputs are graph dependencies three renders *in-pipeline* — after this node's `onBeforeRenderPipeline` jitter hook offsets the camera — the offset **does** land on them, so **both** `upscale()` and `upscaleScene()` default jitter **on** (this is how real FSR/DLSS run). Opt **out** (`{ jitter: false }`) only when the input is *not* re-rendered in-graph — an externally-filled `texture()`, or a noisy GI/RT buffer you want reprojected/denoised but not reconstructed (the raw `Upscaler` / example 06 is usually the better fit there). Jitter-off stays a full temporal upscale (reproject + accumulate + denoise), just no sub-pixel offset. When off, `beginFrame` no-ops `setViewOffset`, jitter constants stay zero, and the node skips the hook + velocity compensation. A temporal node that never receives depth+velocity `console.warn`s once. `09-kitchen-sink` toggles jitter on the same in-graph pipeline to A/B it.
  - Color path (both): the node emits linear/HDR color. When it is the final graph node, three's RenderPipeline applies the renderer's configured tone mapping and output color space; otherwise it can feed later linear post-processing. **Note:** three renamed `PostProcessing` → `RenderPipeline` (deprecation warning only).
  - The composable node *does* render its inputs in-graph, so an SSGI-in-a-graph pipeline jitters correctly and there's no owning-render/consuming-inputs split. An imperative pipeline that composites *outside* the post render (its own RT loop) still wants the raw `Upscaler` — `examples/06-screenspace-gi` stays on it as the imperative reference.
- **Temporal guides (raw contract accepted — M6 PASS 2026-07-24; linked TSL
  package surface accepted 2026-07-29).** The production
  working set is published as `upscaler.guides` (`TemporalGuides` — dilated
  motion/depth, disocclusion, reactive, shading change, exposure, locks, history)
  and the frame can be driven split: `dispatchGuides({depth, velocity})` right
  after the G-buffer (geometry guides only — reconstruct is the whole early
  stage), then `dispatchUpscale({color, …})`; `path: 'guides'` runs the early
  stage alone with no output texture. Maintained contract:
  `docs/temporal-guides.md` (per-field detail on the `TemporalGuides` type);
  program history (spec, consumer M0 review, handoffs) archived under
  `docs/archive/temporal-guides/`.
  **Mechanisms a change must not break:** (1) guide textures are allocated via
  the core's `TextureAllocator` — in three, `internal/textureAllocator.ts`: a
  `StorageTexture` + `initTexture()`, with the raw handle fetched back through
  `getGPUTexture()`; passes bind the raw handle, consumers sample the three
  texture, and the two must stay the same allocation.
  r32float products are pinned `NearestFilter` (non-filterable format — a linear
  sampler on them is a WebGPU validation error). (2) Ping-ponged products resolve
  through `_latestDepthWrite`/`_latestHistoryWrite` (set at encode time), NOT the
  frame-end-flipped `_depthIndex`/`_historyIndex` — the getters must be correct
  both mid-frame (between the split dispatches) and after the frame. (3) The
  monolithic `dispatch()` stays one submit (`_encodeGuides` + `_encodeLate` on one
  encoder) — GPU-verified byte-identical (Q0 captures) and perf-neutral (−2.7%,
  within noise) against the pre-split pipeline; keep it that way. (4) A split
  frame is two submits, so `GpuTimer` merges per-label results instead of
  replacing the map. (5) Frame-end bookkeeping (index flips, `_frameIndex`,
  `_pendingReset`) happens exactly once per frame: in `dispatch()`, in
  `dispatchUpscale()`, or — guides path only — in `dispatchGuides()`.
  `examples/12-temporal-guides` is the live reference + headless-verification
  target (it exposes `window.__guidesExample` — including `MomentsPass` and
  `THREE` — for the CDP harness). **TSL surface (M4):**
  `temporalGuides(depth, velocity, camera)` (`TemporalGuidesNode.ts`)
  publishes the bundle as texture nodes (`getTextureNode(name)` — stable
  node identity, ping-ponged products re-pointed per frame; a 1×1 nearest
  placeholder pre-configure so r32float format inference never sees a
  filterable stand-in). Standalone = node owns a guides-only upscaler sized
  to its depth input; linked = `upscale(..., { guides })` adopts the node's
  upscaler via `_acquireUpscaler` and runs the split frame in-graph, with
  the upscale node falling back to monolithic `dispatch()` whenever the
  early stage didn't run this frame (`Upscaler.guidesPending` is the
  branch). The guides node must be registered as a graph dep BEFORE the
  color chain so its dispatch precedes effect renders.
  `examples/13-guides-node` is its live reference (exposes
  `window.__guidesNodeExample` + tsl handles for the CDP harness; the
  dispatch-spy probe there proves the pure split path steady-state).
  `scripts/verify-packed-guides.mjs` builds + packs the library, unpacks it in
  an isolated consumer location, builds this same graph against the artifact
  (never the source alias), and on real GPU asserts shared ownership, stable
  guide node identity while ping-pong backings re-point, split early/late
  dispatch, zero monolithic fallback after warmup, and clean WebGPU/WGSL logs.
  The package-boundary smoke graduates the linked TSL API; it is not evidence
  of an independent external TSL integration. CI runs its `--build-only` mode
  and remains GPU-free. Also in this program: reactive is
  merge-not-overwrite (`generateReactive` max-merges an incoming mask;
  passing `guides.reactive` back while `reactiveOpaqueColor` is set throws —
  the generator writes that texture), and `MomentsPass`/`shaders/moments.ts`
  is a standalone signal-agnostic statistics primitive with **zero coupling**
  to the pipeline (its `FLAG_MOMENTS_YCOCG` bit is declared locally in
  moments.ts, deliberately NOT in `WGSL_CONSTANTS` — adding anything to the
  shared chunk re-fingerprints every shader).
- **MSAA input — rejected by design.** FSR's temporal path *is* the anti-aliaser (Native AA mode is exactly that), so the correct input is an aliased, single-sample, jittered render with MSAA **off** — MSAA is redundant with FSR's own AA, costs perf, and a multisampled texture can't even bind to the compute passes. (Stacking a *temporal* AA — TAA/`traa` — before FSR is worse still: double-jitter smear; example 06 already drops `traa` for this reason.) `Upscaler` warns once if handed a multisampled input (`_checkMsaa`).

**Performance structure:** reconstruct is two dispatches since #67 (dilate + scatter, then depth clip; the ping-pong buffer folds the clear away) — the fused cross-frame form saved ~0.012 ms but was not camera-invariant; the shading detector is one fused workgroup-local reduction instead of the source's SPD mip chain + resolve pair. The measured story of these divergences from FSR 3.1.5 — and the four upstream behaviors adopted in re-derived form — is `docs/research/PARITY.md` with evidence in `bench/docs/NEXT-STEPS.md`.

**Paper material:** findings that clear the "surprised us + measured + others would hit it" bar are tracked in `docs/research/PAPER-NOTES.md` — claim, evidence pointers, and what a publication-grade version still needs (open gaps: issue #10). Add new entries there as they land, or amend an existing entry when a finding generalizes it; don't let them live only in commit messages. Evidence under `bench/results/raw/` is gitignored, so pair every raw-output pointer with the command that regenerates it.

## Deferred / out of scope

- **Transparency & Composition (T&C) mask** — deliberately deferred (assessed 2026-07-10). FSR2/3 takes a second render-res mask alongside reactive, but it is *not* a clean parallel: in FSR2 the T&C mask has a distinct-but-overlapping effect (a softer history-distrust than reactive, it widens the rectification AABB and interacts with locks) that is genuinely tuned. Adding it means new tuning constants and touching the accumulate blend/lock path, and our reactive mask (+ auto-generate) already covers the common three.js transparency case (example 05's whole point). Shipping it as a second channel that behaves identically to reactive would be misleading; shipping the *real* distinct behavior needs core tuning we shouldn't ride onto other work. Revisit if a user actually authors T&C masks and the reactive path proves insufficient.
- **Perf-only micro-optimizations (no quality gain, correctness risk):** `textureGather` tap packing (EASU/RCAS currently use per-tap `textureLoad` — but these are the AMD-faithful ports; changing their sampling risks subtle artifacts); f16 arithmetic outside accumulate's upsample (which uses it where the device was created with `shader-f16`; precision risk); bind-group caching (rebuilt per dispatch — "fine but wasteful," but caching adds stale-view-on-resize risk to the core); half-res luma analysis. None gain image quality; each adds risk to a core path the project deliberately protects — do them only when perf is the actual bottleneck.
- **Future project — fused GI/denoise temporal path.** Denoising very noisy screen-space inputs (SSGI especially) can't be solved by stacking a *separate* temporal denoiser before FSR3: any second temporal resolver reprojects by velocity, which is jitter-free, so it can't see FSR3's sub-pixel jitter — it rejects the misaligned history (noise survives) and cancels the jitter variance FSR3 needs (aliasing returns). Verified 2026-07-10 with three r185's `recurrentDenoise`/`temporalReproject` in `examples/10-ssgi-denoise` (kept as **experimental documentation**, not a library feature). Spatial-only denoise + FSR3-owns-temporal avoids the conflict but inherits the third-party à-trous kernel's halos/step-lines/update-cadence skipping. The real fix is to **fuse GI history into FSR3's own accumulation** — reprojected with *our* motion vectors, sampled at *our* jitter, with GI-appropriate variance handling (not the AA-tuned clip). This is genuine R&D that touches the core accumulate pass, so it's a deliberate future effort, not a quick add. A design draft for the first step (an optional albedo input, so texture and lighting accumulate in separate histories; a separate accumulate variant, no UBO change) is `docs/research/ALBEDO-DEMODULATION.md`. Priority remains the FSR3 upscaler itself; don't spend core complexity bending upstream nodes to it. **SSGI rotating pattern (revised 2026-10-03):** three's `SSGINode.useTemporalFiltering` (default **true**) rotates its sample pattern on a 6-frame cycle for a temporal resolver to integrate — and FSR3 is one. Examples 06/09 now keep it **on** (example 10's experimental denoisers stay on the static pattern): it is markedly cleaner than the static no-TRAA pattern, whose fixed diagonal hatch accumulation cannot remove. (2026-08-06 had turned it off for ghost-streaking off moving edges; the shading-change footprint clamp + the viewport-edge disocclusion fix of 2026-10-03 cut the rotation's detector noise from ~2% to ~0.05% of pixels.) Residual cost: ghosting off silhouettes in motion (example 09: a striped band on the wall beside a box at orbit ×1.5, a smear at ×3.5+). Investigated 2026-10-03 and **shelved for the GI work above**: it is SSGI-driven (motion error in the band ~3× with SSGI on vs off), not disocclusion/age (both clean in the band), locks, shading change, SSR or reprojection lag (all ruled out); a motion-scaled clip tightening had no effect (the wall moves < 1 render texel/frame there). Likely mechanisms: SSGI's AO/GI halo moves with the occluder's silhouette, not the surface it lands on, and its screen-anchored noise is dragged by surface reprojection. Single-frame error is tiny (~0.002 luma) — judge fixes by eye or with a temporal metric. **Second landmine (issue #17, measured 2026-10-02 on bench Q14):** `recurrentDenoise({ accumulate: false })` is spatial-only in *history*, but it still re-rolls its à-trous kernel rotation **every frame** (`_noiseIndex = frame.frameId`, aperiodic R² noise) — a temporal noise source FSR3 can only average down to its `maxAccumulation` floor. On 1px wires over SSGI-lit walls that reads as "locks can't engage": the wires boil (same-jitter-phase diff 1.83 vs 0.04 clean) while locks *do* form (mean life 0.47 vs 0.71 clean) and cut churn 34%; shading change, the lock break, and rectification are all measured non-factors (toggling each: ≤1% change). `DenoiseNode` on the static pattern (the static-pattern + `DenoiseNode` recipe, which 06/09 used before the 2026-10-03 revision above) converges the same wires to the clean periodic orbit (same-phase 0.03). Don't "fix" this in the lock or shading-change gates; a reactive mask is the wrong tool (it zeroes locks and snaps the blend to the noisy current frame). See `bench/docs/NEXT-STEPS.md` §7.
  **Effect-resolution landmine (found 2026-10-02):** three's screen-space effect nodes (`SSGINode`, `SSRNode`, `GTAONode`, `RecurrentDenoiseNode`, `TemporalReprojectNode`; still true in r187.0) resize their own targets to `renderer.getDrawingBufferSize()` every frame, ignoring the size of the G-buffer they consume. Behind a `pass().setResolutionScale(1/ratio)` they silently trace at **canvas** resolution, spending the cost the reduced render resolution was meant to save. On `TemporalReprojectNode` the mismatch is also a per-frame WebGPU validation error (render-res depth copied into a canvas-res history), so example 10's recurrent mode never had a valid depth history before this fix. SSGI had no `resolutionScale` knob before r187; r187's (like GTAO/SSR's) scales the drawing buffer with `Math.round`, not PassNode's `Math.floor`, so it can't replace the shim. Examples 06/09/10 wrap each effect in `examples/shared/matchPassResolution.ts`, which reports the drawing buffer scaled by the pass's own scale and `Math.floor` rounding. The bench pins the same way (`BenchPipeline._pinEffectResolution`). GPU-verified A/B at 1600×913, ratio 2: every effect pass went from 1600×913 to 800×456 with zero validation errors. Nested effects (recurrentDenoise → temporalReproject) must scale from the real query, not from an outer shim, or the inner one double-scales.
- **Frame generation** (the other half of "FSR3") — needs swapchain frame pacing browsers don't expose.

---

## Conventions

Follow the existing style:
- **Comments explain "why," not "what."** Use `//*` for Title-Case section headers inside larger functions/classes, plain `//` for sub-notes. Don't narrate self-evident code.
- **Full TSDoc** (`@param`/`@returns`) on every exported function and the public class; exported types get a doc block.
- WGSL passes: keep the shared-chunk + `assembleShader()` pattern; every pass binds the constants UBO at binding 0, uses 8×8 workgroups, guards against grid overrun (`if (any(vec2f(gid.xy) >= C.<size>)) { return; }`), entry point `main`. The `shaders.test.ts` structural tests enforce most of this — run them after editing any shader.
- Keep new CI tests GPU-free.
- **Docs are maintained, not archival.** A change to a public API, an input contract,
  a default, or a guide product updates `docs/` (getting-started, inputs-and-contracts,
  temporal-guides, debugging, compatibility, architecture) in the same change. Source
  comments cite `docs/…`, never `docs/archive/…`, as normative.

## Provenance / license

MIT (`LICENSE`). The EASU/RCAS WGSL derives from AMD's MIT-licensed FidelityFX (`ffx_fsr1.h`); AMD's copyright notice is in `LICENSE`. Preserve it. If more FidelityFX stages are ever ported, keep the "faithful port vs. simplification" table in `packages/core/src/shaders/README.md` honest.
