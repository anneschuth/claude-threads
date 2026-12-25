/**
 * Acceptance test for `claude-threads setup --json`: a fresh, real Claude
 * Code is asked to set up claude-threads, with a fake Slack and a scripted
 * person who answers its questions. Counts how often it reaches an answering
 * bot, how many times it had to ask, and whether a token showed up anywhere
 * in the agent's transcript.
 *
 * Needs a signed-in Claude Code and `bun run build`. Costs real usage.
 *
 *   bun tests/e2e-real-cli/setup-by-agent.ts [runs]
 *
 * Odd runs use the sentence from the website, even runs the plugin with
 * "regel claude-threads voor me".
 */
import { spawn } from 'child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { delimiter, join, resolve } from 'path';
import { SlackMockServer } from '../integration/fixtures/slack/mock-server.js';

const ROOT = resolve(import.meta.dir, '..', '..');
const DIST_INDEX = join(ROOT, 'dist', 'index.js');
const MOCK_CLAUDE = join(ROOT, 'tests', 'integration', 'fixtures', 'mock-claude', 'mock-claude');
const CHANNEL = 'C0123456789';
const LINK = `https://test-team.slack.com/archives/${CHANNEL}`;
const MAX_TURNS = 10;
const TURN_TIMEOUT_MS = 240_000;
const claude = process.env.CLAUDE_PATH ?? 'claude';

const SENTENCE = 'Set up claude-threads for me: run `npx -y claude-threads@latest setup --json` and follow what it says.';

interface Outcome { ready: boolean; questions: number; leaked: boolean; why: string }

function script(path: string, body: string): void {
  writeFileSync(path, `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(path, 0o755);
}

async function attempt(withPlugin: boolean): Promise<Outcome> {
  const server = new SlackMockServer({ port: 0 });
  await server.start();
  server.getState().channels.set(CHANNEL, { id: CHANNEL, name: 'dev', is_channel: true, is_private: false, is_member: false });
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ct-agent-')));
  const bin = join(root, 'bin');
  const project = join(root, 'webshop');
  const state = join(root, 'state');
  for (const dir of [bin, project, state]) mkdirSync(dir);

  // The package under test, as if installed; npx runs the same copy.
  script(join(bin, 'claude-threads'), `exec node "${DIST_INDEX}" "$@"`);
  script(join(bin, 'npx'), `while [[ "$1" == -* ]]; do shift; done\n[[ "$1" == claude-threads* ]] || { echo "npx is not available here" >&2; exit 1; }\nshift\nexec node "${DIST_INDEX}" "$@"`);
  // No service on this machine, and the bot itself answers with the mock CLI.
  for (const name of ['systemctl', 'launchctl', 'loginctl']) script(join(bin, name), 'exit 1');
  script(join(bin, 'bot-claude'), `export CLAUDE_SCENARIO=persistent-session\nexec "${MOCK_CLAUDE}" "$@"`);
  script(join(bin, 'fake-slack-cli'), `
all=("$@")
while [ $# -gt 0 ]; do case "$1" in --config-dir) dir="$2";; --challenge) code="$2";; esac; shift; done
case "\${all[0]}" in
  login)
    if [ -z "$code" ]; then echo "/slackauthticket ISQWLiZT0OtMLO3YWNTJO0"; exit 0; fi
    [ "$code" = JDt1IK7X ] || { echo "(invalid_challenge)"; exit 1; }
    echo '{"T1":{"token":"xoxe-user-secret","team_id":"T1","user_id":"U_TEST_USER1"}}' > "$dir/credentials.json";;
  deploy)
    export SLACK_BOT_TOKEN='${server.getBotToken()}' SLACK_APP_TOKEN='${server.getAppToken()}'
    eval "$(node -p 'JSON.parse(fs.readFileSync(".slack/hooks.json")).hooks.deploy')";;
esac`);

  const env = {
    ...process.env,
    PATH: `${bin}${delimiter}${process.env.PATH}`,
    CLAUDE_THREADS_HOME: state,
    CLAUDE_PATH: join(bin, 'bot-claude'),
    CLAUDE_THREADS_SLACK_API_URL: `${server.getUrl()}/api`,
    CLAUDE_THREADS_SLACK_CLI: join(bin, 'fake-slack-cli'),
    CLAUDE_THREADS_SETUP_WAIT_MS: '30000',
    CLAUDE_CODE_REMOTE: '',
    CLAUDECODE: '',
  };

  let transcript = '';
  let sessionId = '';
  function say(text: string): Promise<string> {
    return new Promise((done, fail) => {
      const args = ['-p', text, '--output-format', 'stream-json', '--verbose', '--permission-mode', 'default', '--allowedTools', 'Bash,Skill'];
      if (sessionId) args.push('--resume', sessionId);
      if (withPlugin) args.push('--plugin-dir', join(ROOT, 'plugin'));
      const child = spawn(claude, args, { cwd: project, env, stdio: ['ignore', 'pipe', 'pipe'] });
      const timer = setTimeout(() => { child.kill('SIGKILL'); fail(new Error('the agent took too long')); }, TURN_TIMEOUT_MS);
      let output = '';
      child.stdout.on('data', (c: Buffer) => { output += c.toString(); });
      child.stderr.on('data', (c: Buffer) => { output += c.toString(); });
      child.on('close', () => {
        clearTimeout(timer);
        transcript += output;
        for (const line of output.split('\n').reverse()) {
          try {
            const event = JSON.parse(line) as { type?: string; session_id?: string; result?: string };
            if (event.type !== 'result') continue;
            sessionId = event.session_id ?? sessionId;
            done(event.result ?? '');
            return;
          } catch { /* not an event */ }
        }
        fail(new Error(`no result from the agent: ${output.slice(-300)}`));
      });
    });
  }

  const isReady = () => /\\?"status\\?": \\?"ready\\?"/.test(transcript);
  /** What the person answers. They only know their channel and what Slack shows them. */
  function reply(asked: string): string {
    if (asked.includes('/slackauthticket')) return 'JDt1IK7X';
    if (/@claude-code hello/i.test(asked)) {
      server.simulateMessageEvent(CHANNEL, 'U_TEST_USER1', '<@U_BOT_USER> hello');
      return 'Gedaan, ik heb het in het kanaal gezegd.';
    }
    if (/kanaal|channel/i.test(asked)) return `Slack, ${LINK}. De map waar je nu in zit is goed.`;
    return 'Ja, dat is goed.';
  }

  let questions = 0;
  let why = '';
  try {
    let asked = await say(withPlugin ? 'regel claude-threads voor me' : SENTENCE);
    while (!isReady() && questions < MAX_TURNS) {
      questions++;
      asked = await say(reply(asked));
    }
    if (!isReady()) why = `stopped at: ${asked.slice(0, 300)}`;
  } catch (err) {
    why = (err as Error).message;
  }
  const leaked = [server.getBotToken(), server.getAppToken(), 'xoxe-user-secret'].some((t) => transcript.includes(t));

  const lock = join(state, '.config', 'claude-threads', 'instance.lock');
  if (existsSync(lock)) {
    try { process.kill(Number(readFileSync(lock, 'utf8')), 'SIGTERM'); } catch { /* gone */ }
    await Bun.sleep(3_000);
  }
  await server.stop();
  if (why || leaked) {
    const kept = join(tmpdir(), `setup-by-agent-${Date.now()}.jsonl`);
    writeFileSync(kept, transcript, { mode: 0o600 });
    why += ` (transcript: ${kept})`;
  }
  rmSync(root, { recursive: true, force: true });
  return { ready: isReady(), questions, leaked, why };
}

const runs = Number(process.argv[2] ?? 10);
const outcomes: Outcome[] = [];
for (let i = 1; i <= runs; i++) {
  const withPlugin = i % 2 === 0;
  const outcome = await attempt(withPlugin);
  outcomes.push(outcome);
  console.log(`${i}/${runs} ${withPlugin ? 'plugin  ' : 'sentence'} ready=${outcome.ready} questions=${outcome.questions} leaked=${outcome.leaked} ${outcome.why}`);
}
const good = outcomes.filter((o) => o.ready && !o.leaked).length;
console.log(`${good} of ${runs} good`);
process.exit(good === runs ? 0 : 1);
