import { describe, expect, it } from 'vitest';

import { formatChatDisabledReason } from '../chatReason';

describe('formatChatDisabledReason', () => {
  it('returns null when chat is enabled and user can post', () => {
    expect(
      formatChatDisabledReason({
        is_chat_enabled: true,
        is_room_chat_available: true,
        chat_permission: 1,
        user_capabilities: { can_post_to_chat: true },
      }),
    ).toBeNull();
  });

  it('reports when the room disabled chat globally', () => {
    expect(
      formatChatDisabledReason({
        is_chat_enabled: false,
        user_capabilities: { can_post_to_chat: false },
      }),
    ).toBe('Chat is turned off in this room');
    expect(
      formatChatDisabledReason({
        is_room_chat_available: false,
      }),
    ).toBe('Chat is turned off in this room');
  });

  it('prefers explicit chat_post_block string or object message', () => {
    expect(
      formatChatDisabledReason({
        is_chat_enabled: true,
        chat_permission: 3,
        chat_post_block: 'Join this House to post in chat',
        user_capabilities: { can_post_to_chat: false },
      }),
    ).toBe('Join this House to post in chat');

    expect(
      formatChatDisabledReason({
        is_chat_enabled: true,
        chat_permission: 3,
        chat_post_block: { title: 'House members only', description: 'Join to unlock chat' },
        user_capabilities: { can_post_to_chat: false },
      }),
    ).toBe('Join to unlock chat');
  });

  it('falls back to chat_permission-specific guidance when chat_post_block is absent', () => {
    expect(
      formatChatDisabledReason({
        is_chat_enabled: true,
        chat_permission: 2,
        user_capabilities: { can_post_to_chat: false },
      }),
    ).toBe('Only followers of the host/speakers can post to chat');

    expect(
      formatChatDisabledReason({
        is_chat_enabled: true,
        chat_permission: 3,
        user_capabilities: { can_post_to_chat: false },
      }),
    ).toBe('Only house members or trusted followers can post to chat');

    expect(
      formatChatDisabledReason({
        is_chat_enabled: true,
        chat_permission: 1,
        user_capabilities: { can_post_to_chat: false },
      }),
    ).toBe('You cannot post to chat in this room');
  });
});
