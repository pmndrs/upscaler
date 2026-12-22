import { toRasterShader } from '../shaders/raster';

/**
 * A display-size pass drawn as a fullscreen triangle: the render-pipeline
 * counterpart of {@link ComputePass}, built from the same compute source
 * (shaders/raster.ts). It takes the resources in the compute form's binding
 * order, storage outputs included, and draws to those outputs instead of
 * binding them.
 */

const pipelines = new WeakMap<GPUDevice, Map<string, Promise<GPURenderPipeline>>>();

export class RasterPass {
    readonly label: string;
    readonly pipeline: GPURenderPipeline;

    private readonly _device: GPUDevice;
    // Compute binding index of each color target, in @location order.
    private readonly _targets: readonly number[];

    /**
     * Compiles the render form of a compute pass with `createRenderPipelineAsync`,
     * once per device and source.
     * @param device - The upscaler's device
     * @param label - Pass label (prefixed `upscale-`)
     * @param compute - The compute source (see `toRasterShader` for what it must look like)
     * @returns The compiled pass; rejects on a rewrite, compile or validation failure
     */
    static async create(device: GPUDevice, label: string, compute: string): Promise<RasterPass> {
        const { code, targets } = toRasterShader(compute);
        let cache = pipelines.get(device);
        if (!cache) {
            pipelines.set(device, (cache = new Map()));
            const created = cache;
            void device.lost.then(() => created.clear());
        }
        let pipeline = cache.get(code);
        if (!pipeline) {
            const module = device.createShaderModule({ label: `upscale-${label}`, code });
            pipeline = device.createRenderPipelineAsync({
                label: `upscale-${label}`,
                layout: 'auto',
                vertex: { module, entryPoint: 'rasterVertex' },
                fragment: { module, entryPoint: 'main', targets: targets.map(() => ({ format: 'rgba16float' as const })) },
            });
            cache.set(code, pipeline);
            const owner = cache;
            void pipeline.catch(() => {
                if (owner.get(code) === pipeline) owner.delete(code);
            });
        }
        return new RasterPass(device, label, await pipeline, targets.map(target => target.binding));
    }

    private constructor(device: GPUDevice, label: string, pipeline: GPURenderPipeline, targets: readonly number[]) {
        this._device = device;
        this.label = label;
        this.pipeline = pipeline;
        this._targets = targets;
    }

    /**
     * Encodes the pass over the whole of its targets.
     * @param encoder - The frame's command encoder
     * @param entries - Resources in the compute form's binding order; the
     * entries at its storage bindings are the views drawn to
     * @param timestampWrites - GPU timing for this pass, when collected
     */
    encode(
        encoder: GPUCommandEncoder,
        entries: Array<GPUBindingResource>,
        timestampWrites?: GPURenderPassTimestampWrites,
    ): void {
        const bindGroup = this._device.createBindGroup({
            label: `upscale-${this.label}`,
            layout: this.pipeline.getBindGroupLayout(0),
            entries: entries
                .map((resource, binding) => ({ binding, resource }))
                .filter(entry => !this._targets.includes(entry.binding)),
        });
        // Every pixel is written, so nothing is loaded: on a tile-based GPU
        // the targets never leave tile memory until they are stored.
        const pass = encoder.beginRenderPass({
            label: `upscale-${this.label}`,
            colorAttachments: this._targets.map(binding => ({
                view: entries[binding] as GPUTextureView,
                loadOp: 'clear' as const,
                storeOp: 'store' as const,
            })),
            timestampWrites,
        });
        pass.setPipeline(this.pipeline);
        pass.setBindGroup(0, bindGroup);
        pass.draw(3);
        pass.end();
    }
}
