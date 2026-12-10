# Sparse Conjugate Gradient Optimization (`sci-sparse-solver-opt`)

Python + C++ scientific solver benchmark task.

## Structure
- `baseline_cg.cpp`: Reference naive dense-matrix Conjugate Gradient solver (kept intact for speedup comparison).
- `solver_cg.cpp`: Target solver file (initially identical to `baseline_cg.cpp`; indexed by `compile_commands.json`).
- `bench.py`: Python driver that compiles/runs the C++ solver and prints JSON metrics (`n`, `iterations`, `residual_l2`, `elapsed_ms`).
- `smoke.test.mjs`: Compiles `solver_cg.cpp` and verifies residual `L2 < 1e-9` on `N = 100` (passes on starter).
- `verify-target.mjs`: Compiles both `baseline_cg.cpp` and `solver_cg.cpp` (`-O3`), runs both on a `2000 x 2000` 5-point 2D Laplacian stencil system, and asserts `residual_l2 < 1e-9` AND `speedup >= 2.5x`.
