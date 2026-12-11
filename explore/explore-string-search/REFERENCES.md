# 研究与工程参考资料

## 文本扫描与预过滤

- **ripgrep / memchr**：展示了字面量预过滤、候选验证与内存访问成本的工程权衡。`memchr` 使用 SIMD 预过滤与 Two-Way 查找；AVX2 packed-pair 过滤器挑选两个字节在候选对齐位置并行比对，优先选取稀有字节可显著降低需要完整校验的候选数。需分别评测短模式串、重复文本、缓冲区尾部读取与 ASCII 大小写折叠。[ripgrep](https://github.com/BurntSushi/ripgrep) · [memchr](https://github.com/BurntSushi/memchr)
- **Two-Way 与 Horspool**：Crochemore–Perrin Two-Way 算法保证线性最坏时间界；Boyer–Moore–Horspool 借助小跳转表在失配时实现长距离跳跃，但短标识符片段与长字面量的跳转收益差异很大。[Two-Way 字符串匹配](https://doi.org/10.1145/116825.116845) · [Horspool 论文](https://doi.org/10.1002/spe.4380100608)

## 代码倒排索引

- **Trigram 与位置索引**：Russ Cox 阐明了 trigram 索引如何将代码检索收敛到少量候选文件；Zoekt 进一步引入位置 trigram 索引。文件级倒排表可整文件剪枝，位置信息还能在回查文本前约束相对偏移。差分变长整数（delta varint）适合压缩有序小间距位置列表；Roaring bitmap 针对稠密与稀疏文档 ID 集合做了容器自适应，但需注意不同编码的解码开销。[Cox 论 trigram 索引](https://swtch.com/~rsc/regexp/regexp4.html) · [Zoekt](https://github.com/sourcegraph/zoekt) · [Roaring](https://roaringbitmap.org/)

## 符号模糊匹配

- **nucleo / fzf**：展示了有序子序列匹配、快速剪枝与打分对齐的常见实践。字符存在位掩码（bitmask）可极低成本拒绝缺少字符的候选，但字符顺序与重数仍需核验。注意本基准采用头文件定义的三级确定性打分与平局打破规则。[nucleo](https://github.com/helix-editor/nucleo) · [fzf](https://github.com/junegunn/fzf) · [fzf 匹配算法源码](https://github.com/junegunn/fzf/blob/master/src/algo/algo.go)

## 紧凑与可变数据结构

- **后缀数组（SA + LCP）与 FST**：后缀数组擅长静态文本任意子串查找，LCP 数组记录相邻后缀最长公共前缀，但在文件边界坐标与动态修改时维护成本高；FST（有限状态转换器）能高度压缩有序词典，仍需额外表示出现位置。[后缀数组论文](https://doi.org/10.1137/0222058) · [BurntSushi/fst](https://github.com/BurntSushi/fst)
- **LSM 增量分层结构**：将小规模文档变更写入覆盖在不可变基段之上的增量层（delta），用墓碑（tombstone）标记删除，可使前台更新达到亚毫秒级；查询需合并当前一致视图，并关注压缩期间双份副本对峰值内存的影响。[LSM-Tree 论文](https://doi.org/10.1007/s002360050048)

## 常见方案定性权衡

下表内存倍数含引擎自持源码文本，实际系数受语料冗余度、位置位宽与分配器开销影响：

| 方案 | 查询 P99 决定因素 | 构建耗时 | 增量更新 | 内存倍数驱动因素 |
|---|---|---|---|---|
| 字面量扫描（可配 SIMD） | 扫描字节数与候选命中率 | 拷贝文本 | 替换单文件 | 约 1× 原文 + 少量元数据 |
| 位置 Trigram 索引 | 倒排交集规模与回查验证 | 提取、排序并编码位置 | 局部更新倒排或替换段 | 1× 原文 + 编码位置表与词典 |
| 后缀数组 + LCP | 区间定位、枚举与排序 | 全局后缀排序与 LCP 构建 | 全局重建易成瓶颈 | 双 32 位数组含原文约 9× |
| FST 词典索引 | 前缀遍历与出现列表解码 | 词项排序与自动机构建 | 通常重建单个段 | 1× 原文 + 自动机与出现列表 |
| 不可变基段 + Delta 层 | 跨版本合并当前命中 | 基段索引构建 | 轻量前台写入、延后合并 | 基段倍数 + 活跃 Delta 与合并重叠 |
