#include "q4_gemm.cuh"
#include <cmath>
#include <limits>

__global__ void q4_gemm_naive_kernel(const __half* A, Q4WeightMatrix B,
                                     const float* bias, float* C, int M,
                                     EpilogueKind epilogue) {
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

cudaError_t launch_q4_gemm(const __half* A, const Q4WeightMatrix& B,
                           const float* bias, float* C, int M,
                           EpilogueKind epilogue, cudaStream_t stream) {
    if (!A || !B.qdata || !B.scales || !C || M <= 0 || B.N <= 0 ||
        B.K <= 0 || B.K % Q4_GROUP_SIZE != 0 ||
        (epilogue != EpilogueKind::None && epilogue != EpilogueKind::BiasSiLU) ||
        (epilogue == EpilogueKind::BiasSiLU && !bias)) return cudaErrorInvalidValue;
    constexpr unsigned threads = 256;
    const size_t blocks = (size_t(M) * B.N + threads - 1) / threads;
    if (blocks > size_t(std::numeric_limits<int>::max())) return cudaErrorInvalidConfiguration;
    Q4WeightMatrix weights = B;
    void* args[] = {&A, &weights, &bias, &C, &M, &epilogue};
    return cudaLaunchKernel(reinterpret_cast<const void*>(q4_gemm_naive_kernel),
                            dim3(static_cast<unsigned>(blocks)), dim3(threads),
                            args, 0, stream);
}
