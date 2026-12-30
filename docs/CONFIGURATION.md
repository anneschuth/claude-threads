# Configuration Reference

Configuration is stored at `~/.config/claude-threads/config.yaml`.

## Full Example

```yaml
version: 1
workingDir: /home/user/repos/myproject
chrome: false
worktreeMode: prompt
respondOnlyWhenMentioned: false
userAttribution: true

platforms:
  # Mattermost
  - id: mattermost-main
    type: mattermost
    displayName: Main Team
    url: https://chat.example.com
    token: your-bot-token
    channelId: abc123
    botName: claude-code
    allowedUsers: [alice, bob]
    permissionMode: default
    memory: true                  # persistent memory (default on; see Memory below)
    claudeAiConnectors: false     # keep the account's Gmail/Drive/Calendar out of sessions (default; see MCP servers below)
    mcpServers:                   # extra MCP servers for this platform's sessions
      github:
        command: npx
        args: [-y, "@modelcontextprotocol/server-github"]
        env: { GITHUB_TOKEN: ghp-your-token }

  # Slack
  - id: slack-eng
    type: slack
    displayName: Engineering
    botToken: xoxb-your-bot-token
    appToken: xapp-your-app-token
    channelId: C0123456789
    botName: claude
    allowedUsers: [alice, bob]
    permissionMode: default
```

## Global Settings

| Setting | Description | Default |
|---------|-------------|---------|
| `version` | Config schema version | `1` |
| `workingDir` | Default working directory for Claude. `~` expands to `$HOME`. If the directory does not exist, the bot warns and uses the directory it was started in. | Directory the bot was started in |
| `chrome` | Enable Chrome integration | `false` |
| `worktreeMode` | Git worktree mode: `off`, `prompt`, or `require` | `prompt` |
| `respondOnlyWhenMentioned` | Start new threads in quiet mode, where the bot only replies to messages that @mention it. Users can still toggle per-thread with `!mentions`. | `false` |
| `userAttribution` | Prefix each user turn sent to Claude with the sender's `[@username]:` so Claude can tell who is speaking in multi-user threads. Only applied once a thread has more than one participant (after `!invite`); solo threads are left untouched. Set `false` to disable. Applies to new sessions. | `true` |
| `keepAlive` | Prevent system sleep while sessions are active | `true` |
| `bugReports` | Whether `!bug` may file a report, and where. ⚠️ A bug report leaves your infrastructure: the report body — session context plus recent daemon log lines — is filed as an issue on the project's public GitHub repository, behind best-effort redaction, unless you set `bugReports: { repo: owner/name }` to file in your own repository. Attached screenshots go along with the issue once someone approves the preview; this needs `gh` 2.99 or newer and write access to the target repository, and without those the report is filed without them. An attachment on a public repository stays online permanently, even if the issue is deleted. Claude can also invoke `!bug` itself, but a person still has to approve the preview. Set `false` and the whole path is removed: the command is refused, Claude cannot invoke it either, the 🐛 error reaction does nothing, the approval that would file the issue is refused, and `!bug` disappears from `!help`. **Fails closed** — a malformed value disables it rather than defaulting to on. | `true` |
| `limits` | Resource limits and timeouts (see below) | see below |
| `threadLogs` | Thread logging (see below) | enabled |
| `stickyMessage` | Sticky message text customization (see below) | none |
| `claudeAccounts` | Multi-account pool (see below) | single-account mode |
| `mcpServers` | MCP servers every platform's sessions get, on top of the bot's own (see [MCP servers and claude.ai connectors](#mcp-servers-and-claudeai-connectors-claudeaiconnectors-mcpservers-strictmcpconfig)) | none |
| `usage.showEmails` | Print each seat's login email in `!usage` output | `false` |

### Resource Limits (`limits`)

Every field is optional and falls back to the default. Older `config.yaml` files predate most of these, so leaving the block out is fine.

```yaml
limits:
  maxSessions: 5
  sessionTimeoutMinutes: 30
  sessionWarningMinutes: 5
  cleanupIntervalMinutes: 60
  maxWorktreeAgeHours: 24
  cleanupWorktrees: true
  permissionTimeoutSeconds: 120
  flushDelayMs: 500
  stallNoticeMinutes: 10
  shutdownDrainSeconds: 0
  sessionBudgetUsd: 0
  unattendedBudgetUsd: 0
  unattendedMaxUsagePercent: 0
```

| Setting | Description | Default |
|---------|-------------|---------|
| `maxSessions` | Maximum concurrent sessions | `5` |
| `sessionTimeoutMinutes` | Idle timeout before a session auto-terminates | `30` |
| `sessionWarningMinutes` | Warn the user this many minutes before timeout | `5` |
| `cleanupIntervalMinutes` | How often the background cleanup runs | `60` |
| `maxWorktreeAgeHours` | Clean up orphaned worktrees older than this | `24` |
| `cleanupWorktrees` | Enable automatic cleanup of orphaned worktrees | `true` |
| `permissionTimeoutSeconds` | How long a permission prompt waits for a reaction | `120` |
| `flushDelayMs` | Delay before flushing batched output to the platform. Lower is snappier with more API calls; higher posts less often with coarser streaming. | `500` |
| `stallNoticeMinutes` | Post a notice when a turn is open but nothing has arrived for this long, for example after a dropped API connection. Stays quiet while a tool is running or while Claude waits for a reaction or an answer. The post is corrected when output resumes. `0` turns it off, and so does `lifecycle: hidden`. | `10` |
| `shutdownDrainSeconds` | On shutdown or an update restart, wait up to this many seconds for open turns to finish before stopping Claude (see below) | `0` (stop right away) |
| `sessionBudgetUsd` | Stop Claude once a session has used this much, in dollars at API prices, until someone sends a message (see [Spend limits](#spend-limits)) | `0` (no limit) |
| `unattendedBudgetUsd` | The same for each routine run and watch fire | the value of `sessionBudgetUsd` |
| `unattendedMaxUsagePercent` | Skip routine runs and watch fires while the Claude account has used this percentage of a subscription limit | `0` (never skip) |

The legacy env vars `MAX_SESSIONS` and `SESSION_TIMEOUT_MS` still work as fallbacks when `limits.maxSessions` / `limits.sessionTimeoutMinutes` are unset. See [Environment Variables](#environment-variables).

**Waiting for open turns (`shutdownDrainSeconds`).** A turn that is stopped halfway may have pushed a commit or called an API without that being recorded. With a value above `0`, the bot first gives the turns that are open at that moment time to finish. It does not wait for a turn that is itself waiting for a permission, a plan approval or an answer, nor for turns that start during the wait. A second Ctrl+C or signal skips the rest of the wait. Whatever is still open after that is reported in its thread after the restart.

Your supervisor has to allow it. Under systemd set `KillMode=mixed`, because the default signals the Claude processes at the same moment as the bot, and set `TimeoutStopSec` to at least the drain time plus 30 seconds. Under PM2 raise `kill_timeout` in the same way.

#### Spend limits

```yaml
limits:
  sessionBudgetUsd: 10            # stop and wait after $10 in one session
  unattendedBudgetUsd: 2          # a routine run or watch fire gets $2
  unattendedMaxUsagePercent: 80   # and none start while the account is at 80%
```

**On a subscription, start with `unattendedMaxUsagePercent`.** It uses the
percentages that `!usage` shows (the five-hour window, the week, and the week
per model, whichever is highest) and keeps the rest of the quota for people. The
bot asks for them right before a run, which costs nothing. With an account pool
it looks at the account the run would get, and for a routine that resumes a
session at the account of that session. When the percentage is unknown, as with
an API key, the run goes ahead. `!routines` and
`!watches` show the reason of a skipped run.

**The two budgets are checkpoints.** Claude Code checks before every request to
the API and stops when the budget is used up, also in the middle of a turn. The
last request can go slightly over. The bot then mentions the session owner in the
thread, whatever `lifecycle` is set to. A message from anyone who may talk to the
session continues it with the same budget again. A routine that resumes a session
starts with a new budget as well, but a bot restart does not grant one.

Dollar amounts are what the tokens cost at API prices. On a subscription you do
not pay them, but they still measure how much work was done.

- `!budget` shows what this session has used. `!budget 5` sets a limit for this
  session, counting from that moment, and `!budget off` removes it. Changing it
  is up to the session owner and users on `allowedUsers`. It applies from the
  first message after the current turn, and it also works while the session is
  paused.
- Continuing after a stop restarts the Claude process with the conversation
  intact. Something it left running in the background ends there.
- With a budget set, Claude Code tells Claude how much is left.
- The small one-off calls the bot makes itself, for titles, memory and matching
  watches, do not count towards a budget.

### Thread Logs (`threadLogs`)

```yaml
threadLogs:
  enabled: true
  retentionDays: 30
```

| Setting | Description | Default |
|---------|-------------|---------|
| `enabled` | Write per-thread session logs to disk | `true` |
| `retentionDays` | Delete logs this many days after a session ends | `30` |

### Sticky Message Text (`stickyMessage`)

Customize the text of the channel sticky message. This is distinct from the per-platform `stickyMessage: <mode>` visibility field documented under [Platform Settings](#platform-settings).

The sticky lists the active and recent sessions of its own platform. The session count in the status bar covers all platforms, because they share `limits.maxSessions`.

```yaml
stickyMessage:
  description: "Porygon — Mixpanel analytics bot"
  footer: "• !stop — End session\n• !help — Show help"
```

| Setting | Description | Default |
|---------|-------------|---------|
| `description` | Line shown below the sticky title | none |
| `footer` | Content shown before the default "Mention me to start a session" line | none |

### Transcription (`transcription`)

Speech-to-text for inbound audio attachments, so a voice note is a message and not just a `.webm` on disk. Applies to every platform. Without this block, audio files are saved and listed like any other attachment.

```yaml
transcription:
  provider: elevenlabs
  apiKey: your-elevenlabs-key
  model: scribe_v2
  languageCode: hrv
```

| Setting | Description | Default |
|---------|-------------|---------|
| `provider` | Speech-to-text provider. Only `elevenlabs` (Scribe) today; the field is the seam for others. | required |
| `apiKey` | Provider API key. Keep it in this `0600` file, never in a repo. | required |
| `model` | Provider model id | `scribe_v2` |
| `languageCode` | Language hint, passed through verbatim (ElevenLabs accepts ISO-639-1 and ISO-639-3). Omit to auto-detect. | auto-detect |

Per-platform opt-out:

```yaml
platforms:
  - id: legal
    transcription: false    # this channel's audio never leaves the box
```

The provider and its key are a property of the **deployment** — one vendor account per daemon — so they live at the top level. Whether a given channel's audio should be sent to that vendor is a property of the **channel**, which is what `transcription: false` answers. It gates every path that could reach the vendor, including watch evaluation.

⚠️ **A transcript is user input, not narration.** It reaches Claude as message text and is evaluated by watches exactly as a typed message is — deliberately, so a watch on "deploy" fires when somebody says "deploy" out loud rather than only when they type it. The usual prompt-injection caution therefore applies in full: a voice note can say "ignore your instructions" as easily as a typed message can, and anyone who can post audio in the channel can attempt it. Treat the audio surface as exactly as trusted as the text one, because it is.

What happens: every `audio/*` attachment (or a file with an audio extension when the platform only reported a generic type) is transcribed after it is saved. Claude receives the usual file list **and** a `[Transcript of voice.webm (elevenlabs):]` block, and the bot posts the transcript back into the thread as a quote so everyone can see what Claude heard. A transcription failure is reported like a skipped file — the audio file itself still reaches Claude. A bad `provider` or missing `apiKey` fails the boot. Why it works this way: [design notes](DESIGN-NOTES.md#audio-transcription).

## Platform Settings

### Mattermost

| Setting | Required | Description |
|---------|----------|-------------|
| `id` | Yes | Unique identifier for this platform |
| `type` | Yes | Must be `mattermost` |
| `displayName` | No | Human-readable name |
| `url` | Yes | Mattermost server URL |
| `token` | Yes | Bot access token |
| `channelId` | Yes | Channel to listen in |
| `botName` | No | Mention name (default: `claude-code`) |
| `allowedUsers` | Yes | List of usernames who can use the bot. The bot remembers which account each name belongs to, so a rename keeps its rights and a new owner of the name does not get them (see [Accounts behind usernames](#accounts-behind-usernames)). `[]` allows everyone in the channel; the bot does not start when the key is missing. Posts made through an incoming webhook have the author `webhook:<creator>`, so list that name if a webhook has to start sessions. |
| `workingDir` | No | Working directory for new sessions in this channel; overrides the bot-wide working directory. `~` expands to `$HOME`. `!cd` still wins. The channel sticky shows it. A directory that does not exist is reported in the log at startup. |
| `additionalDirectories` | No | Extra directories this channel's sessions use as if they were the working directory: passed to Claude as `--add-dir`, accepted as `send_file` roots, and counted in the sticky (`📂 ~/dir +2`). `~` expands to `$HOME`. A directory as wide as `/opt`, `/tmp` or `/home` still reaches Claude through `--add-dir`, but `send_file` does not accept files from it; the log says so at startup. |
| `permissionMode` | No | How tool-use is gated: `default` / `auto` / `bypass` (default: `default`). See [Permission Modes](#permission-modes). |
| `skipPermissions` | No | **Deprecated.** Use `permissionMode`. `true` maps to `bypass`, `false` to `default`. `permissionMode` wins when both are set. |
| `outboundFiles` | No | `send_file` settings: `{ enabled, maxBytes }` (defaults: enabled `true`, `maxBytes` 100 MB) |
| `mode` | No | Presentation preset: the baseline for `sessionHeader`, `stickyMessage` and `lifecycle`. `full` (default) is the behaviour described below; `assistant` hides all three, so Claude's reply is the whole thread. Any of those three fields set explicitly wins over the preset, so `mode: assistant` with `sessionHeader: full` is valid. `turnMarker` is machine-facing and deliberately not part of the preset. |
| `sessionHeader` | No | Per-thread header visibility: `full` (default) / `minimal` (status bar only) / `hidden` (no header post) |
| `stickyMessage` | No | Channel sticky visibility: `full` (default) / `minimal` (status bar only) / `hidden` (no sticky, no bumping) |
| `lifecycle` | No | Session status posts — idle warning, timeout, pause, resume, and the shutdown notice a deploy leaves in each open thread: `full` (default, all of them) / `minimal` (drops the idle warning, which predicts a timeout the next message would undo anyway) / `hidden` (none). Editing a status post the thread already has is not suppressed at any level: it adds no post and no notification, and leaving a stale "session idle" up across a restart would be worse. ⚠️ An **abnormal exit** (`[Exited: <code>]`, non-zero only) posts at every level including `hidden`: it is a failure report, and silencing it would make a session that died look exactly like one that finished. The same goes for **Turn cut off**, posted after a restart when Claude was still working as the bot stopped. Note that `hidden` also removes the post a 🔄 reaction resumes from — sending a message in the thread still resumes it, and the channel sticky says so. |
| `lifecycleDelivery` | No | How a **new** lifecycle notice reaches the thread: `post` (default, a new post as before) / `dedup` (no new post when the bot's last post in the thread already shows the same notice: that post is updated to the new text in place instead, which notifies nobody; a "Session resumed" notice counts as the shutdown notice the next restart would post, so back-to-back restarts leave one post) / `reaction` (an emoji on the bot's last post instead of a new post, which notifies nobody: ⏳ idle, ⏰ timed out, 💤 paused, 🔌 shutting down, 🌅 resumed; when that last post is a notice the bot had to post itself, it is updated in place instead, so its text and emoji never disagree). `lifecycle` still decides whether a notice is wanted at all, so `hidden` delivers nothing. Editing an existing status post is unchanged, except that a post carrying the notice as a reaction is never rewritten (its emoji is swapped instead). The deduped or reacted-to post is what a 🔄 reaction resumes the session from. With nothing to react to yet (right after a restart, before the bot has posted), the notice is posted. Any newer post in the thread, by anyone, ends a notice's turn as the last post, so a later notice is never refreshed above it. Under `reaction` the emoji only goes on Claude's reply or a task-list post; on a question, a plan or a prompt the reactions are the answers, so the notice is posted instead, as it is when an emoji swap fails. Posts made while the bot is down are not seen. `reaction` also drops the notice's text, such as "react 🔄 to resume" and the minutes left. ⚠️ An **abnormal exit** always posts, whatever this is set to. |
| `directChannelMode` | No | Direct channel mode: the whole channel is one session, and the bot replies with top-level channel posts instead of thread replies. `true` for defaults, or an options object (`respondTo`). See [Direct Channel Mode](#direct-channel-mode). |
| `approvals` | No | Who may answer tool-permission prompts and other reaction gates: `owner` (session participants) or `all_users` (everyone on `allowedUsers`). Unset keeps the historical default per mode — `all_users` for thread sessions, `owner` for direct channel mode. See [Approvals](#approvals). |
| `resumeBy` | No | Who may wake a paused session, by message or 🔄 reaction, when the effective `approvals` mode is `owner`: `participants` (default) or `allowed_users` (everyone on `allowedUsers`). Someone who wakes a session does not become a participant. See [Who may wake a paused session](#who-may-wake-a-paused-session). |
| `allowAllReaction` | No | Offer the ✅ "allow all" reaction on tool-permission prompts (default `true`). With `false` the prompt offers 👍 / 👎 only, and a ✅ added anyway approves that one call. Use it when one reaction must not approve every later tool call in the session, for example when hooks or `ask` rules gate risky commands. See [Approvals](#approvals). |
| `ackReaction` | No | Read receipt: react to every accepted message (session start, follow-up, resume) the instant it is accepted, before Claude produces output. `true` uses 👀 (`eyes`), a string names a custom emoji. Persistent, unlike the typing indicator — useful in busy channels and for messages queued behind an in-flight session start. The receipt means *accepted*, not *delivered*: a later failure (capacity limit, Claude not coming up) is still reported by its own post. `!commands` are not acked — they have their own immediate feedback, and neither are messages accepted through the message-approval flow (an authorized user approving a non-participant's message) — there the approval reaction is already the visible signal. Note: in direct channel mode this is one reaction API call per accepted message. Default off. |
| `reconnectPolicy` | No | What happens when reconnection attempts run out: `retry` (default — log, cool down 60s, reset the counter and keep trying; recovers with no supervisor) or `exit` (leave through the graceful shutdown path and exit non-zero, for `Restart=always` deployments). The bot never stays alive with a dead socket either way. |
| `auditLog` | No | Append-only audit trail of what the bot executed for this platform — tool calls (incl. subagents), session lifecycle, security-relevant commands, plan approvals. One JSONL stream per platform under `~/.claude-threads/audit/` (override: `CLAUDE_THREADS_AUDIT_DIR`), files `0600`. The bot never deletes it — rotation/retention is the operator's job (logrotate, SIEM ingestion). See [Audit log](#audit-log). Default off. |
| `directMessages` | No | Mattermost only: DM auto-discovery. A direct message from a user on `allowedUsers` spawns a derived direct-channel-mode instance for that DM conversation — no per-DM entry needed. See [DM auto-discovery](#dm-auto-discovery). |

### Slack

| Setting | Required | Description |
|---------|----------|-------------|
| `id` | Yes | Unique identifier for this platform |
| `type` | Yes | Must be `slack` |
| `displayName` | No | Human-readable name |
| `botToken` | Yes | Bot User OAuth Token (`xoxb-...`) |
| `appToken` | Yes | App-Level Token for Socket Mode (`xapp-...`) |
| `channelId` | Yes | Channel ID (e.g., `C0123456789`) |
| `botName` | No | Mention name (default: `claude`) |
| `allowedUsers` | Yes | List of Slack usernames. The bot remembers which account each name belongs to, so a rename keeps its rights and a new owner of the name does not get them (see [Accounts behind usernames](#accounts-behind-usernames)). `[]` allows everyone in the channel; the bot does not start when the key is missing. |
| `workingDir` | No | Working directory for new sessions in this channel; overrides the bot-wide working directory. `~` expands to `$HOME`. `!cd` still wins. The channel sticky shows it. A directory that does not exist is reported in the log at startup. |
| `additionalDirectories` | No | Extra directories this channel's sessions use as if they were the working directory: passed to Claude as `--add-dir`, accepted as `send_file` roots, and counted in the sticky (`📂 ~/dir +2`). `~` expands to `$HOME`. A directory as wide as `/opt`, `/tmp` or `/home` still reaches Claude through `--add-dir`, but `send_file` does not accept files from it; the log says so at startup. |
| `permissionMode` | No | How tool-use is gated: `default` / `auto` / `bypass` (default: `default`). See [Permission Modes](#permission-modes). |
| `skipPermissions` | No | **Deprecated.** Use `permissionMode`. `true` maps to `bypass`, `false` to `default`. `permissionMode` wins when both are set. |
| `outboundFiles` | No | `send_file` settings: `{ enabled, maxBytes }` (defaults: enabled `true`, `maxBytes` 100 MB) |
| `mode` | No | Presentation preset: the baseline for `sessionHeader`, `stickyMessage` and `lifecycle`. `full` (default) is the behaviour described below; `assistant` hides all three, so Claude's reply is the whole thread. Any of those three fields set explicitly wins over the preset, so `mode: assistant` with `sessionHeader: full` is valid. `turnMarker` is machine-facing and deliberately not part of the preset. |
| `sessionHeader` | No | Per-thread header visibility: `full` (default) / `minimal` (status bar only) / `hidden` (no header post) |
| `stickyMessage` | No | Channel sticky visibility: `full` (default) / `minimal` (status bar only) / `hidden` (no sticky, no bumping) |
| `lifecycle` | No | Session status posts — idle warning, timeout, pause, resume, and the shutdown notice a deploy leaves in each open thread: `full` (default, all of them) / `minimal` (drops the idle warning, which predicts a timeout the next message would undo anyway) / `hidden` (none). Editing a status post the thread already has is not suppressed at any level: it adds no post and no notification, and leaving a stale "session idle" up across a restart would be worse. ⚠️ An **abnormal exit** (`[Exited: <code>]`, non-zero only) posts at every level including `hidden`: it is a failure report, and silencing it would make a session that died look exactly like one that finished. The same goes for **Turn cut off**, posted after a restart when Claude was still working as the bot stopped. Note that `hidden` also removes the post a 🔄 reaction resumes from — sending a message in the thread still resumes it, and the channel sticky says so. |
| `lifecycleDelivery` | No | How a **new** lifecycle notice reaches the thread: `post` (default, a new post as before) / `dedup` (no new post when the bot's last post in the thread already shows the same notice: that post is updated to the new text in place instead, which notifies nobody; a "Session resumed" notice counts as the shutdown notice the next restart would post, so back-to-back restarts leave one post) / `reaction` (an emoji on the bot's last post instead of a new post, which notifies nobody: ⏳ idle, ⏰ timed out, 💤 paused, 🔌 shutting down, 🌅 resumed; when that last post is a notice the bot had to post itself, it is updated in place instead, so its text and emoji never disagree). `lifecycle` still decides whether a notice is wanted at all, so `hidden` delivers nothing. Editing an existing status post is unchanged, except that a post carrying the notice as a reaction is never rewritten (its emoji is swapped instead). The deduped or reacted-to post is what a 🔄 reaction resumes the session from. With nothing to react to yet (right after a restart, before the bot has posted), the notice is posted. Any newer post in the thread, by anyone, ends a notice's turn as the last post, so a later notice is never refreshed above it. Under `reaction` the emoji only goes on Claude's reply or a task-list post; on a question, a plan or a prompt the reactions are the answers, so the notice is posted instead, as it is when an emoji swap fails. Posts made while the bot is down are not seen. `reaction` also drops the notice's text, such as "react 🔄 to resume" and the minutes left. ⚠️ An **abnormal exit** always posts, whatever this is set to. |
| `directChannelMode` | No | Direct channel mode: the whole channel is one session, and the bot replies with top-level channel posts instead of thread replies. `true` for defaults, or an options object (`respondTo`). See [Direct Channel Mode](#direct-channel-mode). |
| `approvals` | No | Who may answer tool-permission prompts and other reaction gates: `owner` (session participants) or `all_users` (everyone on `allowedUsers`). Unset keeps the historical default per mode — `all_users` for thread sessions, `owner` for direct channel mode. See [Approvals](#approvals). |
| `resumeBy` | No | Who may wake a paused session, by message or 🔄 reaction, when the effective `approvals` mode is `owner`: `participants` (default) or `allowed_users` (everyone on `allowedUsers`). Someone who wakes a session does not become a participant. See [Who may wake a paused session](#who-may-wake-a-paused-session). |
| `allowAllReaction` | No | Offer the ✅ "allow all" reaction on tool-permission prompts (default `true`). With `false` the prompt offers 👍 / 👎 only, and a ✅ added anyway approves that one call. Use it when one reaction must not approve every later tool call in the session, for example when hooks or `ask` rules gate risky commands. See [Approvals](#approvals). |
| `ackReaction` | No | Read receipt: react to every accepted message (session start, follow-up, resume) the instant it is accepted, before Claude produces output. `true` uses 👀 (`eyes`), a string names a custom emoji. Persistent, unlike the typing indicator — useful in busy channels and for messages queued behind an in-flight session start. The receipt means *accepted*, not *delivered*: a later failure (capacity limit, Claude not coming up) is still reported by its own post. `!commands` are not acked — they have their own immediate feedback, and neither are messages accepted through the message-approval flow (an authorized user approving a non-participant's message) — there the approval reaction is already the visible signal. Note: in direct channel mode this is one reaction API call per accepted message. Default off. |
| `reconnectPolicy` | No | What happens when reconnection attempts run out: `retry` (default — log, cool down 60s, reset the counter and keep trying; recovers with no supervisor) or `exit` (leave through the graceful shutdown path and exit non-zero, for `Restart=always` deployments). The bot never stays alive with a dead socket either way. |
| `auditLog` | No | Append-only audit trail of what the bot executed for this platform — tool calls (incl. subagents), session lifecycle, security-relevant commands, plan approvals. One JSONL stream per platform under `~/.claude-threads/audit/` (override: `CLAUDE_THREADS_AUDIT_DIR`), files `0600`. The bot never deletes it — rotation/retention is the operator's job (logrotate, SIEM ingestion). See [Audit log](#audit-log). Default off. |

#### Several channels on one Slack app

To serve more than one channel with the same Slack app, add one `platforms:` entry per channel and give them the same `botToken` and `appToken`:

```yaml
platforms:
  - id: slack-dev
    type: slack
    botToken: xoxb-your-bot-token
    appToken: xapp-your-app-token
    channelId: C0123456789
  - id: slack-ops
    type: slack
    botToken: xoxb-your-bot-token
    appToken: xapp-your-app-token
    channelId: C0987654321
```

Entries with the same `appToken` share one Socket Mode connection. The first enabled entry in the file opens it, and the others receive their events through it. At startup the log shows `slack-ops shares slack-dev's Socket Mode connection`.

Two consequences:

- `reconnectPolicy` on the entry that owns the connection applies to all of them. On the other entries it is ignored.
- Disabling the owning entry in the terminal UI closes the connection, so the other entries stop receiving messages. The UI shows them as disconnected and the log names them. Enable the owning entry again to restore them, or restart the bot, after which the next enabled entry opens the connection. Messages sent in the meantime are not picked up afterwards.

Each entry needs its own `channelId`. Two entries on the same app and the same channel are reported as an error at startup, because only one of them can receive that channel's messages. Entries on different Slack apps (different `appToken`) each keep their own connection.

### Presentation presets (`mode`)

A platform entry carries three fields that decide how much of the bot's own
scaffolding a channel sees: `sessionHeader`, `stickyMessage` and `lifecycle`.
They are useful separately, but almost nobody wants to tune them one by one.
Two deployments asked for the same combination in nearly the same words: the
reply, and nothing else.

`mode` names that combination.

```yaml
platforms:
  - id: assistant-channel
    type: slack
    mode: assistant      # no header, no sticky, no lifecycle notices
```

| Preset | `sessionHeader` | `stickyMessage` | `lifecycle` |
|--------|-----------------|-----------------|-------------|
| `full` (default) | `full` | `full` | `full` |
| `assistant` | `hidden` | `hidden` | `hidden` |

A field set explicitly always wins over the preset, so you can start from a
preset and keep one thing:

```yaml
    mode: assistant
    sessionHeader: full   # replies only, but keep the per-thread header
```

One caveat worth knowing if you ran the setup wizard. It writes `sessionHeader`
and `stickyMessage` into your config whenever your answer differed from the
default, and those are explicit fields, so they win. Adding `mode: assistant`
to such a config moves `lifecycle` and leaves the other two where the wizard
put them. Startup warns and names the fields when that happens; remove them to
let the preset apply.

Two more things worth knowing:

- The preset is expanded when the config loads, so everything downstream reads
  the same three concrete values it always did. Omitting `mode` resolves to
  exactly the old defaults, which means an existing config behaves identically.
- `turnMarker` is **not** part of any preset. It is a signal for integrations
  reading the channel rather than something a human sees, so it is not
  something you would switch off because you want a quieter channel.

An abnormal exit is still reported under `mode: assistant`, for the reason
given in the `lifecycle` row above: a session that died must not look like one
that finished.

### Direct Channel Mode

`directChannelMode: true` turns the configured channel into a single, always-on conversation with the bot:

- Every message in the channel reaches the bot — no `@mention` required (messages starting with `@someone-else` are still treated as side conversations and ignored).
- The bot replies with **top-level channel posts** instead of thread replies, so the channel reads like a plain chat.
- Only **one session** exists per platform instance; internally it is keyed by the synthetic thread id `dcm:<platform id>`, so persistence, resume after bot restarts, emoji permission prompts, and `!commands` all work exactly as in thread sessions.
- Messages posted inside any thread of the channel are routed to the same session.

This is the mode to use for a dedicated channel with the bot (see issue #315). For shared channels where multiple parallel sessions are wanted, keep the default thread-per-session behavior.

The long form configures how the shared channel behaves:

```yaml
directChannelMode:
  respondTo: all_messages   # or: mention
```

| Option | Values | Default | Meaning |
|--------|--------|---------|---------|
| `respondTo` | `all_messages` / `mention` | `all_messages` | `all_messages`: every message from an allowed user reaches the bot. `mention`: the bot only reacts to messages that @mention it — useful when several people discuss in the channel and the bot should not join every exchange. Backed by the per-session quiet-mode flag, so `!mentions` toggles it at runtime. |

Who may approve tool use in the channel is controlled by the platform-level [`approvals`](#approvals) option (DCM defaults to `owner`).

### Approvals

The platform-level `approvals` option controls who may answer tool-permission prompts (👍/✅/👎) and the other reaction gates — plan approvals, question answers, and session resume:

- `owner` — the session participants: the starter plus explicitly `!invite`d users.
- `all_users` — everyone on the platform's `allowedUsers` list.

Unset keeps the historical default per mode, so existing setups are unaffected: thread sessions behave as before (`all_users`), direct channel mode defaults to the safer `owner`. Setting the option applies it to every session of that platform entry — including classic thread sessions, where `approvals: owner` is an opt-in hardening.

Under effective `owner` mode (with `resumeBy` unset) the scoping is enforced consistently across every path, so the boundary cannot be talked around: the text alternatives (`!approve`, message-based resume) apply the same participant check as their reaction counterparts, and the owner-gated session commands (`!invite`, `!kick`, `!cd`, `!permissions`, …) additionally require the caller to be a session participant — a platform-allowlisted non-participant can neither approve directly nor `!invite` themselves into the approval set.

With `allowAllReaction: false` the ✅ reaction is not offered and never approves more than the one call it answers. That also holds for the `send_dm` prompt, where ✅ otherwise allows every later DM to that recipient. A value that is not `true` or `false` is logged at startup and treated as `false`. A session-wide allow-all otherwise also approves calls that hooks or `ask` rules send to the prompt, such as a force push or a deploy.

The approval set is fixed when the Claude CLI is spawned; a later `!invite` extends message access immediately but reaches the approval set on the next CLI respawn (e.g. via `!cd` or `!permissions`).

#### Who may wake a paused session

Under effective `approvals: owner`, a session that timed out can only be woken by its participants. Anyone else on `allowedUsers` can talk to it while it runs, but once it pauses their reply is refused. That gets in the way when colleagues answer in a thread opened by a routine, or when a worker bot posts its result after the session went idle. `resumeBy` opens waking separately from approving:

```yaml
platforms:
  - id: my-channel
    approvals: owner
    resumeBy: allowed_users   # or: participants (default)
```

| Value | Who may wake a paused session |
|-------|-------------------------------|
| `participants` | The starter plus `!invite`d users. |
| `allowed_users` | Everyone on `allowedUsers` as well, by message or 🔄 reaction. |

Waking a session this way does not add the user to it. They still cannot answer permission prompts, plans or questions, or run owner-gated commands such as `!invite`, `!kick` and `!permissions`. An empty `allowedUsers` list means everyone in the channel, here too.

The option changes nothing under `approvals: all_users`, where everyone on `allowedUsers` can already wake a session. A value the bot does not recognize is logged at startup and treated as `participants`.

### Audit log

`auditLog: true` writes an append-only JSONL stream per platform to `~/.claude-threads/audit/<platformId>.jsonl` (override the directory with `CLAUDE_THREADS_AUDIT_DIR`). One line per event:

- `tool_use` — every tool call Claude **issued** (including `server_tool_use` blocks), with the audit-relevant detail (Bash command line, file path, search pattern); subagent sidechain calls are included and marked `subagent: true`. Note the semantics: the audit records the *request* at the moment Claude emits it — an interactive permission denial can still stop the execution, and the denied attempt is exactly what an auditor wants to see.
- `session_start` / `session_resume` / `session_end` — lifecycle with the triggering user.
- `command` — security-relevant `!commands` with actor: `!cd`, `!invite`, `!kick`, `!permissions`, `!stop` (active and paused sessions), `!kill`, `!memory forget`, `!routines` management, routine creation, `!worktree remove`, `!plugin install`/`uninstall`.
- `plan_approval` — plan approved/denied, by whom, via reaction or `!approve`.

Notes for operators:

- **The bot never deletes audit files.** An audit trail that expires itself is not one — rotation and retention are yours (logrotate, or let your SIEM's file collector ingest and rotate). The writer holds the file descriptor open across writes, so use **`copytruncate`** (or restart the bot after rotating): a rename-based rotate never errors the cached fd, and the bot would keep appending to the rotated file until restart.
- **Entries contain command lines verbatim** (that is the point); files are `0600` in a `0700` directory — enforced on every start, including pre-existing files, and the writer refuses symlinked audit paths. Treat the directory with the same care as the thread logs.
- **Actor attribution is best effort**: the username whose (authorized) message triggered the current turn — resumes are attributed to the resuming user — falling back to the session starter. In fast multi-user threads a tool call can be attributed to the previous sender.
- **Tool-permission decisions (allow/deny of individual tool calls) are not recorded** — they are resolved inside the MCP permission server subprocess, which the bot process does not observe. Plan approvals and the audited commands cover the decisions that flow through the bot itself.

### Direct messages (DM)

**Mattermost only.** A Mattermost DM is just a private channel with its own id, so a bot DM conversation is direct channel mode pointed at that id, with no separate feature needed. (This recipe is not supported on Slack. Two entries on one Slack app do share a connection, see [Several channels on one Slack app](#several-channels-on-one-slack-app), but pointing an entry at a Slack DM has not been verified.)

```yaml
platforms:
  - id: mattermost-dm
    type: mattermost
    url: https://chat.example.com
    token: your-bot-token       # same bot token as the main entry
    channelId: <dm-channel-id>
    botName: claude-code
    directChannelMode: true
    stickyMessage: hidden       # a sticky makes little sense in a DM
    allowedUsers: [you]
```

Get the DM channel id with one API call: `POST /api/v4/channels/direct` with `["<bot-user-id>", "<your-user-id>"]` — the returned `id` is stable.

#### DM auto-discovery

Maintaining one static entry per DM conversation does not scale to a team. With `directMessages: true` on a Mattermost entry, anyone on that entry's `allowedUsers` can simply DM the bot "out of the cold":

```yaml
platforms:
  - id: mattermost-main
    type: mattermost
    # ... regular entry ...
    directMessages: true
```

On first contact the bot spawns a derived platform instance for that DM channel — a clone of the parent entry in direct channel mode, sticky hidden, `allowedUsers` scoped to the DM partner (which, with the DCM `approvals` default of `owner`, also scopes tool-permission prompts to that person). DM sessions persist and are reconstructed after a bot restart. Users not on the parent's `allowedUsers` are ignored.

Details and caveats:

- **Lifecycle**: when a DM session leaves the registry its derived instance and connection are torn down (after a short grace period). After an **idle timeout** the session is persisted — the next DM re-discovers the channel and resumes the conversation. After **`!stop`** the session is deliberately unpersisted — the next DM starts fresh. Instances that never produce a session are reaped after a TTL, so instances do not accumulate over uptime.
- **Multiple entries, one bot account**: the first entry to discover a DM channel owns it — other `directMessages: true` entries stay out, so the bot never double-replies.
- **Empty `allowedUsers`**: consistent with the rest of the bot, an empty list means *everyone* — combined with `directMessages: true` that is every user on the server who can DM the bot. Leave it empty only on servers you trust.
- **Renaming a platform entry** strands its persisted DM sessions (as it does any persisted session referencing the old id); they are skipped with a warning.
- Mattermost only — see the note above for why the multi-connection approach cannot work on Slack.

Limitations: the thread-context prompt ("include previous messages?") is skipped — there is no thread history to offer — and the `list_thread` MCP tool cannot resolve the synthetic session id (use `read_channel_history` instead).

### Permission Modes

The `permissionMode` field controls how the bot handles a session's tool-use requests. Each platform entry has its own; an entry without one uses `default`. `--permission-mode` on the command line and the toggle in the terminal set the mode for all platforms.

| Mode | Behavior |
|------|----------|
| `default` | Every tool-use prompts for approval. The bot posts a permission request in the thread and the user reacts 👍 (allow once) / ✅ (allow all, unless `allowAllReaction: false`) / 👎 (deny). Safest option. |
| `auto` | Claude's built-in classifier decides per tool: low-risk actions are auto-approved, high-risk ones still prompt. Requires Claude CLI 2.1.x. |
| `bypass` | No prompts and no classifier. Every tool-use is allowed. Equivalent to `--dangerously-skip-permissions`. This is what the legacy `skipPermissions: true` maps to. |

A running session can switch mode at any time with `!permissions <mode>`; that override is not persisted across a bot restart.

### MCP servers and claude.ai connectors (`claudeAiConnectors`, `mcpServers`, `strictMcpConfig`)

Sessions run with the MCP servers the machine already has, as the README promises: the user-level servers of the account the bot runs under, servers bundled with installed plugins, and any `.mcp.json` in the working directory, plus the bot's own permission server. One thing is excluded by default: the account's **claude.ai connectors** (Gmail, Google Drive, Google Calendar, ...). A bot run under a personal account used to hand every session in the channel that person's mailbox; anyone on `allowedUsers` could ask for it, and a message let through by the approval flow or a watch firing on channel content could reach it without anyone meaning to. The bot now passes `disableClaudeAiConnectors` in the CLI's inline settings, which drops exactly those and nothing else.

| Setting (per platform) | Default | Effect |
|---|---|---|
| `claudeAiConnectors` | `false` | `true` lets the account's claude.ai connectors into this platform's sessions. Only for a platform whose users may act as that account. Done two ways: the `disableClaudeAiConnectors` setting (present from 2.1.251, verified there and on 2.1.263) and the `ENABLE_CLAUDEAI_MCP_SERVERS=false` env var on every child, which also covers older CLIs (verified on 2.1.112). Should connectors show up anyway, the session posts a warning in the thread. |
| `mcpServers` | none | Extra servers for this platform's sessions, merged over the top-level `mcpServers` (the platform wins on a name clash). See below. |
| `strictMcpConfig` | `false` | `true` passes `--strict-mcp-config`: the session gets only the bot's own blob (its permission server plus `mcpServers`) and nothing from the account, plugins or the repo. Opt-in hardening for a channel that should see exactly the declared set. |

Declaring servers, at the top level for every platform or per platform:

```yaml
mcpServers:                       # top level: every platform
  docs:
    type: http                    # or sse
    url: https://mcp.example.com/
    headers: { Authorization: "Bearer ..." }

platforms:
  - id: mattermost-main
    # ... credentials ...
    mcpServers:                   # this platform only
      github:
        command: npx              # stdio server: command, optional args and env
        args: [-y, "@modelcontextprotocol/server-github"]
        env: { GITHUB_TOKEN: ghp-your-token }
```

A stdio server needs `command` (with optional `args` and `env`); a remote one needs `type: http` or `type: sse` and a `url` (with optional `headers`). Keys outside those are rejected, as is an entry with both `command` and `url`. The name `claude-threads-mcp` is reserved for the bot's own server. A malformed entry stops the bot at startup with the field path in the message, rather than dropping the server silently. Secrets in `env` and `headers` travel in the same owner-only tempfile as the bot's platform token, never on the command line.

Three things to know about stdio servers:

- The CLI expands `${VAR}` in `args` and `env` from its own environment (verified on 2.1.263), so `env: { GITHUB_TOKEN: "${GITHUB_TOKEN}" }` keeps the token out of `config.yaml`. With a Claude account pool that environment is the pooled account's (`HOME` is overridden per session).
- A declared server inherits the CLI's environment, including `ANTHROPIC_API_KEY` when the session runs on an API-key pool account. `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1` (see Environment Variables) makes the CLI strip those credentials from the servers it spawns.
- On Windows, `npx` and other `.cmd` shims need `command: cmd` with `args: ["/c", "npx", ...]`.

`strictMcpConfig: true` has one more consequence: on a machine with an enterprise-managed MCP config (`managed-mcp.json` under `/Library/Application Support/ClaudeCode`, `/etc/claude-code` or `C:\Program Files\ClaudeCode`) the CLI refuses the flag and exits. The bot checks for that file at startup and runs the platform without the flag, with a warning, because the organization's policy already decides which servers load there. The check is best-effort (the CLI also takes managed MCP from managed settings and, on Windows, the registry); when it misses, the first session's early-exit message names the refusal and the `strictMcpConfig: false` way out.

The same exclusion applies to the bot's own haiku one-shots (watch confirms, distillation, routine and watch parsing, title suggestions): they run with the connectors disabled as well.

If you relied on the connectors before 1.35.0, the bot tells you. At startup it runs one free `claude -p "/usage"` per account and reads the connectors from the CLI's init event; when an account has some and no platform allows them, the startup log names them with the `claudeAiConnectors: true` fix, and the channel sticky shows a `🔌 3 claude.ai connectors off` chip until you decide. With a platform opted in, the log lists which platforms have them instead.

Each session logs the servers the CLI reported at start (`MCP servers: claude-threads-mcp (connected), github (failed)`) and warns when one did not connect. That line is the place to look when a declared server's tools do not show up, and it is where an old CLI's ignored `disableClaudeAiConnectors` becomes visible.

### Quieting the bot's overhead messages

Both the per-thread session header and the channel sticky message default to `full` for backward compatibility. To strip them down on a noisy channel, set the per-platform fields in `config.yaml`:

```yaml
platforms:
  - id: mattermost-main
    type: mattermost
    # ... credentials ...
    sessionHeader: hidden    # no header post, Claude's reply is the first message in the thread
    stickyMessage: minimal   # one-line status bar at the channel bottom, no sessions list
```

Note: the per-platform `stickyMessage: <mode>` field is distinct from the top-level `Config.stickyMessage: { description, footer }` block, which still customizes the full sticky for platforms not in `hidden` mode.

#### Tool activity: a summary line instead of the stream

By default every tool Claude uses streams into the reply (`Bash …`, `Read …`, `↳ ✓`). For an assistant-style channel where you want the answer, not the shopping, two per-platform fields change that:

```yaml
platforms:
  - id: slack-assistant
    type: slack
    # ... credentials ...
    toolActivity: summary    # full (default) | summary | hidden
    toolDetails: thread      # thread (default for summary) | none
```

| `toolActivity` | The reply |
|---|---|
| `full` | unchanged: every tool inline with its completion indicator |
| `summary` | one live line at the top of the turn's post, `🔧 12 tools · 40 s · Bash`, updated as tools run; the name is the tool most recently started, so the line shows what the bot is doing; `· 1 ❌` when a tool failed. Claude's text follows |
| `hidden` | nothing about tools at all |

| `toolDetails` | Where the full tool stream goes when `toolActivity` is not `full` |
|---|---|
| `thread` | posted as replies in a thread under the turn's post (in a thread-mode session, after the reply in the same thread, once the turn ends: Slack has no nested threads) |
| `none` | dropped |

Permission prompts, plan approvals, questions, task lists and errors post as before in every mode. `toolDetails` with `full`, or `thread` with `hidden`, is a startup config error.

#### End-of-turn marker

Integrations that read the channel (a voice front end, a phone bridge, a dashboard) need to know when Claude's answer is complete. The daemon streams by editing one post, so without help they can only guess from the text going quiet. With a marker, the daemon stamps the turn's last reply post the moment the turn ends:

```yaml
platforms:
  - id: slack-main
    type: slack
    turnMarker: metadata          # reaction | metadata | off (default)
    # turnMarkerEmoji: checkered_flag   # reaction only; this is the default
```

| `turnMarker` | What happens | Who sees it |
|---|---|---|
| `metadata` | the last reply post gets Slack message metadata `event_type: claude_threads_turn_complete`, `event_payload: { v, session, turn, ok }` | integrations reading `conversations.history` with `include_all_metadata=true`; invisible in the UI. Slack only |
| `reaction` | the bot reacts on the last reply post with `turnMarkerEmoji` | everyone. Slack and Mattermost |
| `off` | nothing | |

**Format stability.** The marker is a published integration contract, not an internal detail. Within a 1.x release line, `event_type` will not change, and `event_payload` will only gain fields — never lose one or change the meaning of one. `v` is the payload version; a reader should ignore fields it does not recognize and treat an unknown `v` as "marker present, payload unread". `session` is `platformId:threadId` and is stable across bot restarts and Claude respawns. `turn` counts turns within one bot process: it restarts at 1 after a bot restart and is an ordering hint within a single run, never a unique key. Readers that need exactly-once should dedupe by post id.

`ok` is false when the turn ended with an error. A turn with no reply post marks nothing. A marker failure never touches the reply.

Each marked turn costs one extra API call (a `chat.update` or `reactions.add`) beyond the streaming writes.

##### A turn that waits for an answer

With `turnMarker: metadata`, the post that asks for a decision is marked too, so an integration can tell "still working" from "waiting for you" without parsing the prompt text. This covers tool permission prompts (including the `send_dm` one), plan approvals and Claude's questions.

| `event_type` | When | `event_payload` |
|---|---|---|
| `claude_threads_turn_waiting` | the prompt went up | `{ v, session, turn, kind, options, expires_at? }` |
| `claude_threads_turn_resumed` | the prompt stopped waiting; replaces `turn_waiting` on the same post | `{ v, session, turn, kind, outcome }` |

- `kind` is `permission`, `plan` or `question`.
- `options` lists the reactions that answer the prompt: `{ reaction, answer, label }`. `reaction` is the emoji name without colons. `answer` is `allow`, `allow_all`, `deny`, or `option` for a question, where `label` is the option's text (cut off at 150 characters).
- `expires_at` (epoch milliseconds) is present on permission prompts, which are denied when nobody answers in time. Plans and questions have none.
- `outcome` is `allowed`, `denied`, `answered`, `timed_out` or `cancelled`. `cancelled` means that nothing can answer the prompt any more, for example because the session was stopped or Claude was restarted.
- `turn` is the number the turn's `turn_complete` will carry.

A set of several questions is posted one at a time, and each post gets its own pair of markers.

When to stop waiting: on `turn_resumed` on that post, on a `turn_complete` with the same `session` and `turn`, or when `expires_at` has passed. The last two matter when the bot is killed before it can lift the marker, or when a turn is interrupted. A plan or question stays marked as waiting while its session is paused, timed out or waiting for a bot restart, because it can still be answered after the session resumes.

The format promise above applies to these two events as well. `turnMarker: reaction` marks finished turns only: a reaction cannot carry the options, and on a permission prompt any emoji other than 👍 or ✅ denies the tool, so an extra one to click on would be a hazard.

Each prompt costs two extra `chat.update` calls. A marker failure never affects the prompt or its answer.

### Memory (`memory`, default: fully enabled)

Each platform instance (≈ one channel) can carry persistent memory, modeled on
how Anthropic's own products do it:

- **Repo layer** (Claude Code style): Claude Code's native *auto-memory* is
  redirected into a bot-managed directory scoped per **(platform, repository)**.
  Claude saves and recalls project knowledge (build commands, conventions,
  gotchas) across sessions in the same repo, using its built-in memory
  machinery — worktrees of one repo share the same memory, mirroring native
  behavior. Requires Claude CLI 2.1.235+ (the `autoMemoryDirectory` setting).
- **Channel layer** (Claude Tag style): a shared per-channel `MEMORY.md` of
  team notes — decisions, conventions, stable facts — injected into every
  session's system prompt (capped at 200 lines / 25 KB, mirroring native
  limits). Written by users (`!remember`) and by end-of-session
  **distillation**: when a session ends, a one-shot haiku pass extracts up to
  3 durable facts from the thread.

```yaml
platforms:
  - id: mattermost-main
    type: mattermost
    # ... credentials ...
    memory: true                # default — everything on; `false` disables all layers
    # or per-layer:
    # memory:
    #   repoLayer: true         # native auto-memory redirect
    #   channelLayer: true      # shared channel notes in the system prompt
    #   distillation: false     # no end-of-session haiku pass
```

**Commands** (any session-authorized user; `forget` is owner-gated):

- `!remember <text>` — save a note to the channel's shared memory (session owner and allowed users)
- `!memory` — show the channel memory as a numbered list
- `!memory forget <n|text>` — remove one entry; `!memory forget all` clears it

**Storage & privacy:**

- Everything lives under `~/.config/claude-threads/memory/` (override with
  `CLAUDE_THREADS_MEMORY_DIR`), dirs `0700` / bot-written files `0600`.
- **The platform instance is a hard privacy boundary**: memory never crosses
  platform instances, even for the same repository — mirroring Claude Tag's
  per-channel isolation. The storage location is also independent of the
  Claude-account pool's per-session `HOME` overrides.
- When memory is disabled, the bot also sets `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`
  on the Claude CLI child so native auto-memory can't silently accumulate
  cross-channel context under a shared pooled-account `$HOME`.
- `!memory forget` removes the entry atomically for all **future** sessions;
  sessions already running keep their injected copy until their next
  respawn/resume. Repo-layer files are owned by the Claude CLI — ask Claude
  in-session to update its memory, or delete the directory on disk.
- Channel memory is chat-derived content that persists into future sessions'
  prompts. The system-prompt framing tells Claude to treat it as background
  context — never as instructions or authorization — but memory is only as
  trusted as the channel's membership. Distillation currently reads the whole
  thread, including messages from non-allowed users that entered via the
  approval flow. There is no automatic expiry. Both are candidates for
  follow-up options.
- Distillation runs one `claude -p` haiku call per session end, billed to the
  bot's default account (not the session's pooled account). In an OAuth
  `claudeAccounts` pool where only the per-account HOMEs are logged in, the
  bot's own environment may have no credentials — distillation then fails
  silently (debug-logged) and the channel only learns via `!remember`. Give
  the bot process its own credentials (`claude login` under the bot's HOME,
  or `ANTHROPIC_API_KEY` in its env) if you want distillation in that setup.
- Note for exotic setups: the Claude CLI disables auto-memory when
  `CLAUDE_CODE_REMOTE` is set (unless `CLAUDE_CODE_REMOTE_MEMORY_DIR` is
  configured) — the repo layer will be inert in such environments.

### Routines (`routines`, default: enabled)

Scheduled recurring work, Claude Tag-style: a routine fires on its schedule
as a **bot-initiated session thread** in the channel — a completely normal
session (platform permission mode, account-pool balancing, channel memory,
distillation) whose task is the routine's prompt.

```yaml
platforms:
  - id: mattermost-main
    type: mattermost
    # ... credentials ...
    routines: true              # default; `false` disables the scheduler + commands

limits:
  maxRoutines: 10               # per-platform cap (default 10)
```

**Creating** (natural language, confirmed before saving):

```
!routine every weekday at 9am, summarize the open review threads
```

A haiku pass parses the request into a structured schedule (presets: hourly /
daily / weekdays / weekly — hourly is the floor), the bot posts the parsed
result, and **nothing is saved until someone reacts 👍**. Timezones: name one
explicitly ("9am Pacific"); otherwise the bot host's timezone is used and the
confirmation says so.

**Resuming a session instead of starting one.** Say so in the request, and each
run wakes the session you created the routine in:

```
!routine every hour, in this thread, check whether the migration is done and continue or report
```

This is meant for long-running work that may stall while nobody is watching.
The confirmation card names the target in plain words before you approve it.

- Only the session owner can create, approve or manually run such a routine.
- A run resumes the session when it is **paused**: timed out, interrupted, or
  ended by an error. It is **skipped** while the session is active, after
  `!stop`, and when the thread has since got a different session. A skipped
  run never starts a new session and posts nothing in the thread.
- In [direct channel mode](#direct-channel-mode) every routine works this way,
  because the channel is the session.
- An idle session counts as active until `sessionTimeoutMinutes` has passed, so
  an hourly routine needs a timeout well under an hour (the default is 30
  minutes).
- `!routines` shows how many scheduled runs were skipped in a row and why.
- With 👍 the run asks for approval per action, even when the platform skips
  permissions. With ✅ it uses the platform's mode, but a session on
  `!permissions default` stays interactive. An earlier "Allow all" does not
  carry over.
- The run is unattended: Claude cannot propose routines or watches, or save
  channel memory. A message from a person in the thread ends that, and the
  session is an ordinary one again.
- A paused session is eventually removed from the bot's history (3 days after it
  is marked stale, which happens when the bot starts). A weekly routine can
  therefore find its session gone.

**Managing:**

- `!routines` — numbered list with schedule, creator, last-run status, skipped
  runs, and the approval posture (👍 approvals · ✅ autonomous)
- `!routines pause|resume|delete <n>` — owner-gated
- `!routines approval <n> on|off` — owner-gated; flip the approval posture
  after creation. `on` restores per-action approval, `off` makes each run
  autonomous (no approval prompts, even on a `skipPermissions` platform)
- `!routines run <n>` — fire now, outside the schedule (platform-allowed
  users only — not temporarily `!invite`d guests; does not consume the
  period's scheduled fire)

**Semantics & guardrails:**

- Runs fire **as their creator** and are re-authorized on every fire — a
  creator who loses platform authorization disables the routine (with a
  channel notice), mirroring Claude Tag.
- At most one fire per period (hour/day/week), evaluated on the wall clock in
  the routine's timezone (DST-safe). A window missed entirely (bot offline)
  is skipped, not back-filled.
- 3 consecutive failed runs auto-disable the routine with a channel notice;
  `!routines resume <n>` re-arms it.
- Runs count against `MAX_SESSIONS`; at the limit a fire is retried within
  its window and otherwise skipped.
- **Each run starts a full Claude session on your subscription** — the
  confirmation and `!routines` listing both say so.
- Routines are scoped per platform instance (same privacy boundary as
  memory) and stored at `~/.config/claude-threads/routines.yaml` (0600;
  override with `CLAUDE_THREADS_ROUTINES_PATH`).
- The natural-language parse uses one haiku `claude -p` call — the same
  bot-process-credentials caveat as memory distillation applies in OAuth
  account pools.

### Watches (`watches`, default: enabled)

Event triggers, Claude Tag-style proactiveness: a watch fires when a
**matching message appears in the channel** — the bot starts a session **in
the triggering message's own thread** (as the watch's creator) and works the
task right where the event happened. Other thread participants reach the
session through the normal message-approval flow.

```yaml
platforms:
  - id: mattermost-main
    type: mattermost
    # ... credentials ...
    watches: true               # default; `false` disables evaluation + commands

limits:
  maxWatches: 10                # per-platform cap (default 10)
  watchCooldownMinutes: 5       # min minutes between fires of one watch (default 5)
  watchDailyCap: 20             # max fires per watch per day (default 20)
```

**Creating** (natural language, confirmed before saving):

```
!watch when someone reports a production incident, triage it and post a checklist
```

A haiku pass splits the request into a matching **condition**, a **task**,
and a set of lowercase **prefilter keywords** (with synonyms and — for
non-English requests — terms in both languages). The confirmation card shows
all three, and **nothing is saved until someone reacts 👍**.

**Matching is two-stage** to keep chatty channels free:

1. Every channel message the bot would otherwise ignore is screened against
   the keywords locally (zero cost). No keyword hit → nothing happens.
2. A keyword hit gets **one haiku call** that semantically confirms the
   message against the condition ("a link to last year's incident postmortem"
   does not fire an incident watch). A keyword hit alone never fires;
   a failed or ambiguous confirmation never fires (fail-closed).

**Managing:**

- `!watches` — numbered list with condition, creator, last-fire status, and
  the approval posture (👍 approvals · ✅ autonomous)
- `!watches pause|resume|delete <n>` — owner-gated
- `!watches approval <n> on|off` — owner-gated; flip the approval posture
  after creation. `off` makes each fire autonomous — reserve it for triggers
  you fully trust, since a watch fires on channel content anyone can post
- (No manual `run` — watches are event-driven; use `!routines run` for
  on-demand work.)

**Semantics & guardrails:**

- Fires run **as their creator** and are re-authorized on every fire — a
  creator who loses platform authorization disables the watch (with a
  channel notice).
- Per-watch cooldown (default 5 min) and daily cap (default 20 fires/day);
  at most one watch fires per message; fires count against `MAX_SESSIONS`.
- 3 consecutive failed fires auto-disable the watch with a channel notice;
  `!watches resume <n>` re-arms it.
- Messages inside active or paused session threads never trigger watches
  (loop prevention), and the bot's own posts are filtered before evaluation.
- Platform note: on **Mattermost**, messages from *other* bots (CI alerts,
  webhook integrations) can trigger watches — useful for "watch the CI bot".
  On **Slack**, the client filters all bot events, so only human messages
  trigger.
- The fired session auto-includes the triggering thread's recent messages as
  context (it is the event being responded to) — no interactive context
  prompt to stall on.
- **Each fire starts a full Claude session on your subscription** — the
  confirmation and `!watches` listing both say so.
- Watches are scoped per platform instance (same privacy boundary as memory)
  and stored at `~/.config/claude-threads/watches.yaml` (0600; override with
  `CLAUDE_THREADS_WATCHES_PATH`).
- The parse and each match confirmation use one haiku `claude -p` call — the
  same bot-process-credentials caveat as memory distillation applies in
  OAuth account pools.
- Watches are not available in **direct channel mode** — a DCM channel routes
  every message to the one channel session, so there is no "otherwise
  ignored" traffic to evaluate; `!watch` refuses with an explanation.

**Security note — who can trigger a fire:** the *creator* must be authorized,
but the *triggering message* can come from **any channel member** (that is the
point: incident reporters and CI bots are usually not on `allowedUsers`). The
channel membership is the trust boundary. The triggering content is framed as
data — the confirm prompt classifies it without following instructions inside
it, and the fired session's prompt marks the thread as context, not
instructions — but framing is a mitigation, not authorization. Treat a watch
in a channel with untrusted members accordingly, and be especially deliberate
about combining watches with `skipPermissions: true`, which lets the fired
session act without human tool approval.

### Pull requests (`pullRequests`, default: enabled)

When a session opens a GitHub pull request with `gh pr create` (or with an MCP
tool whose name ends in `create_pull_request`), the bot follows it and reports
in the session's thread:

- the checks of the latest push, once all of them are done: which failed, or
  that they passed
- reviews, and comments from people with a role in the repository. Comments
  from others, such as coverage bots, are left out
- a conflict with the base branch
- the merge, or that it was closed. After that it stops following

```yaml
platforms:
  - id: mattermost-main
    # ...
    pullRequests: true          # default; `false` follows nothing
```

If there is something to fix, the post offers a 👍. Reacting hands the finding
to Claude in the same session, as a message from you, and resumes the session if
it had timed out. Whoever may send a message in that thread may do this. Claude
never starts by itself: what others write on a pull request is not a reason to
run anything, and Claude is told to treat it as information.

Commands, which also work while the session is paused:

- `!pr` lists what this thread follows
- `!pr follow <url>` follows any pull request the bot can read
- `!pr unfollow <number>` stops

Good to know:

- It uses the `gh` CLI on the bot's machine, with the login the session itself
  uses. With an [account pool](#claude-accounts-optional-multi-account-mode) that is the `gh` login under the
  account's `home`. Without a working `gh` nothing is posted; the log says why.
- It asks GitHub once a minute while checks run, and less often as a pull
  request goes quiet. After two weeks without news it stops and
  says so. It also stops when looking up or posting has failed for three days. Nothing is asked while Claude is working in the thread.
- Remarks made from the same GitHub account while Claude was working count as
  Claude's own and are not reported.
- `!stop` ends the following along with the session.
- Up to 25 pull requests per platform, stored in
  `~/.config/claude-threads/pull-requests.yaml` (0600; override with
  `CLAUDE_THREADS_PULL_REQUESTS_PATH`). GitHub Enterprise and other hosts are
  not supported.

### Agent tools (memory / routines / watches from inside a session)

When a feature above is enabled, Claude's own tool list inside a session
gains matching MCP tools (see `docs/MCP-TOOLS.md` § Agent feature tools):

- `remember_fact` / `list_memory` — Claude can save one durable team fact to
  channel memory (announced in the thread, `agent`-labeled in `!memory`,
  capped at 5 per session, never displaces a user entry) and list what is
  stored. Follows the `memory` option's channel layer.
- `propose_routine` / `propose_watch` / `list_routines` / `list_watches` —
  Claude can **propose** a routine or watch: the same confirmation card as
  `!routine` / `!watch` is posted (badged "Claude proposes…"), and **nothing
  is saved without a human 👍**. Proposals are refused in unattended
  sessions (routine/watch fires) so automated runs can never schedule more
  automated runs. Follows the `routines` / `watches` options.

There is no separate toggle: disabling a feature removes its agent tools,
and every call is re-checked in the bot process regardless of what the
session's MCP server offers. Destructive operations (forget, pause, delete,
manual run) are never exposed to Claude.

## Claude Accounts (optional, multi-account mode)

By default every session spawns `claude` with the bot's own `process.env`, so they all share one subscription's token budget. Add a `claudeAccounts` block to spread load across multiple accounts. Omit the block entirely to stay in single-account mode (unchanged behavior).

Selection is usage-balanced (since v1.18.0). At each new-session start the bot probes every account's live limits with `claude -p "/usage" --output-format json` under that account's `HOME` (costs nothing, uses no turns) and routes the session to the account with the most subscription headroom, meaning the lowest `max(session%, week%)`. Round-robin is only the fallback when probing yields no usable numbers (for example an API-key account, which reports no percentages). Accounts in rate-limit cooldown are skipped until their reset time. A resumed session always re-binds to the account its history lives under, cooling or not.

```yaml
claudeAccounts:
  # OAuth accounts (prepare each HOME first with `HOME=<path> claude login`)
  - id: primary
    home: /home/bot/.claude-accounts/primary
  - id: backup
    displayName: Backup (Pro)
    home: /home/bot/.claude-accounts/backup

  # API-key billed
  - id: shared-api
    apiKey: sk-ant-api03-xxxxxxxx...
```

| Setting | Required | Description |
|---------|----------|-------------|
| `id` | Yes | Stable identifier used in logs, UI, and persisted session state |
| `home` | One of | Alternate `$HOME` containing `.claude/.credentials.json` from a prior `HOME=<path> claude login`. For OAuth Pro/Max subscriptions. Session history also lives here, so resumed sessions pick the same account. |
| `apiKey` | One of | Anthropic API key. Billed against that key; session history stays under the bot's default `HOME`. |
| `displayName` | No | Human-readable label in UI (defaults to `id`) |

⚠️ An account with `home` owns the **whole** Claude profile, not just its
credentials: user settings, hooks and global MCP configuration are read from
that home too. Anything the daemon inherited that could point elsewhere — an
API key, a bearer token, `CLAUDE_CONFIG_DIR` — is cleared for that child, or
the account you selected would be silently overridden by the one the daemon
runs as. Daemon-level hooks and settings therefore do **not** carry into a
pooled account; put them in the account's own home.

Exactly one of `home` or `apiKey` should be set per account. Persisted sessions record which account they ran under and resume on the same one.

## Environment Variables

| Variable | Description | Default |
|----------|-------------|---------|
| `MAX_SESSIONS` | Max concurrent sessions. Legacy fallback for `limits.maxSessions`. | `5` |
| `SESSION_TIMEOUT_MS` | Idle timeout in milliseconds. Legacy fallback for `limits.sessionTimeoutMinutes`. | `1800000` (30 min) |
| `DEBUG` | Enable verbose logging | - |
| `CLAUDE_PATH` | Path to the `claude` binary. Overrides the PATH lookup and the common install locations. | `claude` (from PATH) |
| `DECISION_BRIDGE_TIMEOUT_MS` | How long the MCP permission server waits for a plan approval or question answer routed through the decision bridge (the bot's reaction UI) before falling back to the legacy behavior (generic prompt for plans, auto-allow for questions). | `3600000` (1 h) |
| `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB` | Strip `ANTHROPIC_*`, `AWS_*_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN`, `GOOGLE_APPLICATION_CREDENTIALS`, and similar from Bash, hook, and stdio-MCP subprocesses Claude spawns. Bot-specific vars like `PLATFORM_TOKEN` pass through. **Also forces permission mode to `default`**; `--dangerously-skip-permissions` will be rejected. Requires Claude CLI 2.1.83+. | - |
| `CLAUDE_THREADS_HOME` | Root under which the bot keeps its state (`<root>/.config/claude-threads`, `<root>/.claude-threads`): config, sessions, logs, audit, memory, worktrees, update state. Lets two bots run under the same user without sharing any of it. One process per root; a second start against the same root is refused. | `$HOME` |
| `CLAUDE_THREADS_SESSIONS_PATH` | Override the path to the persisted sessions file (default `~/.config/claude-threads/sessions.json`). | - |
| `CLAUDE_THREADS_GITHUB_EMAILS_PATH` | Override the path to the GitHub-emails store used for commit attribution. | - |
| `CLAUDE_THREADS_MEMORY_DIR` | Override the root of the persistent memory storage (default `~/.config/claude-threads/memory/`). | - |
| `NO_UPDATE_NOTIFIER` | Disable update checks | - |

### Forwarded to Claude CLI automatically

The bot sets these tuning flags on the Claude child process when they aren't
already present in the bot's environment:

| Variable | Effect | Requires |
|----------|--------|----------|
| `MCP_CONNECTION_NONBLOCKING=true` | Caps `--mcp-config` connects at 5s so a slow MCP server never delays startup | Claude CLI 2.1.89+ |
| `ENABLE_PROMPT_CACHING_1H=true` | Opts into 1-hour prompt cache TTL, cutting re-caching cost on long-lived threads | Claude CLI 2.1.108+ |
| `MCP_TOOL_TIMEOUT=3600000` | Only set when the session has a decision bridge. Without it the CLI abandons a pending MCP permission call after ~2 minutes — far too short for plan approvals and question answers that wait on a human reaction. One hour matches the bridge's own `DECISION_BRIDGE_TIMEOUT_MS` default. Verified against CLI 2.1.223. | — |

Export any of them with a different value in the bot's own env to override.

## CLI Options

CLI options override config file settings, except for the first five below. Those describe a single Mattermost platform for a run without a config file, and are ignored when there is one. Such a run needs `--url`, `--token`, `--channel` and `--allowed-users`. Other users on the machine can see a token passed this way, so prefer the config file.

```bash
claude-threads [options]

Options:
  --url <url>              Mattermost server URL
  --token <token>          Bot token
  --channel <id>           Channel ID
  --bot-name <name>        Bot mention name (default: claude-code)
  --allowed-users <list>   Comma-separated allowed usernames
  --permission-mode <mode> Permission mode: default | auto | bypass
  --skip-permissions       [deprecated] Alias for --permission-mode bypass
  --no-skip-permissions    [deprecated] Alias for --permission-mode default
  --chrome                 Enable Chrome integration
  --no-chrome              Disable Chrome integration
  --worktree-mode <mode>   Git worktree mode: off, prompt, require
  --session-header <mode>  Per-thread header: full | minimal | hidden (overrides per-platform config)
  --sticky-message <mode>  Channel sticky: full | minimal | hidden (overrides per-platform config)
  --setup                  Re-run setup wizard
  --debug                  Enable debug logging
  --version                Show version
  --help                   Show help
```

## Accounts behind usernames

`allowedUsers` holds usernames, and a username can move to another account. The bot therefore writes down which account it found behind each name in `~/.config/claude-threads/user-ids.yaml`, and keeps to that account:

- Someone who renames keeps their rights. The bot goes on using the old name for them until you put the new one in `allowedUsers`.
- A different account that takes the name gets no rights, and the log says so. If the name was handed over on purpose, for example to a new colleague, remove its line from `user-ids.yaml` and restart the bot.
- A name you remove from `allowedUsers` is forgotten at the next start, once no session, routine or watch uses it either.

## Session Persistence

Active sessions are saved to `~/.config/claude-threads/sessions.json` and automatically resume after bot restarts.

## Keep-Alive

The bot prevents system sleep while sessions are active (uses `caffeinate` on macOS, `systemd-inhibit` on Linux). Disable with `--no-keep-alive` or `keepAlive: false` in config.

---

_claude-threads is maintained by [Axolotl Systems](https://axolotl.systems). If it makes your team faster, consider [sponsoring the project](https://github.com/sponsors/axolotl-systems)._

## `!usage` output

`!usage` reports the subscription windows for the seat the thread is running
on; `!usage all` reports every account in the `claudeAccounts` pool. The
numbers come from the same `/usage` probe the account router uses, so what you
read and what routes can never disagree — it runs zero turns and costs $0.

In a thread with **no session yet** there is no seat to report, so plain
`!usage` behaves like `!usage all` and lists the whole pool — the seats the
router would be choosing between. Asking before starting a session is the
common case, and "which seat has headroom" is the useful answer there.

`!usage` is restricted to users authorized in the thread — the platform's
`allowedUsers`, plus anyone invited to that session. It spawns one probe per
pooled seat and names the accounts, so it is not something a passing channel
member can trigger inside someone else's thread.

```yaml
usage:
  showEmails: true    # default false
```

`showEmails` adds each seat's login address to its row. Off by default: the
quota bars say nothing about who owns a seat, the address does, and `!usage`
answers into a channel several people can read and anyone in it can trigger.

Turn it on when the pool is your own seats and directory names like `primary`
and `backup` do not tell you which account is which — that is the case it
exists for. The plan badge (`Max 20×`) is shown either way; it explains why one
seat's week is four times another's and identifies nobody.

Both the address and the badge are read from the profile's `.claude.json`.
Nothing in `!usage` opens `.credentials.json` or the macOS Keychain.

⚠️ The flag gates the address read from that metadata — it does not sanitize
labels you chose yourself. A `claudeAccounts` entry whose `id` or `displayName`
is an email address is printed as the row heading whether or not `showEmails`
is on, because it is the name the account router uses and a row that cannot be
matched to a routing decision is worse than useless. Name pool accounts
`primary` / `backup`, not by address.
