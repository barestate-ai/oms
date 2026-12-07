# Oh My Sol for Claude Code

Prove Solana changes against a fresh local Surfpool chain before Claude stops. Install the plugin from the Barestate marketplace:

```text
/plugin marketplace add barestate-ai/oms
/plugin install oh-my-sol@barestate
```

Install OMS with `curl -fsSL https://barestate.xyz/oms/install | sh` to enable the hooks. The MCP server uses OMS at or above the bundled release pin from `PATH` when available; its pinned fallback requires Node.js 22.19 or newer. Run `/oh-my-sol:oms-verify` to verify by hand. Set the plugin's `verify_on_stop` option to false to disable automatic verification.

## Where data goes

| Action | Destination and data |
| --- | --- |
| Stop hook | Reads Git paths and hashes relevant pre-existing dirty files. The Git baseline, hashes, and hook counters stay in Claude Code's local plugin data directory. |
| Verify | Builds and runs project code locally against a fresh loopback Surfpool RPC with a throwaway wallet, not mainnet. The build runs inside the macOS Seatbelt sandbox with no network, writes only to `target/` and `Cargo.lock`, and no toolchain installs or switches; if it needs any of those, verification fails and asks you to run the build yourself once. Without Seatbelt (Linux host mode) verification refuses to build rather than run unconfined. |
| Diagnose, decode, or reference lookup | Local only. The Bash hook pipes failed command output to installed `oms diagnose -`; diagnosis and error decoding read local IDLs. The bounded diagnosis is returned to Claude's context. Program reference and toolchain checks also run locally. |
| Hosted knowledge | `https://barestate.xyz/oms/api/knowledge/mcp` receives tool arguments (search text and filters, API name and package, program and item, or topic), an OMS account bearer token, and `x-oms-client: claude-plugin`. The tools do not automatically upload files, full logs, or the repository. If you configure a custom OMS knowledge endpoint, those requests go there instead. |
| Device sign-in | OMS requests a device code at `https://barestate.xyz/oms/api/auth/device/code` and polls `/api/auth/device/token` with the device code and client ID `oms-mcp`. You open `https://barestate.xyz/oms/device` in your browser and enter the user code. OMS uses `/api/me` with the account token to check identity and status; account requests also send `x-oms-client: claude-plugin`. The resulting session is stored locally by OMS. |
| Installation and npm fallback | The optional installer is fetched from `https://barestate.xyz/oms/install`. If no current OMS binary is installed, the MCP wrapper uses `npx` to run the pinned version of `@barestate/oms`; npm can send package/version requests and ordinary request metadata to its configured registry (normally `https://registry.npmjs.org`). The Bash and Stop hooks never run npx. |
| Optional official Solana MCP | The docs skill points to [mcp.solana.com](https://mcp.solana.com) as a fallback if you have configured it. That service receives the arguments you send to its tools. |

Claude Code handles its own conversations and model requests, including any context returned by a hook or tool. If you hand a task off to the standalone OMS agent, that separate session uses the model and services you configure in OMS. The plugin does not emit its own analytics events.
