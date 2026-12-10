#pragma once
#include <cstddef>
#include <cstdint>
#include <filesystem>
#include <optional>
#include <string>
#include <vector>

using std::size_t;
using std::uint64_t;
struct CommitInfo {
    std::string oid;
    std::vector<std::string> parents;
    std::string tree_oid;
    std::string message;
    uint64_t timestamp;
};
struct FileDiffEntry {
    enum class Kind { Added, Modified, Deleted } kind;
    std::string path, old_oid, new_oid;
};
struct MergeResult {
    bool has_conflicts;
    std::string commit_oid;
    std::vector<std::string> conflict_paths;
};
struct GcStats {
    size_t objects_kept, objects_removed, bytes_before, bytes_after;
};
class MiniVcs {
public:
    static MiniVcs init(const std::filesystem::path& repo_root);
    static MiniVcs open(const std::filesystem::path& repo_root);
    std::string snapshot_and_commit(const std::string& message, uint64_t timestamp = 0);
    void create_branch(const std::string& name, const std::string& target_oid = "");
    void checkout(const std::string& ref_or_oid);
    std::string current_head_oid() const;
    std::string resolve_ref(const std::string& ref_or_oid) const;
    std::optional<std::string> read_file_at_commit(const std::string& commit_oid, const std::string& rel_path) const;
    std::vector<FileDiffEntry> diff_commits(const std::string& oid_a, const std::string& oid_b) const;
    std::optional<std::string> merge_base(const std::string& oid_a, const std::string& oid_b) const;
    MergeResult merge3(const std::string& target_ref);
    GcStats gc();
    size_t store_size_bytes() const;
private:
    explicit MiniVcs(std::filesystem::path root);
    std::filesystem::path root_;
};
