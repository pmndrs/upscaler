/**
 * Fragment-shader forms of the display-size passes (accumulate, RCAS, blit, EASU).
 *
 * Those passes visit every output pixel once and store one value per target, which is
 * what a render pass does. On a tile-based GPU a compute pass that stores to a texture
 * pays for it; the same work as a fullscreen triangle writes through tile memory.
 *
 * The fragment form is generated from the compute source by exact substitutions, the
 * way `RECONSTRUCT_LINEAR_SHADER` is, so there is one body per pass and a fix to it
 * reaches both forms. Any miss throws when the pass is requested.
 */

/** A pass rewritten for a render pipeline. */
export interface RasterShader {
    /** WGSL with a `rasterVertex` vertex stage and a `main` fragment stage. */
    code: string;
    /**
     * The storage outputs of the compute form, in `@location` order: the binding each
     * one had, which the render form no longer declares, and its name.
     */
    targets: ReadonlyArray<{ binding: number; name: string }>;
}

const STORAGE = /^@group\(0\) @binding\((\d+)\) var (\w+) : texture_storage_2d<rgba16float, write>;\n/gm;
const HEADER = `@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) gid : vec3u) {
    if (any(vec2f(gid.xy) >= C.displaySize)) { return; }
`;
const STORE = /^(\s*)textureStore\((\w+), gid\.xy, (.*)\);$/gm;

/**
 * Rewrites a display-size compute pass as a fullscreen fragment pass.
 * @param compute - The compute source: 8×8 workgroups, `main` last, every output a
 * `textureStore(name, gid.xy, value);` on one line into an rgba16float storage texture
 * @returns The render form and the outputs it draws to
 */
export function toRasterShader(compute: string): RasterShader {
    const targets: Array<{ binding: number; name: string }> = [];
    let code = compute.replace(STORAGE, (_line, binding: string, name: string) => {
        targets.push({ binding: Number(binding), name });
        return '';
    });
    if (targets.length === 0) throw new Error('@pmndrs/upscaler: raster form: no storage output found.');

    const start = code.indexOf(HEADER);
    if (start < 0 || code.indexOf(HEADER, start + 1) >= 0) {
        throw new Error('@pmndrs/upscaler: raster form: expected one compute entry point.');
    }
    const fields = targets.map(({ name }, location) => `    @location(${location}) ${name} : vec4f,`).join('\n');
    const header = `struct RasterTargets {
${fields}
}

@vertex
fn rasterVertex(@builtin(vertex_index) index : u32) -> @builtin(position) vec4f {
    // One triangle that covers the target.
    return vec4f(f32(index & 1u) * 4.0 - 1.0, f32(index >> 1u) * 4.0 - 1.0, 0.0, 1.0);
}

@fragment
fn main(@builtin(position) rasterPosition : vec4f) -> RasterTargets {
    let gid = vec3u(vec2u(rasterPosition.xy), 0u);
    var rasterTargets : RasterTargets;
`;

    const stored = new Map<string, number>();
    let body = code.slice(start + HEADER.length).replace(STORE, (_line, indent: string, name: string, value: string) => {
        stored.set(name, (stored.get(name) ?? 0) + 1);
        return `${indent}rasterTargets.${name} = ${value};`;
    });
    if (body.includes('textureStore(')) {
        throw new Error('@pmndrs/upscaler: raster form: a store was not rewritten.');
    }
    for (const { name } of targets) {
        if (!stored.has(name)) throw new Error(`@pmndrs/upscaler: raster form: ${name} is never stored.`);
    }
    // An early exit has stored every target by then.
    body = body.replace(/\breturn;/g, 'return rasterTargets;');
    const end = body.lastIndexOf('}');
    if (end < 0 || body.slice(end + 1).trim().length > 0) {
        throw new Error('@pmndrs/upscaler: raster form: the entry point must come last.');
    }
    body = `${body.slice(0, end)}    return rasterTargets;\n}\n`;

    code = code.slice(0, start) + header + body;
    return { code, targets };
}
