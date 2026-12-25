---
name: claude-threads
description: Set up or repair claude-threads, the bot that lets a team work with Claude Code in a Slack or Mattermost channel. Use for "set up claude-threads", "regel claude-threads voor me", adding a channel to it, or "the bot does not answer".
---

claude-threads tells you what to do, one step at a time. Follow its reports; do not write its config file or start the bot yourself.

**Set it up.** In the folder where Claude should work, run:

```
npx -y claude-threads@latest setup --json
```

Each report has a `status`. Pass on `next.say` to the person in their own language, wait for their answer, and run `next.then` with it. Run `next.run` yourself. Repeat until `status` is `ready`. If the person already said which channel or folder, add `--channel` (a link is best) or `--dir` to the first command.

**Add a channel.** Run `claude-threads setup --json --add` and follow the reports.

**The bot does not answer.** Run `claude-threads doctor --json`. Every failed check has a `fix`: a command for you, or something to ask the person.

Never ask for a token in the conversation, and do not read `config.yaml` or `setup-tokens.json` in `~/.config/claude-threads`. They hold tokens, and setup collects those itself.
