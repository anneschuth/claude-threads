# Real Claude CLI reference captures

Verbatim stream-json event streams recorded from the **real** Claude CLI
(see the re-capture sections below; each file's `_meta` line records its exact version), one
JSONL file per flow. Each file starts with a `_meta` line
recording the CLI version, argv, and the prompts that drove the flow.

**Dialect drift found in the 2.1.251 re-capture** (vs 2.1.225–2.1.226), all
verified benign for the bot:

- New top-level `autocompact_state` event (context-window/threshold info) —
  hits the transformer's default case, ignored.
- New `system` subtype `task_summary` (a short label for the turn) — falls
  through the events handler's explicit subtype checks, ignored.
- The post-compact `user` events echoing the continuation summary and
  `<local-command-stdout>Compacted</local-command-stdout>` are no longer
  emitted; the bot never consumed them (compaction posts ride
  `system/status` + `compact_boundary`, unchanged).

The mock does not emit the two new shapes — they are optional noise the bot
ignores, and the mock's job is the surface the bot *consumes*.

Note for re-capturing on a root sandbox: the CLI refuses
`--dangerously-skip-permissions` as root; run the capture with
`IS_SANDBOX=1` in the environment.

These captures are the **ground truth** for the integration mock CLI
(`../mock-claude/runner.ts`): every event shape the mock emits was written
against them. When the mock and a capture disagree, the capture wins — fix
the mock.

## Re-captured against 2.1.358 (2026-12-24)

Every flow here except `compact-failed` was recorded fresh against 2.1.358.

**No event shape the bot reads moved**, and every flow ends with the same
result subtype and `terminal_reason`. `/compact` is followed again by two
`user` events with plain-string content (the summary and the "Compacted"
stdout); `transformUser` skips string content. The rest is new fields without
a reader in `src/`: `written_at` on most events; `sandbox_enabled`,
`served_by_anthropic` and two `ultrathink_*` flags on `system/init`;
`credential_expires_at` and sometimes `tool_calls` on `result`; `usageScopes`
in `rate_limit_info`; `accepts_messages`, `wakes_on_message` and
`report_message_uuids` on the `system/task_*` events. `rate_limit_info` has no
`five_hour` window here because the recording account reported none, on
2.1.314 as well.

The change that did matter is not in these files: the text of `/usage` gained
a "day 3 of 7" segment, which `parseUsageOutput` rejected. Run
`claude -p "/usage" --output-format json` through that parser on every new CLI.

`scrub-capture.ts` now blanks the login expiry and the ids in `usageScopes`.
One tool name that came from the recording session was removed from
`system/init` by hand.

## Re-captured against 2.1.314 (2026-10-30)

Every flow here except `compact-failed` was recorded fresh against 2.1.314.

**Nothing the bot reads moved.** No event type appeared or disappeared, no
field was removed, and the content blocks and tool names are identical. The
only change is new fields that have no reader in `src/`: `system/init` gained
`original_cwd`, `additional_directories`, `per_turn_effort_active` and
`view_mode`; `assistant` gained `thinking_duration_ms` and `thinking_display`;
`user` gained `agent_id`; `result` gained `safety_stops` and
`model_usage_since_last_result`; the `system/task_*` events gained `run_id`.

The harness now rewrites the recorder's home directory to `/home/user`, because
the CLI reports absolute paths (memory directory, plan files) and these files
are published. The recordings were scrubbed the same way.

## Re-captured against 2.1.276 (2026-09-18)

Every flow here except `compact-failed` was recorded fresh against 2.1.276,
with the harness no longer loading the recorder's settings files, so the
diff against the previous files is dialect and nothing else.

**No event type the bot consumes changed, and no new type appeared.** Five
types the old files carried are simply gone from the stream — `active_goal`,
`autocompact_state`, `system/commands_changed`, `system/post_turn_summary`
and `system/task_summary` — and `grep` finds no reader for any of them in
`src/`. The mock still emits `active_goal` and `post_turn_summary` in
`persistent-session.json`, which stays deliberate: it pins that the bot
tolerates telemetry noise a stream may carry.

Field-level movement inside the shared types, none of it read by the bot:
`system/init` traded `startup_timing` for `memory_paths`; `result` traded
`time_origin_ms`, `time_to_request_from_spawn_ms` and `warm_spare_claimed`
for `first_content_frame_ms`, `local_command` and `result_index`; `assistant`
gained `wire_tool_inputs`; `user` gained `isReplay` and `isSynthetic`.

**`compact-failed.jsonl` is deliberately still the 2.1.251 recording.** Its
flow — an immediate `/compact` on a fresh session — no longer fails on
2.1.276: the compact succeeds, reporting `compact_result: "success"` and a
real `compact_boundary` (20953 → 1285 tokens), so a fresh recording would
capture a success under a name that promises a failure. The failure shape is
not dead code: `handleCompactionFailed` reads `compact_error`, two unit tests
in `src/operations/events/handler.test.ts` cover it, and the mock's
`compaction-failed.json` is derived from this very file. Keeping the old
recording keeps that chain honest. If someone finds a way to provoke a real
compact failure on a current CLI, re-record it and drop this paragraph.

## Re-verified against 2.1.263 (2026-09-06)

All flows were re-captured with 2.1.263 on a developer machine and compared
structurally against the files here: event type and subtype sequence,
content-block types, tool names, top-level keys. Every shape the bot consumes
held: the bridge round trips ("User has approved your plan", "Your questions
have been answered"), the deny shapes, `compact_boundary` with
`compact_metadata` after a successful compact and its absence after a failed
one, `error_max_turns`, `aborted_streaming` on SIGINT, TaskCreate ids
resolving through the result text, and `parent_tool_use_id` on subagent
sidechain events. The manual decision-bridge e2e passed on the same version.

The files were deliberately not replaced. The differences that did show up
are environmental, not dialect. The same three flows captured with 2.1.251
and 2.1.263 on that machine were identical to each other, and both differed
from the committed files in ways that follow from the recording environment:
`thinking` blocks and `system/thinking_tokens` come and go with the account's
thinking setting; `active_goal`, `post_turn_summary`, `commands_changed`,
`task_summary` and `autocompact_state` are noise the bot ignores; `system/init`
lists every claude.ai connector the recording account has attached, which does
not belong in a public fixture. `startup_timing` left `system/init` and
`memory_paths` arrived; `result` traded `time_origin_ms`,
`time_to_request_from_spawn_ms` and `warm_spare_claimed` for
`first_content_frame_ms`. The bot reads none of those keys.

Two things to know before the next re-capture:

- Tool schemas are deferred. `ToolSearch` is in the tool list and `Agent`,
  `ExitPlanMode` and `AskUserQuestion` are not, so a prompt has to name the
  tool precisely. The subagent flow now says "Agent tool"; the old "Task tool"
  wording sent haiku to `TaskCreate` and produced a capture without a subagent.
- Record on an account without claude.ai connectors, or expect their tool
  names in `system/init`.
- The harness passes `--setting-sources ''` so no settings file is read. A
  hook in the recorder's own `~/.claude/settings.json` would otherwise add a
  `system/hook_started` + `system/hook_response` pair to every flow, which is
  a property of that machine and not of the CLI. Do not drop this flag; an
  empty `CLAUDE_CONFIG_DIR` is not a substitute, because it also loses
  `rate_limit_event` (credentials live in the OS keychain, so an empty dir is
  not a logged-in profile), and `--settings '{"hooks":{}}'` does not work
  either — hooks merge with the user-level ones rather than replacing them.

## Flows

| Capture | What it proves |
|---------|----------------|
| `simple-text-multi-turn` | The CLI emits a `result` per turn and **stays alive** for the next user message; `system/init` re-emitted per turn |
| `tool-use-write` | Tool results arrive as `tool_result` blocks inside `user` events (never as top-level `tool_result` events) |
| `tool-use-error` | `is_error: true` tool_result shape |
| `tasks` | Task tracking is TaskCreate/TaskUpdate (never TodoWrite); a task's id resolves only through the "Task #N created successfully" result text |
| `plan-approval-bridge` | ExitPlanMode blocks on the MCP permission prompt; approval arrives as the "User has approved your plan" tool result plus a `system/status` mode-transition event |
| `plan-denied-bridge` | The denial shape for a rejected plan |
| `question-bridge` | AskUserQuestion blocks on the permission prompt; answers ride back via `updatedInput` and surface as "Your questions have been answered: …" |
| `permission-write-denied` | The **deny** shape of an ordinary Write gated through the MCP permission prompt (ordinary tools don't ride the bridge; without a platform the server denies). The approve path's tool_result shape is covered by `tool-use-write` and exercised end-to-end by the integration suite |
| `plan-bypass` / `question-bypass` | Under `--dangerously-skip-permissions` the CLI does not expose ExitPlanMode or AskUserQuestion **at all** |
| `subagent` | Task-tool sidechain events carry `parent_tool_use_id` |
| `compact` | Manual `/compact`: `system/status` `"compacting"` → `compact_result: "success"` → `system/compact_boundary` with `compact_metadata` (pre/post tokens) |
| `compact-failed` | A **failed** compact emits no boundary — only `compact_result: "failed"` + `compact_error` ("Not enough messages to compact.") |
| `error-max-turns` | `subtype: error_max_turns`, `terminal_reason: max_turns` result shape |
| `interrupt` | SIGINT mid-turn: in-flight tools get rejected tool_results, then an `error_during_execution` result with `terminal_reason: aborted_streaming`, then the process **exits**. The bot sends a `control_request` interrupt instead: same events after a `control_response`, but the process stays alive |
| `resume-seed` / `resume` | `--session-id` / `--resume` round trip: the resumed process recalls prior context |

## Re-capturing

When a new CLI version ships (or a shape looks stale):

```bash
bun run build   # bridge flows run the real dist/mcp/mcp-server.js
bun tests/e2e-real-cli/capture-events.ts            # all flows
bun tests/e2e-real-cli/capture-events.ts tasks      # one flow
```

Manual tool — needs live Claude credentials and spends tokens; never run in
CI. Diff the fresh captures against these, update the mock for any shape
change, and commit both together.
