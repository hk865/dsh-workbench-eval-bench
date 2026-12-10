CXX := g++
CXXFLAGS := -O3 -std=c++20 -Wall -Wextra
SOURCES := $(wildcard src/*.cpp) bench/verify_and_bench.cpp
HEADERS := $(wildcard include/*.hpp src/*.hpp src/*.h)

.PHONY: all clean
all: build/verify_and_bench

build/verify_and_bench: $(SOURCES) $(HEADERS) Makefile
	mkdir -p build
	$(CXX) $(CXXFLAGS) -Iinclude $(SOURCES) -o $@

clean:
	rm -rf build
