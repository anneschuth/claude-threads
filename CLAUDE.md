# Claude Code Instructions for claude-threads

A bot that brings Claude Code to a team chat (Mattermost and Slack). A person
@mentions the bot in a channel, the bot spawns a Claude Code CLI session in a
working directory, and streams everything to the thread.

What users see and can configure is in `README.md`, `docs/CONFIGURATION.md` and
`docs/MCP-TOOLS.md`. Why some features work the way they do is in
`docs/DESIGN-NOTES.md`. This file holds what you need to change the code: where
things are, the invariants, and how to test and release.

## Contribution Conventions

- **Commit messages, pull request titles and bodies are written in English.** This is an open-source project with an international audience. That includes the subject of a squash merge and a release commit. Keep the CHANGELOG in English as well.
- **No import cycles in `src/`**, type imports included; `src/import-cycles.test.ts` fails on one. Usually a type is in the wrong file, or a barrel (`index.ts`) is imported from inside its own directory.
- **No unused exports.** Knip runs in CI and before each commit.
- **Get usernames from the platform client, never from a raw API answer.** Rights are compared by username, and
  `src/platform/user-identity.ts` makes sure a name stands for one account. A new way to read a user goes through
  `knownUsername`; a new place that stores a username with rights goes in `SessionManager.usernamesWithRights`.
- Text from people outside `allowedUsers` that goes into a prompt passes through `src/utils/untrusted-text.ts`, because the CLI attaches `@path` files without asking.

## Architecture

```
chat platform ── PlatformClient (Mattermost / Slack)
                      │
               message-handler.ts ── SessionManager ── SessionRegistry
                                          │
                                       Session (one per thread)
                                        ├── ClaudeCli: the CLI process, stream-json both ways
                                        │     └── MCP server (child of the CLI)
                                        │           ├── talks to the chat platform itself
                                        │           └── decision bridge: a socket back to the bot
                                        └── MessageManager ── executors, each owning one piece of state
```

- **A session is identified by `platformId:threadId`.** Look one up with
  `registry.find(platformId, threadId)` or `registry.findByPost(platformId, postId)`;
  there is no lookup by thread alone. Code that has the `Session` passes it on
  instead of its thread id, and commands run as `commands.x(session, ..., ctx)`
  without a method on `SessionManager`.
- **Session is a thin container.** What happens to Claude's output lives in
  `src/operations/`.
- **An executor owns its state and handles its own reactions**: content, task
  list, questions and plan approval, prompts, subagents, message approval, bug
  report, tool activity. `MessageManager.handleReaction()` offers a reaction to
  each. Reactions count only from allowed users.
- **The MCP server connects to the platform on its own.** On Mattermost it has
  its own WebSocket. On Slack it uses the Web API only and polls `reactions.get`:
  Slack divides an app's Socket Mode events over all its connections, so a
  second one would take events from the bot (#622).

## Where things are

| Path | What |
|------|------|
| `src/index.ts`, `src/startup/` | The startup steps, and each step in its own file |
| `src/setup/`, `src/onboarding.ts` | `setup`, `doctor` and `service`; the interactive wizard |
| `src/config/` | `types.ts` is the shape of `config.yaml`. Every setting has its own file with its values, default and `resolve…` function; `platform-settings.ts` combines them per platform |
| `src/message-handler.ts` | What an incoming message does |
| `src/session/manager.ts` | Creates sessions, routes messages and reactions, owns the background services |
| `src/session/{start,resume,follow-up,exit,idle,teardown}.ts` | The life of a session, one file per phase |
| `src/session/claude-options.ts` | The CLI options for every start, resume and respawn |
| `src/session/claude-process.ts`, `claude-events.ts` | Creating the CLI process; binding its events |
| `src/session/message-wiring.ts` | What each answered prompt does |
| `src/session/reaction-router.ts` | Who may react, and which part handles it |
| `src/session/unattended.ts`, `budget.ts`, `routine-resume.ts` | Routine and watch runs, spend limits |
| `src/operations/message-manager.ts` | Turns operations into posts through the executors |
| `src/operations/transformer.ts` | Claude's events to operations |
| `src/operations/commands/` | The `!commands`; `guards.ts` has the authorization gates |
| `src/operations/{worktree,sticky-message,context-prompt,bug-report,streaming,post-helpers}/` | What their names say |
| `src/claude/cli.ts` | Spawns the CLI with its environment, settings and MCP config |
| `src/claude/quick-query.ts` | One-shot `claude -p` calls to haiku; `llm-json.ts` reads their answers |
| `src/mcp/` | The MCP server: `permission-prompt.ts`, `decision-bridge.ts`, and one file per tool in `tools/` |
| `src/platform/` | `client.ts` is the interface, `mattermost/` and `slack/` implement it. To add one: `IMPLEMENTATION_GUIDE.md` there |
| `src/persistence/` | Everything the bot stores, apart from memory (`src/memory/`) |

### Claude's events

`transformer.ts` converts the CLI's JSON events. What is not obvious:

- `TaskCreate` and `TaskUpdate` are incremental: `TaskTracker` accumulates them,
  and the id of a new task comes from the result text ("Task #N created").
- Events with `parent_tool_use_id` (subagent sidechains) are skipped.
- A failed compaction emits `system/status` with `compact_result: "failed"` and
  no `compact_boundary`.
- `rate_limit_event` is consumed in `cli.ts`; `status: "rejected"` cools the account down.
- Top-level `tool_use` / `tool_result` events are a legacy shape, kept for old captures.

### Permissions and decisions

The CLI runs with `--permission-prompt-tool mcp__claude-threads-mcp__permission_prompt`.
The MCP server posts the prompt, waits for a 👍 / ✅ / 👎 from an allowed user and
returns allow or deny.

`ExitPlanMode` and `AskUserQuestion` arrive there too, but they are decisions, not
permissions. The MCP server forwards them over the **decision bridge** (a local
socket per session, `DECISION_BRIDGE_PATH`) to the bot, where the reactions on the
plan or question post answer them. Answers go back in `updatedInput.answers`. When
the bridge fails, plans get a generic prompt and questions are allowed. The bot's
stdin sends (`'approved'`, the answer JSON) are the fallback for CLIs that do not
route these tools through the permission prompt.

The bot sets `MCP_TOOL_TIMEOUT` to an hour when a session has a bridge. Without it
the CLI gives up on a pending permission call after about two minutes.

## Features and their invariants

Each feature below is scoped per platform instance, which is roughly one channel.

### Setup commands

`claude-threads setup | doctor | service` live in `src/setup/` and exit before the bot starts.

| File | Role |
|------|------|
| `src/setup/setup.ts` | `setup --json`: one run, one report with exactly one next step. |
| `src/setup/doctor.ts` | The checks behind `doctor`, also used by setup for Claude Code. |
| `src/setup/service.ts` | launchd, systemd user service, or a detached process; `botEnv` is the environment the bot gets. |
| `src/setup/slack-cli.ts` | Makes the Slack app with Slack's CLI; the tokens arrive through its deploy hook. |
| `src/setup/token-form.ts` | The page on 127.0.0.1 and the hidden terminal prompt for tokens. |
| `src/setup/chat-api.ts` | Calls to Mattermost and Slack, shared with the wizard. |
| `src/setup/bot-status.ts` | Written by the running bot: connected platforms and the last answer. |

Invariants:
- A token never appears in a report, an argument or an error message.
- Setup never writes an empty `allowedUsers` or `bypass`. A name found by display name is confirmed by username first, because anyone can pick a display name.
- `ready` means Claude answered an attended turn, not that a process runs.
- `tests/service-e2e` installs a real service and only runs with `SERVICE_E2E=1` (CI does, on Linux and macOS). A macOS job that is cancelled after 15 minutes never got a runner from GitHub: rerun it.

### Claude accounts

`claudeAccounts` configures a pool; without it every session uses the bot's own
login. `AccountPool` (`src/claude/account-pool.ts`) picks an account for a new
session, `usage-probe.ts` reads how much each has used, and
`rate-limit-detector.ts` recognizes a limit in the CLI's output.

- A session stays on its account, also when it resumes or respawns: its history
  lives under that account's `HOME`. A cooldown does not change that.
- The pool probes at the start of a session and never in the background. An
  account whose probe fails sorts last, so a new session does not land on one
  that may be full.
- Only OAuth accounts report usage. API-key accounts are picked on their number
  of active sessions.

### Memory

Two layers under `~/.config/claude-threads/memory/`. The **repo layer** is Claude
Code's own auto-memory, redirected with `autoMemoryDirectory` in the inline
settings to a directory per platform and repository; worktrees share the main
repository's. The **channel layer** is one `MEMORY.md` per platform that the bot
owns and puts in the system prompt as background, not as instructions. `!remember`,
the agent tools and the summary at the end of a session (`distiller.ts`) write to it.

- **The platform id is the privacy boundary.** Never put memory under `$HOME`: a
  pooled account changes `HOME`, and shares it across channels.
- **Spawn a session's Claude only with options from `buildClaudeOptions`.** It
  resolves `memory`; `null` turns the CLI's own auto-memory off in the child.
- Only the bot process writes the channel layer.
- A session is distilled when it ends or times out, not on pause, respawn or
  shutdown, and never when it ran unattended: a planted message could otherwise
  end up in the channel's memory.

### Routines and watches

A routine runs on a schedule (`src/routines/`), a watch when a channel message
matches (`src/watches/`). Both start a normal session as their creator, marked
`unattended`, and both stores build on `PlatformListStore`.

- Nothing is saved without a person's 👍 on the confirmation card.
- `requireApproval` is chosen at creation and stored. A run with it asks for
  permission even on a platform that skips permissions. Missing means `true`, and
  a proposal by Claude never offers the autonomous option.
- Three failures in a row, or a creator who is no longer allowed, disable it.
- Hourly is the shortest schedule. A missed run is skipped, not caught up.
- A watch has a free keyword filter and then one haiku call that must confirm the
  match. Cooldown, daily cap and concurrency are checked before that call, and at
  most one watch fires per message.
- `evaluateWatches` is called only where `message-handler.ts` would drop the
  message, so a session's own thread cannot set off a watch.
- `createRoutine` and `createWatch` take an injectable `parse`, and the evaluator
  a `confirm`. Tests inject those; other test files mock `quick-query.js` as a module.

**Thread-targeted routines (#570).** `Routine.target` binds a routine to one
session (`claudeSessionId` or `sessionStartedAt`, plus the owner), and the fire
goes through `resumeUnattendedSession` (`src/session/unattended.ts`) instead of
starting a session. Invariants:
- Only a session that is not running is resumed. Posture is fixed at CLI spawn,
  so the respawn is the only place it can change. Anything else is a skip with
  a reason (`consecutiveSkips` / `lastSkipReason`), never a fresh start.
- `Session.routineResume` (persisted) marks a session a routine is driving.
  Every path that hands a human message to Claude must call
  `handOverToPerson` (`src/session/budget.ts`, around `releaseRoutineResume` in
  `src/session/routine-resume.ts`) after its
  authorization gate. That file explains why the release restores distillation
  here and never for watches.
- The posture is per run and never written to `forceInteractivePermissions`.
- In direct channel mode `withRoutineTarget` forces the target: the channel is the
  session. `propose_watch` stays refused there.

### Spend limits

`src/session/budget.ts` holds the state (`Session.budget`, persisted) and explains
the CLI behavior it is built on. `limits.sessionBudgetUsd` / `unattendedBudgetUsd`
become `--max-budget-usd`; `limits.unattendedMaxUsagePercent` is a gate in
`src/session/unattended.ts`.

Invariants:
- `ClaudeCliOptions.maxBudgetUsd` is REQUIRED (like `memory`). The flag counts per
  process, so pass `remainingBudget(...)`, never the configured limit.
- Every path that hands a human message to Claude calls `renewBudgetForMessage`
  after its authorization gate, after `handOverToPerson` (which wraps
  `releaseRoutineResume` and switches to the session's own limit). Nothing else
  grants a new budget, except a new routine run and a command that respawns an
  exhausted session.
- A respawn with `resume: false` calls `expectTotalFromZero`; the CLI's cost total
  starts over there and `recordSpend` cannot always tell.
- A limit that cannot be parsed is a startup error, not "no limit".

### Pull requests

A thread follows the GitHub pull requests its session opens. Stored in
`~/.config/claude-threads/pull-requests.yaml` (`PullRequestsStore`, 0600,
override `CLAUDE_THREADS_PULL_REQUESTS_PATH`), apart from `sessions.json`
because a pull request outlives the session record.

| File | Role |
|------|------|
| `src/persistence/pull-requests-store.ts` | Store, including the notices whose 👍 still works. |
| `src/pull-requests/detect.ts` | Recognizes the tool call that opens a pull request and reads the URL from its result. A link Claude merely mentions is not followed. |
| `src/pull-requests/snapshot.ts` | `gh pr view --json` → snapshot, and the pure diff that decides what is news. |
| `src/pull-requests/follower.ts` | `PullRequestFollower` (1-min tick, poll backoff), the posts, and the 👍. |
| `src/operations/commands/pull-requests.ts` | `!pr`. Addressed by thread, so it works while the session is paused. |

Invariants:
- **Only a person starts Claude.** Review text and comments on a public pull
  request can come from anyone, so nothing found there may start or resume a run by
  itself. The 👍 goes in through `sendFollowUp` / `resumePausedSession` as that
  user, past the same gates as a message. Comment bodies are never put in a
  post or a prompt, and names from GitHub go through `names()`.
- No lookups while the session has an open turn: Claude may be pushing.
- State is recorded after the post succeeds, so a failed post is retried.
- `gh` runs under the HOME of the session's pool account, because that is the
  login the session itself used.

### Agent tools (Claude-initiated memory/routines/watches)

Six MCP tools let Claude use the bot's features in-session: `remember_fact`,
`list_memory`, `propose_routine`, `propose_watch`, `list_routines`,
`list_watches`. Execution is bot-side: the MCP child forwards an
`agent_action` request over the decision bridge; `handleAgentAction`
(`src/operations/agent-actions/handler.ts`) applies the authoritative gates
(config, DCM, unattended, session cap) and touches the stores. The env gates
in `src/mcp/agent-features-env.ts` only decide tool registration.

Invariants:
- `propose_*` NEVER writes a store — it posts the existing confirmation card
  (`postRoutineConfirmation`/`postWatchConfirmation`, badged
  `proposedByAgent`) and only the human-👍 flow saves.
- `Session.unattended` (persisted) marks routine/watch-fired sessions; they
  are refused `propose_*` on both sides (self-replication loop).
- `ClaudeCliOptions.agentFeatures` is REQUIRED (like `memory`);
  `buildClaudeOptions` fills it for every start, resume and respawn.
- Memory writes use `source: 'agent'`: visible in `!memory`, may never
  supersede `user` entries, evicted with `distilled` ones.

## Building and testing

```bash
bun install
bun run dev             # from source, watch mode
bun run build           # to dist/
bun run test            # unit tests (about 4,000)
bun run lint && bun run typecheck && bun run knip
bun run test:node-e2e   # the built bot under Node, one session against the Slack mock
bun run test:integration:slack   # integration tests on the Slack mock, no Docker
bun run test:integration         # the same on Mattermost, needs Docker
```

`DEBUG=1 bun start` runs your build with verbose logging, against the config in
`~/.config/claude-threads/config.yaml`.

**The integration tests run the bot with a mock Claude CLI** that speaks the
dialect of the real one (`tests/integration/fixtures/mock-claude/runner.ts`),
written against captures in `tests/integration/fixtures/real-cli-captures/`. In
interactive mode it spawns the real MCP server, so plan approvals and questions
take the production route. Scenarios are JSON in `scenarios/`; `exitAtEnd: true`
differs from the real CLI on purpose.

**`node-e2e` runs what users run: the built bot under Node.** Nearly every other test runs
the code inside bun. It exists because of #569, a listener leak that only Node's
`EventEmitter` has.

### A regression test must fail without the fix

Take the fix out, run the test, and see it fail. Then put the fix back. Test the
function that contains the fix, not a copy of its logic in the test. When that is
hard, change the code so that it can be tested.

```bash
bun test --timeout 15000 --test-name-pattern "your test name"
```

### Shared mocks

`src/test-utils/` has the mock session, MessageManager, platform, `SessionContext`
and MCP API. Pass overrides, or wrap one in a small factory in your test file,
instead of writing another. Unit tests go next to the file they test: CI runs
`bun test src/`, so a unit test under `tests/` never runs there.

`src/test-utils/isolate-state.ts` runs before every test run and points the stores
and `CLAUDE_PATH` away from your own home directory and Claude login.

### Trying a build in Mattermost

https://digilab.overheid.nl/chat/digilab/channels/annes-claude-code-sessies

A running session keeps its permission mode, so start a new one. With
`!permissions interactive`, ask Claude to write a file and answer the prompt.

## Dependencies and versions

### Two lockfiles

CI installs from `bun.lock`, and `bun build` bundles dependencies into `dist/`, so
its versions are what users run. Nothing installs from `package-lock.json`. It is
there because Dependabot does security updates for npm only.

**The trap:** Dependabot rewrites only `package-lock.json`. Without more, a bump goes
green and never reaches CI or users; 1.34.1 shipped with four known advisories that
way. `.github/workflows/dependabot-sync-lockfile.yml` therefore deletes `bun.lock` on
Dependabot's PRs and lets `bun install` rebuild it from `package-lock.json`. A plain
`bun install` does not move a transitive dependency.

The files cannot be identical: npm and bun hoist differently. Only a *direct*
dependency that resolves differently is a problem.

### Node and Bun

The floor is Node 22 and Bun 1.2.21 (`package.json#engines`). Raise it only when a
dependency forces it, and then also change `publish.yml`, the `node-smoke` matrix and
the README, and call it breaking in the CHANGELOG. `publish.yml` builds on the floor,
so an API that only newer Node has breaks the build. Bun is pinned in every workflow
(`BUN_VERSION`); change them together.

### Claude CLI

`src/claude/version-check.ts` checks the version at startup:

| CLI version | Behavior |
|-------------|----------|
| Below `2.0.74` | Error and exit |
| `>=2.0.74 <2.2.0` (latest verified: 2.1.358) | Runs |
| Newer 2.x | Runs with an "⚠️ untested" marker. A new CLI minor must not take every bot down |
| 3.x and up | Error and exit |

Below `CLAUDE_CLI_SECURE_VERSION` the bot runs, with a warning at startup and in
`doctor`: those versions have published advisories of high severity.

`--skip-version-check` bypasses the exits, with an "⚠️ unsupported" marker.

**Updating the verified range:** when a new CLI minor ships, run the manual
e2e (`tests/e2e-real-cli/decision-bridge-e2e.ts`), re-capture the reference
event streams (`tests/e2e-real-cli/capture-events.ts`) and diff them against
`tests/integration/fixtures/real-cli-captures/` for dialect drift, check that
`parseUsageOutput` still reads `claude -p "/usage"`, do a live
smoke, then bump `CLAUDE_CLI_VERIFIED_RANGE` / `CLAUDE_CLI_LATEST_VERIFIED`
in `src/claude/version-check.ts` (and `CLAUDE_CLI_MIN_VERSION` /
`CLAUDE_CLI_SUPPORTED_MAJOR` only when the floor or major actually moves) in
a patch release. The untested warning is the prompt to do this, not a
permanent state.

## Persisted data

People upgrade from any older version, so what an older version stored must keep
working. This holds for everything under `~/.config/claude-threads/` and
`~/.claude-threads/`, `config.yaml` included.

1. Never remove a field, and never rename one without a migration in the store that
   reads it. `session-store.ts` has one, from v1 to v2.
2. Read every field with a default: `sessionNumber: state.sessionNumber ?? 1`.
3. Try it: start a session with the old code, upgrade, and resume it.

Files are `0600` and directories `0700`. Inactive sessions are soft-deleted
and purged 3 days later, thread logs after 30 days (`threadLogs.retentionDays`), and
worktrees without a session after a day. Memory and audit logs stay until someone
deletes them. The cleanup runs every hour.

## Publishing a New Version

**A version bump that lands on `main` publishes itself.** `release.yml` runs the
checks again, tags, makes the GitHub release and publishes to npm.

1. Open a PR that
   - bumps the version: `npm version patch|minor|major --no-git-tag-version` (fixes,
     a feature, a breaking change). That updates `package-lock.json` too;
   - turns `## [Unreleased]` in the CHANGELOG into `## [X.Y.Z] - YYYY-MM-DD`. Entries
     read `**Feature or fix.** Description (#PR)`.
2. Merge it when CI is green.

`release.yml` stops when the current version is already on npm, so running
it again is safe, and forgetting the bump releases nothing. Start it from the Actions
tab if the push did not.

The other route is `gh release create vX.Y.Z --title "vX.Y.Z" --generate-notes`, after
pushing the bump and its tag by hand. That triggers `publish.yml`.

- **Never change the trigger of `publish.yml`** (`release: published`). To automate
  something about a release, change `release.yml`.
- **Nothing from the repository runs in a job that can publish.** In both workflows
  `build` has read access and packs the tarball; `publish` has `id-token: write` and
  only downloads and publishes it. No checkout, install or script there.
- `release.yml` publishes by itself because a release made with `GITHUB_TOKEN` does
  not start another workflow.
- Both use npm [trusted publishing](https://docs.npmjs.com/trusted-publishers/), so
  there is no `NPM_TOKEN`. The publishers are set per workflow file at
  https://www.npmjs.com/package/claude-threads/access: renaming one breaks publishing.
  An E404 from `npm publish` usually means that npm rejected the credentials.

## Debugging

- `[MCP]` lines on stderr come from the MCP server.
- The bot adds the options of a prompt as its own reactions; those are ignored.
- The CLI keeps every conversation in `~/.claude/projects/<path with / as ->/<session id>.jsonl`,
  under the account's `HOME` for a pooled account.
