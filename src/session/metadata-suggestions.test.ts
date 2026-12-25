import { createMockSessionContext as createSharedMockSessionContext } from '../test-utils/mock-session-context.js';
import { describe, it, expect } from 'bun:test';

import * as metadataSuggestions from './metadata-suggestions.js';
import type { Session } from './types.js';
import { createMockPlatform } from '../test-utils/mock-platform.js';
import { createMockSession } from '../test-utils/mock-session.js';

const createMockSessionContext = (sessions: Map<string, Session> = new Map()) =>
  createSharedMockSessionContext(createMockPlatform, sessions);

describe('maybeInjectMetadataReminder', () => {
  // Note: This function no longer injects reminders into messages.
  // It now just fires out-of-band reclassification and returns the message unchanged.
  // Session metadata (title, description) is generated via quickQuery, not Claude output markers.

  it('returns message unchanged for first message', () => {
    const message = 'Hello';
    const session = { messageCount: 1 };

    const result = metadataSuggestions.maybeInjectMetadataReminder(message, session);

    expect(result).toBe('Hello');
  });

  it('returns message unchanged for second message', () => {
    const message = 'Hello';
    const session = { messageCount: 2 };

    const result = metadataSuggestions.maybeInjectMetadataReminder(message, session);

    expect(result).toBe('Hello');
  });

  it('returns message unchanged at reclassification interval (every 5 messages)', () => {
    const message = 'Hello';

    // 5th message - still returns unchanged (just fires reclassification in background)
    const result5 = metadataSuggestions.maybeInjectMetadataReminder(message, { messageCount: 5 });
    expect(result5).toBe('Hello');

    // 10th message - same behavior
    const result10 = metadataSuggestions.maybeInjectMetadataReminder(message, { messageCount: 10 });
    expect(result10).toBe('Hello');

    // 15th message - same behavior
    const result15 = metadataSuggestions.maybeInjectMetadataReminder(message, { messageCount: 15 });
    expect(result15).toBe('Hello');
  });

  it('returns message unchanged at all message counts', () => {
    const message = 'Hello';

    // All messages should return unchanged
    expect(metadataSuggestions.maybeInjectMetadataReminder(message, { messageCount: 3 })).toBe('Hello');
    expect(metadataSuggestions.maybeInjectMetadataReminder(message, { messageCount: 4 })).toBe('Hello');
    expect(metadataSuggestions.maybeInjectMetadataReminder(message, { messageCount: 6 })).toBe('Hello');
    expect(metadataSuggestions.maybeInjectMetadataReminder(message, { messageCount: 7 })).toBe('Hello');
  });
});

describe('attemptMetadataFetch', () => {
  it('returns success when both metadata and tags are fetched', async () => {
    // Create session with no existing metadata
    const session = createMockSession({
      sessionTitle: undefined,
      sessionDescription: undefined,
      sessionTags: undefined,
    });
    const sessions = new Map([['test-platform:thread-123', session]]);
    const ctx = createMockSessionContext(sessions);

    const result = await metadataSuggestions.attemptMetadataFetch(session, 'test prompt', ctx, 1, {
      suggestMetadata: async () => ({
        title: 'Test Title',
        description: 'Test Description',
      }),
      suggestTags: async () => ['bug-fix'],
    });

    expect(result.success).toBe(true);
    expect(result.metadataSet).toBe(true);
    expect(result.tagsSet).toBe(true);
    expect(session.sessionTitle).toBe('Test Title');
    expect(session.sessionDescription).toBe('Test Description');
    expect(session.sessionTags).toEqual(['bug-fix']);
  });

  it('returns partial success when only metadata fails', async () => {
    const session = createMockSession({
      sessionTitle: undefined,
      sessionDescription: undefined,
      sessionTags: undefined,
    });
    const sessions = new Map([['test-platform:thread-123', session]]);
    const ctx = createMockSessionContext(sessions);

    const result = await metadataSuggestions.attemptMetadataFetch(session, 'test prompt', ctx, 1, {
      suggestMetadata: async () => null,
      suggestTags: async () => ['feature'],
    });

    expect(result.success).toBe(false);
    expect(result.metadataSet).toBe(false);
    expect(result.tagsSet).toBe(true);
    expect(session.sessionTitle).toBeUndefined();
    expect(session.sessionTags).toEqual(['feature']);
  });

  it('returns partial success when only tags fail', async () => {
    const session = createMockSession({
      sessionTitle: undefined,
      sessionDescription: undefined,
      sessionTags: undefined,
    });
    const sessions = new Map([['test-platform:thread-123', session]]);
    const ctx = createMockSessionContext(sessions);

    const result = await metadataSuggestions.attemptMetadataFetch(session, 'test prompt', ctx, 1, {
      suggestMetadata: async () => ({
        title: 'Success Title',
        description: 'Success Desc',
      }),
      suggestTags: async () => [],
    });

    expect(result.success).toBe(false);
    expect(result.metadataSet).toBe(true);
    expect(result.tagsSet).toBe(false);
    expect(session.sessionTitle).toBe('Success Title');
    expect(session.sessionTags).toBeUndefined();
  });

  it('reports session already has metadata as success', async () => {
    const session = createMockSession({
      sessionTitle: 'Existing Title',
      sessionDescription: 'Existing Desc',
      sessionTags: ['refactor'],
    });
    const sessions = new Map([['test-platform:thread-123', session]]);
    const ctx = createMockSessionContext(sessions);

    // Even if suggestions fail, existing metadata counts as success
    const result = await metadataSuggestions.attemptMetadataFetch(session, 'test prompt', ctx, 1, {
      suggestMetadata: async () => null,
      suggestTags: async () => [],
    });

    expect(result.success).toBe(true);
    expect(result.metadataSet).toBe(true);
    expect(result.tagsSet).toBe(true);
    // Original values should be preserved
    expect(session.sessionTitle).toBe('Existing Title');
    expect(session.sessionTags).toEqual(['refactor']);
  });

  it('returns early if session is gone', async () => {
    const session = createMockSession();
    // Session is NOT in the sessions map (simulating cleanup while fetching)
    const sessions = new Map<string, Session>();
    const ctx = createMockSessionContext(sessions);

    const result = await metadataSuggestions.attemptMetadataFetch(session, 'test prompt', ctx, 1, {
      suggestMetadata: async () => ({
        title: 'Title',
        description: 'Desc',
      }),
      suggestTags: async () => ['test'],
    });

    // Should return failure since session is gone
    expect(result.success).toBe(false);
    expect(result.metadataSet).toBe(false);
    expect(result.tagsSet).toBe(false);
  });

  it('updates UI when metadata changes', async () => {
    const session = createMockSession({
      sessionTitle: undefined,
      sessionDescription: undefined,
      sessionTags: undefined,
    });
    const sessions = new Map([['test-platform:thread-123', session]]);
    const ctx = createMockSessionContext(sessions);

    await metadataSuggestions.attemptMetadataFetch(session, 'test prompt', ctx, 1, {
      suggestMetadata: async () => ({
        title: 'New Title',
        description: 'New Desc',
      }),
      suggestTags: async () => ['docs'],
    });

    // Should have updated persistence and UI
    expect(ctx.ops.persistSession).toHaveBeenCalled();
    expect(ctx.ops.updateStickyMessage).toHaveBeenCalled();
    expect(ctx.ops.updateSessionHeader).toHaveBeenCalled();
  });
});
