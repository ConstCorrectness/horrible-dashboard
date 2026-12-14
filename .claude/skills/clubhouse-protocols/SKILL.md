---
name: clubhouse-protocols
description: Build, debug, or reverse-engineer Clubhouse API, PubNub PAMv3 signaling, and Agora RTC / WebRTC voice clients. Use whenever working with Clubhouse authentication, live rooms, stage promotion, mute state, chat, reactions, Houses, or WebRTC audio.
---

# Clubhouse Wire Protocols

Clubhouse has no public API. Any client must coordinate **three planes** simultaneously:

1. **Control Plane (HTTPS REST):** `https://www.clubhouseapi.com/api/*` (server-side `Authorization: Token <auth_token>`). Never expose `auth_token` to browser code.
2. **Signaling Plane (PubNub PAMv3):** `https://clubhouse.pubnubapi.com` (`subscribeKey: "sub-c-a4abea84-9ca3-11ea-8e71-f2b83ac9263d"`, `publishKey: "pub-c-6878d382-5ae6-4494-9099-f930f938868b"`). **Subscribe-only** from clients: publishing directly to PubNub is ignored by Clubhouse; all mutations go through HTTPS REST and fan back out over PubNub.
3. **Media Plane (Agora RTC / WebRTC):** App ID `938d7e95aeaa4f4ca1f416ab40a498d9`, `mode: "rtc"`, `codec: "vp8"`, joined with numeric Clubhouse `user_id` as Agora `uid`.

---

## 1. Dual Header Profiles & `CH-DeviceId` Continuity

Never share one header profile across SMS login and room APIs. Mixing them either triggers the hardware attestation gate on login or the per-feature version gate inside live rooms.

| Header | Auth-Flow Profile (`/start_phone_number_auth`, `/call_phone_number_auth`, `/complete_phone_number_auth` ONLY) | Room / Authed Profile (every other route) |
| --- | --- | --- |
| `User-Agent` | `clubhouse/android/clubdeck/2578` | `clubhouse/android/1039546` |
| `CH-AppVersion` | `24.01.02` | `26.12.03` |
| `CH-AppBuild` | `3375` | `1039546` |
| `CH-UserID` | `(null)` | `<user_id>` |
| `Authorization` | *(omit)* | `Token <auth_token>` |
| `CH-DeviceId` | Uppercase UUID v4 (persisted per session/install) | Same `CH-DeviceId` |
| `CH-Languages` | `en-US` | `en-US` |
| `CH-Locale` | `en_US` | `en_US` |
| `Accept` | `application/json` | `application/json` |
| `Accept-Language` | `en-US;q=1` | `en-US` |

### Why the split exists
- **Android `AttestationRequest` gate:** Standard Android `User-Agent: clubhouse/android/<build>` without Play Integrity + reCAPTCHA tokens (`tokens.integrity_response`, `tokens.rc_token`) fails `POST /start_phone_number_auth` with `400 {"success": false, "error_message": "login did not pass token validation!"}`. Clubhouse exempts `clubhouse/android/clubdeck/2578` (`24.01.02` / `3375`) server-side with **no TLS/JA3 fingerprint check** (plain `httpx` on Linux works).
- **How Clubdeck `2.6.5` hides its auth UA:** (1) decrypts `https://www.clubdeck.app/release/version.json` with `ncrypt-js` fallback key `"please provide a KEY in your .env file or config"`, (2) inspects `clubhouseapi.com`'s TLS cert for `issuer.O.includes("Google Trust Services")` and falls back to dead decoy `"clubhouse/android/2576"` under MITM proxies, (3) separates `clubdeckProfile` (auth calls only) from `profile` (all other calls), and (4) scrubs `userAgent = "clubhouse/android"` before writing `profile.json`.
- **`CH-DeviceId` binding:** Tokens belong to the device UUID that requested them. Always send the session's own `device_id` on every request (and adopt `deviceId` when importing a Clubdeck `profile.json`). Using an isolated `CH-DeviceId` also prevents e-SIM registration attempts from coupling to a phone's primary SIM account.
- **Per-feature room gate:** Stale `CH-AppVersion` / `CH-AppBuild` passes login, `/get_feed_v3`, `/join_channel` (as listener), `/send_channel_message`, and `/check_for_update` (`has_update: false` even when stale!), and out-of-room probes hit `400 Invalid channel ID` first. Inside a live room, stale builds fail:
  - `/audience_reply` → `400 "We're rolling out new room changes! Please upgrade your app on the App Store or Google Play."`
  - `/mute_speaker` → `400 "Sorry, they need to update their app before this feature will work on them!"` (checks the target `user_id`'s last-seen `CH-AppBuild`).
- **Bumping from a newer Android APK:** Run `aapt dump badging <apk>` and take `versionName` (`CH-AppVersion`) + numeric `versionCode` (`CH-AppBuild` and `User-Agent`). Verify in `classes*.dex` that the new build literal appears 3 times (once alongside `CH-AppBuild`) and the old build appears 0 times.

---

## 2. SMS / Voice Auth & Cloudflare Edge Rules

### `POST /start_phone_number_auth` (`{"phone_number": "<E.164>"}`)
Always returns `200` with `"success": true`, `"is_blocked": false`, and **`"send_rc_token": true` even when working**. Check `num_digits` and `previous_sequence` to diagnose silent no-shows:

| `200 OK` JSON shape | Actual behavior |
| --- | --- |
| `num_digits: 6` **and** `previous_sequence: <int>` | Matched existing account; 6-digit SMS dispatched. |
| `num_digits: 6` **only** (no `previous_sequence`) | Valid E.164 format, unregistered or mistyped country code (e.g. missing `+1`, duplicate `+11`, `+1` on non-NANP). Silent no-op; `/complete_phone_number_auth` immediately returns `is_verified: false`, `number_of_attempts_remaining: 0`, `"that code expired. request a new one."`. |
| Neither `num_digits` nor `previous_sequence` | Invalid / unassigned area code; silent no-op. |

- **Voice fallback:** `POST /call_phone_number_auth` (`{"phone_number": "<E.164>"}`) works under the same `_auth_flow_headers`.
- **Stateless completion:** `POST /complete_phone_number_auth` (`{"phone_number", "verification_code"}`) holds no client state from `start`, though codes are bound to the `CH-DeviceId` that requested them (a code from the mobile app returns `success: true, is_verified: false` with non-decrementing `number_of_attempts_remaining`).
- **Token validation & Cloudflare `503` throttle:** Cloudflare intermittently serves `503 "Application temporarily unavailable"` on `/me` and `/get_feed_v3` while all other routes work normally on the same IP, token, and `__cf_bm` cookie. Validate tokens with **`POST /get_profile` (`{"user_id": <id>}`)**, never `/me`.
- **3-way unauthenticated endpoint probe:**
  - `401` JSON + `Allow:` header → route exists (`Allow:` tells you `GET` vs `POST`).
  - `404` HTML → route removed upstream.
  - `503` Cloudflare HTML → edge rate/abuse block (back off; no client payload change bypasses it).

---

## 3. REST Endpoints, Schemas & Wire Traps

### Active Upstream Endpoints

- **Auth / Profile:** `POST /start_phone_number_auth`, `POST /call_phone_number_auth`, `POST /complete_phone_number_auth`, `POST /check_for_update` (`{}`), `POST /get_profile` (`{"user_id"}` or `{"username"}`), `POST /update_bio` (`{"bio"}`), `POST /update_name` (`{"name"}`), `POST /update_username` (`{"username"}`), `POST /update_photo` (**multipart, two JPEG parts**, as `DefaultUserRepo.updatePhoto` in the 26.12.03 client builds them: `file` = `avatar.jpg`, the square crop bounded to 1280px, and `full_file` = `full.jpg`, the uncropped image bounded to 2048px; no JSON `Content-Type`. `file` alone is refused with "Clubhouse now has photo histories with full size uploads. Please update your app" regardless of version headers (a request-shape check that `_UPGRADE_GATE` mislabels as stale headers); no `file` at all answers `"Empty image"`. Reply: `{success, photo_url, photo_key?, next_sequence?}`. **Still refused from this node as of 2026-12-09** even with both parts, real JPEGs, 26.12.03 headers and the client's full `User-Agent` `clubhouse/android/<build> (Android <x>; API <n>)` + `CH-DeviceModel` + `CH-Keyboards`; also with `CH-Session-Id`, `CH-Storefront-Country-Code` and guessed manufacturer header names. What remains is the client's manufacturer header (`Build.MANUFACTURER`), whose name is a PairIP-encrypted string (`libpairipcore.so`, filled into `VukxT` statics at runtime). Do not defeat PairIP to recover it. The other candidate is a session-level check (tokens here come from the Clubdeck 24.01.02 auth profile). Repeated calls trip a per-account `429` "high usage of this feature"), `POST /get_user_photo_history` (`{"user_id"}` → `photo_history[]` of `{thumbnail_url, full_photo_url, photo_key}`), `POST /set_profile_photo` (`{"photo_key"}`, e.g. `"<user_id>#<micros>"`; `"Photo not found."` otherwise), `POST /remove_photo`. Probed 2026-12-09.
- **Feed & Search:** `POST /get_feed_v3` (`{"next_cursor"?, "topic_key"?}`).
- **Room Lifecycle:** `POST /create_channel`, `POST /set_channel_title` (`{"channel", "title"}`), `POST /join_channel` (`{"channel"}`), `POST /get_channel` (`{"channel"}`), `POST /active_ping` (`{"channel"}`), `POST /leave_channel` (`{"channel"}`), `POST /end_channel` (`{"channel"}`).
- **Stage & Moderation:** `POST /audience_reply` (`{"channel", "raise_hands", "unraise_hands"}`), `POST /become_speaker` (`{"channel"}`), `POST /reject_speaker_invite` (`{"channel", "user_id"}`), `POST /invite_speaker` (`{"channel", "user_id"}`), `POST /uninvite_speaker` (`{"channel", "user_id"}`), `POST /make_moderator` (`{"channel", "user_id"}`), `POST /mute_speaker` (`{"channel", "is_muted", "user_id"}`), `POST /mute_other_speakers` (`{"channel"}`), `POST /block_from_channel` (`{"channel", "user_id"}`), `POST /update_handraise_queue_setting` (`{"channel", "handraise_queue_setting"}`), `GET /get_handraise_queue?channel=<id>`, `POST /invite_to_existing_channel` (`{"channel", "user_id"}`).
- **Chat & Reactions:** `GET /get_channel_messages?channel=<id>`, `POST /send_channel_message` (`{"channel", "message"}`), `POST /enable_channel_messages` / `POST /disable_channel_messages` (`{"channel"}`), `POST /set_chat_permission` (`{"channel", "chat_permission"}`), `POST /emoji_reaction` (`{"channel", "emoji"}`), `POST /gif_reaction` (`{"channel", "giphy_id", "target_user_id"?}`).
- **Room & Social Graph:** `POST /get_channel_audience` (`{"channel"}`), `GET /search_channel_users?channel=<id>&query=<q>`, `POST /search_users`, `GET /get_cofollows`, `GET /get_followers`, `GET /get_mutual_cofollows`, `GET /get_activities?next_cursor=<cursor>`, `POST /follow` / `POST /unfollow` (`{"user_id", "source"}`).
- **Houses (`social_club`):** `POST /get_user_social_clubs` (`{"user_id", "next_cursor"?}`), `POST /get_social_club` (`{"social_club_id"}` | `{"social_club_slug"}` | `{"invite_code"}`), `POST /join_social_club` (`{"social_club_id"}`), `POST /join_social_club_waitlist` (`{"social_club_id", "answer"?}`), `POST /leave_social_club` (`{"social_club_id"}`), `POST /leave_social_club_waitlist` (`{"social_club_id"}`).

### Retired `404` Routes (Do Not Call)
`/get_channels`, `/search_channels`, `/get_following`, `/get_notifications`, `/accept_speaker_invite`, `/update_is_muted`, `/unmute_speaker`, `/update_is_ask_to_join_allowed`, `/get_club`, `/get_club_members`, `/follow_club`, `/unfollow_club`, `/get_house*`, `/get_events`, `/edit_event`, `/delete_event`, `/get_online_friends`, `/make_channel_public`, `/make_channel_social`, `/update_skintone`, `/get_room_recap`, `/get_channel_shares`. Also `/search` (`limit_to_object_types`) rejects `CHANNEL`, `SOCIAL_CLUB`, `HOUSE`, and `CLUB`.

### Critical REST Wire Rules
- **Feed pagination (`POST /get_feed_v3`):** Must pass **`{"next_cursor": cursor}`** (`{"cursor": cursor}` is silently ignored and repeats page 1 of ~12 rooms). Extract channels from `items[].channel`, `items[].channels[]`, and `items[].items[].channel`. Room search must scan paginated `/get_feed_v3` results.
- **User search (`POST /search_users`):** Returns `user_id` as a **string** (coerce to `int`) and omits `is_following`. Use `POST /get_profile` (`{"username": handle}`) for exact `@handle` lookups (`notification_type > 0` indicates following).
- **`SourceLocation` enum codes (`POST /follow`, `/unfollow`, `/create_channel`):** Must send integer codes (`PROFILE=4`, `CHANNEL=5`, `SEARCH=9`, `HALLWAY=14`), never strings (`400 "A valid integer is required."`).
- **Single-room membership & read precondition:** `POST /join_channel` for Room B immediately removes the account from Room A upstream. Always tear down Room A **before** calling `join_channel`, and update `activeChannel` **immediately** when `join_channel` returns (before Agora/PubNub init). Room reads (`get_channel`, `get_channel_messages`, `get_channel_audience`, `search_channel_users`) require active membership (`400`, with `should_leave: true` on `get_channel`), whereas `audience_reply` returns `200` as a no-op even after leaving.
- **Raw `join_channel` null fields:** Top-level `user_id`, `num_speakers`, and `num_all` may be `null` (`user_profile_id` holds your ID; derive counts from `users[]`), and `rtm_token` is `""`.
- **Two-step room creation (`POST /create_channel`):** Accepts `is_private`, `privacy_level` (`"public" | "friend" | "friend_of_friend" | "house"` — `"private"` and `"social"` are invalid), `source: 5`, `chat_permission`, `handraise_queue_setting`, and **must send `is_chat_enabled: true`** (or even the host gets `can_post_to_chat: false`). It has **no `topic` field**; call `POST /set_channel_title` afterwards (best-effort; can fail with `400 "Invalid operation"` at `t=0`).
- **Heartbeat & sign-out:** Poll `POST /active_ping` every `30s`; leave immediately on `should_leave: true`. On sign-out, call `POST /leave_channel` **before** deleting credentials (there is no upstream logout endpoint).
- **Stage access modes (`handraise_queue_setting`):**
  - `0` (**Open Stage**, `is_handraise_enabled: false`): Listeners join via `POST /become_speaker`. When `user_capabilities.auto_mod.must_request_stage` is `true`, `/become_speaker` queues the request and returns **HTTP `400`** `{"success": false, "error_message": "Your request was sent to the host", "error_code": "channel_routed_to_queue"}` — treat this as a successful queued state.
  - `1` (**Invite Only / Locked**, `is_handraise_enabled: false`): Moderator `POST /invite_speaker` → invitee `POST /become_speaker` (no moderator ID).
  - `2` (**Everyone**) / `3` (**Followed by Speakers**): Listeners use `POST /audience_reply`. `GET /get_handraise_queue` is `GET`-only and **moderator-only** (`400 "Invalid request."` for listeners).
  - **Queue-accept race:** If a moderator already promoted you from the queue, calling `POST /become_speaker` returns `400 {"success": false, "error_message": ""}`. Probe `POST /join_channel` to check `users[].is_speaker` and get speaker tokens.
- **Houses (`social_club`) & 64-bit IDs:** `social_club_id` is a 19-digit signed integer exceeding JS `Number.MAX_SAFE_INTEGER` (`9007199254740991`); keep it as a decimal `string` across JSON ↔ TS boundaries and convert to `int` only when posting upstream. When `chat_permission: 3` or `chat_post_block` blocks chat (`can_post_to_chat: false`), joining an open House via `POST /join_social_club` and refreshing `POST /get_channel` unlocks chat in place.
- **Chat, reactions & Unicode:**
  - `GET /get_channel_messages` defaults to **newest-first** (reverse it, or pass `is_chronological_order=true` for oldest-first from `t=0`).
  - `POST /send_channel_message` (~280 char limit): `400 "Invalid channel ID"` (nonexistent), `400 "cannot send message"` (not in room or `can_post_to_chat: false`), `429 "Less is more! Please wait a bit and try again."` (space sends ≥3 s, retry 5 s / 10 s), `400 "Looks like that's been said already!"` (duplicate).
  - `POST /emoji_reaction`: upstream performs **no emoji validation** and fans out arbitrary strings verbatim; validate/cap length on client & server.
  - `POST /gif_reaction`: takes a validated `giphy_id` + optional `target_user_id`; restrict incoming GIF URLs to HTTPS allowlisted hosts (`giphy.com`, `tenor.com`, `tenor.co`, `clubhouse.com`, `clubhouseapi.com`, `clubhouse-prod.s3.amazonaws.com`).
  - Badge-letter display names (`POST /update_name`): Regional Indicator Symbols (`U+1F1E6`–`U+1F1FF`) separated by `U+200B` (zero-width space) so pairs do not ligate into flags.

---

## 4. PubNub PAMv3 Real-Time Signaling

- Apply `pubnub_token` (base64url CBOR PAMv3) via `pubnub.setToken(token)` — **never** `authKey`.
- **Token size pitfall:** Listeners without chat get a `368`-char token (`pubnub_heartbeat_value: 30`, `interval: 14`); speakers **and listeners with `can_post_to_chat: true`** both get a `444`-char token (`heartbeat_value: 20`, `interval: 9`). **Never use `pubnub_token.length > 400` to detect speaker role** — use `users[].is_speaker`.
- **Subscribe to 4 channels:**
  - `channel_all.<channel>` (room broadcasts)
  - `channel_user.<channel>.<myUserId>` (private room-scoped messages)
  - `users.<myUserId>` (account-wide messages)
  - `channel_speakers.<channel>` (add on join if speaker, or in `upgradeToSpeaker`)
- **Critical payload asymmetries:**
  - `add_speaker` / `make_speaker` / `accept_speaker_invite` / `make_moderator` → target ID may be in `user_profile.user_id`, **`user_profile_id`**, or `user_id`.
  - `remove_speaker` → **demotes speaker back to audience** (`is_speaker: false`), does **not** remove them from the room.
  - `invite_speaker` (on `channel_user.<ch>.<uid>`) → carries `from_user_id`, `from_name`, `from_photo_url` with **no `user_id`** (recipient is implied by channel).
  - `mute_speaker` (on `channel_user.<ch>.<uid>`) → often carries **neither `user_id` nor `is_muted`**; default `is_muted` to `true` and treat `channel_user.*` / `users.*` with missing target ID as targeting self.
  - `new_channel_reaction` → sender is **`action_user_profile`** (not `user_profile`). When scanning reaction payloads for GIF URLs, **skip `action_user_profile` / `*photo*` / `*avatar*`**, because the sender's `photo_url` sits on Clubhouse's CDN allowlist.

---

## 5. Agora RTC, Native Mute & WebRTC Opus BUNDLE Fix

- **Agora token privilege tiers:**
  - Audience token = **159 chars** (subscriber-only). **Do not call `client.publish()`** while joined as audience — it fails at the SFU or poisons `localTrackMap`.
  - Speaker token = **175 chars** (publisher + subscriber).
- **In-place stage promotion (`upgradeToSpeaker`):**
  1. Obtain fresh `token` (175 chars) + `pubnub_token` (444 chars) from `POST /become_speaker` or `POST /join_channel`.
  2. `pubnub.setToken(pubnub_token)` + `pubnub.subscribe({ channels: [\`channel_speakers.${channel}\`] })`.
  3. `await client.renewToken(agoraToken)`.
  4. Ensure WebRTC BUNDLE SDP fix is installed, then `await client.publish(localAudioTrack)` and `await localAudioTrack.setMuted(shouldMute)`.
  5. Handle Agora `token-privilege-will-expire` and `token-privilege-did-expire` by calling `POST /join_channel` and renewing both PubNub and Agora tokens.
- **Stage self-mute vs. moderator remote-mute (`agora_native_mute: true`):**
  - There is **no `/unmute_speaker`** (`404`), and `POST /mute_speaker` is a **one-way moderator remote-mute** that ignores `is_muted: false` and echoes `{"action": "mute_speaker"}` on `channel_user.<ch>.<uid>` ~120 ms later (snapping you back to muted).
  - Use **`localAudioTrack.setMuted(boolean)`** for stage self-mute/unmute (peers receive Agora `user-info-updated` `"mute-audio"` / `"unmute-audio"`), while still honoring incoming PubNub `mute_speaker` events.
- **Remote audio & WebAudio rules:**
  - After `client.join()`, loop over `client.remoteUsers` and call `await client.subscribe(u, 'audio')` per user (`u.audioTrack` is `undefined` until subscribed), deduplicating by `MediaStreamTrack.id` before tapping audio.
  - Never `audioCtx.close()` a shared `AudioContext` on leave, retain `MediaStreamAudioSourceNode` references against Chromium Oilpan GC, and tear down the old room **before** `join_channel` (never call `leaveRoom` inside `joinRoom`'s own serialized `catch`).

### Chromium 130+ / Electron 44 Opus BUNDLE SDP Collision Fix

`agora-rtc-sdk-ng@4.24.4` emits mismatched `a=fmtp:111` (`sprop-stereo=1;stereo=1` on some `m=audio` sections only) and `a=rtcp-fb:111 transport-cc` lines across `a=group:BUNDLE` sections, causing `ValidateBundleSettings` to fail with `INVALID_PARAMETER: A BUNDLE group contains a codec collision between {payload_type: 111, ...}`. Call this before `AgoraRTC.createClient()`:

```ts
function parseFmtp(raw: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const part of raw.split(';')) {
    const t = part.trim();
    if (!t) continue;
    const eq = t.indexOf('=');
    map.set(eq === -1 ? t : t.slice(0, eq).trim(), eq === -1 ? '' : t.slice(eq + 1).trim());
  }
  return map;
}

export function harmonizeBundledSdp(sdp: string): string {
  if (!sdp.includes('a=group:BUNDLE')) return sdp;
  const eol = sdp.includes('\r\n') ? '\r\n' : '\n';
  const sections: string[][] = [[]];
  for (const line of sdp.split(/\r?\n/)) {
    if (line.startsWith('m=')) sections.push([line]);
    else sections[sections.length - 1].push(line);
  }
  if (sections.length <= 2) return sdp;

  const fmtpByPt = new Map<string, Map<string, string>>();
  const rtcpFbByPt = new Map<string, string[]>();
  for (let i = 1; i < sections.length; i++) {
    for (const line of sections[i]) {
      const fm = /^a=fmtp:(\d+)\s+(.+)$/.exec(line);
      if (fm) {
        const params = parseFmtp(fm[2]);
        const cur = fmtpByPt.get(fm[1]);
        if (!cur) fmtpByPt.set(fm[1], params);
        else for (const [k, v] of [...cur.entries()]) if (params.get(k) !== v) cur.delete(k);
        continue;
      }
      const fb = /^a=rtcp-fb:(\d+)\s+(.+)$/.exec(line);
      if (fb) {
        const list = rtcpFbByPt.get(fb[1]) ?? [];
        if (!list.includes(fb[2].trim())) list.push(fb[2].trim());
        rtcpFbByPt.set(fb[1], list);
      }
    }
  }

  for (let i = 1; i < sections.length; i++) {
    const sec = sections[i];
    const pts = new Set(sec.map((l) => /^a=rtpmap:(\d+)\s+/.exec(l)?.[1]).filter(Boolean) as string[]);
    if (!pts.size) continue;
    const hasFmtp = new Set(sec.map((l) => /^a=fmtp:(\d+)\s+/.exec(l)?.[1]).filter(Boolean) as string[]);
    const out: string[] = [];
    const doneFb = new Set<string>();
    const doneFm = new Set<string>();
    const fmtpLine = (pt: string) => {
      const m = fmtpByPt.get(pt);
      if (!m || !m.size || doneFm.has(pt)) return null;
      doneFm.add(pt);
      return `a=fmtp:${pt} ${[...m.entries()].map(([k, v]) => (v === '' ? k : `${k}=${v}`)).join(';')}`;
    };
    for (const line of sec) {
      const rm = /^a=rtpmap:(\d+)\s+/.exec(line);
      if (rm) {
        out.push(line);
        if (!doneFb.has(rm[1])) {
          doneFb.add(rm[1]);
          for (const fb of rtcpFbByPt.get(rm[1]) ?? []) out.push(`a=rtcp-fb:${rm[1]} ${fb}`);
        }
        if (!hasFmtp.has(rm[1])) {
          const ins = fmtpLine(rm[1]);
          if (ins) out.push(ins);
        }
        continue;
      }
      const fb = /^a=rtcp-fb:(\d+)\s+/.exec(line);
      if (fb && pts.has(fb[1])) continue;
      const fm = /^a=fmtp:(\d+)\s+/.exec(line);
      if (fm && fmtpByPt.has(fm[1])) {
        const ins = fmtpLine(fm[1]);
        if (ins) out.push(ins);
        continue;
      }
      out.push(line);
    }
    sections[i] = out;
  }
  return sections.map((s) => s.join(eol)).join(eol);
}

export function installWebRtcBundleFix(): void {
  if (typeof RTCPeerConnection === 'undefined') return;
  const proto = RTCPeerConnection.prototype as RTCPeerConnection & { __bundleFix?: boolean };
  if (proto.__bundleFix) return;
  const origRemote = proto.setRemoteDescription;
  proto.setRemoteDescription = function (desc: RTCSessionDescriptionInit) {
    return origRemote.call(
      this,
      desc?.sdp ? { type: desc.type, sdp: harmonizeBundledSdp(desc.sdp) } : desc,
    );
  };
  const origLocal = proto.setLocalDescription;
  proto.setLocalDescription = function (desc?: RTCLocalSessionDescriptionInit) {
    return origLocal.call(
      this,
      desc?.sdp ? { ...desc, sdp: harmonizeBundledSdp(desc.sdp) } : desc,
    );
  };
  proto.__bundleFix = true;
}
```
