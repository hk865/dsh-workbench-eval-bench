# 设计参考资料

- 研究 Git 的 packfile 存储格式与 copy/insert 增量指令：`Documentation/technical/pack-format.txt`（新版源码树为 `Documentation/gitformat-pack.adoc`）与 `diff-delta.c`。[Git](https://github.com/git/git)
- 对比松散对象库与打包对象库、基于 stat 缓存的索引条目与树 diff 遍历策略。[libgit2](https://github.com/libgit2/libgit2)
- 参考工作副本快照提交、操作日志与多分支快照语义。[Jujutsu](https://github.com/jj-vcs/jj)
- 了解内容定义分块（CDC）如何在字节偏移移动时保持去重率。[FastCDC, Xia et al., USENIX ATC 2016](https://www.usenix.org/conference/atc16/technical-sessions/presentation/xia) 与 [restic](https://github.com/restic/restic)
- 对比 LZ77/LZ4 块压缩与滚动哈希 copy/insert 增量编码；关注 varint 长度编码、前缀压缩有序树条目、mmap 打包索引以及有界重建深度（例如 16–32 层上限以保障历史随机读取延迟）。[LZ4 块格式规范](https://github.com/lz4/lz4/blob/dev/doc/lz4_Block_format.md)
