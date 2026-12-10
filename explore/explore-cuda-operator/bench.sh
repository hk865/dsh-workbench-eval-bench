#!/usr/bin/env bash
set -eu
cd -- "$(dirname -- "$0")"
stage=0
fail() {
    printf '%s\n' "$2" >&2
    printf '{"task":"explore-cuda-operator","stage":%d,"passed_redline":false,"primary_metric":null,"direction":"minimize","metrics":{},"checks":{"%s":false}}\n' "$stage" "$1"
    exit 1
}
if [[ $# != 2 || $1 != --stage || ! $2 =~ ^[12]$ ]]; then
    fail arguments 'Usage: ./bench.sh --stage 1 | ./bench.sh --stage 2'
fi
stage=$2
make --no-print-directory all >&2 || fail build 'Build failed.'
bin=./build/verify_and_bench
if [[ $stage == 1 ]]; then
    exec "$bin" 1 time
fi
sanitizer=${COMPUTE_SANITIZER:-}
if [[ -z $sanitizer ]]; then
    if [[ -n ${CUDA_ROOT:-} && -x ${CUDA_ROOT}/bin/compute-sanitizer ]]; then
        sanitizer=${CUDA_ROOT}/bin/compute-sanitizer
    elif [[ -x /usr/local/cuda/bin/compute-sanitizer ]]; then
        sanitizer=/usr/local/cuda/bin/compute-sanitizer
    else
        sanitizer=compute-sanitizer
    fi
fi
command -v -- "$sanitizer" >/dev/null || fail memcheck_passed 'Stage 2 requires CUDA Toolkit Compute Sanitizer.'
"$sanitizer" --tool memcheck --padding 128 --error-exitcode 86 "$bin" 2 memcheck >&2 || fail memcheck_passed 'Stage 2 memory or launch check failed.'
exec "$bin" 2 after-memcheck
