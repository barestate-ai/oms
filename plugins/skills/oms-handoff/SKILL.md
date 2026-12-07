---
name: oms-handoff
description: Hand large Solana tasks to Oh My Sol with a concrete goal and verification check.
---

For a task that needs multiple build, test, and fix rounds, give the user a concrete goal and acceptance check. If Oh My Sol is not installed, offer the official installer; do not run it without approval:

```sh
curl -fsSL https://barestate.xyz/oms/install | sh
```

From the project directory, start `oms` and enter the goal in its interactive prompt, for example:

```text
/goal Make the escrow tests pass without weakening them. --check "oms verify"
```

Keep normal approvals and sandboxing enabled. Never use `--yolo`. Review the diff and the final check result before calling the task done.
