#include "search_engine.hpp"

#include <algorithm>
#include <array>
#include <iterator>
#include <string_view>
#include <utility>

namespace {
using View = std::string_view;

char fold(char c) {
    return c >= 'A' && c <= 'Z' ? static_cast<char>(c + ('a' - 'A')) : c;
}

bool identifier_byte(char c) {
    const auto b = static_cast<unsigned char>(c);
    return b >= 128 || (fold(c) >= 'a' && fold(c) <= 'z') ||
           (c >= '0' && c <= '9') || c == '_';
}

std::size_t scalar_width(char first) {
    const auto b = static_cast<unsigned char>(first);
    if (b < 128) return 1;
    if (b < 224) return 2;
    return b < 240 ? 3 : 4;
}

bool folded_prefix(View text, View folded) {
    return text.size() >= folded.size() &&
           std::equal(folded.begin(), folded.end(), text.begin(),
                      [](char a, char b) { return a == fold(b); });
}

int fuzzy_score(View token, View folded) {
    if (token.size() < folded.size()) return 0;
    if (folded_prefix(token, folded)) return token.size() == folded.size() ? 3 : 2;
    std::size_t j = 0;
    for (std::size_t i = 0; i < token.size();) {
        const auto width = scalar_width(token[i]);
        if (fold(token[i]) == folded[j] &&
            (width == 1 || token.substr(i, width) == folded.substr(j, width))) {
            j += width;
            if (j == folded.size()) return 1;
        }
        i += width;
    }
    return 0;
}

std::size_t find_folded(View text, View pattern, std::size_t start) {
    if (pattern.size() > text.size()) return View::npos;
    const auto last = text.size() - pattern.size();
    for (auto i = start; i <= last; ++i) {
        if (fold(text[i]) == pattern.front() && folded_prefix(text.substr(i), pattern)) return i;
    }
    return View::npos;
}

std::size_t string_allocation(const std::string& value) {
    // libstdc++ stores short strings inside the string object, already counted.
    const auto object = reinterpret_cast<std::uintptr_t>(&value);
    const auto data = reinterpret_cast<std::uintptr_t>(value.data());
    if (data >= object && data - object < sizeof(value)) return 0;
    return value.capacity() + 1;
}
} // namespace

struct SearchEngine::Impl {
    std::vector<Document> docs;
    auto locate(const std::string& path) {
        return std::lower_bound(docs.begin(), docs.end(), path,
                                [](const Document& d, const std::string& p) { return d.path < p; });
    }
};

SearchEngine::SearchEngine() : impl_(std::make_unique<Impl>()) {}
SearchEngine::~SearchEngine() = default;

void SearchEngine::build(const std::vector<Document>& docs) {
    auto sorted = docs;
    std::sort(sorted.begin(), sorted.end(), [](const auto& a, const auto& b) { return a.path < b.path; });
    impl_->docs.swap(sorted);
}

void SearchEngine::upsert_document(const Document& doc) {
    auto it = impl_->locate(doc.path);
    if (it != impl_->docs.end() && it->path == doc.path) {
        it->content = doc.content;
    } else {
        impl_->docs.insert(it, doc);
    }
}

void SearchEngine::remove_document(const std::string& path) {
    auto it = impl_->locate(path);
    if (it != impl_->docs.end() && it->path == path) impl_->docs.erase(it);
}

std::vector<SearchHit> SearchEngine::search(const SearchQuery& q) const {
    if (q.limit == 0 || q.pattern.empty() || q.pattern.find('\n') != std::string::npos) return {};
    if (q.kind == QueryKind::Prefix && !std::all_of(q.pattern.begin(), q.pattern.end(), identifier_byte)) return {};
    std::string folded = q.pattern;
    std::transform(folded.begin(), folded.end(), folded.begin(), fold);
    // Documents and occurrences already arrive in tie-break order. Only the
    // first K hits of any one score can contribute to the final answer.
    std::array<std::vector<SearchHit>, 4> buckets;
    for (const auto& doc : impl_->docs) {
        const View text = doc.content;
        std::size_t cursor = 0;
        std::uint32_t line = 1;
        auto record = [&](std::size_t pos, int score) {
            auto& bucket = buckets[score];
            if (bucket.size() == q.limit) return;
            line += static_cast<std::uint32_t>(std::count(text.begin() + cursor, text.begin() + pos, '\n'));
            cursor = pos;
            const auto newline = text.rfind('\n', pos);
            const auto column = pos - (newline == View::npos ? 0 : newline + 1) + 1;
            bucket.push_back({doc.path, line, static_cast<std::uint32_t>(column), static_cast<double>(score)});
        };
        if (q.kind == QueryKind::FuzzySubsequence) {
            for (std::size_t i = 0; i < text.size();) {
                if (!identifier_byte(text[i])) { ++i; continue; }
                const auto begin = i++;
                while (i < text.size() && identifier_byte(text[i])) ++i;
                const int score = fuzzy_score(text.substr(begin, i - begin), folded);
                if (score) record(begin, score);
            }
        } else {
            for (std::size_t i = 0; i < text.size();) {
                const auto pos = q.kind == QueryKind::CaseInsensitiveSubstring
                    ? find_folded(text, folded, i) : text.find(q.pattern, i);
                if (pos == View::npos) break;
                if (q.kind != QueryKind::Prefix || pos == 0 || !identifier_byte(text[pos - 1])) record(pos, 1);
                i = pos + 1;
            }
        }
    }
    std::vector<SearchHit> result;
    for (int score = 3; score >= 1; --score) {
        auto& bucket = buckets[score];
        const auto count = std::min(bucket.size(), static_cast<std::size_t>(q.limit) - result.size());
        result.insert(result.end(), std::make_move_iterator(bucket.begin()),
                      std::make_move_iterator(bucket.begin() + count));
    }
    return result;
}

std::size_t SearchEngine::estimated_memory_bytes() const {
    std::size_t bytes = sizeof(*this) + sizeof(Impl) + impl_->docs.capacity() * sizeof(Document);
    for (const auto& d : impl_->docs) bytes += string_allocation(d.path) + string_allocation(d.content);
    return bytes;
}
