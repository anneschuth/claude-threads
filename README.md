

# Claude Threads

<p align="center">
  <img src="https://raw.githubusercontent.com/anneschuth/claude-threads/main/website/assets/logo.svg" alt="claude-threads logo: the letters ct laid out in one red thread" width="200">
</p>

<p align="center"><sub>Claude Code × Slack &amp; Mattermost</sub></p>

<p align="center">
  <a href="https://claude-threads.run"><strong>claude-threads.run</strong></a>
</p>

[![npm version](https://img.shields.io/npm/v/claude-threads.svg)](https://www.npmjs.com/package/claude-threads)
[![npm downloads](https://img.shields.io/npm/dm/claude-threads.svg)](https://www.npmjs.com/package/claude-threads)
[![CI](https://github.com/anneschuth/claude-threads/actions/workflows/ci.yml/badge.svg)](https://github.com/anneschuth/claude-threads/actions/workflows/ci.yml)
[![Coverage](https://img.shields.io/endpoint?url=https://gist.githubusercontent.com/anneschuth/4951f9235658e276208942986092e5ab/raw/coverage-badge.json)](https://github.com/anneschuth/claude-threads/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](https://opensource.org/licenses/Apache-2.0)
[![Node](https://img.shields.io/node/v/claude-threads.svg)](https://nodejs.org/)
[![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](https://github.com/anneschuth/claude-threads/pulls)

**Run Claude Code from your team's chat.** The bot lives on your machine, next to your checkout and your local tools. Sessions stream live into Slack or Mattermost threads where teammates watch and steer what Claude does. No cloud sandbox and no enterprise plan required: it works with the Claude subscription or API key you already have.

> _Think of it as screen-sharing for AI pair programming, but everyone can type._

<table>
  <tr>
    <td width="50%" valign="top"><img src="https://raw.githubusercontent.com/anneschuth/claude-threads/main/website/assets/screenshots/slack-thread.png" alt="A Claude Code session streaming into a Slack thread, with session header badges and live tool output"></td>
    <td width="50%" valign="top"><img src="https://raw.githubusercontent.com/anneschuth/claude-threads/main/website/assets/screenshots/mattermost-thread.png" alt="The same bot in a Mattermost thread, showing the session header table and Claude's reply"></td>
  </tr>
  <tr>
    <td align="center"><sub>Slack</sub></td>
    <td align="center"><sub>Mattermost</sub></td>
  </tr>
</table>

## How it works

1. Mention the bot in a channel: `@claude fix the flaky test in ci.yml`
2. It spawns a real Claude Code session in a working directory on your machine.
3. Everything streams into the thread: output, diffs, task lists, permission prompts.
4. Steer by replying in the thread or reacting with emoji. Anyone you invite can do the same.

## Features

- **Live streaming** - Responses, tool calls, diffs, and a sticky task list render in the thread as the session runs
- **Slack and Mattermost** - Connect multiple workspaces at once. Mattermost support means this also works where chat is self-hosted and cloud assistants cannot go
- **A session per thread** - Concurrent sessions, each with its own working directory, resumed automatically after a bot restart
- **Your machine, your setup** - Sessions use your local checkout plus whatever MCP servers and plugins you already configured
- **Your existing subscription** - Any Claude Pro/Max account or API key works. An optional multi-account pool routes each new session to the account with the most subscription headroom and cools down rate-limited ones ([docs](https://github.com/anneschuth/claude-threads/blob/main/docs/CONFIGURATION.md#claude-accounts-optional-multi-account-mode))
- **Permission control by emoji** - `default` prompts the thread for every tool use (👍/✅/👎), `auto` lets Claude's classifier approve low-risk actions, `bypass` skips prompts entirely. Switch per session with `!permissions`
- **Collaboration** - `!invite` teammates into a session; commits Claude makes get `Co-Authored-By:` trailers for everyone involved
- **A real chat citizen** - Nine MCP tools let Claude post files, follow permalinks, react, and DM, each behind its own guardrail (see [What Claude can do in your chat](#what-claude-can-do-in-your-chat))
- **Git worktrees** - `!worktree feature/foo` isolates Claude's changes on a branch
- **Memory** - Channels learn over time: `!remember` saves shared team notes every session sees, sessions distill durable facts when they end, and Claude's native auto-memory keeps per-repo project knowledge — all scoped per channel ([docs](https://github.com/anneschuth/claude-threads/blob/main/docs/CONFIGURATION.md#memory-memory-default-fully-enabled))
- **Routines** - `!routine every weekday at 9am, summarize open threads` schedules recurring work; runs post as new threads in the channel, or resume the paused session you name ("every hour, in this thread, ..."), confirmed before saving and managed with `!routines` ([docs](https://github.com/anneschuth/claude-threads/blob/main/docs/CONFIGURATION.md#routines-routines-default-enabled))
- **Watches** - `!watch when someone reports an incident, triage it` reacts to matching channel messages: a free keyword prefilter plus a semantic check fire a session right in the triggering thread ([docs](https://github.com/anneschuth/claude-threads/blob/main/docs/CONFIGURATION.md#watches-watches-default-enabled))
- **Pull request updates** - the bot follows the GitHub pull requests a session opens and reports checks, reviews and the merge in its thread; react 👍 to have Claude fix what came up ([docs](https://github.com/anneschuth/claude-threads/blob/main/docs/CONFIGURATION.md#pull-requests-pullrequests-default-enabled))
- **Files both ways** - Drop any file into the chat for Claude to read, with full multimodal for images and PDFs; Claude posts screenshots, plots, or PDFs back with `send_file` (100 MB cap)
- **Voice notes** - With `transcription:` configured (ElevenLabs Scribe), an audio clip is transcribed before Claude sees it and the transcript is echoed into the thread; see [Configuration](docs/CONFIGURATION.md#transcription-transcription)
- **Quiet mode and verbosity dials** - `!mentions on` makes a session respond only when mentioned; session headers and the channel sticky each have `full`/`minimal`/`hidden` modes
- **Runs on macOS, Linux, and Windows** - natively or inside WSL; on native Windows, auto-restart needs Git for Windows' bash
- **Auto-update** - The bot watches npm for new versions; `!update now` applies one from chat

## What Claude can do in your chat

Each session runs its own MCP server, giving Claude tools that act on the chat platform. Every tool carries its own guardrail; nothing reaches beyond the channels the bot can already see.

| Tool                   | What Claude does with it                              | Guardrail                                                     |
| :--------------------- | :---------------------------------------------------- | :------------------------------------------------------------ |
| `send_file`            | Post a file from the working directory into the thread | Path validated against the session working directory          |
| `read_post`            | Resolve a Slack or Mattermost permalink to its content | Bot's channel plus public channels only                       |
| `list_thread`          | Read the current thread, or a permalinked one          | Same channel scoping                                          |
| `read_channel_history` | Read recent messages from a channel                    | Bot's channel plus public channels, capped at 100 messages    |
| `search_messages`      | Search messages                                        | Mattermost only, capped at 25 results                         |
| `react_to_post`        | Add an emoji reaction                                  | Defaults to the message that triggered it                     |
| `update_own_post`      | Edit one of its earlier posts                          | Bot-authored posts only                                       |
| `send_dm`              | Send a direct message to a channel member              | 3 per recipient per session; the thread approves each one     |
| `permission_prompt`    | Ask the thread to approve a tool use                   | This one _is_ the approval flow (👍/✅/👎)                    |

The full reference, including inputs and scoping rules, is in [docs/MCP-TOOLS.md](https://github.com/anneschuth/claude-threads/blob/main/docs/MCP-TOOLS.md).

## Quick Start

```bash
# Install (pick one)
bun install -g claude-threads   # with Bun (recommended)
npm install -g claude-threads   # with npm

# Run the setup wizard
cd /your/project
claude-threads
```

The interactive wizard configures your Slack or Mattermost bot, tests the credentials, and gets you running in minutes. For creating the bot account itself, follow the [Setup Guide](https://github.com/anneschuth/claude-threads/blob/main/SETUP_GUIDE.md).

**Prerequisites**

- **Bun 1.2.21+** or **Node 22+** - [Install Bun](https://bun.sh/) or [Install Node](https://nodejs.org/)
- **Claude Code CLI** - test with `claude --version` (needs a subscription or API key)

Then mention the bot in your channel:

```
@claude help me fix the bug in src/auth.ts
```

## Session Commands

Type `!help` in any session thread:

| Command                                     | Description                                                                              |
| :------------------------------------------ | :--------------------------------------------------------------------------------------- |
| `!help`                                     | Show available commands                                                                  |
| `!release-notes`                            | Show what changed in the running version                                                 |
| `!context`                                  | Show context usage                                                                       |
| `!cost`                                     | Show token usage and cost                                                                |
| `!compact`                                  | Compress context to free up space                                                        |
| `!cd <path>`                                | Change working directory (restarts Claude)                                               |
| `!permissions <mode>`                       | Set permission mode: `default` / `auto` / `bypass`                                       |
| `!mentions [on\|off]`                       | Quiet mode: only respond when @mentioned (bare `!mentions` toggles)                      |
| `!worktree <branch>`                        | Create and switch to a git worktree (also: `list`, `switch`, `remove`, `cleanup`, `off`) |
| `!plugin <list\|install\|uninstall> [name]` | Manage Claude Code plugins (restarts Claude)                                             |
| `!invite @user`                             | Invite a user to this session (added as `Co-Authored-By:` on commits)                    |
| `!kick @user`                               | Remove an invited user                                                                   |
| `!github-email <email>`                     | Register your GitHub noreply email so `!invite` can attribute commits to you             |
| `!remember <text>`                          | Save a note to the channel's shared memory                                               |
| `!memory`                                   | Show channel memory (`forget <n\|text>` removes entries)                                 |
| `!routine <schedule, task>`                 | Schedule a recurring routine in natural language (confirmed with 👍)                     |
| `!routines`                                 | List routines (`pause\|resume\|delete\|run <n>`, `approval <n> on\|off` to manage)       |
| `!watch <when ..., task>`                   | Create an event trigger in natural language (confirmed with 👍)                          |
| `!watches`                                  | List event triggers (`pause\|resume\|delete <n>`, `approval <n> on\|off` to manage)      |
| `!pr`                                       | List followed pull requests (`follow <url>`, `unfollow <number>` to manage)              |
| `!update`                                   | Show auto-update status (`!update now` / `!update defer`)                                |
| `!bug <desc>`                               | Report a bug with context (creates a GitHub issue)                                       |
| `!approve`                                  | Approve pending plan (alternative to 👍; also `!yes`)                                    |
| `!escape`                                   | Interrupt current task, session stays active (also `!interrupt`)                         |
| `!stop`                                     | Stop this session (also `!cancel`)                                                       |
| `!kill`                                     | Emergency shutdown (kills ALL sessions and exits the bot)                                |

Unknown `!commands` are checked against Claude Code's own slash commands and passed through when they match.

## Interactive Controls

**Permission approval** - When Claude wants to run a tool:

- 👍 Allow this action
- ✅ Allow all future actions (unless `allowAllReaction: false`)
- 👎 Deny

**Plan approval** - When Claude presents a plan: 👍 approve, 👎 request changes

**Questions** - React with 1️⃣ 2️⃣ 3️⃣ 4️⃣ to answer multiple choice

**Session control** - ⏸️ interrupt, ❌ or 🛑 stop, 🔄 resume a timed-out session

**Housekeeping** - 🔽 collapses long task lists and subagent output; 🐛 on an error post opens a bug report

## Collaboration

```
!invite @colleague    # Let them participate
!kick @colleague      # Remove access
```

Messages from users outside the session can be approved one at a time by the session owner with a 👍 reaction.

Invited collaborators end up as `Co-Authored-By:` trailers on commits Claude makes during the session. Each collaborator runs `!github-email <their-noreply-address>` once (find yours at <https://github.com/settings/emails>) and the bot remembers it across sessions.

## Git Worktrees

Keep your main branch clean while Claude works on features:

```
@claude on branch feature/add-auth implement user authentication
```

Or mid-session: `!worktree feature/add-auth`

## Access Control

Restrict who can use the bot during setup, or reconfigure later with `claude-threads --setup`. An empty allowlist lets anyone in the channel start sessions, so leave it empty only in channels you trust.

Who may do what (start sessions, react to permission prompts, approve guest messages) is written down in the [authorization model](https://github.com/anneschuth/claude-threads/blob/main/SECURITY.md).

## How it compares

[Claude Tag](https://claude.com/docs/claude-tag/overview) is Anthropic's own Claude for Slack. Both remember things per channel, run on a schedule, react to messages that don't mention them, and let several people steer one thread. This is where they differ:

|                        | claude-threads | Claude Tag |
| :--------------------- | :------------- | :--------- |
| Where Claude works     | On your own machine, in the folder you picked | In a fresh cloud sandbox at Anthropic, or on the organization's own runners (public beta); Anthropic keeps the session transcript |
| Chat                   | Slack and Mattermost, several workspaces at once | Slack |
| What you need          | Claude Code signed in with a subscription, or an API key | A Team or Enterprise plan; usage is billed to the organization, no seat needed per person |
| Approving actions      | Asks in the thread by default; auto mode or no prompts per session | Auto mode with a checker on each action; admins set the rules beforehand |
| Code                   | Any checkout on the machine, whichever host it came from | Clones GitHub repositories and opens draft pull requests; GitLab through its API only |
| Tools and settings     | Your own Claude Code setup: MCP servers, plugins, hooks, settings | Admins connect tools per channel, credentials stay out of the sandbox; `CLAUDE.md` and skills in the repository are read, `.mcp.json` and hooks aren't |
| Schedules              | Follow your time zone, daylight saving time included | Fixed UTC time |
| Computer off           | The bot is off too; sessions come back with their history when it restarts | Keeps working |
| Upkeep                 | You install the bot and keep it running | Nothing to host |
| Costs and control      | Allowed users and an optional audit log on your machine; no spend limits | Spend limits and central administration |
| After the pull request | Ask in the thread, or set a routine to check on it | Follows the pull request by itself; can also publish results as a web page |

The full Claude Code permission model lives in the thread: every tool use can prompt for 👍/✅/👎 approval, with three modes switchable mid-session. Sessions are multiplayer: `!invite` teammates while Claude works, messages from uninvited users are gated behind approval, and commits credit everyone involved as co-author. An optional [account pool](https://github.com/anneschuth/claude-threads/blob/main/docs/CONFIGURATION.md#claude-accounts-optional-multi-account-mode) routes each new session to the Claude subscription with the most headroom and cools down rate-limited ones. And nothing assumes GitHub — the session works against any local checkout, whatever its host.

Checked on December 25, 2026. If something has gone stale, [open an issue](https://github.com/anneschuth/claude-threads/issues).

## Staying connected

If the connection to Slack or Mattermost drops, the bot reconnects with
exponential backoff. When those attempts run out it does **not** sit there
alive with a dead socket — that "active but deaf" state looks healthy to a
supervisor and looks broken to everyone in the channel. By default it waits a
minute, resets, and keeps trying, which recovers on its own.

Running under systemd or another supervisor? Set `reconnectPolicy: exit` on
the platform and the bot shuts down cleanly and exits non-zero instead, so
`Restart=always` brings it back with a fresh socket. See the
[Configuration Reference](https://github.com/anneschuth/claude-threads/blob/main/docs/CONFIGURATION.md).

## Documentation

- **[Setup Guide](https://github.com/anneschuth/claude-threads/blob/main/SETUP_GUIDE.md)** - Creating the bot account on Mattermost or Slack, step by step
- **[Configuration Reference](https://github.com/anneschuth/claude-threads/blob/main/docs/CONFIGURATION.md)** - Every `config.yaml` option, environment variables, CLI flags
- **[MCP Tools Reference](https://github.com/anneschuth/claude-threads/blob/main/docs/MCP-TOOLS.md)** - The nine tools Claude gets in chat, with their guardrails
- **[Security Model](https://github.com/anneschuth/claude-threads/blob/main/SECURITY.md)** - Authorization matrix and vulnerability reporting
- **[Changelog](https://github.com/anneschuth/claude-threads/blob/main/CHANGELOG.md)** - Detailed release history

## Integrations

Projects built beside claude-threads that talk to it through the channel, never through the daemon:

- **[claude-threads-voice-desk](https://github.com/kaza/claude-threads-voice-desk)** - A live voice call with the agent: a Gemini Live front desk posts what you say into the Slack task channel as you and reads the reply back. Needs 1.33+ (posts made through the app's own user token reach Claude, #527).

If you build one, add it here.

## Updates

```bash
npm install -g claude-threads
```

The bot checks npm for new versions on its own and offers the update in chat.

## Support the Project

claude-threads is free and open source, and will stay that way. It is developed and maintained by [Axolotl Systems](https://axolotl.systems). If the bot is useful to you, consider [sponsoring on GitHub](https://github.com/sponsors/axolotl-systems) — even a small amount helps keep development going.

**Using claude-threads at work?** If your team relies on this bot day-to-day, ask whether your organization can sponsor it. Many organizations (especially in the public sector) have policies that encourage supporting the open source they depend on, and a single organizational sponsorship goes a long way. Need an invoice or a different payment route? [Open an issue](https://github.com/anneschuth/claude-threads/issues) or reach out.

## License

Apache-2.0

---

_claude-threads is an [Axolotl Systems](https://axolotl.systems) project._
