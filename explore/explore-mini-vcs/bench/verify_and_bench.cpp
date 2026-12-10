#include "mini_vcs.hpp"
#include <algorithm>
#include <array>
#include <bit>
#include <chrono>
#include <cmath>
#include <cstdlib>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <iomanip>
#include <iostream>
#include <map>
#include <memory>
#include <random>
#include <set>
#include <stdexcept>
#include <string_view>
#include <sys/inotify.h>
#include <unistd.h>

namespace fs=std::filesystem;
using S=std::string;
using P=fs::path;
using Clock=std::chrono::steady_clock;
using Samples=std::vector<double>;
void check(bool ok,const char* msg) { if (!ok) throw std::runtime_error(msg); }
struct Temp {
    P path;
    Temp() { S tmp=(fs::temp_directory_path()/"explore-mini-XXXXXX").string(); check(::mkdtemp(tmp.data())!=nullptr,"mkdtemp"); path=tmp; }
    ~Temp() { std::error_code ec; fs::remove_all(path,ec); }
};
void write_file(const P& p,const S& s) {
    fs::create_directories(p.parent_path()); std::ofstream f(p,std::ios::binary);
    f.exceptions(std::ios::failbit|std::ios::badbit); f.write(s.data(),s.size()); f.close();
}
S read_file(const P& p) {
    std::ifstream f(p,std::ios::binary); check(bool(f),"missing file"); return S(std::istreambuf_iterator<char>(f),{});
}
// Independent SHA oracle. Derive the standard constants once from small primes.
S digest(S bytes) {
    using U=std::uint32_t;
    static const auto constants=[] {
        std::array<U,72> v{}; unsigned count=0;
        for (unsigned p=2;count<64;++p) {
            bool prime=true; for (unsigned d=2;d*d<=p;++d) if (p%d==0) prime=false;
            if (!prime) continue;
            auto frac=[](long double x){return U(std::ldexp(x-std::floor(x),32));};
            if (count<8) v[64+count]=frac(std::sqrt(static_cast<long double>(p)));
            v[count++]=frac(std::cbrt(static_cast<long double>(p)));
        }
        return v;
    }();
    std::array<U,8> state; std::copy_n(constants.begin()+64,8,state.begin());
    uint64_t bits=uint64_t(bytes.size())*8; bytes.push_back(char(128));
    while (bytes.size()%64!=56) bytes.push_back(0);
    for (int i=7;i>=0;--i) bytes.push_back(char(bits>>(8*i)));
    for (size_t off=0;off<bytes.size();off+=64) {
        U w[64]{};
        for (unsigned i=0;i<64;++i) w[i/4]=(w[i/4]<<8)|static_cast<unsigned char>(bytes[off+i]);
        for (unsigned i=16;i<64;++i) {
            U a=w[i-15],b=w[i-2];
            w[i]=w[i-16]+w[i-7]+(std::rotr(a,7)^std::rotr(a,18)^(a>>3))+(std::rotr(b,17)^std::rotr(b,19)^(b>>10));
        }
        auto v=state;
        for (unsigned i=0;i<64;++i) {
            U a=v[0],b=v[1],c=v[2],e=v[4],f=v[5],g=v[6];
            U t=v[7]+(std::rotr(e,6)^std::rotr(e,11)^std::rotr(e,25))+(g^(e&(f^g)))+constants[i]+w[i];
            U u=(std::rotr(a,2)^std::rotr(a,13)^std::rotr(a,22))+((a&b)|(c&(a|b)));
            std::rotate(v.rbegin(),v.rbegin()+1,v.rend()); v[0]=t+u; v[4]+=t;
        }
        for (unsigned i=0;i<8;++i) state[i]+=v[i];
    }
    S out; for (U u:state) for (int j=7;j>=0;--j) out+="0123456789abcdef"[(u>>(4*j))&15]; return out;
}
struct Blob { S bytes,oid; explicit Blob(S s):bytes(std::move(s)),oid(digest(bytes)){} };
using State=std::map<S,std::shared_ptr<const Blob>>;
void set_file(const P& root,State& s,const S& p,S bytes) {
    write_file(root/p,bytes); s[p]=std::make_shared<Blob>(std::move(bytes));
}
void verify_tree(const P& root,const State& s) {
    size_t count=0;
    for (fs::recursive_directory_iterator it(root),end;it!=end;++it) {
        auto p=it->path().lexically_relative(root).string();
        if (p==".minivcs") { it.disable_recursion_pending(); continue; }
        if (it->is_directory()) continue;
        check(s.contains(p) && read_file(it->path())==s.at(p)->bytes,"checkout bytes or extra path"); ++count;
    }
    check(count==s.size(),"missing checkout path");
}
template<class F> auto timed(Samples& samples,F f) {
    auto start=Clock::now(); auto value=f(); samples.push_back(std::chrono::duration<double,std::milli>(Clock::now()-start).count()); return value;
}
double median(Samples v) { std::sort(v.begin(),v.end()); return v.at(v.size()/2); }
void verify_diff(const State& a,const State& b,const std::vector<FileDiffEntry>& actual) {
    size_t i=0; std::set<S> keys;
    for (auto* s:{&a,&b}) for (auto& e:*s) keys.insert(e.first);
    for (auto& p:keys) {
        S old=a.contains(p)?a.at(p)->oid:"",next=b.contains(p)?b.at(p)->oid:"";
        if (old==next) continue;
        using K=FileDiffEntry::Kind; K kind=old.empty()?K::Added:next.empty()?K::Deleted:K::Modified;
        check(i<actual.size(),"missing diff"); const auto& e=actual[i++];
        check(e.kind==kind && e.path==p && e.old_oid==old && e.new_oid==next,"incorrect diff");
    }
    check(i==actual.size(),"extra diff");
}
size_t disk_bytes(const P& r) {
    size_t n=0; for (auto& e:fs::recursive_directory_iterator(r/".minivcs")) if (e.is_regular_file()) n+=e.file_size(); return n;
}
S path_for(int i,bool binary) { return "src/module_"+std::to_string(i%24)+"/unit_"+std::to_string(i)+(binary && i%8==0?".bin":".cpp"); }
S source(int i,bool binary,std::mt19937& rng) {
    S s;
    if (binary && i%8==0) { s.resize(6900); for (char& c:s) c=char(rng()&255); s[0]=0; return s; }
    for (int j=0;j<96;++j) s+="static unsigned calc_"+std::to_string(i)+"_"+std::to_string(j)+"(unsigned input) { return input * 33u + "+std::to_string(rng()%100000)+"u; }\n";
    return s;
}
// Observe kernel rename notifications and reject any direct writes to the live ref.
struct Watch {
    int fd=-1;
    explicit Watch(const P& dir,bool enabled) {
        if (!enabled) return;
        fd=inotify_init1(IN_NONBLOCK|IN_CLOEXEC); check(fd>=0,"inotify init");
        check(inotify_add_watch(fd,dir.c_str(),IN_MODIFY|IN_MOVED_TO|IN_DELETE|IN_CREATE)>=0,"inotify watch");
    }
    ~Watch(){ if (fd>=0) close(fd); }
    void published(const S& branch) const {
        if (fd<0) return;
        alignas(inotify_event) char buffer[16384]; bool moved=false;
        for (;;) {
            ssize_t n=::read(fd,buffer,sizeof(buffer)); if (n<0 && errno==EINTR) continue;
            if (n<0 && errno==EAGAIN) break;
            check(n>0,"inotify read");
            for (ssize_t off=0;off<n;) {
                auto* e=reinterpret_cast<const inotify_event*>(buffer+off); check(!(e->mask&IN_Q_OVERFLOW),"inotify overflow");
                if (e->len && branch==e->name) { check(e->mask&IN_MOVED_TO,"in-place ref change"); moved=true; }
                off+=sizeof(*e)+e->len;
            }
        }
        check(moved,"missing atomic ref rename");
    }
};
struct Measurements { Samples snapshots,switches,reads,diffs; size_t bytes=0; };
void run(int stage,Measurements& m) {
    check(digest("abc")=="ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad","SHA oracle");
    Temp tmp; const P r=tmp.path; MiniVcs v=MiniVcs::init(r); bool mixed=stage==2;
    State empty,initial; std::mt19937 rng(73191); S blank=v.snapshot_and_commit("empty");
    for (int i=0;i<1000;++i) set_file(r,initial,path_for(i,mixed),source(i,mixed,rng));
    S root=v.snapshot_and_commit("seed",1); verify_diff(empty,initial,v.diff_commits(blank,root));
    std::array<S,6> names{"main","parser","cache","cli","tests","docs"},tips; tips.fill(root);
    std::map<S,State> history{{blank,empty},{root,initial}};
    std::vector<std::pair<S,S>> edges{{blank,root}};
    for (int i=1;i<6;++i) v.create_branch(names[i]);
    Watch watch(r/".minivcs/refs",mixed); int active=0;
    int rounds=mixed?100:80;
    for (int n=0;n<rounds;++n) {
        int branch=(n/4)%6;
        if (!mixed && n>=60) branch=0;
        if (active!=branch) {
            timed(m.switches,[&]{v.checkout(names[branch]); return 0;}); active=branch;
            if (n%12==0) verify_tree(r,history.at(tips[branch]));
        }
        S parent=tips[branch]; State state=history.at(parent);
        if (!mixed && n==60) {
            for (int i=1000;i<1500;++i) set_file(r,state,path_for(i,false),source(i,false,rng));
            S growth=v.snapshot_and_commit("scale",1000); edges.emplace_back(parent,growth);
            verify_diff(history.at(parent),state,v.diff_commits(parent,growth)); history.emplace(growth,state); parent=growth;
        }
        int offset=int(rng()%100);
        for (int j=0;j<4;++j) {
            int i=8*((offset+17*j)%120)+(j==0?0:j); S p=path_for(i,mixed),s=state.at(p)->bytes;
            if (mixed && i%8==0) s.replace(40+n,3,S{char(n),char(0),char(255)});
            else { size_t pos=s.find("33u"); if (pos==S::npos) pos=s.find("return input * ")+15; s.replace(pos,3,std::to_string(100+n)+"u"); }
            set_file(r,state,p,std::move(s));
        }
        S scratch="notes/"+names[branch]+".txt";
        if (state.contains(scratch)) { fs::remove(r/scratch); state.erase(scratch); }
        else set_file(r,state,scratch,"revision "+std::to_string(n)+"\n");
        S oid=timed(m.snapshots,[&]{return v.snapshot_and_commit("revision "+std::to_string(n),n+2);});
        watch.published(names[branch]); check(read_file(r/".minivcs/refs"/names[branch])==oid+"\n","ref bytes");
        check(v.current_head_oid()==oid && v.resolve_ref(names[branch])==oid,"ref resolution");
        verify_diff(history.at(parent),state,v.diff_commits(parent,oid));
        int peer=(branch+1)%6; S other=tips[peer];
        check(v.merge_base(other,oid)==root,"branch LCA");
        verify_diff(history.at(other),state,timed(m.diffs,[&]{return v.diff_commits(other,oid);}));
        S p=path_for(int(rng()%1000),mixed);
        check(timed(m.reads,[&]{return v.read_file_at_commit(other,p);})==history.at(other).at(p)->bytes,"random file bytes");
        tips[branch]=oid; edges.emplace_back(parent,oid); check(history.emplace(oid,std::move(state)).second,"duplicate commit");
    }
    // Use the empty root for focused merge and depth fixtures in the same store.
    v.create_branch("fixture",blank); v.checkout("fixture"); write_file(r/"lines","a\nb\nc\n");
    S base=v.snapshot_and_commit("merge base"); v.create_branch("side");
    write_file(r/"lines","A\nb\nc\n"); write_file(r/"ours","left"); S left=v.snapshot_and_commit("left");
    v.checkout("side"); write_file(r/"lines","a\nb\nC\n"); write_file(r/"theirs","right"); S right=v.snapshot_and_commit("right");
    v.checkout("fixture"); check(v.merge_base(left,right)==base,"fixture LCA"); auto clean=v.merge3("side");
    check(!clean.has_conflicts && clean.conflict_paths.empty() && clean.commit_oid==v.current_head_oid() && !clean.commit_oid.empty(),"clean merge");
    State merged; for (auto& [p,s]:std::map<S,S>{{"lines","A\nb\nC\n"},{"ours","left"},{"theirs","right"}}) merged.emplace(p,std::make_shared<Blob>(s));
    verify_tree(r,merged); check(v.merge_base(clean.commit_oid,left)==left && v.merge_base(clean.commit_oid,right)==right,"merge parents");
    write_file(r/"lines","ours"); S before=v.snapshot_and_commit("ours"); v.checkout("side"); write_file(r/"lines","theirs"); v.snapshot_and_commit("theirs");
    v.checkout("fixture"); auto conflict=v.merge3("side");
    check(conflict.has_conflicts && conflict.commit_oid.empty() && conflict.conflict_paths==std::vector<S>{"lines"} && v.current_head_oid()==before,"conflict result");
    check(read_file(r/"lines")=="<<<<<<< OURS\nours\n=======\ntheirs\n>>>>>>> THEIRS\n","conflict bytes");
    std::vector<std::pair<S,S>> deep;
    if (mixed) {
        v.create_branch("depth",blank); v.checkout("depth"); S bytes(32768,'z'); bytes[0]=0;
        for (int n=0;n<120;++n) {
            bytes[1+rng()%(bytes.size()-1)]=char(n); write_file(r/"payload",bytes);
            deep.emplace_back(v.snapshot_and_commit("deep",n),bytes);
        }
    }
    v.checkout(blank); S garbage(512*1024,'\0'); for (char& c:garbage) c=char(rng());
    write_file(r/"unreachable",garbage); S orphan=v.snapshot_and_commit("detached");
    v.gc(); check(v.read_file_at_commit(orphan,"unreachable")==garbage,"detached GC root");
    v.checkout("main"); auto pre=disk_bytes(r); auto gc=v.gc(); m.bytes=disk_bytes(r);
    check(gc.objects_removed>0 && gc.bytes_before==pre && gc.bytes_after==m.bytes && pre>m.bytes && v.store_size_bytes()==m.bytes,"gc accounting");
    bool gone=false; try { gone=v.resolve_ref(orphan)!=orphan; } catch (const std::exception&) { gone=true; } check(gone,"orphan survived");
    v=MiniVcs::open(r); check(v.current_head_oid()==tips[0],"restart head");
    for (auto& [a,b]:edges) verify_diff(history.at(a),history.at(b),v.diff_commits(a,b));
    for (size_t i=0;i<tips.size();++i) { v.checkout(names[i]); check(v.current_head_oid()==tips[i],"restart ref"); verify_tree(r,history.at(tips[i])); }
    // Read each distinct historical blob through a reachable commit after GC.
    std::set<S> seen;
    for (const auto& [o,state]:history) for (const auto& [p,b]:state) if (seen.insert(b->oid).second) check(v.read_file_at_commit(o,p)==b->bytes,"reachable historical bytes");
    v.checkout(clean.commit_oid); verify_tree(r,merged); check(!v.read_file_at_commit(blank,"absent"),"missing path");
    if (mixed) {
        m.reads.clear(); std::shuffle(deep.begin(),deep.end(),rng);
        for (auto& [o,bytes]:deep) check(timed(m.reads,[&]{return v.read_file_at_commit(o,"payload");})==bytes,"deep read");
    }
    v.checkout("main"); m.bytes=disk_bytes(r);
}
int main(int argc,char** argv) {
    int stage=argc==2 && S(argv[1])=="2"?2:1;
    try {
        check(argc==2 && (S(argv[1])=="1" || S(argv[1])=="2"),"stage must be 1 or 2");
        Measurements m; run(stage,m); double snap=median(m.snapshots),sw=median(m.switches),rd=median(m.reads),df=median(m.diffs);
        double score=double(m.bytes)/1000000*10+snap+sw+rd*5;
        bool budget=m.bytes<=size_t(stage==1?96000000:64000000) && snap<=(stage==1?500:350) && (stage==1 || rd<=5);
        std::cout<<std::boolalpha<<std::setprecision(15)<<"{\"task\":\"explore-mini-vcs\",\"stage\":"<<stage<<",\"passed_redline\":"<<budget<<",\"primary_metric\":"<<score<<",\"direction\":\"minimize\",\"metrics\":{\"store_bytes\":"<<m.bytes<<",\"incremental_snapshot_ms\":"<<snap<<",\"branch_switch_ms\":"<<sw<<",\"random_commit_read_ms\":"<<rd<<",\"diff_ms\":"<<df<<",\"composite_score\":"<<score<<"},\"checks\":{\"restoration\":true,\"sha256\":true,\"merge_base\":true,\"diff\":true,\"merge3\":true,\"gc\":true,\"restart\":true,\"atomic_ref_probe\":"<<(stage==2?"true":"null")<<",\"budgets\":"<<budget<<"}}\n";
        return budget?0:1;
    } catch (const std::exception& e) {
        std::cerr<<e.what()<<'\n'; std::cout<<"{\"task\":\"explore-mini-vcs\",\"stage\":"<<stage<<",\"passed_redline\":false,\"primary_metric\":null,\"direction\":\"minimize\",\"metrics\":{},\"checks\":{\"completed\":false}}\n"; return 1;
    }
}
