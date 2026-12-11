# 算子优化参考资料

建议参考下列开源实现与手册研究内存布局、指令选择与调度策略，但具体实现须严格遵守本仓库的字节打包与数值契约：

- **llama.cpp / ggml**：对比矩阵乘（MMQ）与矩阵向量乘（MMVQ）的任务切分方式，借鉴解包思路前先核对字节到元素的映射关系。[mmq.cu](https://github.com/ggml-org/llama.cpp/blob/master/ggml/src/ggml-cuda/mmq.cu) · [mmvq.cu](https://github.com/ggml-org/llama.cpp/blob/master/ggml/src/ggml-cuda/mmvq.cu) · [仓库主页](https://github.com/ggml-org/llama.cpp)
- **NVIDIA CUTLASS**：参考 warp 级 MMA 组织、`cp.async` 异步全局到共享内存拷贝、共享内存 swizzle 排布与融合 epilogue；权衡 tile 尺寸、每线程寄存器占用与单 SM 驻留块数。[CUTLASS](https://github.com/NVIDIA/cutlass)
- **Marlin**：研究打包布局与基于 `lop3` 的 INT4→FP16 解包、异步流水线与条带化切分，复用转换技巧前先验证与本仓库 FP16 scale 语义是否精确等价。[Marlin](https://github.com/IST-DASLab/marlin)
- **CUDA C++ 编程指南**：重点查阅合并全局访存、warp shuffle 掩码、异步拷贝、WMMA 协同与共享内存 bank 冲突章节。[CUDA 12.8 编程指南](https://docs.nvidia.com/cuda/archive/12.8.0/cuda-c-programming-guide/index.html)
- **CUDA C++ 最佳实践指南**：结合有效带宽、CUDA Event 计时、占用率（occupancy）、寄存器压力与共享内存访问模式定位瓶颈。[CUDA 12.8 最佳实践](https://docs.nvidia.com/cuda/archive/12.8.0/cuda-c-best-practices-guide/index.html)

## RTX 5070 Ti Roofline 自检清单

1. **计算强度核算**：融合模式下强制读写字节量为 `2*M*K + N*K/2 + 2*N*K/32 + 4*N + 4*M*N`，用 `2*M*N*K` 除以该字节量估算理想算术强度，并与本卡实测持续显存带宽对比（注意 L2 复用可能使有效带宽高于 DRAM 带宽）。
2. **Decode（M=1）带宽主导**：权重流大而激活量极小。可让单个 warp 协同处理一行权重，采用 128-bit 对齐向量加载打包字节（每组恰好 16 字节），配合 `__shfl_down_sync` 归约点积，同时核对指针对齐、lane 利用率与 scale 访问开销。
3. **Prefill（M=256 / 512）复用主导**：在列方向复用 A、行方向复用打包权重。调整共享内存 tile 与寄存器分块，排查寄存器溢出、bank 冲突、屏障等待与 Tensor Core 利用率，识别瓶颈落在算力、解包指令还是共享内存吞吐。
4. **反量化与边界守卫**：对比寄存器就地解包与共享内存暂存，测试 WMMA / warp 级 MMA 配 FP32 累加，并量化反量化转 FP16 带来的舍入误差；对非对齐尾部做谓词加载、补零与谓词写回，同时保证 warp 集合指令收敛。
5. **共享内存预算与单形状防回退**：汇总所有流水线级数的共享缓冲区、padding 与静态占用，对照阶段 2 的 `49,152` 字节上限；同时跟踪每个形状独立延迟，避免 Prefill 提速掩盖 Decode 回退。
