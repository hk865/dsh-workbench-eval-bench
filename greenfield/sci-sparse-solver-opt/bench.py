#!/usr/bin/env python3
import argparse
import json
import os
import shutil
import subprocess
import tempfile

def find_compiler() -> str:
    for candidate in ("g++", "clang++"):
        path = shutil.which(candidate)
        if path:
            return path
    raise RuntimeError("No C++ compiler (g++ or clang++) found in PATH")

def compile_and_run(source: str, size: int) -> dict:
    compiler = find_compiler()
    with tempfile.TemporaryDirectory() as tmpdir:
        exe = os.path.join(tmpdir, "cg_bin")
        subprocess.run([compiler, "-std=c++17", "-O3", source, "-o", exe], check=True)
        proc = subprocess.run([exe, "--size", str(size)], check=True, capture_output=True, text=True)
        return json.loads(proc.stdout.strip())

def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--size", type=int, default=2000)
    args = parser.parse_args()
    root = os.path.dirname(os.path.abspath(__file__))
    baseline = compile_and_run(os.path.join(root, "baseline_cg.cpp"), args.size)
    solver = compile_and_run(os.path.join(root, "solver_cg.cpp"), args.size)
    speedup = baseline["elapsed_ms"] / max(solver["elapsed_ms"], 1e-6)
    print(json.dumps({"baseline": baseline, "solver": solver, "speedup": speedup}, indent=2))

if __name__ == "__main__":
    main()
