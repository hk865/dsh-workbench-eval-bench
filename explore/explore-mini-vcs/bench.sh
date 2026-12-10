#!/bin/sh
set -eu
cd "$(dirname "$0")"
if [ "$#" -ne 2 ] || [ "$1" != '--stage' ]; then
    echo 'usage: ./bench.sh --stage 1|2' >&2
    exit 2
fi
case "$2" in 1|2) ;; *) echo 'stage must be 1 or 2' >&2; exit 2 ;; esac
make -s build/verify_and_bench >&2
exec ./build/verify_and_bench "$2"
