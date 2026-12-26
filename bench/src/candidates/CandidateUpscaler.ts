import {
    FloatType,
    HalfFloatType,
    Matrix4,
    NearestFilter,
    NoColorSpace,
    RGBAFormat,
    RedFormat,
    UnsignedByteType,
    type OrthographicCamera,
    type PerspectiveCamera,
} from 'three';
import { StorageTexture, type Texture, type WebGPURenderer } from 'three/webgpu';

import { ComputePass } from '@pmndrs/upscaler-core/internal/ComputePass';
import { ConstantsBuffer } from '@pmndrs/upscaler-core/internal/ConstantsBuffer';
import { GpuTimer } from '@pmndrs/upscaler-core/internal/GpuTimer';
import { getDevice, getGPUTexture } from '@pmndrs/upscaler-three/internal/threeWebGPU';
import { JitterSequence } from '@pmndrs/upscaler-core/math/jitter';
import { getQualityModeRatio, getRenderResolution } from '@pmndrs/upscaler-core/math/resolution';
import { ACCUMULATE_SHADER } from '@pmndrs/upscaler-core/shaders/accumulate';
import { BLIT_SHADER } from '@pmndrs/upscaler-core/shaders/blit';
import {
    ACCUMULATE_SOURCE_FILTER_SHADER,
    ACCUMULATE_SOURCE_STRUCTURAL_SHADER,
    EASU_SOURCE_APPROX_SHADER,
} from './shaders/candidateFilters';
import {
    DEBUG_SOURCE_FILTER_SHADER,
    DEBUG_SOURCE_RESOLVER_SHADER,
    DEBUG_SOURCE_STRUCTURAL_SHADER,
} from './shaders/candidateDebug';
import {
    DEPTH_CLIP_SOURCE_SHADER,
    GENERATE_REACTIVE_SOURCE_SHADER,
    PREPARE_INPUTS_SOURCE_SHADER,
    PREPARE_REACTIVITY_SOURCE_SHADER,
} from './shaders/candidateInputs';
import {
    ACCUMULATE_SOURCE_RESOLVER_SHADER,
    EXPOSURE_HISTORY_SOURCE_SHADER,
    LUMA_INSTABILITY_SOURCE_SHADER,
    LUMA_SPD_SOURCE_SHADER,
    SHADING_CHANGE_RESOLVE_SOURCE_SHADER,
    SHADING_CHANGE_SPD_SOURCE_SHADER,
} from './shaders/candidateTemporal';
import {
    FLAG_AUTO_EXPOSURE,
    FLAG_EXTERNAL_EXPOSURE,
    FLAG_INPUT_REINHARD,
    FLAG_LOCKS,
    FLAG_PERSPECTIVE,
    FLAG_RCAS_DENOISE,
    FLAG_REACTIVE,
    FLAG_RESET,
    FLAG_REVERSED_DEPTH,
    FLAG_SHADING_CHANGE,
} from '@pmndrs/upscaler-core/shaders/common';
import { DEBUG_SHADER } from '@pmndrs/upscaler-core/shaders/debug';
import { EASU_SHADER } from '@pmndrs/upscaler-core/shaders/easu';
import { GENERATE_REACTIVE_SHADER } from '@pmndrs/upscaler-core/shaders/generateReactive';
// Frozen with the bundles: the serial form they were measured with.
import { LUMINANCE_PYRAMID_SERIAL_SHADER } from '@pmndrs/upscaler-core/shaders/luminancePyramid';
import { RCAS_SHADER } from '@pmndrs/upscaler-core/shaders/rcas';
import { RECONSTRUCT_SHADER } from '@pmndrs/upscaler-core/shaders/reconstruct';
import { SHADING_CHANGE_SHADER } from '@pmndrs/upscaler-core/shaders/shadingChange';
import {
    DebugView,
    QualityMode,
    type UpscalerConfig,
    type DispatchInputs,
    type GuideDispatchInputs,
    type RuntimeSettings,
    type TemporalGuides,
    type UpscalePath,
} from '@pmndrs/upscaler-three/types';

type JitterableCamera = PerspectiveCamera | OrthographicCamera;
type CandidateDispatchInputs = DispatchInputs & {
    /** Frozen structural candidates' distinct softer T&C mask. */
    transparencyAndComposition?: Texture;
};
type CandidateBundleId =
    | 'source-filter-bundle-v1'
    | 'source-structural-bundle-v1'
    | 'source-spd-resolver-bundle-v1';
type UpscalerInternalOptions = {
    renderer: WebGPURenderer;
    _rcasShader?: string;
    _candidateBundle?: string;
};

/**
 * FSR3-style upscaler for three's `WebGPURenderer`, implemented as raw WGSL
 * compute passes on the renderer's GPU device.
 *
 * Pipelines:
 * - `bilinear` — blit (comparison baseline / native passthrough)
 * - `spatial`  — EASU → RCAS (FSR1)
 * - `temporal` — dilate → depth-clip → accumulate → RCAS (FSR2/3-style)
 *
 * Usage per frame (temporal path):
 * ```ts
 * upscaler.beginFrame(camera, deltaTime);      // applies sub-pixel jitter
 * renderer.setRenderTarget(sceneRT);           // color+velocity MRT, depth
 * renderer.render(scene, camera);
 * upscaler.dispatch({ color, depth, velocity });
 * upscaler.endFrame(camera);                   // clears jitter
 * // present upscaler.outputTexture on a fullscreen quad
 * ```
 * Feed `upscaler.unjitteredProjectionMatrix` to the scene's `velocity` node
 * via `setProjectionMatrix` so motion vectors stay jitter-free.
 */
export class CandidateUpscaler {
    //* Public State

    /** Runtime tuning knobs — mutate freely between frames. */
    readonly settings: RuntimeSettings = {
        sharpness: 0.8,
        rcasDenoise: false,
        maxAccumulation: 24,
        exposure: 1.0,
        autoExposure: true,
        lockThinFeatures: true,
        detectShadingChanges: true,
        debugView: DebugView.None,
    };

    /**
     * Jitter-free projection matrix for the current frame. Pass to the
     * scene velocity node (`velocity.setProjectionMatrix(...)`) — the
     * instance is stable, its contents update in `beginFrame`.
     */
    readonly unjitteredProjectionMatrix = new Matrix4();

    //* Internals

    private readonly _renderer: WebGPURenderer;
    private readonly _rcasShader: string;
    private readonly _candidateBundle: CandidateBundleId | null;
    private _device!: GPUDevice;
    private _constants!: ConstantsBuffer;
    private _timer!: GpuTimer;
    private _linearSampler!: GPUSampler;

    private _blitPass!: ComputePass;
    private _easuPass!: ComputePass;
    private _rcasPass!: ComputePass;
    private _reconstructPass!: ComputePass;
    private _accumulatePass!: ComputePass;
    private _exposurePass!: ComputePass;
    private _generateReactivePass!: ComputePass;
    private _shadingChangePass!: ComputePass;
    private _debugPass!: ComputePass;
    private _depthClipPass: ComputePass | null = null;
    private _prepareReactivityPass: ComputePass | null = null;
    private _shadingSpdPass: ComputePass | null = null;
    private _shadingResolvePass: ComputePass | null = null;
    private _lumaInstabilityPass: ComputePass | null = null;

    private _path: UpscalePath = 'temporal';
    private _displayWidth = 0;
    private _displayHeight = 0;
    private _renderWidth = 0;
    private _renderHeight = 0;
    private _ratio = 1;

    private _jitter!: JitterSequence;
    private _jitterEnabled = true;
    private _frameIndex = 0;
    private _pendingReset = true;
    private _warnedMsaa = false;
    private _historyIndex = 0;
    private _depthIndex = 0;
    private _initialized = false;
    private _preparing: Promise<void> | null = null;
    private _generation = 0;
    private _deviceLost = false;

    // GPU-side working set (owned raw textures + the three-visible output)
    private _output: StorageTexture | null = null;
    private _outputGPU: GPUTexture | null = null;
    private _history: [GPUTexture, GPUTexture] | null = null;
    // Luminance-stability lock state (r = lock lifetime, g = locked luma),
    // ping-ponged in lockstep with history.
    private _locks: [GPUTexture, GPUTexture] | null = null;
    private _dilatedDepth: [GPUTexture, GPUTexture] | null = null;
    private _dilatedMotion: GPUTexture | null = null;
    private _masks: GPUTexture | null = null;
    private _easuOutput: GPUTexture | null = null;
    // Auto-exposure state: 1×1 exposure value (r = exposure, g = avg luma),
    // ping-ponged so eye-adaptation can ease from last frame's value.
    private _exposure: [GPUTexture, GPUTexture] | null = null;
    // 1×1 zero texture bound in place of a reactive mask when the caller
    // doesn't supply one (WebGPU zero-inits it, so reactivity reads 0).
    private _reactiveDummy: GPUTexture | null = null;
    // Render-res target the auto-generated reactive mask is written into when
    // the caller passes an opaque-only color to diff against the final color.
    private _reactiveGenerated: GPUTexture | null = null;
    // Candidate-only source graph resources. Production never allocates these.
    private _reconstructedDepth: GPUBuffer | null = null;
    private _inputSignals: GPUTexture | null = null;
    private _preparedMasks: GPUTexture | null = null;
    private _accumulation: [GPUTexture, GPUTexture] | null = null;
    private _newLocks: GPUBuffer | null = null;
    private _lumaPyramid: GPUTexture | null = null;
    private _shadingPyramid: GPUTexture | null = null;
    private _shadingChange: GPUTexture | null = null;
    private _lumaHistory: [GPUTexture, GPUTexture] | null = null;
    private _lumaInstability: GPUTexture | null = null;
    // Production shading-change detector state (distinct from the candidate
    // resolver's _lumaHistory/_shadingChange above).
    private _shadingLumaHistory: [GPUTexture, GPUTexture] | null = null;
    private _shadingSignal: GPUTexture | null = null;

    //* Published Guides (TEMPORAL-GUIDES-SPEC §4)
    // The production working set is allocated as three StorageTextures so the
    // guides bundle is consumable outside (TSL texture() nodes, raw bind
    // groups); the raw fields above keep holding the GPU handles the encode
    // paths bind. Candidate-bundle resources stay raw and unpublished.
    private _guideTex: {
        dilatedMotion: StorageTexture | null;
        dilatedDepth: [StorageTexture, StorageTexture] | null;
        masks: StorageTexture | null;
        reactiveGenerated: StorageTexture | null;
        shadingSignal: StorageTexture | null;
        exposure: [StorageTexture, StorageTexture] | null;
        locks: [StorageTexture, StorageTexture] | null;
        history: [StorageTexture, StorageTexture] | null;
    } = {
        dilatedMotion: null,
        dilatedDepth: null,
        masks: null,
        reactiveGenerated: null,
        shadingSignal: null,
        exposure: null,
        locks: null,
        history: null,
    };
    private _guides: TemporalGuides | null = null;
    // Ping-pong halves most recently written, so the guides getters resolve
    // "current" vs "previous" correctly both mid-frame (between the split
    // dispatches) and after the frame-end index flips.
    private _latestDepthWrite = 0;
    private _latestHistoryWrite = 0;
    // A split frame is in flight: dispatchGuides() ran, dispatchUpscale()
    // hasn't. Guards against double-encoding the guides stage.
    private _guidesPending = false;

    constructor(options: { renderer: WebGPURenderer });
    constructor(options: UpscalerInternalOptions) {
        this._renderer = options.renderer;
        this._rcasShader = options._rcasShader ?? RCAS_SHADER;
        const candidate = options._candidateBundle;
        if (
            candidate !== undefined &&
            candidate !== 'source-filter-bundle-v1' &&
            candidate !== 'source-structural-bundle-v1' &&
            candidate !== 'source-spd-resolver-bundle-v1'
        )
            throw new Error(`@pmndrs/upscaler: unknown internal candidate bundle ${candidate}.`);
        this._candidateBundle = candidate ?? null;
    }

    private get _usesStructuralInputs(): boolean {
        return (
            this._candidateBundle === 'source-structural-bundle-v1' ||
            this._candidateBundle === 'source-spd-resolver-bundle-v1'
        );
    }

    private get _usesSourceResolver(): boolean {
        return this._candidateBundle === 'source-spd-resolver-bundle-v1';
    }

    /**
     * Compiles all compute pipelines. Call once after `renderer.init()`.
     */
    get isReady(): boolean { return this._initialized && !this._deviceLost; }

    prepare(): Promise<void> { return this.init(); }

    init(): Promise<void> {
        if (this._deviceLost) return Promise.reject(new Error("Candidate GPU device lost."));
        if (this._initialized) return Promise.resolve();
        if (this._preparing) return this._preparing;
        this._preparing = this._compile();
        return this._preparing;
    }

    private async _compile(): Promise<void> {
        const generation = this._generation;
        const device = getDevice(this._renderer);
        void device.lost.then(() => { if (generation === this._generation) this._deviceLost = true; });
        this._device = device;
        this._constants = new ConstantsBuffer(device);
        this._timer = new GpuTimer(device);
        this._linearSampler = device.createSampler({
            label: 'upscale-linear-clamp',
            magFilter: 'linear',
            minFilter: 'linear',
            addressModeU: 'clamp-to-edge',
            addressModeV: 'clamp-to-edge',
        });

        this._jitter = new JitterSequence(this._ratio);
        const create = async (...args: Parameters<typeof ComputePass.create>): Promise<ComputePass> => {
            const pass = await ComputePass.create(...args);
            if (generation !== this._generation || this._deviceLost) throw new Error('Candidate preparation cancelled.');
            return pass;
        };

        this._blitPass = await create(device, 'blit', BLIT_SHADER);
        this._easuPass = await create(
            device,
            'easu',
            this._candidateBundle ? EASU_SOURCE_APPROX_SHADER : EASU_SHADER,
            this._candidateBundle
                ? {
                      shaderKey: 'fsr1-source-approx-v1',
                      assembledChunks: ['constants', 'easu-source-approx'],
                  }
                : {},
        );
        this._rcasPass = await create(device, 'rcas', this._rcasShader);
        this._reconstructPass = await create(
            device,
            'reconstruct',
            this._candidateBundle ? PREPARE_INPUTS_SOURCE_SHADER : RECONSTRUCT_SHADER,
            this._candidateBundle
                ? {
                      shaderKey: this._usesStructuralInputs
                          ? 'fsr315-prepare-inputs-structural-v1'
                          : 'fsr315-prepare-inputs-filter-v1',
                      assembledChunks: ['constants', 'color', 'depth', 'candidate-depth', 'prepare-inputs'],
                      constants: {
                          MOTION_INPUT_AT_DISPLAY_RESOLUTION: 0,
                          MOTION_CANCEL_JITTER: 0,
                          MOTION_SCALE_X: 1,
                          MOTION_SCALE_Y: 1,
                          PREPARE_STRUCTURAL_SIGNALS: this._usesStructuralInputs ? 1 : 0,
                      },
                  }
                : {},
        );
        const accumulateShader = this._usesSourceResolver
            ? ACCUMULATE_SOURCE_RESOLVER_SHADER
            : this._usesStructuralInputs
              ? ACCUMULATE_SOURCE_STRUCTURAL_SHADER
              : this._candidateBundle
                ? ACCUMULATE_SOURCE_FILTER_SHADER
                : ACCUMULATE_SHADER;
        this._accumulatePass = await create(device, 'accumulate', accumulateShader, {
            shaderKey: this._candidateBundle
                ? this._usesSourceResolver
                    ? 'fsr315-source-resolver-v1'
                    : this._usesStructuralInputs
                      ? 'fsr315-source-filter-structural-v1'
                      : 'fsr315-source-filter-v1'
                : 'baseline:accumulate',
            assembledChunks: this._candidateBundle
                ? ['constants', 'color', 'tonemap', 'candidate-accumulate']
                : [],
        });
        this._exposurePass = await create(
            device,
            'exposure',
            this._usesSourceResolver
                ? LUMA_SPD_SOURCE_SHADER
                : this._candidateBundle
                  ? EXPOSURE_HISTORY_SOURCE_SHADER
                  : LUMINANCE_PYRAMID_SERIAL_SHADER,
            this._candidateBundle
                ? {
                      shaderKey: this._usesSourceResolver
                          ? 'fsr315-luma-spd-v1'
                          : 'fsr315-exposure-history-v1',
                      assembledChunks: ['constants', 'candidate-exposure'],
                  }
                : {},
        );
        this._shadingChangePass = await create(device, 'shading-change', SHADING_CHANGE_SHADER);
        this._generateReactivePass = await create(
            device,
            'gen-reactive',
            this._usesStructuralInputs
                ? GENERATE_REACTIVE_SOURCE_SHADER
                : GENERATE_REACTIVE_SHADER,
            this._usesStructuralInputs
                ? {
                      shaderKey: 'fsr315-generate-reactive-policy-v1',
                      assembledChunks: ['constants', 'generate-reactive-source-policy'],
                      constants: {
                          REACTIVE_USE_COMPONENT_MAX: 1,
                          REACTIVE_APPLY_THRESHOLD: 1,
                          REACTIVE_BINARY: 0,
                          REACTIVE_THRESHOLD: 0.04,
                          REACTIVE_SCALE: 2,
                          REACTIVE_BINARY_VALUE: 1,
                      },
                  }
                : {},
        );
        const debugShader = this._usesSourceResolver
            ? DEBUG_SOURCE_RESOLVER_SHADER
            : this._usesStructuralInputs
              ? DEBUG_SOURCE_STRUCTURAL_SHADER
              : this._candidateBundle
                ? DEBUG_SOURCE_FILTER_SHADER
                : DEBUG_SHADER;
        this._debugPass = await create(device, 'debug', debugShader, {
            shaderKey: this._candidateBundle
                ? `${this._candidateBundle}:debug-v1`
                : 'baseline:debug',
            assembledChunks: this._candidateBundle
                ? ['constants', 'color', 'candidate-debug']
                : [],
        });
        if (this._candidateBundle) {
            this._depthClipPass = await create(device, 'depth-clip', DEPTH_CLIP_SOURCE_SHADER, {
                shaderKey: this._usesStructuralInputs
                    ? 'fsr315-depth-clip-structural-v1'
                    : 'fsr315-depth-clip-filter-v1',
                assembledChunks: ['constants', 'depth', 'candidate-depth', 'depth-clip'],
                constants: {
                    DEPTH_CLIP_MOTION_DIVERGENCE: this._usesStructuralInputs ? 1 : 0,
                },
            });
        }
        if (this._usesStructuralInputs) {
            this._prepareReactivityPass = await create(
                device,
                'prepare-reactivity',
                PREPARE_REACTIVITY_SOURCE_SHADER,
                {
                    shaderKey: 'fsr315-prepare-reactivity-v1',
                    assembledChunks: ['constants', 'prepare-reactivity'],
                },
            );
        }
        if (this._usesSourceResolver) {
            this._shadingSpdPass = await create(
                device,
                'shading-spd',
                SHADING_CHANGE_SPD_SOURCE_SHADER,
                {
                    shaderKey: 'fsr315-shading-change-spd-v1',
                    assembledChunks: ['constants', 'shading-change-spd'],
                },
            );
            this._shadingResolvePass = await create(
                device,
                'shading-resolve',
                SHADING_CHANGE_RESOLVE_SOURCE_SHADER,
                {
                    shaderKey: 'fsr315-shading-change-resolve-v1',
                    assembledChunks: ['constants', 'shading-change-resolve'],
                },
            );
            this._lumaInstabilityPass = await create(
                device,
                'luma-instability',
                LUMA_INSTABILITY_SOURCE_SHADER,
                {
                    shaderKey: 'fsr315-luma-instability-v1',
                    assembledChunks: ['constants', 'luma-instability'],
                },
            );
        }

        this._jitter = new JitterSequence(this._ratio);
        this._initialized = true;
    }

    /**
     * (Re)configures resolutions and the active pipeline. Allocates the
     * working texture set — call on startup, resize, or mode change.
     * @param config - Display size, quality mode/ratio, and pipeline path
     */
    configure(config: UpscalerConfig): void {
        if (!this._preparing) void this.init().catch(error => console.error(error));

        this._path = config.path ?? 'temporal';
        this._jitterEnabled = config.jitter ?? true;
        this._displayWidth = Math.max(1, Math.floor(config.displayWidth));
        this._displayHeight = Math.max(1, Math.floor(config.displayHeight));

        if (config.renderWidth && config.renderHeight) {
            // Explicit render size — the input is produced by an external pass
            // whose resolution we don't control (e.g. the TSL node feeding a
            // reduced-res effect graph). Match it exactly and derive the ratio.
            this._renderWidth = Math.max(1, Math.floor(config.renderWidth));
            this._renderHeight = Math.max(1, Math.floor(config.renderHeight));
            this._ratio = this._displayWidth / this._renderWidth;
        } else {
            this._ratio =
                config.customUpscaleRatio ??
                getQualityModeRatio(config.qualityMode ?? QualityMode.Quality);
            const render = getRenderResolution(this._displayWidth, this._displayHeight, this._ratio);
            this._renderWidth = render.width;
            this._renderHeight = render.height;
        }

        this._jitter.setRatio(this._ratio);
        this._allocateTextures();
        this.resetHistory();
    }

    //* Accessors

    /** Render (input) resolution in pixels. */
    get renderWidth(): number {
        return this._renderWidth;
    }

    get renderHeight(): number {
        return this._renderHeight;
    }

    /** Display (output) resolution in pixels. */
    get displayWidth(): number {
        return this._displayWidth;
    }

    get displayHeight(): number {
        return this._displayHeight;
    }

    /** Current upscale ratio (display / render). */
    get upscaleRatio(): number {
        return this._ratio;
    }

    /** Number of jitter phases at the current ratio. */
    get jitterPhaseCount(): number {
        return this._jitter.phaseCount;
    }

    /**
     * The upscaled result as a three texture — sample it on a fullscreen
     * quad or feed it into later post-processing. Values remain in the
     * caller's linear/HDR domain; presentation is the caller's responsibility.
     */
    get outputTexture(): Texture {
        if (!this._output) {
            if (this._path === 'guides') {
                throw new Error(
                    "@pmndrs/upscaler: the 'guides' path produces no upscaled output — " +
                        'consume the guides bundle instead (upscaler.guides).',
                );
            }
            throw new Error('@pmndrs/upscaler: configure() must run before outputTexture is used.');
        }
        return this._output;
    }

    /**
     * The published temporal-guides bundle (dilated motion/depth,
     * disocclusion, and the late data products) as ordinary three textures.
     * Available on the `temporal` and `guides` paths after `configure()`.
     * See {@link TemporalGuides} for each product's contract, and
     * docs/temporal-guides.md for the frame stages and consumer rules.
     */
    get guides(): TemporalGuides {
        if (!this._guides) {
            throw new Error(
                '@pmndrs/upscaler: guides are only available on the temporal or guides ' +
                    'paths, after configure().',
            );
        }
        return this._guides;
    }

    /**
     * True while a split frame is in flight — {@link dispatchGuides} has run
     * this frame and {@link dispatchUpscale} hasn't yet. Lets a driver decide
     * between finishing the split frame and the monolithic {@link dispatch}.
     */
    get guidesPending(): boolean {
        return this._guidesPending;
    }

    /** Per-pass GPU times (ms) when timestamp queries are supported. */
    get gpuTimings(): ReadonlyMap<string, number> {
        return this._timer.timings;
    }

    /** Drops all temporal history on the next dispatch (camera cut etc.). */
    resetHistory(): void {
        this._pendingReset = true;
        this._jitter.reset();
    }

    //* Frame Lifecycle

    /**
     * Starts a frame: advances the jitter sequence and applies it to the
     * camera as a sub-pixel view offset (same mechanism as three's TRAA).
     * No-op on non-temporal paths, or when jitter is disabled (see the
     * `jitter` config flag — the temporal path still reprojects and
     * accumulates, it just doesn't add the sub-pixel offset).
     * @param camera - The scene camera (perspective or orthographic)
     */
    beginFrame(camera: JitterableCamera): void {
        // Snapshot the jitter-free projection for velocity before offsetting.
        camera.updateProjectionMatrix();
        this.unjitteredProjectionMatrix.copy(camera.projectionMatrix);

        if (this._path !== 'temporal' || !this._jitterEnabled) return;

        this._jitter.advance();
        const [jx, jy] = this._jitter.current;
        camera.setViewOffset(
            this._renderWidth,
            this._renderHeight,
            jx,
            jy,
            this._renderWidth,
            this._renderHeight,
        );
    }

    /**
     * Ends a frame: removes the jitter view offset from the camera.
     * @param camera - The camera passed to {@link beginFrame}
     */
    endFrame(camera: JitterableCamera): void {
        if (camera.view !== null && camera.view.enabled) {
            camera.clearViewOffset();
        }
    }

    /**
     * Encodes and submits the upscaling passes for this frame. Call after
     * the scene has been rendered into the input textures.
     * @param inputs - Scene color (+ depth/velocity for the temporal path) and camera info
     */
    dispatch(inputs: CandidateDispatchInputs, camera: JitterableCamera): void {
        if (this._path === 'guides') {
            throw new Error(
                "@pmndrs/upscaler: the 'guides' path has no upscale — drive it with dispatchGuides().",
            );
        }
        if (this._guidesPending) {
            throw new Error(
                '@pmndrs/upscaler: a split frame is in flight — finish it with dispatchUpscale() ' +
                    'instead of dispatch().',
            );
        }
        if (!this._output || !this._outputGPU) {
            throw new Error('@pmndrs/upscaler: configure() must run before dispatch().');
        }

        this._writeConstants(inputs, camera);
        this._constants.upload();

        const colorGPU = getGPUTexture(this._renderer, inputs.color);
        this._checkMsaa(colorGPU, 'color');
        const encoder = this._device.createCommandEncoder({ label: 'upscale' });
        this._timer.beginFrame();

        switch (this._path) {
            case 'bilinear':
                this._encodeBlit(
                    encoder,
                    colorGPU.createView(),
                    this._exposure![0].createView(),
                    colorGPU.createView(),
                );
                break;
            case 'spatial':
                this._encodeSpatial(encoder, colorGPU);
                break;
            case 'temporal':
                this._encodeTemporal(encoder, colorGPU, inputs);
                break;
        }

        this._timer.resolve(encoder);
        this._device.queue.submit([encoder.finish()]);
        this._timer.readback();

        this._frameIndex++;
        this._pendingReset = false;
        if (this._path === 'temporal') {
            this._historyIndex = 1 - this._historyIndex;
            this._depthIndex = 1 - this._depthIndex;
        }
    }

    /**
     * Encodes and submits only the early geometry stage — the reconstruct
     * pass producing the {@link TemporalGuides} products `dilatedMotion`,
     * `dilatedDepth`, and `disocclusion` — so effects that run before the
     * final beauty color exists can consume them.
     *
     * On the `temporal` path this starts a split frame: render/composite the
     * final color afterwards, then finish with {@link dispatchUpscale}. On
     * the `guides` path this is the whole frame. Queue ordering makes the
     * outputs visible to any work submitted afterwards — no explicit sync.
     * @param inputs - Depth + velocity (+ optional reset/deltaTime)
     * @param camera - The scene camera (near/far and projection type)
     */
    dispatchGuides(inputs: GuideDispatchInputs, camera: JitterableCamera): void {
        if (this._path !== 'temporal' && this._path !== 'guides') {
            throw new Error(
                `@pmndrs/upscaler: dispatchGuides() requires the temporal or guides path (got '${this._path}').`,
            );
        }
        if (!this._dilatedMotion) {
            throw new Error('@pmndrs/upscaler: configure() must run before dispatchGuides().');
        }
        if (this._guidesPending) {
            throw new Error(
                '@pmndrs/upscaler: dispatchGuides() already ran this frame — finish with dispatchUpscale().',
            );
        }
        if (this._candidateBundle) {
            throw new Error(
                '@pmndrs/upscaler: candidate bundles support only the monolithic dispatch().',
            );
        }

        this._writeConstants(inputs, camera);
        this._constants.upload();

        const encoder = this._device.createCommandEncoder({ label: 'upscale-guides' });
        this._timer.beginFrame();
        this._encodeGuides(encoder, inputs);
        this._timer.resolve(encoder);
        this._device.queue.submit([encoder.finish()]);
        this._timer.readback();

        if (this._path === 'guides') {
            // The frame ends here — there is no late stage.
            this._frameIndex++;
            this._pendingReset = false;
            this._depthIndex = 1 - this._depthIndex;
        } else {
            this._guidesPending = true;
        }
    }

    /**
     * Finishes a split frame: encodes and submits everything after the
     * geometry stage (reactive, exposure, shading change, accumulate, and
     * the RCAS/output pass). Requires {@link dispatchGuides} earlier in the
     * same frame; equivalent to {@link dispatch} apart from the split.
     * @param inputs - Scene color (+ optional reactive/exposure inputs)
     * @param camera - The camera passed to {@link dispatchGuides}
     */
    dispatchUpscale(inputs: CandidateDispatchInputs, camera: JitterableCamera): void {
        if (this._path !== 'temporal') {
            throw new Error(
                `@pmndrs/upscaler: dispatchUpscale() requires the temporal path (got '${this._path}').`,
            );
        }
        if (!this._guidesPending) {
            throw new Error(
                '@pmndrs/upscaler: call dispatchGuides() first (or use the all-in-one dispatch()).',
            );
        }
        if (!this._output || !this._outputGPU) {
            throw new Error('@pmndrs/upscaler: configure() must run before dispatchUpscale().');
        }

        // Rewritten (not reused) so color-dependent flags — reactive, external
        // exposure — reflect this call's inputs. Jitter and reset state are
        // unchanged since the guides stage, so the shared UBO stays coherent.
        this._writeConstants(inputs, camera);
        this._constants.upload();

        const colorGPU = getGPUTexture(this._renderer, inputs.color);
        this._checkMsaa(colorGPU, 'color');
        const encoder = this._device.createCommandEncoder({ label: 'upscale-late' });
        this._timer.beginFrame();
        this._encodeLate(encoder, colorGPU, inputs);
        this._timer.resolve(encoder);
        this._device.queue.submit([encoder.finish()]);
        this._timer.readback();

        this._guidesPending = false;
        this._frameIndex++;
        this._pendingReset = false;
        this._historyIndex = 1 - this._historyIndex;
        this._depthIndex = 1 - this._depthIndex;
    }

    /** Releases all GPU resources. */
    dispose(): void {
        this._generation++;
        this._preparing = null;
        this._destroyTextures();
        this._constants?.dispose();
        this._timer?.dispose();
        this._initialized = false;
    }

    //* Pass Encoding

    // `alpha` names the texture whose .a carries the caller's alpha — the color
    // input itself everywhere except the production temporal graph, where the
    // input's .a is the accumulation age and the resolved alpha lives in the
    // locks buffer (see packages/core/src/shaders/accumulate.ts).
    private _encodeBlit(
        encoder: GPUCommandEncoder,
        input: GPUTextureView,
        exposure: GPUTextureView,
        alpha: GPUTextureView,
    ): void {
        const bindGroup = this._blitPass.createBindGroup([
            { buffer: this._constants.buffer },
            input,
            this._linearSampler,
            exposure,
            this._outputView(),
            alpha,
        ]);
        const pass = encoder.beginComputePass({
            label: 'upscale-blit',
            timestampWrites: this._timer.passDescriptor('blit'),
        });
        this._blitPass.dispatch(pass, bindGroup, this._displayWidth, this._displayHeight);
        pass.end();
    }

    private _encodeSpatial(encoder: GPUCommandEncoder, colorGPU: GPUTexture): void {
        //* EASU — edge-adaptive upscale into the display-res intermediate
        const easuBindGroup = this._easuPass.createBindGroup([
            { buffer: this._constants.buffer },
            colorGPU.createView(),
            this._easuOutput!.createView(),
        ]);
        const easuPass = encoder.beginComputePass({
            label: 'upscale-easu',
            timestampWrites: this._timer.passDescriptor('easu'),
        });
        this._easuPass.dispatch(easuPass, easuBindGroup, this._displayWidth, this._displayHeight);
        easuPass.end();

        //* RCAS — sharpen in the caller's color domain
        const exposureView = this._exposure![0].createView();
        if (this.settings.sharpness > 0) {
            this._encodeRcas(
                encoder,
                this._easuOutput!.createView(),
                exposureView,
                this._easuOutput!.createView(),
            );
        } else {
            this._encodeBlit(
                encoder,
                this._easuOutput!.createView(),
                exposureView,
                this._easuOutput!.createView(),
            );
        }
    }

    private _encodeTemporal(
        encoder: GPUCommandEncoder,
        colorGPU: GPUTexture,
        inputs: CandidateDispatchInputs,
    ): void {
        if (!inputs.depth || !inputs.velocity) {
            throw new Error('@pmndrs/upscaler: the temporal path requires depth and velocity inputs.');
        }
        if (this._candidateBundle) {
            this._encodeCandidateTemporal(encoder, colorGPU, inputs);
            return;
        }

        // The frame's two stages (TEMPORAL-GUIDES-SPEC §3): geometry guides
        // need only depth + velocity; everything after needs the beauty color.
        // Composed on one encoder here so the monolithic dispatch keeps its
        // single submit — the seam exists for the split-dispatch guides API.
        this._encodeGuides(encoder, { depth: inputs.depth, velocity: inputs.velocity });
        this._encodeLate(encoder, colorGPU, inputs);
    }

    // Early stage — the reconstruct pass (fused dilate + depth clip). Produces
    // the signal-agnostic geometry guides: dilated depth/motion, disocclusion.
    private _encodeGuides(encoder: GPUCommandEncoder, inputs: GuideDispatchInputs): void {
        const depthGPU = getGPUTexture(this._renderer, inputs.depth);
        const velocityGPU = getGPUTexture(this._renderer, inputs.velocity);
        this._checkMsaa(depthGPU, 'depth');
        this._checkMsaa(velocityGPU, 'velocity');
        // Stencil-less depth formats bind directly; combined formats need a
        // depth-only view for texture_depth_2d.
        const depthView = depthGPU.createView(
            depthGPU.format.includes('stencil') ? { aspect: 'depth-only' } : undefined,
        );
        const depthCur = this._dilatedDepth![this._depthIndex];
        const depthPrev = this._dilatedDepth![1 - this._depthIndex];
        this._latestDepthWrite = this._depthIndex;

        //* Reconstruct — dilate (nearest-depth motion/depth over 3×3) + depth
        //* clip (disocclusion vs last frame's dilated depth) fused into one pass.
        const reconstructBindGroup = this._reconstructPass.createBindGroup([
            { buffer: this._constants.buffer },
            depthView,
            velocityGPU.createView(),
            depthPrev.createView(),
            depthCur.createView(),
            this._dilatedMotion!.createView(),
            this._masks!.createView(),
        ]);
        const reconstructPass = encoder.beginComputePass({
            label: 'upscale-reconstruct',
            timestampWrites: this._timer.passDescriptor('reconstruct'),
        });
        this._reconstructPass.dispatch(
            reconstructPass,
            reconstructBindGroup,
            this._renderWidth,
            this._renderHeight,
        );
        reconstructPass.end();
    }

    // Late stage — everything that needs the final beauty color: reactive,
    // exposure, shading change, accumulate, and the output pass.
    private _encodeLate(
        encoder: GPUCommandEncoder,
        colorGPU: GPUTexture,
        inputs: DispatchInputs,
    ): void {
        const depthCur = this._dilatedDepth![this._depthIndex];
        const historyIn = this._history![this._historyIndex];
        this._latestHistoryWrite = 1 - this._historyIndex;
        const historyOut = this._history![1 - this._historyIndex];
        const locksIn = this._locks![this._historyIndex];
        const locksOut = this._locks![1 - this._historyIndex];
        const exposurePrev = this._exposure![this._historyIndex];
        const exposureCur = this._exposure![1 - this._historyIndex];
        //* Reactive mask — merge-not-overwrite (TEMPORAL-GUIDES-SPEC §6).
        //* With an opaque-only color, the generator runs and max-merges any
        //* incoming mask (explicit, or effect-written into guides.reactive
        //* and passed back as `reactive`); an explicit mask alone binds
        //* directly; else the zero dummy.
        let reactiveView: GPUTextureView;
        if (inputs.reactiveOpaqueColor) {
            let incomingView = this._reactiveDummy!.createView();
            if (inputs.reactive) {
                const incoming = getGPUTexture(this._renderer, inputs.reactive);
                if (incoming === this._reactiveGenerated) {
                    throw new Error(
                        '@pmndrs/upscaler: `reactive` must not be the generated mask itself ' +
                            '(guides.reactive) while `reactiveOpaqueColor` is set — the generator ' +
                            'writes that texture. Pass one of the two, not both.',
                    );
                }
                incomingView = incoming.createView();
            }
            const opaqueGPU = getGPUTexture(this._renderer, inputs.reactiveOpaqueColor);
            const genBindGroup = this._generateReactivePass.createBindGroup([
                { buffer: this._constants.buffer },
                opaqueGPU.createView(),
                colorGPU.createView(),
                this._reactiveGenerated!.createView(),
                incomingView,
            ]);
            const genPass = encoder.beginComputePass({
                label: 'upscale-gen-reactive',
                timestampWrites: this._timer.passDescriptor('genReactive'),
            });
            this._generateReactivePass.dispatch(
                genPass,
                genBindGroup,
                this._renderWidth,
                this._renderHeight,
            );
            genPass.end();
            reactiveView = this._reactiveGenerated!.createView();
        } else if (inputs.reactive) {
            reactiveView = getGPUTexture(this._renderer, inputs.reactive).createView();
        } else {
            reactiveView = this._reactiveDummy!.createView();
        }

        //* Exposure — reduce scene luminance to a pre-exposure (auto-exposure).
        // Runs first; every later pass reads this frame's value from exposureCur.
        // App-supplied exposure when given, else the 1×1 dummy (ignored unless
        // FLAG_EXTERNAL_EXPOSURE is set — reuse the reactive dummy as a valid
        // texture_2d<f32> placeholder rather than allocate a second one).
        const externalExposureView = inputs.exposureTexture
            ? getGPUTexture(this._renderer, inputs.exposureTexture).createView()
            : this._reactiveDummy!.createView();
        // Host pre-exposure input — the zero dummy publishes as 1.0 (inert).
        const hostPreExposureView = inputs.preExposureTexture
            ? getGPUTexture(this._renderer, inputs.preExposureTexture).createView()
            : this._reactiveDummy!.createView();
        const exposureBindGroup = this._exposurePass.createBindGroup([
            { buffer: this._constants.buffer },
            colorGPU.createView(),
            this._linearSampler,
            exposurePrev.createView(),
            exposureCur.createView(),
            externalExposureView,
            hostPreExposureView,
            // Production pyramid's reset signal: the zero dummy (no reset).
            this._reactiveDummy!.createView(),
        ]);
        const exposurePass = encoder.beginComputePass({
            label: 'upscale-exposure',
            timestampWrites: this._timer.passDescriptor('exposure'),
        });
        // One workgroup performs the whole reduction (see luminancePyramid.ts).
        this._exposurePass.dispatch(exposurePass, exposureBindGroup, 8, 8);
        exposurePass.end();

        //* Shading Change — signed luma-difference pyramid (skipped entirely
        //* when the detector is off; accumulate then reads a zero dummy).
        let shadingSignalView = this._reactiveDummy!.createView();
        if (this.settings.detectShadingChanges) {
            const shadingLumaIn = this._shadingLumaHistory![this._historyIndex];
            const shadingLumaOut = this._shadingLumaHistory![1 - this._historyIndex];
            const shadingBindGroup = this._shadingChangePass.createBindGroup([
                { buffer: this._constants.buffer },
                colorGPU.createView(),
                shadingLumaIn.createView(),
                this._dilatedMotion!.createView(),
                exposureCur.createView(),
                exposurePrev.createView(),
                shadingLumaOut.createView(),
                this._shadingSignal!.createView(),
                this._masks!.createView(),
            ]);
            const shadingPass = encoder.beginComputePass({
                label: 'upscale-shading-change',
                timestampWrites: this._timer.passDescriptor('shadingChange'),
            });
            // Half-resolution grid: one thread per 2×2 render block (the pass
            // covers a 16×16 render tile per workgroup — see shadingChange.ts).
            this._shadingChangePass.dispatch(
                shadingPass,
                shadingBindGroup,
                Math.max(1, Math.ceil(this._renderWidth / 2)),
                Math.max(1, Math.ceil(this._renderHeight / 2)),
            );
            shadingPass.end();
            shadingSignalView = this._shadingSignal!.createView();
        }

        //* Accumulate — jittered upsample + history reprojection/rectification
        const accumulateBindGroup = this._accumulatePass.createBindGroup([
            { buffer: this._constants.buffer },
            colorGPU.createView(),
            this._dilatedMotion!.createView(),
            this._masks!.createView(),
            historyIn.createView(),
            this._linearSampler,
            historyOut.createView(),
            locksIn.createView(),
            locksOut.createView(),
            exposureCur.createView(),
            reactiveView,
            exposurePrev.createView(),
            shadingSignalView,
            // No relight here: zero leaves history unscaled.
            this._reactiveDummy!.createView(),
        ]);
        const accumulatePass = encoder.beginComputePass({
            label: 'upscale-accumulate',
            timestampWrites: this._timer.passDescriptor('accumulate'),
        });
        this._accumulatePass.dispatch(
            accumulatePass,
            accumulateBindGroup,
            this._displayWidth,
            this._displayHeight,
        );
        accumulatePass.end();

        //* Output — debug view, RCAS sharpen, or plain resolve
        if (this.settings.debugView !== DebugView.None) {
            const debugBindGroup = this._debugPass.createBindGroup([
                { buffer: this._constants.buffer },
                this._dilatedMotion!.createView(),
                this._masks!.createView(),
                depthCur.createView(),
                historyOut.createView(),
                locksOut.createView(),
                exposureCur.createView(),
                colorGPU.createView(),
                reactiveView,
                this._outputView(),
            ]);
            const debugPass = encoder.beginComputePass({
                label: 'upscale-debug',
                timestampWrites: this._timer.passDescriptor('output'),
            });
            this._debugPass.dispatch(
                debugPass,
                debugBindGroup,
                this._displayWidth,
                this._displayHeight,
            );
            debugPass.end();
        } else if (this.settings.sharpness > 0) {
            this._encodeRcas(
                encoder,
                historyOut.createView(),
                exposureCur.createView(),
                locksOut.createView(),
            );
        } else {
            this._encodeBlit(
                encoder,
                historyOut.createView(),
                exposureCur.createView(),
                locksOut.createView(),
            );
        }
    }

    private _encodeCandidateTemporal(
        encoder: GPUCommandEncoder,
        colorGPU: GPUTexture,
        inputs: CandidateDispatchInputs,
    ): void {
        const depthGPU = getGPUTexture(this._renderer, inputs.depth!);
        const velocityGPU = getGPUTexture(this._renderer, inputs.velocity!);
        this._checkMsaa(depthGPU, 'depth');
        this._checkMsaa(velocityGPU, 'velocity');
        const depthView = depthGPU.createView(
            depthGPU.format.includes('stencil') ? { aspect: 'depth-only' } : undefined,
        );

        const historyIn = this._history![this._historyIndex];
        const historyOut = this._history![1 - this._historyIndex];
        const locksIn = this._locks![this._historyIndex];
        const locksOut = this._locks![1 - this._historyIndex];
        const exposurePrev = this._exposure![this._historyIndex];
        const exposureCur = this._exposure![1 - this._historyIndex];
        const depthCur = this._dilatedDepth![this._depthIndex];
        const externalConditioning = inputs.exposureTexture
            ? getGPUTexture(this._renderer, inputs.exposureTexture).createView()
            : this._reactiveDummy!.createView();
        const hostPreExposure = inputs.preExposureTexture
            ? getGPUTexture(this._renderer, inputs.preExposureTexture).createView()
            : this._reactiveDummy!.createView();

        // Atomic scatter/lock buffers are frame-transient. GPU clears preserve
        // the pass boundary without a CPU upload proportional to resolution.
        encoder.clearBuffer(this._reconstructedDepth!);
        if (this._newLocks) encoder.clearBuffer(this._newLocks);

        //* Reactive Generation ===
        let reactiveView: GPUTextureView;
        if (inputs.reactive) {
            reactiveView = getGPUTexture(this._renderer, inputs.reactive).createView();
        } else if (inputs.reactiveOpaqueColor) {
            const opaqueGPU = getGPUTexture(this._renderer, inputs.reactiveOpaqueColor);
            // The filter bundle reuses the production generator, which now has
            // the incoming-mask binding — feed it the inert dummy. The
            // structural bundle's source-policy shader has no such binding.
            const genResources: GPUBindingResource[] = [
                { buffer: this._constants.buffer },
                opaqueGPU.createView(),
                colorGPU.createView(),
                this._reactiveGenerated!.createView(),
            ];
            if (!this._usesStructuralInputs) genResources.push(this._reactiveDummy!.createView());
            const bindGroup = this._generateReactivePass.createBindGroup(genResources);
            const pass = encoder.beginComputePass({
                label: 'upscale-gen-reactive',
                timestampWrites: this._timer.passDescriptor('genReactive'),
            });
            this._generateReactivePass.dispatch(pass, bindGroup, this._renderWidth, this._renderHeight);
            pass.end();
            reactiveView = this._reactiveGenerated!.createView();
        } else {
            reactiveView = this._reactiveDummy!.createView();
        }

        //* Prepare Inputs + Atomic Depth Scatter ===
        const prepareInputsBindGroup = this._reconstructPass.createBindGroup([
            { buffer: this._constants.buffer },
            depthView,
            velocityGPU.createView(),
            colorGPU.createView(),
            { buffer: this._reconstructedDepth! },
            depthCur.createView(),
            this._dilatedMotion!.createView(),
            this._inputSignals!.createView(),
        ]);
        const prepareInputsPass = encoder.beginComputePass({
            label: 'upscale-prepare-inputs',
            timestampWrites: this._timer.passDescriptor('prepareInputs'),
        });
        this._reconstructPass.dispatch(
            prepareInputsPass,
            prepareInputsBindGroup,
            this._renderWidth,
            this._renderHeight,
        );
        prepareInputsPass.end();

        //* Exposure State / Luma SPD ===
        if (this._usesSourceResolver) {
            const lumaSpdBindGroup = this._exposurePass.createBindGroup([
                { buffer: this._constants.buffer },
                this._inputSignals!.createView(),
                exposurePrev.createView(),
                externalConditioning,
                hostPreExposure,
                exposureCur.createView(),
                this._mipView(this._lumaPyramid!, 0),
                this._mipView(this._lumaPyramid!, 1),
                this._mipView(this._lumaPyramid!, 2),
            ]);
            const lumaSpdPass = encoder.beginComputePass({
                label: 'upscale-luma-spd',
                timestampWrites: this._timer.passDescriptor('lumaSpd'),
            });
            this._exposurePass.dispatch(
                lumaSpdPass,
                lumaSpdBindGroup,
                Math.max(1, Math.ceil(this._renderWidth / 2)),
                Math.max(1, Math.ceil(this._renderHeight / 2)),
            );
            lumaSpdPass.end();
        } else {
            const exposureBindGroup = this._exposurePass.createBindGroup([
                { buffer: this._constants.buffer },
                colorGPU.createView(),
                this._linearSampler,
                exposurePrev.createView(),
                exposureCur.createView(),
                externalConditioning,
                hostPreExposure,
            ]);
            const exposurePass = encoder.beginComputePass({
                label: 'upscale-exposure-history',
                timestampWrites: this._timer.passDescriptor('exposure'),
            });
            this._exposurePass.dispatch(exposurePass, exposureBindGroup, 8, 8);
            exposurePass.end();
        }

        //* Reconstructed Depth Resolve ===
        const depthClipBindGroup = this._depthClipPass!.createBindGroup([
            { buffer: this._constants.buffer },
            { buffer: this._reconstructedDepth! },
            depthCur.createView(),
            this._dilatedMotion!.createView(),
            this._masks!.createView(),
        ]);
        const depthClipPass = encoder.beginComputePass({
            label: 'upscale-depth-clip',
            timestampWrites: this._timer.passDescriptor('depthClip'),
        });
        this._depthClipPass!.dispatch(
            depthClipPass,
            depthClipBindGroup,
            this._renderWidth,
            this._renderHeight,
        );
        depthClipPass.end();

        //* Signed-Difference Shading SPD ===
        if (this._usesSourceResolver) {
            const lumaHistoryIn = this._lumaHistory![this._historyIndex];
            const shadingSpdBindGroup = this._shadingSpdPass!.createBindGroup([
                { buffer: this._constants.buffer },
                this._inputSignals!.createView(),
                lumaHistoryIn.createView(),
                this._dilatedMotion!.createView(),
                exposureCur.createView(),
                exposurePrev.createView(),
                this._mipView(this._shadingPyramid!, 0),
                this._mipView(this._shadingPyramid!, 1),
                this._mipView(this._shadingPyramid!, 2),
            ]);
            const shadingSpdPass = encoder.beginComputePass({
                label: 'upscale-shading-spd',
                timestampWrites: this._timer.passDescriptor('shadingSpd'),
            });
            this._shadingSpdPass!.dispatch(
                shadingSpdPass,
                shadingSpdBindGroup,
                Math.max(1, Math.ceil(this._renderWidth / 2)),
                Math.max(1, Math.ceil(this._renderHeight / 2)),
            );
            shadingSpdPass.end();

            const shadingResolveBindGroup = this._shadingResolvePass!.createBindGroup([
                { buffer: this._constants.buffer },
                this._shadingPyramid!.createView({
                    baseMipLevel: 0,
                    mipLevelCount: 3,
                }),
                this._shadingChange!.createView(),
            ]);
            const shadingResolvePass = encoder.beginComputePass({
                label: 'upscale-shading-resolve',
                timestampWrites: this._timer.passDescriptor('shadingResolve'),
            });
            this._shadingResolvePass!.dispatch(
                shadingResolvePass,
                shadingResolveBindGroup,
                Math.max(1, Math.ceil(this._renderWidth / 2)),
                Math.max(1, Math.ceil(this._renderHeight / 2)),
            );
            shadingResolvePass.end();
        }

        //* Prepare Reactivity / Accumulation State ===
        if (this._usesStructuralInputs) {
            const accumulationIn = this._accumulation![this._historyIndex];
            const accumulationOut = this._accumulation![1 - this._historyIndex];
            const compositionView = inputs.transparencyAndComposition
                ? getGPUTexture(this._renderer, inputs.transparencyAndComposition).createView()
                : this._reactiveDummy!.createView();
            const shadingView = this._usesSourceResolver
                ? this._shadingChange!.createView()
                : this._reactiveDummy!.createView();
            const prepareReactivityBindGroup = this._prepareReactivityPass!.createBindGroup([
                { buffer: this._constants.buffer },
                this._masks!.createView(),
                this._dilatedMotion!.createView(),
                this._inputSignals!.createView(),
                reactiveView,
                compositionView,
                accumulationIn.createView(),
                shadingView,
                this._preparedMasks!.createView(),
                accumulationOut.createView(),
                { buffer: this._newLocks! },
            ]);
            const prepareReactivityPass = encoder.beginComputePass({
                label: 'upscale-prepare-reactivity',
                timestampWrites: this._timer.passDescriptor('prepareReactivity'),
            });
            this._prepareReactivityPass!.dispatch(
                prepareReactivityPass,
                prepareReactivityBindGroup,
                this._renderWidth,
                this._renderHeight,
            );
            prepareReactivityPass.end();
        }

        //* Four-Frame Luma Instability ===
        if (this._usesSourceResolver) {
            const lumaHistoryIn = this._lumaHistory![this._historyIndex];
            const lumaHistoryOut = this._lumaHistory![1 - this._historyIndex];
            const instabilityBindGroup = this._lumaInstabilityPass!.createBindGroup([
                { buffer: this._constants.buffer },
                this._inputSignals!.createView(),
                this._dilatedMotion!.createView(),
                this._preparedMasks!.createView(),
                lumaHistoryIn.createView(),
                exposureCur.createView(),
                exposurePrev.createView(),
                lumaHistoryOut.createView(),
                this._lumaInstability!.createView(),
            ]);
            const instabilityPass = encoder.beginComputePass({
                label: 'upscale-luma-instability',
                timestampWrites: this._timer.passDescriptor('lumaInstability'),
            });
            this._lumaInstabilityPass!.dispatch(
                instabilityPass,
                instabilityBindGroup,
                this._renderWidth,
                this._renderHeight,
            );
            instabilityPass.end();
        }

        //* Candidate Accumulation ===
        let accumulateResources: GPUBindingResource[];
        if (this._usesSourceResolver) {
            accumulateResources = [
                { buffer: this._constants.buffer },
                colorGPU.createView(),
                this._dilatedMotion!.createView(),
                this._preparedMasks!.createView(),
                historyIn.createView(),
                historyOut.createView(),
                this._inputSignals!.createView(),
                this._lumaInstability!.createView(),
                { buffer: this._newLocks! },
                exposureCur.createView(),
                exposurePrev.createView(),
            ];
        } else if (this._usesStructuralInputs) {
            accumulateResources = [
                { buffer: this._constants.buffer },
                colorGPU.createView(),
                this._dilatedMotion!.createView(),
                this._preparedMasks!.createView(),
                historyIn.createView(),
                this._linearSampler,
                historyOut.createView(),
                locksIn.createView(),
                locksOut.createView(),
                exposureCur.createView(),
                exposurePrev.createView(),
            ];
        } else {
            accumulateResources = [
                { buffer: this._constants.buffer },
                colorGPU.createView(),
                this._dilatedMotion!.createView(),
                this._masks!.createView(),
                historyIn.createView(),
                this._linearSampler,
                historyOut.createView(),
                locksIn.createView(),
                locksOut.createView(),
                exposureCur.createView(),
                reactiveView,
                exposurePrev.createView(),
            ];
        }
        const accumulateBindGroup = this._accumulatePass.createBindGroup(accumulateResources);
        const accumulatePass = encoder.beginComputePass({
            label: 'upscale-accumulate-candidate',
            timestampWrites: this._timer.passDescriptor('accumulate'),
        });
        this._accumulatePass.dispatch(
            accumulatePass,
            accumulateBindGroup,
            this._displayWidth,
            this._displayHeight,
        );
        accumulatePass.end();

        //* Output ===
        if (this.settings.debugView !== DebugView.None) {
            const debugMasks = this._usesStructuralInputs
                ? this._preparedMasks!.createView()
                : this._masks!.createView();
            const debugAuxiliary = this._usesSourceResolver
                ? this._lumaInstability!.createView()
                : locksOut.createView();
            const debugReactive = this._usesStructuralInputs
                ? this._preparedMasks!.createView()
                : reactiveView;
            const debugBindGroup = this._debugPass.createBindGroup([
                { buffer: this._constants.buffer },
                this._dilatedMotion!.createView(),
                debugMasks,
                this._inputSignals!.createView(),
                historyOut.createView(),
                debugAuxiliary,
                exposureCur.createView(),
                colorGPU.createView(),
                debugReactive,
                this._outputView(),
            ]);
            const debugPass = encoder.beginComputePass({
                label: 'upscale-debug',
                timestampWrites: this._timer.passDescriptor('output'),
            });
            this._debugPass.dispatch(
                debugPass,
                debugBindGroup,
                this._displayWidth,
                this._displayHeight,
            );
            debugPass.end();
        } else if (this.settings.sharpness > 0) {
            // The candidate resolver graphs publish no alpha product, so the
            // output pass reads the history's own .a. These bundles are frozen
            // opaque-scene benchmark identities — never a transparency path.
            this._encodeRcas(
                encoder,
                historyOut.createView(),
                exposureCur.createView(),
                historyOut.createView(),
            );
        } else {
            this._encodeBlit(
                encoder,
                historyOut.createView(),
                exposureCur.createView(),
                historyOut.createView(),
            );
        }
    }

    // See _encodeBlit for what `alpha` is bound to on each path.
    private _encodeRcas(
        encoder: GPUCommandEncoder,
        input: GPUTextureView,
        exposure: GPUTextureView,
        alpha: GPUTextureView,
    ): void {
        const bindGroup = this._rcasPass.createBindGroup([
            { buffer: this._constants.buffer },
            input,
            exposure,
            this._outputView(),
            alpha,
        ]);
        const pass = encoder.beginComputePass({
            label: 'upscale-rcas',
            timestampWrites: this._timer.passDescriptor('rcas'),
        });
        this._rcasPass.dispatch(pass, bindGroup, this._displayWidth, this._displayHeight);
        pass.end();
    }

    // FSR is itself the anti-aliaser (the temporal path is a TAA-class
    // resolver — that's what Native AA mode is), so it wants an aliased,
    // single-sample, jittered render. A multisampled input can't even bind to
    // the compute passes as a texture_2d, and would waste the MSAA cost. Warn
    // once (cheap: one property read) rather than let bind-group creation fail
    // with an opaque validation error.
    private _checkMsaa(tex: GPUTexture, label: string): void {
        if (this._warnedMsaa || tex.sampleCount <= 1) return;
        this._warnedMsaa = true;
        console.warn(
            `@pmndrs/upscaler: the ${label} input is multisampled (sampleCount=${tex.sampleCount}). ` +
                `FSR does its own anti-aliasing — feed it an aliased, single-sample, jittered ` +
                `render with MSAA disabled. Multisampled inputs are not supported.`,
        );
    }

    // Storage bindings must view exactly one mip level — pin it explicitly
    // rather than trusting the texture to be single-mip.
    private _outputView(): GPUTextureView {
        return this._outputGPU!.createView({ baseMipLevel: 0, mipLevelCount: 1 });
    }

    private _mipView(texture: GPUTexture, level: number): GPUTextureView {
        return texture.createView({ baseMipLevel: level, mipLevelCount: 1 });
    }

    //* Constants Staging

    private _baseFlags(): number {
        let flags = 0;
        if (this._pendingReset) flags |= FLAG_RESET;
        if ((this._renderer as unknown as { reversedDepthBuffer?: boolean }).reversedDepthBuffer) {
            flags |= FLAG_REVERSED_DEPTH;
        }
        return flags;
    }

    // Accepts either dispatch shape — the guides stage has no color, and every
    // field this reads is shared between the two input types.
    private _writeConstants(
        inputs: Omit<DispatchInputs, 'color'>,
        camera: JitterableCamera,
    ): void {
        const c = this._constants;
        c.setRenderSize(this._renderWidth, this._renderHeight);
        c.setDisplaySize(this._displayWidth, this._displayHeight);

        if (this._path === 'temporal' && this._jitterEnabled) {
            const [jx, jy] = this._jitter.current;
            const [px, py] = this._jitter.previous;
            c.setJitter(jx, jy, px, py);
        } else {
            c.setJitter(0, 0, 0, 0);
        }

        // NDC delta -> UV delta: u = 0.5 + ndc.x/2, v = 0.5 - ndc.y/2.
        c.setMotionScale(0.5, -0.5);
        c.setDepthNearFar(camera.near, camera.far);
        c.setSharpness(Math.min(1, Math.max(0, this.settings.sharpness)));
        c.setMaxAccumulation(Math.max(1, this.settings.maxAccumulation));
        c.setExposure(this.settings.exposure);
        c.setDeltaTime(inputs.deltaTime ?? 1 / 60);
        c.setFrameIndex(this._frameIndex);
        c.setDebugMode(this.settings.debugView);

        // The input-space flag only matters to the final output pass (blit
        // or RCAS) — earlier passes ignore it, so it is staged once here.
        let flags = this._baseFlags();
        if (inputs.reset) {
            this._pendingReset = true;
            flags |= FLAG_RESET;
        }
        if ((camera as PerspectiveCamera).isPerspectiveCamera) flags |= FLAG_PERSPECTIVE;
        if (this._path === 'temporal' && !this._usesSourceResolver) flags |= FLAG_INPUT_REINHARD;
        if (this.settings.lockThinFeatures) flags |= FLAG_LOCKS;
        if (this.settings.autoExposure) flags |= FLAG_AUTO_EXPOSURE;
        if (this.settings.detectShadingChanges) flags |= FLAG_SHADING_CHANGE;
        if (inputs.reactive || inputs.reactiveOpaqueColor) flags |= FLAG_REACTIVE;
        if (inputs.exposureTexture) flags |= FLAG_EXTERNAL_EXPOSURE;
        if (this.settings.rcasDenoise) flags |= FLAG_RCAS_DENOISE;
        c.setFlags(flags);
    }

    //* Texture Allocation

    private _createTexture(
        label: string,
        w: number,
        h: number,
        format: GPUTextureFormat,
    ): GPUTexture {
        return this._device.createTexture({
            label: `upscale-${label}`,
            size: { width: w, height: h },
            format,
            usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
        });
    }

    // Allocates a working texture through three (same mechanism as the output)
    // so it is publishable in the guides bundle: the three StorageTexture is
    // what consumers sample, the raw handle is what our passes bind.
    private _createSharedTexture(
        label: string,
        w: number,
        h: number,
        format: 'r32float' | 'rgba8unorm' | 'rgba16float',
    ): { tex: StorageTexture; gpu: GPUTexture } {
        const tex = new StorageTexture(w, h);
        tex.name = `upscale-${label}`;
        tex.colorSpace = NoColorSpace;
        // Storage views must cover exactly one mip level (see _output).
        tex.generateMipmaps = false;
        switch (format) {
            case 'r32float':
                tex.format = RedFormat;
                tex.type = FloatType;
                // r32float is non-filterable — consumers must sample nearest.
                tex.minFilter = NearestFilter;
                tex.magFilter = NearestFilter;
                break;
            case 'rgba8unorm':
                tex.format = RGBAFormat;
                tex.type = UnsignedByteType;
                break;
            case 'rgba16float':
                tex.format = RGBAFormat;
                tex.type = HalfFloatType;
                break;
        }
        this._renderer.initTexture(tex);
        return { tex, gpu: getGPUTexture(this._renderer, tex) };
    }

    private _allocateTextures(): void {
        this._destroyTextures();
        const rw = this._renderWidth;
        const rh = this._renderHeight;
        const dw = this._displayWidth;
        const dh = this._displayHeight;
        const guidesOnly = this._path === 'guides';

        if (!guidesOnly) {
            // The output is a three StorageTexture so the caller can sample it
            // like any other texture; initTexture forces GPU-side creation so
            // the storage view exists before the first dispatch.
            this._output = new StorageTexture(dw, dh);
            this._output.name = 'upscale-output';
            this._output.colorSpace = NoColorSpace;
            this._output.type = HalfFloatType;
            // Texture.generateMipmaps defaults to true, which would make three
            // allocate a mip chain — storage views must cover exactly one level.
            this._output.generateMipmaps = false;
            this._renderer.initTexture(this._output);
            this._outputGPU = getGPUTexture(this._renderer, this._output);

            // Exposure is a 1×1 value read by every output path (blit/rcas), so
            // it is allocated for all upscaling paths even though only the
            // temporal path computes it — the others bind [0] unused.
            const exposure0 = this._createSharedTexture('exposure-0', 1, 1, 'rgba16float');
            const exposure1 = this._createSharedTexture('exposure-1', 1, 1, 'rgba16float');
            this._guideTex.exposure = [exposure0.tex, exposure1.tex];
            this._exposure = [exposure0.gpu, exposure1.gpu];
            // Sampled-only (no storage) so a non-storage format is fine; zero-init
            // gives a "nothing reactive" default when the caller passes no mask.
            this._reactiveDummy = this._device.createTexture({
                label: 'upscale-reactive-dummy',
                size: { width: 1, height: 1 },
                format: 'r8unorm',
                usage: GPUTextureUsage.TEXTURE_BINDING,
            });
        }

        if (this._path === 'spatial') {
            this._easuOutput = this._createTexture('easu-output', dw, dh, 'rgba16float');
        }

        //* Geometry guide set — the temporal front-end, also the whole of the
        //* guides path.
        if (this._path === 'temporal' || guidesOnly) {
            const depth0 = this._createSharedTexture('dilated-depth-0', rw, rh, 'r32float');
            const depth1 = this._createSharedTexture('dilated-depth-1', rw, rh, 'r32float');
            this._guideTex.dilatedDepth = [depth0.tex, depth1.tex];
            this._dilatedDepth = [depth0.gpu, depth1.gpu];
            const motion = this._createSharedTexture('dilated-motion', rw, rh, 'rgba16float');
            this._guideTex.dilatedMotion = motion.tex;
            this._dilatedMotion = motion.gpu;
            const masks = this._createSharedTexture(
                'masks',
                rw,
                rh,
                this._candidateBundle ? 'rgba16float' : 'rgba8unorm',
            );
            this._guideTex.masks = masks.tex;
            this._masks = masks.gpu;
            this._latestDepthWrite = this._depthIndex;
        }

        if (this._path === 'temporal') {
            const history0 = this._createSharedTexture('history-0', dw, dh, 'rgba16float');
            const history1 = this._createSharedTexture('history-1', dw, dh, 'rgba16float');
            this._guideTex.history = [history0.tex, history1.tex];
            this._history = [history0.gpu, history1.gpu];
            const locks0 = this._createSharedTexture('locks-0', dw, dh, 'rgba16float');
            const locks1 = this._createSharedTexture('locks-1', dw, dh, 'rgba16float');
            this._guideTex.locks = [locks0.tex, locks1.tex];
            this._locks = [locks0.gpu, locks1.gpu];
            const reactiveGen = this._createSharedTexture('reactive-gen', rw, rh, 'rgba8unorm');
            this._guideTex.reactiveGenerated = reactiveGen.tex;
            this._reactiveGenerated = reactiveGen.gpu;
            this._latestHistoryWrite = this._historyIndex;
            //* Shading-change detector state (shadingChange.ts)
            this._shadingLumaHistory = [
                this._createTexture('shading-luma-0', rw, rh, 'r32float'),
                this._createTexture('shading-luma-1', rw, rh, 'r32float'),
            ];
            const shadingSignal = this._createSharedTexture(
                'shading-signal',
                Math.max(1, Math.ceil(rw / 2)),
                Math.max(1, Math.ceil(rh / 2)),
                'r32float',
            );
            this._guideTex.shadingSignal = shadingSignal.tex;
            this._shadingSignal = shadingSignal.gpu;

            if (this._candidateBundle) {
                this._reconstructedDepth = this._device.createBuffer({
                    label: 'upscale-reconstructed-depth-atomic',
                    size: Math.max(4, rw * rh * Uint32Array.BYTES_PER_ELEMENT),
                    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
                });
                this._inputSignals = this._createTexture('input-signals', rw, rh, 'rgba16float');
            }

            if (this._usesStructuralInputs) {
                this._preparedMasks = this._createTexture(
                    'prepared-masks',
                    rw,
                    rh,
                    'rgba16float',
                );
                this._accumulation = [
                    this._createTexture('accumulation-0', rw, rh, 'r32float'),
                    this._createTexture('accumulation-1', rw, rh, 'r32float'),
                ];
                this._newLocks = this._device.createBuffer({
                    label: 'upscale-new-locks-atomic',
                    size: Math.max(4, dw * dh * Uint32Array.BYTES_PER_ELEMENT),
                    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
                });
            }

            if (this._usesSourceResolver) {
                // Each successive mip uses floor(base / 2). Round the base to
                // four so odd render sizes still have room for every ceil-sized
                // direct reduction written by the single-dispatch shaders.
                const halfWidth = Math.max(4, Math.ceil(rw / 8) * 4);
                const halfHeight = Math.max(4, Math.ceil(rh / 8) * 4);
                this._lumaPyramid = this._device.createTexture({
                    label: 'upscale-luma-spd',
                    size: { width: halfWidth, height: halfHeight },
                    mipLevelCount: 3,
                    format: 'rgba16float',
                    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
                });
                this._shadingPyramid = this._device.createTexture({
                    label: 'upscale-shading-change-spd',
                    size: { width: halfWidth, height: halfHeight },
                    mipLevelCount: 3,
                    format: 'rgba16float',
                    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
                });
                this._shadingChange = this._createTexture(
                    'shading-change',
                    Math.max(1, Math.ceil(rw / 2)),
                    Math.max(1, Math.ceil(rh / 2)),
                    'r32float',
                );
                this._lumaHistory = [
                    this._createTexture('luma-history-0', rw, rh, 'rgba16float'),
                    this._createTexture('luma-history-1', rw, rh, 'rgba16float'),
                ];
                this._lumaInstability = this._createTexture(
                    'luma-instability',
                    rw,
                    rh,
                    'r32float',
                );
            }
        }

        this._guides =
            this._path === 'temporal' || guidesOnly ? this._buildGuides() : null;
    }

    // The bundle resolves through getters so ping-ponged products always point
    // at the most recently written half — consumers re-read per frame.
    private _buildGuides(): TemporalGuides {
        // Object-literal getters rebind `this` to the bundle — the alias is the
        // idiomatic way to reach the upscaler's live state from them.
        // eslint-disable-next-line @typescript-eslint/no-this-alias
        const upscaler = this;
        return {
            get dilatedMotion() {
                return upscaler._guideTex.dilatedMotion!;
            },
            get dilatedDepth() {
                return upscaler._guideTex.dilatedDepth![upscaler._latestDepthWrite];
            },
            get previousDepth() {
                return upscaler._guideTex.dilatedDepth![1 - upscaler._latestDepthWrite];
            },
            get disocclusion() {
                return upscaler._guideTex.masks!;
            },
            get reactive() {
                return upscaler._guideTex.reactiveGenerated;
            },
            get shadingChange() {
                return upscaler._guideTex.shadingSignal;
            },
            get exposure() {
                return upscaler._guideTex.exposure?.[upscaler._latestHistoryWrite] ?? null;
            },
            get lockStatus() {
                return upscaler._guideTex.locks?.[upscaler._latestHistoryWrite] ?? null;
            },
            get history() {
                return upscaler._guideTex.history?.[upscaler._latestHistoryWrite] ?? null;
            },
        };
    }

    private _destroyTextures(): void {
        this._output?.dispose();
        this._output = null;
        this._outputGPU = null;
        this._easuOutput?.destroy();
        this._easuOutput = null;
        // Published (three-owned) textures: dispose() destroys the backing
        // GPUTexture — never also .destroy() their raw handles.
        const guideTex = this._guideTex;
        guideTex.dilatedMotion?.dispose();
        guideTex.masks?.dispose();
        guideTex.reactiveGenerated?.dispose();
        guideTex.shadingSignal?.dispose();
        guideTex.dilatedDepth?.forEach((t) => t.dispose());
        guideTex.exposure?.forEach((t) => t.dispose());
        guideTex.locks?.forEach((t) => t.dispose());
        guideTex.history?.forEach((t) => t.dispose());
        this._guideTex = {
            dilatedMotion: null,
            dilatedDepth: null,
            masks: null,
            reactiveGenerated: null,
            shadingSignal: null,
            exposure: null,
            locks: null,
            history: null,
        };
        this._guides = null;
        this._guidesPending = false;
        this._history = null;
        this._locks = null;
        this._dilatedDepth = null;
        this._dilatedMotion = null;
        this._masks = null;
        this._exposure = null;
        this._reactiveGenerated = null;
        this._shadingSignal = null;
        this._reactiveDummy?.destroy();
        this._reactiveDummy = null;
        this._reconstructedDepth?.destroy();
        this._reconstructedDepth = null;
        this._inputSignals?.destroy();
        this._inputSignals = null;
        this._preparedMasks?.destroy();
        this._preparedMasks = null;
        if (this._accumulation) {
            this._accumulation.forEach((texture) => texture.destroy());
            this._accumulation = null;
        }
        this._newLocks?.destroy();
        this._newLocks = null;
        this._lumaPyramid?.destroy();
        this._lumaPyramid = null;
        this._shadingPyramid?.destroy();
        this._shadingPyramid = null;
        this._shadingChange?.destroy();
        this._shadingChange = null;
        if (this._lumaHistory) {
            this._lumaHistory.forEach((texture) => texture.destroy());
            this._lumaHistory = null;
        }
        this._lumaInstability?.destroy();
        this._lumaInstability = null;
        if (this._shadingLumaHistory) {
            this._shadingLumaHistory.forEach((texture) => texture.destroy());
            this._shadingLumaHistory = null;
        }
    }
}
