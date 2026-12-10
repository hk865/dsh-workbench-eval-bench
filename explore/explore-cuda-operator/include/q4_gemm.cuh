#pragma once

#include <cuda_runtime.h>
#include <cuda_fp16.h>
#include <stdint.h>

inline constexpr int Q4_GROUP_SIZE = 32;

// Logical B[n,k] = float(scales[n*(K/32) + k/32]) * (u - 8).
// For k = 32*g + i, byte offset = n*(K/2) + 16*g + i/2.
// u is bits [3:0] for even i and bits [7:4] for odd i.
// Thus 0xF0 encodes -8 followed by +7. Rows have no padding.
struct Q4WeightMatrix {
    int N;
    int K;
    const uint8_t* qdata;
    const __half* scales;
};

enum class EpilogueKind : int { None = 0, BiasSiLU = 1 };

inline __device__ __host__ int unpack_q4_nibble(uint8_t packed, int hi) {
    return static_cast<int>((packed >> (hi ? 4 : 0)) & 15u) - 8;
}

// Positive M,N,K with K divisible by 32. All arrays are contiguous device
// allocations. A[M,K], B[N,K], bias[N], C[M,N] have disjoint storage.
// None ignores bias (which may be null). BiasSiLU requires a valid bias.
// Enqueue work on stream and return its submission status without waiting.
cudaError_t launch_q4_gemm(const __half* A, const Q4WeightMatrix& B,
                           const float* bias, float* C, int M,
                           EpilogueKind epilogue, cudaStream_t stream = 0);
