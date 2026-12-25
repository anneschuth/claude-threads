/**
 * An McpPlatformApi for unit tests of the MCP server. It records every call,
 * and a test sets the `…Impl` fields to choose the answers.
 */

import type { McpPlatformApi, McpPost, ReactionEvent } from '../platform/mcp-platform-api.js';
import type { PlatformFormatter } from '../platform/formatter.js';

class FakeFormatter implements Partial<PlatformFormatter> {
  formatBold(text: string): string { return `**${text}**`; }
  formatItalic(text: string): string { return `*${text}*`; }
  formatCode(text: string): string { return `\`${text}\``; }
  formatCodeBlock(text: string, lang?: string): string { return `\`\`\`${lang ?? ''}\n${text}\n\`\`\``; }
  formatStrikethrough(text: string): string { return `~~${text}~~`; }
  formatLink(text: string, url: string): string { return `[${text}](${url})`; }
  formatUserMention(username: string): string { return `@${username}`; }
  formatChannelMention(name: string): string { return `#${name}`; }
  formatHeading(text: string): string { return `# ${text}`; }
  formatListItem(text: string): string { return `- ${text}`; }
  formatNumberedListItem(n: number, text: string): string { return `${n}. ${text}`; }
  formatBlockquote(text: string): string { return `> ${text}`; }
  formatHorizontalRule(): string { return '---'; }
  formatTable(): string { return ''; }
  formatEmoji(name: string): string { return `:${name}:`; }
  escape(text: string): string { return text; }
  escapeText(text: string): string { return text; }
  unescape(text: string): string { return text; }
}

export interface FakeApiOptions {
  allowedUsers?: string[];
  usernames?: Record<string, string | null>; // userId -> username
  reactions?: Array<ReactionEvent | null>;   // queue of reactions to return; null = timeout
  botUserId?: string;
  postId?: string;
  createPostShouldThrow?: boolean;
  getBotUserIdShouldThrow?: boolean;
}

export class FakeApi implements McpPlatformApi {
  public createdPosts: Array<{ message: string; reactions: string[]; threadId?: string }> = [];
  public updatedPosts: Array<{ postId: string; message: string }> = [];
  public waitForReactionCalls: Array<{ postId: string; botUserId: string; timeoutMs: number }> = [];

  private readonly formatter = new FakeFormatter() as unknown as PlatformFormatter;
  private readonly allowedUsers: Set<string>;
  private readonly usernames: Record<string, string | null>;
  private readonly reactions: Array<ReactionEvent | null>;
  private readonly botUserId: string;
  private readonly postId: string;
  private readonly createPostShouldThrow: boolean;
  private readonly getBotUserIdShouldThrow: boolean;

  constructor(opts: FakeApiOptions = {}) {
    this.allowedUsers = new Set(opts.allowedUsers ?? ['alice']);
    this.usernames = opts.usernames ?? { 'u-alice': 'alice' };
    this.reactions = [...(opts.reactions ?? [])];
    this.botUserId = opts.botUserId ?? 'bot-1';
    this.postId = opts.postId ?? 'post-1';
    this.createPostShouldThrow = opts.createPostShouldThrow ?? false;
    this.getBotUserIdShouldThrow = opts.getBotUserIdShouldThrow ?? false;
  }

  getFormatter(): PlatformFormatter { return this.formatter; }
  async getBotUserId(): Promise<string> {
    if (this.getBotUserIdShouldThrow) throw new Error('bot-id-boom');
    return this.botUserId;
  }
  async getUsername(userId: string): Promise<string | null> {
    return userId in this.usernames ? this.usernames[userId] : null;
  }
  isUserAllowed(username: string): boolean { return this.allowedUsers.has(username); }

  async createInteractivePost(message: string, reactions: string[], threadId?: string) {
    if (this.createPostShouldThrow) throw new Error('create-boom');
    this.createdPosts.push({ message, reactions, threadId });
    return { id: this.postId };
  }

  async updatePost(postId: string, message: string): Promise<void> {
    this.updatedPosts.push({ postId, message });
  }

  async waitForReaction(postId: string, botUserId: string, timeoutMs: number): Promise<ReactionEvent | null> {
    this.waitForReactionCalls.push({ postId, botUserId, timeoutMs });
    if (this.reactions.length === 0) return null;
    return this.reactions.shift()!;
  }

  // Outbound file upload — overridden per-test via uploadFileImpl.
  public uploadFileCalls: Array<{ filePath: string; threadId: string; options?: { caption?: string; filename?: string } }> = [];
  public uploadFileImpl: ((filePath: string, threadId: string, options?: { caption?: string; filename?: string }) => Promise<{ postId: string }>) | undefined;
  uploadFile = async (filePath: string, threadId: string, options?: { caption?: string; filename?: string }) => {
    this.uploadFileCalls.push({ filePath, threadId, options });
    if (this.uploadFileImpl) return this.uploadFileImpl(filePath, threadId, options);
    return { postId: 'mock-post-id' };
  };

  // Post / thread reads — overridden per-test via readPostImpl / readThreadImpl.
  public readPostCalls: string[] = [];
  public readThreadCalls: Array<{ rootId: string; limit?: number }> = [];
  public readPostImpl: ((postId: string) => Promise<McpPost | null>) | undefined;
  public readThreadImpl: ((rootId: string, options?: { limit?: number }) => Promise<McpPost[]>) | undefined;
  readPost = async (postId: string) => {
    this.readPostCalls.push(postId);
    if (this.readPostImpl) return this.readPostImpl(postId);
    return null;
  };
  readThread = async (rootId: string, options?: { limit?: number }) => {
    this.readThreadCalls.push({ rootId, limit: options?.limit });
    if (this.readThreadImpl) return this.readThreadImpl(rootId, options);
    return [];
  };

  // Reactions — overridden per-test via addReactionImpl.
  public addReactionCalls: Array<{ postId: string; emojiName: string }> = [];
  public addReactionImpl: ((postId: string, emojiName: string) => Promise<void>) | undefined;
  addReaction = async (postId: string, emojiName: string) => {
    this.addReactionCalls.push({ postId, emojiName });
    if (this.addReactionImpl) return this.addReactionImpl(postId, emojiName);
  };

  // Channel history / info / search — overridden per-test.
  public readChannelHistoryCalls: Array<{ channelId: string; limit?: number }> = [];
  public getChannelInfoCalls: string[] = [];
  public searchMessagesCalls: Array<{ query: string; limit?: number }> = [];
  public readChannelHistoryImpl: ((channelId: string, options?: { limit?: number }) => Promise<McpPost[] | null>) | undefined;
  public getChannelInfoImpl: ((channelId: string) => Promise<{ id: string; channelType: 'public' | 'private' } | null>) | undefined;
  public searchMessagesImpl: ((query: string, options?: { limit?: number }) => Promise<McpPost[] | null>) | undefined;
  readChannelHistory = async (channelId: string, options?: { limit?: number }) => {
    this.readChannelHistoryCalls.push({ channelId, limit: options?.limit });
    if (this.readChannelHistoryImpl) return this.readChannelHistoryImpl(channelId, options);
    return [];
  };
  getChannelInfo = async (channelId: string) => {
    this.getChannelInfoCalls.push(channelId);
    if (this.getChannelInfoImpl) return this.getChannelInfoImpl(channelId);
    return null;
  };
  searchMessages = async (query: string, options?: { limit?: number }) => {
    this.searchMessagesCalls.push({ query, limit: options?.limit });
    if (this.searchMessagesImpl) return this.searchMessagesImpl(query, options);
    return [];
  };

  // send_dm hooks.
  public getChannelMembersCalls: string[] = [];
  public resolveRecipientCalls: string[] = [];
  public sendDirectMessageCalls: Array<{ recipientUserId: string; message: string }> = [];
  public getChannelMembersImpl: ((channelId: string) => Promise<string[] | null>) | undefined;
  public resolveRecipientImpl: ((recipient: string) => Promise<{ id: string; username: string | null } | null>) | undefined;
  public sendDirectMessageImpl: ((recipientUserId: string, message: string) => Promise<{ postId: string }>) | undefined;
  getChannelMembers = async (channelId: string) => {
    this.getChannelMembersCalls.push(channelId);
    if (this.getChannelMembersImpl) return this.getChannelMembersImpl(channelId);
    return [];
  };
  resolveRecipient = async (recipient: string) => {
    this.resolveRecipientCalls.push(recipient);
    if (this.resolveRecipientImpl) return this.resolveRecipientImpl(recipient);
    return null;
  };
  sendDirectMessage = async (recipientUserId: string, message: string) => {
    this.sendDirectMessageCalls.push({ recipientUserId, message });
    if (this.sendDirectMessageImpl) return this.sendDirectMessageImpl(recipientUserId, message);
    return { postId: 'dm-post-1' };
  };
}

export function fakePost(overrides: Partial<McpPost> = {}): McpPost {
  return {
    id: 'a'.repeat(26),
    channelId: 'C-default',
    userId: 'u-1',
    username: 'alice',
    message: 'hello world',
    createAt: 1_000,
    threadRootId: undefined,
    reactedBy: [],
    ...overrides,
  };
}
