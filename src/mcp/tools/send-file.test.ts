import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { mkdtemp, mkdir, writeFile, rm, realpath } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { handleSendFileWith, type SendFileHandlerConfig } from './send-file.js';
import { FakeApi } from '../../test-utils/fake-mcp-api.js';

describe('handleSendFileWith', () => {
  let root: string;
  let allowedRoot: string;
  let okFile: string;

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'send-file-test-')));
    allowedRoot = join(root, 'session');
    await mkdir(allowedRoot, { recursive: true });
    okFile = join(allowedRoot, 'screenshot.png');
    await writeFile(okFile, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  function makeSendFileCfg(api: FakeApi, overrides: Partial<SendFileHandlerConfig> = {}): SendFileHandlerConfig {
    return {
      api,
      threadId: 'THREAD',
      enabled: true,
      allowedRoots: [allowedRoot],
      maxBytes: 10 * 1024 * 1024,
      ...overrides,
    };
  }

  it('uploads a valid file and returns the post id', async () => {
    const api = new FakeApi();
    api.uploadFileImpl = async () => ({ postId: 'POST-123' });
    const result = await handleSendFileWith({ path: okFile, caption: 'look' }, makeSendFileCfg(api));
    expect(result).toEqual({ ok: true, postId: 'POST-123' });
    expect(api.uploadFileCalls).toHaveLength(1);
    expect(api.uploadFileCalls[0].threadId).toBe('THREAD');
    expect(api.uploadFileCalls[0].options?.caption).toBe('look');
    expect(api.uploadFileCalls[0].options?.filename).toBe('screenshot.png');
  });

  it('returns ok:false when feature disabled, without calling uploadFile', async () => {
    const api = new FakeApi();
    const result = await handleSendFileWith({ path: okFile }, makeSendFileCfg(api, { enabled: false }));
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/disabled/i);
    expect(api.uploadFileCalls).toHaveLength(0);
  });

  it('returns ok:false when threadId is missing', async () => {
    const api = new FakeApi();
    const result = await handleSendFileWith({ path: okFile }, makeSendFileCfg(api, { threadId: '' }));
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/thread/i);
  });

  it('returns ok:false when no allowed roots configured', async () => {
    const api = new FakeApi();
    const result = await handleSendFileWith({ path: okFile }, makeSendFileCfg(api, { allowedRoots: [] }));
    expect(result.ok).toBe(false);
    expect(api.uploadFileCalls).toHaveLength(0);
  });

  it('rejects a path outside the allowed root', async () => {
    const api = new FakeApi();
    const outside = join(root, 'outside.txt');
    await writeFile(outside, 'sneak');
    const result = await handleSendFileWith({ path: outside }, makeSendFileCfg(api));
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/outside/i);
    expect(api.uploadFileCalls).toHaveLength(0);
  });

  it('returns ok:false when the platform does not implement uploadFile', async () => {
    const api = new FakeApi();
    // Simulate a platform that doesn't support uploads by removing the method.
    (api as unknown as { uploadFile: unknown }).uploadFile = undefined;
    const result = await handleSendFileWith({ path: okFile }, makeSendFileCfg(api));
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/does not support/i);
  });

  it('surfaces upload errors as ok:false with the error message', async () => {
    const api = new FakeApi();
    api.uploadFileImpl = async () => {
      throw new Error('Mattermost 413 file too large');
    };
    const result = await handleSendFileWith({ path: okFile }, makeSendFileCfg(api));
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/413.*file too large/);
  });

  it('passes the realpath-resolved path to uploadFile (symlink case)', async () => {
    // Symlink inside the allowed root pointing at okFile — resolved path
    // should be okFile, not the symlink path. Otherwise an attacker could
    // craft a symlink chain that the validator approves but the upload
    // re-reads through.
    const { symlink } = await import('fs/promises');
    const link = join(allowedRoot, 'link.png');
    await symlink(okFile, link);
    const api = new FakeApi();
    api.uploadFileImpl = async () => ({ postId: 'P' });
    await handleSendFileWith({ path: link }, makeSendFileCfg(api));
    expect(api.uploadFileCalls[0].filePath).toBe(okFile);
  });
});
