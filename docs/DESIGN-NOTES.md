# Design notes

Why some features work the way they do. What they do and how to configure them is
in [CONFIGURATION.md](CONFIGURATION.md). The notes come from the specifications these
features were built from; the full texts are in the git history.

## Turn marker

*`turnMarker`, `src/operations/message-manager.ts`, `src/operations/turn-waiting.ts` (#528, #547, #660)*

An integration that reads the channel cannot tell when an answer is complete: the bot
streams by editing one post, so "the text stopped changing" is a guess that is late, and
wrong while a tool runs. The bot knows, so it marks the turn's last reply post.

- **The marker is its own write after the final flush.** Splits, reused task posts, empty
  flushes and failed writes all move "the final write", and a marker on the wrong post is
  worse than one extra API call per turn.
- **Every flush is tracked** (`runTrackedFlush`), and the next one waits for it. Events are
  not awaited, so two flushes could otherwise write the same post at once and finish in
  reverse order. The marker would then sit on a post that a later write replaces.
- **`metadata` on Mattermost is a startup error**, because marking nothing without saying so
  is worse. An emoji with another mode is ignored: a commented-out mode leaves one behind.
- **The payload is a published contract** with a version `v`. Code outside this repository
  reads it.

### `turn` is not durable, `session` is

`turn` counts the turns that one `MessageManager` completed. It is not stored, so a resumed
session starts at 1 again and repeats `{session, turn}` pairs. A respawn (`!cd`, a worktree,
`!permissions`) does not restart it: that is the same conversation. A turn without a reply
post counts too, so a gap means a missed turn only to a reader that watched without a break.
Dedupe by post id.

### Waiting turns

- **The end of a wait is an event of its own.** Slack keeps a message's metadata when an
  update leaves it out, so the edit that shows the outcome does not clear the marker. A
  cleared marker would also hide what the outcome was.
- **The MCP server reports permission prompts over the decision bridge** (`prompt_opened`,
  `prompt_closed`), in every marker mode. The idle check needs it as well, to tell a turn that
  waits for a permission from a CLI that hangs. `prompt_closed` waits until the open is
  acknowledged, because each line has its own connection.
- **The marker is written after the prompt is posted, not with it.** A payload that Slack
  rejects would otherwise take the prompt down.

| What ends the wait | Marker |
|---|---|
| A reaction, `!approve`, a permission timeout | `turn_resumed` with the outcome |
| Claude restarts, or the session pauses | Permission prompts become `cancelled`. A plan or question keeps waiting, because it can still be answered |
| The session ends for good | Everything still open becomes `cancelled` |
| The bot is killed | Nothing can be written. `expires_at` limits a permission prompt; a plan or question comes back with the session |

## Tool activity

*`toolActivity`, `toolDetails`, `src/operations/executors/tool-activity.ts`, `src/operations/tool-details/` (#505, #534)*

`summary` replaces the stream of tool lines with one line at the top of the turn's post.

- **The line belongs to one post of the turn**: the post that was being written when the first
  tool started. It does not move when the text continues in a next post, so there is never a
  stale line in one post and a fresh one in another. The content executor renders it as a
  `header`, apart from the pending text.
- **`turn_end` is an operation of its own**, sent before the final flush, so the last version of
  the line goes out in the same edit as the last text.
- **Details are written by a second `ContentExecutor`**, which already streams, splits and
  limits its rate. It does not get the task-list callbacks, and its posts never count as the
  session's latest reply.
- **In a thread session the details are held until the turn ends.** Slack has no nested threads,
  so they are posted in the same thread, and halfway through a turn they would end up above
  text that is still to come.
- **A respawn ends the turn's bookkeeping** (`MessageManager.clearTurnState()`): the counter
  *and* the post that carries the line. With only the first, the next turn edits the abandoned
  post.
- **The line names the tool that started last.** With the stream hidden it is the only sign of
  life.
- **A retry works from the text that was attempted**, not from the text that was confirmed. A
  lost response does not mean that the update failed.

## Audio transcription

*`transcription`, `src/transcription/`, `src/operations/streaming/handler.ts` (#519)*

- **One provider per deployment, an opt-out per platform.** The key belongs to the deployment.
  Whether a channel's audio may leave the machine belongs to the channel. A value for that
  opt-out that cannot be read counts as "no".
- **The transcript is posted in the thread.** It is the step most likely to be wrong, and this
  way people see it before Claude acts on it.
- **A failure is a warning.** The message still goes to Claude, with the audio file.
- **The file extension counts when the platform reports a generic type.** `webm` is on that list,
  because Slack's own clips are `voice.webm`. A video that gets through that way has its
  soundtrack transcribed, which does no harm.
- **Message content is built once.** Building downloads and transcribes the attachments, so the
  start of a session passes the raw prompt and files on, and the context prompt keeps the files
  until someone answers it (`takeContextPromptFiles`).
- **The transcript is framed like the file list, not as untrusted text.** It is the sender's own
  message.

## Posts through the Slack app's own user token

*`isBotAuthored` in `src/platform/slack/client.ts` (#526)*

An integration that speaks for a person posts with a user token of this app. Slack delivers
that post with the person as `user`, and with the app's `bot_id` as well. The bot treats it as
the person's message.

A message is the bot's own when its `user` is the bot, or when it has a `bot_id` and is not from
this app, in this workspace, with a `user`.

- **The check is on `app_id`.** The `bot_id` on such a post differs per authorization.
- **The workspace must match too.** With Slack Connect the same app can be installed on both sides
  of a shared channel, and two bots answering each other is the loop this must never open.
- **There is no setting for it.** The app id comes with the socket connection. Until it is known,
  every post with a `bot_id` is ignored.
