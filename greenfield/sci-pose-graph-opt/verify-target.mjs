import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(fileURLToPath(import.meta.url));
const tmp = mkdtempSync(join(tmpdir(), 'pgo-target-'));

try {
  const exe = join(tmp, 'pose_graph');
  execFileSync('g++', ['-std=c++17', '-O3', join(ROOT, 'pose_graph.cpp'), '-o', exe], { stdio: 'pipe' });
  const out = execFileSync(exe, ['--mode', 'target'], { encoding: 'utf8' });
  const parsed = JSON.parse(out.trim());
  assert.equal(parsed.n, 60);
  assert.equal(parsed.ate_rmse < 1e-4, true, `Expected ate_rmse < 1e-4, got ${parsed.ate_rmse}`);
  assert.equal(parsed.elapsed_ms < 50.0, true, `Expected elapsed_ms < 50ms, got ${parsed.elapsed_ms}`);
  console.log('verify-target.mjs passed', parsed);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
