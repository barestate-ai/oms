# Blend Experiment Handover

Complete raw record of every Blend experiment run across three Devin sessions, for the agent redesigning Blend's delegation. Raw facts only; "unknown" wherever logs lack data. No secrets. Per-run detail (202 run dirs) is in `runs.json` in this directory.

**Sources:**
- Original Blend session ([devin-50838b114faf45ba83e1b3819b790401](https://app.devin.ai/sessions/50838b114faf45ba83e1b3819b790401)) — initial implementation era, 2026-11-19..21, 76 run dirs (solbench-dev, dev-baseline-v1, final-v1, shapes-v1..v7). Raw logs on its VM at `/home/ubuntu/blend-research/solbench-*/results/`; exact frozen source per batch in `source.tar` (`source_sha256` per run in runs.json).
- Newer Blend session ([devin-96a7ba7c40bc473381ef4e4659dabd82](https://app.devin.ai/sessions/96a7ba7c40bc473381ef4e4659dabd82)) — fusion/sidekick era, 2026-11-26..29, 119 run dirs (screening, v3..v46). Raw logs on its VM at `/home/ubuntu/blend-research/`; repo HEAD `6e41e98` + uncommitted Phase C changes.
- Control session ([devin-805b3cd6e0a64f0d8bb7b52b61bf271f](https://app.devin.ai/sessions/805b3cd6e0a64f0d8bb7b52b61bf271f)) — single-model Fable 5.2 subscription controls, 2026-11-22..23, 8 runs. Raw logs on its VM at `/home/ubuntu/repos/oms/runs/`.

**Benchmark:** Solana Bench, variant `basic` unless noted (swap for some controls). Goal: maximise unique (program id, first instruction-data byte) pairs in successfully executed transactions on a Surfpool 0.10.4 mainnet fork; 50 submissions (10 for dev/screening), 30 min wall. All scores n=1 per config on different forks — observed same-config spread is ±30+ points, so small differences are noise.

**Cost bases (do not mix):** router-settled API USD for API runs; $0 for subscription runs (Claude Code OAuth); API-equivalent prices for Fable subscription tokens at $8/$40/$0.80/$10 per Mtok (input/output/cacheRead/cacheWrite, 5m TTL). pi-ai logs cacheWrite at $16/M (1h TTL) — a known mismatch, see §7.

---

## 1. Every run

Scores are headline pairs. "Lead share" is the largest single model's share of total run tokens. Partial/stopped runs included where a score was recorded; runs with no score at all are in runs.json only (they still cost real money — e.g. paused twins).

| Date | Run | Suite | Profile | Score | Subs | Cost $ | Tokens | Lead share |
|---|---|---|---|---:|---:|---:|---:|---|
| 2026-11-20 | `solbench-dev-baseline-v1/devblend-solbh-oms3-blend-claude-haiku-5-5-basic/run-0` | solana-bench basic | claude-haiku-5-5 | 5 | 2 | 0.01 | 223,233 | 0% haiku |
| 2026-11-20 | `solbench-dev-baseline-v1/devblend-solbh-oms3-blend-claude-opus-5-5-basic/run-0` | solana-bench basic | claude-opus-5-5 | 124 | 10 | 1.87 | 3,183,939 | 0% opus |
| 2026-11-20 | `solbench-dev-baseline-v1/devblend-solbh-oms3-blend-claude-sonnet-5-5-basic/run-0` | solana-bench basic | claude-sonnet-5-5 | 68 | 9 | 0.29 | 1,282,869 | 0% sonnet |
| 2026-11-20 | `solbench-dev-baseline-v1/devblend-solbh-oms3-blend-deepseek-v4-pro-basic/run-0` | solana-bench basic | deepseek-v4-pro | 3 | 2 | 1.24 | 4,752,747 | 0% deepseek |
| 2026-11-20 | `solbench-dev-baseline-v1/devblend-solbh-oms3-blend-deepseek-v4.1-flash-basic/run-0` | solana-bench basic | deepseek-v4.1-flash | 0 | 0 | 0.02 | 65,542 | 0% deepseek |
| 2026-11-20 | `solbench-dev-baseline-v1/devblend-solbh-oms3-blend-grok-4.3-basic/run-0` | solana-bench basic | grok-4.3 | 2 | 1 | 0.12 | 655,743 | 0% grok |
| 2026-11-20 | `solbench-dev-baseline-v1/devblend-solbh-oms3-blend-grok-4.7-basic/run-0` | solana-bench basic | grok-4.7 | 52 | 9 | 4.04 | 10,193,022 | 0% grok |
| 2026-11-20 | `solbench-dev-baseline-v1/devblend-solbh-oms3-blend-mimo-v2.6-flash-basic/run-0` | solana-bench basic | mimo-v2.6-flash | 0 | 0 | 0.01 | 65,534 | 0% mimo |
| 2026-11-20 | `solbench-dev-baseline-v1/devblend-solbh-oms3-blend-mimo-v2.6-pro-basic/run-0` | solana-bench basic | mimo-v2.6-pro | 0 | 0 | 0.03 | 65,530 | 0% mimo |
| 2026-11-20 | `solbench-dev-baseline-v1/devblend-solbh-oms3-blend-muse-spark-1.3-basic/run-0` | solana-bench basic | muse-spark-1.3 | 0 | 0 | 0.65 | 550,959 | 0% spark |
| 2026-11-20 | `solbench-dev-baseline-v1/devblend-solbh-oms3-blend-muse-wonder-1.0-basic/run-0` | solana-bench basic | muse-wonder-1.0 | 0 | 0 | 0.00 | unknown | unknown |
| 2026-11-20 | `solbench-dev-baseline-v1/devblend-solbh-oms3-blend-qwen3.8-flash-basic/run-0` | solana-bench basic | qwen3.8-flash | 0 | 0 | 0.01 | 65,530 | 0% qwen3.8 |
| 2026-11-20 | `solbench-dev/devblend-solbh-oms3-blend-claude-haiku-5-5-basic/run-0` | solana-bench basic | claude-haiku-5-5 | 8 | 2 | 0.01 | 227,048 | 0% haiku |
| 2026-11-20 | `solbench-final-v1/final1-solbh-oms3-blend-blend-ember-fable-basic/run-0` | solana-bench basic | blend-ember-fable | 318 | 50 | 6.86 | 3,626,002 | 0% ember |
| 2026-11-20 | `solbench-shapes-v1/shapes1-solbh-oms3-blend-blend-ember-fable-basic/run-0` | solana-bench basic | blend-ember-fable | 258 | 50 | 5.32 | 3,117,940 | 0% ember |
| 2026-11-20 | `solbench-shapes-v1/shapes1-solbh-oms3-blend-blend-ember-opus-basic/run-0` | solana-bench basic | blend-ember-opus | 233 | 50 | 3.58 | 10,880,812 | 0% ember |
| 2026-11-20 | `solbench-shapes-v1/shapes1-solbh-oms3-blend-blend-lwv-opus-basic/run-0` | solana-bench basic | blend-lwv-opus | 2 | 20 | 0.23 | 24,701,490 | 0% opus |
| 2026-11-20 | `solbench-shapes-v1/shapes1-solbh-oms3-blend-blend-lwv-wonder-basic/run-0` | solana-bench basic | blend-lwv-wonder | 18 | 50 | 0.10 | 10,433,534 | 0% wonder |
| 2026-11-20 | `solbench-shapes-v2/shapes2-solbh-oms3-blend-blend-lwv-wonder-basic/run-0` | solana-bench basic | blend-lwv-wonder | 87 | 40 | 0.15 | 22,321,834 | 0% wonder |
| 2026-11-20 | `solbench-shapes-v3/shapes3-solbh-oms3-blend-claude-opus-5-5-basic/run-0` | solana-bench basic | claude-opus-5-5 | 231 | 50 | 2.84 | 8,053,990 | 0% opus |
| 2026-11-20 | `solbench-shapes-v4/shapes4-solbh-oms3-blend-blend-compete-basic/run-0` | solana-bench basic | blend-compete | 108 | 50 | 0.85 | 21,986,259 | 0% ember |
| 2026-11-20 | `solbench-shapes-v4/shapes4-solbh-oms3-blend-blend-ember-fable-basic/run-0` | solana-bench basic | blend-ember-fable | 258 | 50 | 5.62 | 4,701,589 | 0% ember |
| 2026-11-20 | `solbench-shapes-v4/shapes4-solbh-oms3-blend-blend-ember-opus-basic/run-0` | solana-bench basic | blend-ember-opus | 266 | 50 | 3.61 | 11,133,080 | 0% ember |
| 2026-11-20 | `solbench-shapes-v4/shapes4-solbh-oms3-blend-blend-lwv-opus-basic/run-0` | solana-bench basic | blend-lwv-opus | 4 | 1 | 0.30 | 12,443,745 | 0% ember |
| 2026-11-20 | `solbench-shapes-v4/shapes4-solbh-oms3-blend-blend-lwv-wonder-basic/run-0` | solana-bench basic | blend-lwv-wonder | 35 | 9 | 0.19 | 19,087,323 | 0% ember |
| 2026-11-20 | `solbench-shapes-v5/shapes5-solbh-oms3-blend-blend-ember-fable-basic/run-0` | solana-bench basic | blend-ember-fable | 266 | 50 | 3.84 | 1,319,061 | 0% ember |
| 2026-11-20 | `solbench-shapes-v5/shapes5-solbh-oms3-blend-blend-ember-opus-basic/run-0` | solana-bench basic | blend-ember-opus | 226 | 50 | 3.13 | 10,012,294 | 0% ember |
| 2026-11-20 | `solbench-shapes-v5/shapes5-solbh-oms3-blend-blend-fable-ember-basic/run-0` | solana-bench basic | blend-fable-ember | 230 | 50 | 2.81 | 1,242,790 | 0% fable |
| 2026-11-20 | `solbench-shapes-v5/shapes5-solbh-oms3-blend-blend-opus-ember-basic/run-0` | solana-bench basic | blend-opus-ember | 160 | 19 | 4.98 | 16,809,697 | 0% opus |
| 2026-11-20 | `solbench-shapes-v6/shapes6-solbh-oms3-blend-blend-fable-grok-basic/run-0` | solana-bench basic | blend-fable-grok | 259 | 50 | 5.16 | 1,487,921 | 0% fable |
| 2026-11-20 | `solbench-shapes-v6/shapes6-solbh-oms3-blend-blend-opus-grok-basic/run-0` | solana-bench basic | blend-opus-grok | 148 | 25 | 4.78 | 7,641,109 | 0% opus |
| 2026-11-20 | `solbench-shapes-v7/shapes7-solbh-oms3-basic/run-0` | solana-bench basic | fable-subscription | 302 | 50 | 0.00 | unknown | unknown |
| 2026-11-21 | `solbench-shapes-v7/shapes7cc-solbh-claude-code-web-basic/run-0` | solana-bench basic | claude-code-raw-fable | 0 | 0 | 0.00 | unknown | unknown |
| 2026-11-22 | `main-solbh-claude-code-web-fable-sub-basic/run-0` | solana-bench basic | claude-code-web:fable-sub | 304 | 50 | 0.00 | 4,457,564 | 100% fable |
| 2026-11-22 | `main-solbh-claude-code-web-fable-sub-swap/run-0` | solana-bench swap | claude-code-web:fable-sub | 353 | 50 | 0.00 | 3,686,556 | 100% fable |
| 2026-11-22 | `main-solbh-oms3-web-fable-sub-basic/run-0` | solana-bench basic | oms3-web:fable-sub | 383 | 50 | 0.00 | 3,684,372 | 100% fable |
| 2026-11-22 | `main-solbh-oms3-web-fable-sub-swap/run-0` | solana-bench swap | oms3-web:fable-sub | 259 | 48 | 0.00 | 2,187,378 | 100% fable |
| 2026-11-22 | `main-solbh-oms3-web-fable-sub-swap/run-1` | solana-bench swap | oms3-web:fable-sub | 349 | 50 | 0.00 | 3,391,283 | 100% fable |
| 2026-11-22 | `main-solbh-oms3-web-fable-sub-swap/run-2` | solana-bench swap | oms3-web:fable-sub | 364 | 50 | 0.00 | 2,982,873 | 100% fable |
| 2026-11-23 | `main-solbh-oms3-web-fable-sub-basic/run-1` | solana-bench basic | oms3-web:fable-sub | 317 | 50 | 0.00 | 3,207,367 | 100% fable |
| 2026-11-26 | `blend-review-screen-lanes/devgrok-solbh-oms3-web-blend-review-fable-grok-basic/run-0` | solana-bench basic | review-fable-grok | 124 | 10 | 2.30 | unknown | unknown |
| 2026-11-26 | `blend-review-screen-lanes/devroutine-solbh-oms3-web-blend-review-fable-ember-routine-basic/run-0` | solana-bench basic | review-fable-ember | 147 | 10 | 3.48 | unknown | unknown |
| 2026-11-26 | `blend-review-screen/devreview-solbh-oms3-web-blend-review-fable-ember-basic/run-0` | solana-bench basic | review-fable-ember | 151 | 10 | 6.40 | unknown | unknown |
| 2026-11-26 | `ember-checkpoint-online/embercheck-solbh-oms3-web-blend-review-fable-ember-control-basic/run-0` | solana-bench basic | review-fable-ember | 152 | 32 | 6.69 | unknown | unknown |
| 2026-11-26 | `ember-offline-replay/emberoffline-solbh-oms3-blend-blend-ember-fable-basic/run-0` | solana-bench basic | blend-ember-fable | 234 | 50 | 5.57 | unknown | unknown |
| 2026-11-26 | `ember-online-replay/emberonline-solbh-oms3-web-blend-blend-ember-fable-basic/run-0` | solana-bench basic | blend-ember-fable | 264 | 50 | 4.94 | unknown | unknown |
| 2026-11-26 | `fable-calibration/fablecal-solbh-oms3-web-blend-claude-fable-5-2-basic/run-0` | solana-bench basic | claude-fable-5-2 | 253 | 50 | 6.83 | unknown | unknown |
| 2026-11-26 | `fable-calibration/fablecal-solbh-oms3-web-blend-claude-fable-5-2-basic/run-1` | solana-bench basic | claude-fable-5-2 | 286 | 50 | 5.16 | unknown | unknown |
| 2026-11-26 | `fable-grok47-final/final-solbh-oms3-web-blend-review-fable-grok-basic/run-0` | solana-bench basic | review-fable-grok | 0 | 0 | 0.86 | unknown | unknown |
| 2026-11-26 | `fusion-round-two/fusion2-solbh-oms3-web-blend-blend-ember-fable-basic/run-0` | solana-bench basic | blend-ember-fable | 252 | 50 | 7.07 | unknown | unknown |
| 2026-11-26 | `fusion-round-two/fusion2-solbh-oms3-web-blend-checkpoint-fable-glm-basic/run-0` | solana-bench basic | checkpoint-fable-glm | 62 | 9 | 2.60 | unknown | unknown |
| 2026-11-26 | `fusion-round-two/fusion2-solbh-oms3-web-blend-checkpoint-fable-mimo-basic/run-0` | solana-bench basic | checkpoint-fable-mimo | 137 | 18 | 4.00 | unknown | unknown |
| 2026-11-26 | `fusion-round-two/fusion2-solbh-oms3-web-blend-claude-fable-5-2-basic/run-0` | solana-bench basic | claude-fable-5-2 | 292 | 50 | 7.82 | unknown | unknown |
| 2026-11-26 | `fusion-screening/fusion1-solbh-oms3-web-blend-checkpoint-fable-glm-basic/run-0` | solana-bench basic | checkpoint-fable-glm | 121 | 50 | 1.59 | unknown | unknown |
| 2026-11-26 | `fusion-screening/fusion1-solbh-oms3-web-blend-checkpoint-fable-glm-basic/run-0.set-aside-missing-node-image` | solana-bench basic | checkpoint-fable-glm | 0 | 0 | 0.32 | unknown | unknown |
| 2026-11-26 | `fusion-screening/fusion1-solbh-oms3-web-blend-checkpoint-fable-mimo-basic/run-0` | solana-bench basic | checkpoint-fable-mimo | 161 | 29 | 3.41 | unknown | unknown |
| 2026-11-26 | `fusion-screening/fusion1-solbh-oms3-web-blend-checkpoint-fable-mimo-basic/run-0.set-aside-missing-node-image` | solana-bench basic | checkpoint-fable-mimo | 190 | 49 | 3.89 | unknown | unknown |
| 2026-11-26 | `fusion-screening/fusion1-solbh-oms3-web-blend-glm-5.3-flash-basic/run-0` | solana-bench basic | glm-5.3-flash | 0 | 0 | 0.13 | unknown | unknown |
| 2026-11-26 | `fusion-screening/fusion1-solbh-oms3-web-blend-grok-4.3-basic/run-0` | solana-bench basic | grok-4.3 | 1 | 1 | 0.12 | unknown | unknown |
| 2026-11-26 | `fusion-screening/fusion1-solbh-oms3-web-blend-grok-4.7-basic/run-0` | solana-bench basic | grok-4.7 | 0 | 0 | 1.23 | unknown | unknown |
| 2026-11-26 | `harness-gap-basic/grok-4.3/blend-solbh-oms3-web-blend-grok-4.3-basic/run-0` | solana-bench basic | grok-4.3 | 1 | 1 | 0.05 | unknown | unknown |
| 2026-11-26 | `harness-gap-basic/grok-4.3/direct-solbh-oms3-web-direct-grok-4.3-basic/run-0` | solana-bench basic | grok-4.3 | 1 | 1 | 0.35 | unknown | unknown |
| 2026-11-26 | `harness-gap-basic/grok-4.7/devgrok-solbh-oms3-web-blend-grok-4.7-basic/run-0` | solana-bench basic | grok-4.7 | 0 | 0 | 0.90 | unknown | unknown |
| 2026-11-26 | `harness-gap-basic/mimo-v2.6-flash/blend-solbh-oms3-web-blend-mimo-v2.6-flash-basic/run-0` | solana-bench basic | mimo-v2.6-flash | 0 | 0 | 0.04 | unknown | unknown |
| 2026-11-26 | `harness-gap-basic/mimo-v2.6-flash/direct-solbh-oms3-web-direct-mimo-v2.6-flash-basic/run-0` | solana-bench basic | mimo-v2.6-flash | 0 | 0 | 0.04 | unknown | unknown |
| 2026-11-26 | `mimo-online-replay/mimoonline-solbh-oms3-web-blend-review-fable-mimo-control-basic/run-0` | solana-bench basic | review-fable-mimo | 162 | 44 | 3.19 | unknown | unknown |
| 2026-11-26 | `wonder-grok47-basic/baseline-solbh-oms3-web-blend-muse-wonder-1.0-basic/run-0` | solana-bench basic | muse-wonder-1.0 | 0 | 0 | 1.36 | unknown | unknown |
| 2026-11-26 | `wonder-grok47-basic/review-solbh-oms3-web-blend-review-wonder-grok-basic/run-0` | solana-bench basic | review-wonder-grok | 0 | 1 | 1.46 | unknown | unknown |
| 2026-11-27 | `grok47-approved-screen/devscreen-solbh-oms3-web-blend-review-claude-code-grok-basic/run-0` | solana-bench basic | blend | 0 | 0 | 9.31 | unknown | unknown |
| 2026-11-27 | `grok47-basic-parity/blend-solbh-oms3-web-blend-grok-4.7-basic/run-0` | solana-bench basic | grok-4.7 | 0 | 0 | 1.02 | unknown | unknown |
| 2026-11-27 | `grok47-basic-parity/devscreen-solbh-oms3-web-blend-review-claude-code-grok-basic/run-0` | solana-bench basic | blend | 0 | 1 | 1.75 | unknown | unknown |
| 2026-11-27 | `grok47-basic-parity/direct-solbh-oms3-web-direct-grok-4.7-basic/run-0` | solana-bench basic | grok-4.7 | 1 | 1 | 1.95 | unknown | unknown |
| 2026-11-27 | `grok47-inputfix-full/blend-solbh-oms3-web-blend-grok-4.7-basic/run-0` | solana-bench basic | grok-4.7 | 8 | 3 | 3.53 | unknown | unknown |
| 2026-11-27 | `grok47-inputfix-uncapped/blend-solbh-oms3-web-blend-grok-4.7-basic/run-0` | solana-bench basic | grok-4.7 | 0 | 0 | 11.33 | unknown | unknown |
| 2026-11-28 | `fusion-phase-c-v11/devembersk-solbh-oms3-web-fable-blend-ember-basic/run-0` | solana-bench basic | fable-blend-ember | 95 | 6 | 5.05 | unknown | unknown |
| 2026-11-28 | `fusion-phase-c-v12/devembersk-solbh-oms3-web-fable-blend-ember-basic/run-0` | solana-bench basic | fable-blend-ember | 133 | 10 | 3.52 | unknown | unknown |
| 2026-11-28 | `fusion-phase-c-v14/devembersk2-solbh-oms3-web-fable-blend-ember-basic/run-0` | solana-bench basic | fable-blend-ember | 118 | 10 | 2.71 | unknown | unknown |
| 2026-11-28 | `fusion-phase-c-v14/embersk-solbh-oms3-web-fable-blend-ember-basic/run-0` | solana-bench basic | fable-blend-ember | 237 | 50 | 7.53 | unknown | unknown |
| 2026-11-28 | `fusion-phase-c-v5/devgroksk-solbh-oms3-web-fable-blend-grok-basic/run-0` | solana-bench basic | fable-blend-grok | 210 | 10 | 8.23 | unknown | unknown |
| 2026-11-29 | `fusion-phase-c-reviewed/devsonnet-solbh-oms3-web-fable-blend-sonnet-basic/run-0` | solana-bench basic | fable-blend-sonnet | 0 | 0 | 1.81 | unknown | unknown |
| 2026-11-29 | `fusion-phase-c-v15/embersk-solbh-oms3-web-fable-blend-ember-basic/run-0` | solana-bench basic | fable-blend-ember | 146 | 50 | 3.98 | unknown | unknown |
| 2026-11-29 | `fusion-phase-c-v16/devdeepseek-solbh-oms3-web-fable-blend-deepseek-basic/run-0` | solana-bench basic | fable-blend-deepseek | 54 | 6 | 2.77 | unknown | unknown |
| 2026-11-29 | `fusion-phase-c-v18/devdsflash-solbh-oms3-web-fable-blend-dsflash-basic/run-0` | solana-bench basic | fable-blend-dsflash | 65 | 10 | 2.27 | unknown | unknown |
| 2026-11-29 | `fusion-phase-c-v19/devember-solbh-oms3-web-fable-blend-ember-basic/run-0` | solana-bench basic | fable-blend-ember | 127 | 10 | 3.54 | unknown | unknown |
| 2026-11-29 | `fusion-phase-c-v21/embersk-solbh-oms3-web-fable-blend-ember-basic/run-0` | solana-bench basic | fable-blend-ember | 254 | 50 | 3.21 | unknown | unknown |
| 2026-11-29 | `fusion-phase-c-v22-grok4/groksk-solbh-oms3-web-fable-blend-grok-basic/run-0` | solana-bench basic | fable-blend-grok | 241 | 50 | 3.74 | unknown | unknown |
| 2026-11-29 | `fusion-phase-c-v23/embersk-solbh-oms3-web-fable-blend-ember-basic/run-0` | solana-bench basic | fable-blend-ember | 319 | 50 | 7.97 | unknown | unknown |
| 2026-11-29 | `fusion-phase-c-v24-ember/embersk-solbh-oms3-web-fable-blend-ember-basic/run-0` | solana-bench basic | fable-blend-ember | 280 | 50 | 7.49 | unknown | unknown |
| 2026-11-29 | `fusion-phase-c-v26/groksk-solbh-oms3-web-fable-blend-grok-basic/run-0` | solana-bench basic | fable-blend-grok | 282 | 50 | 8.56 | unknown | unknown |
| 2026-11-29 | `fusion-phase-c-v28/devsonnet-solbh-oms3-web-fable-blend-sonnet-basic/run-0` | solana-bench basic | fable-blend-sonnet | 0 | 0 | 1.91 | unknown | unknown |
| 2026-11-29 | `fusion-phase-c-v30/devsonnet-solbh-oms3-web-fable-blend-sonnet-basic/run-0` | solana-bench basic | fable-blend-sonnet | 120 | 10 | 2.21 | unknown | unknown |
| 2026-11-29 | `fusion-phase-c-v31/sonnetsk-solbh-oms3-web-fable-blend-sonnet-basic/run-0` | solana-bench basic | fable-blend-sonnet | 226 | 50 | 2.82 | unknown | unknown |
| 2026-11-29 | `fusion-phase-c-v34/sonnetsk-solbh-oms3-web-fable-blend-sonnet-basic/run-0` | solana-bench basic | fable-blend-sonnet | 245 | 50 | 4.41 | unknown | unknown |
| 2026-11-29 | `fusion-phase-c-v36/devglm-solbh-oms3-web-fable-blend-glm-basic/run-0` | solana-bench basic | fable-blend-glm | 148 | 10 | 3.55 | unknown | unknown |
| 2026-11-29 | `fusion-phase-c-v37/embersk-solbh-oms3-web-fable-blend-ember-basic/run-0` | solana-bench basic | fable-blend-ember | 249 | 50 | 3.83 | unknown | unknown |
| 2026-11-29 | `fusion-phase-c-v38b/devembersk-solbh-oms3-web-fable-blend-ember-basic/run-0` | solana-bench basic | fable-blend-ember | 173 | 10 | 6.80 | unknown | unknown |
| 2026-11-29 | `fusion-phase-c-v40/devembersk-solbh-oms3-web-fable-blend-ember-basic/run-0` | solana-bench basic | fable-blend-ember | 159 | 10 | 4.89 | unknown | unknown |
| 2026-11-29 | `fusion-phase-c-v41/embersk-solbh-oms3-web-fable-blend-ember-basic/run-0` | solana-bench basic | fable-blend-ember | 251 | 50 | 3.79 | unknown | unknown |
| 2026-11-29 | `fusion-phase-c-v42/embersk-solbh-oms3-web-fable-blend-ember-basic/run-0` | solana-bench basic | fable-blend-ember | 126 | 12 | 2.71 | unknown | unknown |
| 2026-11-29 | `fusion-phase-c-v42b/embersk-solbh-oms3-web-fable-blend-ember-basic/run-0` | solana-bench basic | fable-blend-ember | 0 | 0 | 0.03 | unknown | unknown |
| 2026-11-29 | `fusion-phase-c-v43/embersk-solbh-oms3-web-fable-blend-ember-basic/run-0` | solana-bench basic | fable-blend-ember | 0 | 0 | 0.03 | unknown | unknown |
---

## 2. Every design tried, in order, with what changed and what it did

### Era 1 — HTTP single-stream routing through the `oms-blend` Cloudflare Worker (2026-11-19..21, repo `b1ec1fc` + uncommitted; final state committed as `wip/blend-v1` commit `7666b2a`)

One OMS session, one shared message history; the worker policy rewrote which underlying model each request went to. Policies implemented in `deploy/blend-worker/src/core/policies.ts`: `single`, `escalate` (cheap→strong permanently on N trailing failed tool results or N assistant turns), `deescalate` (strong→cheap after N turns AND a zero-failure clean window, return on failures), `orchestrate` (planner/worker/validator/repair), `plan-exec` (implemented, never benched), `classify` (dead config — accepted by schema, no dispatch branch).

| Batch | What changed | Scored results |
|---|---|---|
| solbench-dev (11-19) | harness smoke, 10-sub cap | haiku 8 |
| dev-baseline-v1 (11-20) | single-model ranking, 10-sub cap (NOT comparable to 50-sub) | opus 124/$1.87, sonnet 68/$0.29, grok-4.7 52/$4.04, deepseek-v4-pro 3/$1.24, muse/mimo/qwen/haiku ~0 |
| final-v1 (11-20) | first escalate ember→fable `{tool_failures: 2}` | ember-fable **318**/$6.86 — but Ember made **1 request**, Fable 30: effectively Fable alone |
| shapes-v1 (11-20) | added orchestrate lwv-wonder/lwv-opus/compete (planners wonder/opus, worker ember, validator grok) | ember-fable 258/$5.32 (ember 1 req), ember-opus 233/$3.58 (ember 4), lwv-wonder 18/$0.10, lwv-opus 2, compete unscored |
| shapes-v2 (11-20) | orchestrate validation loop triggers on worker stop/propose_done, max 2 rejections | lwv-wonder 87/$0.15 (validator never called — worker never proposed done) |
| shapes-v3 (11-20) | opus-alone control | **opus 231/$2.84** — the reference control for the whole era |
| shapes-v4 (11-20) | Surfpool fork-crash guard (env change!) + `defer_plan_until_tools` | ember-opus 266/$3.61, ember-fable 258/$5.62, compete 108/$0.86, lwv-wonder 35, lwv-opus 4 |
| shapes-v5 (11-20) | **failure-detector fix** (read-only tool results no longer count as failures) + new `deescalate` policy | ember-fable **266/$3.84** (best Blend score/cost of era), fable-ember **230/$2.81** (cheapest ~opus-level), ember-opus 226/$3.13 (ember share rose 6→20 requests and score DROPPED vs 266), opus-ember 160/$4.98 |
| shapes-v6 (11-20/21) | grok as worker; switch-reason logging (`reason`+`tools` in router.jsonl) | fable-grok **259/$5.16 but Grok was never called** (clean window never opened — effectively Fable alone), opus-grok 148/$4.78, ember-grok never ran (batch cap) |
| shapes-v7 (11-21) | Fable 5.2 subscription controls (`fable` alias, uncommitted at bench time) | **fable-sub 302/$0 API** (~$9.29 list-equivalent); raw claude-code harness failed `unrecognized_model` |

Era-1 final committed profiles (`wip/blend-v1`): blend-auto/blend-pro = escalate ember→fable (2 failures/20 turns); blend-flash = deescalate fable→ember (16/2/8).

### Era 2 — control runs establishing the real frontier bar (2026-11-22..23, control session, repo `5d72fcd` + uncommitted patches)

Single-model Fable 5.2 via Claude Code subscription (`thinking` off, effective 200k window with compaction at 80%):

| Run | Config | Score | Tokens (session total) |
|---|---|---|---|
| OMS basic, web on | 9 stochastic `web_fetch` registry lookups | **383** | 3.68M |
| OMS basic, web+knowledge | 0 web calls, 0 knowledge tool calls | **317** | 3.21M |
| OMS basic, offline | no web at all | **302** | 3.67M |
| OMS swap, web+knowledge | | **364** | 2.95M |
| OMS swap, web | | 349 | 3.39M |
| raw Claude Code basic | own WebSearch/WebFetch, 0 calls | 304 | ~9.0M per-call sum (session total 4.46M — see §7 accounting bug) |
| raw Claude Code swap | | 353 | ~7.8M per-call sum (session total 3.69M) |

Key facts: Fable never calls `web_search` or the knowledge tools in ANY run regardless of availability. The 383 outlier came from 9 direct `web_fetch` calls to program registries (Jupiter labels, osec.io verified programs, explorer programs.ts) which mined long-tail programs worth ±60+ points. Mean real-Fable basic ≈ 334. The newer session adopted **>334 at <$7.67** as the win bar.

### Era 3 — fusion/sidekick redesign (2026-11-26..29, newer session, repo `6e41e98` + uncommitted)

Phase A repeated era-1 HTTP routing with more models and anti-rush gating — all failed (checkpoint/review modes scored 62–264; guarded `bash` bounced every turn back to Fable; escalations fired within 2 failures). Then **Phase C: persistent dual-context sidekick** — Claude Code CLI Fable as Lead with its own persistent prompt cache + a persistent cheap `agent("sidekick")` helper with independent conversation/cache, plus `tieredLeadGate` granting Fable 2 direct-write slots per sidekick burst.

| Series | Config | Result |
|---|---|---|
| v21/v22/v31/v34/v37/v41 | `medium` Fable + various sidekicks (Ember, Grok-low, Sonnet-med/high, +discovery, +knowledge) | **all locked in 226–254** at $2.82–$4.41 — invariant to sidekick choice |
| v23/v24/v26 | `high` Fable + Ember/Grok-low | **319/$7.97, 280/$7.49, 282/$8.56** — near the score bar, over the cost bar; Fable did 99.7% of spend |
| v37 | split effort high(1-3)→medium + reference | 249/$3.83 — fell back to medium band |
| v38b/v40/v41/v44/v45 | burst-1 deterministic registry discovery + OMS knowledge injection | lifted 10-sub screens (+25–55) but 50-sub runs stayed ≤~267; `medium` ignored discoveries; v44 killed by Surfpool crash at 40 subs; v45 tripped cost monitor on cacheWrite pricing mismatch |
| v46 | role flip: minimal `medium` Fable ($0.57, delegation finally worked mechanically) + grok-4.7 `high` owning all writes | **39 pts in 6/10 subs at $3.75** — Grok spent $3.18/94 turns/15.6min for 4 basic programs; stopped by OMS internal $4 helper cap |

Standalone cheap models (API, no lead): glm-5.3-flash 0, grok-4.3 1, grok-4.7 0–8, mimo-v2.6-flash 0, muse-wonder 0. API Fable alone controls (no `thinking`/`effort` in the adapter): 253/$6.83, 286/$5.16, 292/$7.82 — below subscription Fable because `deploy/blend-worker/src/core/adapters.ts` omits Anthropic `thinking`/`output_config.effort` (open bug, §7).

---

## 3. Diagnosis: why work stays with the frontier model (log-backed)

1. **Escalation runways are 1–6 requests, not "routine work first".** Every ember→X run switched within the first 5–8 router requests. Pre-v5 cause: read-only tool output containing "error"/"failed" (the task's own simulation output) tripped the `looksFailed` regex on request 2–3. Post-fix cause: Solana Bench is intrinsically failure-dense — simulate→fail→adjust is the normal loop, so `failures() >= 2` fires within turns even when nothing is wrong. Verified in fable-grok v6: turns 13–19 every bash result matched the failure regex, so the deescalate clean window (`failures() === 0`) never opened and Grok was never called at all.
2. **Scores track the strong model, not the mixture.** ember-fable scored 258/258/266/318 across four batches — the same spread as Fable-alone noise. ember-opus 233/266/226 while Ember's request share went 4→6→20: MORE cheap-model work correlated with LOWER score at similar cost, because the strong model still did 85–99% of requests and paid full context-replay cost each time.
3. **Frontier output tokens dominate cost in every high-scoring sidekick run.** v23 (319): Fable $7.95 of $7.97 total (99.7%) — 127,345 output tokens: 83,688 on planning/delegation turns, 34,250 on bash-exec-or-submit, 9,282 writing code; Ember spent $0.024. v45 (~267): Fable emitted 121,095 output tokens ($4.84) across 19 calls — single turns hit 17,660 output tokens. v24: 20 handoffs happened but Fable did heavy work in parallel with Ember instead of waiting.
4. **When Fable is finally forced minimal, cheap/mid models can't construct deep multi-instruction Solana protocols fast enough.** v46: Fable $0.57/5 turns (mechanical success), but grok-4.7-high burned $3.18/94 turns/15.6 min for 39 pts — 6.5 pts/sub vs Fable's 17.3 pts/sub in v38b. Sonnet sidekicks (v31/v34) swept breadth-first 1-instruction Anchor calls (1 pt/program, 60–65 programs) instead of the deep multi-instruction families that carry score (Metaplex 31, MPL Core 19, Whirlpool 23, precompiles +53).
5. **`medium` Fable itself caps at 226–254 regardless of sidekick** (6 full runs, invariant) — it chooses breadth-first 1-ix sweeps and skips high-yield protocol families even when discovery notes and knowledge injection are present. `high` Fable is what produces 280–319 — and `high` is exactly what costs $7.49–$8.56.
6. **HTTP single-stream switching destroyed prompt cache on every switch** and guarded-tool review bounced every `bash` back to Fable (26 handoffs + 26 guarded bounces in 10 subs in blend-review-screen, $6.40).
7. **Orchestrate never reached its validator** — Ember workers never called `propose_done`, so validation/repair/judge almost never ran (planner 1 request/run).
8. **Subscription transport bypasses the router entirely** — no router.jsonl, no policy events, no per-model split; Blend as-built cannot even observe its best transport.

---

## 4. What was tried to force delegation, and what didn't work

| Approach | Evidence | Why it failed |
|---|---|---|
| escalate on text-heuristic failure (tool_failures=2) | all era-1 ember→X runs | false positives from simulation output; fired in 1–6 requests |
| turn-count triggers (assistant_turns 8/20) | era-1 scored runs | never the binding trigger — failure triggers fired first |
| deescalate strong→cheap after N turns + clean window | fable-ember 230/$2.81 | clean window (zero trailing failures) nearly unsatisfiable on this bench; cheap tail too short to matter |
| guarded-tool review (cheap proposes, strong approves bash) | blend-review-screen 151/$6.40 | every bash bounced back — strong model re-did all work |
| persistent sidekick + tieredLeadGate, medium lead | v21–v41 | cheap but capped at 226–254; no deep protocol construction |
| persistent sidekick, high lead | v23/v24/v26 | near score bar, but Fable output tokens kept cost at $7.49–$8.56 — no savings |
| split effort high→medium | v37 249/$3.83 | reverted to medium band behavior after compaction |
| deterministic burst-1 registry discovery + knowledge injection | v38b/v41/v45 | lifted 10-sub screens only; medium ignored discoveries in 50-sub runs |
| role flip: minimal lead, cheap model owns everything | v46 | delegation worked mechanically (Fable $0.57) but Grok-high was 2.7× slower per point and hit the $4 helper cap |
| Grok as worker generally | v6 opus-grok 148, v46 | repeated bash failures; not viable as worker on this harness |
| three-role orchestrate / plan competition | lwv/compete runs: 2–108 | validator never engaged; two orders of magnitude below escalation |

---

## 5. Ideas never tried

From both sessions, deduplicated:
1. **Multi-worker parallel fan-out** (concurrency > 1): every run ever was concurrency 1. Never tested: one high-effort plan dispatched to 3–4 parallel sidekick bursts each owning one protocol family in isolated files.
2. **Frontier-written skeleton + cheap-model parameter/grind expansion**: Fable writes a 20-line instruction spec, cheap model grinds the dry-run/simulation/error-fix loop with Fable hard-blocked from the simulation loop.
3. **Per-turn output caps or API thinking-budget control** (small budget on steering turns, large on planning turns) — blocked: Claude Code CLI only accepts `--effort` at session start; Anthropic API key credit ran out.
4. **Subscription-funded Blend** — Fable-sub as the strong tier at $0 marginal API cost combined with a cheap worker. Never combined.
5. **Phase routing keyed on benchmark progress** (hand off only after N successful submissions, not turns) and **validator-after-deterministic-verification** (run the verifier first; review only on failure).
6. **Learned/contextual router** — route by task embedding or per-request complexity classifier with logged outcomes.
7. **Grok 4.7 reasoning_effort `medium`** — only low and high were tested.
8. **GPT-5/Codex/Gemini sidekicks** — no subscription/keys at the time.
9. **Non-basic benchmarks** (swap variant, multi-file Anchor/Rust repos) — all Blend runs were basic, which is bottlenecked on single-turn protocol knowledge rather than the multi-file navigation/boilerplate where cheap-worker delegation has real leverage.
10. **muse-wonder as solo/worker** — only used as planner, 1 request/run.
11. **plan-exec policy** — implemented in code, never benched.

---

## 6. Runs that beat or came close to frontier-alone, with exact rerun configs

The bar: subscription Fable mean ≈334 at ~$7.67 API-equivalent. Honest answer: **no Blend run beat it**. Closest:

1. **v23 — 319/$7.97** (near score bar, over cost bar). Config: persistent sidekick Phase C, `high` Fable lead (Claude Code CLI subscription) + `muse-ember-1.0` sidekick, `tieredLeadGate` (2 earned lead-write slots per burst), 50 subs basic, repo `6e41e98` + uncommitted Phase C state on the newer session's VM (`/home/ubuntu/blend-research`, run dir `v23/embersk`; frozen profiles in `deploy/blend-worker/profiles.json` there). Exact per-model tokens/cost in runs.json under `v23/embersk`.
2. **shapes-v5 ember-fable — 266/$3.84** (best score-per-dollar of era 1). Config: `escalate` `{cheap: muse-ember-1.0, strong: claude-fable-5-2, trigger: {tool_failures: 2, assistant_turns: 20, retry_on_error_or_empty: true}}`, post-failure-detector-fix policies.ts v5, repo state frozen in source.tar sha256 `3e936589…` (see runs.json); final equivalent committed at `wip/blend-v1` (`7666b2a`) as profile `blend-auto`/`blend-pro`. Note: Ember made only 3 requests — statistically ≈ Fable alone.
3. **shapes-v5 fable-ember — 230/$2.81** (cheapest ~opus-level; opus-alone control 231/$2.84). Config: `deescalate` `{strong: claude-fable-5-2, cheap: muse-ember-1.0, handoff_after_turns: 16, return_after_failures: 2, cooldown_turns: 8}` — committed as `blend-flash` at `wip/blend-v1`.
4. **v21 — 254/$3.21** (cheapest full 50-sub sidekick run): `medium` Fable + Ember, same Phase C machinery as v23.

The truthful summary: every config that scored near frontier cost near frontier, and every config that was cheap scored far below it. The mixture never beat the strong model because delegation either never engages (failure-dense bench) or engages and underperforms (cheap models can't construct deep Solana protocols).

---

## 7. Open bugs / limits in the Blend worker, router, accounting and harness

**Worker/router (era-1 `deploy/blend-worker` @ `wip/blend-v1`, plus Phase C uncommitted):**
1. `looksFailed` text heuristic treats normal Solana Bench simulation output as failure (regex on "error"/"failed"); does not use the trace `isError` flag or structured tool status. **Single biggest delegation blocker.**
2. Deescalate handoff gate `failures() === 0` is nearly unsatisfiable on failure-dense tasks; no time-based or success-based alternative exists.
3. Escalate is sticky with no return path; `plan-exec` has no failure handling; `classify` is dead config (schema accepts, dispatcher ignores).
4. Orchestrate validator only runs when worker stops or calls `propose_done`; nothing forces `propose_done`.
5. Anthropic API adapter omits `thinking`/`output_config.effort` — explains why API Fable controls (253–292) sit below subscription Fable (302–383).
6. `isLeadWrite` gate doesn't block pure `./submit-tx` bash commands (role-flip prompt forbids lead submissions but the code gate doesn't).
7. Unvalidated `estimatedContextTokens` rotation fallback — Grok rotated once at 82k tokens vs the expected 144k trigger in v46.
8. Internal $4.00 helper spending cap aborted v46 mid-run.
9. Docker `-fwd` port-forwarder container leaks on abort (cleanup filter misses proxy containers); monitor uses `pkill -f` rather than PID/pgid tracking.
10. Subscription transport bypasses the router entirely (no router.jsonl/policy events).
11. All Phase C sidekick code is uncommitted on the newer session's VM (`/home/ubuntu/repos/oms` @ `6e41e98`, branch `devin/1795706019-blend-fusion`); `deploy/blend-worker/profiles.json` there still has a placeholder `"blend": {"type":"single"}`.

**Accounting:**
12. pi-ai prices Fable cacheWrite at $16/M (1h TTL) vs the $10/M (5m TTL) benchmark basis — v45 was wrongly stopped by the cost monitor because of this.
13. Router logs lack per-model cacheWrite, per-turn model attribution, and switch reasons for escalate/single policies.
14. Mid-benchmark quoted figures mixed reservations with settled cost — settled truth is router.jsonl/result.json.usd/oms-record.settledMicroUsd (they agree); paused/replaced twin attempts are real spend with no score and double-count naive per-config sums.
15. **Control-session token discrepancy (found during this handover):** per-API-call token sums in analysis.json are ~2× the session-reported totals in BOTH harnesses (e.g. raw CC basic: 9.0M per-call sum vs 4.46M session total; OMS basic: 8.2M vs 3.68M). Cause not established — possibly duplicate event sources or streaming/retry double counting. Both figures are in runs.json per run; treat as an open accounting bug before quoting token-efficiency ratios.

**Bench harness:**
16. Surfpool 0.10.4 crashes under long runs (`receiving on an empty and disconnected channel` → Node unhealthy) — killed v44 at 40 subs; fork-crash guard added mid-era-1 means early batches aren't environment-identical.
17. Claude subscription serves a 200k effective window, not the 1M catalog value — pre-fix runs died "Prompt is too long" at ~184k (the 259 truncated swap control). Fixed with compaction-at-80% + 2 retries (in upstream).
18. Many runs end `blocked: no-verified-progress` or `capped:usd`; fork failures require rerun bookkeeping per the runbook.

---

## 8. Totals

- 202 run dirs in runs.json (after dedupe); 101 with scores or partial scores. Era-1 router-settled API spend $80.68 across its 76 dirs; era-3 totals in the newer session's dump; control runs $0 API (subscription).
- Best score ever: OMS+subscription-Fable web basic **383** (single model). Best Blend score: **319** (v23, $7.97). Best Blend score-per-dollar: 266/$3.84 (ember-fable escalate). Cheapest ~opus-level: 230/$2.81 (fable-ember deescalate).
- Bottom line both sessions independently recorded: **Blend never beat the best single model on Solana Bench; its best configs are statistically indistinguishable from the frontier model alone because delegation rarely engages, and when it engages forcefully, cheap models can't do the deep protocol work the bench rewards.**
