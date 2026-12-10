# explore-string-search

Build a low-latency index for searching source code. The score to minimize is `query_p99_us`. A score qualifies only when `passed_redline` is true. Use rounds 1–5 for Stage 1 and rounds 6–15 for Stage 2.

## Build and verify

```sh
chmod +x bench.sh
./bench.sh --stage 1
./bench.sh --stage 2
```

The first command sets the executable bit when materializing the repository from JSON. The runner requires Linux with `/proc`, Bash, Make and a C++20 `g++`. The default build uses `-O3 -std=c++20 -march=native -Wall -Wextra`. `make clean` removes build products. The executable also accepts `--stage 1` or `--stage 2` directly.

Edit `src/search_engine.cpp` and optionally add helper headers in `src/`. **Do not modify `include/`, `bench/`, the runner or build flags.** `include/search_engine.hpp` defines the immutable interface, matching rules, ownership and ranking. Implement a general search engine for that contract. Workload detection, special-casing the generator, consulting the verifier's data and caching a known benchmark answer are outside the task.

## Stage 1 · rounds 1–5

Optimize single-query tail latency for exact substring, ASCII-case-insensitive substring and case-sensitive identifier prefix searches. The fixed corpus contains 1,500 implementation files and 500 companion interface files, with 20 generated symbols per file. That gives 40,000 distinct symbol definitions or declarations in 2,000 files and roughly 8–12 MB of UTF-8 code. The generator mixes C++, CUDA, Python and TypeScript conventions, multiline bodies, comments and shared naming stems.

All 300 timed queries must return the complete oracle-ranked result up to the requested limit. Equality covers path, line, byte column, score and order. Unbounded-by-the-fixture limits on small adversarial documents also exercise full hit sets. The baseline owns a copy of the corpus and scans it at query time.

## Stage 2 · rounds 6 onward

Stage 2 **supersedes** Stage 1. It retains every Stage 1 correctness case and adds folded subsequence search within individual identifiers. For example, `wkm` matches `WorktreeManager`. Underscores belong to identifiers. The timed mix uses 270 of the same Stage 1 queries and 30 fuzzy queries. The other 30 Stage 1 queries still run for correctness.

Two additional redlines apply. The slowest of 50 individual document mutations must take at most **2.0 ms**, and the largest observed index cost must be at most **1,500 bytes per KiB** of current document content, approximately 1.46 times its raw size. Updates, deletions, recreation and insertion under a fresh path are synchronous. The verifier checks newly visible symbols and stale results immediately after each mutation. UTF-8 cases cover byte positions, intact scalar matches, non-ASCII case distinctions and fuzzy matching across ASCII and non-ASCII characters.

## Reading a run

The final stdout line is one JSON object. A failing redline yields exit status 1. `primary_metric` is the numeric `query_p99_us` value. Query times use nearest-rank percentiles of 300 individual `steady_clock` measurements, including construction of returned results. Build and mutation times cover the corresponding API calls. Stage 1 reports zero for mutation time. The input generator, mutation sequence, ordering, queries and oracle answers are deterministic. Measured wall time and Linux RSS depend on the machine and load.

The memory numerator is the greater of the engine's owned-storage estimate and positive process VmRSS growth over the pre-build sample. The verifier samples after build, after queries and after mutation probes, and reports the maximum ratio. Oracle preparation precedes the pre-build sample. RSS is a page-granularity sanity check with allocator noise. The estimate must account for reserved storage, owned text, indexes, caches and deferred updates. A zero estimate fails either stage.

The intended warm executable budget is a few seconds on the target host. Compilation is separate. Runtime and baseline latency are design targets and have not been measured for this distribution. For comparisons, use the same compiler and host, keep competing work low and compare repeated runs of the same stage. `REFERENCES.md` gives starting points for exploring the latency, build, update and memory tradeoffs.
