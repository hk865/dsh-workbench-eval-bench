# explore-cuda-operator（CUDA 量化矩阵乘算子优化）

面向 NVIDIA GeForce RTX 5070 Ti（16 GB 显存，计算能力 12.0 / `sm_120`）优化融合 INT4 权重、FP16 激活值的 GEMM 算子。初始核函数按“每线程计算一个 FP32 输出元素”在点积循环内逐个反量化权重。优化目标是在通过数值精度与资源红线的前提下，最小化各形状 GPU 延迟中位数的几何均值。

## 编译与验证

需要 Linux、CUDA Toolkit 12.8（含 Compute Sanitizer）、配套 NVIDIA 驱动、GNU Make 与支持 C++20 的 `g++`。设备端采用 `nvcc -O3 -std=c++17 -arch=sm_120`，宿主验证器采用 `g++ -std=c++20`。基准仅依赖 CUDA Runtime 与 C++ 标准库，不依赖 PyTorch 或 cuBLAS。

```sh
chmod +x bench.sh
./bench.sh --stage 1
./bench.sh --stage 2
```

可通过 `make NVCC=/usr/local/cuda/bin/nvcc CUDA_ARCH=sm_120` 覆盖编译变量；变更编译选项前先执行 `make clean`。验证器使用首个可见 CUDA 设备，计时期间请保持 GPU 空闲。

## 探索契约

- 仅修改 `src/q4_gemm.cu`。`include/q4_gemm.cuh`、`bench/verify_and_bench.cu`、冻结基线 `bench/seed.cu` 及构建/运行脚本均不可修改。
- 基于传入设备指针与流实现 `launch_q4_gemm`：读取 `A`、打包权重、缩放因子 `scales` 及启用的 `bias`，写出全部 `C` 元素。输入输出位于独立显存区间，普通 GEMM 模式下 `bias` 可为空指针。
- 必须在计算中融合反量化与所请求的尾声操作（epilogue），严禁预先物化稠密权重矩阵或调用外部 GEMM 库。启动必须异步，不依赖迭代次序或指针历史，且支持同一地址反复传入不同张量内容。
- 在调用线程通过常规 CUDA Runtime `cudaLaunchKernel` 提交核函数（验证器通过 Linux 链接器拦截该函数检查实际动态共享内存参数；不支持 Driver API / CUDA Graph / 设备端动态并行）。
- `A` 和 `C` 为连续行主序矩阵，形状 `[M,K]` 与 `[M,N]`。`N` 行权重每行 `K` 个元素，每连续 32 个元素共享 1 个 FP16 scale 与 16 个打包字节；低 4 位（low nibble）存较前元素，无符号 4 位值 `u` 表示 `u - 8`。完整字节布局以头文件为准。

## 阶段 1 · 第 1–5 轮

| M | N | K |
|---:|---:|---:|
| 1 | 4096 | 4096 |
| 32 | 4096 | 4096 |
| 256 | 2048 | 4096 |
| 512 | 2048 | 2048 |

每个形状均须通过普通 GEMM 与融合 `bias + SiLU`（加上 `bias[n]` 后计算 `x / (1 + exp(-x))`）。验证器对各形状的融合模式计时计入综合得分。每个形状与模式独立校验精度：最大绝对误差 `<= 0.02`，相对 L2 误差 `<= 0.001`，禁止任何 NaN/Inf。

## 阶段 2 · 第 6 轮起

阶段 2 **替代（supersedes）** 阶段 1：保留 4 个对齐形状的普通与融合正确性校验，并新增非对齐形状 `(17, 3077, 2048)` 与 `(257, 3075, 2048)`（融合 `bias + SiLU`），`M` 与 `N` 均可在 tile 内截断，`K` 仍为 32 的倍数。

每个提交的线程块总共享内存（静态 + 动态请求）须 **`<= 49,152` 字节**。验证器先在 Compute Sanitizer `memcheck` 下运行全部用例检测越界访存，再对全部 6 个形状逐一对比冻结基线 `seed.cu`：任一形状中位数延迟超过配对基线的 `1.15×` 即判定回退失败。

## 计时与复现说明

验证器以固定种子生成输入，在 CPU 端按 FP64 精确累加生成参考输出；CPU 参考计算、拷贝与 sanitizer 均不计入 GPU 计时。每条计时路径做 3 次预热 + 15 次独立 CUDA Event 测量。主指标 `primary_metric` 为 `geo_latency_us`（越小越好），同时汇报 `decode_gbps`（M=1 有效带宽）与 `prefill_tflops`（M=256/512 有效算力）。stdout 末行输出单条 JSON，失败退出码非零。
