# Optimization references

Use the sources to study layout, instruction choice, and scheduling. Implement changes against this repository's packing and numerical contract.

- **llama.cpp / ggml**. Compare how the matrix-matrix and matrix-vector paths partition work. Trace the byte-to-element mapping before borrowing an unpacking idea. [mmq.cu](https://github.com/ggml-org/llama.cpp/blob/master/ggml/src/ggml-cuda/mmq.cu) · [mmvq.cu](https://github.com/ggml-org/llama.cpp/blob/master/ggml/src/ggml-cuda/mmvq.cu) · [repository](https://github.com/ggml-org/llama.cpp)
- **NVIDIA CUTLASS**. Study warp-level MMA organization, asynchronous global-to-shared copies, swizzled shared memory, and fused epilogues. Tile size affects reuse, registers per thread, and blocks resident per SM. [CUTLASS](https://github.com/NVIDIA/cutlass)
- **Marlin**. Examine the relationship between packed layout and `lop3`-based INT4-to-FP16 unpacking, async pipelines, and strip-mining. Check whether the arithmetic is exact for these FP16 scales before adopting a conversion. [Marlin](https://github.com/IST-DASLab/marlin)
- **CUDA C++ Programming Guide**. Consult the sections on coalesced global accesses, warp shuffle masks, asynchronous copies, WMMA participation, and shared memory banks. [CUDA 12.8 Programming Guide](https://docs.nvidia.com/cuda/archive/12.8.0/cuda-c-programming-guide/index.html)
- **CUDA C++ Best Practices Guide**. Use effective bandwidth, CUDA-event timing, occupancy, register pressure, and shared memory access patterns to interpret changes. [CUDA 12.8 Best Practices Guide](https://docs.nvidia.com/cuda/archive/12.8.0/cuda-c-best-practices-guide/index.html)

## Roofline checklist for the RTX 5070 Ti

1. For each shape, calculate compulsory bytes as `2*M*K + N*K/2 + 2*N*K/32 + 4*N + 4*M*N` for fused mode. Divide `2*M*N*K` by these bytes for idealized arithmetic intensity. Compare effective bandwidth against a sustained bandwidth measurement on the local card. Cache reuse can make effective bandwidth differ from DRAM throughput.
2. Decode at M=1 streams a large weight matrix with little activation traffic. Investigate a warp cooperating on one weight row, aligned 128-bit loads of its packed bytes, and a `__shfl_down_sync` dot reduction. One group contains exactly 16 bytes. Check pointer alignment, lane utilization, mask participation, and scale traffic before increasing load width.
3. For prefill at M=256 or 512, reuse A across columns and packed weights across rows. Vary shared tiles and warp/register blocking, then inspect register spills, shared bank conflicts, barrier stalls, and tensor-core utilization. As reuse improves, compute, unpack instructions, or shared memory throughput can become limiting.
4. Compare unpacking in registers with staging decoded fragments. Test WMMA or warp-level MMA with FP32 accumulation, and quantify the effect of rounding dequantized weights to FP16. Predicate edge loads, supply neutral fragment values for missing elements, and predicate stores. Keep warp collectives converged.
5. For every pipeline depth, sum all shared buffers, padding, barriers, and static allocations. Check the reported peak against 49,152 bytes in Stage 2. Measure the per-shape latency as well as the geometric mean so a prefill improvement does not hide a decode regression.
