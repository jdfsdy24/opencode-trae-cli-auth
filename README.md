# opencode-trae-cli-auth

A provider plugin for **Magpie** (and OpenCode) that brings the models of TRAE CN
(MiniMax, Kimi, GLM, DeepSeek, Doubao…) into your coding agent, using the
official **TRAE CLI** (`traecli`) and your own account. Personal and enterprise
(Doubao / Feishu SSO) sign-ins both work; enterprise accounts use the quota the
company gave them.

Every request is a real request through the official CLI: the plugin starts
`traecli acp serve` and talks to it over ACP (the Agent Client Protocol). It
does not copy any private API or impersonate the app.

## How it works

```
Codex / Claude Code / OpenCode / Magpie UI
        │  OpenAI chat completions (streaming), Responses, Anthropic messages
        ▼
  this plugin ── ACP over stdio ──▶ `traecli acp serve`
        │                              │
        │        stdio MCP server ◀────┘  (the agent's own tools)
        ▼
  tool_calls ──▶ agent runs the tool ──▶ tool result back into the MCP call
```

- **Sign-in.** `magpie plugin login traecli` prints a link to the TRAE
  authorization page. Sign in there. Paste a code only if prompted. The two
  sign-in methods are **enterprise SSO** (Doubao enterprise console,
  `console.enterprise.trae.cn`) and **personal account** (phone number with an
  SMS code, or email, on `www.trae.cn`). Both can be added to the same
  provider and used side by side — in Magpie's provider card use "add another
  account" and pick the other method.
- **Private home.** The CLI runs with its own `HOME` under Magpie's config
  folder, one per sign-in, so it never touches your own `~/.trae` sign-in and
  two accounts never swap each other's credential.
- **Portable sign-in.** That folder is packed into the account's sign-in, so a
  restarted Magpie (or a fresh machine with the same key) can restore it. When
  the CLI refreshes its token, the new state is saved back to the account
  automatically (and periodically through `auth.refresh`).
- **Tool calls.** When the agent's request carries `tools`, they are offered to
  the TRAE model as an MCP server. A tool the model calls is returned as an
  OpenAI `tool_calls` answer; the agent runs it and sends the result back as a
  `role: "tool"` message, which is passed into the waiting MCP call. Only calls
  to those MCP tools are auto-approved; the CLI's own shell and file tools are
  refused.
- **Sessions.** Conversations continue on the same ACP session (send the
  `x-traecli-session` header to pin one; otherwise it is derived from the first
  two messages).

## Models

Every model below was called through the Magpie gateway (`traecli/<id>`, one
"reply OK" request each) on 2026-12-23 with an enterprise (Doubao SSO) account,
TRAE CLI 0.225.0. All 28 answered; a warm request took 5–15 s. Two more ids,
`MiniMax-M4-Highspeed-Max` and `Kimi-K3.1-Pro-Highspeed-Max`, are the same
models with reasoning effort pinned to the CLI's highest level (`high`).

| Vendor | Model ids |
| --- | --- |
| Doubao | `Doubao-Seed-2.2-Turbo` (default), `Doubao-Seed-Evolving`, `Doubao-Seed-2.1-Pro-0915`, `Doubao-Seed-2.1-Turbo`, `Doubao-Seed-Code` |
| Coze | `Coze-2.2-Turbo` |
| Kimi | `Kimi-K3.2-Flash`, `Kimi-K3.1-Pro-Highspeed`, `Kimi-K3.1-Pro-Highspeed-Max`, `Kimi-K3.1-Pro`, `Kimi-K3`, `Kimi-K2.8-Preview` |
| GLM | `GLM-5.4`, `GLM-5.3-FlashX`, `GLM-5.3-Flash`, `GLM-5.3` |
| DeepSeek | `DeepSeek-V4.1-Flash-1214`, `DeepSeek-V4.1-Flash-1017`, `DeepSeek-V4.1-Flash`, `DeepSeek-V4-Pro` |
| MiniMax | `MiniMax-M4-Highspeed`, `MiniMax-M4-Highspeed-Max`, `MiniMax-M4`, `MiniMax-M3.1-Flash` |
| MiMo | `MiMo-V2.6-Pro`, `MiMo-V2.6-Flash` |
| Step | `Step-5`, `Step-5-Preview` |
| Qwen | `Qwen4-Max`, `Qwen3.8-Max` |

Magpie's model list shows 24 of them by default and leaves out the four Qwen
and Step models; call them by id or list them for agents in Magpie's model
settings.

Which models an account may use is decided by TRAE. The list here is what the
plugin offers; a model TRAE stops offering answers with a `model_not_found`
error. Tool calls were tested with `DeepSeek-V4-Pro` and `MiniMax-M4-Highspeed`
(see Limits).

## Install

[Open the plugin in Magpie](https://usemagpie.ai/p/github/jdfsdy24/opencode-trae-cli-auth),
confirm installation, then select **TRAE CLI** in Providers. If installed already,
check for plugin updates first. This is a community GitHub plugin.

```sh
magpie plugin add /path/to/opencode-trae-cli-auth   # local folder
# or, from this repository:
magpie plugin add github:jdfsdy24/opencode-trae-cli-auth
magpie plugin login traecli
```

When the plugin loads, it installs the [official TRAE CN CLI](https://docs.trae.cn/cli_get-started-with-trae-cli)
in the background. Linux and macOS use `install.sh` and need `sh` and `script`.
The download can be several hundred MB. The installation
log is `<magpie config>/trae-cli-provider/install.log`. If you sign in before it
has finished, Magpie shows that the setup is still running — sign in again once
it is done. The plugin's private home is `<magpie config>/trae-cli-provider/`.

On a server (for example Railway) keep `~/.config/magpie` on a persistent
volume: the CLI and the sign-in live there, and without it every restart
downloads the CLI again and needs a new sign-in.

### Windows

Starting with 0.2.6, run Magpie or OpenCode directly on Windows, without WSL,
Git Bash or a separate CLI installation. The plugin uses Windows PowerShell
5.1 to run [TRAE's Windows installer](https://trae.cn/trae-cli/install.ps1)
in a private directory, keeping existing commands and the user PATH intact.
It launches `traex.exe` directly for login and ACP. Each account has a separate
`USERPROFILE` and TRAE home. The MCP connection uses an authenticated loopback
socket, not a port exposed to the network.

From **0.2.7**, only Magpie (or OpenCode) opens the authorization link. The
plugin asks the official `traex app-server` for a URL over stdio instead of
letting `traex login` start a second browser inside the isolated CLI profile.
Both enterprise SSO and personal sign-in use the CLI's local callback. Complete
sign-in on the same Windows computer, then return to Magpie. If automatic
opening is off, open the displayed link in your usual browser.

For a remote Windows host or an older CLI without this app-server protocol,
set `TRAECLI_LOGIN_MODE=cli` before starting Magpie to use the CLI's original
code flow. The CLI may open the page on that host; if needed, copy the link
to your browser and paste the resulting code into Magpie. The plugin never
starts a second flow automatically. Never share the link, code or account key.

If setup stalls, check `%USERPROFILE%\.config\magpie\trae-cli-provider\install.log`
(or `%XDG_CONFIG_HOME%\magpie\trae-cli-provider\install.log` when set). Check
that PowerShell scripts are allowed by your organization and that the official
download is reachable. Retry sign-in after setup finishes.

## Use

Gateway: `http://127.0.0.1:3425/v1`, API key `magpie`, model ids like
`traecli/MiniMax-M4-Highspeed`. All three API shapes work: `/v1/chat/completions`
(streaming and not), `/v1/responses`, `/v1/messages`.

See [Models](#models) below for the full, tested list.

In OpenCode, pick the `traecli` provider and a model.

## Limits

- The first request of a session is slow: about 30 s to start the CLI plus about
  15–20 s for the session; later turns in the same session take about 5–10 s.
- Each turn carries the CLI's own system prompt (about 16–17k tokens).
- Enterprise content-safety rules of TRAE apply to every answer.
- The TRAE model decides when to call a tool; it never runs the agent's tools
  itself.
- One TRAE CLI process runs at a time (`maxConcurrency: 4` queues requests).

## Test

Run `node --test test/bridge.test.mjs test/platform.test.mjs test/browser.test.mjs` for offline tests
without an account. On a clean Windows runner, `node test/windows-smoke.mjs`
also downloads the official CLI into a temporary directory and checks the two
sign-in links, callback listeners, cleanup and ACP startup. The hosted Windows
test also checks browser reuse. It does not submit a code or call a model.

```sh
HOME=/tmp/mphome XDG_CONFIG_HOME=/tmp/mphome/.config node test/local.mjs
HOME=/tmp/mphome XDG_CONFIG_HOME=/tmp/mphome/.config MODEL=DeepSeek-V4-Pro node test/tools.mjs
```

Both need a sign-in in the plugin's private home for that `XDG_CONFIG_HOME`.

## License

MIT.
