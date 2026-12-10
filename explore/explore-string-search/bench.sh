#!/usr/bin/env bash
set -euo pipefail
if [[ $# != 2 || ${1:-} != --stage || ! ${2:-} =~ ^[12]$ ]]; then
    echo 'usage: ./bench.sh --stage 1|2' >&2
    exit 2
fi
stage=$2
cd -- "$(dirname -- "$0")"
make --no-print-directory all >&2
exec ./build/verify_and_bench --stage "$stage"
