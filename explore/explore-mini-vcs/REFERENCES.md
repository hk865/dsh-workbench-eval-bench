# Design reading

- Study Git's pack representation and copy/insert instructions in `Documentation/technical/pack-format.txt` (newer trees use `Documentation/gitformat-pack.adoc`) and `diff-delta.c`. [Git](https://github.com/git/git)
- Compare loose and packed object databases, stat-cached index entries and tree diff traversal. [libgit2](https://github.com/libgit2/libgit2)
- Explore working-copy commits, the operation log and multi-branch snapshot semantics. [Jujutsu](https://github.com/jj-vcs/jj)
- Investigate how content-defined boundaries preserve deduplication under shifted offsets. [FastCDC, Xia et al., USENIX ATC 2016](https://www.usenix.org/conference/atc16/technical-sessions/presentation/xia) and [restic](https://github.com/restic/restic)
- Compare LZ77/LZ4-style block compression with rolling-hash copy/insert deltas. Consider varint lengths, prefix-compressed sorted tree entries, an mmap pack index and bounded reconstruction depth (for example 16–32). [LZ4 block format](https://github.com/lz4/lz4/blob/dev/doc/lz4_Block_format.md)
