#include "q4_gemm.cuh"
#include <cmath>

// Immutable initial implementation for paired Stage 2 measurements.
namespace {
__global__ void seed_kernel(const __half* A, Q4WeightMatrix B, const float* bias,
                            float* C, int M, EpilogueKind epilogue) {
    const size_t out = size_t(blockIdx.x) * blockDim.x + threadIdx.x;
    if (out >= size_t(M) * B.N) return;
    const int m = static_cast<int>(out / B.N);
    const int n = static_cast<int>(out % B.N);
    const __half* a = A + size_t(m) * B.K;
    const uint8_t* packed = B.qdata + size_t(n) * (B.K / 2);
    const __half* scales = B.scales + size_t(n) * (B.K / Q4_GROUP_SIZE);
    float acc = 0.0f;
    for (int k = 0; k < B.K; ++k) {
        const int q = unpack_q4_nibble(packed[k / 2], k & 1);
        const float w = float(q) * __half2float(scales[k / Q4_GROUP_SIZE]);
        acc = fmaf(__half2float(a[k]), w, acc);
    }
    if (epilogue == EpilogueKind::BiasSiLU) {
        acc += bias[n];
        acc /= 1.0f + expf(-acc);
    }
    C[out] = acc;
}
}

cudaError_t launch_seed(const __half* A, const Q4WeightMatrix& B,
                        const float* bias, float* C, int M,
                        EpilogueKind epilogue, cudaStream_t stream) {
    const unsigned blocks = static_cast<unsigned>((size_t(M) * B.N + 255) / 256);
    Q4WeightMatrix weights = B;
    void* args[] = {&A, &weights, &bias, &C, &M, &epilogue};
    return cudaLaunchKernel(reinterpret_cast<const void*>(seed_kernel), dim3(blocks),
                            dim3(256), args, 0, stream);
}
