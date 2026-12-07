Oh My Sol plugins v1: Claude Code and Codex

The one idea

The Solana MCP tells your agent the docs. Oh My Sol makes it prove the code runs.

The official stack (mcp.solana.com plus solana-dev-skill) feeds the agent current docs and APIs, but nothing in it runs the code on a chain. v1 brings Oh My Sol's core loop into Claude Code and Codex: the agent cannot call Solana work done until the project's tests pass on a fresh local Surfpool chain. Docs search, error decoding and the program reference are included, but they are support, not the headline. The plugin works alongside the Solana MCP (OMS already passes through to mcp.solana.com) rather than competing with it.

1. New in the oms CLI (release 0.1.5)

oms verify (the core of v1)





Usage: oms verify [--project <dir>] [--json] [--minutes <n>]



Detects a Solana project (Anchor.toml, or a Cargo workspace with a program crate). Exits 0 with "not a Solana project" otherwise.



Starts a fresh Surfpool chain, builds, deploys and runs the project's tests against it. Test command order: .oms/verify.json {"command": "..."} if present, then anchor test --skip-local-validator against the Surfpool RPC, then cargo test-sbf.



Reuse the engine's existing verifier, Surfpool and settle code. Do not write a second implementation.



Checks the toolchain first and reports sBPF v3 problems (SIMD-0500) as the failure reason when they are the cause.



Output: pass or fail, the failing test names, the first relevant error lines, and an oms diagnose explanation of the error. --json gives the same as structured data. Output is capped at 4 KB.



Default time cap 5 minutes. Tears down the chain on exit, including on timeout or Ctrl-C.



Never reads ~/.config/solana or ~/.ssh, never uses a mainnet RPC, never signs or sends a mainnet transaction. Uses a throwaway fork-only keypair.

Also in 0.1.5

oms mcp (stdio MCP server built on @modelcontextprotocol/sdk), oms diagnose -, oms program, oms error, oms login, oms logout, oms whoami.

MCP tools: verify (runs oms verify, marked not read-only), toolchain_check, decode_error (offline), diagnose (offline), program_reference, search_docs, api_lookup, idl_lookup, get_topic (the last four proxied to the hosted knowledge service), and sign_in plus account_status. Send x-oms-client (claude-plugin, codex-plugin or oms/<version>) on hosted calls.

2. Claude Code plugin (oh-my-sol@barestate, own marketplace in barestate-ai/oms)

The "prove it" Stop hook (headline, on by default)





On Stop: if the session changed files in a Solana project (git diff touches a program .rs file, tests, Anchor.toml or Cargo.toml), run oms verify --json.



On failure, return {"decision": "block", "reason": ...} with the failing tests, the error and the diagnosis, so Claude keeps working.



On pass, allow the stop and add one line: "Verified on a fresh local Solana chain."



On the first block in a session, add the edge-case brief (EDGE_CHECK_BRIEF from runtime/edge-check.ts, copied word for word by the build script): missing signer, wrong owner, bad PDA seeds or bump, overflow, close then re-init.



Loop guards: respect stop_hook_active; at most 2 blocks per session (state in ${CLAUDE_PLUGIN_DATA}); after that, allow the stop and report the failure plainly.



Silent and allowing the stop when: not a Solana project, no relevant files changed, oms is not installed (print the install hint once per session), or the user turned it off.



userConfig toggle verify_on_stop (default true), and a /oms-verify slash command to run it by hand.

Also in the plugin





.mcp.json pointing at ${CLAUDE_PLUGIN_ROOT}/bin/oms-mcp: use the installed oms at or above the pin, fall back to the pinned npx, and print the Node 22.19 and installer hint on stderr.



PostToolUse and PostToolUseFailure hook on Bash: on a failed anchor, cargo build-sbf, solana or surfpool command, run an installed oms diagnose - and return the explanation as additionalContext, capped at 2 KB. No network, no npx, silent if oms is missing.



Five skills: prove-it (run verify before saying done, read its output, fix and rerun), solana-toolchain (sBPF v3 and SIMD-0500 first), solana-errors, solana-docs (with mcp.solana.com as the fallback), oms-handoff (for big tasks: install oms and run it with the goal; never --yolo).



README that discloses every data destination, MIT LICENSE, claude plugin validate --strict in CI.

3. Codex plugin (repo marketplace, .agents/plugins/marketplace.json)

Codex plugins have no hooks, so the loop lives in the skills: prove-it tells the agent to call the verify MCP tool before it reports Solana work as done and to keep fixing until it passes, at most 2 rounds, then report plainly. Same five skills, same MCP server with OMS_CLIENT=codex-plugin, agents/openai.yaml declaring the MCP dependency. README covers the codex mcp add fallback and startup_timeout_sec = 60.

4. oms-portal (separate PR)





Confirm OMS_OPEN_SIGNUP=true in production.



Make the KNOWLEDGE_GITHUB_REQUIRED message link to the GitHub link page.



Accept the oms-mcp client id.



One migration: a client column on oms_knowledge_query, filled from the enum-checked x-oms-client header.



Log ?src= in the installer route.

5. Not in v1

No Anthropic or OpenAI directory submissions (they need remote OAuth and review; that is v2), no ChatGPT app, no PostHog events from the plugin.

6. Done means





In a fresh Claude Code with the plugin installed from the marketplace: break an Anchor test on purpose, ask Claude to finish the change, and the Stop hook blocks with the failing test and a diagnosis; Claude fixes it, and the stop passes with "Verified on a fresh local Solana chain." Record it.



The same in Codex through the prove-it skill and the verify tool. Record it.



A non-Solana repo shows no hook output at all.



oms verify has tests for pass, fail, timeout cleanup, not-a-Solana-project, and an sBPF v3 toolchain failure.



Draft PRs in barestate-ai/oms and barestate-ai/oms-portal with both recordings. Nothing published to npm, nothing submitted to a directory, nothing merged.

