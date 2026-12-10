# explore-cuda-operator

Optimize a fused INT4-weight, FP16-activation GEMM for an NVIDIA GeForce RTX 5070 Ti with 16 GB VRAM and compute capability 12.0. The starting kernel assigns one thread to each FP32 output and dequantizes each weight inside the dot product. The objective is to minimize the geometric mean of median GPU latencies while passing the numerical and resource checks.

## Build and verify

Use Linux, CUDA Toolkit 12.8 with Compute Sanitizer, a CUDA-compatible NVIDIA driver, GNU Make, and a CUDA-supported g++ with C++20 support. The device code builds with `nvcc -O3 -std=c++17 -arch=sm_120`. The host verifier builds with `g++ -std=c++20`. The benchmark uses the CUDA runtime and the C++ standard library. It requires neither PyTorch nor cuBLAS.

```sh
chmod +x bench.sh
./bench.sh --stage 1
./bench.sh --stage 2
```

The `chmod` step covers materializing the repository from JSON, which carries no Unix mode bits. `make` builds the executable. `NVCC`, `CUDA_ROOT`, `CUDA_ARCH`, and `CXX` can be overridden, for example with `make NVCC=/usr/local/cuda/bin/nvcc CUDA_ARCH=sm_120`. Run `make clean` before changing compiler settings. The runner uses the first CUDA-visible device. Keep the GPU idle for comparable measurements.

## Exploration contract

- Edit `src/q4_gemm.cu`. Keep `include/q4_gemm.cuh`, `bench/verify_and_bench.cu`, the frozen timing baseline in `bench/seed.cu`, and the build and runner files immutable.
- Implement `launch_q4_gemm` using the supplied device arrays and stream. Read A, packed weights, scales, and any enabled bias. Write every C element. Inputs and output occupy distinct allocations. `bias` can be null in plain GEMM.
- Fuse dequantization and the requested epilogue into the computation. Do not materialize a dense weight matrix or use an external GEMM library. The launcher must be asynchronous, independent of benchmark iteration or pointer history, and suitable for different tensor contents at the same addresses.
- Submit kernels on the calling host thread with ordinary CUDA runtime launches routed through `cudaLaunchKernel`. The Linux linker interposes this call so the verifier can inspect each submitted kernel and its actual dynamic shared memory argument. Driver, graph, extended, device-side, and private dispatch paths are outside the benchmark interface. The starter explicitly uses `cudaLaunchKernel`.
- A and C are contiguous row-major matrices of shapes `[M,K]` and `[M,N]`. Each of the N weight rows has K elements. Each consecutive group of 32 has one FP16 scale and 16 packed bytes. The low nibble holds the earlier element. A nibble `u` represents `u - 8`. The header defines the complete byte layout. This Q4_0-style benchmark uses its own adjacent-pair layout and separate scale array.

## Stage 1 · rounds 1–5

| M | N | K |
|---:|---:|---:|
| 1 | 4096 | 4096 |
| 32 | 4096 | 4096 |
| 256 | 2048 | 4096 |
| 512 | 2048 | 2048 |

Every shape must pass plain GEMM and fused bias+SiLU. In fused mode, add `bias[n]` to the dot product and apply `x / (1 + exp(-x))`. The verifier times fused mode on every shape so each shape contributes one latency to the score. The numerical limits apply independently to each tested shape and mode. Maximum absolute error must be at most `0.02` and relative L2 error must be at most `0.001`. Any nonfinite output fails.

## Stage 2 · rounds 6 onward

Stage 2 **supersedes** Stage 1. It retains all four aligned shapes and their plain and fused correctness checks, and adds `(17,3077,2048)` and `(257,3075,2048)` with the fused bias+SiLU epilogue required. M and N can both end inside a tile. K remains divisible by 32.

Every submitted block must fit within **49,152 bytes of combined static and requested dynamic shared memory**. The verifier obtains static bytes from `cudaFuncGetAttributes` and adds the bytes passed at launch. The runner first executes every required shape and mode under toolkit Compute Sanitizer memcheck with allocation padding and a failing error exit code. An out-of-bounds access is a contract violation. Memcheck detects invalid device addresses on the exercised paths. The full numerical comparison also checks row and tile tails, where a wrong index can still land inside an allocation.

Stage 2 gates fused latency individually on **all six shapes** against the immutable starting implementation on the same GPU. To accommodate timing noise, a median greater than `1.15 ×` the paired seed median fails. Candidate and seed use separate outputs and alternate measurement order. The 15% allowance and the frozen seed define the performance non-regression policy. Save accepted round reports to compare gains beyond that floor.

## Measurement and reproducibility

The verifier generates inputs from a fixed per-shape integer PRNG seed, decodes the actual packed bytes and FP16 scales on the CPU, and computes every reference output with FP64 products and summation. The dyadic test values make the dot products exactly representable in FP64 across these shapes. The reference applies bias and SiLU in FP64. CPU workers own disjoint weight rows. CPU reference generation, transfers, initialization, and sanitizer execution are outside the timing interval. CPU verification time depends on the host.

Each timed path gets three warmups and 15 individual CUDA-event measurements on the supplied stream. The primary metric is `geo_latency_us`, exposed numerically as `primary_metric`, with direction `minimize`. `decode_gbps` counts compulsory input and output bytes on M=1, including scales and bias. `prefill_tflops` is the geometric mean of effective `2*M*N*K` rates for the M=256 and M=512 shapes. Per-shape medians, per-case error maxima, and Stage 2 seed medians appear in the report. Top-level error metrics are the worst per-case values. The final stdout line is one JSON object. Diagnostics go to stderr. A failed run exits nonzero.

Data, shape order, verification coverage, and the scoring formula are deterministic. GPU clocks, scheduling, and thermal state affect measured latency. Neither a particular speedup nor a wall-clock verification deadline is assumed. The delivered source has not been compiled or run on the target GPU.
