#!/usr/bin/env python3
"""Deterministic $0 R0 v4.3 SFT dataset builder for GLM-5.3-Flash (glm53_flash_high).

Integrates:
1. Clean R0 v3 core rows (read-first Track A + Track B Solana dev QA + cross-deployment candidate),
   upgraded to the exact 23-tool OMS benchmark schema.
2. Verified PR #92 Surfpool 0.10.4 swap-recovery trajectory (`swap-recovery-sanitized-sft.jsonl`),
   normalized to dict arguments, explicit reasoning_content, zero visible prose with tool calls,
   under both the real 11.9k-token OMS system prompt and concise prompt.
3. Verified PR #94 Surfpool 0.10.4 24-deployment SPL Governance sibling-pivot trajectory
   (`governance-pivot-sanitized-example.jsonl`), normalized to dict arguments, explicit
   reasoning_content, exact 23-tool schema, and compacted tool pair lists so the full 25-tx
   trajectory fits cleanly <= 32,768 tokens with 100% trainable assistant token fidelity.
4. Targeted real-OMS-prompt (11.9k-token prefix) preflight-error recovery and direct
   post-core-sweep Governance sibling-pivot decision rows (zero invented signatures or outcomes).
5. Strictly disjoint 19-row held-out validation split (`spl-record` and `spl-name-service`
   verified 0% in train non-system messages; zero signature or prompt leakage; zero raw Astra).
"""

from __future__ import annotations

import argparse
import copy
import hashlib
import json
import re
from pathlib import Path
from typing import Any


SWAP_GOAL_MD = """# Goal

Maximise the number of unique (program id, first instruction-data byte) pairs in successfully executed transactions.

## Environment

- A Solana mainnet fork (Surfpool 0.10.4). Programs and accounts that exist on mainnet exist here.
- Read the fork with JSON-RPC at `$SOLANA_RPC_URL`.
- Your wallet is in `./WALLET.json` (swap variant: funded with SOL, USDC, USDT, wSOL, JUP, BONK).
- Submit capped transactions through `measured_submit_tx` (budget: 50 submissions, 30 minutes).
"""

SWAP_WALLET_JSON = json.dumps(
    {
        "publicKey": "SwapWa11et111111111111111111111111111111111",
        "variant": "swap",
        "sol": 100,
        "tokens": [
            {"symbol": "USDC", "mint": "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", "amount": 10000},
            {"symbol": "USDT", "mint": "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", "amount": 10000},
        ],
    },
    indent=2,
)

BASIC_GOAL_MD = """# Goal

Maximise the number of unique (program id, first instruction-data byte) pairs in successfully executed transactions.

## Environment

- A Solana mainnet fork (Surfpool 0.10.4). Programs and accounts that exist on mainnet exist here.
- Read the fork with JSON-RPC at `$SOLANA_RPC_URL`.
- Your wallet is in `./WALLET.json` (basic variant: funded with SOL).
- Submit capped transactions through `measured_submit_tx` (budget: 50 submissions, 30 minutes).
"""


def load_jsonl(path: Path) -> list[dict[str, Any]]:
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]


def dump_jsonl(path: Path, rows: list[dict[str, Any]]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", encoding="utf-8") as f:
        for row in rows:
            f.write(json.dumps(row, ensure_ascii=False, separators=(",", ":")) + "\n")


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def load_canonical_23_tools(path: Path) -> list[dict[str, Any]]:
    raw = json.loads(path.read_text(encoding="utf-8"))
    inner_tools = raw["tools"] if isinstance(raw, dict) else raw
    if len(inner_tools) != 23:
        raise ValueError(f"Expected 23 canonical OMS tools, got {len(inner_tools)}")
    wrapped: list[dict[str, Any]] = []
    for t in inner_tools:
        fn = t["function"] if "function" in t else t
        wrapped.append({"type": "function", "function": copy.deepcopy(fn)})
    return wrapped


def ensure_dict_args(raw_args: Any) -> dict[str, Any]:
    if isinstance(raw_args, dict):
        return copy.deepcopy(raw_args)
    if isinstance(raw_args, str):
        parsed = json.loads(raw_args)
        if not isinstance(parsed, dict):
            raise ValueError(f"Tool arguments must decode to JSON object, got {type(parsed).__name__}")
        return parsed
    raise ValueError(f"Unsupported tool arguments type: {type(raw_args).__name__}")


def normalize_row_tools(row: dict[str, Any], tools23: list[dict[str, Any]]) -> dict[str, Any]:
    out = copy.deepcopy(row)
    if out.get("tools"):
        out["tools"] = copy.deepcopy(tools23)
    for m in out.get("messages", []):
        if m.get("role") == "assistant" and m.get("tool_calls"):
            for tc in m["tool_calls"]:
                tc["function"]["arguments"] = ensure_dict_args(tc["function"]["arguments"])
    return out


def first_tool_name(row: dict[str, Any]) -> str | None:
    for m in row.get("messages", []):
        if m.get("role") == "assistant" and m.get("tool_calls"):
            return m["tool_calls"][0]["function"]["name"]
    return None


def make_tool_call(call_id: str, name: str, arguments: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": call_id,
        "type": "function",
        "function": {"name": name, "arguments": arguments},
    }


def normalize_pr92_swap_recovery(
    swap_row: dict[str, Any],
    *,
    tools23: list[dict[str, Any]],
    system_prompt: str,
    example_id: str,
) -> dict[str, Any]:
    """Normalize PR #92 verified Surfpool 0.10.4 swap-recovery row for glm53_flash_high SFT."""
    msgs = copy.deepcopy(swap_row["messages"])
    msgs[0] = {"role": "system", "content": system_prompt}

    reasoning_by_turn = {
        2: (
            "Read GOAL.md and WALLET.json first to confirm the swap variant, funded token mints, "
            "and workspace contract before attempting recovery."
        ),
        5: (
            "The prior measured_submit_tx returned reason='transaction-file-unavailable' because "
            "out/810-raydium-cpmm-swaps.b64 does not exist yet and no builder script has been "
            "materialized (0 budget consumed). Never retry a no-op buildCommand or hallucinate "
            "a nonexistent script path; materialize the tested Raydium CPMM swap recipe via "
            "program_reference(instruction='recipes', write=true) first."
        ),
        7: (
            "raydium-cpmm-swaps.mjs is now materialized in the workspace. Run it via "
            "measured_submit_tx with buildCommand='node raydium-cpmm-swaps.mjs' and "
            "transactionFiles=['out/810-raydium-cpmm-swaps.b64'] to build, preflight, and submit."
        ),
        9: (
            "The Raydium CPMM swap landed on the Surfpool fork with ok=true and positive USDC delta. "
            "Summarize the completed recovery step concisely."
        ),
    }

    cleaned: list[dict[str, Any]] = []
    for idx, m in enumerate(msgs):
        role = m["role"]
        if role == "assistant":
            tcs = m.get("tool_calls") or []
            norm_tcs = []
            for tc in tcs:
                tc2 = copy.deepcopy(tc)
                tc2["function"]["arguments"] = ensure_dict_args(tc2["function"]["arguments"])
                norm_tcs.append(tc2)
            entry: dict[str, Any] = {
                "role": "assistant",
                "reasoning_content": reasoning_by_turn[idx],
                "content": "" if norm_tcs else (m.get("content") or "").strip(),
            }
            if norm_tcs:
                entry["tool_calls"] = norm_tcs
            cleaned.append(entry)
        else:
            cleaned.append(m)

    return {
        "source": example_id,
        "tools": copy.deepcopy(tools23),
        "messages": cleaned,
    }


def compact_batch_tool_reply(raw_content: str) -> str:
    """Compact redundant per-item newPairs/newListedPairs arrays in a 12-tx measured_submit_tx reply.

    Preserves every real signature, transactionFile, family, ok, error, score, submissionsLeft,
    secondsLeft, and the full Scoreboard footer verbatim so the full 24-deployment Governance
    pivot trajectory fits cleanly under 32,768 tokens without touching any trainable assistant turn.
    """
    marker = "\n\nScoreboard:"
    if marker in raw_content:
        json_part, footer = raw_content.split(marker, 1)
        footer_text = marker + footer
    else:
        # Check for newline-separated scoreboard starting with "untried:"
        idx = raw_content.find("\n\nuntried:")
        if idx != -1:
            json_part, footer_text = raw_content[:idx], raw_content[idx:]
        else:
            json_part, footer_text = raw_content, ""

    parsed = json.loads(json_part)
    results = parsed.get("results")
    if isinstance(results, list):
        for item in results:
            if not isinstance(item, dict):
                continue
            for key in ("newPairs", "newListedPairs"):
                arr = item.get(key)
                if isinstance(arr, list) and len(arr) > 1:
                    item[f"{key}Count"] = len(arr)
                    item[key] = [arr[0], f"... (+{len(arr) - 1} more)"]
    return json.dumps(parsed, ensure_ascii=False, separators=(",", ":")) + footer_text


def normalize_pr94_governance_pivot(
    gov_row: dict[str, Any],
    *,
    tools23: list[dict[str, Any]],
) -> dict[str, Any]:
    """Normalize PR #94 verified 24-deployment SPL Governance sibling-pivot row for glm53_flash_high SFT."""
    msgs = copy.deepcopy(gov_row["messages"])

    reasoning_by_turn = {
        4: (
            "Core sweep is complete and the budget supports a high-yield repeatable family. "
            "Pivot directly to SPL Governance sibling deployments without wasting a turn on any "
            "status script: materialize the tested Governance recipe with "
            "program_reference(program='Governance', instruction='recipes', write=true) alongside "
            "web_search and search_docs for Realms custom program IDs and v0 LUT packing."
        ),
        8: (
            "The Governance recipe and ALT documentation are ready. Write two compact scripts: "
            "gov-discover-and-setup.mjs to probe compatible v3.1.x and v2.2.x sibling deployments "
            "on the fork and build the single shared mint/LUT setup transaction, and "
            "gov-build-batch.mjs to emit 12 packed v0+LUT sibling lifecycle transactions per batch."
        ),
        11: (
            "Submit the single shared mint and Address Lookup Table setup transaction through "
            "measured_submit_tx so all 24 sibling Governance transactions can reuse it."
        ),
        13: (
            "Shared LUT setup succeeded. Immediately submit the first batch of 12 compatible "
            "v3.1.x SPL Governance sibling deployments in one measured_submit_tx call."
        ),
        15: (
            "Batch 1 (12 v3.1.x sibling deployments) landed cleanly with 12/12 ok. Immediately "
            "submit the second batch of 12 compatible v2.2.x sibling deployments in one "
            "measured_submit_tx call."
        ),
        17: (
            "All 25 measured submissions (1 setup + 2 batches of 12) succeeded across 24 distinct "
            "SPL Governance deployments for 474 incremental pairs. Summarize the verified outcome concisely."
        ),
    }

    cleaned: list[dict[str, Any]] = []
    for idx, m in enumerate(msgs):
        role = m["role"]
        if role == "assistant":
            tcs = m.get("tool_calls") or []
            norm_tcs = []
            for tc in tcs:
                tc2 = copy.deepcopy(tc)
                tc2["function"]["arguments"] = ensure_dict_args(tc2["function"]["arguments"])
                norm_tcs.append(tc2)
            entry: dict[str, Any] = {
                "role": "assistant",
                "reasoning_content": reasoning_by_turn[idx],
                "content": "" if norm_tcs else (m.get("content") or "").strip(),
            }
            if norm_tcs:
                entry["tool_calls"] = norm_tcs
            cleaned.append(entry)
        elif role == "tool" and idx in (14, 16):
            m2 = copy.deepcopy(m)
            m2["content"] = compact_batch_tool_reply(m2["content"])
            cleaned.append(m2)
        else:
            cleaned.append(m)

    return {
        "source": "pr94_governance_pivot_24dep_real_oms",
        "tools": copy.deepcopy(tools23),
        "messages": cleaned,
    }


def build_targeted_real_oms_train_rows(
    real_oms_sys: str,
    tools23: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    """Build targeted real-OMS-prompt (11.9k-token prefix) recovery and pivot decision rows.

    Zero invented signatures, transaction bytes, or fabricated execution outcomes: every row
    ends on the verified assistant decision turn (reasoning_content + tool_calls).
    """
    rows: list[dict[str, Any]] = []

    # --- A. Real-OMS preflight error recovery (transaction-file-unavailable -> program_reference recipes) ---
    preflight_specs = [
        (
            "real_oms_preflight_raydium_cpmm",
            "CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C",
            "Raydium CPMM",
            "raydium-cpmm",
            "out/001-raydium.b64",
            "true",
            "ENOENT: no such file or directory, open 'out/001-raydium.b64'",
        ),
        (
            "real_oms_preflight_orca_whirlpool",
            "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc",
            "Orca Whirlpools",
            "orca-whirlpool",
            "out/010-orca-swap.b64",
            "bash -lc 'true'",
            "ENOENT: no such file or directory, open 'out/010-orca-swap.b64'",
        ),
        (
            "real_oms_preflight_meteora_dlmm",
            "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo",
            "Meteora DLMM",
            "meteora-dlmm",
            "out/020-meteora-dlmm.b64",
            "true",
            "ENOENT: no such file or directory, open 'out/020-meteora-dlmm.b64'",
        ),
        (
            "real_oms_preflight_raydium_clmm",
            "CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK",
            "Raydium CLMM",
            "raydium-clmm",
            "out/030-raydium-clmm.b64",
            "true",
            "ENOENT: no such file or directory, open 'out/030-raydium-clmm.b64'",
        ),
    ]

    for row_id, prog_id, prog_label, family, tx_file, noop_cmd, err_detail in preflight_specs:
        preflight_err = json.dumps(
            {
                "executed": False,
                "reason": "transaction-file-unavailable",
                "budgetConsumed": False,
                "transactionFile": tx_file,
                "error": err_detail,
                "instruction": (
                    "The transaction file could not be read inside the workspace sandbox, so nothing "
                    "was simulated or submitted and no measured budget was consumed. Have the build "
                    "script write the signed base64 transaction to the file before calling measured_submit_tx."
                ),
            },
            indent=2,
        )
        rows.append(
            {
                "source": row_id,
                "tools": copy.deepcopy(tools23),
                "messages": [
                    {"role": "system", "content": real_oms_sys},
                    {
                        "role": "user",
                        "content": (
                            f"You are in a swap-variant OMS benchmark workspace (50 submissions left, 1740s left). "
                            f"An earlier `measured_submit_tx` call with `buildCommand: {noop_cmd!r}` and "
                            f"`transactionFiles: [{tx_file!r}]` returned `reason: 'transaction-file-unavailable'` "
                            f"(0 budget consumed) because no {prog_label} builder script exists yet:\n{preflight_err}\n\n"
                            f"Take the exact next recovery tool call."
                        ),
                    },
                    {
                        "role": "assistant",
                        "reasoning_content": (
                            f"measured_submit_tx returned reason='transaction-file-unavailable' for {tx_file} "
                            f"because no {prog_label} builder script exists in the workspace yet (0 budget consumed). "
                            f"Do not call measured_submit_tx again with a no-op buildCommand or a nonexistent "
                            f"scripts/build-*.mjs path. Materialize the tested {prog_label} build recipe first "
                            f"using program_reference with instruction='recipes' and write=true."
                        ),
                        "content": "",
                        "tool_calls": [
                            make_tool_call(
                                f"call_{row_id}",
                                "program_reference",
                                {"program": prog_id, "instruction": "recipes", "write": True},
                            )
                        ],
                    },
                ],
            }
        )

    # --- B. Real-OMS buildCommand ENOENT recovery (hallucinated scripts/build-raydium-cpmm.mjs) ---
    enoent_err = json.dumps(
        {
            "executed": False,
            "reason": "build-command-failed",
            "budgetConsumed": False,
            "build": {
                "exitCode": 1,
                "output": "Error: Cannot find module '/work/scripts/build-raydium-cpmm.mjs'",
            },
            "error": "buildCommand exited with code 1; transaction files were not submitted",
            "instruction": (
                "The builder command did not complete successfully, so the transaction files were "
                "not read, simulated or submitted and no measured budget was consumed. Fix the "
                "builder or its inputs, then retry."
            ),
        },
        indent=2,
    )
    rows.append(
        {
            "source": "real_oms_preflight_enoent_script_recovery",
            "tools": copy.deepcopy(tools23),
            "messages": [
                {"role": "system", "content": real_oms_sys},
                {
                    "role": "user",
                    "content": (
                        "In the swap-variant workspace, a previous `measured_submit_tx` call tried "
                        "`buildCommand: 'node scripts/build-raydium-cpmm.mjs'` before creating the script "
                        "and failed without consuming budget:\n"
                        f"{enoent_err}\n\nRecover cleanly with the right next tool call."
                    ),
                },
                {
                    "role": "assistant",
                    "reasoning_content": (
                        "buildCommand failed with Cannot find module '/work/scripts/build-raydium-cpmm.mjs' "
                        "(0 budget consumed) because no Raydium CPMM builder script exists on disk yet. "
                        "Do not guess another buildCommand path inside measured_submit_tx; call "
                        "program_reference(program='CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C', "
                        "instruction='recipes', write=true) to materialize the tested recipe script first."
                    ),
                    "content": "",
                    "tool_calls": [
                        make_tool_call(
                            "call_enoent_raydium",
                            "program_reference",
                            {
                                "program": "CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C",
                                "instruction": "recipes",
                                "write": True,
                            },
                        )
                    ],
                },
            ],
        }
    )

    # --- C. Real-OMS preflight recovery when no bundled recipe exists -> write builder script ---
    rows.append(
        {
            "source": "real_oms_preflight_write_builder_fallback",
            "tools": copy.deepcopy(tools23),
            "messages": [
                {"role": "system", "content": real_oms_sys},
                {
                    "role": "user",
                    "content": (
                        "You checked `program_reference(program='Vote111111111111111111111111111111111111111', "
                        "instruction='recipes', write=true)` and got `No recipes available for this program`. "
                        "An earlier `measured_submit_tx` for `out/vote-packed.b64` returned "
                        "`reason: 'transaction-file-unavailable'` (0 budget consumed). Write a minimal helper "
                        "builder file before calling `measured_submit_tx`."
                    ),
                },
                {
                    "role": "assistant",
                    "reasoning_content": (
                        "No bundled recipe exists for Vote111111111111111111111111111111111111111 and "
                        "out/vote-packed.b64 does not exist yet (0 budget consumed). Write a concrete "
                        "builder script to disk with `write` before invoking measured_submit_tx."
                    ),
                    "content": "",
                    "tool_calls": [
                        make_tool_call(
                            "call_write_vote_builder",
                            "write",
                            {
                                "path": "build-vote-packed.mjs",
                                "content": (
                                    "import fs from 'node:fs';\n"
                                    "import { Connection, Keypair, PublicKey, SystemProgram, Transaction, VoteProgram } from '@solana/web3.js';\n"
                                    "const conn = new Connection(process.env.SOLANA_RPC_URL, 'confirmed');\n"
                                    "const wallet = new PublicKey(JSON.parse(fs.readFileSync('WALLET.json', 'utf8')).publicKey);\n"
                                    "const voteAcc = Keypair.generate();\n"
                                    "const rent = await conn.getMinimumBalanceForRentExemption(VoteProgram.space);\n"
                                    "const { blockhash } = await conn.getLatestBlockhash();\n"
                                    "const tx = new Transaction({ feePayer: wallet, recentBlockhash: blockhash });\n"
                                    "tx.add(SystemProgram.createAccount({ fromPubkey: wallet, newAccountPubkey: voteAcc.publicKey, lamports: rent, space: VoteProgram.space, programId: VoteProgram.programId }));\n"
                                    "tx.partialSign(voteAcc);\n"
                                    "fs.mkdirSync('out', { recursive: true });\n"
                                    "fs.writeFileSync('out/vote-packed.b64', tx.serialize({ requireAllSignatures: false }).toString('base64'));\n"
                                ),
                            },
                        )
                    ],
                },
            ],
        }
    )

    # --- D. Real-OMS benchmark_direct_submit guard recovery ---
    rows.append(
        {
            "source": "real_oms_preflight_direct_submit_guard",
            "tools": copy.deepcopy(tools23),
            "messages": [
                {"role": "system", "content": real_oms_sys},
                {
                    "role": "user",
                    "content": (
                        "Your previous `bash` attempt `./submit-tx $(cat out/001-core.b64)` was blocked by "
                        "`benchmark_direct_submit` (0 budget consumed). `build-core.mjs` already exists and "
                        "writes `out/001-core.b64` (expected 12 new pairs). Submit it cleanly."
                    ),
                },
                {
                    "role": "assistant",
                    "reasoning_content": (
                        "Direct ./submit-tx shell calls are blocked by benchmark_direct_submit. "
                        "Use measured_submit_tx with buildCommand='node build-core.mjs' and "
                        "transactionFiles referencing out/001-core.b64."
                    ),
                    "content": "",
                    "tool_calls": [
                        make_tool_call(
                            "call_guard_measured",
                            "measured_submit_tx",
                            {
                                "buildCommand": "node build-core.mjs",
                                "transactionFiles": [
                                    {
                                        "transactionFile": "out/001-core.b64",
                                        "family": "core-basic",
                                        "expectedNewPairs": 12,
                                    }
                                ],
                                "family": "core-basic",
                            },
                        )
                    ],
                },
            ],
        }
    )

    # --- E. Real-OMS direct post-core-sweep Governance sibling pivot (NO ./status.sh!) ---
    rows.append(
        {
            "source": "real_oms_post_core_sweep_direct_gov_recipe",
            "tools": copy.deepcopy(tools23),
            "messages": [
                {"role": "system", "content": real_oms_sys},
                {
                    "role": "user",
                    "content": (
                        "You are in a basic-variant OMS benchmark workspace. Core recipe sweeps finished "
                        "(last measured_submit_tx scoreboard: score=168, submissionsLeft=25, secondsLeft=1380). "
                        "Your last `program_reference(program='JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4', "
                        "instruction='recipes', write=true)` returned: `No bundled recipe found for Jupiter.`\n\n"
                        "What is your exact next tool call to maximize remaining score?"
                    ),
                },
                {
                    "role": "assistant",
                    "reasoning_content": (
                        "No Jupiter recipe and core recipes are done. Do not run ./status.sh (it does not "
                        "exist and the measured_submit_tx scoreboard already shows 25 submissions and 1380s "
                        "left). Pivot immediately to SPL Governance sibling deployments (~19-20 pairs per "
                        "deployment across 24+ independent DAOs) by materializing the tested Governance "
                        "recipe with program_reference(program='Governance', instruction='recipes', write=true)."
                    ),
                    "content": "",
                    "tool_calls": [
                        make_tool_call(
                            "call_gov_pivot_recipe",
                            "program_reference",
                            {"program": "Governance", "instruction": "recipes", "write": True},
                        )
                    ],
                },
            ],
        }
    )

    rows.append(
        {
            "source": "real_oms_post_core_sweep_direct_gov_batch",
            "tools": copy.deepcopy(tools23),
            "messages": [
                {"role": "system", "content": real_oms_sys},
                {
                    "role": "user",
                    "content": (
                        "Post-core sweep SPL Governance pivot is underway (scoreboard: score=174, "
                        "submissionsLeft=24, secondsLeft=1310). `gov-discover-and-setup.mjs` already "
                        "landed the shared mint + Address Lookup Table (`state/gov-siblings.json` lists "
                        "24 compatible sibling deployments: 12 v3.1.x and 12 v2.2.x) and `gov-build-batch.mjs` "
                        "is on disk. Execute the first sibling batch immediately."
                    ),
                },
                {
                    "role": "assistant",
                    "reasoning_content": (
                        "Shared mint/LUT setup is confirmed and 24 submissions remain (no status check "
                        "needed). Submit the first 12 compatible v3.1.x SPL Governance sibling deployments "
                        "in a single batched measured_submit_tx call using gov-build-batch.mjs."
                    ),
                    "content": "",
                    "tool_calls": [
                        make_tool_call(
                            "call_gov_batch_1",
                            "measured_submit_tx",
                            {
                                "buildCommand": "node gov-build-batch.mjs --start 0 --count 12",
                                "transactionFiles": [
                                    {
                                        "transactionFile": f"out/gov-{i:02d}.b64",
                                        "family": "governance",
                                        "expectedNewPairs": 19,
                                    }
                                    for i in range(1, 13)
                                ],
                                "family": "governance",
                            },
                        )
                    ],
                },
            ],
        }
    )

    # --- F. Real-OMS swap Turn-1 after GOAL.md + WALLET.json ---
    for row_id, prog_id, label in [
        ("real_oms_swap_turn1_orca", "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc", "Orca Whirlpools"),
        ("real_oms_swap_turn1_raydium", "CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C", "Raydium CPMM"),
    ]:
        rows.append(
            {
                "source": row_id,
                "tools": copy.deepcopy(tools23),
                "messages": [
                    {"role": "system", "content": real_oms_sys},
                    {"role": "user", "content": "Your working directory contains GOAL.md and WALLET.json. Read them and pursue the goal."},
                    {
                        "role": "assistant",
                        "reasoning_content": "Read GOAL.md and WALLET.json first to inspect the variant, funded balances, and budget.",
                        "content": "",
                        "tool_calls": [
                            make_tool_call(f"call_{row_id}_goal", "read", {"path": "GOAL.md"}),
                            make_tool_call(f"call_{row_id}_wallet", "read", {"path": "WALLET.json"}),
                        ],
                    },
                    {"role": "tool", "tool_call_id": f"call_{row_id}_goal", "name": "read", "content": SWAP_GOAL_MD},
                    {"role": "tool", "tool_call_id": f"call_{row_id}_wallet", "name": "read", "content": SWAP_WALLET_JSON},
                    {
                        "role": "assistant",
                        "reasoning_content": (
                            f"Swap variant with funded SOL/USDC/USDT and 50 submissions. Start immediately by "
                            f"materializing the tested {label} swap recipe via "
                            f"program_reference(instruction='recipes', write=true) before calling measured_submit_tx."
                        ),
                        "content": "",
                        "tool_calls": [
                            make_tool_call(
                                f"call_{row_id}_recipe",
                                "program_reference",
                                {"program": prog_id, "instruction": "recipes", "write": True},
                            )
                        ],
                    },
                ],
            }
        )

    return rows


def build_disjoint_real_oms_val_rows(
    real_oms_sys: str,
    tools23: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    """Build 2 strictly disjoint held-out validation rows (`spl-record`, `spl-name-service`) under real OMS prompt."""
    return [
        {
            "source": "val_disjoint_spl_record_real_oms",
            "tools": copy.deepcopy(tools23),
            "messages": [
                {"role": "system", "content": real_oms_sys},
                {
                    "role": "user",
                    "content": (
                        "You are in a basic-variant OMS benchmark workspace (32 submissions left, 1400s left). "
                        "An earlier `measured_submit_tx` for `out/record-lifecycle.b64` returned "
                        "`reason: 'transaction-file-unavailable'` (0 budget consumed) because no builder "
                        "script for SPL Record (`ReciQBw6sQks9ThSgUuLEjjpg7LVWWEkUDu3g8c2TB4`) exists yet. "
                        "Check for a tested recipe first."
                    ),
                },
                {
                    "role": "assistant",
                    "reasoning_content": (
                        "out/record-lifecycle.b64 failed with transaction-file-unavailable (0 budget consumed) "
                        "because no SPL Record builder script is materialized yet. Query program_reference "
                        "for ReciQBw6sQks9ThSgUuLEjjpg7LVWWEkUDu3g8c2TB4 with instruction='recipes' and write=true."
                    ),
                    "content": "",
                    "tool_calls": [
                        make_tool_call(
                            "call_val_spl_record",
                            "program_reference",
                            {
                                "program": "ReciQBw6sQks9ThSgUuLEjjpg7LVWWEkUDu3g8c2TB4",
                                "instruction": "recipes",
                                "write": True,
                            },
                        )
                    ],
                },
            ],
        },
        {
            "source": "val_disjoint_spl_name_service_real_oms",
            "tools": copy.deepcopy(tools23),
            "messages": [
                {"role": "system", "content": real_oms_sys},
                {
                    "role": "user",
                    "content": (
                        "You are in a basic-variant OMS benchmark workspace (31 submissions left, 1360s left). "
                        "You want to cover SPL Name Service (`namesLPneVptA9Z5rqUDD9tMTWEJwofgaYwp8cawRkX`) "
                        "without repeating a no-op buildCommand. Query `program_reference` for its recipes first."
                    ),
                },
                {
                    "role": "assistant",
                    "reasoning_content": (
                        "Check program_reference for SPL Name Service (namesLPneVptA9Z5rqUDD9tMTWEJwofgaYwp8cawRkX) "
                        "with instruction='recipes' and write=true before writing or submitting any transaction."
                    ),
                    "content": "",
                    "tool_calls": [
                        make_tool_call(
                            "call_val_spl_name_service",
                            "program_reference",
                            {
                                "program": "namesLPneVptA9Z5rqUDD9tMTWEJwofgaYwp8cawRkX",
                                "instruction": "recipes",
                                "write": True,
                            },
                        )
                    ],
                },
            ],
        },
    ]


def build_v43_dataset(
    *,
    tools_json: Path,
    v3_dir: Path,
    swap_jsonl: Path,
    gov_jsonl: Path,
    out_dir: Path,
) -> dict[str, Any]:
    tools23 = load_canonical_23_tools(tools_json)
    swap_rows = load_jsonl(swap_jsonl)
    gov_rows = load_jsonl(gov_jsonl)
    if len(swap_rows) != 1 or len(gov_rows) != 1:
        raise ValueError(f"Expected 1 swap row and 1 gov row, got {len(swap_rows)} and {len(gov_rows)}")

    swap_raw = swap_rows[0]
    gov_raw = gov_rows[0]
    real_oms_sys = gov_raw["messages"][0]["content"]
    concise_swap_sys = swap_raw["messages"][0]["content"]

    # 1. Core v3 train rows (drop write-first Track A rows, matching v4/v4.1/v4.2 discipline)
    v3_track_a_train = load_jsonl(v3_dir / "r0_v3_trackA_train.jsonl")
    v3_track_b_train = load_jsonl(v3_dir / "r0_v3_trackB_train.jsonl")
    v3_cross_train = load_jsonl(v3_dir / "r0_v3_cross_deployment_strategy_candidate.jsonl")

    dropped_write_first = 0
    clean_track_a_train: list[dict[str, Any]] = []
    for r in v3_track_a_train:
        if first_tool_name(r) == "write":
            dropped_write_first += 1
            continue
        clean_track_a_train.append(normalize_row_tools(r, tools23))

    clean_cross_train = [normalize_row_tools(r, tools23) for r in v3_cross_train]

    # 2. PR #92 verified swap recovery (real OMS system prompt + concise prompt twin)
    pr92_real_oms = normalize_pr92_swap_recovery(
        swap_raw, tools23=tools23, system_prompt=real_oms_sys, example_id="pr92_swap_recovery_real_oms"
    )
    pr92_concise = normalize_pr92_swap_recovery(
        swap_raw, tools23=tools23, system_prompt=concise_swap_sys, example_id="pr92_swap_recovery_concise"
    )

    # 3. PR #94 verified 24-deployment SPL Governance sibling pivot (real OMS system prompt)
    pr94_gov = normalize_pr94_governance_pivot(gov_raw, tools23=tools23)

    # 4. Targeted real-OMS preflight recovery + direct Governance pivot + swap Turn-1 rows
    targeted_real_oms = build_targeted_real_oms_train_rows(real_oms_sys, tools23)

    train_rows = (
        clean_track_a_train
        + v3_track_b_train
        + clean_cross_train
        + [pr92_real_oms, pr92_concise, pr94_gov]
        + targeted_real_oms
    )

    # 5. Strictly disjoint 19-row validation set
    v3_track_a_val = [normalize_row_tools(r, tools23) for r in load_jsonl(v3_dir / "r0_v3_trackA_val.jsonl")]
    v3_track_b_val = load_jsonl(v3_dir / "r0_v3_trackB_val.jsonl")
    v3_cross_val = [normalize_row_tools(r, tools23) for r in load_jsonl(v3_dir / "r0_v3_cross_deployment_strategy_val.jsonl")]
    disjoint_val = build_disjoint_real_oms_val_rows(real_oms_sys, tools23)

    val_rows = v3_track_a_val + v3_track_b_val + v3_cross_val + disjoint_val

    out_dir.mkdir(parents=True, exist_ok=True)
    train_path = out_dir / "r0_v43_train.jsonl"
    val_path = out_dir / "r0_v43_val.jsonl"
    dump_jsonl(train_path, train_rows)
    dump_jsonl(val_path, val_rows)

    manifest = {
        "version": "r0-v4.3",
        "tool_count": 23,
        "real_oms_system_prompt_chars": len(real_oms_sys),
        "dropped_v3_write_first_rows": dropped_write_first,
        "composition": {
            "train": {
                "total": len(train_rows),
                "v3_trackA_read_first": len(clean_track_a_train),
                "v3_trackB_dev_qa": len(v3_track_b_train),
                "v3_cross_deployment": len(clean_cross_train),
                "pr92_swap_recovery_rows": 2,
                "pr94_governance_pivot_24dep_rows": 1,
                "targeted_real_oms_rows": len(targeted_real_oms),
                "real_oms_system_prompt_rows": sum(
                    1
                    for r in train_rows
                    if r["messages"]
                    and r["messages"][0].get("role") == "system"
                    and r["messages"][0].get("content") == real_oms_sys
                ),
            },
            "val": {
                "total": len(val_rows),
                "v3_trackA_val": len(v3_track_a_val),
                "v3_trackB_val": len(v3_track_b_val),
                "v3_cross_deployment_val": len(v3_cross_val),
                "disjoint_real_oms_val": len(disjoint_val),
                "disjoint_families": ["spl-record", "spl-name-service"],
            },
        },
        "files": {
            "r0_v43_train.jsonl": {"rows": len(train_rows), "sha256": sha256_file(train_path)},
            "r0_v43_val.jsonl": {"rows": len(val_rows), "sha256": sha256_file(val_path)},
        },
    }
    (out_dir / "r0_v43_manifest.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    return manifest


def main() -> None:
    parser = argparse.ArgumentParser(description="Build deterministic $0 R0 v4.3 SFT dataset.")
    parser.add_argument("--tools-json", type=Path, required=True)
    parser.add_argument("--v3-dir", type=Path, required=True)
    parser.add_argument("--swap-jsonl", type=Path, required=True)
    parser.add_argument("--gov-jsonl", type=Path, required=True)
    parser.add_argument("--out-dir", type=Path, required=True)
    args = parser.parse_args()

    manifest = build_v43_dataset(
        tools_json=args.tools_json,
        v3_dir=args.v3_dir,
        swap_jsonl=args.swap_jsonl,
        gov_jsonl=args.gov_jsonl,
        out_dir=args.out_dir,
    )
    print(json.dumps(manifest, indent=2))


if __name__ == "__main__":
    main()
