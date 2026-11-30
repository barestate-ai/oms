---
name: prove-it
description: Verify Solana project changes on a fresh local chain before reporting the work as done.
---

Before saying Solana work is done, call the Oh My Sol `verify` MCP tool with the project directory. A build or a CLI-only check does not count. If the tool is unavailable, report that verification could not run and do not claim the work is complete.

Read the verification result. If it fails, use the failing tests, errors, and diagnosis to fix the cause, then call the `verify` MCP tool again. Make at most two fix-and-rerun attempts. If verification still fails or cannot run, report that plainly, including the remaining failure; do not claim the change passed. Do not weaken tests to get a pass.
