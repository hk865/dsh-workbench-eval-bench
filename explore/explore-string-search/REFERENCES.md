# Research and engineering background

## Scanning

Ripgrep illustrates practical decisions around literal prefilters, verification, and the cost of touching input. The `memchr` crate documents substring algorithms that include SIMD prefilters and Two-Way search. An AVX2 packed-pair filter compares two selected needle bytes across candidate alignments. Choosing rare bytes can reduce the number of candidates requiring full verification. Short needles, repetitive input, reads near buffer ends and ASCII folding deserve separate measurements. [ripgrep](https://github.com/BurntSushi/ripgrep) · [memchr](https://github.com/BurntSushi/memchr)

Crochemore–Perrin Two-Way search gives a linear worst-case bound. Boyer–Moore–Horspool uses a small shift table and benefits when mismatches permit long skips. A short identifier fragment can give very different skip distances from a long literal. [Two-Way string matching](https://doi.org/10.1145/116825.116845) · [Horspool's paper](https://doi.org/10.1002/spe.4380100608)

## Code indexes

Russ Cox explains how a trigram index narrows a code search to candidate files. Zoekt illustrates positional trigram indexing for source code. File postings can rule out entire documents. Positions can also constrain relative offsets before a candidate is checked against the text. Delta-coded varints exploit sorted positions with small gaps. Roaring containers offer a different tradeoff for dense and sparse sets of integer IDs. These representations have different decode costs and do not all provide positions automatically. [Cox on trigram indexing](https://swtch.com/~rsc/regexp/regexp4.html) · [Zoekt](https://github.com/sourcegraph/zoekt) · [Roaring](https://roaringbitmap.org/)

## Symbol matching

Nucleo and fzf illustrate ordered subsequence matching, fast rejection and more expensive alignment scoring. Fzf describes a modified Smith–Waterman approach. A character-presence bitmask can cheaply reject a missing character, but order and multiplicity still require verification. Editor-oriented scoring functions are useful background. The benchmark has its own exact three-level score and deterministic tie breaks. [nucleo](https://github.com/helix-editor/nucleo) · [fzf](https://github.com/junegunn/fzf) · [fzf matching algorithms](https://github.com/junegunn/fzf/blob/master/src/algo/algo.go)

## Compact and mutable structures

A suffix array supports substring lookup over static text. An LCP array stores common-prefix lengths between adjacent suffixes. Construction, coordinates at file boundaries and modifications to a concatenated corpus all affect the design. A finite-state transducer can compact a sorted dictionary of terms with shared structure. Occurrence locations still need a representation. [Suffix arrays](https://doi.org/10.1137/0222058) · [BurntSushi/fst](https://github.com/BurntSushi/fst)

An LSM-style design can direct small mutations to a delta over immutable segments, with deletions represented by tombstones. That can put sub-millisecond foreground updates within reach. Queries must observe a consistent current version. Background compaction consumes bandwidth and may temporarily retain multiple copies. [The log-structured merge-tree](https://doi.org/10.1007/s002360050048)

## Expected tradeoffs

These are qualitative comparisons. Memory includes owned source text. Actual multipliers depend on corpus redundancy, position widths and allocator overhead.

| Approach | Query P99 driver | Build time | Incremental update | Memory multiplier driver |
|---|---|---|---|---|
| Literal scan, possibly SIMD | Bytes scanned and candidate rate | Copy text | Replace one file | Around 1× plus metadata |
| Positional trigrams | Posting intersections and verification | Extract, sort and encode positions | Edit postings or replace segments | 1× plus encoded occurrences and dictionary |
| Suffix array with LCP | Locate a range, enumerate hits and rank | Global suffix ordering and LCP construction | Global rebuild can dominate | With two 32-bit entries per byte, about 9× including text |
| FST term dictionary | Prefix traversal and occurrence decoding | Sort terms and construct automaton | Commonly rebuild a segment | 1× plus automaton and occurrence lists |
| Immutable base plus delta | Merge current hits across versions | Base index construction | Small foreground writes, later compaction | Base multiplier plus live delta and compaction overlap |
