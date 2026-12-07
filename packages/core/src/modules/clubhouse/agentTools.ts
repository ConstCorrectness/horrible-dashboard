/**
 * Agent tool definitions for the Clubhouse module.
 *
 * Exposes full query and control capabilities over the connected Clubhouse account,
 * live audio rooms, user profiles, following list and chat.
 */
import type { AgentToolDecl } from '../../registry';
import {
  disconnectClubhouse,
  getClubhouseChannelChat,
  getClubhouseChannelDetails,
  getClubhouseChannels,
  getClubhouseFollowing,
  getClubhouseHouse,
  getClubhouseHouses,
  getClubhouseStatus,
  getClubhouseUserProfile,
  joinClubhouseHouse,
  leaveClubhouseHouse,
  searchClubhouseChannels,
  searchClubhouseUsers,
  sendChannelMessage,
} from './api';

export const clubhouseAgentTools: AgentToolDecl[] = [
  {
    name: 'clubhouse.status',
    description:
      'Read the connected Clubhouse account status (name, username, user ID, connected state).',
    sideEffect: false,
    handler: async () => {
      const status = await getClubhouseStatus();
      return status;
    },
  },
  {
    name: 'clubhouse.listRooms',
    description:
      'List all currently active live Clubhouse audio rooms with topics, channels, active speakers, and member counts.',
    sideEffect: false,
    handler: async () => {
      const res = await getClubhouseChannels({ pages: 8 });
      const rooms = res.channels || [];
      return { count: rooms.length, hasMore: Boolean(res.next_cursor), rooms };
    },
  },
  {
    name: 'clubhouse.searchRooms',
    description:
      'Deep-search live Clubhouse audio rooms across the full hallway feed by topic, club/house, speaker name/@username, or room URL/ID.',
    params: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Topic, speaker, club, or room link/ID to search' },
      },
      required: ['query'],
    },
    sideEffect: false,
    handler: async (args: Record<string, unknown>) => {
      const query = String(args.query || '').trim();
      if (!query) return { error: 'Search query cannot be empty' };
      const res = await searchClubhouseChannels(query, 12);
      return { count: res.channels.length, rooms: res.channels };
    },
  },
  {
    name: 'clubhouse.getChannelDetails',
    description:
      'Fetch detailed information about a specific Clubhouse room / channel, including who is on stage, in the audience, and room topic.',
    params: {
      type: 'object',
      properties: {
        channel: { type: 'string', description: 'The unique channel identifier / room ID' },
      },
      required: ['channel'],
    },
    sideEffect: false,
    handler: async (args: Record<string, unknown>) => {
      const channel = String(args.channel || '');
      if (!channel) return { error: 'channel argument is required' };
      const details = await getClubhouseChannelDetails(channel);
      return details;
    },
  },
  {
    name: 'clubhouse.getUserProfile',
    description:
      'Query a Clubhouse user profile by their numeric user_id. Returns full bio, display name, username, Twitter/Instagram handles, follower count, and clubs.',
    params: {
      type: 'object',
      properties: {
        userId: { type: 'number', description: 'The numeric user ID of the Clubhouse user' },
      },
      required: ['userId'],
    },
    sideEffect: false,
    handler: async (args: Record<string, unknown>) => {
      const userId = Number(args.userId);
      if (!userId || isNaN(userId)) return { error: 'Valid numeric userId is required' };
      const profile = await getClubhouseUserProfile(userId);
      return profile;
    },
  },
  {
    name: 'clubhouse.searchUsers',
    description: 'Search for Clubhouse users by display name, username, or topic keywords.',
    params: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Name or username search query' },
      },
      required: ['query'],
    },
    sideEffect: false,
    handler: async (args: Record<string, unknown>) => {
      const query = String(args.query || '');
      if (!query.trim()) return { error: 'Search query cannot be empty' };
      const res = await searchClubhouseUsers(query);
      return { count: res.users.length, users: res.users };
    },
  },
  {
    name: 'clubhouse.getFollowing',
    description: 'Get the list of Clubhouse users currently followed by the connected account.',
    sideEffect: false,
    handler: async () => {
      const res = await getClubhouseFollowing();
      const following = res.users || [];
      return { count: following.length, following };
    },
  },
  {
    name: 'clubhouse.getChat',
    description:
      'Read the recent live text comments and chat messages in an active Clubhouse channel.',
    params: {
      type: 'object',
      properties: {
        channel: { type: 'string', description: 'The room channel ID' },
      },
      required: ['channel'],
    },
    sideEffect: false,
    handler: async (args: Record<string, unknown>) => {
      const channel = String(args.channel || '');
      if (!channel) return { error: 'channel argument is required' };
      const res = await getClubhouseChannelChat(channel);
      return { count: res.comments.length, comments: res.comments };
    },
  },
  {
    name: 'clubhouse.sendMessage',
    description: 'Post a text chat message into a live Clubhouse audio room.',
    params: {
      type: 'object',
      properties: {
        channel: { type: 'string', description: 'The room channel ID' },
        message: { type: 'string', description: 'Text message to post into the room chat' },
      },
      required: ['channel', 'message'],
    },
    sideEffect: true,
    handler: async (args: Record<string, unknown>) => {
      const channel = String(args.channel || '');
      const message = String(args.message || '');
      if (!channel || !message.trim()) return { error: 'channel and message are required' };
      const res = await sendChannelMessage(channel, message);
      return res;
    },
  },
  {
    name: 'clubhouse.listHouses',
    description: 'List the Clubhouse Houses (social clubs) the connected account belongs to.',
    sideEffect: false,
    handler: async () => {
      const res = await getClubhouseHouses();
      return { count: res.houses.length, houses: res.houses, next_cursor: res.next_cursor ?? null };
    },
  },
  {
    name: 'clubhouse.getHouse',
    description:
      'Fetch details, membership status, waitlist rules, and live rooms for a Clubhouse House by social_club_id or slug.',
    params: {
      type: 'object',
      properties: {
        houseRef: {
          type: 'string',
          description: 'The numeric social_club_id string or house URL slug (e.g. big-bitcoin-and-stuff)',
        },
        inviteCode: {
          type: 'string',
          description: 'Optional invite code if looking up via invite link',
        },
      },
      required: ['houseRef'],
    },
    sideEffect: false,
    handler: async (args: Record<string, unknown>) => {
      const houseRef = String(args.houseRef || '').trim();
      if (!houseRef) return { error: 'houseRef argument is required' };
      const inviteCode = args.inviteCode ? String(args.inviteCode).trim() : null;
      return getClubhouseHouse(houseRef, inviteCode);
    },
  },
  {
    name: 'clubhouse.joinHouse',
    description:
      'Join a Clubhouse House (social club) or its waitlist so the account has house membership in its rooms.',
    params: {
      type: 'object',
      properties: {
        socialClubId: { type: 'string', description: 'The 64-bit social_club_id string' },
        waitlist: {
          type: 'boolean',
          description: 'Set true to join the waitlist when the house is not open membership',
        },
        answer: {
          type: 'string',
          description: 'Optional answer to the house waitlist question',
        },
      },
      required: ['socialClubId'],
    },
    sideEffect: true,
    handler: async (args: Record<string, unknown>) => {
      const socialClubId = String(args.socialClubId || '').trim();
      if (!socialClubId) return { error: 'socialClubId argument is required' };
      return joinClubhouseHouse(socialClubId, {
        waitlist: Boolean(args.waitlist),
        answer: typeof args.answer === 'string' ? args.answer : null,
      });
    },
  },
  {
    name: 'clubhouse.leaveHouse',
    description: 'Leave a Clubhouse House (social club) by social_club_id.',
    params: {
      type: 'object',
      properties: {
        socialClubId: { type: 'string', description: 'The 64-bit social_club_id string' },
      },
      required: ['socialClubId'],
    },
    sideEffect: true,
    handler: async (args: Record<string, unknown>) => {
      const socialClubId = String(args.socialClubId || '').trim();
      if (!socialClubId) return { error: 'socialClubId argument is required' };
      return leaveClubhouseHouse(socialClubId);
    },
  },
  {
    name: 'clubhouse.disconnect',
    description: 'Disconnect the connected Clubhouse account (clears the server-side token).',
    sideEffect: true,
    handler: async () => disconnectClubhouse(),
  },
];
