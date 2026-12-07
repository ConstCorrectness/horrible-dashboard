/**
 * Pure helper for deriving the room chat composer's disabled reason.
 * Kept free of browser/Agora SDK imports so unit tests can run in Node.
 */
export function formatChatDisabledReason(details: {
  is_chat_enabled?: boolean | null;
  is_room_chat_available?: boolean | null;
  chat_permission?: unknown;
  chat_post_block?: unknown;
  user_capabilities?: { can_post_to_chat?: boolean | null } | null;
}): string | null {
  if (details.is_chat_enabled === false || details.is_room_chat_available === false) {
    return 'Chat is turned off in this room';
  }
  if (details.user_capabilities?.can_post_to_chat === false) {
    const block = details.chat_post_block;
    if (typeof block === 'string' && block.trim()) {
      return block.trim();
    }
    if (block && typeof block === 'object') {
      const rec = block as Record<string, unknown>;
      for (const key of ['message', 'description', 'title', 'subtitle', 'reason']) {
        const val = rec[key];
        if (typeof val === 'string' && val.trim()) {
          return val.trim();
        }
      }
    }
    if (details.chat_permission === 2) {
      return 'Only followers of the host/speakers can post to chat';
    }
    if (details.chat_permission === 3) {
      return 'Only house members or trusted followers can post to chat';
    }
    return 'You cannot post to chat in this room';
  }
  return null;
}
