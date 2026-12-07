# Oh My Sol for Codex

Oh My Sol builds and tests Solana projects on a fresh local Surfpool chain. Install the plugin from the Barestate marketplace:

```sh
codex plugin marketplace add barestate-ai/oms
codex plugin add oh-my-sol@barestate
```

For a local checkout, pass the repository path to `codex plugin marketplace add` instead. Start a new Codex session in your Solana project and use the `prove-it` skill to verify changes before calling the work done. There is no Stop hook in the Codex plugin.

The bundled MCP wrapper prefers OMS at or above its release pin on `PATH`. Install OMS with `curl -fsSL https://barestate.xyz/oms/install | sh`. If an eligible OMS isn't installed, the wrapper uses pinned `npx` and requires Node.js 22.19 or newer.

## Manual MCP setup

If your Codex installation doesn't load plugin-bundled MCP servers, install OMS locally, then run:

```sh
codex mcp add oms --env OMS_CLIENT=codex-plugin -- oms mcp
```

In the resulting `[mcp_servers.oms]` table in `~/.codex/config.toml`, set:

```toml
startup_timeout_sec = 60
tool_timeout_sec = 330
```

The second setting gives `verify` time to finish its default five-minute run. Restart Codex after changing the configuration.

## Where data goes

| Action | Destination and data |
| --- | --- |
| Verify | Builds and runs project code locally on a fresh loopback Surfpool RPC with a throwaway wallet, not mainnet. The build runs inside the macOS Seatbelt sandbox with no network, writes only to `target/` and `Cargo.lock`, and no toolchain installs or switches; if it needs any of those, verification fails and asks you to run the build yourself once. Without Seatbelt (Linux host mode) verification refuses to build rather than run unconfined. |
| Diagnose, decode, or reference lookup | Local only. Diagnosis and error decoding use the supplied output or error and may read local IDLs. Program reference and toolchain checks also run locally. Tool results are returned to Codex. |
| Hosted knowledge | `https://barestate.xyz/oms/api/knowledge/mcp` receives tool arguments (search text and filters, API name and package, program and item, or topic), an OMS account bearer token, and `x-oms-client: codex-plugin`. The tools don't automatically upload files, full logs, or repositories. A custom OMS knowledge endpoint receives these requests instead if configured. |
| Device sign-in | OMS requests a device code at `https://barestate.xyz/oms/api/auth/device/code` and polls `/api/auth/device/token` with the device code and client ID `oms-mcp`. You open `https://barestate.xyz/oms/device` in your browser and enter the user code. OMS uses `/api/me` with the account token to check identity and status. Account requests also send `x-oms-client: codex-plugin`. OMS stores the resulting session locally. |
| Installation and npm fallback | Codex fetches the remote marketplace and plugin from GitHub unless you use a local checkout. The optional OMS installer is fetched from `https://barestate.xyz/oms/install`. The wrapper's `npx` fallback sends package/version requests and ordinary request metadata for pinned `@barestate/oms` to the configured npm registry (normally `https://registry.npmjs.org`). |
| Optional official Solana MCP | The docs skill points to [mcp.solana.com](https://mcp.solana.com) if you have configured it. That service receives the arguments you send to its tools. |

Codex handles its own conversations and model requests, including tool context, through the model provider you configure. If you hand work off to the standalone OMS agent, that separate session uses the model and services configured in OMS. The plugin doesn't emit its own analytics events.
