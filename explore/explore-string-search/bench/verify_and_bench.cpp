#include "search_engine.hpp"

#include <algorithm>
#include <array>
#include <chrono>
#include <cstdint>
#include <exception>
#include <fstream>
#include <iomanip>
#include <iostream>
#include <limits>
#include <stdexcept>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

namespace {
using Kind = QueryKind;
using View = std::string_view;
using Hits = std::vector<SearchHit>;
using Clock = std::chrono::steady_clock;
using namespace std::string_literals;

struct SplitMix64 {
    std::uint64_t state;
    std::uint64_t next() {
        auto z = (state += UINT64_C(0x9e3779b97f4a7c15));
        z = (z ^ (z >> 30)) * UINT64_C(0xbf58476d1ce4e5b9);
        z = (z ^ (z >> 27)) * UINT64_C(0x94d049bb133111eb);
        return z ^ (z >> 31);
    }
    unsigned pick(unsigned n) { return static_cast<unsigned>(next() % n); }
};

std::string symbol(unsigned id) {
    static constexpr const char* roots[] = {"Worktree", "Token", "Buffer", "Kernel", "Source", "Frame", "Graph", "Device", "Range", "Stream", "Syntax", "Cache"};
    static constexpr const char* roles[] = {"Manager", "Resolver", "Cursor", "Registry", "Visitor", "Observer", "Builder", "Adapter"};
    static constexpr const char* verbs[] = {"merge", "load", "visit", "emit", "parse", "trace", "flush", "bind"};
    static constexpr const char* nouns[] = {"symbol_table", "tree_node", "kernel_state", "text_range", "cache_entry", "token_stream"};
    SplitMix64 r{UINT64_C(0xa58e12d) + id};
    std::string s;
    if (id == 0) s = "WorktreeManager";
    else if (id % 3 == 1) { s = verbs[r.pick(8)]; s += '_'; s += nouns[r.pick(6)]; }
    else { s = roots[r.pick(12)]; s += roles[r.pick(8)]; }
    return s + '_' + std::to_string(id) + 'Z';
}

Document make_document(unsigned file) {
    static constexpr const char* extensions[] = {".cpp", ".ts", ".py", ".cu"};
    static constexpr const char* notes[] = {
        "Validate the source range before resolving the cached location. café",
        "Preserve stable ordering when workers publish adjacent chunks. 東京",
        "Translate the incoming cursor into the local indexing domain. Δelta",
        "Reuse the previous result while traversing an unchanged region. naïve"
    };
    const bool interface = file >= 1500;
    const unsigned lang = file % 4;
    Document d{"src/pkg_" + std::to_string(file % 37) + "/unit_" + std::to_string(file) + (interface ? ".hpp" : extensions[lang]), {}};
    const bool python = !interface && lang == 2;
    d.content = python ? "# Generated module · UTF-8\n\n" : "// Generated module · UTF-8\n\n";
    SplitMix64 r{UINT64_C(0x45b31) + file};
    for (unsigned j = 0; j < 20; ++j) {
        const auto name = symbol(20 * file + j);
        const auto offset = std::to_string(1 + r.pick(8191));
        d.content += python ? "# " : "// ";
        d.content += notes[r.pick(4)];
        d.content += '\n';
        if (interface) {
            d.content += "[[nodiscard]] unsigned " + name + "(unsigned cursor, unsigned capacity) noexcept;\n\n";
        } else if (python) {
            d.content += "def " + name + "(cursor: int, capacity: int) -> int:\n    local_offset = cursor + " + offset + "\n    if local_offset < capacity:\n        return local_offset\n    return capacity\n\n";
        } else if (lang == 1) {
            d.content += "export function " + name + "(cursor: number, capacity: number): number {\n  const localOffset = cursor + " + offset + ";\n  return localOffset < capacity ? localOffset : capacity;\n}\n\n";
        } else {
            d.content += lang == 3 ? "__device__ unsigned " : "static unsigned ";
            d.content += name + "(unsigned cursor, unsigned capacity) {\n  const unsigned local_offset = cursor + " + offset + "u;\n  return local_offset < capacity ? local_offset : capacity;\n}\n\n";
        }
    }
    return d;
}

std::string lower_ascii(std::string s) {
    for (char& c : s) if (c >= 'A' && c <= 'Z') c = static_cast<char>(c - 'A' + 'a');
    return s;
}

std::string upper_ascii(std::string s) {
    for (char& c : s) if (c >= 'a' && c <= 'z') c = static_cast<char>(c - 'a' + 'A');
    return s;
}

bool token_byte(unsigned char c) {
    return c > 127 || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_';
}

// Cache only the literal ASCII fold and the coordinate conversion for the
// oracle. Every reference search still examines each reference document.
struct RefDoc {
    Document doc;
    std::string lower;
    std::vector<std::size_t> lines{0};
    explicit RefDoc(const Document& d) : doc(d), lower(lower_ascii(d.content)) {
        for (std::size_t i = 0; i < d.content.size(); ++i) if (d.content[i] == '\n') lines.push_back(i + 1);
    }
    void emit(Hits& out, std::size_t pos, int score) const {
        auto end = std::upper_bound(lines.begin(), lines.end(), pos);
        out.push_back({doc.path, static_cast<std::uint32_t>(end - lines.begin()),
                       static_cast<std::uint32_t>(pos - *(end - 1) + 1), static_cast<double>(score)});
    }
};

bool ranked(const SearchHit& a, const SearchHit& b) {
    if (a.score != b.score) return a.score > b.score;
    if (a.path != b.path) return a.path < b.path;
    if (a.line != b.line) return a.line < b.line;
    return a.column < b.column;
}

std::vector<View> scalars(View s) {
    std::vector<View> parts;
    for (std::size_t i = 0; i < s.size();) {
        const auto start = i++;
        while (i < s.size() && (static_cast<unsigned char>(s[i]) & 0xc0U) == 0x80U) ++i;
        parts.push_back(s.substr(start, i - start));
    }
    return parts;
}

Hits oracle(const std::vector<RefDoc>& docs, const SearchQuery& q) {
    Hits out;
    if (q.pattern.empty() || !q.limit || q.pattern.find('\n') != std::string::npos) return out;
    const auto needle = (q.kind == Kind::ExactSubstring || q.kind == Kind::Prefix) ? q.pattern : lower_ascii(q.pattern);
    const auto parts = scalars(needle);
    for (const auto& d : docs) {
        if (q.kind == Kind::FuzzySubsequence) {
            const View body = d.lower;
            for (std::size_t p = 0; p < body.size();) {
                if (!token_byte(body[p])) { ++p; continue; }
                const auto start = p;
                while (p < body.size() && token_byte(body[p])) ++p;
                const auto word = body.substr(start, p - start);
                if (word.size() < needle.size()) continue;
                auto remainder = word;
                bool matched = true;
                for (auto part : parts) {
                    const auto at = remainder.find(part);
                    if (at == View::npos) { matched = false; break; }
                    remainder.remove_prefix(at + part.size());
                }
                if (matched) d.emit(out, start, word == needle ? 3 : word.starts_with(needle) ? 2 : 1);
            }
        } else {
            const View body = q.kind == Kind::CaseInsensitiveSubstring ? d.lower : d.doc.content;
            for (auto at = body.find(needle); at != View::npos; at = body.find(needle, at + 1)) {
                if (q.kind == Kind::Prefix) {
                    if (at && token_byte(body[at - 1])) continue;
                    if (!std::all_of(needle.begin(), needle.end(), token_byte)) continue;
                }
                d.emit(out, at, 1);
            }
        }
    }
    const auto keep = std::min<std::size_t>(out.size(), q.limit);
    std::partial_sort(out.begin(), out.begin() + keep, out.end(), ranked);
    out.resize(keep);
    return out;
}

bool same(const Hits& got, const Hits& expected) {
    return got.size() == expected.size() && std::equal(got.begin(), got.end(), expected.begin(), [](const auto& a, const auto& b) {
        return a.path == b.path && a.line == b.line && a.column == b.column && a.score == b.score;
    });
}

bool fixture(int stage) {
    SearchEngine e;
    std::vector<Document> docs{{"z", "éé 🙂🚀\n\nW_K_M WorktreeManager WKM wkmExtra\n"},
                               {"a", "aaaa βα αβ HéLLo héllo\r\n9name _name name name2\na\0b"s}, {"empty", ""}};
    std::vector<RefDoc> refs;
    for (const auto& d : docs) refs.emplace_back(d);
    e.build(docs);
    docs.clear();
    const std::array<Kind, 4> kinds{Kind::ExactSubstring, Kind::Prefix, Kind::CaseInsensitiveSubstring, Kind::FuzzySubsequence};
    const std::vector<std::string> patterns{"aa", "é", "É", "🙂", "🙂🚀", "αβ", "HELLO", "HéL", "_", "9", "name", "e ", "wkm", "a", "\r", "\n", "", "\0"s, "a\0b"s, "é🚀"};
    for (auto k : kinds) {
        if (k == Kind::FuzzySubsequence && stage == 1) continue;
        for (const auto& p : patterns) for (auto limit : {0U, 1U, 3U, 99U}) {
            SearchQuery q{k, p, limit};
            if (!same(e.search(q), oracle(refs, q))) return false;
        }
    }
    if (stage == 2) {
        e.remove_document("absent");
        e.upsert_document({"a", "\n新W_KM\n"});
        refs[1] = RefDoc({"a", "\n新W_KM\n"});
        for (auto k : kinds) for (const auto& p : {"aaaa", "wkm", "新W", "新m", "héllo"}) {
            SearchQuery q{k, p, 99};
            if (!same(e.search(q), oracle(refs, q))) return false;
        }
    }
    e.build({});
    return e.search({Kind::ExactSubstring, "W"}).empty();
}

struct Case { SearchQuery query; Hits expected; bool timed; };
struct Mutation { Document doc; bool erase; std::vector<Case> probes; std::size_t raw_after; };

std::vector<Case> query_cases(const std::vector<RefDoc>& refs, int stage) {
    SplitMix64 r{UINT64_C(0x770ac)};
    std::vector<Case> cases;
    for (unsigned i = 0; i < 300; ++i) {
        const auto name = symbol(r.pick(40000));
        SearchQuery q{Kind::ExactSubstring, name, 1 + r.pick(32)};
        switch (i % 10) {
        case 0: q.pattern = name.substr(name.find('_')); break;
        case 1: q.pattern = name + "("; break;
        case 2: q.pattern = "missing_" + name; break;
        case 3: q.kind = Kind::CaseInsensitiveSubstring; q.pattern = upper_ascii(name); break;
        case 4: q.kind = Kind::CaseInsensitiveSubstring; q.pattern = upper_ascii(name.substr(2)); break;
        case 5: case 6: case 7:
            q.kind = Kind::Prefix; q.pattern.resize(4 + r.pick(static_cast<unsigned>(name.size() - 3))); break;
        case 8: q.pattern = name.substr(2, 7); break;
        default: break;
        }
        cases.push_back({q, oracle(refs, q), stage == 1 || i < 270});
    }
    if (stage == 2) {
        static constexpr const char* common[] = {"wkm", "tkn", "s_t", "Δlt", "京", "é", "xqz", "wk_m"};
        for (unsigned i = 0; i < 30; ++i) {
            auto s = symbol(r.pick(40000));
            std::string p;
            if (i < 8) p = common[i];
            else for (std::size_t j = 0; j < s.size(); j += 2 + r.pick(3)) p += s[j];
            SearchQuery q{Kind::FuzzySubsequence, p, 1 + r.pick(24)};
            cases.push_back({q, oracle(refs, q), true});
        }
    }
    for (auto n = cases.size(); n > 1; --n) std::swap(cases[n - 1], cases[r.pick(static_cast<unsigned>(n))]);
    return cases;
}

std::vector<Mutation> mutation_cases(std::vector<RefDoc>& refs, const std::vector<Document>& docs, std::size_t raw) {
    std::vector<Mutation> steps;
    for (unsigned g = 0; g < 10; ++g) {
        const unsigned id = 17 + 149 * g;
        const auto old = symbol(20 * id);
        const auto fresh = "ΩPatchSymbol" + std::to_string(g) + 'Z';
        const auto added = "東京NewBinding" + std::to_string(g) + 'Z';
        Document changed = docs[id];
        changed.content.replace(changed.content.find(old), old.size(), fresh);
        Document extra{"generated/new_" + std::to_string(g) + ".ts", "// 新規\nexport const " + added + " = 1;\n"};
        auto step = [&](const Document& d, bool erase, const std::string& a, const std::string& b) {
            auto it = std::find_if(refs.begin(), refs.end(), [&](const auto& x) { return x.doc.path == d.path; });
            if (it != refs.end()) raw -= it->doc.content.size();
            if (erase) {
                if (it == refs.end()) throw std::logic_error("missing mutation target");
                refs.erase(it);
            } else {
                raw += d.content.size();
                if (it == refs.end()) refs.emplace_back(d); else *it = RefDoc(d);
            }
            Mutation m{{d.path, erase ? std::string{} : d.content}, erase, {}, raw};
            auto probe = [&](Kind k, std::string p) {
                SearchQuery q{k, std::move(p), 128};
                m.probes.push_back({q, oracle(refs, q), false});
            };
            probe(Kind::ExactSubstring, a);
            probe(Kind::ExactSubstring, b);
            probe(Kind::Prefix, b);
            probe(Kind::CaseInsensitiveSubstring, upper_ascii(a));
            if (g == 0) { probe(Kind::FuzzySubsequence, "ΩPS0Z"); probe(Kind::FuzzySubsequence, "京NB0Z"); }
            steps.push_back(std::move(m));
        };
        step(changed, false, old, fresh);
        step(changed, true, fresh, old);
        step(docs[id], false, fresh, old);
        step(extra, false, old, added);
        step(extra, true, added, old);
    }
    return steps;
}

std::size_t rss_kib() {
    std::ifstream in("/proc/self/status");
    for (std::string line; std::getline(in, line);) {
        if (line.starts_with("VmRSS:")) return std::stoull(line.substr(6));
    }
    throw std::runtime_error("VmRSS unavailable");
}

double elapsed_us(Clock::time_point start, Clock::time_point end) {
    return std::chrono::duration<double, std::micro>(end - start).count();
}

struct Report {
    int stage = 0;
    bool finished = false, edges = false, queries = false, updates = false, estimate = false;
    std::size_t rss = 0, corpus_bytes = 0, timed = 0, mutations = 0;
    double p99 = 0, p50 = 0, build = 0, update = 0, memory = 0;
    bool update_ok() const { return stage == 1 || update <= 2.0; }
    bool memory_ok() const { return stage == 1 || memory <= 1500.0; }
    bool passed() const { return finished && edges && queries && updates && estimate && update_ok() && memory_ok(); }
    void print() const {
        std::cout << std::boolalpha << std::setprecision(std::numeric_limits<double>::max_digits10)
                  << "{\"task\":\"explore-string-search\",\"stage\":" << stage
                  << ",\"passed_redline\":" << passed() << ",\"primary_metric\":" << p99
                  << ",\"direction\":\"minimize\",\"metrics\":{\"query_p99_us\":" << p99
                  << ",\"query_p50_us\":" << p50 << ",\"build_ms\":" << build
                  << ",\"incremental_update_ms\":" << update << ",\"index_bytes_per_kb\":" << memory
                  << ",\"rss_delta_kb\":" << rss << "},\"checks\":{\"completed\":" << finished
                  << ",\"edge_cases\":" << edges << ",\"query_parity\":" << queries
                  << ",\"mutation_parity\":" << updates << ",\"nonzero_estimate\":" << estimate
                  << ",\"memory_redline\":" << memory_ok() << ",\"update_redline\":" << update_ok()
                  << ",\"corpus_bytes\":" << corpus_bytes << ",\"timed_queries\":" << timed
                  << ",\"mutations\":" << mutations << "}}\n";
    }
};

void run(Report& report) {
    report.edges = fixture(report.stage);
    std::vector<Document> docs;
    std::vector<RefDoc> refs;
    docs.reserve(2000);
    refs.reserve(2001);
    for (unsigned i = 0; i < 2000; ++i) {
        docs.push_back(make_document(i));
        refs.emplace_back(docs.back());
        report.corpus_bytes += docs.back().content.size();
    }
    auto cases = query_cases(refs, report.stage);
    std::vector<Mutation> steps;
    if (report.stage == 2) steps = mutation_cases(refs, docs, report.corpus_bytes);
    const auto base = rss_kib();
    SearchEngine engine;
    const auto build_start = Clock::now();
    engine.build(docs);
    report.build = elapsed_us(build_start, Clock::now()) / 1000;
    report.estimate = true;
    auto sample = [&](std::size_t raw) {
        const auto owned = engine.estimated_memory_bytes();
        report.estimate = report.estimate && owned >= sizeof(engine);
        const auto rss = rss_kib();
        const auto delta = rss > base ? rss - base : 0;
        report.rss = std::max(report.rss, delta);
        const double charged = std::max(static_cast<double>(owned), 1024.0 * delta);
        report.memory = std::max(report.memory, charged * 1024.0 / raw);
    };
    sample(report.corpus_bytes);
    report.queries = true;
    std::vector<double> durations;
    durations.reserve(300);
    for (const auto& c : cases) {
        const auto start = Clock::now();
        const auto got = engine.search(c.query);
        const auto stop = Clock::now();
        if (c.timed) durations.push_back(elapsed_us(start, stop));
        if (!same(got, c.expected)) {
            if (report.queries) std::cerr << "Query mismatch for " << c.query.pattern << '\n';
            report.queries = false;
        }
    }
    report.timed = durations.size();
    if (report.timed != 300) throw std::logic_error("timed query count");
    std::sort(durations.begin(), durations.end());
    report.p50 = durations[149];
    report.p99 = durations[296];
    sample(report.corpus_bytes);
    report.updates = true;
    for (const auto& m : steps) {
        const auto start = Clock::now();
        if (m.erase) engine.remove_document(m.doc.path); else engine.upsert_document(m.doc);
        const auto stop = Clock::now();
        report.update = std::max(report.update, elapsed_us(start, stop) / 1000);
        ++report.mutations;
        for (const auto& c : m.probes) {
            if (!same(engine.search(c.query), c.expected)) {
                if (report.updates) std::cerr << "Mutation mismatch for " << m.doc.path << " / " << c.query.pattern << '\n';
                report.updates = false;
            }
        }
        sample(m.raw_after);
    }
    report.finished = report.stage == 1 || report.mutations == 50;
}
} // namespace

int main(int argc, char** argv) {
    Report r;
    try {
        if (argc != 3 || View(argv[1]) != "--stage" || (View(argv[2]) != "1" && View(argv[2]) != "2"))
            throw std::invalid_argument("usage: verify_and_bench --stage 1|2");
        r.stage = argv[2][0] - '0';
        run(r);
    } catch (const std::exception& e) {
        std::cerr << e.what() << '\n';
    }
    r.print();
    return r.passed() ? 0 : 1;
}
