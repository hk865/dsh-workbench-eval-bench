#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "$0")/.."
cpu_only=0
case "${1:-}" in --cpu-only) cpu_only=1; shift ;; esac
if (( $# )); then echo 'Usage: reconstruct-explore.sh [--cpu-only]' >&2; exit 2; fi
required=(g++ make node npm)
repos=(explore-string-search explore-cuda-operator explore-mini-vcs)
if (( !cpu_only )); then required+=(nvcc); fi
for tool in "${required[@]}"; do command -v "$tool" >/dev/null || { echo "Missing tool: $tool" >&2; exit 1; }; done
for repo in "${repos[@]}"; do
  for path in README.md REFERENCES.md bench.sh Makefile src bench include; do
    [[ -e "explore/$repo/$path" ]] || { echo "Missing explore/$repo/$path" >&2; exit 1; }
  done
done
npm run build
rows=()
for repo in "${repos[@]}"; do
  if [[ $repo == explore-cuda-operator && $cpu_only == 1 ]]; then rows+=("$(printf '%-18s %16s %16s' "${repo#explore-}" 'skipped (CPU)' 'skipped (CPU)')"); continue; fi
  result=$(node dist/src/run-explore.js --task "$repo" --dry-run-baseline)
  row=$(node --input-type=module -e 'import {readFileSync} from "node:fs"; const {task,stage1,stage2}=JSON.parse(readFileSync(0,"utf8")); console.log([task.slice(8).padEnd(18),String(stage1.primary_metric).padStart(16),String(stage2.primary_metric).padStart(16)].join(" "));' <<< "$result")
  rows+=("$row")
done
if [[ -t 1 ]]; then printf '\033[32m'; fi
printf '%-18s %16s %16s\n' Task 'Stage 1' 'Stage 2'
printf '%s\n' "${rows[@]}"
if [[ -t 1 ]]; then printf '\033[0m'; fi
