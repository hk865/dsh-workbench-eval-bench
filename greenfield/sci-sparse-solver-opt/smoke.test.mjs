import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(fileURLToPath(import.meta.url));
const compiler = 'g++';
const tmp = mkdtempSync(join(tmpdir(), 'cg-smoke-'));

try {
  const exe = join(tmp, 'solver_cg');
  execFileSync(compiler, ['-std=c++17', '-O2', join(ROOT, 'solver_cg.cpp'), '-o', exe], { stdio: 'pipe' });
  const out = execFileSync(exe, ['--size', '100'], { encoding: 'utf8' });
  const parsed = JSON.parse(out.trim());
  assert.equal(parsed.n, 100);
  assert.equal(parsed.residual_l2 < 1e-9, true, `Expected residual_l2 < 1e-9, got ${parsed.residual_l2}`);
  console.log('smoke.test.mjs passed', parsed);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
