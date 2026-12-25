/**
 * Where a person hands over a token without the agent seeing it: a page on
 * 127.0.0.1 behind an unguessable address, or a hidden prompt in the
 * person's own terminal. Tokens are checked first and then written to
 * setup-tokens.json; nothing here prints one.
 */
import { randomBytes } from 'crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'http';
import type { AddressInfo } from 'net';
import prompts from 'prompts';
import { ChatApiError, checkSlackAppToken, getMattermostBot, getSlackBot } from './chat-api.js';
import { slackCreateAppUrl } from './slack-manifest.js';
import { loadState, loadTokens, saveTokens, type SetupState } from './state.js';

const FORM_LIFETIME_MS = 30 * 60_000;
const MAX_BODY_BYTES = 10_000;

interface Field { name: string; label: string }

function fieldsFor(state: SetupState): Field[] {
  return state.platform === 'slack'
    ? [{ name: 'botToken', label: 'Bot User OAuth Token (xoxb-…)' }, { name: 'appToken', label: 'App-Level Token (xapp-…)' }]
    : [{ name: 'token', label: 'Bot token' }];
}

/** Address of the page where a Mattermost bot account is made, if we know the team. */
export function mattermostBotPage(state: SetupState): string | undefined {
  return state.url && state.team ? `${state.url}/${state.team}/integrations/bots/add` : undefined;
}

/** What the person does before they have a token. `text` may hold one link, `href`. */
export function tokenSteps(state: SetupState): Array<{ text: string; href?: string }> {
  if (state.platform === 'slack') {
    return [
      { text: 'Open this link, choose your workspace and click Create. Everything is filled in.', href: slackCreateAppUrl() },
      { text: 'Click "Install to Workspace" and allow it. If Slack asks for approval instead, an admin of your workspace has to agree first.' },
      { text: 'Under "OAuth & Permissions", copy the Bot User OAuth Token.' },
      { text: 'Under "Basic Information", go to "App-Level Tokens" and click "Generate Token and Scopes". Add the scope connections:write, click Generate and copy the token.' },
    ];
  }
  return [
    {
      text: 'In Mattermost, open the menu at the top left, then Integrations > Bot Accounts > Add Bot Account. Only an administrator can do this by default.',
      href: mattermostBotPage(state),
    },
    { text: 'Choose a username, for example claude, switch on post:channels and click Create Bot Account.' },
    { text: 'Copy the token. Mattermost shows it once.' },
  ];
}

/** Check what was entered and keep it. Throws a ChatApiError that is safe to show. */
export async function acceptTokens(state: SetupState, values: Record<string, string>): Promise<string> {
  const value = (name: string): string => {
    const v = (values[name] ?? '').trim();
    if (!v) throw new ChatApiError('Fill in every field.', 'empty');
    // Also keeps a stray line break from becoming an "invalid header" error that quotes the token.
    if (!/^[\x21-\x7e]+$/.test(v)) throw new ChatApiError('A token has no spaces or special characters. Copy it again.', 'malformed');
    return v;
  };
  if (state.platform === 'slack') {
    const botToken = value('botToken');
    const appToken = value('appToken');
    const bot = await getSlackBot(botToken);
    await checkSlackAppToken(appToken);
    saveTokens({ ...loadTokens(), slack: { botToken, appToken } });
    return bot.username;
  }
  if (!state.url) throw new ChatApiError('Setup does not know your Mattermost server yet. Start setup again.', 'no_url');
  const token = value('token');
  const bot = await getMattermostBot(state.url, token);
  saveTokens({ ...loadTokens(), mattermost: { url: state.url, token } });
  return bot.username;
}

const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function page(body: string): string {
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>claude-threads setup</title><style>
body{font:16px/1.5 system-ui,sans-serif;max-width:36rem;margin:3rem auto;padding:0 1rem;color:#222;background:#fff}
h1{font-size:1.4rem}li{margin:.5rem 0}label{display:block;margin:1rem 0 .25rem;font-weight:600}
input{width:100%;box-sizing:border-box;padding:.6rem;font:inherit;border:1px solid #888;border-radius:6px}
button{margin-top:1.25rem;padding:.6rem 1.2rem;font:inherit;border:0;border-radius:6px;background:#b3261e;color:#fff;cursor:pointer}
.error{background:#fdecea;border-left:4px solid #b3261e;padding:.6rem 1rem}.note{color:#555;font-size:.9rem}
</style><h1>claude-threads setup</h1>${body}</html>`;
}

function formPage(state: SetupState, error?: string): string {
  const steps = tokenSteps(state).map((s) =>
    `<li>${escapeHtml(s.text)}${s.href ? ` <a href="${escapeHtml(s.href)}" target="_blank" rel="noopener noreferrer">Open the page</a>` : ''}</li>`);
  const fields = fieldsFor(state).map((f) =>
    `<label for="${f.name}">${escapeHtml(f.label)}</label><input id="${f.name}" name="${f.name}" type="password" autocomplete="off" required>`);
  return page(`<ol>${steps.join('')}</ol>${error ? `<p class="error" role="alert">${escapeHtml(error)}</p>` : ''}
<form method="post">${fields.join('')}<button>Save</button></form>
<p class="note">This page runs on your own computer. What you paste goes into the claude-threads configuration here, and not to your agent.</p>`);
}

function send(res: ServerResponse, status: number, html: string): void {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'same-origin',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    Connection: 'close',
  });
  res.end(html);
}

async function readBody(req: IncomingMessage): Promise<Record<string, string>> {
  let body = '';
  for await (const chunk of req) {
    body += String(chunk);
    if (body.length > MAX_BODY_BYTES) throw new ChatApiError('That is too long to be a token.', 'too_long');
  }
  return Object.fromEntries(new URLSearchParams(body));
}

/**
 * Serve the form until a token was accepted or its time is up. `onListening`
 * gets the address; the promise resolves when the page has closed.
 */
export async function serveTokenForm(
  state: SetupState,
  onListening: (url: string) => void,
  lifetimeMs: number = FORM_LIFETIME_MS,
): Promise<void> {
  const secret = randomBytes(24).toString('base64url');
  await new Promise<void>((done, fail) => {
    const server = createServer((req, res) => {
      const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      // The Host check stops a website that points its own name at 127.0.0.1.
      if (`http://${req.headers.host}` !== origin || req.url !== `/${secret}`) {
        send(res, 404, page('<p>This page does not exist, or setup already closed it.</p>'));
        return;
      }
      if (req.method !== 'POST') {
        send(res, 200, formPage(state));
        return;
      }
      void (async () => {
        try {
          if (req.headers.origin && req.headers.origin !== origin) {
            throw new ChatApiError('This form was sent from another site.', 'origin');
          }
          const bot = await acceptTokens(state, await readBody(req));
          send(res, 200, page(`<p>Saved. The bot is called <strong>@${escapeHtml(bot)}</strong>. You can close this page and tell your agent that you are done.</p>`));
          close();
        } catch (err) {
          send(res, 400, formPage(state, err instanceof ChatApiError ? err.message : 'Something went wrong. Try again.'));
        }
      })();
    });
    const timer = setTimeout(() => close(), lifetimeMs);
    const close = () => {
      clearTimeout(timer);
      server.close(() => done());
    };
    server.on('error', fail);
    server.listen(0, '127.0.0.1', () => {
      onListening(`http://127.0.0.1:${(server.address() as AddressInfo).port}/${secret}`);
    });
  });
}

/** `claude-threads setup tokens`: the same, typed into the person's own terminal. */
export async function promptForTokens(): Promise<number> {
  const state = loadState();
  if (!state.platform) {
    console.error('Nothing to enter yet. Start with: claude-threads setup');
    return 1;
  }
  if (!process.stdin.isTTY) {
    console.error('This needs a terminal, so that the tokens stay hidden. Run it yourself, not through your agent.');
    return 1;
  }
  for (;;) {
    const values = await prompts(fieldsFor(state).map((f) => ({ type: 'password' as const, name: f.name, message: f.label })));
    if (Object.keys(values).length < fieldsFor(state).length) return 1; // cancelled
    try {
      const bot = await acceptTokens(state, values as Record<string, string>);
      console.log(`Saved. The bot is called @${bot}. Tell your agent that you are done.`);
      return 0;
    } catch (err) {
      console.error(err instanceof ChatApiError ? err.message : 'Something went wrong. Try again.');
    }
  }
}
