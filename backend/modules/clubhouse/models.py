from enum import Enum
from typing import Annotated, Any

import regex
from pydantic import BaseModel, StringConstraints, field_validator

# E.164, e.g. +15551234567
PhoneNumber = Annotated[str, StringConstraints(pattern=r"^\+\d{7,15}$")]
VerificationCode = Annotated[str, StringConstraints(pattern=r"^\d{4,8}$")]


class StartAuthRequest(BaseModel):
    phone_number: PhoneNumber


class CompleteAuthRequest(BaseModel):
    phone_number: PhoneNumber
    verification_code: VerificationCode


class TokenConnectRequest(BaseModel):
    """Connect an existing Clubhouse session by its auth token."""

    auth_token: str
    user_id: int
    # Token may be bound to the device it was issued for; pass it through if known.
    device_id: str | None = None


class ClubdeckAvailability(BaseModel):
    """Whether a local Clubdeck session can be imported, for the widget's button.

    ``username``/``name`` preview *whose* session would be imported so the button
    can say so; they are never a credential.  ``reason`` explains an unavailable
    one (Clubdeck not installed, present but signed out, unreadable file).
    """

    available: bool
    username: str | None = None
    name: str | None = None
    reason: str | None = None


class StartAuthResult(BaseModel):
    success: bool


class ClubhouseStatus(BaseModel):
    """Connection status for the widget. Never includes the auth token."""

    connected: bool
    user_id: int | None = None
    username: str | None = None
    name: str | None = None
    photo_url: str | None = None


# --- Browse models (lean projections of Clubhouse's larger responses) ---


class ChannelUser(BaseModel):
    user_id: int | None = None
    name: str | None = None
    username: str | None = None
    photo_url: str | None = None
    is_speaker: bool | None = None
    is_moderator: bool | None = None


class Club(BaseModel):
    social_club_id: str | None = None
    name: str | None = None
    photo_url: str | None = None


class FeedTopic(BaseModel):
    key: str
    display_name: str


class Channel(BaseModel):
    channel: str | None = None
    topic: str | None = None
    num_speakers: int | None = None
    num_all: int | None = None
    club: Club | None = None
    users: list[ChannelUser] = []
    handraise_queue_setting: int | None = None
    is_handraise_enabled: bool | None = None
    url: str | None = None
    is_trending: bool | None = None
    is_chat_enabled: bool | None = None
    is_room_chat_available: bool | None = None
    chat_permission: Any = None
    chat_post_block: Any = None
    user_capabilities: dict[str, Any] | None = None
    is_club_member: bool | None = None
    is_club_follower: bool | None = None
    is_club_admin: bool | None = None
    is_club_pending_accept: bool | None = None


class ChannelList(BaseModel):
    channels: list[Channel] = []
    next_cursor: str | None = None
    available_topics: list[FeedTopic] = []


class FollowUser(BaseModel):
    user_id: int | None = None
    name: str | None = None
    username: str | None = None
    photo_url: str | None = None


class FollowingList(BaseModel):
    users: list[FollowUser] = []


class JoinChannelResult(BaseModel):
    success: bool
    channel_id: int | None = None
    channel: str | None = None
    token: str | None = None
    rtm_token: str | None = None
    pubnub_token: str | None = None
    pubnub_origin: str | None = None
    pubnub_heartbeat_value: int | None = None
    pubnub_heartbeat_interval: int | None = None
    pubnub_enable: bool | None = None
    agora_native_mute: bool | None = None
    user_id: int | None = None
    # Whether this room takes chat at all, and who may write in it.  Clubhouse
    # decides both, and rejects a write with a bare ``cannot send message`` --
    # so a pane that does not carry these has no way to tell "chat is off in
    # this room" from "the send broke", and shows the same failed toast for both.
    is_chat_enabled: bool | None = None
    is_room_chat_available: bool | None = None
    chat_permission: Any = None
    chat_permission_options: Any = None
    chat_post_block: Any = None
    is_club_member: bool | None = None
    is_club_follower: bool | None = None
    is_club_admin: bool | None = None
    is_club_pending_accept: bool | None = None
    # Per-*user* verdicts for this room, computed by Clubhouse.  Its
    # ``can_post_to_chat`` is the field that answers "may I write here", which
    # the room-level flags above do not: a room can have chat on and still
    # refuse this account.
    user_capabilities: dict[str, Any] | None = None
    # The room's own menus, served by Clubhouse with their wire values and
    # labels.  Carried so the pane renders what this room actually offers
    # instead of a hardcoded list that drifts from it.
    handraise_queue_setting: int | None = None
    handraise_queue_options: list[dict[str, Any]] | None = None
    is_handraise_enabled: bool | None = None
    is_handraise_available: bool | None = None
    emoji_reaction_options: list[str] | None = None
    # Full room roster & metadata returned by Clubhouse's /join_channel, so the
    # pane knows every speaker, moderator, and listener (including our own
    # is_speaker role) immediately upon joining instead of waiting for /get_channel.
    topic: str | None = None
    num_speakers: int | None = None
    num_all: int | None = None
    club: Club | None = None
    users: list[ChannelUser] = []


class MuteRequest(BaseModel):
    is_muted: bool


class HandRequest(BaseModel):
    raise_hands: bool


class RoomAudience(str, Enum):
    """Who can see a new room: Clubhouse's ``privacy_level`` choices.

    Read off the 26.08.30 room-setup screen.  ``house`` is a fourth value but
    needs a ``social_club_id``, which we have no picker for, and anything else
    (``private``, ``social``) is refused with ``"x" is not a valid choice``.
    """

    public = "public"
    friends = "friend"
    friends_of_friends = "friend_of_friend"


class CreateChannelRequest(BaseModel):
    topic: str = ""
    audience: RoomAudience = RoomAudience.public


class InviteUserRequest(BaseModel):
    user_id: int


class SendChannelMessageRequest(BaseModel):
    channel: str
    message: str


class HandraisePermission(str, Enum):
    """Who may raise a hand, named rather than numbered.

    Clubhouse's ``handraise_queue_setting`` is a bare int whose values differ
    from the ones the retired ``update_is_ask_to_join_allowed`` took (that one
    used 1 for "everyone"; here 1 means LOCKED).  Passing the old number
    straight through would lock the room while the UI said "everyone" — no
    error, just the opposite policy — so the wire int is only ever produced by
    the mapping in ``routes._HANDRAISE_QUEUE_SETTING``.
    """

    open_mic = "open_mic"
    locked = "locked"
    everyone = "everyone"
    followed_by_speakers = "followed_by_speakers"


class HandraiseSettingsRequest(BaseModel):
    is_enabled: bool
    handraise_permission: HandraisePermission = HandraisePermission.everyone


class UpdateTopicRequest(BaseModel):
    topic: str


class ChatSettingsRequest(BaseModel):
    enable_chat: bool


class ChatPermission(str, Enum):
    """Who may write in room chat, named for the same reason as
    HandraisePermission: the wire value is a bare int (``routes._CHAT_PERMISSION``).
    """

    everyone = "everyone"
    host_followers = "host_followers"
    trusted_followers = "trusted_followers"


class ChatPermissionRequest(BaseModel):
    chat_permission: ChatPermission


# A reaction may be any emoji or any short string — not only the room's offered
# ``emoji_reaction_options``. Clubhouse's server draws whatever string arrives as if it
# were a glyph, so a text value floats across every participant's screen; that is now
# allowed on purpose (custom text reactions). What stays refused is the shape no
# reaction needs: a long payload, or control characters (newlines, bidi overrides)
# that let a string lay itself out as something other than one line of text.
MAX_REACTION_LEN = 64
_CONTROL = regex.compile(r"[\p{Cc}\p{Bidi_Control}\u2028\u2029]")


class ReactionRequest(BaseModel):
    emoji: str

    @field_validator("emoji")
    @classmethod
    def _must_be_short_line(cls, v: str) -> str:
        v = v.strip()
        if not v:
            raise ValueError("reaction must not be empty")
        if len(v) > MAX_REACTION_LEN:
            raise ValueError(f"reaction is longer than {MAX_REACTION_LEN} characters")
        if _CONTROL.search(v):
            raise ValueError("reaction must be one line of plain text")
        return v


# A GIF reaction is sent by Giphy id (Clubhouse's ``/gif_reaction`` endpoint), not a
# URL — so the id is validated as Giphy's own alphanumeric token. This keeps the send
# side to real Giphy assets: a free-form URL can never be published to a room as a
# GIF through this client.
_GIPHY_ID = regex.compile(r"^[A-Za-z0-9]{6,64}$")


class GifReactionRequest(BaseModel):
    giphy_id: str
    # Null (the default) is a room-wide reaction; a user id aims it at one person.
    target_user_id: int | None = None

    @field_validator("giphy_id")
    @classmethod
    def _must_be_giphy_id(cls, v: str) -> str:
        v = v.strip()
        if not _GIPHY_ID.match(v):
            raise ValueError("giphy_id must be a Giphy id, not a URL or text")
        return v


class UninviteSpeakerRequest(BaseModel):
    user_id: int


class MakeModeratorRequest(BaseModel):
    user_id: int


class BlockChannelUserRequest(BaseModel):
    user_id: int


class RejectSpeakerInviteRequest(BaseModel):
    user_id: int


class NotificationItem(BaseModel):
    notification_id: int | None = None
    message: str | None = None
    time_created: str | None = None
    type: int | None = None
    user_profile: ChannelUser | None = None
    channel: str | None = None


class NotificationsList(BaseModel):
    notifications: list[NotificationItem] = []


class UpdateBioRequest(BaseModel):
    bio: str


class UpdateNameRequest(BaseModel):
    name: str


class UpdateUsernameRequest(BaseModel):
    username: str


class SocialClubSummary(BaseModel):
    social_club_id: str
    name: str | None = None
    description: str | None = None
    slug: str | None = None
    photo_url: str | None = None
    num_members: int | None = None
    num_live_channels: int | None = None
    founder_name: str | None = None
    recent_activity_summary: str | None = None
    url: str | None = None
    is_membership_open: bool | None = None
    waitlist_enabled: bool | None = None
    viewer_is_waitlisted: bool | None = None


class SocialClubList(BaseModel):
    houses: list[SocialClubSummary] = []
    next_cursor: str | None = None


class SocialClubDetail(SocialClubSummary):
    waitlist_question_enabled: bool | None = None
    is_waitlist_answer_required: bool | None = None
    waitlist_question: str | None = None
    is_member: bool = False
    is_admin: bool = False
    is_leader: bool = False
    can_join_waitlist: bool = False
    live_channels: list[Channel] = []


class JoinHouseRequest(BaseModel):
    waitlist: bool = False
    answer: str | None = None


class JoinHouseResult(BaseModel):
    success: bool
    waitlisted: bool = False
    message: str | None = None
