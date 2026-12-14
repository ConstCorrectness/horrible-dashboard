import { apiDelete, apiGet, apiPost, apiPostForm } from '../../api';
import { leaveClubhouse } from './presence';

export interface ClubhouseStatus {
  connected: boolean;
  user_id: number | null;
  username: string | null;
  name: string | null;
  photo_url: string | null;
}

export function getClubhouseStatus(): Promise<ClubhouseStatus> {
  return apiGet<ClubhouseStatus>('/clubhouse/status');
}

export function startClubhouseAuth(phoneNumber: string): Promise<{ success: boolean }> {
  return apiPost<{ success: boolean }>('/clubhouse/auth/start', { phone_number: phoneNumber });
}

export function completeClubhouseAuth(
  phoneNumber: string,
  verificationCode: string,
): Promise<ClubhouseStatus> {
  return apiPost<ClubhouseStatus>('/clubhouse/auth/complete', {
    phone_number: phoneNumber,
    verification_code: verificationCode,
  });
}

export function connectClubhouseWithToken(
  authToken: string,
  userId: number,
  deviceId?: string,
): Promise<ClubhouseStatus> {
  return apiPost<ClubhouseStatus>('/clubhouse/auth/token', {
    auth_token: authToken,
    user_id: userId,
    device_id: deviceId ?? null,
  });
}

/**
 * Sign out: leave the room this app is in, then forget the session.
 *
 * The leave comes first because it needs the token the DELETE removes, and
 * because only this side can close the Agora and PubNub connections — signing
 * out underneath a live room used to keep the call playing with its leave
 * bounced as "not connected". A leave that fails never blocks the sign-out.
 */
export async function disconnectClubhouse(): Promise<ClubhouseStatus> {
  try {
    await leaveClubhouse();
  } catch (err) {
    console.warn('Clubhouse sign-out: leaving the room failed', err);
  }
  return apiDelete<ClubhouseStatus>('/clubhouse/auth');
}

export interface ClubdeckAvailability {
  available: boolean;
  username: string | null;
  name: string | null;
  reason: string | null;
}

/** Whether a Clubdeck session on this machine can be one-click imported. Only
 *  meaningful when the backend runs on the same box as Clubdeck. */
export function getClubdeckAvailability(): Promise<ClubdeckAvailability> {
  return apiGet<ClubdeckAvailability>('/clubhouse/auth/clubdeck');
}

/** Link the account using the token Clubdeck already holds — no paste. */
export function importClubhouseFromClubdeck(): Promise<ClubhouseStatus> {
  return apiPost<ClubhouseStatus>('/clubhouse/auth/import-clubdeck', {});
}

export interface ChannelUser {
  user_id: number | null;
  name: string | null;
  username: string | null;
  photo_url: string | null;
  is_speaker: boolean | null;
  is_moderator: boolean | null;
}

export interface FeedTopic {
  key: string;
  display_name: string;
}

export interface ClubInfo {
  social_club_id?: string | null;
  name: string | null;
  photo_url?: string | null;
}

export interface Channel {
  channel: string | null;
  topic: string | null;
  num_speakers: number | null;
  num_all: number | null;
  club: ClubInfo | null;
  users: ChannelUser[];
  handraise_queue_setting?: number | null;
  is_handraise_enabled?: boolean | null;
  url?: string | null;
  is_trending?: boolean | null;
  is_chat_enabled?: boolean | null;
  is_room_chat_available?: boolean | null;
  chat_permission?: unknown;
  chat_post_block?: unknown;
  user_capabilities?: {
    can_post_to_chat?: boolean | null;
    can_speak?: boolean | null;
    auto_mod?: { must_request_stage?: boolean | null } | null;
  } | null;
  is_club_member?: boolean | null;
  is_club_follower?: boolean | null;
  is_club_admin?: boolean | null;
  is_club_pending_accept?: boolean | null;
}

export interface ChannelListResponse {
  channels: Channel[];
  next_cursor?: string | null;
  available_topics?: FeedTopic[];
}

export interface FollowUser {
  user_id: number | null;
  name: string | null;
  username: string | null;
  photo_url: string | null;
}

export function getClubhouseChannels(options?: {
  cursor?: string | null;
  pages?: number;
  topicKey?: string | null;
}): Promise<ChannelListResponse> {
  const params = new URLSearchParams();
  if (options?.cursor) params.set('cursor', options.cursor);
  if (options?.pages != null) params.set('pages', String(options.pages));
  if (options?.topicKey) params.set('topic_key', options.topicKey);
  const qs = params.toString();
  return apiGet<ChannelListResponse>(`/clubhouse/channels${qs ? `?${qs}` : ''}`);
}

export function searchClubhouseChannels(
  query: string,
  maxPages: number = 10,
): Promise<ChannelListResponse> {
  const params = new URLSearchParams({
    query,
    max_pages: String(maxPages),
  });
  return apiGet<ChannelListResponse>(`/clubhouse/channels/search?${params.toString()}`);
}

export function getClubhouseFollowing(): Promise<{ users: FollowUser[] }> {
  return apiGet<{ users: FollowUser[] }>('/clubhouse/following');
}

export interface JoinChannelResult {
  success: boolean;
  channel_id: number | null;
  channel: string | null;
  token: string | null;
  rtm_token: string | null;
  pubnub_token: string | null;
  pubnub_origin: string | null;
  pubnub_heartbeat_value: number | null;
  pubnub_heartbeat_interval: number | null;
  pubnub_enable: boolean | null;
  agora_native_mute: boolean | null;
  user_id: number | null;
  /**
   * Whether the room takes chat at all, and who may write in it. Clubhouse
   * rejects a disallowed write with a bare `cannot send message`, so without
   * these the pane cannot tell "chat is off here" from "the send broke".
   */
  is_chat_enabled: boolean | null;
  is_room_chat_available: boolean | null;
  chat_permission: unknown;
  chat_permission_options: unknown;
  chat_post_block?: unknown;
  is_club_member?: boolean | null;
  is_club_follower?: boolean | null;
  is_club_admin?: boolean | null;
  is_club_pending_accept?: boolean | null;
  /**
   * Per-user verdicts for this room. `can_post_to_chat` is the one that answers
   * "may I write here" — a room can have chat on and still refuse this account.
   */
  user_capabilities: {
    can_post_to_chat?: boolean | null;
    can_speak?: boolean | null;
    auto_mod?: { must_request_stage?: boolean | null } | null;
  } | null;
  /** The room's own menus, served with their wire values and labels — render
   *  these rather than a hardcoded list that drifts from what the room offers. */
  handraise_queue_setting: number | null;
  handraise_queue_options: { value: number; label: string; sub_label?: string }[] | null;
  is_handraise_enabled?: boolean | null;
  is_handraise_available?: boolean | null;
  emoji_reaction_options: string[] | null;
  topic?: string | null;
  num_speakers?: number | null;
  num_all?: number | null;
  club?: ClubInfo | null;
  users?: ChannelUser[];
}

export function joinClubhouseChannel(channel: string): Promise<JoinChannelResult> {
  return apiPost<JoinChannelResult>(`/clubhouse/channels/${channel}/join`, {});
}

export function leaveClubhouseChannel(channel: string): Promise<{ success: boolean }> {
  return apiPost<{ success: boolean }>(`/clubhouse/channels/${channel}/leave`, {});
}

/** `should_leave: true` is Clubhouse saying the account is no longer in the room:
 *  it ended, or a moderator removed us. */
export function pingClubhouseChannel(
  channel: string,
): Promise<{ success: boolean; should_leave?: boolean | null }> {
  return apiPost<{ success: boolean; should_leave?: boolean | null }>(
    `/clubhouse/channels/${channel}/ping`,
    {},
  );
}

export function muteClubhouseChannel(
  channel: string,
  isMuted: boolean,
): Promise<{ success: boolean }> {
  return apiPost<{ success: boolean }>(`/clubhouse/channels/${channel}/mute`, {
    is_muted: isMuted,
  });
}

export function setClubhouseHand(
  channel: string,
  raiseHands: boolean,
): Promise<{ success: boolean }> {
  return apiPost<{ success: boolean }>(`/clubhouse/channels/${channel}/hand`, {
    raise_hands: raiseHands,
  });
}

export interface BecomeSpeakerResult {
  success: boolean;
  queued?: boolean | null;
  message?: string | null;
  token?: string | null;
  rtm_token?: string | null;
  pubnub_token?: string | null;
  pubnub_origin?: string | null;
  pubnub_heartbeat_value?: number | null;
  pubnub_heartbeat_interval?: number | null;
}

/** Come up on stage. Takes no user id: upstream's `become_speaker` accepts the
 *  stage itself, not one particular moderator's invitation, and returns new
 *  speaker-grade Agora and PubNub tokens. */
export function acceptClubhouseSpeaker(channel: string): Promise<BecomeSpeakerResult> {
  return apiPost<BecomeSpeakerResult>(`/clubhouse/channels/${channel}/accept_speaker`, {});
}

export function inviteClubhouseSpeaker(
  channel: string,
  userId: number,
): Promise<{ success: boolean }> {
  return apiPost<{ success: boolean }>(`/clubhouse/channels/${channel}/invite_speaker`, {
    user_id: userId,
  });
}

export function updateClubhouseTopic(
  channel: string,
  topic: string,
): Promise<{ success: boolean }> {
  return apiPost<{ success: boolean }>(`/clubhouse/channels/${channel}/topic`, { topic });
}

/** Who may raise a hand. Named, never numbered: Clubhouse's wire ints changed
 *  meaning between API generations (1 used to be "everyone", it now means
 *  "locked"), so the mapping to a number lives only in the backend. */
export type HandraisePermission = 'open_mic' | 'locked' | 'everyone' | 'followed_by_speakers';

export function updateClubhouseHandraiseSettings(
  channel: string,
  isEnabled: boolean,
  permission: HandraisePermission,
): Promise<{ success: boolean }> {
  return apiPost<{ success: boolean }>(`/clubhouse/channels/${channel}/handraise_settings`, {
    is_enabled: isEnabled,
    handraise_permission: permission,
  });
}

export interface HandraiseQueueUser {
  user_id: number | null;
  name: string | null;
  username: string | null;
  photo_url: string | null;
}

/** Who currently has a hand raised in the room. */
export function getClubhouseHandraiseQueue(
  channel: string,
): Promise<{ handraises: HandraiseQueueUser[] }> {
  return apiGet<{ handraises: HandraiseQueueUser[] }>(
    `/clubhouse/channels/${channel}/handraise_queue`,
  );
}

export function updateClubhouseChatSettings(
  channel: string,
  enableChat: boolean,
): Promise<{ success: boolean }> {
  return apiPost<{ success: boolean }>(`/clubhouse/channels/${channel}/chat_settings`, {
    enable_chat: enableChat,
  });
}

/** Who may write in room chat. Named for the same reason as HandraisePermission. */
export type ChatPermission = 'everyone' | 'host_followers' | 'trusted_followers';

export function setClubhouseChatPermission(
  channel: string,
  permission: ChatPermission,
): Promise<{ success: boolean }> {
  return apiPost<{ success: boolean }>(`/clubhouse/channels/${channel}/chat_permission`, {
    chat_permission: permission,
  });
}

/** Float an emoji over the room; the room lists what it accepts in the join
 *  result's `emoji_reaction_options`. */
export function sendClubhouseReaction(
  channel: string,
  emoji: string,
): Promise<{ success: boolean }> {
  return apiPost<{ success: boolean }>(`/clubhouse/channels/${channel}/reaction`, { emoji });
}

/** Float a GIF over the room, by Giphy id (Clubhouse's `/gif_reaction`). Pass
 *  `targetUserId` to aim it at one person's tile; omit it for a room-wide reaction. */
export function sendClubhouseGif(
  channel: string,
  giphyId: string,
  targetUserId?: number,
): Promise<{ success: boolean }> {
  return apiPost<{ success: boolean }>(`/clubhouse/channels/${channel}/gif-reaction`, {
    giphy_id: giphyId,
    target_user_id: targetUserId ?? null,
  });
}

export interface GiphyResult {
  id: string;
  preview_url: string;
}

/** Search Giphy through the backend proxy (keeps the API key server-side). */
export function searchClubhouseGiphy(query: string): Promise<{ results: GiphyResult[] }> {
  return apiGet<{ results: GiphyResult[] }>(
    `/clubhouse/giphy/search?q=${encodeURIComponent(query)}`,
  );
}

/** The room's listeners. Like every room read, only answers for a room you are in. */
export function getClubhouseChannelAudience(channel: string): Promise<{ users: ChannelUser[] }> {
  return apiGet<{ users: ChannelUser[] }>(`/clubhouse/channels/${channel}/audience`);
}

export function searchClubhouseChannelUsers(
  channel: string,
  query: string,
): Promise<{ users: ChannelUser[] }> {
  return apiGet<{ users: ChannelUser[] }>(
    `/clubhouse/channels/${channel}/users/search?query=${encodeURIComponent(query)}`,
  );
}

export function muteOtherClubhouseSpeakers(channel: string): Promise<{ success: boolean }> {
  return apiPost<{ success: boolean }>(`/clubhouse/channels/${channel}/mute_others`, {});
}

export function getClubhouseChannelDetails(channel: string): Promise<Channel> {
  return apiGet<Channel>(`/clubhouse/channels/${channel}`);
}

export interface ApiChatComment {
  message?: string;
  text?: string;
  user_profile?: {
    name?: string;
    photo_url?: string;
    user_id?: number;
    username?: string;
  };
  from_name?: string;
  from_photo_url?: string;
  time_created?: string;
  [key: string]: unknown;
}

/** The latest chat backlog, **oldest first** so it reads like live messages that
 *  are appended below it. Needs membership: call it after the join. */
export function getClubhouseChannelChat(
  channel: string,
): Promise<{ comments: ApiChatComment[]; next_cursor?: string | null }> {
  return apiGet<{ comments: ApiChatComment[]; next_cursor?: string | null }>(
    `/clubhouse/channels/${channel}/chat`,
  );
}

export interface ClubhouseUserProfile {
  user_id: number;
  name: string | null;
  username: string | null;
  photo_url: string | null;
  bio: string | null;
  num_followers: number;
  num_following: number;
  twitter: string | null;
  instagram: string | null;
  follows_me: boolean;
  notification_type?: number;
  invited_by_user_profile: {
    user_id: number;
    name: string;
    photo_url: string | null;
    username: string;
  } | null;
}

export function getClubhouseUserProfile(userId: number): Promise<ClubhouseUserProfile> {
  return apiGet<ClubhouseUserProfile>(`/clubhouse/users/${userId}`);
}

/** Look a profile up by @handle rather than numeric id. */
export function getClubhouseUserProfileByUsername(username: string): Promise<ClubhouseUserProfile> {
  return apiGet<ClubhouseUserProfile>(
    `/clubhouse/users/by-username/${encodeURIComponent(username.replace(/^@/, ''))}`,
  );
}

/** People you and `userId` both follow. */
export function getClubhouseMutualFollows(
  userId: number,
  pageSize: number = 50,
  page: number = 1,
): Promise<{ users: FollowUser[] }> {
  return apiGet<{ users: FollowUser[] }>(
    `/clubhouse/users/${userId}/mutuals?page_size=${pageSize}&page=${page}`,
  );
}

export interface SearchUserResult {
  user_id: number;
  name: string | null;
  username: string | null;
  photo_url: string | null;
  bio: string | null;
  is_following?: boolean;
  follows_me?: boolean | null;
  num_followers?: number | null;
}

export type UserSearchScope = 'all' | 'following' | 'followers' | 'mutuals';

export interface SearchUsersResponse {
  users: SearchUserResult[];
  count?: number;
  has_next?: boolean;
}

/** Who can see a new room — Clubhouse's own `privacy_level` choices. There is no
 *  invite-only room any more; the narrowest audience is your friends. */
export type RoomAudience = 'public' | 'friend' | 'friend_of_friend';

export function createClubhouseChannel(
  topic: string,
  audience: RoomAudience = 'public',
): Promise<JoinChannelResult> {
  return apiPost<JoinChannelResult>('/clubhouse/channels', { topic, audience });
}

export function followClubhouseUser(userId: number): Promise<{ success: boolean }> {
  return apiPost<{ success: boolean }>(`/clubhouse/users/${userId}/follow`, {});
}

export function unfollowClubhouseUser(userId: number): Promise<{ success: boolean }> {
  return apiPost<{ success: boolean }>(`/clubhouse/users/${userId}/unfollow`, {});
}

export function inviteToClubhouseChannel(
  channel: string,
  userId: number,
): Promise<{ success: boolean }> {
  return apiPost<{ success: boolean }>(`/clubhouse/channels/${channel}/invite`, {
    user_id: userId,
  });
}

export function searchClubhouseUsers(
  query: string,
  options?: {
    scope?: UserSearchScope;
    page?: number;
    pageSize?: number;
  },
): Promise<SearchUsersResponse> {
  const params = new URLSearchParams({ query });
  if (options?.scope === 'following') params.set('following_only', 'true');
  else if (options?.scope === 'followers') params.set('followers_only', 'true');
  else if (options?.scope === 'mutuals') params.set('cofollows_only', 'true');
  if (options?.page && options.page > 1) params.set('page', String(options.page));
  if (options?.pageSize) params.set('page_size', String(options.pageSize));
  return apiGet<SearchUsersResponse>(`/clubhouse/users/search?${params.toString()}`);
}

export function sendChannelMessage(
  channel: string,
  message: string,
): Promise<{ success: boolean }> {
  return apiPost<{ success: boolean }>(`/clubhouse/send_channel_message`, {
    channel,
    message,
  });
}

export function uninviteClubhouseSpeaker(
  channel: string,
  userId: number,
): Promise<{ success: boolean }> {
  return apiPost<{ success: boolean }>(`/clubhouse/channels/${channel}/uninvite_speaker`, {
    user_id: userId,
  });
}

export function makeClubhouseModerator(
  channel: string,
  userId: number,
): Promise<{ success: boolean }> {
  return apiPost<{ success: boolean }>(`/clubhouse/channels/${channel}/make_moderator`, {
    user_id: userId,
  });
}

export function blockFromClubhouseChannel(
  channel: string,
  userId: number,
): Promise<{ success: boolean }> {
  return apiPost<{ success: boolean }>(`/clubhouse/channels/${channel}/block`, { user_id: userId });
}

export function endClubhouseChannel(channel: string): Promise<{ success: boolean }> {
  return apiPost<{ success: boolean }>(`/clubhouse/channels/${channel}/end`, {});
}

export function rejectClubhouseSpeakerInvite(
  channel: string,
  userId: number,
): Promise<{ success: boolean }> {
  return apiPost<{ success: boolean }>(`/clubhouse/channels/${channel}/reject_speaker`, {
    user_id: userId,
  });
}

export function getClubhouseFollowers(
  userId: number,
  pageSize: number = 50,
  page: number = 1,
): Promise<{ users: FollowUser[] }> {
  return apiGet<{ users: FollowUser[] }>(
    `/clubhouse/users/${userId}/followers?page_size=${pageSize}&page=${page}`,
  );
}

export interface ClubhouseNotification {
  notification_id: number | null;
  message: string | null;
  time_created: string | null;
  type: number | null;
  user_profile: ChannelUser | null;
  channel: string | null;
}

/** Recent activity. Paginates by opaque cursor — the upstream replacement for
 *  `get_notifications` has no page numbers, so there is nothing to pass but the
 *  `next_cursor` handed back by the previous call. */
export function getClubhouseNotifications(
  nextCursor?: string,
): Promise<{ notifications: ClubhouseNotification[]; next_cursor: string | null }> {
  const query = nextCursor ? `?next_cursor=${encodeURIComponent(nextCursor)}` : '';
  return apiGet<{ notifications: ClubhouseNotification[]; next_cursor: string | null }>(
    `/clubhouse/notifications${query}`,
  );
}

export function updateClubhouseBio(bio: string): Promise<{ success: boolean }> {
  return apiPost<{ success: boolean }>('/clubhouse/me/bio', { bio });
}

export function updateClubhouseName(name: string): Promise<{ success: boolean }> {
  return apiPost<{ success: boolean }>('/clubhouse/me/name', { name });
}

/** Replace your profile picture with the two JPEGs `prepareProfilePhoto` makes:
 *  the square avatar crop and the uncropped full-size photo. */
export function uploadClubhousePhoto(photo: {
  avatar: Blob;
  full: Blob;
}): Promise<{ success: boolean; photo_url: string | null; photo_key: string | null }> {
  const form = new FormData();
  form.append('file', photo.avatar, 'avatar.jpg');
  form.append('full_file', photo.full, 'full.jpg');
  return apiPostForm('/clubhouse/me/photo', form);
}

export function updateClubhouseUsername(username: string): Promise<{ success: boolean }> {
  return apiPost<{ success: boolean }>('/clubhouse/me/username', { username });
}

export interface SocialClubSummary {
  social_club_id: string;
  name: string | null;
  description: string | null;
  slug: string | null;
  photo_url: string | null;
  num_members: number | null;
  num_live_channels: number | null;
  founder_name: string | null;
  recent_activity_summary: string | null;
  url: string | null;
  is_membership_open: boolean | null;
  waitlist_enabled: boolean | null;
  viewer_is_waitlisted: boolean | null;
}

export interface SocialClubDetail extends SocialClubSummary {
  waitlist_question_enabled: boolean | null;
  is_waitlist_answer_required: boolean | null;
  waitlist_question: string | null;
  is_member: boolean;
  is_admin: boolean;
  is_leader: boolean;
  can_join_waitlist: boolean;
  live_channels: Channel[];
}

export interface JoinHouseResult {
  success: boolean;
  waitlisted: boolean;
  message: string | null;
}

export function getClubhouseHouses(
  nextCursor?: string | null,
): Promise<{ houses: SocialClubSummary[]; next_cursor?: string | null }> {
  const query = nextCursor ? `?next_cursor=${encodeURIComponent(nextCursor)}` : '';
  return apiGet<{ houses: SocialClubSummary[]; next_cursor?: string | null }>(
    `/clubhouse/houses${query}`,
  );
}

export function getClubhouseHouse(
  houseRef: string,
  inviteCode?: string | null,
): Promise<SocialClubDetail> {
  const query = inviteCode ? `?invite_code=${encodeURIComponent(inviteCode)}` : '';
  return apiGet<SocialClubDetail>(
    `/clubhouse/houses/${encodeURIComponent(houseRef.trim())}${query}`,
  );
}

export function joinClubhouseHouse(
  socialClubId: string,
  opts?: { waitlist?: boolean; answer?: string | null },
): Promise<JoinHouseResult> {
  return apiPost<JoinHouseResult>(`/clubhouse/houses/${socialClubId}/join`, {
    waitlist: Boolean(opts?.waitlist),
    answer: opts?.answer ?? null,
  });
}

export function leaveClubhouseHouse(socialClubId: string): Promise<{ success: boolean }> {
  return apiPost<{ success: boolean }>(`/clubhouse/houses/${socialClubId}/leave`, {});
}

export function leaveClubhouseHouseWaitlist(socialClubId: string): Promise<{ success: boolean }> {
  return apiPost<{ success: boolean }>(`/clubhouse/houses/${socialClubId}/leave_waitlist`, {});
}

export interface TtsVoiceOption {
  name: string;
  gender?: string;
  locale?: string;
  label?: string;
}

export function getAgentTtsVoices(): Promise<TtsVoiceOption[]> {
  return apiGet<TtsVoiceOption[]>('/agent/tts/voices');
}
