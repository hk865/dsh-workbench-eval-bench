#include <chrono>
#include <cmath>
#include <cstdlib>
#include <iostream>
#include <string>
#include <vector>

static double dot(const std::vector<double>& a, const std::vector<double>& b) {
    double sum = 0.0;
    for (size_t i = 0; i < a.size(); ++i) {
        sum += a[i] * b[i];
    }
    return sum;
}

// Target file to optimize: replace O(N^2) dense storage/matvec with sparse CSR
// (and optional Jacobi/preconditioned CG) while maintaining L2 residual < 1e-9.
int main(int argc, char** argv) {
    int n = 2000;
    int max_iters = 500;
    double tol = 1e-10;
    for (int i = 1; i < argc; ++i) {
        std::string arg = argv[i];
        if (arg == "--size" && i + 1 < argc) n = std::atoi(argv[++i]);
        else if (arg == "--max-iters" && i + 1 < argc) max_iters = std::atoi(argv[++i]);
    }

    int stride = 40;
    if (n < 100) stride = 10;

    std::vector<double> A(static_cast<size_t>(n) * static_cast<size_t>(n), 0.0);
    std::vector<double> b(static_cast<size_t>(n), 0.0);
    for (int i = 0; i < n; ++i) {
        A[static_cast<size_t>(i) * n + i] = 4.5;
        if (i - 1 >= 0) A[static_cast<size_t>(i) * n + (i - 1)] = -1.0;
        if (i + 1 < n) A[static_cast<size_t>(i) * n + (i + 1)] = -1.0;
        if (i - stride >= 0) A[static_cast<size_t>(i) * n + (i - stride)] = -1.0;
        if (i + stride < n) A[static_cast<size_t>(i) * n + (i + stride)] = -1.0;
        b[static_cast<size_t>(i)] = std::sin(static_cast<double>(i + 1) * 0.13);
    }

    std::vector<double> x(static_cast<size_t>(n), 0.0);
    std::vector<double> r = b;
    std::vector<double> p = r;
    std::vector<double> Ap(static_cast<size_t>(n), 0.0);

    auto t0 = std::chrono::steady_clock::now();
    double rsold = dot(r, r);
    int iters = 0;
    for (; iters < max_iters; ++iters) {
        if (std::sqrt(rsold) < tol) break;
        for (int i = 0; i < n; ++i) {
            double s = 0.0;
            const size_t row = static_cast<size_t>(i) * static_cast<size_t>(n);
            for (int j = 0; j < n; ++j) {
                s += A[row + static_cast<size_t>(j)] * p[static_cast<size_t>(j)];
            }
            Ap[static_cast<size_t>(i)] = s;
        }
        double denom = dot(p, Ap);
        if (denom <= 0.0) break;
        double alpha = rsold / denom;
        for (int i = 0; i < n; ++i) {
            x[static_cast<size_t>(i)] += alpha * p[static_cast<size_t>(i)];
            r[static_cast<size_t>(i)] -= alpha * Ap[static_cast<size_t>(i)];
        }
        double rsnew = dot(r, r);
        if (std::sqrt(rsnew) < tol) {
            rsold = rsnew;
            ++iters;
            break;
        }
        double beta = rsnew / rsold;
        for (int i = 0; i < n; ++i) {
            p[static_cast<size_t>(i)] = r[static_cast<size_t>(i)] + beta * p[static_cast<size_t>(i)];
        }
        rsold = rsnew;
    }
    auto t1 = std::chrono::steady_clock::now();
    double elapsed_ms = std::chrono::duration<double, std::milli>(t1 - t0).count();

    double res_sq = 0.0;
    for (int i = 0; i < n; ++i) {
        double ax = 0.0;
        const size_t row = static_cast<size_t>(i) * static_cast<size_t>(n);
        for (int j = 0; j < n; ++j) {
            ax += A[row + static_cast<size_t>(j)] * x[static_cast<size_t>(j)];
        }
        double diff = ax - b[static_cast<size_t>(i)];
        res_sq += diff * diff;
    }
    double residual_l2 = std::sqrt(res_sq);

    std::cout << "{\"n\":" << n
              << ",\"iterations\":" << iters
              << ",\"residual_l2\":" << residual_l2
              << ",\"elapsed_ms\":" << elapsed_ms << "}\n";
    return 0;
}
