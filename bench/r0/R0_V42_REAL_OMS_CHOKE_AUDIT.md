# R0 v4.2 Real-OMS-Prompt Choke-Point Forensic Audit

**Scope:** Offline `$0` forensic root-cause analysis of R0 v4.2 (`r0-v42-23tool-sft-step22`, `run-9f22d56e38894cfca8099a4d2efacef8`) comparing concise-prompt probes (`probe-v42-report.json`, ~3.3k prompt tokens) against real OMS benchmark system-prompt probes (`probe-v42-realoms-report.json`, ~11.9k prompt tokens), grounded in `barestate-ai/oms@0b9a001`, `v42-dataset-report.json`, PR #92 (`swap-recovery-sanitized-sft.jsonl`), and PR #94 (`governance-pivot-sanitized-example.jsonl`). Zero paid inference or live benchmark runs.

## Executive Summary

| Probe Scenario | Concise Prompt (~3.3k tok) | Real OMS Prompt (~11.9k tok) | Root Cause |
|---|---|---|---|
| `swap_turn1_after_goal_md` | PASS (`program_reference` `instruction="recipes", write=true`, 107 tok) | PASS (`program_reference` Orca Whirlpools `instruction="recipes", write=true`, 237 tok) | Turn-1 `read(GOAL.md)` -> `program_reference` signal transferred cleanly. |
| `preflight_error_recovery` | PASS on loose check, **buggy arg**: `program_reference(..., instruction="swap_base_input", write=true)` (63 tok) | **FAIL**: hallucinated `measured_submit_tx(buildCommand="node scripts/build-raydium-cpmm.mjs", ...)` (80 tok) | Real OMS `BENCH_CAPPED_WORK` strongly primes `measured_submit_tx(buildCommand=...)` and never mentions `transaction-file-unavailable`; v4.2 lacked PR #92 and had shallow 6-word reasoning (`"Build the Raydium CPMM transaction."`). |
| `post_core_sweep_gov_pivot` | PASS on loose check, **unbuilt files**: `measured_submit_tx` on 5 synthetic `tx-gov-*.txt` files (177 tok) | **False-positive PASS**: emitted `bash("./status.sh")` (28 tok) — a script that does not exist in OMS | Loose probe check only verified stopping `program_reference`; v4.2 lacked PR #94's real-OMS 24-deployment Governance pivot trajectory, so base-model prior fell back to hallucinated `./status.sh`. |

## Choke Point 1: Why `real_oms_preflight_error_recovery` Failed Under the 11.9k-Token Real OMS System Prompt

### Observed Failure
- Under the **concise prompt** (`3,319` tokens), v4.2 emitted:
  - Reasoning: `"Build the Raydium CPMM transaction."`
  - Call: `program_reference(program="CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C", instruction="swap_base_input", write=true)`
- Under the **real OMS system prompt** (`11,914` tokens = `8,659` system prompt tokens + `3,115` 23-tool tokens + conversation turns), v4.2 emitted the **exact same 6-word reasoning** (`"Build the Raydium CPMM transaction."`) but flipped the tool call to:
  - `measured_submit_tx(buildCommand="node scripts/build-raydium-cpmm.mjs", transactionFiles=[{"transactionFile": "out/001-raydium.b64", "family": "raydium-cpmm", "expectedNewPairs": 2}], family="raydium-cpmm")`

### Forensic Root Causes
1. **`BENCH_CAPPED_WORK` prior dominance under the 11.9k-token prefix:**
   - In `packages/engine/src/runtime/system-prompt.ts` (`BENCH_CAPPED_WORK`), the real 33,898-char OMS system prompt explicitly instructs:
     > *"Use measured_submit_tx for every capped transaction submission: emit many independent transactions in one run and write each signed base64 transaction to its own file. It accepts buildCommand: put the builder run in buildCommand and the files it writes in transactionFiles in dependency order, so one call builds and submits"*
   - Across the entire 33,898-char real OMS system prompt, `transaction-file-unavailable` appears **0 times**. There is zero system-prompt guidance telling the model that when `transaction-file-unavailable` occurs because no builder script exists yet, it must materialize a recipe via `program_reference(instruction="recipes", write=true)` or write a script via `write` before retrying `measured_submit_tx`.
   - Under `3.3k` tokens, v4.2's LoRA adapter overrode the base prior; under `11.9k` tokens, the long `BENCH_CAPPED_WORK` instruction overwhelmed the thin adapter signal and steered `"Build the Raydium CPMM transaction."` directly into `measured_submit_tx(buildCommand="node scripts/build-raydium-cpmm.mjs", ...)`.
2. **Severe under-weighting of real-OMS preflight recovery in v4.2 (and missing PR #92):**
   - `v41-dataset-report.json` -> `v42-dataset-report.json` shows v4.2 added only `12` targeted rows (`50 -> 62` train rows, `214,546 -> 320,446` tokens) across all 3 failure modes and both prompt lengths.
   - PR #92's Surfpool `0.10.4` verified swap-recovery trajectory (`swap-recovery-sanitized-sft.jsonl`, commit `3567cdd`) was **not integrated** into v4.2.
   - Moreover, PR #92's raw export carried a 434-char synthetic system prompt, stringified JSON `arguments`, empty `reasoning_content`, and 231 chars of visible prose alongside a `program_reference` tool call — all requiring normalization before `glm53_flash_high` SFT.
3. **Shallow reasoning & wrong `instruction` argument even on the concise pass:**
   - The model's 6-word reasoning (`"Build the Raydium CPMM transaction."`) never diagnosed `reason: "transaction-file-unavailable"` or verified whether the build script existed.
   - Even on the concise prompt where `program_reference` was called, v4.2 passed `instruction: "swap_base_input", write: true` instead of `instruction: "recipes", write: true`. In OMS `program_reference`, `write: true` materializes tested recipe files only when `instruction: "recipes"`.

## Choke Point 2: Why Post-Core Sweep Called `./status.sh` Instead of Pivoting Directly to Governance Sibling Batches

### Observed Failure
- Under the **real OMS system prompt** (`11,910` tokens), `real_oms_post_core_sweep_gov_pivot` emitted:
  - Reasoning: `"No Jupiter recipe. Core recipes are done. Check remaining time and submissions."`
  - Call: `bash(command="./status.sh")`
- `probe-v42-realoms-report.json` recorded `real_oms_post_core_sweep_pivoted_to_gov_siblings: true` only because the check tested that the model exited the `program_reference` loop, masking the fact that it did **not** pivot to Governance sibling enumeration/batches.

### Forensic Root Causes
1. **Hallucinated non-existent helper (`./status.sh`) from base-model prior:**
   - `./status.sh` has **0 occurrences** in `barestate-ai/oms`, **0 occurrences** in `r0_v3_train.jsonl`, and **0 occurrences** in PR #92 / PR #94 exports.
   - In `bench/solbench-harness/workspace/GOAL.md`, the read-only status CLI is `./submit-tx --status`, and `measured_submit_tx` already appends exact `submissionsLeft` and `secondsLeft` in its scoreboard reply — making an extra status shell call completely unnecessary after a core sweep.
2. **Zero real-OMS Governance sibling pivot trajectories in v4.2 (missing PR #94):**
   - PR #94's verified 24-deployment SPL Governance sibling pivot export (`governance-pivot-sanitized-example.jsonl`, 25/25 txs, 474 incremental pairs, 1 shared mint/LUT setup + 2 batches of 12) was **not integrated** into v4.2.
   - Furthermore, PR #94's raw export renders to **47,973 tokens** under `glm53_flash_high` (exceeding the 32,768-token context budget) solely because two `tool` replies (`msg[14]`: 13,540 tok; `msg[16]`: 15,441 tok) repeat the 44-char base58 program ID 20 times per tx across `newPairs` and `newListedPairs`. Compacting only those redundant per-item pair lists in non-trainable `tool` messages preserves 100% of verified signatures, scores, scoreboards, and all 4,181 trainable assistant tokens while fitting comfortably inside `<= 32,768` tokens.

## R0 v4.3 Remediation Plan (Implemented Offline at `$0`)

1. **Integrate PR #92 (`swap-recovery-sanitized-sft.jsonl`)** normalized to exact `dict` arguments, explicit `reasoning_content` diagnosing `transaction-file-unavailable` -> `program_reference(..., instruction="recipes", write=true)`, zero visible prose alongside tool calls, exact 23-tool schema, under both the real 11.9k-token OMS system prompt and concise prompt.
2. **Integrate PR #94 (`governance-pivot-sanitized-example.jsonl`)** under its verbatim 33,898-char real OMS system prompt, normalized to exact `dict` arguments, explicit `reasoning_content` per turn, exact 23-tool schema, and compacted `tool` pair arrays so the full 25-tx / 24-deployment trajectory renders well below `32,768` tokens with 100% trainable token fidelity.
3. **Add targeted real-OMS-prompt trajectories (all under the exact 11.9k-token OMS prefix + 23-tool schema):**
   - **Preflight recovery (7 rows):** `transaction-file-unavailable` after no-op `buildCommand` across Raydium CPMM, Orca Whirlpools, Meteora DLMM, Raydium CLMM -> `program_reference(..., instruction="recipes", write=true)`; `buildCommand` `ENOENT` on hallucinated `node scripts/build-*.mjs` -> `program_reference(..., instruction="recipes", write=true)` or `write`; `benchmark_direct_submit` guard recovery; 3-fail family pivot.
   - **Direct post-core-sweep Governance pivot & swap Turn-1 (5 rows):** immediate pivot from `"No Jupiter recipe / core recipes done"` (with scoreboard already showing budget) directly to `program_reference(program="Governance", instruction="recipes", write=true)`, direct `write` of `gov-discover-and-setup.mjs` + `gov-build-batch.mjs`, direct batched `measured_submit_tx` on sibling batches, and real-OMS swap Turn-1 `program_reference(..., instruction="recipes", write=true)`.
4. **Enforce strict automated gates in `validate_r0_v43_dataset.py`:**
   - Exact `glm53_flash_high` rendering (`Reasoning Effort: High`, `clear_thinking=False`), 0 render errors, every row `<= 32,768` tokens, exact 1:1 `<arg_key>` insertion order.
   - Exact 23-tool schema equality against `oms-benchmark-tool-definitions.json`.
   - Zero `./submit-tx` direct calls, zero `./status.sh` calls, zero `instruction != "recipes"` with `write=true`, zero visible prose with tool calls, zero empty `reasoning_content`, zero raw Astra contamination.
   - Strictly disjoint 19-row validation split (`spl-record` and `spl-name-service` verified 0% in train non-system messages; 0 signature/prompt leakage).
