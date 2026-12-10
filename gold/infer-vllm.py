import importlib.util
import os
import re
import sys
import pytest

WORKSPACE = os.getcwd()
SCRIPT_PATH = os.path.join(WORKSPACE, "csrc", "cpu", "generate_cpu_attn_dispatch.py")


def load_generator_module():
    spec = importlib.util.spec_from_file_location("vllm_cpu_attn_dispatch_cand", SCRIPT_PATH)
    assert spec is not None and spec.loader is not None, f"Cannot load {SCRIPT_PATH}"
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def parse_dispatch_blocks(header_text: str):
    """Parse every #if/#elif/#else CPU_ATTN_DISPATCH block into guard -> dict[encoded_key] = (head_dim, actual_isa, kv_cpp_type)."""
    blocks = {}
    lines = header_text.splitlines()
    current_guard = None
    in_macro = False
    current_key = None
    current_dim = None
    seen_keys_per_block = {}

    case_re = re.compile(r"case\s+(\d+)LL:\s*\{")
    dim_re = re.compile(r"constexpr\s+size_t\s+head_dim\s*=\s*(\d+)\s*;")
    impl_re = re.compile(
        r"using\s+attn_impl\s*=\s*(.+?);\s*\\?$"
    )

    for line in lines:
        stripped = line.strip()
        if stripped.startswith("#if defined(") or stripped.startswith("#elif defined(") or stripped == "#else":
            current_guard = stripped
            in_macro = False
            continue
        if stripped.startswith("#define CPU_ATTN_DISPATCH("):
            assert current_guard is not None
            in_macro = True
            blocks[current_guard] = {}
            seen_keys_per_block[current_guard] = []
            continue
        if stripped.startswith("#endif") and in_macro:
            in_macro = False
            current_guard = None
            continue
        if not in_macro or current_guard is None:
            continue

        m_case = case_re.search(line)
        if m_case:
            current_key = int(m_case.group(1))
            seen_keys_per_block[current_guard].append(current_key)
            current_dim = None
            continue
        m_dim = dim_re.search(line)
        if m_dim:
            current_dim = int(m_dim.group(1))
            continue
        m_impl = impl_re.search(stripped)
        if m_impl and current_key is not None:
            impl_expr = m_impl.group(1).strip()
            blocks[current_guard][current_key] = (current_dim, impl_expr)
            current_key = None
            current_dim = None

    return blocks, seen_keys_per_block


def test_baseline_existing_dims_and_determinism():
    mod = load_generator_module()
    out1 = mod.generate_header_file()
    out2 = mod.generate_header_file()
    assert out1 == out2, "Generator must be deterministic across repeated runs"

    blocks, seen = parse_dispatch_blocks(out1)
    assert len(blocks) == 10, f"Expected 10 platform macro blocks, got {len(blocks)}"

    # Zero duplicate switch keys in every platform block
    for guard, keys in seen.items():
        assert len(keys) == len(set(keys)), f"Duplicate switch keys in block {guard}"

    # Verify baseline dims (112 as div-16-only reference, 128 as div-32 reference) exist in every block
    for guard, cases in blocks.items():
        key_112_vec16 = mod.encode_params(112, "VEC16", "auto")
        key_128_vec = mod.encode_params(128, "VEC", "auto")
        assert key_112_vec16 in cases, f"Missing baseline 112/VEC16 in {guard}"
        assert key_128_vec in cases, f"Missing baseline 128/VEC in {guard}"
        assert cases[key_112_vec16][0] == 112
        assert cases[key_128_vec][0] == 128


def test_head_dim_144_dispatch_matrix():
    """head_dim=144 (divisible by 16, NOT 32) must match the exact ISA/kv_cache dispatch family of head_dim=112 across all 10 guards."""
    mod = load_generator_module()
    header = mod.generate_header_file()
    blocks, seen = parse_dispatch_blocks(header)

    # Zero duplicate keys
    for guard, keys in seen.items():
        assert len(keys) == len(set(keys)), f"Duplicate switch keys in {guard}"

    assert 144 in mod.HEAD_DIMS_16, "144 must be registered in HEAD_DIMS_16 (divisible by 16, not 32)"
    assert 144 not in mod.HEAD_DIMS_32, "144 must NOT be in HEAD_DIMS_32 (not divisible by 32)"

    for guard, cases in blocks.items():
        # Extract gold reference mapping from head_dim=112 (same div-16-not-32 family)
        ref_112 = {}
        got_144 = {}
        for key, (dim, impl_expr) in cases.items():
            low16 = key & 0xFFFF
            if dim == 112:
                ref_112[low16] = impl_expr
            elif dim == 144:
                got_144[low16] = impl_expr

        assert len(ref_112) > 0, f"No reference 112 cases found in {guard}"
        assert set(got_144.keys()) == set(ref_112.keys()), (
            f"head_dim=144 dispatch keys mismatch in {guard}: "
            f"missing={set(ref_112) - set(got_144)}, extra={set(got_144) - set(ref_112)}"
        )
        for low16, ref_impl in ref_112.items():
            # Must use exact same ISA & KV cache type (VEC16 + scalar_t, NO FP8, NO aliasing to 128)
            assert got_144[low16] == ref_impl, (
                f"Implementation mismatch for key low16={low16:#x} in {guard}: "
                f"got={got_144[low16]} expected={ref_impl}"
            )
            assert "ISA::VEC16" in got_144[low16], f"144 must dispatch to ISA::VEC16 in {guard}"
            # Verify no FP8 kv_cache_idx (bits 8..15 must be 0 = auto)
            kv_idx = (low16 >> 8) & 0xFF
            assert kv_idx == 0, f"144 must not open FP8 kv_cache_idx={kv_idx} in {guard}"
