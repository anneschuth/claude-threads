# Security Policy

## Reporting a Vulnerability

If you discover a security vulnerability, please report it privately:

1. **Do not** open a public issue
2. Email the maintainer or use GitHub's private vulnerability reporting
3. Include steps to reproduce the issue
4. Allow reasonable time for a fix before public disclosure

## Supported Versions

Only the latest version receives security updates.

| Version | Supported |
| ------- | --------- |
| Latest  | Yes       |
| Older   | No        |

---

# Authorization Model

This section documents the authorization and security model for claude-threads.

## Authorization Layers

Claude-threads uses a multi-layer authorization model:

1. **Platform-level** (`allowedUsers` in config)
   - Defines who can start new sessions and use the `!kill` command
   - Checked via `client.isUserAllowed(username)`

2. **Session-level** (`sessionAllowedUsers` per session)
   - Defines who can participate in a specific session
   - Includes the session owner + invited users
   - Checked via `session.sessionAllowedUsers.has(username)`

3. **Role-based** (session owner vs. invited users)
   - Some actions require session ownership (owner or globally allowed)
   - Enforced via `requireSessionOwner()` in commands

The code compares usernames, but a username can move to another account. So the bot
remembers which account is behind each name with rights (`src/platform/user-identity.ts`,
stored in `user-ids.yaml`), and the platform clients report every account under the name
its rights are under. An account that took over someone else's name is known as
`name#<account id>`, which matches nothing.

- The account is recorded the first time the bot sees it: at startup for the names in
  `allowedUsers`. A name that no account has yet goes to the first one that takes it.
- To hand a name over to a new account on purpose, remove its line from `user-ids.yaml`
  and restart the bot.

## Authorization Matrix

| Action                     | Session Owner | Invited User | Global Allowed | Unauthorized    |
|----------------------------|---------------|--------------|----------------|-----------------|
| Start new session          | N/A           | N/A          | Yes            | No              |
| Send message to session    | Yes           | Yes          | Yes            | Needs approval  |
| Resume paused session      | Yes           | Yes          | Yes            | No              |
| `!cd` change directory     | Yes           | No           | Yes            | No              |
| `!invite` user             | Yes           | No           | Yes            | No              |
| `!kick` user               | Yes           | No           | Yes            | No              |
| `!permissions` interactive | Yes           | No           | Yes            | No              |
| `!worktree` management     | Yes           | No           | Yes            | No              |
| `!update` force/defer      | Yes           | No           | Yes            | No              |
| `!plugin` install/uninstall | Yes          | No           | Yes            | No              |
| `!worktree list`, `!update` status | Yes   | Yes          | Yes            | No              |
| `!remember` channel note   | Yes           | No           | Yes            | No              |
| `!bug` report: send it out | Yes           | No           | Yes            | No              |
| Update prompt (reaction)   | No            | No           | Yes            | No              |
| `!kill` emergency shutdown | N/A           | N/A          | Yes            | No              |
| Answer question (reaction) | Yes           | Yes          | Yes            | No              |
| Approve plan (reaction)    | Yes           | Yes          | Yes            | No              |
| Cancel session (reaction)  | Yes           | Yes          | Yes            | No              |
| Interrupt session (reaction)| Yes          | Yes          | Yes            | No              |
| Toggle task list           | Yes           | Yes          | Yes            | No              |

## Key Security Files

### Entry Points

- **`src/message-handler.ts`** - Entry point for all messages
  - `!kill` requires `client.isUserAllowed()`
  - Commands require `session.isUserAllowedInSession()`
  - Unauthorized users get the message approval flow

### Session Management

- **`src/session/reaction-router.ts`** - Reaction authorization (primary gate)
  - **All reactions are validated here** before reaching MessageManager/executors
  - Both `sessionAllowedUsers` and `platform.isUserAllowed()` checked
  - Unauthorized reactions are silently dropped

### Command Handlers

- **`src/operations/commands/handler.ts`** - Command authorization
  - `requireSessionOwner()` function enforces ownership for sensitive commands
  - Applied to: `changeDirectory()`, `inviteUser()`, `kickUser()`, `enableInteractivePermissions()`, plugin install and uninstall

### Executors

- **`src/operations/executors/message-approval.ts`** - Handles unauthorized message approval
  - Validates user before allowing message to be sent

## Message Approval Flow

When an unauthorized user sends a message to an active session:

1. Message is intercepted before reaching Claude CLI
2. Approval request posted with reaction options: Allow once / Invite / Deny
3. Session owner or allowed user must react to approve
4. Only after approval is the message forwarded to Claude

## Permission System (MCP)

The Claude CLI permission system works via MCP (Model Context Protocol):

1. MCP server spawned per session with platform credentials
2. When Claude needs permission (file write, etc.), MCP server posts to chat
3. Users react to approve/deny
4. MCP server validates reacting user is in allowed list
5. Permission response returned to Claude CLI

## Text From Others

Text from people outside `allowedUsers` reaches Claude in several ways: an invited
guest's message, an approved message, earlier messages in a thread, a message that
matches a watch, the name of an attachment, a transcript. The Claude CLI attaches the file behind an `@path` in its input
without asking, so all of that text goes through `src/utils/untrusted-text.ts`.
Anything new that puts such text in a prompt has to do the same.

Other limits that follow from this:

- One-shot model calls (`src/claude/quick-query.ts`) run without tools or attachments.
- Only messages of people who may use the session are used to learn channel memory.
- A post made through a Mattermost webhook has the author `webhook:<creator>`, never the
  creator's own name.
- With interactive permissions, Claude may only `!cd` within the session's own directories.
- `send_file` refuses well-known credential files in the home directory.
- `update_own_post` only edits posts in the session's own thread, and never a post that
  asks for a reaction.

## Security Principles

1. **Defense in Depth** - Multiple authorization checks at different layers
2. **Principle of Least Privilege** - Invited users have fewer permissions than owners
3. **Fail Closed** - Unknown users are rejected by default
4. **Audit Trail** - All authorization decisions are logged
