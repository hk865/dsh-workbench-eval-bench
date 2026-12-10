NVCC ?= $(if $(wildcard /usr/local/cuda/bin/nvcc),/usr/local/cuda/bin/nvcc,nvcc)
CUDA_ARCH ?= sm_120
CUDA_ROOT ?= $(abspath $(dir $(shell command -v $(NVCC)))/..)
CXX ?= g++
BUILD := build
GPU_FLAGS := -O3 -std=c++17 -arch=$(CUDA_ARCH) -ccbin $(CXX) --default-stream legacy -Iinclude
CPU_FLAGS := -O3 -std=c++20 -march=native -pthread -fopenmp-simd -Wall -Wextra -Iinclude -isystem $(CUDA_ROOT)/include

.PHONY: all clean
all: $(BUILD)/verify_and_bench

$(BUILD):
	mkdir -p $@

$(BUILD)/operator.o: src/q4_gemm.cu include/q4_gemm.cuh Makefile | $(BUILD)
	$(NVCC) $(GPU_FLAGS) -c $< -o $@

$(BUILD)/seed.o: bench/seed.cu include/q4_gemm.cuh Makefile | $(BUILD)
	$(NVCC) $(GPU_FLAGS) -c $< -o $@

$(BUILD)/verifier.o: bench/verify_and_bench.cu include/q4_gemm.cuh Makefile | $(BUILD)
	$(CXX) $(CPU_FLAGS) -x c++ -c $< -o $@

$(BUILD)/verify_and_bench: $(BUILD)/verifier.o $(BUILD)/operator.o $(BUILD)/seed.o
	$(NVCC) -ccbin $(CXX) -arch=$(CUDA_ARCH) --cudart=shared -Xcompiler=-pthread -Xlinker=--wrap=cudaLaunchKernel $^ -o $@ -Xlinker=-rpath -Xlinker=$(CUDA_ROOT)/lib64

clean:
	$(RM) -r $(BUILD)
