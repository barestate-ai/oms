# Oh My Sol

**Oh My Sol is a terminal coding agent built for Solana. Run the model you already use and get more Solana work done, checked on a local chain, behind guardrails you can read.**

1. **More Solana work done, on fewer tokens.** Run the same model in OMS and in its own lab's harness, and OMS comes out ahead on every model tested. On Solana Bench it outscores Codex CLI and Claude Code while using fewer tokens (377 vs 273 for Codex CLI on GPT-6.1 Sol with 26% fewer input tokens per run and 46% fewer per point, and 383 vs 304 for Claude Code on Claude Fable with 59% fewer tokens in basic and 62% fewer in swap). On fresh Solana tasks it passes more runs (96% vs 76% on GPT-6.1 Sol) with 42% to 62% fewer input tokens per solved task. [Benchmarks](#benchmarks)
2. **"Done" means the code runs.** The model can't close its own task. You pin the requirements and tests up front, in files the agent can't edit. An independent checker runs them on a fresh local Solana chain, and only a pass settles the task. [How a task closes](#when-a-task-is-done)
3. **Guardrails you can read.** On macOS each command runs in a Seatbelt sandbox: writes stay in the worktree, temp files and build caches, `~/.ssh`, `~/.config/solana`, keypair files and the keychain are unreadable, and the only network destination is the local chain. On Linux you approve every shell command, and `oms run --sandbox docker` runs task commands in an offline container for repos you don't trust. Agent commands never see your API keys, and mainnet transactions come back to you to sign. YOLO mode, which you opt into, turns off the sandbox and approvals. [Security](#security-guardrails)

Also in the box: Claude Code, Codex or API-key models, a chat and workbench in one terminal, built-in Solana program references and error decoding, a local chain you can rewind, helper agents, and token, spend and time limits.

### Install on macOS, Linux x64 or WSL 2 x64

```sh
curl -fsSL https://barestate.xyz/oms/install | sh
# Or:
brew install barestate-ai/tap/oms
```

### Quickstart

1. Install OMS with either command above.
2. Open a new shell, change to your Anchor project, and run `oms`.
3. Run `/connect` and `/model` to use a Codex or Claude subscription or another supported provider. [Try a first checked task](docs/quickstart.md).

![OMS rejects a failing local Solana account check, then closes the task after the fix passes](https://raw.githubusercontent.com/barestate-ai/oms/master/.github/assets/oms-verifier-demo.gif)

*From a real OMS run: the pinned check rejects a local account fixture with the wrong balance, then passes after the agent fixes it.*

<div align="center">

<img src="https://raw.githubusercontent.com/barestate-ai/oms/main/.github/assets/banner.jpg" alt="Oh My Sol" width="100%">

[![npm](https://img.shields.io/npm/v/@barestate/oms?color=744123&label=npm)](https://www.npmjs.com/package/@barestate/oms)
[![downloads](https://img.shields.io/npm/dm/@barestate/oms?color=744123)](https://www.npmjs.com/package/@barestate/oms)
[![CI](https://img.shields.io/github/actions/workflow/status/barestate-ai/oms/ci.yml?branch=main&label=CI)](https://github.com/barestate-ai/oms/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-744123)](LICENSE)
[![Node](https://img.shields.io/badge/node-%E2%89%A522.19-744123?logo=nodedotjs&logoColor=white)](https://nodejs.org)
[![Platform](https://img.shields.io/badge/platform-macOS%20%7C%20Linux%20%7C%20WSL%202-744123)](#install)
<br>
[![Solana Bench](https://img.shields.io/badge/Solana%20Bench-377%20vs%20273%20Codex%20CLI-392b1f?logo=solana&logoColor=white)](#benchmarks)
[![Claude Code](https://img.shields.io/badge/vs%20Claude%20Code-2%C3%97%20on%20Sonnet%205.5-392b1f?logo=anthropic&logoColor=white)](#benchmarks)
[![Ask DeepWiki](https://deepwiki.com/badge.svg)](https://deepwiki.com/barestate-ai/oms)

[Website](https://barestate.xyz/oh-my-sol) · [Docs](https://barestate.xyz/docs) · [Benchmarks](https://barestate.xyz/docs/benchmarks/overview) · [DeepWiki](https://deepwiki.com/barestate-ai/oms)

</div>

## Install

macOS, Linux and WSL2. Pick one:

**curl (recommended)** — installs Node, Git, Solana CLI and Surfpool as needed:

```sh
curl -fsSL https://barestate.xyz/oms/install | sh
```

Open a new shell, then run `oms` in your project folder. OMS installs privately under `~/.oms`; Solana CLI uses the official Anza installer and its default location under `~/.local/share/solana`. No sudo is needed except when installing Git on Linux. On macOS, finish the Command Line Tools prompt if Git is missing, then rerun. Rerun to upgrade OMS. Set `OMS_HOME` to change the OMS install directory, `OMS_VERSION` to pin a release, `OMS_NO_MODIFY_PATH=1` to leave shell config alone, `OMS_SKIP_SOLANA=1` to skip Solana CLI installation, or `OMS_SKIP_DOCTOR=1` to defer Surfpool installation.

**Homebrew** — installs Node, Git and Solana CLI:

```sh
brew install barestate-ai/tap/oms
```

**npm / npx** — bring Node >=22.19.0, Git and Solana CLI:

```sh
npm install -g @barestate/oms --ignore-scripts --no-audit --no-fund
oms
# Or run without a global install:
npx @barestate/oms
```

The first launch installs Surfpool 1.7.0 and checks its SHA-256. `oms doctor --install` does the same on its own.

To update, run `oms update` (`oms update --check` only looks). It upgrades the same way you installed: the curl installer and npm in place, Homebrew through `brew upgrade`. `oms version` prints what you have. OMS does not look for releases by itself; set `OMS_UPDATE_CHECK=1` to be told about a newer one after you close it.

## Scripts and CI

```sh
oms exec "why does anchor test fail?"
anchor test 2>&1 | oms exec "explain this failure" -
oms exec --json --spend-usd 1 "review the vault program" > result.json
```

Each run is a new conversation unless you add `--continue`. It uses the model you set up in OMS, or `--provider` and `--model`. The exit code is 0 only when the reply finished. Nobody can approve commands, so any command that would need approval is refused unless you pass `--yolo`, which runs commands without asking and without the sandbox.

## The batteries

- **Solana references.** Programs, instructions and accounts, built in and offline.
- **Error decoding.** `/error 0xbc4` names a program error from Anchor, System and SPL tables and from your own IDL.
- **A local chain.** Surfpool runs beside every session. `/chain`, `/airdrop`, `/tx` and `/rewind` drive it.
- **Toolchain repair.** OMS resolves Anchor and Kit version and build mismatches.
- **Helper agents.** `/team <goal>` splits work across `explore`, `review` and `build` helpers, or your own.
- **A checker the model cannot game.** A task closes only when its pinned checks pass on a fresh local chain.
- **A sandbox.** On macOS every command runs in Seatbelt, with your keys and home folder out of reach.

## Benchmarks

Each model ran in OMS and in its own lab's harness. OMS scored higher on every model.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/barestate-ai/oms/main/.github/assets/solana-bench-dark.svg">
  <img src="https://raw.githubusercontent.com/barestate-ai/oms/main/.github/assets/solana-bench-light.svg" alt="Solana Bench, basic environment: Oh My Sol 377 vs Codex CLI 273 on GPT-6.1 Sol, 303 vs 252 Claude Code on Claude Opus 5.5, 208 vs 100 Claude Code on Claude Sonnet 5.5" width="100%">
</picture>

**Solana Bench**, mean score and tokens:

| Model | Environment | Oh My Sol | Own harness | OMS lead | Tokens |
|---|---|---|---|---|---|
| GPT-6.1 Sol | basic | **377** | 273 (Codex CLI) | +38% | 6.86M vs 9.21M (26% fewer; 46% fewer/pt) |
| GPT-6.1 Sol | swap | **366** | 283 (Codex CLI) | +30% | 6.82M vs 9.34M (27% fewer; 44% fewer/pt) |
| Claude Opus 5.5 | basic | **303** | 252 (Claude Code) | +20% | |
| Claude Opus 5.5 | swap | **258** | 230 (Claude Code) | +12% | |
| Claude Sonnet 5.5 | basic | **208** | 100 (Claude Code) | +107% | |
| Claude Sonnet 5.5 | swap | **176** | 93 (Claude Code) | +90% | |
| Claude Fable | basic | **383** | 304 (Claude Code) | +26% | 3.68M vs 9.0M (59% fewer) |
| Claude Fable | swap | **364** | 353 (Claude Code) | +3% | 2.95M vs 7.8M (62% fewer) |

**Fresh Solana tasks**, runs passed:

| Model | Oh My Sol | Own harness | Input tokens per solved task |
|---|---|---|---|
| GPT-6.1 Sol | **96%** | 76% (Codex CLI) | 42% fewer |
| GPT-6 Astra | **92%** | 71% (Codex CLI) | 51% fewer |
| Claude Opus 5.5 | **92%** | 79% (Claude Code) | 62% fewer |
| Claude Sonnet 5.5 | **71%** | 46% (Claude Code) | 59% fewer |

Charts are in the [benchmark docs](https://barestate.xyz/docs/benchmarks/overview). To run Solana Bench yourself, see [docs/solana-bench.md](docs/solana-bench.md).

## How you use it

Run `oms` in a project folder and chat. The agent reads and edits that folder in place, and `/diff` shows what changed. OMS keeps its own state under `~/.oms/folders/`, so the folder stays clean, and running `oms` there again resumes the conversation.

Switch to the editor with `/workbench` when you want the files and a shell in front of you, and back with `/harness`.

## Use OMS in your editor (ACP)

`oms acp` runs OMS as an Agent Client Protocol agent, so an ACP editor can use the same session, tools and guardrails.

In Zed, add a custom agent to `settings.json` (`agent: open settings` → External Agents → Add Custom Agent):

```json
{
  "agent_servers": {
    "OMS": {
      "type": "custom",
      "command": "oms",
      "args": ["acp"]
    }
  }
}
```

Then start an OMS thread from the Agent Panel. Zed's [external agent docs](https://zed.dev/docs/ai/external-agents) cover custom agents; `dev: open acp logs` shows the protocol log when something goes wrong. JetBrains and other ACP clients use the same command: `oms acp`.

Set up a model first: run `oms` once, then `/connect` and `/model`. The editor's "Sign in to Oh My Sol" signs in your Oh My Sol account, as `oms login` does. Slash commands are available in the editor. Every command OMS would ask about in the terminal asks in the editor too; anything touching mainnet always asks and is never "always allowed". MCP servers configured by the editor are added next to OMS's own tools.

## Bring your own model

| Access you have | Connect in OMS |
|---|---|
| ChatGPT or Codex subscription | `/connect`, then pick a Codex model in `/model` |
| Claude subscription | `claude auth login` once, then `/connect` and **Claude Code** in `/model` |
| MiMo Token Plan | `/connect` with your Token Plan region |
| OpenCode Go | `/connect`, then any OpenCode model |
| OpenAI or Anthropic API key | `/connect` with the key |

With a Claude subscription, OMS runs a native Claude Code chat tied to your OMS conversation and picks it up again when you come back. Every command Claude runs still goes through OMS approvals and the sandbox. [docs/claude-code.md](docs/claude-code.md) covers effort and resume.

## When a task is done

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/barestate-ai/oms/main/.github/assets/task-loop-dark.svg">
  <img src="https://raw.githubusercontent.com/barestate-ai/oms/main/.github/assets/task-loop-light.svg" alt="How a task runs: the model edits the worktree and proposes done, an independent checker runs on a fresh offline Surfpool chain, a pass settles the task" width="100%">
</picture>

A task pins its requirements and verifier files before work starts. The model proposes a requirement as done, and an independent checker decides. It captures the proposed source, starts a fresh offline Surfpool chain and runs the pinned checks. The model cannot edit the pinned files and never closes a requirement itself.

From your Git repository, initialize the workspace once. Create the task with a requirements JSON file containing `contract`, `verifierPaths`, and `codePaths`, then open it:

```sh
oms workspace init . --ignore exclude
oms task create --workspace . --requirements requirements.json --id first
oms run --workspace . --task first
```

```text
/goal make the escrow tests pass
```

In a pinned task, `/goal` without `--check` uses the independent checker. `/verify` runs it on its own, with no model turn. A `/goal --check` command instead runs in the agent's editable worktree.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/barestate-ai/oms/main/.github/assets/checker-dark.svg">
  <img src="https://raw.githubusercontent.com/barestate-ai/oms/main/.github/assets/checker-light.svg" alt="The model can only propose a requirement as done. The independent checker closes it when its checks pass" width="100%">
</picture>

## Security guardrails

OMS never holds mainnet keys. Mainnet work comes back to you as a transaction to review and sign.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/barestate-ai/oms/main/.github/assets/security-layers-dark.svg">
  <img src="https://raw.githubusercontent.com/barestate-ai/oms/main/.github/assets/security-layers-light.svg" alt="Protections around your keys: prompt rule, file-read guards, shell guard and the operating system sandbox" width="100%">
</picture>

- **macOS:** every command runs under a per-run Seatbelt profile. Writes go only to the worktree, a private home and temp. `~/.ssh`, `~/.config/solana`, `~/.aws`, keypair files and the keychain are unreadable, and the only network destination is the local chain.
- **Linux:** OMS asks you to approve every shell command, with extra warnings for wallet paths, recursive removal and downloads piped to a shell.
- **Docker:** `--sandbox docker` runs commands in a pinned, offline container for repositories you don't trust.

Agent commands start from an empty environment with a private home, so API keys such as `ANTHROPIC_API_KEY` and `OPENAI_API_KEY` never reach them. Provider credentials stay in private configuration and never enter chat or task files.

Signed-in users can set `OMS_SHARE_MODEL_USAGE=1` to share their local model's provider, identifier, and success or failure with Barestate. Local model usage stays on your machine by default. Hosted requests run on Barestate's servers.

## Web access

The agent looks things up through the official Solana MCP, `web_fetch` and `web_search`. Use `/web provider` to choose TinyFish or Exa. TinyFish works with or without your own key. Exa requires your own key. Automatic mode tries configured keys in this order: Exa, TinyFish. Use `/web off` to turn web access off.

Sign in with GitHub using `/login` to access Solana knowledge.

## Git commits

In a folder chat the agent may stage and commit in an existing repository (`.git/hooks` and `.git/config` stay read-only). The agent is instructed to end commits it creates with `Co-Authored-By: Oh My Sol <357342057+oh-my-sol[bot]@users.noreply.github.com>`; commits you run yourself never carry the instruction. Set `{"coAuthorTrailer": "off"}` in `~/.oms/config.json` to remove the instruction.

## Commands

From your shell (`oms <command> --help` explains each one):

| Command | What it does |
|---|---|
| `oms` | Chat in the current folder |
| `oms doctor` | Check your setup |
| `oms review [path]` | Offline security report for your program |
| `oms error <code> [program]` | Name a program error, offline |
| `oms --new` | Start a new conversation in this folder |
| `oms exec "<prompt>"` | One prompt, no interface, for scripts and CI |
| `oms sessions` | Folders with saved conversations, `--prune` clears deleted ones |
| `oms join '<link>'` | Take a copy of a session a teammate shared with `/share` |
| `oms login`, `logout`, `whoami` | Your Oh My Sol account |
| `oms config` | Where settings and state are kept |
| `oms completion bash\|zsh\|fish` | Shell completion |
| `oms update` | Update to the latest release |
| `oms uninstall` | Remove OMS, keeping your data unless you add `--purge` |

Inside OMS:

| Command | What it does |
|---|---|
| `/setup` | Set up a model and web search |
| `/connect`, `/model` | Add a provider, pick a model |
| `/goal <text> --check "<cmd>"` | Work until the check passes |
| `/verify`, `/status` | Run the checker, see requirements and spend |
| `/team <goal>`, `/agents` | Split work across helper agents |
| `/test`, `/run <cmd>` | Run tests or a command in the sandbox |
| `/diff`, `/usage`, `/session` | Changes, tokens and session |
| `/chain`, `/airdrop`, `/rewind`, `/tx` | Drive the local chain |
| `/error <code>`, `/program <name>` | Decode errors and programs |
| `/review` | Offline security report for your program |
| `/workbench`, `/harness` | Editor or chat |
| `/remote` | Open the session on your phone or another computer ([docs](docs/remote.md)) |
| `/share`, `/sync` | Invite a teammate into the session, and trade what is new |
| `/handover` | New conversation that starts from a handover note |
| `/web provider`, `/web on\|off` | Search provider and web access |
| `/login` | Sign in with GitHub for Solana knowledge |
| `/help`, `/exit` | Every command and key, and quit |

Keys: Enter sends, Shift+Enter adds a line, Esc cancels, PgUp and PgDn scroll, Ctrl+K opens the command menu. Ctrl+C cancels running work, and pressing it twice at an idle prompt quits, as do Ctrl+D on an empty prompt and Ctrl+Q. Dragging over text copies it, and in terminals that show links a click on a web address opens it in your browser; sign-in pages open by themselves (over SSH they are shown to copy). `/help keys` lists the rest.

## Develop

```sh
npm ci --ignore-scripts
node packages/cli/src/bin.ts doctor --install
npm start
```

`npm test` runs every workspace's tests and `npm run typecheck` checks the types. OMS runs native TypeScript on Node with no build step. [docs/quickstart.md](docs/quickstart.md) covers the source setup and [docs/release.md](docs/release.md) the release archive.

| Package | What it holds |
|---|---|
| `packages/cli` | The `oms` command and the terminal app |
| `packages/engine` | Task controller, sandboxed tools and verification |
| `packages/contract` | Task contract, digest pinning and the evaluator |
| `packages/core` | Tracing, budgets, model catalog and usage |
| `packages/sandbox` | Seatbelt and Docker command sandboxes |
| `packages/surfnet` | Surfpool lifecycle and rewind |
| `packages/review` | The offline security review |
| `packages/signer` | The signing boundary |
| `bench` | Solana Bench harness |

## License

MIT. See [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
