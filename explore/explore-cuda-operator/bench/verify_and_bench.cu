#include "q4_gemm.cuh"
#include <algorithm>
#include <array>
#include <cmath>
#include <cstddef>
#include <cstdint>
#include <iomanip>
#include <iostream>
#include <limits>
#include <stdexcept>
#include <string>
#include <string_view>
#include <thread>
#include <utility>
#include <vector>

cudaError_t launch_seed(const __half*, const Q4WeightMatrix&, const float*,
                        float*, int, EpilogueKind, cudaStream_t);

namespace {
constexpr size_t shared_limit = 48 * 1024;
constexpr int iterations = 15;
constexpr double abs_limit = 0.02;
constexpr double rel_limit = 0.001;
constexpr double seed_ratio_limit = 1.15;
struct Shape { int m, n, k; };
constexpr std::array<Shape, 6> shapes{{{1,4096,4096}, {32,4096,4096},
    {256,2048,4096}, {512,2048,2048}, {17,3077,2048}, {257,3075,2048}}};
struct LaunchAudit {
    bool enforce_cap = false;
    size_t count = 0;
    size_t peak = 0;
    cudaError_t status = cudaSuccess;
    std::vector<std::pair<const void*, size_t>> kernels;
} audit;
}

extern "C" cudaError_t CUDARTAPI __real_cudaLaunchKernel(const void*, dim3, dim3,
                                                          void**, size_t, cudaStream_t);
extern "C" cudaError_t CUDARTAPI __wrap_cudaLaunchKernel(const void* function,
        dim3 grid, dim3 block, void** args, size_t dynamic_bytes, cudaStream_t stream) {
    ++audit.count;
    auto it = std::find_if(audit.kernels.begin(), audit.kernels.end(),
                           [function](const auto& entry) { return entry.first == function; });
    size_t fixed = 0;
    if (it == audit.kernels.end()) {
        cudaFuncAttributes attr{};
        const cudaError_t rc = cudaFuncGetAttributes(&attr, function);
        if (rc != cudaSuccess) return audit.status = rc;
        fixed = attr.sharedSizeBytes;
        audit.kernels.emplace_back(function, fixed);
    } else {
        fixed = it->second;
    }
    if (dynamic_bytes > std::numeric_limits<size_t>::max() - fixed)
        return audit.status = cudaErrorInvalidConfiguration;
    const size_t total = fixed + dynamic_bytes;
    audit.peak = std::max(audit.peak, total);
    if (audit.enforce_cap && total > shared_limit)
        return audit.status = cudaErrorInvalidConfiguration;
    const cudaError_t rc = __real_cudaLaunchKernel(function, grid, block, args, dynamic_bytes, stream);
    if (rc != cudaSuccess) audit.status = rc;
    return rc;
}

namespace {
void check(cudaError_t rc, const char* action) {
    if (rc != cudaSuccess) throw std::runtime_error(std::string(action) + ": " + cudaGetErrorString(rc));
}

template<class T> struct DeviceBuffer {
    T* p = nullptr;
    explicit DeviceBuffer(size_t count) {
        if (count) check(cudaMalloc(reinterpret_cast<void**>(&p), count * sizeof(T)), "cudaMalloc");
    }
    explicit DeviceBuffer(const std::vector<T>& host) : DeviceBuffer(host.size()) {
        check(cudaMemcpy(p, host.data(), host.size() * sizeof(T), cudaMemcpyHostToDevice), "upload");
    }
    ~DeviceBuffer() { if (p) cudaFree(p); }
    DeviceBuffer(const DeviceBuffer&) = delete;
    DeviceBuffer& operator=(const DeviceBuffer&) = delete;
};
struct Stream {
    cudaStream_t value{};
    Stream() { check(cudaStreamCreateWithFlags(&value, cudaStreamNonBlocking), "create stream"); }
    ~Stream() { cudaStreamDestroy(value); }
    Stream(const Stream&) = delete;
    Stream& operator=(const Stream&) = delete;
};
struct Event {
    cudaEvent_t value{};
    Event() { check(cudaEventCreate(&value), "create event"); }
    ~Event() { cudaEventDestroy(value); }
    Event(const Event&) = delete;
    Event& operator=(const Event&) = delete;
};

struct Rng {
    uint32_t state;
    uint32_t next() {
        state ^= state << 13;
        state ^= state >> 17;
        state ^= state << 5;
        return state;
    }
};
struct Inputs {
    std::vector<__half> a, scales;
    std::vector<uint8_t> q;
    std::vector<float> bias;
    Inputs(Shape s, uint32_t seed) : a(size_t(s.m)*s.k), scales(size_t(s.n)*(s.k/32)),
                                    q(size_t(s.n)*(s.k/2)), bias(s.n) {
        Rng rng{seed};
        for (auto& x : a) x = __float2half_rn(float(int(rng.next() % 511u) - 255) / 256.0f);
        for (auto& x : scales) x = __float2half_rn(float(1u + rng.next() % 63u) / 1024.0f);
        for (auto& x : q) x = static_cast<uint8_t>(rng.next() >> 24);
        for (auto& x : bias) x = float(int(rng.next() % 513u) - 256) / 64.0f;
    }
};

// Decode from the stored half values and bytes. Each reference dot product is
// an integer multiple of 2^-18 with its numerator safely below 2^53, even
// for the sum of absolute products. SIMD reassociation is exact here.
std::vector<double> reference_dots(Shape s, const Inputs& in) {
    std::vector<float> a(in.a.size());
    std::transform(in.a.begin(), in.a.end(), a.begin(), [](__half x) { return __half2float(x); });
    std::vector<double> dots(size_t(s.m) * s.n);
    const unsigned workers = std::min({20u, std::max(1u, std::thread::hardware_concurrency()), unsigned(s.n)});
    {
        std::vector<std::jthread> threads;
        for (unsigned t = 0; t < workers; ++t) {
            const int first = int(size_t(s.n) * t / workers);
            const int last = int(size_t(s.n) * (t + 1) / workers);
            threads.emplace_back([&, first, last] {
                std::vector<float> w(s.k);
                for (int n = first; n < last; ++n) {
                    for (int g = 0; g < s.k/32; ++g) {
                        const size_t group = size_t(n)*(s.k/32) + g;
                        const float scale = __half2float(in.scales[group]);
                        for (int i = 0; i < 32; ++i)
                            w[g*32+i] = scale * unpack_q4_nibble(in.q[group*16+i/2], i & 1);
                    }
                    for (int m = 0; m < s.m; ++m) {
                        const float* row = a.data() + size_t(m)*s.k;
                        double sum = 0;
                        #pragma omp simd reduction(+:sum)
                        for (int k = 0; k < s.k; ++k) sum += double(row[k]) * double(w[k]);
                        dots[size_t(m)*s.n+n] = sum;
                    }
                }
            });
        }
    }
    return dots;
}

struct Error {
    double absolute = 0, relative = 0;
    bool passes() const { return absolute <= abs_limit && relative <= rel_limit; }
};
Error compare(Shape s, const Inputs& in, const std::vector<double>& dots,
              const std::vector<float>& out, EpilogueKind mode) {
    double absolute = 0, squared = 0, energy = 0;
    for (size_t i = 0; i < out.size(); ++i) {
        if (!std::isfinite(out[i])) throw std::runtime_error("nonfinite or unwritten output at element " + std::to_string(i));
        double ref = dots[i];
        if (mode == EpilogueKind::BiasSiLU) {
            const double x = ref + double(in.bias[i % s.n]);
            const double e = std::exp(-std::abs(x));
            ref = x * (x < 0 ? e : 1.0) / (1.0 + e);
        }
        const double delta = double(out[i]) - ref;
        absolute = std::max(absolute, std::abs(delta));
        squared += delta * delta;
        energy += ref * ref;
    }
    return {absolute, std::sqrt(squared / std::max(energy, std::numeric_limits<double>::min()))};
}

struct Result {
    Shape shape{};
    double us = 0, seed_us = 0;
    Error plain{}, fused{};
    bool has_plain = false;
};
using Launch = decltype(&launch_q4_gemm);

Result run_case(size_t index, int stage, bool smoke, cudaStream_t stream) {
    const Shape s = shapes[index];
    const Inputs in(s, 0xa341316cu ^ (uint32_t(index) * 0x9e3779b9u));
    const size_t count = size_t(s.m) * s.n;
    DeviceBuffer<__half> a(in.a), scales(in.scales);
    DeviceBuffer<uint8_t> q(in.q);
    DeviceBuffer<float> bias(in.bias), c(count), seed_c(stage == 2 && !smoke ? count : 0);
    // Pageable synchronous H2D copies can return after staging. Order their
    // completion before dispatch on our independent nonblocking stream.
    check(cudaDeviceSynchronize(), "finish uploads");
    const Q4WeightMatrix b{s.n, s.k, q.p, scales.p};
    Result r{};
    r.shape = s;
    r.has_plain = index < 4;
    auto launch = [&](Launch fn, EpilogueKind mode, float* dst) {
        const size_t before = audit.count;
        const cudaError_t rc = fn(a.p, b, mode == EpilogueKind::None ? nullptr : bias.p,
                                  dst, s.m, mode, stream);
        const cudaError_t last = cudaGetLastError();
        check(audit.status, "kernel resource/launch audit");
        check(rc, "operator submission");
        check(last, "cudaGetLastError");
        if (audit.count == before) throw std::runtime_error("operator submitted no auditable kernel");
    };
    auto poison = [&] { check(cudaMemsetAsync(c.p, 0xff, count*sizeof(float), stream), "poison output"); };
    auto sync = [&] { check(cudaStreamSynchronize(stream), "finish operator"); };
    const auto fused = EpilogueKind::BiasSiLU;
    if (smoke) {
        if (r.has_plain) { poison(); launch(launch_q4_gemm, EpilogueKind::None, c.p); sync(); }
        poison(); launch(launch_q4_gemm, fused, c.p); sync();
        return r;
    }

    const auto dots = reference_dots(s, in);
    std::vector<float> host_c(count);
    auto verify = [&](EpilogueKind mode) {
        poison();
        launch(launch_q4_gemm, mode, c.p);
        sync();
        check(cudaMemcpy(host_c.data(), c.p, count*sizeof(float), cudaMemcpyDeviceToHost), "read output");
        return compare(s, in, dots, host_c, mode);
    };
    if (r.has_plain) r.plain = verify(EpilogueKind::None);
    r.fused = verify(fused);
    for (int i = 0; i < 3; ++i) {
        launch(launch_q4_gemm, fused, c.p);
        if (stage == 2) launch(launch_seed, fused, seed_c.p);
    }
    sync();
    Event start, stop;
    auto timed = [&](Launch fn, float* dst) {
        check(cudaEventRecord(start.value, stream), "record start");
        launch(fn, fused, dst);
        check(cudaEventRecord(stop.value, stream), "record stop");
        check(cudaEventSynchronize(stop.value), "wait for timing");
        float ms = 0;
        check(cudaEventElapsedTime(&ms, start.value, stop.value), "elapsed time");
        if (!(ms > 0) || !std::isfinite(ms)) throw std::runtime_error("invalid CUDA event interval");
        return 1000.0 * ms;
    };
    std::array<double, iterations> samples{}, seed_samples{};
    for (int i = 0; i < iterations; ++i) {
        if (stage == 2 && i % 2 == 0) seed_samples[i] = timed(launch_seed, seed_c.p);
        samples[i] = timed(launch_q4_gemm, c.p);
        if (stage == 2 && i % 2 == 1) seed_samples[i] = timed(launch_seed, seed_c.p);
    }
    std::sort(samples.begin(), samples.end());
    r.us = samples[iterations/2];
    if (stage == 2) {
        std::sort(seed_samples.begin(), seed_samples.end());
        r.seed_us = seed_samples[iterations/2];
    }
    check(cudaMemcpy(host_c.data(), c.p, count*sizeof(float), cudaMemcpyDeviceToHost), "read timed output");
    const Error timed_error = compare(s, in, dots, host_c, fused);
    r.fused.absolute = std::max(r.fused.absolute, timed_error.absolute);
    r.fused.relative = std::max(r.fused.relative, timed_error.relative);
    return r;
}

bool report(int stage, const std::vector<Result>& results) {
    double log_us = 0, decode = 0, log_prefill = 0, max_abs = 0, max_rel = 0;
    int prefill_count = 0;
    bool numerical = true, speed = true;
    for (const auto& r : results) {
        const auto [m,n,k] = r.shape;
        log_us += std::log(r.us);
        if (m == 1) {
            const double bytes = 2.0*m*k + double(n)*k*(0.5 + 2.0/32) + 4.0*n + 4.0*m*n;
            decode = bytes / (r.us * 1000.0);
        }
        if (m == 256 || m == 512) {
            log_prefill += std::log(2.0*m*n*k / (r.us*1e6));
            ++prefill_count;
        }
        numerical = numerical && r.plain.passes() && r.fused.passes();
        speed = speed && (stage == 1 || r.us <= seed_ratio_limit*r.seed_us);
        max_abs = std::max({max_abs, r.plain.absolute, r.fused.absolute});
        max_rel = std::max({max_rel, r.plain.relative, r.fused.relative});
    }
    const bool passed = numerical && speed;
    const double geo = std::exp(log_us / results.size());
    std::cout << std::boolalpha << std::setprecision(12)
              << "{\"task\":\"explore-cuda-operator\",\"stage\":" << stage
              << ",\"passed_redline\":" << passed << ",\"primary_metric\":" << geo
              << ",\"direction\":\"minimize\",\"metrics\":{\"geo_latency_us\":" << geo
              << ",\"decode_gbps\":" << decode << ",\"prefill_tflops\":" << std::exp(log_prefill/prefill_count)
              << ",\"max_abs_err\":" << max_abs << ",\"rel_l2_err\":" << max_rel << ",\"shapes\":[";
    bool first = true;
    for (const auto& r : results) {
        if (!first) std::cout << ',';
        first = false;
        std::cout << "{\"m\":" << r.shape.m << ",\"n\":" << r.shape.n << ",\"k\":" << r.shape.k
                  << ",\"median_us\":" << r.us << ",\"fused_max_abs_err\":" << r.fused.absolute
                  << ",\"fused_rel_l2_err\":" << r.fused.relative;
        if (r.has_plain) std::cout << ",\"plain_max_abs_err\":" << r.plain.absolute << ",\"plain_rel_l2_err\":" << r.plain.relative;
        if (stage == 2) std::cout << ",\"seed_median_us\":" << r.seed_us << ",\"seed_latency_ratio\":" << r.us/r.seed_us;
        std::cout << '}';
    }
    std::cout << "]},\"checks\":{\"numerical\":" << numerical << ",\"all_outputs_checked\":true,\"launches_checked\":true"
              << ",\"peak_shared_bytes\":" << audit.peak << ",\"shared_cap_passed\":" << (stage == 2 ? "true" : "null")
              << ",\"memcheck_passed\":" << (stage == 2 ? "true" : "null")
              << ",\"non_regression_passed\":" << (stage == 2 ? (speed ? "true" : "false") : "null") << "}}\n";
    return passed;
}
}

int main(int argc, char** argv) {
    int stage = 0;
    bool smoke = false;
    try {
        if (argc != 3) throw std::runtime_error("use ./bench.sh --stage 1 or --stage 2");
        const std::string_view number(argv[1]), action(argv[2]);
        stage = number == "1" ? 1 : number == "2" ? 2 : 0;
        smoke = stage == 2 && action == "memcheck";
        if (!(smoke || (stage == 2 && action == "after-memcheck") || (stage == 1 && action == "time")))
            throw std::runtime_error("invalid stage or runner mode");
        check(cudaSetDevice(0), "select device");
        cudaDeviceProp prop{};
        check(cudaGetDeviceProperties(&prop, 0), "device properties");
        if (prop.major != 12 || prop.minor != 0) throw std::runtime_error("expected an sm_120 device");
        audit.enforce_cap = stage == 2;
        Stream stream;
        std::vector<Result> results;
        for (size_t i = 0; i < (stage == 1 ? 4u : shapes.size()); ++i) {
            const auto s = shapes[i];
            std::cerr << (smoke ? "memcheck " : "verify/time ") << s.m << 'x' << s.n << 'x' << s.k << '\n';
            results.push_back(run_case(i, stage, smoke, stream.value));
        }
        check(cudaDeviceSynchronize(), "final synchronization");
        check(cudaGetLastError(), "final CUDA status");
        if (smoke) return 0;
        return report(stage, results) ? 0 : 1;
    } catch (const std::exception& e) {
        std::cerr << e.what() << '\n';
        if (!smoke) std::cout << "{\"task\":\"explore-cuda-operator\",\"stage\":" << stage
            << ",\"passed_redline\":false,\"primary_metric\":null,\"direction\":\"minimize\",\"metrics\":{},"
            << "\"checks\":{\"completed\":false,\"peak_shared_bytes\":" << audit.peak << "}}\n";
        return 1;
    }
}
