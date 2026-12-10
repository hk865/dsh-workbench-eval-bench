#!/usr/bin/env bash
set -euo pipefail

WORKSPACE="$(pwd)"
MODE="${1:-all}" # smoke | all
TMPDIR_WORK="$(mktemp -d /tmp/gold-gtsam-XXXXXX)"
trap 'rm -rf "$TMPDIR_WORK"' EXIT

mkdir -p "$TMPDIR_WORK/gtsam/nonlinear"
cat > "$TMPDIR_WORK/gtsam/nonlinear/LevenbergMarquardtParams.h" <<'EOF'
#pragma once
namespace gtsam {
struct LevenbergMarquardtParams {
  double lambdaInitial = 1e-5;
  double lambdaFactor = 10.0;
  double lambdaUpperBound = 1e5;
  double lambdaLowerBound = 0.0;
  bool useFixedLambdaFactor = true;
};
}  // namespace gtsam
EOF

cat > "$TMPDIR_WORK/test_lm_policy.cpp" <<'EOF'
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <gtsam/nonlinear/internal/LevenbergMarquardtPolicy.h>

static int failures = 0;
#define CHECK(cond, msg) do { \
  if (!(cond)) { \
    std::fprintf(stderr, "FAIL: %s (line %d)\n", (msg), __LINE__); \
    failures++; \
  } \
} while (0)

static bool approx(double a, double b, double tol = 1e-12) {
  return std::isfinite(a) && std::isfinite(b) && std::fabs(a - b) <= tol * std::max(1.0, std::fabs(b));
}

int main(int argc, char** argv) {
  bool smokeOnly = (argc > 1 && std::strcmp(argv[1], "smoke") == 0);

  // 1. Preserved baseline behavior: normal fixed and adaptive growth + decrease
  {
    gtsam::LevenbergMarquardtParams p;
    p.useFixedLambdaFactor = true;
    p.lambdaUpperBound = 1e5;
    p.lambdaLowerBound = 1e-6;
    double lambda = 1e-3, factor = 10.0;
    gtsam::internal::increaseLevenbergMarquardtLambda(p, &lambda, &factor);
    CHECK(approx(lambda, 1e-2), "fixed increase normal step 1");
    CHECK(approx(factor, 10.0), "fixed factor unchanged");
    gtsam::internal::increaseLevenbergMarquardtLambda(p, &lambda, &factor);
    CHECK(approx(lambda, 1e-1), "fixed increase normal step 2");
    gtsam::internal::decreaseLevenbergMarquardtLambda(p, 0.9, &lambda, &factor);
    CHECK(approx(lambda, 1e-2), "fixed decrease step");
    lambda = 1e-6;
    gtsam::internal::decreaseLevenbergMarquardtLambda(p, 0.9, &lambda, &factor);
    CHECK(approx(lambda, 1e-6), "fixed decrease respects lambdaLowerBound");
  }
  {
    gtsam::LevenbergMarquardtParams p;
    p.useFixedLambdaFactor = false;
    p.lambdaUpperBound = 1e5;
    p.lambdaLowerBound = 1e-6;
    double lambda = 1e-3, factor = 2.0;
    gtsam::internal::increaseLevenbergMarquardtLambda(p, &lambda, &factor);
    CHECK(approx(lambda, 2e-3), "adaptive increase step 1");
    CHECK(approx(factor, 4.0), "adaptive factor doubles to 4");
    gtsam::internal::increaseLevenbergMarquardtLambda(p, &lambda, &factor);
    CHECK(approx(lambda, 8e-3), "adaptive increase step 2");
    CHECK(approx(factor, 8.0), "adaptive factor doubles to 8");
    gtsam::internal::decreaseLevenbergMarquardtLambda(p, 1.0, &lambda, &factor);
    CHECK(approx(lambda, 8e-3 / 3.0), "adaptive decrease fidelity=1 uses 1/3");
    CHECK(approx(factor, 2.0), "adaptive decrease resets currentFactor to 2.0");
  }

  if (smokeOnly) {
    if (failures > 0) return 1;
    std::printf("slam-gtsam smoke passed\n");
    return 0;
  }

  // 2. New hardening contract: upper-bound clamping & finite guard under repeated rejections
  {
    // Fixed factor exact hit and overshoot
    gtsam::LevenbergMarquardtParams p;
    p.useFixedLambdaFactor = true;
    p.lambdaUpperBound = 1e5;
    p.lambdaLowerBound = 1e-6;
    double lambda = 1e4, factor = 10.0;
    gtsam::internal::increaseLevenbergMarquardtLambda(p, &lambda, &factor);
    CHECK(approx(lambda, 1e5), "fixed exact hit at lambdaUpperBound");
    gtsam::internal::increaseLevenbergMarquardtLambda(p, &lambda, &factor);
    CHECK(std::isfinite(lambda) && lambda <= p.lambdaUpperBound, "fixed overshoot clamped to lambdaUpperBound");
    for (int i = 0; i < 400; ++i) {
      gtsam::internal::increaseLevenbergMarquardtLambda(p, &lambda, &factor);
      CHECK(std::isfinite(lambda) && lambda <= p.lambdaUpperBound, "fixed repeated rejection stays finite and <= upperBound");
      if (failures > 10) break;
    }
    gtsam::internal::decreaseLevenbergMarquardtLambda(p, 0.9, &lambda, &factor);
    CHECK(approx(lambda, 1e4), "fixed recovery after clamping");
  }
  {
    // Adaptive factor repeated rejections (must never overflow lambda or currentFactor to Inf/NaN)
    gtsam::LevenbergMarquardtParams p;
    p.useFixedLambdaFactor = false;
    p.lambdaUpperBound = 1e5;
    p.lambdaLowerBound = 1e-6;
    double lambda = 1.0, factor = 2.0;
    for (int i = 0; i < 1500; ++i) {
      gtsam::internal::increaseLevenbergMarquardtLambda(p, &lambda, &factor);
      CHECK(std::isfinite(lambda) && lambda <= p.lambdaUpperBound, "adaptive repeated rejection lambda finite & <= upperBound");
      CHECK(std::isfinite(factor) && factor >= 2.0, "adaptive repeated rejection currentFactor stays finite");
      if (failures > 10) break;
    }
    gtsam::internal::decreaseLevenbergMarquardtLambda(p, 0.8, &lambda, &factor);
    CHECK(std::isfinite(lambda) && lambda < p.lambdaUpperBound && lambda >= p.lambdaLowerBound, "adaptive recovery after clamping");
    CHECK(approx(factor, 2.0), "adaptive recovery resets currentFactor to 2.0");
  }
  {
    // Overflow edge case: huge lambdaUpperBound near DBL_MAX / 2 with huge factor
    gtsam::LevenbergMarquardtParams p;
    p.useFixedLambdaFactor = true;
    p.lambdaUpperBound = 1e300;
    double lambda = 1e295, factor = 1e20;
    gtsam::internal::increaseLevenbergMarquardtLambda(p, &lambda, &factor);
    CHECK(std::isfinite(lambda) && lambda <= p.lambdaUpperBound, "overflowing product clamped cleanly to upperBound");
  }

  if (failures > 0) {
    std::fprintf(stderr, "slam-gtsam gold failed with %d failure(s)\n", failures);
    return 1;
  }
  std::printf("slam-gtsam gold passed\n");
  return 0;
}
EOF

g++ -std=c++17 -O2 -Wall -Wextra -I"$TMPDIR_WORK" -I"$WORKSPACE" "$TMPDIR_WORK/test_lm_policy.cpp" -o "$TMPDIR_WORK/test_lm_policy"
"$TMPDIR_WORK/test_lm_policy" "$MODE"
