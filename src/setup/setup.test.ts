import { afterEach, describe, expect, test } from 'bun:test';
import yaml from 'js-yaml';
import { parseChannelLink, withoutSecrets } from './setup.js';
import { checkSlackCliArchive } from './slack-cli.js';
import { botEnv, launchdPlist, systemdUnitFile } from './service.js';
import { missingSlackScopes, slackCreateAppUrl } from './slack-manifest.js';
import { findSlackUsers, getMattermostBot } from './chat-api.js';
import { acceptTokens } from './token-form.js';

describe('parseChannelLink', () => {
  test.each([
    ['https://acme.slack.com/archives/C0123456789', { platform: 'slack', channel: 'C0123456789' }],
    ['https://acme.slack.com/archives/C0123456789/p1700000000000100', { platform: 'slack', channel: 'C0123456789' }],
    ['https://app.slack.com/client/T0123ABCD/G0123456789', { platform: 'slack', channel: 'G0123456789' }],
    ['https://chat.example.com/web/channels/Dev', { platform: 'mattermost', url: 'https://chat.example.com', team: 'web', channel: 'dev' }],
    ['https://example.com/chat/web/channels/dev/', { platform: 'mattermost', url: 'https://example.com/chat', team: 'web', channel: 'dev' }],
    ['http://localhost:8065/channels/channels/dev', { platform: 'mattermost', url: 'http://localhost:8065', team: 'channels', channel: 'dev' }],
  ])('%s', (link, expected) => {
    expect(parseChannelLink(link)).toEqual(expected as ReturnType<typeof parseChannelLink>);
  });

  test.each([
    'https://chat.example.com/web/messages/@alice',
    'https://app.slack.com/client/T0123ABCD/D0123456789',
    'https://notslack.com.example/archives/C0123456789',
    'dev',
    'javascript:alert(1)',
  ])('refuses %s', (link) => {
    expect(parseChannelLink(link)).toBeUndefined();
  });
});

describe('the copy of config.yaml', () => {
  test('keeps the comments and loses the tokens, also the commented-out ones', () => {
    const text = [
      '# our channels',
      'workingDir: /work',
      'platforms:',
      '  - id: chat',
      '    token: mm-secret-1 # the release bot',
      '    # token: mm-secret-0',
      '  - {id: team, botToken: "xoxb-secret", appToken: "xoxb-secret-longer"}',
      'claudeAccounts:',
      '  - {id: a, apiKey: sk-secret}',
    ].join('\n');
    const copy = withoutSecrets(text, yaml.load(text));
    expect(copy).not.toContain('secret');
    expect(copy).toContain('# our channels');
    expect(copy).toContain('token: removed-by-setup # the release bot');
    expect(yaml.load(copy)).toMatchObject({ workingDir: '/work', platforms: [{ id: 'chat' }, { id: 'team', botToken: 'removed-by-setup' }] });
  });
});

describe('the Slack CLI download', () => {
  test('refuses an archive with another checksum', () => {
    expect(() => checkSlackCliArchive('linux_amd64', new Uint8Array([1, 2, 3]))).toThrow('checksum');
    expect(() => checkSlackCliArchive('plan9_amd64', new Uint8Array())).toThrow('checksum');
  });
});

describe('botEnv', () => {
  test('keeps what the bot needs and leaves out credentials and the agent\'s own settings', () => {
    const env = botEnv({
      PATH: ['/home/a/.npm/_npx/123/node_modules/.bin', '/usr/bin', '/p/node_modules/.bin/x', '/opt/bin'].join(':'),
      HOME: '/home/a', CLAUDE_PATH: '/x/claude', CLAUDE_THREADS_HOME: '/state',
      ANTHROPIC_API_KEY: 'sk-1', CLAUDE_CODE_OAUTH_TOKEN: 't', CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'cli', GITHUB_TOKEN: 'ghp',
    });
    expect(env).toEqual({ PATH: '/usr/bin:/opt/bin', HOME: '/home/a', CLAUDE_PATH: '/x/claude', CLAUDE_THREADS_HOME: '/state' });
  });
});

describe('service files', () => {
  test('a systemd unit keeps spaces, quotes, percent and dollar signs intact', () => {
    const unit = systemdUnitFile(['/opt/my node/node', '/a/100%/$x/index.js', '--headless'], { HTTPS_PROXY: 'http://u:p%40"x$y@h' }, '/home/a%b');
    expect(unit).toContain('ExecStart="/opt/my node/node" "/a/100%%/$$x/index.js" "--headless"');
    expect(unit).toContain('Environment="HTTPS_PROXY=http://u:p%%40\\"x$y@h"');
    expect(unit).toContain('WorkingDirectory=/home/a%%b');
    expect(unit).toContain('RestartPreventExitStatus=3');
  });

  test('a launchd plist escapes XML', () => {
    const plist = launchdPlist(['/a & b/node'], { X: '<1>' }, '/home', '/log', 'label');
    expect(plist).toContain('<string>/a &#38; b/node</string>');
    expect(plist).toContain('<string>&#60;1&#62;</string>');
  });
});

describe('Slack manifest', () => {
  test('the create link carries the whole manifest', () => {
    const manifest = new URL(slackCreateAppUrl()).searchParams.get('manifest_yaml');
    expect(manifest).toContain('socket_mode_enabled: true');
    expect(manifest).toContain('groups:history');
  });

  test('a scope only setup uses is not reported as missing', () => {
    const manifest = 'oauth_config: { scopes: { bot: [chat:write, channels:join, pins:read] } }';
    expect(missingSlackScopes(['chat:write'], manifest)).toEqual(['pins:read']);
  });
});

describe('who the bot listens to, and as whom it speaks', () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => { globalThis.fetch = originalFetch; });
  const answerWith = (body: object) => {
    globalThis.fetch = (() => Promise.resolve(new Response(JSON.stringify(body)))) as unknown as typeof fetch;
  };

  test('a username wins over someone who only calls themselves that', async () => {
    answerWith({ ok: true, members: [
      { id: 'U1', name: 'mallory', profile: { display_name: 'anne' } },
      { id: 'U2', name: 'anne', profile: { display_name: 'Anne S' } },
      { id: 'U3', name: 'annebot', is_bot: true, real_name: 'anne' },
    ] });
    expect(await findSlackUsers('xoxb-1', 'Anne')).toEqual(['anne']);
    expect(await findSlackUsers('xoxb-1', 'anne s')).toEqual(['anne']);
  });

  test('a personal Mattermost token is refused', async () => {
    answerWith({ id: 'u', username: 'anne' });
    expect(getMattermostBot('https://chat.example.com', 't')).rejects.toThrow('who is a person');
  });

  test('a token with a line break is refused without repeating it', async () => {
    const attempt = acceptTokens({ platform: 'mattermost', url: 'https://chat.example.com' }, { token: 'secret\npart' });
    expect(attempt).rejects.toThrow('no spaces or special characters');
    expect(await attempt.catch((e: Error) => e.message)).not.toContain('secret');
  });
});
