

# Claude Threads

<p align="center">
  <img src="https://raw.githubusercontent.com/anneschuth/claude-threads/main/website/assets/logo.svg" alt="claude-threads logo: the letters ct laid out in one red thread" width="200">
</p>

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

**Work on code with Claude, together, in your team chat.** Mention Claude in a Slack or Mattermost channel and it gets to work in a thread. Your colleagues see what it does while it does it, and anyone you let in can answer its questions or change its course.

claude-threads is free and open source. It runs on your own machine and uses the Claude subscription or API key you already have.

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

1. Someone writes `@claude fix the flaky test in ci.yml` in your channel.
2. Claude Code starts on your machine, in the project folder you picked, and works in the thread where everyone can follow.
3. You steer by replying. Permissions and questions take an emoji.

## What you can do with it

**Let it work while everyone is asleep.** A routine starts a new thread on a schedule, or wakes a paused session that still knows what you agreed yesterday. ([Routines](https://github.com/anneschuth/claude-threads/blob/main/docs/CONFIGURATION.md#routines-routines-default-enabled))

```
!routine every hour, in this thread, check the migration and continue or report
```

**Bring in a colleague.** Anyone you invite types along in the same session. A message from someone who isn't on the list waits until one of you lets it through, and commits credit everyone who took part.

```
!invite @karim
```

**Have it react by itself.** Set a watch, and a message that fits the description gets Claude in the thread right away. ([Watches](https://github.com/anneschuth/claude-threads/blob/main/docs/CONFIGURATION.md#watches-watches-default-enabled))

```
!watch when someone reports a checkout problem, find the cause
```

**Tell it once.** A note you save counts for the whole channel, in every session after it. Claude also keeps its own notes per repository. ([Memory](https://github.com/anneschuth/claude-threads/blob/main/docs/CONFIGURATION.md#memory-memory-default-fully-enabled))

```
!remember we never deploy on Fridays
```

### Also in there

- Claude asks before it uses a tool, unless you choose otherwise. `!permissions auto` lets a classifier approve low-risk actions and `!permissions bypass` skips the questions.
- For bigger work, Claude can show its plan first. You approve it with a 👍, or say what you'd change.
- Each thread is its own session, so several can run at once. They come back with their history after a restart of the bot.
- After a session opens a pull request on GitHub, its thread reports the checks, reviews and merge. A 👍 has Claude fix what came up ([pull requests](https://github.com/anneschuth/claude-threads/blob/main/docs/CONFIGURATION.md#pull-requests-pullrequests-default-enabled)).
- `!worktree` puts a thread in its own copy of the code, so sessions don't get in each other's way.
- Images, PDFs and other files go in, and files up to 100 MB come back.
- Send a voice note and Claude works from the transcript (needs an ElevenLabs key, see [Transcription](https://github.com/anneschuth/claude-threads/blob/main/docs/CONFIGURATION.md#transcription-transcription)).
- Routines can be skipped when your subscription is nearly used up, so there's room left for your own work ([spend limits](https://github.com/anneschuth/claude-threads/blob/main/docs/CONFIGURATION.md#spend-limits)).
- Your MCP servers, plugins and skills work without extra setup.
- With several Claude accounts, a new session goes to the one with the most room left ([accounts](https://github.com/anneschuth/claude-threads/blob/main/docs/CONFIGURATION.md#claude-accounts-optional-multi-account-mode)).
- One bot can serve several Slack and Mattermost workspaces.
- `!mentions on` keeps Claude quiet until someone mentions it. Session headers and the channel's sticky message can be made smaller or hidden.
- It runs on macOS, Linux and Windows, natively or in WSL. On native Windows, auto-restart needs the bash that comes with Git for Windows.

## What Claude can do in your chat

Claude gets a few tools for the chat itself. Each has its own limit, and none reaches beyond the channels the bot can already see.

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

## Set it up

Let Claude Code do it. Open it in your project, on the computer where the bot will run, and say:

```
Set up claude-threads for me: run `npx -y claude-threads@latest setup --json` and follow what it says.
```

It asks which channel you want and tells you what it needs from you. It is done when Claude has answered you in the channel. Another coding agent can do the same. The Slack part is new and hasn't been through a real workspace yet, so if it gets stuck there, use the wizard below.

Or do it yourself:

```bash
# Install (pick one)
bun install -g claude-threads   # with Bun (recommended)
npm install -g claude-threads   # with npm

# Run the setup wizard
cd /your/project
claude-threads
```

A wizard asks for your chat details the first time and tests them. Creating the bot account is the most work, and the [Setup Guide](https://github.com/anneschuth/claude-threads/blob/main/SETUP_GUIDE.md) walks you through it for each platform.

`claude-threads service install` starts the bot together with your computer (macOS and Linux). When it doesn't answer, `claude-threads doctor` finds out why.

**You need**

- **Bun 1.2.21+** or **Node 22+** - [Install Bun](https://bun.sh/) or [Install Node](https://nodejs.org/)
- **Claude Code**, signed in with a subscription or an API key - check with `claude --version`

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
| `!budget [amount\|off]`                     | Show or set how much this session may use before Claude stops and waits for a message    |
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

## claude-threads and Claude Tag

[Claude Tag](https://claude.com/docs/claude-tag/overview) is Anthropic's own Claude for Slack. Both have channel memory, schedules and threads you share with colleagues. Your choice mostly comes down to this:

|                        | claude-threads | Claude Tag |
| :--------------------- | :------------- | :--------- |
| Where Claude works     | On your own machine, in the folder you picked | In a fresh cloud sandbox at Anthropic, or on the organization's own runners (public beta); Anthropic keeps the session transcript |
| Chat                   | Slack and Mattermost, several workspaces at once | Slack |
| What you need          | Claude Code signed in with a subscription, or an API key | A Team or Enterprise plan; usage is billed to the organization, no seat needed per person |
| Approving actions      | Asks in the thread by default; auto mode or no prompts per session | Auto mode with a checker on each action; admins set the rules beforehand |
| Keeping it running     | You install the bot yourself, and it's off when your computer is | Nothing to host; keeps working when your computer is off |

Claude Tag also gives admins one place for access and spend limits, and can publish results as a web page.

<details>
<summary>Code, tools, schedules and costs</summary>

|                        | claude-threads | Claude Tag |
| :--------------------- | :------------- | :--------- |
| Code                   | Any checkout on the machine, whichever host it came from | Clones GitHub repositories and opens draft pull requests; GitLab through its API only |
| Tools and settings     | Your own Claude Code setup: MCP servers, plugins, hooks, settings | Admins connect tools per channel, credentials stay out of the sandbox; `CLAUDE.md` and skills in the repository are read, `.mcp.json` and hooks aren't |
| Schedules              | Follow your time zone, daylight saving time included | Fixed UTC time |
| Costs and control      | Allowed users and an optional audit log on your machine; a budget per session or run makes Claude stop and wait for a message, and scheduled work can be skipped when the subscription is nearly used up | Spend limits and central administration |
| After the pull request | Reports checks, reviews and the merge in the thread; a 👍 has Claude fix what came up (GitHub only) | Follows the pull request by itself |

</details>

Checked on December 25, 2026. If something is out of date, [open an issue](https://github.com/anneschuth/claude-threads/issues).

## Staying connected

If the connection to Slack or Mattermost drops, the bot reconnects, waiting
longer after each attempt. When those attempts run out it waits a minute and
starts over, so it recovers on its own.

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

claude-threads is free and open source, and will stay that way. It is developed and maintained by [Axolotl Systems](https://axolotl.systems). If the bot is useful to you, consider [sponsoring on GitHub](https://github.com/sponsors/axolotl-systems) (even a small amount helps keep development going).

**Using claude-threads at work?** If your team relies on this bot day-to-day, ask whether your organization can sponsor it. Many organizations (especially in the public sector) have policies that encourage supporting the open source they depend on, and a single organizational sponsorship goes a long way. Need an invoice or a different payment route? [Open an issue](https://github.com/anneschuth/claude-threads/issues) or reach out.

## License

Apache-2.0

---

_claude-threads is an [Axolotl Systems](https://axolotl.systems) project._
