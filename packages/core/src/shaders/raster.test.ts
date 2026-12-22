import { describe, expect, it } from 'vitest';

import { ACCUMULATE_SHADER } from './accumulate';
import { BLIT_SHADER } from './blit';
import { DEBUG_SHADER } from './debug';
import { EASU_SHADER } from './easu';
import { toRasterShader } from './raster';
import { RCAS_SHADER } from './rcas';
import { RECONSTRUCT_SHADER } from './reconstruct';

const DISPLAY_PASSES = {
    accumulate: [ACCUMULATE_SHADER, ['historyOut', 'locksOut']],
    rcas: [RCAS_SHADER, ['outputColor']],
    blit: [BLIT_SHADER, ['outputColor']],
    easu: [EASU_SHADER, ['outputColor']],
    debug: [DEBUG_SHADER, ['outputColor']],
} as const;

describe('render form of the display-size passes', () => {
    it.each(Object.entries(DISPLAY_PASSES))('rewrites %s', (_name, [compute, outputs]) => {
        const { code, targets } = toRasterShader(compute);
        expect(targets.map((target) => target.name)).toEqual(outputs);
        for (const gone of ['@compute', 'texture_storage_2d', 'textureStore(', 'global_invocation_id']) {
            expect(code).not.toContain(gone);
        }
        expect(code.slice(code.indexOf('@fragment'))).not.toMatch(/\breturn;/);
        for (const [location, output] of outputs.entries()) {
            expect(code).toContain(`@location(${location}) ${output} : vec4f`);
            expect(code).toContain(`rasterTargets.${output} = `);
        }
        expect(code.trimEnd().endsWith('return rasterTargets;\n}')).toBe(true);
    });

    it('keeps the early exit of a reset in accumulate', () => {
        const { code } = toRasterShader(ACCUMULATE_SHADER);
        const stored = code.indexOf('rasterTargets.locksOut = rn16(vec4f(0.0, 0.0, 0.0, currentAlpha));');
        expect(stored).toBeGreaterThan(0);
        expect(code.slice(stored).split('\n')[1]!.trim()).toBe('return rasterTargets;');
    });

    it('refuses a pass it cannot rewrite', () => {
        // Reconstruct scatters into a storage buffer.
        expect(() => toRasterShader(RECONSTRUCT_SHADER)).toThrow(/raster form/);
        expect(() => toRasterShader(BLIT_SHADER.replace('textureStore(outputColor', 'textureStore(other')))
            .toThrow(/raster form/);
    });
});
