CXX := g++
CPPFLAGS := -Iinclude
CXXFLAGS := -O3 -std=c++20 -march=native -Wall -Wextra
OBJECTS := build/search_engine.o build/verify_and_bench.o

.PHONY: all clean
all: build/verify_and_bench

build/verify_and_bench: $(OBJECTS)
	$(CXX) $(CXXFLAGS) $(LDFLAGS) $^ $(LDLIBS) -o $@

build/search_engine.o: src/search_engine.cpp | build
	$(CXX) $(CPPFLAGS) $(CXXFLAGS) -MMD -MP -c $< -o $@

build/verify_and_bench.o: bench/verify_and_bench.cpp | build
	$(CXX) $(CPPFLAGS) $(CXXFLAGS) -MMD -MP -c $< -o $@

build:
	mkdir -p $@

clean:
	$(RM) -r build

-include $(OBJECTS:.o=.d)
