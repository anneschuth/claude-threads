# claude-threads Setup Guide

Once this is done, your team can work on code with Claude in a Slack or Mattermost channel. Run `claude-threads` and a wizard asks for your chat details. Creating the bot account is the most work, and this guide walks you through it for each platform.

## Table of Contents

1. [Quickstart](#quickstart) - The whole path at a glance
2. [Commands for setup](#commands-for-setup) - The wizard, the agent route, doctor and the service
3. [Mattermost Setup](#mattermost-setup) - Create bot account and get credentials
4. [Slack Setup](#slack-setup) - Create Slack app with Socket Mode
5. [Running the Onboarding](#running-the-onboarding) - Interactive wizard walkthrough
6. [Troubleshooting](#troubleshooting) - Common issues and solutions

---

## Quickstart

The whole path, for either platform:

1. **Install**: `bun install -g claude-threads` (or `npm install -g claude-threads`)
2. **Create a bot account** in your workspace: [Mattermost](#mattermost-setup) or [Slack](#slack-setup)
3. **Run the wizard**: `cd /your/project && claude-threads` - it asks for the bot credentials and tests them
4. **Mention the bot** in the configured channel: `@claude-code fix the failing test in ci.yml`
5. **Follow the thread**: everyone in the channel sees what Claude does, and you answer its permission requests with a 👍

You need **Bun 1.2.21+** or **Node 22+**, and **Claude Code**, signed in (check with `claude --version`).

---

## Commands for setup

| Command | What it does |
|---------|--------------|
| `claude-threads setup` | The setup wizard, in a terminal |
| `claude-threads setup --json` | The same for an agent. Does what it can, then reports one next step. Run it again after each step until `status` is `ready`. `--add` adds a channel to an existing setup. |
| `claude-threads setup tokens` | Enter the bot's tokens in your own terminal, hidden. For a server without a browser. |
| `claude-threads doctor` | Checks Claude Code, the tokens, the channel, the running bot and the last answer, with a fix for each problem |
| `claude-threads service install` | Starts the bot now and with your computer (macOS and Linux). `uninstall` removes it, `status` shows it. |

`setup --json` never prints a token and does not accept one as an argument. It lists only you under `allowedUsers` and sets `permissionMode: auto`. Opening the channel to everyone or choosing `bypass` stays a manual change in `config.yaml`.

For Slack, `setup --json` makes the app with Slack's own CLI. That route is tested against a copy of Slack, not yet in a real workspace. If it gets stuck, `claude-threads setup` in a terminal takes you through it by hand.

The service gets the `PATH` of the shell that installed it, but no API keys from that shell, so sign in with `claude auth login` first. Install it again after you move Node or Claude Code. On macOS the log is `~/.claude-threads/logs/bot.log`; on Linux, use `journalctl --user -u claude-threads`.

---

## Mattermost Setup

### Step 1: Create a Bot Account

1. **Navigate to Integrations**:
   - Go to your Mattermost workspace
   - Click **Main Menu** (≡) → **Integrations** → **Bot Accounts**
   - Click **Add Bot Account**

2. **Configure the Bot**:
   - **Username**: Choose a username (e.g., `claude-code`, `claude-bot`)
   - **Display Name**: Choose a display name (e.g., "Claude Code Assistant")
   - **Description**: Optional description
   - **Bot Icon**: Optional. You can use the claude-threads logo, [`website/assets/avatar.png`](https://github.com/anneschuth/claude-threads/blob/main/website/assets/avatar.png)
   - **Role**: Select **Member** (bot doesn't need admin privileges)
   - **Post:All**: ✅ Enable (bot needs to post messages)
   - **Post:Channels**: ✅ Enable (bot needs to post in channels)
   - Click **Create Bot Account**

3. **Save the Token**:
   - After creation, Mattermost will show you a **Bot Token** (starts with a long alphanumeric string)
   - **⚠️ Copy this token immediately** - you won't see it again!
   - Keep it secure - treat it like a password

### Step 2: Get Channel ID

1. **Open the channel** where you want claude-threads to operate
2. Click the **channel name** at the top
3. Select **View Info**
4. The URL will change to something like:
   ```
   https://chat.example.com/yourteam/channels/abcdefghijklmnopqrstuvwxyz
                                               ^^^^^^^^^^^^^^^^^^^^^^^^^
                                               This is your Channel ID
   ```
5. **Copy the Channel ID** (the last part of the URL after `/channels/`)

### Step 3: Get Server URL

Your server URL is the base URL of your Mattermost instance, for example:
- `https://chat.example.com`
- `https://mattermost.company.com`

**Note**: Do NOT include the team name or channel path - just the base URL.

### Step 4: Required Information Summary

You'll need these during onboarding:

| Field | Example | Where to Find |
|-------|---------|---------------|
| **Server URL** | `https://chat.example.com` | Your Mattermost instance URL |
| **Bot Token** | `ab12cd34ef56...` | Created in Step 1 |
| **Channel ID** | `abc123xyz456...` | Found in Step 2 |
| **Bot Name** | `claude-code` | The username you chose in Step 1 |

### Optional: User Allowlist

If you want to restrict who can use the bot, prepare a comma-separated list of Mattermost usernames:
- Example: `alice,bob,charlie`
- Leave empty to allow everyone in the channel

---

## Slack Setup

### Quick Setup with App Manifest (Recommended)

**Fastest way**: Use the pre-configured app manifest to set up everything automatically.

1. **Go to** https://api.slack.com/apps
2. Click **Create New App**
3. Select **From an app manifest**
4. Choose your workspace
5. **Paste the manifest** from `docs/slack-app-manifest.yaml`:
   - View it here: https://github.com/anneschuth/claude-threads/blob/main/docs/slack-app-manifest.yaml
   - Or copy from your local installation: `~/.bun/install/global/node_modules/claude-threads/docs/slack-app-manifest.yaml`
6. Click **Create**
7. **Skip to Step 2** below (Socket Mode will already be configured)

### Manual Setup (Alternative)

If you prefer to configure manually, follow these steps:

#### Step 1: Create a Slack App

1. **Go to** https://api.slack.com/apps
2. Click **Create New App**
3. Select **From scratch**
4. **App Name**: Choose a name (e.g., "Claude Code Bot")
5. **Workspace**: Select your workspace
6. Click **Create App**

#### Step 2: Enable Socket Mode

Socket Mode allows real-time communication without exposing a public URL.

1. In your app settings, go to **Settings** → **Socket Mode** (left sidebar)
2. Toggle **Enable Socket Mode** to ON
3. Click **Generate an app-level token**:
   - **Token Name**: `websocket-token` (or any name you prefer)
   - **Scopes**: Select `connections:write`
   - Click **Generate**
4. **⚠️ Copy the App-Level Token** (starts with `xapp-`)
   - You won't see this again!

#### Step 3: Configure OAuth Scopes

1. Go to **Features** → **OAuth & Permissions** (left sidebar)
2. Scroll to **Scopes** → **Bot Token Scopes**
3. Click **Add an OAuth Scope** and add these scopes:

   **Required scopes:**
   - `channels:history` - Read messages from public channels
   - `channels:join` - Join a public channel (used by `claude-threads setup`)
   - `channels:read` - View basic channel information
   - `chat:write` - Send messages
   - `files:read` - Access file content
   - `groups:history` - Read messages from private channels
   - `groups:read` - View basic private channel information
   - `pins:read` - Find the channel's sticky message
   - `pins:write` - Pin the task list and sticky message
   - `reactions:read` - View emoji reactions
   - `reactions:write` - Add/remove emoji reactions
   - `users:read` - View users in the workspace

#### Step 4: Install App to Workspace

1. Scroll to the top of **OAuth & Permissions** page
2. Click **Install to Workspace**
3. Review permissions and click **Allow**
4. **⚠️ Copy the Bot User OAuth Token** (starts with `xoxb-`)
   - This will be shown after installation
   - You can also find it later under **OAuth & Permissions** → **Bot User OAuth Token**

#### Step 5: Subscribe to Events

1. Go to **Features** → **Event Subscriptions** (left sidebar)
2. Toggle **Enable Events** to ON
3. Scroll to **Subscribe to bot events**
4. Click **Add Bot User Event** and add:
   - `message.channels` - Listen to messages in public channels
   - `message.groups` - Listen to messages in private channels
   - `reaction_added` - Listen to emoji reactions being added
   - `reaction_removed` - Listen to emoji reactions being removed
5. Click **Save Changes**

### Finishing Steps (All Setup Methods)

#### Set the App Icon (Optional)

Under **Basic Information** → **Display Information**, upload an app icon. [`website/assets/avatar.png`](https://github.com/anneschuth/claude-threads/blob/main/website/assets/avatar.png) is the claude-threads logo at the size Slack asks for.

#### Get Channel ID

1. **Open Slack** in your browser or desktop app
2. **Right-click** the channel where you want the bot to operate
3. Select **View channel details**
4. Scroll to the bottom
5. **Copy the Channel ID** (starts with `C`, e.g., `C0123456789`)

   **Alternative method:**
   - In the channel, click the **channel name** at the top
   - The URL will show the channel ID:
     ```
     https://app.slack.com/client/T123ABC/C0123456789
                                          ^^^^^^^^^^^
                                          Channel ID
     ```

#### Invite Bot to Channel

1. In Slack, go to the channel where you want the bot
2. Type `/invite @your-bot-name` (use the display name you chose)
3. Press Enter
4. The bot should join the channel

### Required Information Summary

You'll need these during onboarding:

| Field | Example | Where to Find |
|-------|---------|---------------|
| **Bot User OAuth Token** | `xoxb-123-456-...` | Step 4 (OAuth & Permissions) |
| **App-Level Token** | `xapp-1-A0123-...` | Step 2 (Socket Mode) |
| **Channel ID** | `C0123456789` | Step 6 |
| **Bot Name** | `claude` | Your app's display name |

### Optional: User Allowlist

If you want to restrict who can use the bot, prepare a comma-separated list of Slack **usernames** (not display names):
- Example: `alice.smith,bob.jones,charlie.brown`
- To find a username: Click a user's profile → More → Copy member ID → Username is shown
- Leave empty to allow everyone in the channel

---

## Running the Onboarding

### First Time Setup

**Just run the tool - it will guide you:**

```bash
# Install
bun install -g claude-threads

# Run the wizard
cd /your/project
claude-threads
```

**The wizard will:**
- ✅ Walk you through global settings (working directory, Chrome, git)
- ✅ Show you platform checklists (what you need before adding a platform)
- ✅ Guide you through adding Mattermost and/or Slack platforms
- ✅ Validate credentials in real-time and test permissions
- ✅ Show a configuration summary before saving

**When prompted for platform credentials:**
- Use the [Mattermost Setup](#mattermost-setup) or [Slack Setup](#slack-setup) sections above to create your bot
- The wizard will wait while you gather the required information
- Come back and enter the credentials when ready

**Multiple platforms:**
- You can connect to multiple Mattermost/Slack instances
- Each platform gets a unique ID (e.g., `mattermost-main`, `slack-eng`)
- Add platforms one at a time, or add more later with `--setup`

### Reconfiguring

To modify your configuration:

```bash
claude-threads --setup
```

This will reload your existing config and let you update settings.

### A note on the account the bot runs under

Sessions use the MCP servers and plugins of the account the bot runs under, which is the point of running it on your own machine. The one exception is that account's claude.ai connectors (Gmail, Google Drive, Calendar, ...): those are disabled per session, so running the bot from your own laptop with your own login does not give the channel your mailbox. If you do want a platform's sessions to use them, set `claudeAiConnectors: true` on that platform, and keep in mind that everyone on its `allowedUsers` then gets them. See [MCP servers and claude.ai connectors](docs/CONFIGURATION.md#mcp-servers-and-claudeai-connectors-claudeaiconnectors-mcpservers-strictmcpconfig).

### Manual Configuration (Advanced)

> **⚠️ Not recommended for first-time setup!**
>
> The interactive wizard (`claude-threads`) is the recommended way to configure claude-threads because it:
> - Validates your credentials in real-time
> - Provides helpful error messages and troubleshooting
> - Ensures correct YAML format
> - Tests bot permissions and channel access
>
> **Only edit manually if you:**
> - Need to quickly update a token or setting
> - Are an experienced user comfortable with YAML
> - Have already run the wizard at least once

If you still want to manually edit the config:

```bash
# Config is stored at:
~/.config/claude-threads/config.yaml

# Edit with your favorite editor:
nano ~/.config/claude-threads/config.yaml

# Then restart claude-threads to apply changes
```

**Reference config.yaml:**

```yaml
version: 2
workingDir: /home/user/projects
chrome: false
worktreeMode: prompt

platforms:
  # Mattermost
  - id: mattermost-main
    type: mattermost
    displayName: Main Team
    url: https://chat.example.com
    token: your-mattermost-token
    channelId: abc123xyz456
    botName: claude-code
    allowedUsers: []  # empty = allow everyone
    skipPermissions: false

  # Slack
  - id: slack-eng
    type: slack
    displayName: Engineering Team
    botToken: xoxb-your-bot-token
    appToken: xapp-your-app-token
    channelId: C0123456789
    botName: claude
    allowedUsers: []  # empty = allow everyone
    skipPermissions: false
```

---

## Troubleshooting

### Mattermost Issues

#### "Invalid token" or "401 Unauthorized"
- **Check** that you copied the full token from the Bot Account creation page
- **Verify** the token is for the correct Mattermost instance
- **Try** creating a new bot account and token

#### "Cannot find channel" or "403 Forbidden"
- **Add the bot to the channel**: Type `@botname` in the channel to invite it
- **Check** the Channel ID is correct (from View Info)
- **Verify** the bot has "Post:All" and "Post:Channels" permissions

#### Bot doesn't respond to messages
- **Check** the bot name matches what you're @mentioning
- **Verify** the bot is a member of the channel
- **Look at** claude-threads logs for errors (`DEBUG=1 claude-threads`)

### Slack Issues

#### "invalid_auth" or "token_revoked"
- **Regenerate tokens**: Go to your app settings and reinstall the app
- **Check** you're using the Bot User OAuth Token (not User OAuth Token)
- **Verify** Socket Mode is enabled with a valid App-Level Token

#### "channel_not_found"
- **Invite the bot** to the channel: `/invite @your-bot-name`
- **Check** the Channel ID is correct (should start with `C`)
- **Verify** the bot has `channels:read` and `channels:history` scopes

#### Bot doesn't respond to messages
- **Check** Event Subscriptions are enabled with `message.channels`, and `message.groups` for a private channel
- **Verify** Socket Mode is enabled (required for receiving events)
- **Invite the bot** to the channel if not already a member
- **Look at** claude-threads logs (`DEBUG=1 claude-threads`)

#### "missing_scope" errors
- **Review** OAuth scopes in Step 3 above
- **Reinstall** the app after adding missing scopes
- **Required scopes**: `channels:history`, `channels:read`, `chat:write`, `files:read`, `groups:history`, `groups:read`, `pins:read`, `pins:write`, `reactions:read`, `reactions:write`, `users:read`

### General Issues

#### "Claude CLI not found"
- **Install** Claude Code CLI: `npm install -g @anthropic-ai/claude-code@2.1.358`
- **Verify** it's in PATH: `which claude`
- **Set** custom path if needed: `CLAUDE_PATH=/path/to/claude claude-threads`

#### "Incompatible Claude CLI version" / "⚠️ untested"
- **Check** your version: `claude --version`
- The bot only refuses to start when the CLI is **too old** (below 2.0.74) or a **new major** (3.x+). A newer 2.x than the verified range runs normally with an "⚠️ untested" warning at startup and next to the version in the channel — install the latest verified version to clear it.
- **Install** the latest verified version: `npm install -g @anthropic-ai/claude-code@2.1.358`
- **Skip check** (not recommended): `claude-threads --skip-version-check`

#### Can't find config file
- **Default location**: `~/.config/claude-threads/config.yaml`
- **Create directory**: `mkdir -p ~/.config/claude-threads`
- **Run onboarding**: `claude-threads` will create the config

#### Bot works but permissions don't prompt
- **Check** `permissionMode` is `default` in config (the legacy `skipPermissions: false` maps to the same thing)
- **Restart** claude-threads after changing config
- **Try** `!permissions default` in a running session

### Getting Help

If you're still stuck:

1. **Check logs**: Run with `DEBUG=1 claude-threads` for verbose output
2. **Review the README**: See `CLAUDE.md` for architecture details
3. **Check the issues**: https://github.com/anneschuth/claude-threads/issues
4. **Open an issue**: Include:
   - Platform (Mattermost/Slack)
   - Error messages from logs
   - Steps to reproduce
   - Your config (with tokens redacted!)

---

## Next Steps

Once configured, test your bot:

1. **Start claude-threads**:
   ```bash
   claude-threads
   ```

2. **In your chat platform**, @mention the bot:
   ```
   @botname write "hello world" to test.txt
   ```

3. **Watch** the bot create a thread and stream Claude's response

4. **Explore** commands:
   - `!help` - Show available commands
   - `!permissions default` - Enable permission prompts
   - `!cd /path` - Change working directory
   - `!stop` - End the session

Happy coding with Claude! 🚀

---

_claude-threads is maintained by [Axolotl Systems](https://axolotl.systems). If it makes your team faster, consider [sponsoring the project](https://github.com/sponsors/axolotl-systems)._
