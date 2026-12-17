#!/usr/bin/env node
/**
 * f16 store rounding check (pmndrs/pathtracer#27). The accumulate pass re-stores
 * its history into rgba16float every frame; a store that truncates loses half
 * an ulp per frame and the history settles ~0.5 ulp / alpha below its mean.
 * `rn16` (WGSL_F16 in packages/core/src/shaders/common.ts) rounds to nearest
 * on the f32 bits first, so the store is exact on every platform.
 *
 * Drives bench/f16-rounding.html (bench/src/probes/f16Rounding.ts), which
 * compares three lanes through a real rgba16float store: the plain value, the
 * 0.6.1 `unpack2x16float(pack2x16float(v))` form, and the shipped `rn16`:
 * - stores: share of stored halves equal to round-to-nearest-even (rtne) /
 *   round-toward-zero (rtz), mean relative error, exact ties;
 * - drift: an alpha 1/32 exponential history of a noisy constant, 256 frames,
 *   mean relative offset against the same history in rgba32float.
 * Passes when the `bits` lane rounds every value to nearest, its drift stays
 * under 1e-4 and no WebGPU error was reported. Exits 1 otherwise.
 *
 * Usage:
 *   node scripts/verify-f16-rounding.mjs [--software] [--amplitude 0.5]
 *     [--chrome-args "--use-adapter-luid=0,80342"]
 *     [--url http://127.0.0.1:5199] [--port 9334] [--chrome <path>]
 *
 * --software runs on Chrome's SwiftShader adapter; --chrome-args passes extra
 * browser flags (e.g. an adapter LUID on a laptop with two GPUs).
 * Starts the bench dev server on --url's port if nothing answers there.
 */
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { browserExecutable } from './browser-executable.mjs';
import { CDP } from './cdp-client.mjs';
import {
    DEFAULT_BENCH_URL,
    parsePort,
    closeOwnedCdpBrowser,
    removeTempDirectory,
    resolveServerUrl,
    spawnVite,
    stopChild,
    waitForUrl,
} from './local-processes.mjs';

//* CLI
const cli = {};
const argv = process.argv.slice(2);
for (let index = 0; index < argv.length; index++) {
    if (!argv[index].startsWith('--')) continue;
    const next = argv[index + 1];
    if (next === undefined || (next.startsWith('--') && argv[index] !== '--chrome-args')) cli[argv[index].slice(2)] = true;
    else cli[argv[index].slice(2)] = argv[++index];
}
if (cli.help) {
    console.log(`Usage: node scripts/verify-f16-rounding.mjs [options]
  --software           run on Chrome's software adapter (no GPU needed)
  --amplitude <a>      relative noise of the drift input (default 0.5)
  --chrome-args "<f>"  extra browser flags, space separated
  --url <origin>       bench origin (default ${DEFAULT_BENCH_URL})
  --port <n>           Chrome DevTools (CDP) port (default 9334)
  --chrome <path>      browser executable (default: CHROME_PATH, then a system Chrome/Edge)`);
    process.exit(0);
}
const server = resolveServerUrl(cli.url, DEFAULT_BENCH_URL);
const port = parsePort(cli.port, '--port') ?? 9334;
const amplitude = cli.amplitude === undefined ? 0.5 : Number(cli.amplitude);
const extraArgs = typeof cli['chrome-args'] === 'string' ? cli['chrome-args'].split(/\s+/).filter(Boolean) : [];

const fmt = (x) => (Math.abs(x) < 1e-3 && x !== 0 ? x.toExponential(2) : x.toFixed(4));

//* Main
async function main() {
    let viteServer = null;
    let chrome = null;
    let profile = null;
    let client = null;
    try {
        try {
            await waitForUrl(server.origin, { attempts: 1 });
        } catch {
            viteServer = spawnVite('bench/vite.config.ts', server);
            await waitForUrl(server.origin, { child: viteServer });
        }
        profile = join(tmpdir(), `upscaler-f16-rounding-${process.pid}-${Date.now()}`);
        chrome = spawn(
            browserExecutable(typeof cli.chrome === 'string' ? cli.chrome : undefined),
            [
                '--headless=new',
                '--enable-unsafe-webgpu',
                ...(cli.software ? ['--use-webgpu-adapter=swiftshader', '--enable-unsafe-swiftshader'] : []),
                ...extraArgs,
                `--remote-debugging-port=${port}`,
                `--user-data-dir=${profile}`,
                'about:blank',
            ],
            { stdio: ['ignore', 'ignore', 'ignore'] },
        );
        await waitForUrl(`http://127.0.0.1:${port}/json/version`);
        const target = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' }).then((r) =>
            r.json(),
        );
        client = await CDP.connect(target.webSocketDebuggerUrl);
        await Promise.all([client.send('Page.enable'), client.send('Runtime.enable'), client.send('Log.enable')]);

        await client.send('Page.navigate', { url: new URL('/f16-rounding.html', server.origin).href });
        for (let attempt = 0; ; attempt++) {
            const ready = await client.evaluate('typeof window.__f16RoundingProbe?.run === "function"').catch(() => false);
            if (ready === true) break;
            if (attempt > 300) throw new Error('Timed out waiting for window.__f16RoundingProbe.');
            await new Promise((resolveWait) => setTimeout(resolveWait, 100));
        }
        const report = await client.evaluate(`window.__f16RoundingProbe.run({ amplitude: ${amplitude} })`);

        const logs = client.events
            .filter((event) => event.method === 'Log.entryAdded' && event.params.entry.source !== 'network')
            .filter((event) => /error|warning/.test(event.params.entry.level))
            .map((event) => event.params.entry.text);
        const problems = [...report.errors, ...logs];

        console.log(`adapter: ${report.adapter || 'unknown'} · ${report.values} values`);
        console.log('lane    only rtne  only rtz  exact both  neither  ties rtne  off rtne normal/subnormal  mean rel err  drift (alpha 1/32, amp ' + amplitude + ')');
        for (const lane of ['plain', 'pack', 'bits']) {
            const s = report.stats[lane];
            console.log(
                `${lane.padEnd(7)} ${fmt(s.rtne).padStart(9)} ${fmt(s.rtz).padStart(9)} ${fmt(s.both).padStart(11)} ` +
                    `${fmt(s.neither).padStart(8)} ${fmt(s.tiesRtne).padStart(10)} ${`${s.offNormal}/${s.offSubnormal}`.padStart(25)} ${s.meanRelError.toExponential(2).padStart(13)}  ` +
                    `${report.drift.meanRelOffset[lane].toExponential(2)}`,
            );
        }
        const bits = report.stats.bits;
        const failed =
            problems.length > 0 ||
            bits.rtz > 0 ||
            bits.neither > 0 ||
            bits.tiesRtne < 1 ||
            Math.abs(report.drift.meanRelOffset.bits) > 1e-4;
        if (problems.length) console.error(`WebGPU / browser errors:\n${[...new Set(problems)].join('\n')}`);
        console.log(failed ? 'FAIL' : 'PASS: rn16 stores round to nearest even on this adapter');
        process.exitCode = failed ? 1 : 0;
    } finally {
        await closeOwnedCdpBrowser(client);
        await stopChild(chrome);
        await removeTempDirectory(profile, 'Chrome profile');
        await stopChild(viteServer);
    }
}

await main();
