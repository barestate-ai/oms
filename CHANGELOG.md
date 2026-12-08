# Changelog

## 0.1.8

- New `oms acp` sessions open on the model you saved in the terminal interface, including Claude Code and Devin Local, whose native logins are now checked when the session starts. Before, an editor could get "No model is set up" even though the terminal interface had one.

## 0.1.7

- `oms acp` runs OMS as an Agent Client Protocol agent, so Zed, JetBrains and other ACP editors can use it. Editor terminals, file access, permission prompts (including a prompt before anything touches mainnet), client MCP servers and saved-session loading all work through the protocol.
- `oms verify` builds and tests Solana projects on a fresh local Surfpool chain.
- `oms mcp` serves the verifier, offline diagnosis and program references, and hosted Solana knowledge over stdio.
- `oms diagnose -` explains a Solana failure from standard input; `oms program` shows the bundled program reference.
- The Oh My Sol Claude Code plugin checks changed Solana projects before stopping and explains failed Solana Bash commands.
- In a shared session, commits are attributed to the person whose prompt started the turn, with the other participants added as co-authors. A teammate without a complete git identity falls back to the host's, and the agent says so.
- Devin Local is a provider driven by the installed `devin` CLI, and Claude Code's real effort levels are available through the thinking-level control (`OMS_CLAUDE_EFFORT` sets the starting level, `high` by default).
- `oms run --headless --task <file> --json-events` runs a task without the interface and streams JSON events, with spend, token and time limits and `steer`, `stop`, `pause` and `resume` commands on stdin.
- Fixed regressions in the terminal interface: Ctrl+C after a mouse selection now stops a running turn, a GitHub sign-in link split across output no longer opens a partial address, and Ctrl+X in the composer works again. Streaming answers draw faster.
- Updated production dependencies to clear known security advisories, and CI now audits the production install.
- Added an Inkling 2 Mini cell to the Solana Bench harness, and the README now shows Solana Bench token savings and Claude Fable results.

## 0.1.6

- Sign-in pages open in your browser by themselves: `/connect` sign-ins, hosted connectors and GitHub in `/connectors`. Over SSH they are shown to copy instead.
- Dragging over text copies it in the composer, panels, the workbench editor, terminal and problems as well as the conversation. A wrapped link or command copies whole, and code keeps its indentation. A click on a web address opens it; a link whose text hides its address shows the address first.
- The composer takes shell editing keys: Alt+arrows and Alt+B/F move a word, Alt+Backspace and Ctrl+W delete one, Ctrl+U and Ctrl+E work on the line, and Ctrl+J adds a line. Pasted terminal colors are dropped, and an approval card that comes up while you type no longer takes your next letter as its answer.
- `/share` invites a teammate into a session: in a browser they watch it live and can send messages, and with `oms join '<link>'` they get their own copy to continue. Each side sees whether the other is live, and `/sync` (or asking the agent to sync) trades what is new once the other person agrees. No server is involved. See [docs/remote.md](docs/remote.md).
- `/remote` opens the session on your phone or another computer: the live conversation in a browser, where you can send messages, stop work and answer approvals. A device pairs with a one-time code and has to be allowed in the terminal. Each session has its own icon and can be added to a phone's home screen. See [docs/remote.md](docs/remote.md).

## 0.1.5

- `/handover` has the agent write a handover note, then starts a new conversation that begins from it. Use it when a conversation has grown long.
- Every command answers `--help`, and `oms help <command>` shows the same text. A mistyped command names the closest one.
- `oms sessions` lists the folders that have saved conversations, newest first, and flags folders that were deleted.
- `oms error <code> [program]` names a Solana program error from the shell, offline, using the built-in tables and the project's IDLs.
- `oms login`, `oms logout` and `oms whoami` manage your Oh My Sol account from the shell.
- `oms --new` starts a separate conversation instead of resuming the folder's newest one.
- `oms sessions --prune` deletes the saved state of folders that no longer exist, after asking.
- `oms config` shows where settings and state are kept, without opening secret files.
- `oms completion bash|zsh|fish` prints a shell completion script.
- `oms uninstall` removes OMS the way you installed it and keeps your data unless you add `--purge`.
- `oms exec "<prompt>"` runs one prompt without the interface, for scripts and CI: the reply goes to stdout (`--json` for details) and progress to stderr. Commands that would need approval are refused unless you pass `--yolo`.
- Set `OMS_UPDATE_CHECK=1` to be told about a newer release after you close OMS. It stays off by default.
- `oms exec --continue` keeps the saved execution mode and usage limits, and Ctrl+C also stops startup. `oms uninstall --purge` leaves saved state alone while OMS is using it.
- The agent is asked to add an Oh My Sol co-author trailer to Git commits it makes. Set `{"coAuthorTrailer": "off"}` in `~/.oms/config.json` to turn off the instruction.
- The README and quickstart show how to start an Anchor task with a pinned check, without deploying a program.

## 0.1.4

- `oms update` installs the latest release the way you installed OMS (curl installer, npm or Homebrew), `oms update --check` only reports, and `oms update --version <x.y.z>` picks one. `oms version` prints the version.

## 0.1.3

- On first launch, a skippable setup wizard helps you connect a model and choose web search. Run `/setup` to reopen it.
- Use `/web provider` to choose TinyFish with or without an API key, or Exa with your own key. Sign in to Oh My Sol with a GitHub-linked account to access Solana knowledge.
- Startup artwork uses a native image in compatible terminals and a plain title on other terminals. Use `/art truecolor` or `/art 256` to choose a character mosaic.
- A Homebrew install on Linux starts again. Host-mode chats no longer mount the OMS install folder, so a group-writable Homebrew Cellar no longer stops `oms` at launch.
- After your first finished task, OMS shows a short receipt: the input tokens and dollars it used, and an estimate of what the same model would have used in its own lab's harness (Claude Code or Codex CLI), at the ratio measured on Oh My Sol's fresh Solana tasks. It shows again on the 12th and 15th finished tasks, then every 25th, with the running total. Models outside the benchmark are never compared.
- Selecting text in OMS with the mouse copies it to the clipboard, the same way as in other coding CLIs. Before, the mouse selection did nothing and Cmd+C had nothing to copy.

## 0.1.2

Helper agents: the chat's agent can hand work to helpers that run beside it.

### Helpers and teams

- The agent can start helpers. `explore` finds code and facts, `review` reads a diff or program, `build` makes one scoped change and runs its check. Several run at once, at most 4, and each report comes back to the chat for it to check.
- `/team <goal>` asks the agent to split a goal across helpers and combine the results. `/agents` lists the agents and what each helper in this conversation did, with status, model and tokens. A helper shows as one line in the conversation; Ctrl+O opens its own transcript.
- Your own agents are files in `~/.oms/agents/` or, for one project, `.oms-agents/` in the folder. `/agents new <name> [--project] [--edit] <what it does>` writes one. A project agent beats a personal custom agent of the same name, but cannot replace a built-in. Descriptions are limited to 120 printable characters, and only personal agent files may select a model. The agent cannot rewrite `.oms-agents`; `/agents new` still works.
- Helpers use the chat's model unless a personal agent file names another, and spend from the same session limits. A subscription sign-in such as SuperGrok stays plan usage. Esc and `/cancel` stop helpers too. Helpers need a direct model: with Claude Code selected the agent tool is off and `/team` says so.

### Safety

- Read-only helpers cannot write the folder when commands run under the macOS sandbox. Where there is no sandbox, or YOLO is on, the first report says so.
- A `build` helper takes its files before it starts and cannot change others with the file tools. File tools enforce these claims on every system. Commands may write outside the claim; changes are reported in the result, except observed file-tool writes by another helper. On macOS the sandbox also protects other live claims. Where there is no sandbox, or YOLO is on, the first editing report says command claims are not enforced.
- One helper's long command no longer holds up another helper. The chat's own commands still run one at a time, and the terminal is not shared with helpers.
- Approval questions are asked one at a time, so two helpers asking together do not deny each other. YOLO skips them as it does for the chat.
- Pinned tasks and `oms run` are unchanged.
- Sandboxed commands can no longer read Cargo or npm credentials inside toolchain folders, such as `~/.cargo/credentials.toml` or an `npmrc` under a Node install.

### Claude Code

- Pinned Solana tasks on Claude Code get a short work procedure for capped actions: plan several candidates first, simulate before sending, and stop a script when it stops paying off. They also get notes on how Solana programs are deployed, such as SPL Governance's many separate deployments. Other providers' prompts are unchanged.
- Claude Code runs at high effort by default. Set `OMS_CLAUDE_EFFORT` to change it.
- `program_reference` shows what an instruction is for, and for Orca, Meteora and Raydium, which pool and position operations a wallet can do on existing pools.
- A Solana failure diagnosis adds the failing program's deployment note once per conversation.
- The Claude Code model is resolved inside the OMS session, where its provider registers.
- An empty reply from Claude Code is retried up to twice instead of ending the run. A tool never runs twice: after a tool result, the retry sends a short note to continue. Sign-in, usage-limit, cancel and budget stops still end the run.

## 0.1.1

OMS now works like the pi and Claude Code CLIs: run `oms` in any folder and it edits that folder.

### Start anywhere

- `oms` opens a chat in the current folder and edits files in place, with or without git, uncommitted work included. OMS stores nothing in the folder; conversations live under `~/.oms/folders/` and running `oms` there again picks up where you left off.
- In your home folder, `/` or a folder that holds keys, OMS opens a scratch folder instead and says so.
- Surfpool installs itself on first launch. `oms start` works, `oms --help` fits on one screen and `oms help advanced` has the rest.
- The old demo starter project is gone. Pinned tasks (`oms task create`, `oms run`) are unchanged.

### Fewer prompts, YOLO mode

- On macOS, commands run inside the sandbox without asking. A command the sandbox blocks says so in one line.
- `oms --yolo` or `/yolo` runs commands without asking and without the sandbox, with full network. The footer shows YOLO while it is on.
- On Linux, where there is no sandbox, OMS asks once per command with an option to allow it for the session. `--yolo` and `/yolo` skip those prompts there too.
- The agent can read `.env` files, but their values are masked on screen, in tool output, after Ctrl+O and in restored history. Wallet keypairs and `~/.config/solana` stay blocked. `.git/hooks` and `.git/config` stay read-only.

### A quieter screen

- The conversation, the input and one footer line (folder, model, context). Thinking is shown; reads are one line; edits show only the changed lines; commands show their last lines. Ctrl+O expands, Ctrl+T hides thinking.
- `/connect` lists Codex (ChatGPT), Claude Code and Grok (SuperGrok or X Premium, or an xAI API key) first. `/help` lists every command on one screen. `/exit` and Ctrl+D leave.

### Fixes

- Every Grok (xAI) request failed: OMS sent a `background` field that xAI rejects. It is now sent to OpenAI only.
- A Grok subscription (SuperGrok or X Premium) counts as plan usage, like Codex and Claude Code. It was charged as API dollars against the $5 limit, which blocked larger models.
- One failed request no longer locks the chat. A request the provider rejects is not charged and its reason is shown; a request that breaks off midway is counted at its maximum cost and the chat goes on.
- `/files` works on macOS, `git init` works in a new folder, and opening OMS without sending anything leaves no files behind.

## 0.1.0

First public release, `npx @barestate/oms`.

### Install

- One command: `npx @barestate/oms`. `oms --version` prints the version.
- `oms doctor --install` downloads Surfpool 1.7.0 from the URL in the runtime manifest, checks its SHA-256 against the manifest, and puts it where the starter expects it. A mismatch or failed download installs nothing and says why.
- Docker is not an install prerequisite. Host mode is the product path; `--sandbox docker` selects container execution.
- macOS: host commands run under a per-run Seatbelt (`sandbox-exec`) profile. Writes stay in the worktree, private HOME, temp and Cargo's download caches; pinned verifier files and `.git` are read-only; `~/.ssh`, `~/.config/solana`, `~/.aws`, `~/Library` and similar credential locations are unreadable. `scripts/seatbelt-verify.sh` checks each Seatbelt block on a Mac.
- Linux: no sandbox in v0.1; OMS warns at startup.
- The scrubbed environment (an allowlist) covers agent shell, terminal and verifier processes; tests prove API keys and `AWS_*` never reach them.
- `oms doctor` lists Docker as optional in host mode and reports whether Seatbelt confines commands.

### Commands

- `/goal` runs the agent until an independent check passes, `/clear` starts a fresh conversation, `/test`, `/diff` and `/usage` cover tests, changes and spend.
- Solana commands on the task's local Surfpool: `/chain`, `/rewind`, `/airdrop`, `/account`, `/tx`, `/program` and `/error`. They never call a model and refuse any RPC that is not the task's loopback chain.

### Program reference

- Every session starts with a built-in index of Solana programs in its system prompt: program id, instruction-tag style and instruction names for the native and SPL programs and the most used applications.
- The offline `program_reference` tool returns an instruction's discriminator bytes, accounts in order with signer and writable flags, and argument types, from partial or any-case names. `node scripts/gen-program-reference.ts` regenerates the data from pinned sources.

### Task execution and verification

- Persistent OMS agent sessions, with repository initialization, managed tasks, explicit requirement pinning and task-bound resume.
- Sandbox-backed read/edit/write/POSIX shell tools, fixed OMS resources, and independent offline-Surfpool verification with `/status` and `/verify`.
- Durable before-dispatch token and spend reservations, conservative supported-provider normalization and restart preservation of unknown outcomes.
- Run tasks headlessly and save structured results, transcripts and accounting.
- Keep offline RPC settings consistent across tools, allow explicit long command timeouts, and retain bounded command logs.
- Verifier evidence binds immutable requirements, complete code membership, snapshot bytes and runtime identity; later code changes expose stale evidence.

### Interface

- Harness and Workbench views of one session: file browser, tabs, literal find/replace, split view, sandbox terminal, command palette and dirty-buffer protection.
- Themes (Gruvbox default, Catppuccin Mocha, Tokyo Night, Nord, Dracula, Rose Pine), `/model` and `/connect` setup, `/settings`, and one of four startup pictures with `/art off` to disable them.
- Provider setup for OpenAI API keys, Codex subscription sign-in, Anthropic API keys, OpenCode Zen/Go and Xiaomi MiMo Token Plan, with confirmed `/connect import <path>` from a private file. Claude subscription login is explicitly unavailable under the provider's third-party policy.

### Web access

- `web_fetch` reads public HTTPS pages; it blocks private and loopback addresses and caps time and size. The official Solana MCP docs tools need no key. `web_search` uses your own Exa, Firecrawl, Tavily, Parallel or TinyFish key, or the hosted OMS search after `/login`.
- Turn web access off with `/web off`, `--no-web` or `{"web": "off"}` in the state root's `config.json`. Headless runs stay offline unless `--web` is passed. Run records count web calls.
- `/login` and `/logout` sign in to the OMS account through browser device authorization. The account is used only for hosted web search.

### Solana workflow

- Bounded knowledge-service tools, Anchor and Kit toolchain repair and report-only security review.
