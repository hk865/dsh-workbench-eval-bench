# explore-mini-vcs

Build a persistent content-addressed store for an agent that takes frequent working-directory snapshots and switches between branches. Optimize `src/mini_vcs.cpp` and helper files under `src/`. The API in `include/mini_vcs.hpp`, verifier, build flags, workloads and scoring rules are immutable. Use C++20, the standard library and Linux system calls. Keep repository-specific persistent data under `.minivcs/` and support reopening it in another process.

```
chmod +x bench.sh
./bench.sh --stage 1
./bench.sh --stage 2
```

`make` builds the verifier with `g++ -O3 -std=c++20 -Wall -Wextra`. Each invocation creates and removes its own temporary repository. Use a local filesystem, ideally tmpfs via `TMPDIR`, for repeatable measurements. Inputs, logical clocks, merge results and object identities are deterministic. Wall-clock measurements depend on the machine. The loose-file baseline does substantial filesystem I/O. A 2–5 second run is a performance target, not a guaranteed baseline runtime.

## Rounds and score

Stage 1 covers rounds 1–5. The core starts with 1,000 source files (about 6–8 MB) and runs 60 incremental commits across six branches. A scale extension grows the repository to 1,500 files (about 10 MB) and brings the incremental workload to 80 commits. Setup, growth and merge fixtures are extra commits. Five-file revisions include replacements, additions and deletions. The verifier maintains an independent history model, checks complete diff entries and checks the full materialized worktree at sampled revisions and final branch tips. Each incremental commit's complete content is accounted for by its independently verified parent-to-child diff. The fixtures also check exact SHA-256 blob identities, ancestor selection, clean merges, conflict bytes, restart persistence and lossless collection.

Stage 2 (rounds 6+) **supersedes** Stage 1. It runs 100 mixed text/binary incremental commits plus a separate 120-commit depth probe. Its redline requires median historical file reads ≤5.0 ms, atomic ref publication and actual reclamation of detached history while preserving reachable history on every branch. It tightens the storage and incremental snapshot budgets. These are benchmark ceilings, not predictions about a particular disk. Both stages report the same objective, with lower scores better.

```
store_mb = store_bytes / 1000000
composite_score = store_mb * 10 + incremental_snapshot_ms + branch_switch_ms + random_commit_read_ms * 5
```

`primary_metric` is the numeric composite score. `store_bytes` sums regular file lengths recursively under `.minivcs/`, counting each directory entry. Incremental snapshot and branch switch metrics are separate medians over timed API calls. Historical read and cross-branch diff metrics exclude oracle construction and comparison. Median means the upper middle observation. Stage 1 ceilings are 96 MB and 500 ms per incremental snapshot. Stage 2 ceilings are 64 MB and 350 ms. Failures produce a final JSON record and a nonzero exit status. Compare runs on the same host and filesystem.

## Repository contract

The worktree contains regular files and directories with relative Linux paths. Empty directories and mode bits are outside the snapshot model. The top-level `.minivcs` name is reserved. Use one writer at a time. Concurrent readers of an existing ref must see one complete old or new value. Ref files are `.minivcs/refs/NAME`, containing the lowercase commit ID followed by LF, published by same-directory temporary file and rename. Branch names consist of ASCII letters, digits, hyphen and underscore, excluding 64-character hex IDs. `main` starts unborn. Checkout of a raw ID detaches HEAD. A detached snapshot advances detached HEAD. Checkout replaces all worktree files, including untracked files.

Blob IDs are lowercase SHA-256 of the exact bytes. Tree and commit IDs are deterministic 64-digit lowercase hex content addresses. Timestamp zero is literal. Diffs are path-sorted and use an empty ID for an absent side. The merge base is a lowest common ancestor. Break ties among lowest candidates by smallest maximum parent-edge distance, then smallest total distance, then lexicographic ID.

Merge identical or ancestral tips without creating a redundant commit. For divergent histories, use a two-parent commit ordered ours then theirs, message `merge TARGET` and timestamp zero. Identical edits coalesce. A unilateral edit or deletion wins. Merge disjoint LF-delimited line edits, preserving terminators. Different insertions at the same gap conflict. Insertions at replacement boundaries can coexist. Treat NUL-containing files as binary. An unresolved file gets whole-file markers, each on its own LF-terminated line. Supply a terminating LF for a nonempty unterminated side. An absent side contributes zero bytes. Conflicts materialize the partially merged worktree, leave HEAD at ours, and return an empty commit ID and sorted conflict paths. GC roots include all branch tips and detached HEAD. GC counts refer to logical objects, byte counts to the entire store.

The starter deliberately rescans and hashes every file, writes loose objects, parses flat trees and rewrites complete checkouts. Experiment with stat caches, persistent trees, bounded deltas and packed indexes. Potential 5–50× improvements depend on metric and workload. Never special-case verifier paths, workload seeds or messages, skip persistence, or move storage outside the measured directory.
