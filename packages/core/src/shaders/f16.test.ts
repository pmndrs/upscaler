import { describe, expect, it } from 'vitest';

import { WGSL_F16 } from './common';

/**
 * TS twin of `rn16` (WGSL_F16, one lane): round-to-nearest-even to binary16 on the f32 bits. Kept line for line with the WGSL so a change to
 * either shows up here. f32 arithmetic is emulated with Math.fround / typed arrays.
 */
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
function rn16Twin(v: number): number {
    const c = Number.isNaN(v) ? v : Math.fround(Math.min(Math.max(v, -65504), 65504));
    const u = bitsOf(c);
    const a = (u & 0x7fffffff) >>> 0;
    if (a >= 0x7f800000) return c;
    if (a < 0x38800000) {
        // WGSL round(): ties to even. c * 2^24 is exact (a power-of-two scale) and below 1024.
        // round() keeps the sign, also of a zero result (round(-0.25) is -0).
        const s = Math.abs(c) * 16777216;
        const fl = Math.floor(s);
        const fr = s - fl;
        const r = fr > 0.5 || (fr === 0.5 && fl % 2 !== 0) ? fl + 1 : fl;
        const m = Math.fround(r * (1 / 16777216));
        return u & 0x80000000 ? -m : m;
    }
    const rounded = (((a + 0xfff + ((a >>> 13) & 1)) >>> 0) & 0xffffe000) >>> 0;
    return fromBits(((u & 0x80000000) | rounded) >>> 0);
}

/**
 * Reference, written independently of the twin: the clamp the WGSL applies, then IEEE round-to-nearest-even to binary16 in f64 arithmetic
 * (the f16 ulp of x is 2^(e - 10) with e = max(exponent of x, -14); x / ulp is exact in f64).
 */
function reference(v: number): number {
    if (Number.isNaN(v)) return v;
    const x = Math.fround(Math.min(Math.max(v, -65504), 65504));
    if (x === 0) return x;
    const e = Math.max(((bitsOf(Math.abs(x)) >>> 23) & 0xff) - 127, -14);
    const q = 2 ** (e - 10);
    const r = Math.abs(x) / q;
    const n = Math.floor(r);
    const fr = r - n;
    const m = (fr > 0.5 || (fr === 0.5 && n % 2 === 1) ? n + 1 : n) * q;
    return x < 0 ? -m : m;
}

function expectSame(x: number): void {
    const got = rn16Twin(x);
    const want = reference(x);
    if (!Object.is(got, want)) throw new Error(`rn16(${x}) = ${got}, round-to-nearest-even gives ${want}`);
}

/** Every finite non-negative binary16 value, ascending. */
const halves: number[] = [];
for (let b = 0; b < 0x7c00; b++) {
    const exp = b >> 10;
    const man = b & 0x3ff;
    halves.push(exp === 0 ? man * 2 ** -24 : (1 + man / 1024) * 2 ** (exp - 15));
}

describe('rn16: integer round-to-nearest-even to binary16 (pmndrs/pathtracer#27)', () => {
    it('leaves every binary16 value unchanged (idempotent: no second rounding where the store already rounds)', () => {
        for (const h of halves) {
            expectSame(h);
            expectSame(-h);
            expect(rn16Twin(h)).toBe(h);
        }
    });

    it('rounds ties to even and both neighbours of every tie correctly, normal and subnormal', () => {
        for (let i = 0; i + 1 < halves.length; i++) {
            const lo = halves[i] as number;
            const hi = halves[i + 1] as number;
            const mid = Math.fround((lo + hi) / 2); // exact in f32: the tie
            const below = fromBits(bitsOf(mid) - 1);
            const above = fromBits(bitsOf(mid) + 1);
            for (const x of [mid, below, above, -mid, -below, -above]) expectSame(x);
        }
    });

    it('carries into the next binade and clamps past the f16 max without producing inf', () => {
        expect(rn16Twin(Math.fround(2 - 2 ** -12))).toBe(2); // 1.11..1 (rounds up across the binade)
        expect(rn16Twin(65504)).toBe(65504);
        expect(rn16Twin(65519.99)).toBe(65504);
        expect(rn16Twin(65520)).toBe(65504);
        expect(rn16Twin(1e9)).toBe(65504);
        expect(rn16Twin(-1e9)).toBe(-65504);
        expect(rn16Twin(Infinity)).toBe(65504);
        expect(rn16Twin(-Infinity)).toBe(-65504);
        expect(rn16Twin(2 ** -14)).toBe(2 ** -14);
        expect(rn16Twin(Math.fround(2 ** -14 - 2 ** -40))).toBe(2 ** -14);
        expect(rn16Twin(2 ** -25)).toBe(0); // tie to even (0)
        expect(rn16Twin(Math.fround(2 ** -25 * 1.0001))).toBe(2 ** -24);
        expect(rn16Twin(3 * 2 ** -25)).toBe(2 ** -23); // tie to even (2)
        expect(Object.is(rn16Twin(-0), -0)).toBe(true);
        expect(rn16Twin(NaN)).toBeNaN();
    });

    it('matches round-to-nearest-even on a pseudo-random sweep of f32 values across the whole f16 range', () => {
        let s = 0x1234567;
        const rnd = () => {
            s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
            return s;
        };
        for (let i = 0; i < 400000; i++) {
            // f32 bit patterns with exponents from 2^-30 to 2^17 (subnormal f16 through past the max), either sign.
            const exp = 97 + (rnd() % 48);
            const bits = ((rnd() & 0x80000000) | (exp << 23) | (rnd() & 0x7fffff)) >>> 0;
            expectSame(fromBits(bits));
        }
    });

    it('rounds on the bits in the WGSL, never through pack2x16float (which truncates on D3D12)', () => {
        expect(WGSL_F16).not.toContain('pack2x16float');
        expect(WGSL_F16).toContain('vec4u(0xfffu)');
        expect(WGSL_F16).toContain('(a >> vec4u(13u)) & vec4u(1u)');
        expect(WGSL_F16).toContain('vec4u(0xffffe000u)');
        expect(WGSL_F16).toContain('a < vec4u(0x38800000u)');
        expect(WGSL_F16).toContain('a >= vec4u(0x7f800000u)');
        expect(WGSL_F16).toContain('round(c * 16777216.0) * (1.0 / 16777216.0)');
        expect(WGSL_F16).toContain('clamp(v, vec4f(-65504.0), vec4f(65504.0))');
    });
});
