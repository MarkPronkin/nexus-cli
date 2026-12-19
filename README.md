# Nexus CLI

[![License: Apache 2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](https://github.com/fw-ai-external/nexus-cli/blob/main/LICENSE)

> **One key. Twelve harnesses.** Use [Fireworks AI](https://fireworks.ai) models inside the coding tools you already love: Claude Code, Claude Desktop, OpenCode, Codex, Pi, Cursor, VS Code, GitHub Copilot (app and CLI), DeepSeek Harness, Hermes Agent, and Factory Droid.

Nexus CLI points each harness at Fireworks by editing that harness's own settings. No hosted service to deploy. **Claude Desktop** is the one exception: it runs a tiny local shim (a launchd/systemd user unit) and is covered under [Claude Desktop](#claude-desktop).

- **`nexus <harness>`** routes it through Fireworks and registers Fireworks models in its picker.
- **`nexus <harness> off`** puts your original settings back **exactly as they were**, byte for byte.
- One Fireworks key is stored once (OS keychain where available) and shared by every harness you connect.

> **Only works on this computer.** Nexus CLI changes the settings of harnesses running on the machine where you run it. Cloud and remote agents (for example Cursor background agents, Claude Code on the web, or Copilot coding agent) run on someone else's machine, never read those settings, and aren't supported — even when you're signed in to the same account.

**Contents:** [Quick start](#quick-start) · [Supported harnesses](#supported-harnesses) ·
[Default models](#default-models) · [Claude Code](#claude-code) · [Codex](#codex) ·
[OpenCode](#opencode) · [Pi](#pi) · [Cursor](#cursor) · [VS Code Chat](#vs-code-chat) ·
[GitHub Copilot app](#github-copilot-app) · [GitHub Copilot CLI](#github-copilot-cli) · [DeepSeek Harness](#deepseek-harness) · [Hermes Agent](#hermes-agent) · [Factory Droid](#factory-droid) ·
[Claude Desktop](#claude-desktop) · [Nexus Auto](#firerouter-is-now-nexus-auto) · [Models](#models) ·
[Azure / Foundry](#azure-microsoft-foundry-endpoints) · [CLI reference](#cli-reference) ·
[Keys and storage](#keys-and-storage) · [Troubleshooting](#troubleshooting) ·
[Update and uninstall](#update-and-uninstall)

## Quick start

**1. Install**

```bash
curl -fsSL https://nexus.fireworks.ai/install.sh | bash
```

Or install direct from GitHub:

```bash
curl -fsSL https://raw.githubusercontent.com/fw-ai-external/nexus-cli/main/install.sh | bash
```

**2. Sign in**

```bash
nexus login        # browser sign-in
# no terminal (CI, scripts): nexus login --with-token < key.txt
```

**3. Connect a harness**

```bash
nexus claude       # routes through Fireworks, appends the catalog to /model
```

```text
✓ Claude Code → Fireworks · auto
Only works on this computer. Cloud and remote agents aren't supported.
Model picker
  Anthropic model slots → unchanged
  Fireworks catalog → appended in /model

Also in your model list:
  deepseek-flash-latest, ember-1, glm-fast-latest, …

Restart Claude Code to use the new setup.

Manage models
  Browse       nexus model list
  Choose model nexus claude --model <id>
```

**4. Restart the harness, then check**

```bash
nexus claude status
```

```text
Claude Code
Connection: on
Provider: Fireworks
Auth: X-Fireworks-Api-Key header in settings.json
Model: auto

Registered models:
  auto
  deepseek-flash-latest
  ...
```

**5. Make it yours**

```bash
nexus model list                 # browse the models you can pick
nexus claude --model glm-latest  # choose one (or pin tiers: --sonnet <id>)
nexus status                     # every harness: on/off and installed
nexus claude off                 # back to exactly how things were
```

Use any harness name in place of `claude`: `claude-desktop`, `opencode`, `codex` (or `chatgpt`),
`pi`, `cursor`, `vscode`, `copilot-app`, `copilot-cli`, `deepseek`, `hermes`, `factory`. Start with `nexus help`, then use `nexus <harness> help` or `nexus <command> --help` for options.

### Install notes

- The shell installer needs **bash** and **Node.js 22+ with npm**. Default installs download an HTTPS tarball using **curl** or **GNU wget** and extract it using **tar** with gzip support. **git** is only needed for a custom `NEXUS_SOURCE` or the SSH checkout below. If Node is missing or too old, the installer offers to install Node via Homebrew on macOS (asks first), or points you to nvm / nodejs.org / NodeSource elsewhere.
- The installer puts the CLI in `~/.nexus/cli`, adds the `nexus` launcher to `~/.local/bin` and your shell `PATH`, and runs the same cleanup as `nexus update`. It does not sign you in or change harness settings — that's steps 2 and 3.
- **Windows:** run the install from Git Bash. Piping it through PowerShell breaks line endings (`set: pipefail\r`).

**From an SSH checkout:**

```bash
tmp="$(mktemp -d)" && git clone --depth 1 git@github.com:fw-ai-external/nexus-cli.git "$tmp" \
  && NEXUS_SOURCE=git@github.com:fw-ai-external/nexus-cli.git bash < "$tmp/install.sh"
```

## Supported harnesses

Run `nexus status` to see this list along with which harnesses are connected and installed on your machine.
Every harness supports `on`, `off`, `status`, and `help`, and every model change goes through
`<harness> on`. Settings apply per session: restart the harness (or start a new session) after `on`/`off`.

| Harness | Command | Settings it edits | Quit / restart |
|---------|---------|-------------------|---------------------|
| [Claude Code](#claude-code) | `nexus claude` | `~/.claude/settings.json` | Restart after |
| [Codex](#codex) | `nexus codex` / `nexus chatgpt` | `~/.codex/config.toml` + `~/.codex/pets/fireworks-nexus/` (when selecting the Nexus pet) | Restart after |
| [OpenCode](#opencode) | `nexus opencode` | `~/.config/opencode/opencode.json` + `~/.config/opencode/plugins/fireworks-nexus/` | Restart after |
| [Pi](#pi) | `nexus pi` | `~/.pi/agent/{settings,models,auth}.json` | Restart after |
| [Cursor](#cursor) | `nexus cursor` | `state.vscdb` (SQLite) | **Quit Cursor first** |
| [VS Code Chat](#vs-code-chat) | `nexus vscode` | `chatLanguageModels.json` + `state.vscdb` | **Quit VS Code first** |
| [GitHub Copilot app](#github-copilot-app) | `nexus copilot-app` | `~/.copilot/data.db` (SQLite) | **Quit Copilot first** |
| [GitHub Copilot CLI](#github-copilot-cli) | `nexus copilot-cli` | `~/.copilot/providers.json` + `settings.json` | Restart `copilot` after |
| [DeepSeek Harness](#deepseek-harness) | `nexus deepseek` | `~/.dsh/nexus/profiles/nexus/` | Open with `nexus deepseek launch` |
| [Hermes Agent](#hermes-agent) | `nexus hermes` | `~/.hermes/config.yaml` + `.env` | Restart `hermes` after |
| [Factory Droid](#factory-droid) | `nexus factory` | `~/.factory/settings.json` | Picked up live; choose with `/model` |
| [Claude Desktop](#claude-desktop) (Limited) | `nexus claude-desktop` | Claude-3p provider profile + loopback shim | **Quit and reopen Desktop after** |

`off` restores from a snapshot kept under `~/.nexus/` (files) or removes exactly what Nexus CLI
added (IDEs and databases). Your own providers, models, and settings are never touched.
`off` also removes the Nexus-owned Codex pet and OpenCode sidebar plugin folders, never a
same-named folder of yours. Switching OpenCode to Azure also removes the Nexus-owned plugin.
`on` refuses a harness that isn't installed. Any sign of the tool counts: its command, its app, its editor
extension, or data only the tool writes (like Claude Code's `~/.claude/projects`). If the tool is installed
somewhere Nexus CLI doesn't look, pass `--skip-install-check`. `nexus status` shows which harnesses are installed
(`--json` for scripts).

## Default models

Every harness's main model starts on **`auto`**, Fireworks' smart router: it automatically
picks the best model for the task, so everything works with zero configuration. Pin a
concrete model whenever you want one model for every turn. Claude Code's tier slots and
Claude Desktop's per-family defaults are detailed in their sections.

```bash
nexus model list                    # what you can pick (prices included)
nexus <harness> --model glm-latest  # pin one model
nexus <harness>                     # re-run to refresh the picker; your pick stays
```

| Harness | Default | Notes |
|---------|---------|-------|
| Claude Code tiers (`opus`/`sonnet`/`haiku`/`fable`/subagents) | Claude's own defaults | Pin with `--opus` / `--sonnet` / `--haiku` / `--fable` / `--subagent`; `native` unpins |
| Claude `/model` picker | Serverless catalog appended | `--model <id>` selects a row and ensures it's listed |
| Everything else | `auto` | Codex signs in with ChatGPT for GPT turns ([details](#signing-in-with-chatgpt)) |

Re-running `nexus <harness>` refreshes the registered catalog (new models added, retired
ones pruned, metadata re-rendered) and keeps your pick — with one exception: a retired-router
pick (FireRouter, `auto-instant`) moves to `auto`. Both routers are retired; selecting them
is rejected in favour of `auto` (see [Nexus Auto](#firerouter-is-now-nexus-auto)).

## Claude Code

```bash
nexus claude                       # connect; catalog lands in /model
nexus claude --model <id>          # select a model and ensure it's in /model
nexus claude --sonnet <id> --subagent <id>  # pin tier slots (native unpins)
nexus claude status                # mapping, auth, and per-slot rates (--json for scripts)
nexus claude usage                 # live session meter at Fireworks rates
nexus claude demo                  # race two models on a prompt (needs routing on)
nexus claude off
```

**How it routes.** Nexus CLI appends the Fireworks catalog to `/model` and leaves the Anthropic
tier slots on Claude's own defaults unless you pin them. Auth is a static
`X-Fireworks-Api-Key` header in `settings.json` (owner-only file; the OS keychain stays the
source of truth), which wins over any stray `ANTHROPIC_API_KEY`, so a leftover key can't
quietly break routing. An exact backup is kept for `off`.

**No Sonnet credential?** Sonnet and subagent slots use Claude's defaults. If your account has
no Sonnet credential, pin them: `nexus claude --sonnet auto --subagent auto`. `nexus claude on`
prints this hint while either slot is unpinned; it never changes a slot on its own.

**Keep the key out of `settings.json`.** Run `NEXUS_CLAUDE_KEY_HELPER=1 nexus claude on`
instead: Claude Code then gets the Fireworks key from Nexus's key store (the OS keychain
where there is one) through an `apiKeyHelper` that runs `nexus key export`, and
`nexus claude status` shows `Auth: nexus key export hook`. Removing the Node version it was
set up with doesn't break it (it runs another Node 22+ under your home folder, or Homebrew's
or the system's), and `nexus claude status` warns if none is left. On Windows the helper
clears `NODE_OPTIONS`/`NODE_PATH` in `cmd.exe` and runs the Node it was set up with: if that
Node is removed, `nexus claude status` says so, and `nexus claude on` (or `nexus update`, for
the default settings file) points it at the current one. Later runs of `nexus claude on` and upgrades keep it;
`NEXUS_CLAUDE_KEY_HELPER=0 nexus claude on` puts the key back in the header. Nexus keeps the header, and says so, while Claude Code is signed in to claude.ai (the
helper would take over that sign-in and turn off its claude.ai connectors) or has an
Anthropic key, token or `apiKeyHelper` of your own, since the helper would override it. To
use the helper on a claude.ai subscription anyway, run `NEXUS_CLAUDE_KEY_HELPER=always nexus
claude on`: Claude Code then uses API-key auth and turns off claude.ai connectors.

**Notes that matter:**

- **Costs shown in Claude Code are not your bill.** Claude Code estimates at Anthropic list
  prices; Fireworks bills at serverless rates. Trust `nexus claude status`, `nexus model list`,
  and the [billing dashboard](https://app.fireworks.ai/account/billing). The optional
  [status line](#status-line) shows per-model cost at Fireworks rates.
- **`[1m]` tags are normal.** Picker rows for 1M-context models carry a `[1m]` suffix so
  Claude Code sizes the window correctly; it strips the tag before sending. Other harnesses
  use the bare name.
- **Text-only models + images can break a session.** `nexus claude status` marks each model
  `vision` or `text-only`; recover a broken session with `/rewind`.
- Native `WebSearch`/`WebFetch` keep working through the gateway; your own MCPs and
  permission rules are untouched.
- **Claude Code's telemetry stays on.** Nexus CLI doesn't set `DISABLE_TELEMETRY`, `DO_NOT_TRACK`,
  or `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`: any of them stops Claude Code from loading its
  feature flags, which hides tools such as Artifact. If you set one yourself in `settings.json`
  while connected, Nexus CLI leaves it alone.

### Auto mode safety checks

Through Fireworks, Claude Code auto mode's safety checks run server-side at Fireworks,
separately from the main model. This gives an independent check even on smaller open
models. Claude Code no longer shows the "this session isn't eligible" classifier billing
notice. In Claude Code, `/status` shows "Auto mode server: Enabled". If the server check
runs but returns no verdict, Claude Code blocks the action with "no safety verdict". If the
server check isn't available, Claude Code falls back to its own classifier and shows the
billing notice again.

Checks are billed to your Fireworks account at Fireworks rates. A turn with tool calls can
add a check request. `nexus claude usage` and the status line read Claude Code's local
transcripts, so they may not include these checks.

`nexus claude usage` snapshots (`--last-n`, `--plain`, `--verbose`) split their totals by
who bills you: `Fireworks-billed` (compare this one with your Fireworks dashboard),
`Billed by your provider (BYOK, Bedrock)`, and `Combined`. `--json` reports the same split
as `billingTotals`. The live meter shows the combined total only. A call with no known
rate counts toward neither owner.

`nexus claude usage` reads every Claude Code session on this machine, whether or not it ran
through Nexus. Add `--nexus-only` to keep only sessions that ran while Nexus routing was
on. Nexus's status line records each such session in `~/.nexus/statusline-refresh/sessions`
(local only, kept 90 days). Export `NEXUS_SESSION_RECORDS=0` in the shell that starts Claude
Code to stop new records; earlier ones stay until you delete that directory. Sessions from before Nexus recorded them, or
run with your own status line, have no record and are left out. A record means routing was
on, not that every request in the session went through Nexus. `--json` includes a `scope`
field that says which sessions the report covers and that it is a local-log estimate.

To opt out, run `export CLAUDE_CODE_AUTO_MODE_SERVER=0` in your shell before starting
Claude Code. In `~/.claude/settings.json`, `nexus claude` keeps a value you set before
connecting but removes one added later.
Claude Code then uses its own classifier on its Sonnet slot, billed to Anthropic unless
you pin Sonnet with `nexus claude --sonnet <id>`. Nexus no longer writes the server opt-out
setting itself.

See Claude Code's [classifier billing](https://code.claude.com/docs/en/auto-mode-classifier-billing)
and [server-side classifier review](https://code.claude.com/docs/en/permission-modes#server-side-classifier-review) docs.

### Status line

`on` adds a `statusLine` (only if you don't already have one) showing which model served
each call and what it cost at Fireworks rates:

```text
⠀⣄⡘⣧⣼⢃⣠⠀ ━━━━━━━━━━━━ ━ ━ · $70.39 · ████░ 1.2k TPS · ⇉ Claude Opus 5
⠴⠬⠿⠎⠱⠯⠥⠦ ━ Claude Opus 5 $62.91 98% cache · ━ GLM 5.2 $7.35 96% cache · ━ DeepSeek V4 Flash $0.13 87% cache
```

It reads the session transcript, so mid-session model switches are priced by the model that
actually served each call. When the transcript's `requestedModel` names a serving-mode
router of that model (such as Fast or Ultra-fast), the status line and `nexus claude usage`
snapshots label and price the call as the requested router, even if the response names the
base model. With no cached catalog, only router IDs ending in a serving-mode suffix
(such as `-fast` or `-ultrafast`) are recognized; aliases such as `-fast-latest` are then priced as the base model. `auto`
calls still use the model that served each call. `off` removes the
status line; the Fireworks symbol appears only with color. `NO_COLOR` gives plain text without the symbol.

## Codex

Sends [OpenAI Codex CLI](https://developers.openai.com/codex) (and the ChatGPT desktop app,
which shares `~/.codex` by default) through Fireworks via the Responses API.
If you set `CODEX_HOME`, both `nexus codex` and `nexus chatgpt` use that directory.
An explicit `--home` or `--config-path` takes precedence. Use the same path when switching
off. New connections have their own model catalogs. If another profile still uses an
older shared catalog, Nexus keeps it available. When restoring your personal catalog
would overwrite that shared file, Nexus recovers a separate copy and prints its path.
Uninstall also restores known Codex profiles before removing their backups.

```bash
nexus codex                       # writes ~/.codex/config.toml (auto, ChatGPT sign-in)
nexus codex status
nexus codex --model glm-latest    # switch model
nexus codex usage                 # live session meter with estimated cost (--json / --last-n for snapshots)
nexus codex off
```

`on` selects and installs the Fireworks pet unless you've chosen your own `tui.pet`, use an
inline `tui = { ... }` table, or have a non-empty folder of your own at `pets/fireworks-nexus/`.

**Ultra-fast in the footer (Codex 0.171.0 or newer).** `on` also gives Codex a footer of its
own, through Codex's experimental custom status line: your model and folder on the left, and
while an Ultra-fast boost is on, `ϟ Ultra-fast on` with the time left on the right; for ten
minutes after a boost ends, `ϟ Ultra-fast ended at 10:20 PT` in your time zone. It replaces
Codex's built-in footer items. During a boost the Fireworks pet becomes a tile that fills when
Codex starts and drains as the boost runs out (Codex reloads the pet only when it starts, or
on `/pet`). The boost is checked every two minutes with the key `on` wrote into Codex's
config, against the Fireworks API only; the footer finds the terminal's width by asking the
terminal Codex runs in. It's left out if you've set your own `tui.status_line_provider` or
`features.tui_extensions_statusline`, have an MCP server named `fireworks-nexus`, define
`tui`, `features` or `mcp_servers` as an inline table, or your config isn't valid TOML.
`NEXUS_CODEX_ULTRAFAST=0` before `nexus codex on` leaves it out;
`NEXUS_ULTRAFAST_STATUS=0` skips the boost check; `NEXUS_CODEX_ULTRAFAST_WIDTH=0` stops the
width check (the badge then follows the folder).

### Signing in with ChatGPT

Codex keeps its own sign-in. The first `nexus codex` selects `auto` and sets
`requires_openai_auth = true`, so Codex asks you to sign in (`codex login`) and sends that
sign-in with each request; your Fireworks key rides in its own `x-fireworks-api-key` header.
GPT turns are paid by, in order:

1. **Codex's sign-in** — your ChatGPT plan, or the OpenAI key you signed in with
   (`codex login --with-api-key`; no browser: `codex login --device-auth`, or
   `nexus key export --openai | codex login --with-api-key`).
2. **An OpenAI Provider Key** on your Fireworks account ([Provider Keys](https://docs.fireworks.ai/nexus/provider-keys)).

With neither, GPT models fail but `auto` keeps working on open models. The `/model` picker
lists the GPT models bundled with Codex first, then the Fireworks catalog. Nexus reads
the bundled list without using your sign-in. For the Codex CLI, Nexus verifies only
direct native binaries in known install locations, Homebrew Cask, npm under the active
nvm version, and standard npm global prefixes. Volta and Bun shims are not verified.
Nexus can also read the bundled CLI in the system ChatGPT app on macOS. For other
layouts, or if no install can be verified, Nexus uses the cached or default list.
`NEXUS_CODEX_MODEL_PROBE=0` skips the lookup. A re-run keeps the model you're on.

**Notes that matter:**

- **Experimental session rating hook (`--experimental-rate`).** Pass
  `nexus codex on --experimental-rate` (or `NEXUS_CODEX_RATE_HOOK=1 nexus codex on`; persisted
  across later plain `on` and updates, and `nexus codex on --no-experimental-rate` or
  `NEXUS_CODEX_RATE_HOOK=0` turns it off) to install a `UserPromptSubmit` hook in
  `~/.codex/hooks.json`. Codex asks you to approve the hook once on first run (`Hooks need
  review` in Codex CLI, or `Review hooks` in the ChatGPT app); once approved, rate a session at
  `$0` tokens with `$rate good [reason]` or `$rate bad [reason]` in Codex CLI (or `$rate` /
  `/rate good|bad [reason]` in the ChatGPT app).
- **Image generation is off by default.** Nexus sets `features.image_generation = false`
  in `~/.codex/config.toml` unless you've already set a preference. Your explicit setting
  is kept; `nexus codex off` restores your saved config or removes Nexus's added setting
  if no usable backup is available.
- **Threads keep their original provider.** Switching providers may hide other threads
  from the history list. To resume the original, switch back to its provider. To continue
  an OpenAI conversation on Fireworks, turn Nexus on and start a new chat or fork a copy
  with `codex fork <id> -c model_provider="fireworks-ai"`. Switching off keeps your
  Fireworks chats on disk. Run `nexus codex on` to reopen them.
- **Switching off preserves unrelated edits** to Codex settings made while connected.
  Nexus restores your previous routing settings and removes its own additions.
- **MiniMax doesn't work on Codex** (its templates reject Codex's message shape);
  `nexus codex --model minimax-latest` explains the Responses-API problem. Use a Chat Completions harness instead.
- **Quit the ChatGPT app before `on`/`off`** (it caches config at boot), like the IDEs;
  `--force` writes anyway, not recommended. `nexus chatgpt` is the same command.

## OpenCode

Adds a `provider.nexus-fireworks` block to `~/.config/opencode/opencode.json`, sets the default
model, and registers the preferred catalog for `/model`. Your key is saved in the file
(owner-only), separate from any Fireworks account you connected directly in OpenCode.
If you already use Nexus with OpenCode, `nexus update` moves your Nexus routing to the separate
provider without changing your OpenCode Fireworks sign-ins.
OpenCode v2's `providers` map is written too when present. Offline, it falls back to the
active model. `--config-path <path>` for a config elsewhere.
The sidebar plugin goes in `plugins/fireworks-nexus/` next to that config (including with `--config-path`); only OpenCode 2.x loads it.

```bash
nexus opencode
nexus opencode --model glm-latest
nexus opencode off
```

## Pi

Sets `defaultProvider`/`defaultModel` in `~/.pi/agent/settings.json`, registers the catalog
(full `accounts/fireworks/...` IDs, so rows line up with Pi's own) in `models.json`, and saves
your key in `auth.json`. All three files are snapshot-backed; `off` restores them byte-for-byte, with a surgical fallback that removes only what Nexus CLI added if you edited a file while connected.
`--settings-path <path>` for a settings file elsewhere.

```bash
nexus pi
nexus pi --model glm-latest
nexus pi off
```

## Cursor

> **Quit Cursor (`Cmd-Q`) before `on` or `off`** — a running Cursor overwrites your edit from
> memory. Nexus CLI waits in the terminal, offers to continue after ~90s, and `--force` skips the wait.

Nexus CLI writes Cursor's `state.vscdb` directly: your key goes to its secure storage, the base
URL points at Fireworks, and Fireworks models are registered per mode. `--model <id>` applies
to every mode you already have (it never invents modes). While connected, **only Fireworks
models answer** — Cursor's built-ins are hidden until `nexus cursor off`, which removes only
what Nexus CLI added. `--db-path <path>` for a non-default database (e.g. Insiders).

```bash
nexus cursor
nexus cursor --model glm-fast-latest
nexus cursor off
```

## VS Code Chat

> **Quit VS Code before `on` or `off`**, same rule as Cursor.

Adds a `Fireworks` provider to `chatLanguageModels.json`; your key is **not** in that file —
it lives encrypted (Electron `safeStorage`) in VS Code's `state.vscdb` under a
`chat.lm.secret.fw-*` id. On Linux that needs `libsecret` for real encryption (Nexus CLI writes
either way, with a warning). `off` restores the JSON exactly and deletes the secret row;
providers you set up yourself are untouched. `--vscode-path <path>` for a non-default file.

```bash
nexus vscode
nexus vscode --model deepseek-flash-latest
nexus vscode off
```

## GitHub Copilot app

Adds one `fc-` provider (with its model rows) to the desktop app's `~/.copilot/data.db`;
your key rides as an `Authorization` header on that row (the file is owner-only). Your
built-in Copilot models keep working alongside it, and `off` deletes exactly Nexus CLI's rows.
BYOK models in the app don't get image input, the hover Context row, or AI-credits pricing.

> **Quit GitHub Copilot before `on` or `off`**, same rule as Cursor.

```bash
nexus copilot-app
nexus copilot-app --model glm-latest
nexus copilot-app off
```

## GitHub Copilot CLI

Routes the `copilot` command through Fireworks with plain JSON: a `fireworks` provider plus
one row per model in `~/.copilot/providers.json`, and the selected model in `settings.json`
(a BYOK provider has no default, and the CLI won't start without one). **Pick models with
the provider attached** — `copilot --model fireworks/glm-latest` or `/model`; a bare name is
rejected and quietly falls back. Per-model image input is supported; pricing isn't shown
for BYOK models. `off` restores `providers.json` from its snapshot and keeps
anything you added yourself. The desktop app and the CLI share a folder but no settings —
turn on either, both, or neither.

```bash
nexus copilot-cli
nexus copilot-cli --model glm-latest
nexus copilot-cli off
```

## DeepSeek Harness

Connects a dedicated [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)
(`dsh`) profile to Fireworks. Nexus writes the provider, default model, and owner-only
credential under `~/.dsh/nexus/profiles/nexus/`. The separate DeepSeek home prevents
the Nexus profile from importing shared legacy settings. Other profiles do not inherit this route or
credential. Use `nexus deepseek launch` to open the Nexus web profile.
Launch uses standard installation directories rather than the inherited `PATH`.
Install `dsh` globally or in your standard user bin directory (such as
`~/.local/bin` on Unix or the default per-user npm directory on Windows).

Nexus honors `DSH_HOME`. If you use `--config-path <path>`, pass the same
`settings.yaml` path to `launch`; Nexus uses its containing directory as the harness home.
Upgrades clean up legacy shared entries only when a Nexus backup verifies ownership.
Upgrade and uninstall check both `~/.dsh` and the current `DSH_HOME`, plus custom
locations recorded by Nexus. They cannot discover a previous unrecorded home or
a backup directory used with only `--data-dir`. For each such setup, run
`nexus deepseek on` to migrate or `nexus deepseek off` to disconnect, using the
original `DSH_HOME`, `--config-path`, and `--data-dir` as applicable. If the
backup is missing, review the old `.env`, `.credentials.yaml`, settings, and
patches for stale Fireworks or provider keys, remove those copies, and rotate
the affected keys.

On Windows, setup, launch, and key rotation require a private Nexus profile.
If Nexus cannot verify the permissions, use a private local DeepSeek home or
restrict access to your Windows user, SYSTEM, and Administrators before retrying.

```bash
nexus deepseek
nexus deepseek --model glm-latest
nexus deepseek launch
nexus deepseek off
```

## Hermes Agent

Sends [Hermes Agent](https://github.com/NousResearch/hermes-agent) through Fireworks: selects
Hermes's built-in Fireworks provider in `~/.hermes/config.yaml` with **Nexus Auto** as the
default model (unless you pass `--model`), and saves your key as `FIREWORKS_API_KEY` in
`~/.hermes/.env` (owner-only). Hermes's `/model` picker lists it first under Fireworks AI as
`nexus-auto`, and the status bar names it Nexus Auto. Nexus Auto's provider keys and request
attribution ride the `providers.fireworks` entry's `extra_headers`.
To list and route Nexus Auto, `on` also writes a small Hermes provider plugin to
`plugins/model-providers/fireworks/` beside `config.yaml`. Hermes loads it in place of its bundled
Fireworks provider; it reuses that provider unchanged apart from the Nexus Auto row and sends
`nexus-auto` requests as `auto`.
Honors `HERMES_HOME`; `--config-path <path>` for a `config.yaml` elsewhere (`.env` and the plugin
stay next to that file). `off` restores both files and the plugin directory from the snapshot, or,
if Hermes rewrote the config in the meantime, takes back only what Nexus set.

```bash
nexus hermes
nexus hermes --model glm-latest
nexus hermes off
```

## Factory Droid

Sends [Factory](https://factory.ai)'s Droid (the `droid` CLI and the Factory desktop app, which
share one settings file) through Fireworks. `on` adds one entry to `customModels` in
`~/.factory/settings.json` for every Fireworks model your account can call, with ids
`custom:nexus/<model>` and each model's own name, and makes **Nexus Auto**
(`custom:nexus/auto`) the default model unless you pass `--model`. The entries use Factory's
`generic-chat-completion-api` provider at `https://api.fireworks.ai/inference/v1` (your
data-residency endpoint when your account has one), with Nexus Auto's provider keys and
request attribution in each entry's `extraHeaders`. Your own custom models and
every other setting are kept. A re-`on` keeps your current Nexus model and brings the list in
line with your account's models.

Droid reloads the file on its own: pick a Nexus model under Custom Models in `/model`, or use
`droid exec --model custom:nexus/<model>`. While Nexus is on, `settings.json` is owner-only
(it can hold keys); `off` puts back the mode it had. A symlinked `settings.json` stays a link:
Nexus edits the file it points at. Settings comments aren't kept while Nexus is on (the
file is written as plain JSON; Droid rejects trailing commas). `--config-path <path>` for a
`settings.json` elsewhere. `off` puts the original file back byte-for-byte, or, if Droid changed
it in the meantime, removes only the Nexus entries and restores your previous default model.

```bash
nexus factory
nexus factory --model <model-id>   # any id from `nexus models`
nexus factory off
```

`nexus droid` works too: it is the same command under the name of Factory's CLI.

**Your Fireworks key stays in Nexus's key store.** Each entry names an `apiKeyHelper` that
fetches the key from Nexus's key store (the macOS Keychain, or your OS's secret store), so
`settings.json` holds no Fireworks key, and a key you rotate with `nexus login` reaches Droid
without another `on`. Nexus sets this up only when every Droid it finds (the `droid` command and
Factory.app's bundled one) is 0.189.0 or newer, the key store holds the key you are connecting
with, and the helper prints it the way Droid will run it. Otherwise the key goes on each entry
as before, and `on` says why. `NEXUS_FACTORY_KEY_HELPER=0 nexus factory on` always puts the key
on the entries. Not on Windows yet.

## Claude Desktop

> **Limited: while Nexus is on, Claude Desktop opens a new local workspace without your chats, and each imported connector needs a one-time re-auth. To return to your main workspace, run `nexus claude-desktop off` and reopen Claude Desktop. Nothing is lost. For the fullest experience, use Claude Code, Codex, or the ChatGPT desktop app.**

Runs Claude Desktop's Chat, Cowork, and Code surfaces on Fireworks models, with the
Fireworks line-up and per-model effort menus in the picker. Family defaults start on
`auto` for Opus and Fable, `glm-latest` for Sonnet, and `glm-flash-latest` for Haiku.

```bash
nexus claude-desktop on                # switch Desktop to Fireworks; imports your connectors
nexus claude-desktop on --model <id>   # add a serverless model to the picker
nexus claude-desktop mcp sync          # re-import connectors you've added since
nexus claude-desktop off               # restore your previous setup
```

Quit and reopen Desktop after `on`/`off`. Requires macOS or Linux and a stored credential
(`nexus login`). Linux is unofficial: Anthropic documents Desktop's third-party mode for
macOS and Windows only, but the Linux build ships the same mechanism and Nexus CLI drives it
the same way.

**How it works.** `on` writes a third-party inference provider profile (Desktop's own
mechanism) pointing at a small loopback shim service (launchd on macOS, systemd user unit
on Linux) that maps model names and mirrors the model catalog. The shim auto-starts at
login; if it's ever down, `nexus claude-desktop status` says so and `nexus claude-desktop restart` brings it back. On
Linux, `on` needs a systemd user session (the normal case when logged in).

**Connectors are managed through Nexus CLI** — Desktop's in-app connector browser is suppressed
in third-party mode:

- `on` imports connectors from your session history, previous Desktop config, and claude.ai
  org registry. Each needs a **one-time re-auth** the first time you use it.
- `mcp sync` re-imports; `mcp add <name> <url>` / `mcp remove <name>` manage entries by hand.
  Your connector setup survives `off`/`on`.
- **Google connectors** (Gmail, Drive, Calendar, BigQuery) and **Figma** can't self-register:
  register your own OAuth client once, e.g.
  `nexus claude-desktop mcp add gmail https://gmailmcp.googleapis.com/mcp/v1 --client-id "<ID>.apps.googleusercontent.com" --client-secret "GOCSPX-..."` (a value travels in shell history, so treat with care),
  or use Figma's local server: `nexus claude-desktop mcp add figma-desktop http://127.0.0.1:3845/mcp`.

**What changes in third-party mode** (Claude Desktop's rules, not Nexus CLI bugs):

| Change | Workaround |
|---|---|
| In-app connector browser / one-click add is gone | `mcp sync` / `mcp add` |
| Connectors relying on your claude.ai sign-in need an OAuth client | Google/Figma recipes above |
| Chat, Cowork and Code use the Fireworks picker, not your claude.ai subscription models | `off` restores them |
| Third-party mode does not show your claude.ai chats, projects, artifacts, memory, or scheduled tasks. Nothing is deleted, and `off` brings them back. | Recreate what you need while connected |
| New chats, projects, artifacts, and memory are saved only on this computer. They don't appear on claude.ai web or mobile and can't be shared. | Run `off` to share or work on the web |
| Skills and plugins are copied over on `on`. Run `on` again to copy ones you add later. | Re-run `nexus claude-desktop on` |
| Cowork and Chat can reach any website. To limit that, set Allowed egress hosts in Developer → Configure Third-Party Inference; `on` keeps your list. | Third-party mode blocks all hosts when the list is unset, so `on` writes `coworkEgressAllowedHosts: ["*"]` |
| Scheduled tasks run only while the computer is awake; Chat has no past-chat search; voice mode is unavailable | `off` restores them |

Anthropic's own summary: [third-party feature matrix](https://claude.com/docs/third-party/claude-desktop/feature-matrix).
If `status` shows the shim NOT RESPONDING, run `nexus claude-desktop on` to restart it.

## FireRouter is now Nexus Auto

FireRouter is now **Nexus Auto**, model ID `auto`: one model ID that picks a Fireworks open
model or an Anthropic or OpenAI model for each user turn. FireRouter routes such as
`firerouter` and `firerouter/opus`, and the latency-first `auto-instant`, are **retired as
model selections**. `auto` is the main default across harnesses; Claude Code tier slots
and Claude Desktop family defaults keep the exceptions described in their sections.

**Selecting one fails**, on every harness (including Claude tier-slot flags):

```text
✗ Error: --model firerouter is no longer supported. Use --model auto instead. Run: nexus claude help
```

Nothing is written and no key is stored. The replacement named in the error is flag-specific (for example, `--sonnet firerouter` says to use `--sonnet auto`). You can also name a concrete model from `nexus model list`.

**Already on one?** Upgrading moves a stored FireRouter selection to `auto` on every
harness, re-running `nexus <harness>` does the same, and retired picker rows leave with it.
`status` and `off` still read a stored config, so nothing breaks before you upgrade.

### Anthropic and OpenAI keys for Nexus Auto

Nexus Auto uses an Anthropic or OpenAI model only when a credential for it reaches the
request. Save your own keys once with `nexus auto`; Nexus CLI sends each one from every harness
that can carry it and has no credentials of its own for that provider:

```bash
nexus auto --anthropic-api-key   # prompts for the key; saved to ~/.nexus/config.json
nexus auto --openai-api-key      # prompts for the key
nexus opencode                              # run each harness again to apply
nexus auto                                  # shows which keys are saved
nexus auto --unset openai-api-key           # clear it here and in every harness
```

| Harness | Anthropic turns | OpenAI turns |
|---|---|---|
| Claude Code (and Claude Agent SDK via Claude Code settings) | Claude Code's own sign-in (`claude login`, or `ANTHROPIC_API_KEY`) | Saved key |
| Codex, ChatGPT desktop app | Saved key | Codex's own sign-in |
| OpenCode, Pi, VS Code, Copilot CLI, DeepSeek Harness | Saved key | Saved key |
| Claude Desktop | Saved key, sent live by the local shim | Saved key, sent live by the local shim |
| Cursor, Copilot app | Provider Key | Provider Key |

A [Provider Key](https://docs.fireworks.ai/nexus/provider-keys) on your Fireworks account
works in every harness, with nothing stored locally.

- A saved key only fills a gap: Claude Code never gets the Anthropic key (its login covers
  Claude turns), and Codex never gets the OpenAI key (its sign-in covers GPT turns).
- Nexus CLI writes a saved key into the harness config as an `x-anthropic-api-key` or
  `x-openai-api-key` header (files are mode `0600`). VS Code gets it on the `auto` row
  only. Claude Desktop's shim adds it to auto turns on the next request; after `nexus update`, the shim restarts so code updates take effect without a re-run.
- While `nexus auto --providers fireworks` is set, saved keys stay saved but no harness
  gets them: the next `nexus <harness>` removes them, and `nexus auto --reset` followed by
  `nexus <harness>` sends them again.
- Nexus CLI never sends `ANTHROPIC_API_KEY` or `OPENAI_API_KEY` from your environment, so a
  key exported for another tool never starts billing Anthropic or OpenAI. A harness can
  still read its own variable: Claude Code uses `ANTHROPIC_API_KEY`, Codex signs in with an
  OpenAI key.
- `<harness> on` doesn't take `--anthropic-api-key` / `--openai-api-key`; it points you to
  `nexus auto`. `nexus configure --anthropic-api-key` / `--openai-api-key` / `--unset` still
  work but are deprecated.

> The old `--router` flag is gone. Use `--model auto`. `--routing-preference` is deprecated
> and has no effect.

FireRouter as a gateway product: [FireRouter overview](https://docs.fireworks.ai/ecosystem/firerouter/overview).

## Models

```bash
nexus model list                 # browse (alias: nexus models)
nexus model list --search glm
nexus model list --refresh       # skip the 1-hour cache
nexus model list --json
```

Lists coding-ready serverless models plus the `-latest` router aliases
(`glm-latest`, `kimi-fast-latest`, `minimax-latest`, …). Prefer the aliases over pinned
versions — they follow new releases on their own. Results are cached for **1 hour**;
offline, the last cached list is shown instead of an error. Retired routers never appear
(see [Nexus Auto](#firerouter-is-now-nexus-auto)).

**Ultra-fast serving mode.** Ultra-fast routers, such as
`deepseek-v4p1-flash-1017-ultrafast`, appear under **FAST ROUTERS** alongside the
`-fast-latest` aliases. They remain separate from standard `-latest` aliases; there is
no `-ultrafast-latest` alias. Claude Code's picker labels their rates **Ultra-fast tier**.
Select one by its router ID to use that serving mode and its rates:

```bash
nexus claude --model deepseek-v4p1-flash-1017-ultrafast
```

**Short names everywhere.** `glm-latest` and full `accounts/fireworks/...` IDs both work;
harnesses store the form they use themselves (Pi stores full IDs, most others short names).
US-only routers take short names too, when a US router appears in your account's catalog (see [US-only Serverless](https://docs.fireworks.ai/serverless/us-only-serverless)). Check with `nexus model list`:

```bash
nexus claude on --model kimi-k3-us
nexus opencode on --model glm-5p3-us
```

Which key is used, in order: `--api-key` → saved key. `FIREWORKS_API_KEY` in your environment is ignored. For rates,
`nexus model list` and `nexus claude status` show Fireworks serverless pricing — not the
Anthropic list prices Claude Code displays (see [Pricing estimates](#pricing-estimates)).

### Pricing estimates

Claude Code's picker and session estimates use **Anthropic list prices**, while Fireworks
bills at **serverless rates**, so the in-app number can look much higher than your real bill.
Trust `nexus claude status`, `nexus model list`, and the
[billing dashboard](https://app.fireworks.ai/account/billing).

## Azure (Microsoft Foundry) endpoints

Fireworks models are also first-party models inside
[Microsoft Foundry](https://docs.fireworks.ai/ecosystem/integrations/azure-foundry), billed
through Azure. Foundry speaks an OpenAI-compatible API, so **OpenCode, Pi, Cursor, and
VS Code** can point there instead of the Fireworks gateway (Claude Code and Codex can't —
neither speaks Foundry's transport).

```bash
nexus configure --provider azure \
  --base-url https://<resource>.services.ai.azure.com \
  --api-key <azure-api-key>

nexus opencode      # goes through your Foundry endpoint
```

- **Endpoint.** Whatever you paste (resource root, portal project endpoint, `/models` route)
  is tidied into `https://<resource>.services.ai.azure.com/openai/v1`. Find it under
  **Project settings** in the Foundry portal.
- **Auth.** Your **Azure** key (not `fw_`), saved as-is or as an `$AZURE_API_KEY` reference.
- **Model.** Your Foundry **deployment** name (the catalog name without the `fireworks-ai/`
  prefix, e.g. `FW-GLM-5.2`). Defaults to `FW-GLM-5.2`; pick per run with `--model`, or
  per command with `--azure --base-url …`.
- Each harness gets its own `fireworks-azure` provider; `off` restores exactly, and
  `nexus configure --provider fireworks` switches back. `model list` doesn't apply in Azure mode.

| Harness | Provider |
|---------|----------|
| OpenCode | `provider.fireworks-azure` in `opencode.json` |
| Pi | custom `openai-completions` provider in `models.json` |
| Cursor | OpenAI-compatible URL, deployment, and key in `state.vscdb` |
| VS Code | custom endpoint model in `chatLanguageModels.json`; key in `safeStorage` |

## CLI reference

Harness-first: `nexus <harness> <command>`, plus a few global commands.
`nexus <harness>` with no command runs `on`.

**Per harness** (`claude`, `claude-desktop`, `opencode`, `codex` / `chatgpt`, `pi`, `cursor`, `vscode`, `copilot-app`, `copilot-cli`, `deepseek`, `hermes`, `factory`)

```text
nexus <harness> on           Send the harness through Fireworks (the default when no command given).
nexus <harness> off          Bring back your previous provider/config.
nexus <harness> status       Show the provider, auth, and model mapping.
nexus <harness> status --json  Same state as JSON (for CI checks).
nexus <harness> help         Help for that harness.
```

`keyCurrent` in `nexus status --json` says whether a harness that's on sends your stored Fireworks key: `true` (it holds that key, or fetches it per request through Nexus, like Claude Code's `nexus key export` helper), `false` (it still holds a different Fireworks key, e.g. after switching accounts; run `nexus <harness> on` again), or `null` (off, no key, a `$FIREWORKS_API_KEY` reference whose value Nexus doesn't control, or a copy that can only be read through a keychain prompt, which `status` never triggers). Keys are compared in memory and never printed.

Claude adds `nexus claude usage` and `nexus claude demo`. A few plumbing commands also exist but stay out of the main flow: `nexus key export` (print a stored key), `nexus claude-desktop mcp list|add|remove|sync`, and `nexus claude demo clean`.

**Global**

```text
nexus login                  Sign in through your browser (creates this machine's key).
nexus logout                 Clear the stored key (keychain entry + config ref).
nexus logout --revoke        Revoke this machine's key too; you approve it in the browser.
nexus status                 Show sign-in state, environment, key storage, and each harness (on/off, installed).
nexus status --json          Same as JSON. Each `perHarness` entry has `id`, `enabled`, `installed`, and `keyCurrent`.
nexus model list             Browse the serverless catalog (`models` is an alias).
nexus configure              Set the provider (Azure/Foundry).
nexus auto                   Show the auto router's provider scope and saved keys.
nexus auto --anthropic-api-key   Prompt to save an Anthropic key for Nexus Auto (`--openai-api-key` for OpenAI).
nexus auto --unset openai-api-key      Clear a saved key here and in every harness.
nexus auto --providers fireworks   Route auto only to Fireworks-hosted models, then run `nexus <harness>` again.
nexus auto --reset           Back to the default scope.
nexus update                 Update Nexus CLI (`upgrade` is an alias).
nexus uninstall              Switch off + restore every harness, then remove Nexus CLI.
nexus --version              Print the installed CLI version (-V; --json for machine-readable).
nexus help                   Show help (`help <topic>` or `<harness> help`).
```

**Plumbing (used by recipes and CI):** `nexus key export [--openai | --anthropic] [--stored-only]`,
`nexus claude-desktop mcp list|add|remove|sync`, and `nexus claude demo clean`. Use `nexus <harness> help`
or a command's `--help` for options.

`nexus auto` narrows the `auto` router globally (not per harness): with nothing saved it
auto-selects based on your setup; `--providers fireworks` restricts it to Fireworks-hosted
models, and `--providers vertex` restricts it to Google Vertex AI. Combine them with
`--providers fireworks,vertex`. Claude Desktop picks up the scope on the next
request, and Cursor cannot carry it. For other harnesses, re-enable with
`nexus <harness> on` to apply the scope.
Your account's model restrictions always apply first.

To pin Gemini 4 Neon in Claude Code, run `nexus claude on --model gemini-4-neon`.

## Keys and storage

- **Your Fireworks key** is never stored literally in `~/.nexus/config.json`: that file holds a **reference** (`{keychain:fireworks-api-key}`). The key lives in the OS keychain, or an encrypted-file/plaintext fallback when no secret service exists (`nexus status` says which). Saved Anthropic/OpenAI Auto keys (and an Azure key you provide directly, rather than as an `$AZURE_API_KEY` reference) are the exception: they live literally in the same owner-only file (mode `0600`).
- `login` first asks which account you use: a Nexus account (Pro, Team, or Enterprise plan at
  nexus.fireworks.ai) or a Fireworks Platform account (app.fireworks.ai). That picks the browser
  sign-in and the API-keys page it points you to. A Nexus account signs in on the Nexus web app,
  which hands the CLI a key and nothing else; a Platform account signs in on the Platform's hosted
  sign-in, which creates a machine key. At a terminal, browser sign-in is the only way in: `--paste`
  is refused, and so are `--with-token` and `--api-key`. Without a terminal (CI, scripts), where no
  one can approve a browser sign-in, `nexus login --with-token < key.txt` (or `--api-key <key>`)
  stores an API key you made on the keys page. Nexus never refreshes or deletes such a key: renew
  or revoke it on the API keys page. Nexus ignores `FIREWORKS_API_KEY`. `--browser` goes straight to
  the Nexus browser sign-in (keeping this machine's key if it still works; add `--force` to replace
  it), and `--account <id>` signs in through your company's custom SSO.
  After an SSO sign-in, the next `login` offers that account's SSO first, so you don't retype the ID.
  The Nexus browser sign-in returns to a listener on this machine's port 18000, over SSH too.
  When the browser is on this machine and 18000 is taken (another sign-in, or a port forward),
  it uses a random free port instead and says so; over SSH it stays on 18000, since the forward
  names that port.
  The link it opens (or prints, or reports as `authorize_url`) is a one-time local page,
  `http://localhost:18000/s/…`, that hands the browser on to the approval page. The first browser
  to load it owns the sign-in: a second browser loading it stops the sign-in (`--json` error code
  `contested`, exit 1) and undoes a key
  being stored at that moment, putting the previous one back; the callback counts only from
  the browser that loaded the page. That keeps another account on a shared machine from slipping
  its own approval into yours.
  Over SSH it prints the URL to open on your own computer: connect with the port forwarded
  (`ssh -L 18000:localhost:18000 <host>`, or `LocalForward 18000 localhost:18000` for that host in
  `~/.ssh/config`) and the browser comes back to this machine through it.
  If you can't forward the port, `--paste-code` is an opt-in fallback: after you approve, the page
  shows a one-time code (it expires in 2 minutes) to paste back into the terminal. Only paste a
  code from a browser you are using right now, never one someone sent you: a code shown in a
  browser can be phished. A pasted code is tied to the URL this terminal printed: if the web app
  refuses it (approved from another terminal's URL, expired, or already used), login prints a
  fresh URL and asks for the new code.
  Every key the Nexus sign-in makes or deletes is approved in the browser: a sign-in that replaces
  this machine's key (`--force`, "Sign in again and replace?", or a key in its last day) asks the
  web app to make the new key and delete the old one in the same approval. The old key is deleted
  only after this machine has stored the new one and confirmed it to the web app (within 5
  minutes); if that confirmation fails, login puts the old key back (it still works), the web app
  deletes the new one, and login says the replacement didn't finish (`--json` error code
  `refresh_unconfirmed`). With an older web app that doesn't ask for that confirmation, the old
  key is deleted during the approval itself, before the new key is stored. If the old key couldn't
  be deleted, login says so and where to revoke it.
  A Fireworks Platform or company-SSO sign-in that replaces this machine's key (`--force` or
  "Sign in again and replace?") deletes the old key itself, with the token from that same
  sign-in, once the new key is stored and the Fireworks API accepts it. It only deletes the key
  this CLI made and still holds, never a pasted key or one the Nexus web app made. It keeps the
  old key, and says where to delete it, when the new key can't be checked yet, a connected
  harness still holds the old key (its update failed, or, like Cursor, it only takes a new key on
  `nexus <harness> on`), or the delete is refused.
  On success it re-saves the key into every connected harness that keeps its own copy, so a
  rotated key reaches all of them.
- For a recorded key minted by browser sign-in, `logout` can also revoke it server-side
  (answer the prompt or use `--revoke`). You approve the revoke in the browser; no key ever
  deletes a key, and no new key is made. A Nexus account's key is deleted by the web app (over
  SSH through the forwarded port, or `--paste-code`, as for sign-in); a Platform or SSO account's key is deleted with a
  sign-in token from a browser sign-in at a terminal.
  If revocation cannot complete, a terminal asks `Log out anyway?` (default no);
  non-TTY `--revoke` exits nonzero. Declining or failing without agreeing to log out
  keeps the stored key and revoke record for a retry. `logout --json` (the desktop app) opens
  the browser for the approval without needing a terminal (its URL also comes as an
  `authorize_url` line, then `waiting` and `exchanging`, as for `login --browser --json`;
  `--no-open` leaves opening it to the app), always logs out, and reports
  `keyDeleted: false` with a warning when the key couldn't be deleted. When no browser can be
  opened and there is no terminal (CI), it doesn't wait for an approval: it logs out at once and
  warns until when the key stays active and where to revoke it. `login --browser` in the same
  spot fails at once (`--json` error code `no_browser`).
  A key stored with `--with-token` or `--api-key` (or by an older version) is only removed locally, even
  with `--revoke`: logout says the key stays active on Fireworks and where to revoke it (a
  `--json` warning), and non-TTY logout succeeds if local cleanup succeeds.
- `login --browser --json` and `logout --json` print JSON lines on stdout ending in a `result`
  line (never the key); `--version --json` lists them under `capabilities` (`key-actions-v1`:
  browser-approved key actions, including `logout --revoke --json`; `paste-code`: `--paste-code`). Keys made by the
  Nexus browser sign-in expire after 7 days: when the web app says when, the login result's
  `key.expiresAt` holds it (ISO 8601; capability `login-json-key-expiry`), `nexus status` shows
  it and warns in the last day, and a browser sign-in in that window replaces the key.
  When the sign-in replaced this machine's previous key, the result's `previousKey` says what
  happened to it: `deleted`, `kept` (still active; the output says where to delete it) or
  `unknown` (capability `login-json-previous-key`).
- If a browser sign-in is interrupted before it finishes, an unused key it made may be left on
  your account: it is listed on the API keys page and expires within 7 days.
- Some harness configs hold their own copy of the key (Claude's header, Codex, OpenCode, Pi,
  DeepSeek, Hermes Agent's `.env`, Factory Droid's `settings.json`); Cursor and VS Code use IDE
  `safeStorage`. Files that hold keys are owner-only.
- `nexus auto --unset <key>` clears a saved Anthropic/OpenAI key and removes it from every
  harness that stored a copy (Claude Code keeps an Anthropic key it signs in with).
- `--home <path>` overrides HOME for config lookup. `--data-dir <path>` moves the backup/state folder, but only on harnesses that take it (Claude Code, OpenCode, Codex/`chatgpt`, Pi, Copilot CLI, DeepSeek, Hermes Agent, and Factory Droid). Handy for sandboxes and tests.

**`FIREWORKS_API_KEY` interaction.** Nexus ignores it. Run `nexus login` to sign in.
`<harness> on` uses the stored key, not `FIREWORKS_API_KEY` from your shell.

## Troubleshooting

| Symptom | Fix |
|---------|-----|
| Harness still uses the old model or provider | Fully restart the harness (Claude Code: exit and `claude --resume <id>`). Settings apply per session. |
| Cursor / VS Code / Copilot changes don't stick | Quit the app (`Cmd-Q`) **before** `on`/`off`; a running app saves over your edit. |
| Only Fireworks models answer in Cursor | Expected while connected. `nexus cursor off` brings back built-ins. |
| `--model firerouter…` or `--model auto-instant` is rejected | Both routers are retired. Use `--model auto` (or a concrete model from `nexus model list`). |
| A picker or config still shows `firerouter` | Re-run `nexus <harness>` (or `nexus update`): the selection moves to `auto` and retired rows are dropped. |
| Claude Code shows a scary cost estimate | It uses [Anthropic list prices](#pricing-estimates). Check `nexus claude status` for Fireworks rates. |
| Auto mode check requests add charges not shown in Nexus | [Safety checks](#auto-mode-safety-checks) bill to your Fireworks account at Fireworks rates, separately from the main model. `nexus claude usage` and the status line read local transcripts and may not include these checks. |
| Claude session breaks after pasting an image | A [text-only](#text-only-models-and-images) model was active. `/rewind`, then pick a vision model. |
| A harness gets 401s after you rotated your key | Run `nexus login` — it re-saves the new key everywhere. Quit VS Code first. |
| No Fireworks API key found | Run `nexus login` to sign in. `FIREWORKS_API_KEY` in your environment is ignored. |
| ChatGPT app thread ignores Fireworks models | Threads keep the provider they started on. Start a new thread (see [Codex](#codex)). |
| Codex or the ChatGPT app says `duplicate key` in `config.toml` | Quit the app, then run `nexus update` (or `nexus codex on`): it keeps the newest Fireworks headers and removes the stale copy. |
| Something else | `nexus status` shows sign-in, environment, storage, and whether each harness is on and installed. |

### Text-only models and images

Claude Code can't tell which models see images, so pasting an image on a text-only model can
break the session. `nexus claude status` marks every model `vision` or `text-only`, and
adding a text-only model with `--model` prints a one-line warning. Recover with `/rewind`.

## Update and uninstall

```bash
nexus update          # or re-run the installer
nexus uninstall        # restores every harness, then removes ~/.nexus and the launcher
nexus uninstall --force   # skip prompts (CI / scripts); safety checks still apply
```

Uninstall also restores Factory Droid and Hermes configs set up with `--config-path`
(or another path flag). Other harnesses' custom-path configs are left as they are,
so edits you made there aren't lost; uninstall names each one that still points
at Fireworks so you can remove those settings yourself.

On Windows, uninstall refuses with exit code 1 if Nexus Desktop or another process
is using `~/.nexus/cli` when uninstall starts. Nothing is restored or removed, even
with `--force`. Quit Nexus Desktop
and stop any other processes listed in the error, then rerun `nexus uninstall`.
If Windows cannot safely inspect the processes, uninstall also refuses rather than
risk removing files in use. It checks again before file cleanup, so a process
started during restoration can also stop removal. This safety check does not apply
on macOS or Linux.

Upgrades leave your settings alone apart from re-saving keys and small forward migrations
(VS Code's provider `apiType`, Claude's `ENABLE_TOOL_SEARCH`, removing the Claude telemetry
opt-outs older versions set, catalog refresh in each
picker, Codex's sign-in mode, and moving retired-router selections to `auto`). The final
step runs in a fresh process, so migrations come from the new version.

**Coming from FireConnect (pre-0.10.0)?** Re-run the installer above once: it replaces the
old command with `nexus`, moves `~/.fireconnect` to `~/.nexus`, and keeps your harnesses,
key, and settings. From then on every command is `nexus` — and rename any `FIRECONNECT_*`
variables to `NEXUS_*`. Upgrading from
**before 0.9.0** with Claude connected asks before briefly restoring your original settings,
then tells you to reconnect with `nexus claude`.
