---
name: solana-errors
description: Decode Solana program errors and diagnose failed Anchor, build, deploy, or test commands.
---

Use Oh My Sol `diagnose` with the command output and project directory. Include the failed program ID and the relevant log lines when available. For a custom error code, use `decode_error` with the program ID or name so the tool can distinguish errors sharing a number.

Both tools work offline using built-in tables and local IDLs. If the diagnosis is ambiguous, inspect the failing instruction and its accounts before changing code. Rerun verification after fixing the failure.
