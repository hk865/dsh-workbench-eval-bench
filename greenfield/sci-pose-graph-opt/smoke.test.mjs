import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(fileURLToPath(import.meta.url));
const tmp = mkdtempSync(join(tmpdir(), 'pgo-smoke-'));

try {
  const exe = join(tmp, 'pose_graph');
  execFileSync('g++', ['-std=c++17', '-O2', join(ROOT, 'pose_graph.cpp'), '-o', exe], { stdio: 'pipe' });
  const out = execFileSync(exe, ['--mode', 'smoke'], { encoding: 'utf8' });
  const parsed = JSON.parse(out.trim());
  assert.equal(parsed.n, 8);
  assert.equal(Number.isFinite(parsed.ate_rmse), true);
  assert.equal(parsed.ate_rmse < 0.05, true, `Expected smoke ate_rmse < 0.05, got ${parsed.ate_rmse}`);
  console.log('smoke.test.mjs passed', parsed);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
