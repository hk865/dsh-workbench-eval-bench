#pragma once

#include <cstddef>
#include <cstdint>
#include <memory>
#include <string>
#include <vector>

enum class QueryKind { ExactSubstring, CaseInsensitiveSubstring, Prefix, FuzzySubsequence };
struct Document { std::string path; std::string content; };
struct SearchHit { std::string path; std::uint32_t line; std::uint32_t column; double score; };
struct SearchQuery { QueryKind kind; std::string pattern; std::uint32_t limit = 20; };

// Calls are sequential. build replaces all state. Build input paths are unique.
// Upsert replaces by path or inserts. Removing an absent path is a no-op.
// The engine owns its data after each call. Caller inputs may be destroyed.
// Paths are nonempty byte strings ordered by std::string operator<.
// Content and patterns are well-formed UTF-8. LF alone separates lines.
// Line numbers and BYTE columns are one-based and fit in uint32_t.
// An empty pattern, any pattern containing LF, or limit zero yields no hits.
// Exact and folded substring searches return every occurrence, including overlaps.
// Folding maps only ASCII A-Z to a-z. All other scalars compare literally.
// An identifier is a maximal run of ASCII letters, digits, underscore or any
// non-ASCII scalar. Digits may start identifiers. Prefix matches at the start
// of an identifier and must fit entirely inside it. Prefix is case-sensitive.
// All three literal modes score 1. Fuzzy matches once per identifier at its
// starting column if the folded pattern is an ordered (possibly noncontiguous)
// subsequence of its folded Unicode scalars. Score 3 for folded equality, 2
// for a proper folded prefix, otherwise 1. There is no Unicode normalization.
// Return the first limit hits ordered by descending score, ascending path,
// ascending line, ascending column. Each matching location occurs only once.
class SearchEngine {
public:
    SearchEngine();
    ~SearchEngine();
    SearchEngine(const SearchEngine&) = delete;
    SearchEngine& operator=(const SearchEngine&) = delete;
    void build(const std::vector<Document>& docs);
    void upsert_document(const Document& doc);
    void remove_document(const std::string& path);
    std::vector<SearchHit> search(const SearchQuery& q) const;
    // Account for engine object, owned allocations and reserved capacity,
    // including caches. Exclude caller inputs, returned hits and call-local
    // scratch released before return. Allocator bookkeeping may be omitted.
    std::size_t estimated_memory_bytes() const;
private:
    struct Impl;
    std::unique_ptr<Impl> impl_;
};
