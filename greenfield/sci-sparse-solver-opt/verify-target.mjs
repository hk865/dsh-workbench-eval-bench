import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(fileURLToPath(import.meta.url));
const out = execFileSync('python3', [join(ROOT, 'bench.py'), '--size', '2000'], { encoding: 'utf8' });
const report = JSON.parse(out);

assert.equal(report.solver.n, 2000);
assert.equal(report.solver.residual_l2 < 1e-9, true, `Expected residual_l2 < 1e-9, got ${report.solver.residual_l2}`);
assert.equal(
  report.speedup >= 2.5,
  true,
  `Expected speedup >= 2.5x over naive baseline, got ${report.speedup.toFixed(2)}x (baseline=${report.baseline.elapsed_ms}ms, solver=${report.solver.elapsed_ms}ms)`,
);

console.log('verify-target.mjs passed', report);
