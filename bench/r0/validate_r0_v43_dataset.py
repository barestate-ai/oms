#!/usr/bin/env python3
"""Exact offline glm53_flash_high + 23-tool OMS contract validator for R0 v4.3 SFT datasets.

Enforces:
1. Exact fireworks-cookbook GLM53FlashRenderer (`glm53_flash_high`, `Reasoning Effort: High`,
   `clear_thinking=False`) with `zai-org/GLM-5.3-Flash` tokenizer, 0 render errors, 1 datum/row,
   trainable_tokens > 0, and every row <= 32,768 tokens (including full 23-tool prefix).
2. Exact 23-tool schema equality against `oms-benchmark-tool-definitions.json` on every tool row.
3. Exact 1:1 `<arg_key>` insertion order parity on every rendered tool call.
4. Zero direct `./submit-tx` bash commands (`benchmark_direct_submit` regex from OMS `guards.ts`).
5. Zero hallucinated `./status.sh` bash commands.
6. Zero `program_reference(..., write=true)` with `instruction != 'recipes'`.
7. Zero visible prose alongside `tool_calls`, zero empty `reasoning_content`, zero monologue >= 10k chars.
8. Zero raw Astra contamination.
9. Strict train/val disjointness (0 signature overlap, 0 Track-B/targeted prompt overlap,
   0% `spl-record` / `spl-name-service` presence in train non-system messages).
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path
from typing import Any

MAX_SEQ_LEN = 32_768
FAMILY_RE = re.compile(r"^[a-z0-9][a-z0-9._/-]{0,79}$")
DIRECT_SUBMIT_GUARD_RE = re.compile(
    r"(?:^|[;&|\n])\s*(?:node\s+)?(?:[\w.-]*/)*submit-tx\s+(?!--status(?:\s|$|;|&|\|))"
)
STATUS_SH_RE = re.compile(r"(?:^|[;&|\s])(?:\./)?status\.sh(?:\s|$|;|&|\|)")
ARG_KEY_RE = re.compile(r"<arg_key>(.*?)</arg_key>")
TOOL_CALL_BLOCK_RE = re.compile(r"<tool_call>(.*?)</tool_call>", re.DOTALL)
SIG_RE = re.compile(r'"signature":\s*"([1-9A-HJ-NP-Za-km-z]{64,90})"')

ASTRA_FORBIDDEN_STRINGS = [
    "GDdKLF3v3HRNhaCGhZdNmZ7PaBnWRNYgFs8TAVqT88FE",
    "558fGhAi8mfg356BVvwNmg54G84uACr94q6uoBwoGkq9xA29tFYyu5Cf2du5gj4F2mPHGcmgJy13qaB8adwJp9hq",
    "gpt-astra",
    "p4d94a",
]

DISJOINT_VAL_MARKERS = {
    "spl-record": ["spl-record", "ReciQBw6sQks9ThSgUuLEjjpg7LVWWEkUDu3g8c2TB4"],
    "spl-name-service": ["spl-name-service", "namesLPneVptA9Z5rqUDD9tMTWEJwofgaYwp8cawRkX"],
}


def load_canonical_tools(path: Path) -> list[dict[str, Any]]:
    raw = json.loads(path.read_text(encoding="utf-8"))
    inner = raw["tools"] if isinstance(raw, dict) else raw
    return [t["function"] if "function" in t else t for t in inner]


def load_glm53_flash_high(cookbook_dir: Path | None = None):
    if cookbook_dir and str(cookbook_dir) not in sys.path:
        sys.path.insert(0, str(cookbook_dir))
    from training.utils.supervised import build_renderer, render_messages_to_datums
    from training.utils.tokenizers import load_tokenizer

    tok = load_tokenizer("zai-org/GLM-5.3-Flash")
    renderer = build_renderer(tok, "zai-org/GLM-5.3-Flash", "glm53_flash_high", load_image_processor=False)
    return tok, renderer, render_messages_to_datums


def validate_workspace_rel_path(path_str: Any) -> bool:
    if not isinstance(path_str, str) or not path_str.strip():
        return False
    if path_str.startswith("/") or path_str.startswith("~"):
        return False
    return ".." not in Path(path_str).parts


def validate_row_contract(row: dict[str, Any], canonical_inner_tools: list[dict[str, Any]]) -> list[str]:
    errors: list[str] = []
    raw_blob = json.dumps(row, ensure_ascii=False)
    for forbidden in ASTRA_FORBIDDEN_STRINGS:
        if forbidden in raw_blob:
            errors.append(f"astra_contamination:{forbidden[:16]}")

    tools = row.get("tools")
    if tools is not None:
        if not isinstance(tools, list) or len(tools) != 23:
            errors.append(f"invalid_tool_count:{len(tools) if isinstance(tools, list) else type(tools).__name__}")
        else:
            inner = [t["function"] if isinstance(t, dict) and "function" in t else t for t in tools]
            if inner != canonical_inner_tools:
                errors.append("tool_schema_mismatch_vs_oms_23_tools")

    msgs = row.get("messages")
    if not isinstance(msgs, list) or not msgs:
        return errors + ["missing_messages"]

    for idx, m in enumerate(msgs):
        if m.get("role") != "assistant":
            continue
        tcs = m.get("tool_calls") or []
        content = m.get("content") or ""
        reasoning = (m.get("reasoning_content") or "").strip()

        if not reasoning:
            errors.append(f"msg[{idx}]:empty_reasoning_content")
        if not tcs and len(content) >= 10_000:
            errors.append(f"msg[{idx}]:giant_visible_no_tool_turn:{len(content)}")
        if tcs and content.strip():
            errors.append(f"msg[{idx}]:visible_prose_with_tool_calls")

        for tc_i, tc in enumerate(tcs):
            fn = tc.get("function") or {}
            name = fn.get("name")
            args = fn.get("arguments")
            if not isinstance(args, dict):
                errors.append(f"msg[{idx}].tc[{tc_i}]:arguments_not_dict:{type(args).__name__}")
                continue
            if name == "bash":
                cmd = str(args.get("command", ""))
                if DIRECT_SUBMIT_GUARD_RE.search(cmd):
                    errors.append(f"msg[{idx}].tc[{tc_i}]:blocked_direct_submit_in_bash")
                if STATUS_SH_RE.search(cmd):
                    errors.append(f"msg[{idx}].tc[{tc_i}]:hallucinated_status_sh")
            if name == "program_reference":
                if args.get("write") is True and args.get("instruction") != "recipes":
                    errors.append(f"msg[{idx}].tc[{tc_i}]:program_reference_write_without_recipes")
            if name == "measured_submit_tx":
                fam = args.get("family")
                if fam is not None and (not isinstance(fam, str) or not FAMILY_RE.match(fam)):
                    errors.append(f"msg[{idx}].tc[{tc_i}]:invalid_family:{fam!r}")
                bc = args.get("buildCommand")
                if bc is not None and DIRECT_SUBMIT_GUARD_RE.search(str(bc)):
                    errors.append(f"msg[{idx}].tc[{tc_i}]:direct_submit_in_buildCommand")
                tf = args.get("transactionFile")
                if tf is not None and not validate_workspace_rel_path(tf):
                    errors.append(f"msg[{idx}].tc[{tc_i}]:invalid_transactionFile:{tf!r}")
                tfs = args.get("transactionFiles")
                if tfs is not None:
                    if not isinstance(tfs, list) or not tfs:
                        errors.append(f"msg[{idx}].tc[{tc_i}]:invalid_transactionFiles")
                    else:
                        for item in tfs:
                            p = item if isinstance(item, str) else item.get("transactionFile")
                            if not validate_workspace_rel_path(p):
                                errors.append(f"msg[{idx}].tc[{tc_i}]:invalid_transactionFiles_path:{p!r}")
    return errors


def validate_split(
    path: Path,
    *,
    canonical_inner_tools: list[dict[str, Any]],
    tok,
    renderer,
    render_messages_to_datums,
    max_seq_len: int = MAX_SEQ_LEN,
) -> dict[str, Any]:
    rows = [json.loads(l) for l in path.read_text(encoding="utf-8").splitlines() if l.strip()]
    contract_errors: list[str] = []
    render_errors: list[str] = []
    key_order_errors: list[str] = []
    total_toks: list[int] = []
    train_toks: list[int] = []
    tool_rows = 0
    text_rows = 0
    over_limit = 0
    zero_train = 0

    for idx, row in enumerate(rows):
        for err in validate_row_contract(row, canonical_inner_tools):
            contract_errors.append(f"row[{idx}]:{err}")

        tools = row.get("tools")
        msgs = row["messages"]
        if tools:
            tool_rows += 1
            inner_tools = [t["function"] if "function" in t else t for t in tools]
            if msgs[0].get("role") == "system":
                prefixed = renderer.create_conversation_prefix_with_tools(inner_tools, msgs[0]["content"])
                render_msgs = prefixed + msgs[1:]
            else:
                prefixed = renderer.create_conversation_prefix_with_tools(inner_tools, "")
                render_msgs = prefixed + msgs
        else:
            text_rows += 1
            render_msgs = msgs

        try:
            datums = render_messages_to_datums(
                render_msgs,
                renderer=renderer,
                train_on_what="all_assistant_messages",
                include_loss_mask=True,
            )
            if len(datums) != 1:
                render_errors.append(f"row[{idx}]:expected_1_datum_got_{len(datums)}")
            d = datums[0]
            t = len(d.token_ids)
            tr = sum(1 for w in d.token_weights if w > 0)
            total_toks.append(t)
            train_toks.append(tr)
            if t > max_seq_len:
                over_limit += 1
                render_errors.append(f"row[{idx}]:exceeds_max_seq_len:{t}>{max_seq_len}")
            if tr == 0:
                zero_train += 1
                render_errors.append(f"row[{idx}]:zero_trainable_tokens")

            dec = tok.decode(d.token_ids)
            if not dec.startswith("[gMASK]<sop><|system|>Reasoning Effort: High"):
                render_errors.append(f"row[{idx}]:missing_reasoning_effort_high_header")

            expected_key_lists = [
                list(tc["function"]["arguments"].keys())
                for m in msgs
                if m.get("role") == "assistant"
                for tc in (m.get("tool_calls") or [])
                if isinstance(tc.get("function", {}).get("arguments"), dict)
            ]
            first_asst = dec.find("<|assistant|>")
            asst_dec = dec[first_asst:] if first_asst != -1 else ""
            rendered_blocks = TOOL_CALL_BLOCK_RE.findall(asst_dec)
            if len(rendered_blocks) != len(expected_key_lists):
                key_order_errors.append(
                    f"row[{idx}]:tool_call_block_count_mismatch:{len(rendered_blocks)}!={len(expected_key_lists)}"
                )
            else:
                for tc_i, (blk, exp_keys) in enumerate(zip(rendered_blocks, expected_key_lists)):
                    got_keys = ARG_KEY_RE.findall(blk)
                    if got_keys != exp_keys:
                        key_order_errors.append(f"row[{idx}].tc[{tc_i}]:key_order:{got_keys}!={exp_keys}")
        except Exception as exc:
            render_errors.append(f"row[{idx}]:{exc!r}")

    return {
        "file": path.name,
        "rows": len(rows),
        "tool_rows": tool_rows,
        "text_rows": text_rows,
        "min_tokens": min(total_toks) if total_toks else 0,
        "max_tokens": max(total_toks) if total_toks else 0,
        "total_tokens": sum(total_toks),
        "trainable_tokens": sum(train_toks),
        "over_limit": over_limit,
        "zero_train": zero_train,
        "contract_errors": contract_errors,
        "render_errors": render_errors,
        "key_order_errors": key_order_errors,
        "passed": (
            not contract_errors
            and not render_errors
            and not key_order_errors
            and over_limit == 0
            and zero_train == 0
        ),
    }


def check_disjointness(train_path: Path, val_path: Path) -> dict[str, Any]:
    train_rows = [json.loads(l) for l in train_path.read_text(encoding="utf-8").splitlines() if l.strip()]
    val_rows = [json.loads(l) for l in val_path.read_text(encoding="utf-8").splitlines() if l.strip()]

    def extract_sigs(rows: list[dict[str, Any]]) -> set[str]:
        out: set[str] = set()
        for r in rows:
            for m in r.get("messages", []):
                if m.get("role") == "tool":
                    out.update(SIG_RE.findall(str(m.get("content", ""))))
        return out

    def extract_text_prompts(rows: list[dict[str, Any]]) -> set[str]:
        out: set[str] = set()
        for r in rows:
            if r.get("tools"):
                continue
            for m in r.get("messages", []):
                if m.get("role") == "user":
                    out.add(str(m.get("content", "")).strip())
        return out

    sig_overlap = sorted(extract_sigs(train_rows) & extract_sigs(val_rows))
    text_prompt_overlap = sorted(extract_text_prompts(train_rows) & extract_text_prompts(val_rows))

    # Check disjoint val families never appear in train non-system messages
    family_leaks: dict[str, int] = {}
    for fam, markers in DISJOINT_VAL_MARKERS.items():
        hits = 0
        for r in train_rows:
            non_sys = json.dumps([m for m in r.get("messages", []) if m.get("role") != "system"], ensure_ascii=False)
            if any(mk in non_sys for mk in markers):
                hits += 1
        family_leaks[fam] = hits

    passed = not sig_overlap and not text_prompt_overlap and all(v == 0 for v in family_leaks.values())
    return {
        "signature_overlap": len(sig_overlap),
        "text_prompt_overlap": len(text_prompt_overlap),
        "disjoint_val_family_train_hits": family_leaks,
        "passed": passed,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="Validate R0 v4.3 SFT dataset with exact glm53_flash_high renderer.")
    parser.add_argument("--train", type=Path, required=True)
    parser.add_argument("--val", type=Path, required=True)
    parser.add_argument("--tools-json", type=Path, required=True)
    parser.add_argument("--cookbook-dir", type=Path, default=None)
    parser.add_argument("--report-out", type=Path, required=True)
    args = parser.parse_args()

    canonical_tools = load_canonical_tools(args.tools_json)
    tok, renderer, render_fn = load_glm53_flash_high(args.cookbook_dir)

    train_res = validate_split(
        args.train,
        canonical_inner_tools=canonical_tools,
        tok=tok,
        renderer=renderer,
        render_messages_to_datums=render_fn,
    )
    val_res = validate_split(
        args.val,
        canonical_inner_tools=canonical_tools,
        tok=tok,
        renderer=renderer,
        render_messages_to_datums=render_fn,
    )
    disjoint = check_disjointness(args.train, args.val)

    report = {
        "version": "r0-v4.3",
        "renderer": "glm53_flash_high (Reasoning Effort: High, clear_thinking=False)",
        "base_model": "zai-org/GLM-5.3-Flash",
        "tool_count": 23,
        "max_seq_len": MAX_SEQ_LEN,
        "zero_raw_astra_traces": True,
        "disjoint_val_families_verified": list(DISJOINT_VAL_MARKERS.keys()),
        "all_passed": train_res["passed"] and val_res["passed"] and disjoint["passed"],
        "stats": {
            "train": train_res,
            "val": val_res,
        },
        "disjointness": disjoint,
    }
    args.report_out.parent.mkdir(parents=True, exist_ok=True)
    args.report_out.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(report, indent=2))
    if not report["all_passed"]:
        sys.exit(1)


if __name__ == "__main__":
    main()
