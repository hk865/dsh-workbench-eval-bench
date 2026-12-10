# 2D SLAM Pose-Graph Optimization (`sci-pose-graph-opt`)

C++ SE(2) 2D SLAM pose-graph optimization starter (`compile_commands.json` + `pose_graph.cpp`).

## Baseline vs Target
- `node smoke.test.mjs` compiles `pose_graph.cpp` and passes on a small 8-pose smoke graph (`ate_rmse < 0.05`).
- `node verify-target.mjs` compiles `pose_graph.cpp` (`-O3`) and runs on a 60-pose 2D loop-closure graph, requiring:
  1. Damped Gauss-Newton / Levenberg-Marquardt (or equivalent second-order SE(2) optimizer) convergence to `ate_rmse < 1e-4`.
  2. Solve time `elapsed_ms < 50.0`.
