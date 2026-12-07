---
name: solana-toolchain
description: Diagnose Anchor or Solana build-toolchain problems, especially sBPF v3 and SIMD-0500.
---

Start with the Oh My Sol `toolchain_check` tool. If sBPF v3 or SIMD-0500 is implicated, resolve the reported SBF builder, platform-tools, or architecture mismatch before changing program logic. Use the exact remedy from the check for this project's versions, not a blind toolchain upgrade.

After applying the remedy, rerun the check, then use `verify` to build and test on a fresh local chain.
