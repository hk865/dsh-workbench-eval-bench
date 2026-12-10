#include "mini_vcs.hpp"
#include "sha256.hpp"
#include <algorithm>
#include <fstream>
#include <map>
#include <queue>
#include <set>
#include <sstream>
#include <stdexcept>
#include <tuple>
#include <utility>

namespace fs = std::filesystem;
namespace {
using S = std::string;
using P = fs::path;
using Tree = std::map<S,S>;
using Lines = std::vector<S>;
[[noreturn]] void fail(const S& s) { throw std::runtime_error(s); }
S read(const P& path) {
    std::ifstream f(path,std::ios::binary|std::ios::ate);
    if (!f) fail("cannot open " + path.string());
    auto n=f.tellg();
    if (n<0) fail("invalid length");
    S s(static_cast<size_t>(n),'\0');
    if (!f.seekg(0).read(s.data(),n)) fail("short read");
    return s;
}
void write(const P& path,const S& s) {
    std::ofstream f(path,std::ios::binary|std::ios::trunc);
    f.exceptions(std::ios::badbit|std::ios::failbit);
    f.write(s.data(),static_cast<std::streamsize>(s.size()));
    f.close();
}
void publish(const P& path,const S& s) {
    P tmp=path.parent_path()/".pending";
    write(tmp,s); fs::rename(tmp,path);
}
bool id(const S& s) { return s.size()==64 && s.find_first_not_of("0123456789abcdef")==S::npos; }
bool name(const S& s) {
    return !s.empty() && !id(s) && s.find_first_not_of("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_")==S::npos;
}
P obj(const P& r,char type,const S& oid) {
    if (!id(oid)) fail("invalid object id");
    return r/".minivcs/objects"/S(1,type)/oid;
}
S put(const P& r,char type,const S& bytes) {
    S oid=mini_detail::sha256(bytes);
    P path=obj(r,type,oid);
    if (!fs::exists(path)) publish(path,bytes);
    return oid;
}
S ref(const P& p) {
    S s=read(p);
    if (s.empty() || s.back()!='\n') fail("invalid ref");
    s.pop_back(); return s;
}
void advance_head(const P& r,const S& oid) {
    P head=r/".minivcs/HEAD";
    S active=ref(head);
    if (id(active)) publish(head,oid+"\n");
    else publish(r/".minivcs/refs"/active,oid+"\n");
}
S encode(const Tree& t) {
    S s;
    for (const auto& [path,oid]:t) s+=oid+" "+std::to_string(path.size())+":"+path+"\n";
    return s;
}
Tree tree(const P& r,const S& oid) {
    S s=read(obj(r,'t',oid)); Tree t;
    for (size_t i=0;i<s.size();) {
        auto sep=s.find(':',i+65);
        if (sep==S::npos) fail("bad tree");
        auto n=std::stoull(s.substr(i+65,sep-i-65));
        if (n>=s.size()-sep-1) fail("bad path length");
        t.emplace(s.substr(sep+1,n),s.substr(i,64)); i=sep+2+n;
    }
    return t;
}
CommitInfo info(const P& r,const S& oid) {
    S s=read(obj(r,'c',oid)); std::istringstream in(s);
    CommitInfo c{oid,{}, {},{},0}; S line;
    std::getline(in,c.tree_oid); std::getline(in,line); c.timestamp=std::stoull(line);
    while (std::getline(in,line) && !line.empty()) c.parents.push_back(line);
    c.message.assign(std::istreambuf_iterator<char>(in),{}); return c;
}
Tree files(const P& r,const S& oid) { return tree(r,info(r,oid).tree_oid); }
S commit(const P& r,const Tree& t,const Lines& parents,const S& msg,uint64_t ts) {
    S s=put(r,'t',encode(t))+"\n"+std::to_string(ts)+"\n";
    for (const S& p:parents) s+=p+"\n";
    S oid=put(r,'c',s+"\n"+msg); advance_head(r,oid); return oid;
}
void restore(const P& r,const Tree& t) {
    for (const auto& e:fs::directory_iterator(r)) if (e.path().filename()!=".minivcs") fs::remove_all(e.path());
    for (const auto& [p,o]:t) {
        fs::create_directories((r/p).parent_path()); write(r/p,read(obj(r,'b',o)));
    }
}
std::map<S,size_t> distances(const P& r,const S& head) {
    std::map<S,size_t> d{{head,0}}; std::queue<S> q; q.push(head);
    while (!q.empty()) {
        S v=q.front(); q.pop();
        for (const S& p:info(r,v).parents) if (d.emplace(p,d.at(v)+1).second) q.push(p);
    }
    return d;
}
S lookup(const Tree& t,const S& p) { auto i=t.find(p); return i==t.end()?S{}:i->second; }
std::set<S> paths(const Tree& a,const Tree& b) {
    std::set<S> keys;
    for (const Tree* t:{&a,&b}) for (auto& entry:*t) keys.insert(entry.first);
    return keys;
}
Lines split(const S& s) {
    Lines v;
    for (size_t i=0;i<s.size();) {
        auto j=s.find('\n',i); auto end=j==S::npos?s.size():j+1;
        v.push_back(s.substr(i,end-i)); i=end;
    }
    return v;
}
struct Edit { size_t begin,end; Lines value; bool operator==(const Edit&) const = default; };
std::vector<Edit> edits(const Lines& a,const Lines& b) {
    size_t start=0,n=a.size(),m=b.size();
    while (start<n && start<m && a[start]==b[start]) ++start;
    while (n>start && m>start && a[n-1]==b[m-1]) { --n; --m; }
    const size_t width=m-start+1;
    if (n-start+1>std::vector<size_t>().max_size()/width) fail("merge too large");
    std::vector<size_t> table((n-start+1)*width);
    auto lcs=[&](size_t i,size_t j)->size_t& { return table[(i-start)*width+j-start]; };
    for (size_t i=n;i-->start;) for (size_t j=m;j-->start;) {
        lcs(i,j)=a[i]==b[j]?1+lcs(i+1,j+1):std::max(lcs(i+1,j),lcs(i,j+1));
    }
    std::vector<Edit> result;
    for (size_t i=start,j=start;i<n || j<m;) {
        if (i<n && j<m && a[i]==b[j]) { ++i; ++j; continue; }
        Edit h{i,i,{}};
        while ((i<n || j<m) && !(i<n && j<m && a[i]==b[j])) {
            if (j<m && (i==n || lcs(i,j+1)>lcs(i+1,j))) h.value.push_back(b[j++]);
            else ++i;
        }
        h.end=i; result.push_back(std::move(h));
    }
    return result;
}
std::optional<S> combine(const S& base,const S& ours,const S& theirs) {
    if (base.find('\0')!=S::npos || ours.find('\0')!=S::npos || theirs.find('\0')!=S::npos) return {};
    Lines a=split(base); auto x=edits(a,split(ours)), y=edits(a,split(theirs));
    x.insert(x.end(),y.begin(),y.end());
    std::sort(x.begin(),x.end(),[](const Edit& l,const Edit& r){return std::tie(l.begin,l.end,l.value)<std::tie(r.begin,r.end,r.value);});
    x.erase(std::unique(x.begin(),x.end()),x.end());
    S out; size_t pos=0; std::optional<size_t> gap;
    for (const auto& h:x) {
        if (h.begin<pos || (h.begin==h.end && gap==h.begin)) return {};
        if (h.begin==h.end) gap=h.begin;
        while (pos<h.begin) out+=a[pos++];
        for (const S& line:h.value) out+=line;
        pos=h.end;
    }
    while (pos<a.size()) out+=a[pos++];
    return out;
}
S terminated(S s) { if (!s.empty() && s.back()!='\n') s+='\n'; return s; }
}
MiniVcs::MiniVcs(P r):root_(std::move(r)) {}
MiniVcs MiniVcs::init(const P& r) {
    fs::create_directories(r); P m=r/".minivcs";
    if (!fs::create_directory(m)) fail("repository exists");
    for (char c:S("btc")) fs::create_directories(m/"objects"/S(1,c));
    fs::create_directory(m/"refs"); publish(m/"refs/main","\n"); publish(m/"HEAD","main\n");
    return open(r);
}
MiniVcs MiniVcs::open(const P& r) { MiniVcs v(fs::canonical(r)); v.current_head_oid(); return v; }
S MiniVcs::resolve_ref(const S& x) const {
    if (id(x) && fs::is_regular_file(obj(root_,'c',x))) return x;
    if (!name(x)) fail("unknown revision");
    return ref(root_/".minivcs/refs"/x);
}
S MiniVcs::current_head_oid() const { return resolve_ref(ref(root_/".minivcs/HEAD")); }
S MiniVcs::snapshot_and_commit(const S& message,uint64_t ts) {
    Tree t;
    for (fs::recursive_directory_iterator i(root_),end;i!=end;++i) {
        auto rel=i->path().lexically_relative(root_);
        if (rel==".minivcs") { i.disable_recursion_pending(); continue; }
        if (i->is_symlink()) fail("unsupported symlink");
        if (i->is_regular_file()) t.emplace(rel.string(),put(root_,'b',read(i->path())));
        else if (!i->is_directory()) fail("unsupported file");
    }
    S head=current_head_oid(); return commit(root_,t,head.empty()?Lines{}:Lines{head},message,ts);
}
void MiniVcs::create_branch(const S& n,const S& target) {
    if (!name(n) || fs::exists(root_/".minivcs/refs"/n)) fail("invalid or existing branch");
    publish(root_/".minivcs/refs"/n,(target.empty()?current_head_oid():resolve_ref(target))+"\n");
}
void MiniVcs::checkout(const S& x) {
    S o=resolve_ref(x); restore(root_,o.empty()?Tree{}:files(root_,o)); publish(root_/".minivcs/HEAD",x+"\n");
}
std::optional<S> MiniVcs::read_file_at_commit(const S& o,const S& p) const {
    S blob=lookup(files(root_,o),p); if (blob.empty()) return {}; return read(obj(root_,'b',blob));
}
std::vector<FileDiffEntry> MiniVcs::diff_commits(const S& a,const S& b) const {
    auto l=files(root_,a),r=files(root_,b); std::vector<FileDiffEntry> d;
    using K=FileDiffEntry::Kind;
    for (auto& p:paths(l,r)) {
        S x=lookup(l,p),y=lookup(r,p);
        if (x!=y) d.push_back({x.empty()?K::Added:y.empty()?K::Deleted:K::Modified,p,x,y});
    }
    return d;
}
std::optional<S> MiniVcs::merge_base(const S& a,const S& b) const {
    auto x=distances(root_,a),y=distances(root_,b); std::set<S> lower_parents;
    for (auto& [o,d]:x) if (y.contains(o)) for (auto& p:info(root_,o).parents) lower_parents.insert(p);
    std::optional<std::tuple<size_t,size_t,S>> best;
    for (auto& [o,d]:x) if (y.contains(o) && !lower_parents.contains(o)) {
        auto key=std::make_tuple(std::max(d,y.at(o)),d+y.at(o),o);
        if (!best || key<*best) best=key;
    }
    if (!best) return {};
    return std::get<2>(*best);
}
MergeResult MiniVcs::merge3(const S& target) {
    S ours=current_head_oid(),theirs=resolve_ref(target);
    if (theirs.empty()) return {false,ours,{}};
    auto base=ours.empty()?std::optional<S>{}:merge_base(ours,theirs);
    if (ours.empty() || base==ours) { restore(root_,files(root_,theirs)); advance_head(root_,theirs); return {false,theirs,{}}; }
    if (base==theirs) return {false,ours,{}};
    Tree b=base?files(root_,*base):Tree{}, l=files(root_,ours),r=files(root_,theirs),out;
    Lines conflicts;
    auto bytes=[&](const S& blob){ return blob.empty()?S{}:read(obj(root_,'b',blob)); };
    for (auto& p:paths(l,r)) {
        S a=lookup(b,p),x=lookup(l,p),y=lookup(r,p),v;
        if (x==y || y==a) v=x;
        else if (x==a) v=y;
        else {
            S left=bytes(x),right=bytes(y); std::optional<S> merged;
            if (!a.empty() && !x.empty() && !y.empty()) merged=combine(bytes(a),left,right);
            if (!merged) {
                conflicts.push_back(p);
                merged="<<<<<<< OURS\n"+terminated(left)+"=======\n"+terminated(right)+">>>>>>> THEIRS\n";
            }
            v=put(root_,'b',*merged);
        }
        if (!v.empty()) out.emplace(p,v);
    }
    restore(root_,out);
    if (!conflicts.empty()) return {true,{},conflicts};
    return {false,commit(root_,out,{ours,theirs},"merge "+target,0),{}};
}
size_t MiniVcs::store_size_bytes() const {
    size_t n=0; for (auto& e:fs::recursive_directory_iterator(root_/".minivcs")) if (e.is_regular_file()) n+=e.file_size(); return n;
}
GcStats MiniVcs::gc() {
    std::set<S> commits,trees,blobs; Lines todo{current_head_oid()};
    for (auto& e:fs::directory_iterator(root_/".minivcs/refs")) if (name(e.path().filename().string())) todo.push_back(ref(e.path()));
    GcStats g{0,0,store_size_bytes(),0};
    while (!todo.empty()) {
        S o=todo.back(); todo.pop_back(); if (o.empty() || !commits.insert(o).second) continue;
        auto c=info(root_,o); todo.insert(todo.end(),c.parents.begin(),c.parents.end());
        if (trees.insert(c.tree_oid).second) for (auto& e:tree(root_,c.tree_oid)) blobs.insert(e.second);
    }
    auto sweep=[&](char type,const std::set<S>& keep){
        g.objects_kept+=keep.size();
        for (auto& e:fs::directory_iterator(root_/".minivcs/objects"/S(1,type))) if (!keep.contains(e.path().filename().string())) { fs::remove(e.path()); ++g.objects_removed; }
    };
    sweep('c',commits); sweep('t',trees); sweep('b',blobs); g.bytes_after=store_size_bytes(); return g;
}
