/**
 * Bundle a TypeScript test entry with esbuild and run it with node --test.
 * `conditions` adds export conditions (the MCP SDK needs `workerd` so the test
 * uses the same JSON Schema validator as the Worker). `cloudflare:workers`
 * resolves to tests/lib/cloudflare-workers.ts.
 */
import * as esbuild from 'esbuild';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';

const testsDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

const cloudflareWorkersStub = {
  name: 'cloudflare-workers-stub',
  setup(build) {
    build.onResolve({ filter: /^cloudflare:workers$/ }, () => ({
      path: path.join(testsDir, 'lib', 'cloudflare-workers.ts'),
    }));
  },
};

export async function runBundledTest(entryName, { conditions } = {}) {
  const entry = path.join(testsDir, entryName);
  const outfile = path.join(testsDir, `.bundle-${entryName.replace(/\.entry\.ts$/, '')}.mjs`);
  await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'esm',
    outfile,
    logLevel: 'silent',
    plugins: [cloudflareWorkersStub],
    ...(conditions ? { conditions } : {}),
  });
  const result = spawnSync(process.execPath, ['--test', outfile], {
    stdio: 'inherit',
    env: process.env,
    cwd: path.dirname(testsDir),
  });
  if (result.status === 0) {
    try {
      fs.unlinkSync(outfile);
    } catch {
      /* ignore */
    }
  }
  return result.status ?? 1;
}
