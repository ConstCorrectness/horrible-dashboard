//! The node's HTTP surface, as this client needs it.
//!
//! The native client talks to **the backend already running on this machine** —
//! the same one the browser pane uses — rather than to a match server directly.
//! That is not a shortcut: identity, the map catalogue and the peer fabric all
//! live there, and `channel.py` takes the player's name from the backend's
//! signed-in account and ignores anything the client sends. Pointing at the node
//! means the native client inherits the session for free and there is no second
//! sign-in to build.
//!
//! Only three reads are needed to stand a world up: what the map is, its cube
//! grid, and the weapon numbers. All three are **served**, never duplicated in
//! Rust — the same rule the TS client follows for `plane_order`, and for the same
//! reason: a hardcoded copy is a divergence that produces no error.

use serde::{Deserialize, Deserializer, Serialize};

use crate::console::Definitions;
use std::io::Read;
use std::time::Duration;

/// Read a field that may arrive as `null`, falling back to `T::default()`.
///
/// **`#[serde(default)]` does not cover this**, and the difference is exactly the
/// kind of thing that only shows up against a real server: `default` applies when
/// a key is *absent*, while an explicit `null` is a present key with a value of
/// the wrong type, and serde rejects it. The node's `MapInfo` sends
/// `"yaw": null` on every `light` entity — optional in Python, absent in nothing
/// — so a client without this fails to parse **every real map** while passing
/// every hand-written fixture.
fn null_as_default<'de, D, T>(d: D) -> Result<T, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de> + Default,
{
    Ok(Option::<T>::deserialize(d)?.unwrap_or_default())
}

const TIMEOUT: Duration = Duration::from_secs(20);

/// A sign-in that has been started, and how to finish and ask about it.
#[derive(Debug, Clone, PartialEq)]
pub enum AuthStart {
    /// Open `url`; the provider sends the browser back to the server.
    Web { url: String, retrieval_code: String },
    /// Go to `url` and type `user_code`.
    Device {
        url: String,
        user_code: String,
        device_code: String,
        /// Seconds between asks, as the provider requires.
        interval: u64,
    },
}

impl AuthStart {
    pub fn url(&self) -> &str {
        match self {
            AuthStart::Web { url, .. } | AuthStart::Device { url, .. } => url,
        }
    }

    pub fn user_code(&self) -> Option<&str> {
        match self {
            AuthStart::Device { user_code, .. } => Some(user_code),
            AuthStart::Web { .. } => None,
        }
    }

    pub fn interval(&self) -> u64 {
        match self {
            AuthStart::Device { interval, .. } => *interval,
            AuthStart::Web { .. } => 2,
        }
    }
}

/// An account on the game server.
#[derive(Debug, Clone, Default, PartialEq, serde::Deserialize)]
pub struct Account {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub display_name: String,
    /// The unique username; absent until one is chosen.
    #[serde(default)]
    pub handle: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum AuthPoll {
    Pending,
    Done { token: String, account: Account },
    Failed(String),
}

/// One answer from a sign-in poll route: `{pending}`, `{token, account}` or
/// `{error}`. A provider's "slow down" arrives as pending **with** an error,
/// and is pending.
pub fn parse_poll(v: &serde_json::Value) -> AuthPoll {
    if let Some(token) = v["token"].as_str().filter(|t| !t.is_empty()) {
        return AuthPoll::Done {
            token: token.to_string(),
            account: serde_json::from_value(v["account"].clone()).unwrap_or_default(),
        };
    }
    if v["pending"].as_bool().unwrap_or(false) {
        return AuthPoll::Pending;
    }
    match v["error"].as_str() {
        Some(why) => AuthPoll::Failed(why.to_string()),
        None => AuthPoll::Pending,
    }
}

/// A 409's `detail`: why the server said no.
fn refusal(res: ureq::Response) -> String {
    res.into_json::<serde_json::Value>()
        .ok()
        .and_then(|v| v.get("detail").and_then(|d| d.as_str()).map(str::to_string))
        .unwrap_or_else(|| "the server refused".to_string())
}

/// Entering a lobby: this member's token, and the lobby as they see it.
#[derive(Debug, Clone, Default, PartialEq, serde::Deserialize)]
pub struct LobbyEntry {
    #[serde(default)]
    pub token: String,
    #[serde(default)]
    pub lobby: crate::front::LobbyView,
}

/// The server's answer to a search: a room, and whether it was opened for it.
#[derive(Debug, Clone, Default, PartialEq, serde::Deserialize)]
pub struct Matched {
    #[serde(flatten)]
    pub room: crate::front::RoomEntry,
    /// Nobody was playing anything that fit, so this room is new — and the
    /// first to reach it may tune it and field bots.
    #[serde(default)]
    pub opened: bool,
    /// People in it, bots not counted.
    #[serde(default)]
    pub humans: u32,
}

#[derive(Debug)]
pub enum ApiError {
    Http(String),
    Status(u16, String),
    Decode(String),
    /// The server understood and said no, in its own words.
    Refused(String),
}

/// One curated tactical grenade lineup returned by `/api/hassault/maps/{name}/lineups`.
#[derive(Debug, Clone, Deserialize, Default)]
pub struct LineupSpec {
    #[serde(default, deserialize_with = "null_as_default")]
    pub id: String,
    #[serde(default, deserialize_with = "null_as_default")]
    pub site: String,
    #[serde(default, deserialize_with = "null_as_default")]
    pub side: String,
    #[serde(default, deserialize_with = "null_as_default")]
    pub kind: String,
    #[serde(default, deserialize_with = "null_as_default")]
    pub route: String,
    #[serde(default, deserialize_with = "null_as_default")]
    pub purpose: String,
    #[serde(rename = "throwStyle", default, deserialize_with = "null_as_default")]
    pub throw_style: String,
    #[serde(rename = "jumpThrow", default)]
    pub jump_throw: bool,
    #[serde(default)]
    pub power: f32,
    #[serde(default)]
    pub from: [f32; 3],
    #[serde(default)]
    pub yaw: f32,
    #[serde(default)]
    pub pitch: f32,
    #[serde(default)]
    pub land: [f32; 3],
}

impl ApiError {
    /// The route does not exist on this server: an older build, not a failure.
    pub fn is_missing(&self) -> bool {
        matches!(self, ApiError::Status(404 | 405, _))
    }
}

impl std::fmt::Display for ApiError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ApiError::Http(e) => write!(f, "could not reach the node: {e}"),
            ApiError::Status(code, path) => write!(f, "{path} answered {code}"),
            ApiError::Decode(e) => write!(f, "could not read the node's answer: {e}"),
            ApiError::Refused(why) => write!(f, "{why}"),
        }
    }
}

impl std::error::Error for ApiError {}

/// Fields this stage does not consume yet are kept rather than trimmed: they are
/// the **wire's shape**, and a struct that carries only what today's code reads
/// stops being a description of the protocol. B2 (the renderer) and B3
/// (prediction) consume the rest.
#[allow(dead_code)]
#[derive(Debug, Clone, Deserialize, Default)]
pub struct Entity {
    /// The on-disk entity type byte. Read rather than matching on `name`,
    /// because the other two implementations key on the number and a third that
    /// keyed on the string would drift the moment one of them was renamed.
    #[serde(rename = "type", default, deserialize_with = "null_as_default")]
    pub kind: i32,
    #[serde(default, deserialize_with = "null_as_default")]
    pub name: String,
    #[serde(default, deserialize_with = "null_as_default")]
    pub x: f32,
    #[serde(default, deserialize_with = "null_as_default")]
    pub y: f32,
    #[serde(default, deserialize_with = "null_as_default")]
    pub z: f32,
    /// Null on every `light` — the map format has no facing for one.
    #[serde(default, deserialize_with = "null_as_default")]
    pub yaw: f32,
    #[serde(default, deserialize_with = "null_as_default")]
    pub attrs: Vec<i32>,
}

/// One item lying on the map. Mirrors `models.ItemPlacement`.
///
/// The `kind` is a string, not an enum: a node that grows a seventh item type
/// must not stop this client from drawing the six it knows, and an unknown kind
/// is reported through `divergence` rather than refusing to parse the map.
#[derive(Debug, Clone, Deserialize, Default)]
pub struct ItemRow {
    #[serde(default, deserialize_with = "null_as_default")]
    pub id: i32,
    #[serde(default, deserialize_with = "null_as_default")]
    pub kind: String,
    #[serde(default, deserialize_with = "null_as_default")]
    pub x: f32,
    #[serde(default, deserialize_with = "null_as_default")]
    pub y: f32,
    #[serde(default, deserialize_with = "null_as_default")]
    pub z: f32,
}

/// One item kind's numbers. Mirrors `models.ItemOut`.
#[allow(dead_code)]
#[derive(Debug, Clone, Deserialize, Default)]
pub struct ItemSpec {
    #[serde(default, deserialize_with = "null_as_default")]
    pub kind: String,
    #[serde(default, deserialize_with = "null_as_default")]
    pub name: String,
    /// Seconds from being taken to being available again.
    #[serde(default, deserialize_with = "null_as_default")]
    pub respawn: f32,
    #[serde(default, deserialize_with = "null_as_default")]
    pub health: f32,
    #[serde(default, deserialize_with = "null_as_default")]
    pub armour: f32,
    /// Reserve rounds added per weapon, as a multiple of that weapon's magazine.
    /// A multiple rather than a count, because a shotgun magazine and a rifle
    /// magazine are not the same amount of gun.
    #[serde(default, deserialize_with = "null_as_default")]
    pub mags: f32,
}

/// How close a body has to get to take something. Mirrors `models.ItemReach`.
#[derive(Debug, Clone, Copy, Deserialize, Default)]
pub struct ItemReach {
    #[serde(default, deserialize_with = "null_as_default")]
    pub radius: f32,
    #[serde(default, deserialize_with = "null_as_default")]
    pub below: f32,
    #[serde(default, deserialize_with = "null_as_default")]
    pub above: f32,
}

/// `GET /api/hassault/items`.
#[derive(Debug, Clone, Deserialize, Default)]
pub struct ItemsResponse {
    #[serde(default)]
    pub reach: ItemReach,
    #[serde(default, deserialize_with = "null_as_default")]
    pub kinds: Vec<ItemSpec>,
}

/// Mirrors `models.MapInfo`. Deliberately `#[serde(default)]` throughout and
/// non-exhaustive in spirit: the node adds fields to this model, and a client
/// that refuses to parse a response because it grew a key is a client that
/// breaks on every backend release.
#[allow(dead_code)]
#[derive(Debug, Clone, Deserialize, Default)]
pub struct MapInfo {
    #[serde(default)]
    pub name: String,
    #[serde(default, deserialize_with = "null_as_default")]
    pub title: String,
    pub ssize: i32,
    pub cubic_size: usize,
    #[serde(default, deserialize_with = "null_as_default")]
    pub waterlevel: f32,
    /// RGBA 0..255, as the map stores it. Drawn in the map's own colour rather
    /// than a constant: a mapper who chose green water meant it.
    #[serde(default, deserialize_with = "null_as_default")]
    pub watercolor: Vec<u8>,
    #[serde(default, deserialize_with = "null_as_default")]
    pub entities: Vec<Entity>,
    /// The map's items, **already resolved onto the floor by the server**.
    ///
    /// Taken from here rather than from the `welcome` for the same reason the
    /// browser's Train does: the placements are a property of the map, not of a
    /// match, so one source serves both a live room and a solo range. Only
    /// *availability* is per-match, and that rides in the snapshot as
    /// `itemsOut`.
    #[serde(default, deserialize_with = "null_as_default")]
    pub items: Vec<ItemRow>,
    /// The order the nine cube planes arrive in. **Read, never assumed** — this
    /// field exists so the two sides cannot drift.
    pub plane_order: Vec<String>,
    #[serde(default)]
    pub truncated: bool,
    #[serde(default)]
    pub format: Option<String>,
    #[serde(default, rename = "meshUrl")]
    pub mesh_url: Option<String>,
    /// The resolved light rig, sky and fog. `None` only from a node older than
    /// the field, which `Atmosphere::for_map` answers with the format's default.
    #[serde(default)]
    pub atmosphere: Option<crate::atmosphere::Atmosphere>,
    /// Point lights, in map coordinates (z up).
    #[serde(default, deserialize_with = "null_as_default")]
    pub lights: Vec<crate::atmosphere::MapLight>,
}

#[allow(dead_code)] // The map picker lands with the renderer, in B2.
#[derive(Debug, Clone, Deserialize, Default)]
pub struct MapSummary {
    pub name: String,
    #[serde(default)]
    pub source: String,
    #[serde(default)]
    pub size: u64,
}

/// The constants a grenade's flight is integrated with.
///
/// Served by `GET /api/hassault/throw` so a client can draw the arc a throw
/// would actually take — including the part a player cannot otherwise see,
/// which is that **running and jumping feed the throw** (`throwInherit`). The
/// server has always added the thrower's own velocity; nothing on screen said
/// so.
///
/// A route of its own rather than a field on `/tacticals`, because reshaping
/// that response would make this very binary deserialise an empty list and show
/// no grenades at all, with no error anywhere. A 404 here draws no preview:
/// degraded, not broken.
///
/// **Every field is `camelCase` on the wire.** Without the renames each reads as
/// `0.0`, and a preview integrated with a zero gravity is a straight line — an
/// aiming aid that is confidently wrong, which is worse than none.
fn default_medium_scale() -> f32 {
    0.72
}

#[derive(Debug, Clone, Deserialize)]
pub struct ThrowPhysics {
    #[serde(default)]
    pub gravity: f32,
    #[serde(rename = "throwSpeed", default)]
    pub throw_speed: f32,
    #[serde(rename = "lobScale", default)]
    pub lob_scale: f32,
    #[serde(rename = "mediumScale", default = "default_medium_scale")]
    pub medium_scale: f32,
    /// The invisible one, and the reason the preview exists.
    #[serde(rename = "throwInherit", default)]
    pub throw_inherit: f32,
    /// The same for the thrower's *upward* speed — the jump-throw
    /// (`grenades.THROW_INHERIT_UP`). Zero from a server that predates it,
    /// which `inherit_up` reads as "the same as the rest".
    #[serde(rename = "throwInheritUp", default)]
    pub throw_inherit_up: f32,
    /// Extra horizontal speed added per unit of rising jump velocity.
    #[serde(rename = "throwJumpForward", default)]
    pub throw_jump_forward: f32,
    #[serde(rename = "throwForward", default)]
    pub throw_forward: f32,
    #[serde(rename = "throwDrop", default)]
    pub throw_drop: f32,
    #[serde(rename = "restSpeed", default)]
    pub rest_speed: f32,
    #[serde(default)]
    pub substep: f32,
    #[serde(rename = "maxSubsteps", default)]
    pub max_substeps: i32,
}

impl ThrowPhysics {
    /// How much of the thrower's upward speed a throw takes.
    pub fn inherit_up(&self) -> f32 {
        if self.throw_inherit_up > 0.0 {
            self.throw_inherit_up
        } else {
            self.throw_inherit
        }
    }
}

/// Mirrors one row of `GET /api/hassault/weapons`.
///
/// Fetched rather than hardcoded for the same reason `plane_order` is: the client
/// predicts recoil and divides its sensitivity by the scope magnification, and a
/// stale local copy of either is an aim that is wrong only in the situation the
/// number applies to.
#[allow(dead_code)] // `damage` and friends land with a scoreboard, not here.
#[derive(Debug, Clone, Deserialize, Default)]
pub struct WeaponSpec {
    /// `knife`, `pistol`, `assault`, `shotgun`, `sniper` — the id the view model
    /// builds a shape from. A weapon's **slot is its index in this list**: the
    /// wire's `you.weapon` is an index into the server's own `WEAPONS`, and the
    /// route serves them in that order.
    #[serde(default)]
    pub id: String,
    /// The name to put on the HUD.
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub interval: f32,
    #[serde(default)]
    pub mag: i32,
    /// Rounds held outside the magazine. **`-1` is unlimited** (the sidearm), and
    /// stays unlimited — a reload that decrements it turns bottomless into four
    /// billion, which is a bug only visible on the second reload.
    #[serde(default)]
    pub reserve: i32,
    /// Seconds a reload takes. `camelCase` on the wire, like `hipfireSpread`:
    /// named `reload_time` without the rename it silently reads as zero, and an
    /// instant reload is not an error anywhere.
    #[serde(rename = "reloadTime", default)]
    pub reload_time: f32,
    /// Damage multiplier for a hit in the head band. Served rather than assumed
    /// to be 2× — the knife's is not.
    #[serde(rename = "headMultiplier", default)]
    pub head_multiplier: f32,
    /// Whether holding the trigger keeps firing. Served, so the client cannot
    /// disagree with the server about which weapons are automatic — a local
    /// guess shows a rifle refusing to hold down, or a sniper that does.
    #[serde(default)]
    pub auto: bool,
    /// The three numbers a weapon's **voice** is derived from — see
    /// `audio::weapon_voice`. Read rather than tabulated so a balance change to
    /// the gun moves the sound with it.
    #[serde(default)]
    pub damage: f32,
    #[serde(default)]
    pub rpm: f32,
    #[serde(default)]
    pub pellets: i32,
    /// Range, which together with `kickback` is how a knife is told from a gun —
    /// exactly as `noise.shot_loudness` tells them apart.
    #[serde(default)]
    pub range: f32,
    #[serde(default)]
    pub kickback: f32,
    /// Cone half-angle while scoped, in radians.
    #[serde(default)]
    pub spread: f32,
    /// Cone half-angle while **not** scoped — 27× the scoped one on the sniper,
    /// and equal to `spread` on every weapon without a scope, so the crosshair
    /// can read it unconditionally.
    #[serde(rename = "hipfireSpread", default)]
    pub hipfire_spread: f32,
    /// Magnifications the scope steps through; empty means no scope.
    ///
    /// **`camelCase` on the wire.** Named `zoom_levels` here without the rename,
    /// this silently deserialized to an empty list on every weapon — which reads
    /// exactly like "no weapon in this game has a scope".
    #[serde(rename = "zoomLevels", default)]
    pub zoom_levels: Vec<f32>,
    /// The recoil pattern: **absolute** `[yaw, pitch]` offsets from the aim,
    /// indexed by how many shots have gone out in this burst. Empty means no
    /// pattern, which is four of the five weapons.
    ///
    /// Served rather than tabulated because the server aims the bullets with
    /// these exact offsets — a local copy would be a crosshair that disagrees
    /// with where the rounds went, which is worse than having no pattern.
    #[serde(default)]
    pub spray: Vec<[f32; 2]>,
    /// Simulated seconds without firing that resets the pattern to its first
    /// shot.
    ///
    /// **`camelCase` on the wire.** Without the rename this silently reads as
    /// `0.0`, which resets the pattern on *every* shot — a rifle with no recoil
    /// at all, and nothing anywhere saying why. The `reloadTime` note above is
    /// the same trap.
    #[serde(rename = "sprayReset", default)]
    pub spray_reset: f32,
    /// The random cone left once the pattern is doing the aiming.
    ///
    /// The same rename trap, with a nastier failure: read as `0.0` this makes
    /// the training range's rifle a perfect laser, which looks like a feature
    /// rather than like a missing field.
    #[serde(rename = "residualSpread", default)]
    pub residual_spread: f32,
    /// Distance at which damage starts tapering toward half at `range`; only the
    /// training range reads it. `None` from a backend older than the field,
    /// which `trace::falloff_start` covers with the old guess.
    #[serde(rename = "falloffStart", default)]
    pub falloff_start: Option<f32>,
    /// The accuracy model's inputs (`trace::shot_cone`). **`camelCase` on the
    /// wire**, every one: read as zero, `recoveryTime` would make every shot a
    /// first shot, and nothing would say why.
    #[serde(rename = "firstShotSpread", default)]
    pub first_shot_spread: Option<f32>,
    #[serde(rename = "moveInaccuracy", default)]
    pub move_inaccuracy: f32,
    #[serde(rename = "airInaccuracy", default)]
    pub air_inaccuracy: f32,
    #[serde(rename = "crouchScale", default = "default_one")]
    pub crouch_scale: f32,
    #[serde(rename = "perShotInaccuracy", default)]
    pub per_shot_inaccuracy: f32,
    #[serde(rename = "recoveryTime", default = "default_recovery")]
    pub recovery_time: f32,
    /// The roster (`weapons.py`): which slot it is carried in, and the base
    /// model it is drawn as. Empty from a backend older than the roster.
    #[serde(default)]
    pub slot: String,
    #[serde(default)]
    pub model: String,
    /// `any`, or the side that carries it: `t` or `ct`. Empty from an older
    /// backend, which is read as `any`.
    #[serde(default)]
    pub side: String,
    #[serde(rename = "boltAction", default)]
    pub bolt_action: bool,
    /// Active equipped attachments on this weapon.
    #[serde(default)]
    pub attachments: Vec<String>,
    #[serde(default)]
    pub suppressed: bool,
    #[serde(default)]
    pub tagging: Option<f32>,
}

#[derive(Debug, Clone, Deserialize, Serialize, Default, PartialEq)]
pub struct WeaponAttachmentSpec {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub slot: String, // "optic" | "muzzle" | "mag"
    #[serde(default)]
    pub description: String,
    #[serde(rename = "zoomMult", default = "default_one")]
    pub zoom_mult: f32,
    #[serde(rename = "recoilMult", default = "default_one")]
    pub recoil_mult: f32,
    #[serde(rename = "noiseMult", default = "default_one")]
    pub noise_mult: f32,
    #[serde(rename = "spreadMult", default = "default_one")]
    pub spread_mult: f32,
    #[serde(rename = "magMult", default = "default_one")]
    pub mag_mult: f32,
    #[serde(rename = "reloadMult", default = "default_one")]
    pub reload_mult: f32,
    #[serde(rename = "flashHidden", default)]
    pub flash_hidden: bool,
}

/// `Weapon.recovery_time`'s default, for a backend that sends no accuracy model.
fn default_recovery() -> f32 {
    0.35
}

/// The five base models, in the slot order the remote-body props are built in.
pub const BASE_MODELS: [&str; 5] = ["knife", "pistol", "assault", "shotgun", "sniper"];

/// The base-model slot a wire weapon index is drawn from. A weapon the table
/// does not have is drawn as the rifle, a gun rather than nothing.
pub fn visual_slot(weapons: &[WeaponSpec], index: i32) -> i32 {
    let model = weapons
        .get(index.max(0) as usize)
        .map(|w| w.visual())
        .unwrap_or("assault");
    BASE_MODELS.iter().position(|m| *m == model).unwrap_or(2) as i32
}

/// `stored` (the `hassault.loadout` setting, already parsed) as indexes, for
/// `side`. A port of `weapons.loadouts_for`: the per-side shape
/// `{t: {primary, secondary}, ct: {...}}` or the older flat one for both
/// sides, each slot falling back to the default for an unknown id, a weapon
/// named for the wrong slot, or one the other side carries.
pub fn loadout_slots(
    weapons: &[WeaponSpec],
    stored: &serde_json::Value,
    side: &str,
) -> crate::protocol::LoadoutSlots {
    let per_side = ["t", "ct"]
        .iter()
        .any(|s| stored.get(*s).is_some_and(|v| v.is_object()));
    let choice = if per_side {
        stored.get(side).cloned().unwrap_or(serde_json::Value::Null)
    } else {
        stored.clone()
    };
    let carries = |w: &WeaponSpec| matches!(w.side.as_str(), "" | "any") || w.side == side;
    let pick = |slot: &str, fallback: &str| -> i32 {
        let wanted = choice.get(slot).and_then(|v| v.as_str()).unwrap_or("");
        let find = |id: &str| weapons.iter().position(|w| w.id == id);
        match find(wanted) {
            Some(i) if weapons[i].slot == slot && carries(&weapons[i]) => i as i32,
            _ => find(fallback).unwrap_or(0) as i32,
        }
    };
    crate::protocol::LoadoutSlots {
        primary: pick("primary", "assault"),
        secondary: pick("secondary", "pistol"),
        melee: pick("melee", "knife"),
    }
}

/// The wallet (`hassault_wallet.py`): credits, keys, the cases owned.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct Wallet {
    #[serde(default)]
    pub balance: i64,
    #[serde(rename = "keyPrice", default)]
    pub key_price: i64,
    #[serde(default)]
    pub keys: i64,
    #[serde(default)]
    pub cases: Vec<OwnedCase>,
}

/// One market listing (`hassault_trading.listings`).
#[derive(Debug, Clone, Default, Deserialize)]
pub struct Listing {
    #[serde(rename = "listingId", default)]
    pub listing_id: String,
    #[serde(default)]
    pub price: i64,
    #[serde(default)]
    pub kind: String,
    #[serde(default)]
    pub item: serde_json::Value,
}

impl Listing {
    /// The skin for sale, when it is one whose design came with it. A key or
    /// a case is `None`, as is a skin the server could not resolve.
    pub fn skin(&self) -> Option<SkinInstance> {
        serde_json::from_value::<SkinInstance>(self.item.clone())
            .ok()
            .filter(|item| item.definition.is_some())
    }

    /// A name for the row: the skin's, else the case or key id.
    pub fn name(&self) -> String {
        self.item
            .pointer("/definition/name")
            .or_else(|| self.item.get("defId"))
            .and_then(|v| v.as_str())
            .unwrap_or("item")
            .replace('_', " ")
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct OwnedCase {
    #[serde(rename = "instanceId", default)]
    pub instance_id: String,
    #[serde(rename = "caseId", default)]
    pub case_id: String,
    #[serde(default)]
    pub name: String,
}

/// Percent-encode a query value: instance ids are UUIDs today, but a query
/// string built from a value is one that breaks on the first `&`.
fn urlencode(value: &str) -> String {
    value
        .bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                (b as char).to_string()
            }
            _ => format!("%{b:02X}"),
        })
        .collect()
}

fn default_one() -> f32 {
    1.0
}

impl WeaponSpec {
    /// The absolute `[yaw, pitch]` offset for the `index`-th shot of a burst.
    ///
    /// `weapons.spray_offset`. Held at the last entry past the end of the table
    /// rather than wrapping: a pattern that restarted mid-magazine would be
    /// unlearnable, which defeats the only reason it is a pattern.
    pub fn spray_offset(&self, index: usize) -> [f32; 2] {
        match self.spray.last() {
            None => [0.0, 0.0],
            Some(last) => *self.spray.get(index).unwrap_or(last),
        }
    }

    /// The random cone a shot still gets once the pattern has aimed it.
    ///
    /// Falls back to the weapon's own cone for anything with no pattern, so this
    /// is the one function every caller can ask. `weapons.residual_spread`.
    /// The cone a trigger pull uses: a port of `weapons.shot_cone`, pinned by
    /// `accuracy-vectors.json`. See `trace::ShotContext`.
    pub fn shot_cone(&self, ctx: &crate::trace::ShotContext) -> f32 {
        let clamp01 = |v: f32| v.clamp(0.0, 1.0);
        let mut base = self.residual_cone(ctx.scoped);
        let recovering = if self.recovery_time > 0.0 {
            clamp01(1.0 - ctx.since_last_shot / self.recovery_time)
        } else {
            0.0
        };
        if recovering <= 0.0 {
            if let Some(first) = self.first_shot_spread {
                base = base.min(first);
            }
        }
        base *= 1.0 + (self.crouch_scale - 1.0) * clamp01(ctx.crouch);
        let move_speed = crate::physics::MOVE_SPEED;
        let accurate = move_speed * crate::trace::ACCURATE_SPEED_SCALE;
        let moving = clamp01((ctx.speed - accurate) / (move_speed - accurate));
        let mut cone = base + self.move_inaccuracy * moving;
        if ctx.airborne {
            cone += self.air_inaccuracy;
        }
        cone + self.per_shot_inaccuracy * recovering
    }

    /// The base model this weapon is drawn as: its own id, or the one it
    /// borrows. `visualId` in `weapon-visuals.ts`.
    pub fn visual(&self) -> &str {
        if self.model.is_empty() {
            &self.id
        } else {
            &self.model
        }
    }

    pub fn residual_cone(&self, scoped: i32) -> f32 {
        let own = if scoped > 0 {
            self.spread
        } else {
            self.hipfire_spread
        };
        if self.spray.is_empty() || self.residual_spread <= 0.0 {
            own
        } else {
            // Scoping tightens and must never *loosen* a cone the pattern
            // already narrowed. No weapon is both scoped and patterned today;
            // the rule is stated rather than assumed.
            self.residual_spread.min(own)
        }
    }
}

/// Add a pattern offset to a shot's view angles.
///
/// **In view angles, not in the direction vector** — `weapons.apply_spray`'s own
/// rule, and the reason this is a function: the number the server adds to a shot
/// has to be bit-for-bit the number a client adds to its camera, or the
/// crosshair drifts away from where the bullets go.
pub fn apply_spray(yaw: f32, pitch: f32, offset: [f32; 2]) -> (f32, f32) {
    let limit = std::f32::consts::FRAC_PI_2 - 1e-4;
    (yaw + offset[0], (pitch + offset[1]).clamp(-limit, limit))
}

/// One thrown grenade's numbers, as `GET /api/hassault/tacticals` serves them.
///
/// **Fetched, never tabulated** — the `interval` / `zoom_levels` / `plane_order`
/// precedent. The list arrives in *slot order* and the wire carries a slot
/// index rather than an id, so the order is load-bearing: a local copy that
/// drifted by one would throw a smoke where the player asked for a flash, with
/// nothing anywhere reporting an error.
#[allow(dead_code)] // The blast numbers land with a damage indicator, not here.
#[derive(Debug, Clone, Deserialize, Default)]
pub struct TacticalSpec {
    /// `he`, `flash`, `smoke`, `molotov` — the id `you.nades` is keyed by.
    #[serde(default)]
    pub id: String,
    /// The name to put on the HUD.
    #[serde(default)]
    pub name: String,
    /// The *kind*, which is not the id: the incendiary's id is `molotov` and its
    /// kind is `fire`, and `nades.rs` tints by kind. Reading one for the other
    /// draws the incendiary in the fallback colour.
    #[serde(rename = "type", default)]
    pub kind: String,
    #[serde(rename = "fuseTime", default)]
    pub fuse_time: f32,
    /// Detonates on contact instead of on the fuse — the incendiary.
    #[serde(default)]
    pub impact: bool,
    #[serde(default)]
    pub radius: f32,
    #[serde(default)]
    pub duration: f32,
    #[serde(rename = "bounceDamping", default)]
    pub bounce_damping: f32,
    #[serde(default)]
    pub friction: f32,
    /// How many you spawn with. The HUD's tray counts down from this until the
    /// first snapshot replaces it with the server's own count.
    #[serde(default)]
    pub carried: i32,
}

/// The body a shot is resolved against, as `GET /api/hassault/hitbox` serves it.
///
/// **Fetched, never held locally.** This client used to draw bodies from three
/// constants in `world.rs` and a fourth (`CROUCH_SCALE`) in `bodies.rs`, and the
/// fourth was wrong: it was 0.75, which is the scale applied to the *eye*, while
/// a crouched body's total height is `(eye × 0.75 + above_eye) / standing` —
/// 0.784. Four percent, and it is four percent at the top of the body, which is
/// where the head band is. Aiming at the drawn head of a crouching player and
/// missing is exactly what a client-owned copy of a served number buys you.
///
/// Every derived value is served computed for the same reason: two
/// implementations of `crouch_height` is two chances to round it differently.
#[derive(Debug, Clone, Deserialize)]
pub struct HitboxSpec {
    /// Content hash of the hit-deciding dimensions. Shown in the debug overlay,
    /// so what is being drawn can be checked against what the server simulates.
    #[serde(rename = "specId", default)]
    pub spec_id: String,
    /// Only `cylinder` exists today. Carried so this client can decline to draw
    /// a shape it does not understand rather than drawing the wrong one.
    #[serde(default)]
    pub shape: String,
    #[serde(default)]
    pub radius: f32,
    #[serde(rename = "eyeHeight", default)]
    pub eye_height: f32,
    #[serde(rename = "aboveEye", default)]
    pub above_eye: f32,
    #[serde(rename = "standingHeight", default)]
    pub standing_height: f32,
    #[serde(rename = "crouchHeight", default)]
    pub crouch_height: f32,
    /// Top band of the body that takes the weapon's head multiplier. Drawn as a
    /// separate ring in the debug overlay — it is the one part of a hitbox worth
    /// being able to see, because it is the only part that changes the damage.
    #[serde(rename = "headBand", default)]
    pub head_band: f32,
}

impl Default for HitboxSpec {
    /// AssaultCube's `entity.h` defaults — the same numbers `hitbox.py` ships.
    ///
    /// Used only when the route could not be reached. Drawing against the
    /// shipped body is wrong only if somebody has tuned it; drawing against
    /// nothing does not work at all.
    fn default() -> HitboxSpec {
        HitboxSpec {
            spec_id: "cb9e8b565ae0".into(),
            shape: "cylinder".into(),
            radius: 0.68,
            eye_height: 4.5,
            above_eye: 0.7,
            standing_height: 5.2,
            crouch_height: 4.075,
            head_band: 0.85,
        }
    }
}

impl HitboxSpec {
    /// Body height at a crouch fraction of 0..1 — the server's `height_at`.
    pub fn height_at(&self, crouch: f32) -> f32 {
        self.standing_height + (self.crouch_height - self.standing_height) * crouch.clamp(0.0, 1.0)
    }

    /// Whether this is a shape this client knows how to draw. A body drawn as
    /// the wrong shape is worse than one not drawn: it teaches an aim.
    pub fn drawable(&self) -> bool {
        self.shape == "cylinder"
    }
}

/// One skin definition, as `skins.py` serves it.
///
/// Trimmed to what a weapon can express — two colours and a layout — plus the
/// rarity, which changes nothing about the gun but is how the inventory and the
/// store colour it. The collection and pattern seed are not read.
#[derive(Debug, Clone, Deserialize, Default)]
pub struct SkinDefinition {
    #[serde(default)]
    pub id: String,
    /// The display name, for the store's "opened" note.
    #[serde(default)]
    pub name: String,
    /// `consumer` … `special`, `skins.py`'s `Rarity`.
    #[serde(default)]
    pub rarity: String,
    /// `#rrggbb`, the server's colour for `rarity`. Read rather than tabled
    /// here, so the grades keep one owner.
    #[serde(rename = "rarityColor", default)]
    pub rarity_color: String,
    #[serde(rename = "weaponId", default)]
    pub weapon_id: String,
    #[serde(rename = "baseColor", default)]
    pub base_color: String,
    #[serde(rename = "accentColor", default)]
    pub accent_color: String,
    #[serde(rename = "patternType", default)]
    pub pattern_type: String,
}

/// One item in the player's inventory.
#[derive(Debug, Clone, Deserialize, Default)]
pub struct SkinInstance {
    /// This one item, as opposed to its design: what equip names.
    #[serde(rename = "instanceId", default)]
    pub instance_id: String,
    #[serde(rename = "skinId", default)]
    pub skin_id: String,
    #[serde(rename = "isEquipped", default)]
    pub is_equipped: bool,
    /// 0 Factory New … 1 Battle-Scarred. Visible on the model — see
    /// `viewmodel::palette_for`.
    #[serde(rename = "floatValue", default)]
    pub float_value: f32,
    /// Absent when the node could not resolve the definition, which is the one
    /// case that must be **skipped rather than guessed**: without a base colour
    /// there is no skin, and inventing one puts a colour on the weapon that the
    /// armoury never showed the player.
    #[serde(default)]
    pub definition: Option<SkinDefinition>,
}

/// The node's HTTP origin, e.g. `http://127.0.0.1:8000`.
/// A map being edited. Mirrors `models.DraftInfo`.
///
/// `map_name` is the draft addressed as a map — hand it to `map_info` and
/// `map_cubes` and they serve this document. That is the whole read path.
#[derive(Debug, Clone, Deserialize, Default)]
pub struct DraftInfo {
    #[serde(default, deserialize_with = "null_as_default")]
    pub id: String,
    #[serde(default, deserialize_with = "null_as_default")]
    pub name: String,
    #[serde(rename = "mapName", default, deserialize_with = "null_as_default")]
    pub map_name: String,
    /// The brush list itself, kept as raw JSON. This client shows and moves
    /// brushes; it does not need a typed mirror of a schema the node serves, and
    /// a partial one would be a second definition of the document format.
    #[serde(default)]
    pub doc: serde_json::Value,
    #[serde(default, deserialize_with = "null_as_default")]
    pub revision: i64,
    #[serde(rename = "canUndo", default, deserialize_with = "null_as_default")]
    pub can_undo: bool,
    #[serde(rename = "canRedo", default, deserialize_with = "null_as_default")]
    pub can_redo: bool,
    #[serde(default, deserialize_with = "null_as_default")]
    pub lint: Vec<LintFinding>,
}

/// One playability complaint. `cells` is why this is worth drawing rather than
/// printing: a count is a number, and the same cells painted on the floor are an
/// answer.
#[derive(Debug, Clone, Deserialize, Default)]
pub struct LintFinding {
    #[serde(default, deserialize_with = "null_as_default")]
    pub code: String,
    #[serde(default, deserialize_with = "null_as_default")]
    pub severity: String,
    #[serde(default, deserialize_with = "null_as_default")]
    pub message: String,
    #[serde(default, deserialize_with = "null_as_default")]
    pub cells: Vec<[i32; 2]>,
    #[serde(rename = "cellCount", default, deserialize_with = "null_as_default")]
    pub cell_count: i32,
}

#[derive(Debug, Clone, Deserialize, Default)]
pub struct SavedMap {
    #[serde(default, deserialize_with = "null_as_default")]
    pub name: String,
    #[serde(default, deserialize_with = "null_as_default")]
    pub lint: Vec<LintFinding>,
}

/// One slot in the texture palette. The colour is the one both renderers already
/// tint this slot with, so a slot with no catalogue entry keeps its present look.
#[derive(Debug, Clone, Deserialize, Default)]
pub struct TextureRow {
    #[serde(default, deserialize_with = "null_as_default")]
    pub id: i32,
    #[serde(default, deserialize_with = "null_as_default")]
    pub name: String,
    #[serde(default, deserialize_with = "null_as_default")]
    pub group: String,
    #[serde(default, deserialize_with = "null_as_default")]
    pub color: String,
    #[serde(default, deserialize_with = "null_as_default")]
    pub pattern: String,
}

pub struct NodeApi {
    base: String,
    agent: ureq::Agent,
    /// The game server's sign-in token, when there is one: sent as a bearer
    /// on every request, which is what makes the account routes answer.
    token: Option<String>,
}

impl NodeApi {
    pub fn new(base: &str) -> NodeApi {
        NodeApi {
            base: base.trim_end_matches('/').to_string(),
            agent: ureq::AgentBuilder::new()
                .timeout_read(TIMEOUT)
                .timeout_connect(TIMEOUT)
                .build(),
            token: None,
        }
    }

    /// The same client, signed in. `None` or empty leaves it a guest's.
    pub fn with_token(mut self, token: Option<&str>) -> NodeApi {
        self.token = token.filter(|t| !t.is_empty()).map(str::to_string);
        self
    }

    fn authed(&self, request: ureq::Request) -> ureq::Request {
        match &self.token {
            Some(token) => request.set("Authorization", &format!("Bearer {token}")),
            None => request,
        }
    }

    /// The match socket for a signed-in player: the account is the token's.
    pub fn account_ws_url(&self, token: &str) -> String {
        format!(
            "{}/hassault-ws?token={}",
            self.ws_origin(),
            urlencode(token)
        )
    }

    // ---- signing in ---------------------------------------------------------
    //
    // The provider's own page, in the player's browser. This client starts a
    // sign-in, says where to finish it, and asks until it is done; it never
    // sees a password. The server's routes answer 200 with an `error` key
    // rather than a status, so these read the body.

    fn auth_post(&self, path: &str, body: serde_json::Value) -> Result<serde_json::Value, String> {
        let url = format!("{}{}", self.base, path);
        self.agent
            .post(&url)
            .send_json(body)
            .map_err(|e| format!("could not reach the server - {e}"))?
            .into_json::<serde_json::Value>()
            .map_err(|e| format!("could not read the server's answer - {e}"))
    }

    /// Which providers this server can sign in with, in `front::PROVIDERS`
    /// order. Either flow counts.
    pub fn auth_providers(&self) -> Result<[bool; 2], ApiError> {
        let v: serde_json::Value = self
            .get("/auth/providers")?
            .into_json()
            .map_err(|e| ApiError::Decode(e.to_string()))?;
        let has = |provider: &str| {
            ["web", "device"]
                .iter()
                .any(|flow| v[provider][flow].as_bool().unwrap_or(false))
        };
        Ok([has("github"), has("google")])
    }

    /// Begin a sign-in: the redirect flow where the server has one, else the
    /// device flow.
    pub fn auth_start(&self, provider: &str) -> Result<AuthStart, String> {
        let web = self.auth_post(&format!("/auth/{provider}/web/start"), ureq::json!({}))?;
        if let (Some(url), Some(code)) = (web["login_url"].as_str(), web["retrieval_code"].as_str())
        {
            return Ok(AuthStart::Web {
                url: url.to_string(),
                retrieval_code: code.to_string(),
            });
        }
        let device = self.auth_post(&format!("/auth/{provider}/start"), ureq::json!({}))?;
        match (
            device["verification_uri"].as_str(),
            device["user_code"].as_str(),
            device["device_code"].as_str(),
        ) {
            (Some(url), Some(user_code), Some(device_code)) => Ok(AuthStart::Device {
                url: url.to_string(),
                user_code: user_code.to_string(),
                device_code: device_code.to_string(),
                interval: device["interval"].as_u64().unwrap_or(5).clamp(2, 30),
            }),
            _ => Err(device["error"]
                .as_str()
                .or(web["error"].as_str())
                .unwrap_or("the server could not start that sign-in")
                .to_string()),
        }
    }

    /// Ask once whether a sign-in has finished.
    pub fn auth_poll(&self, provider: &str, start: &AuthStart) -> AuthPoll {
        let answer = match start {
            AuthStart::Web { retrieval_code, .. } => self.auth_post(
                &format!("/auth/{provider}/web/poll"),
                ureq::json!({ "retrieval_code": retrieval_code }),
            ),
            AuthStart::Device { device_code, .. } => self.auth_post(
                &format!("/auth/{provider}/poll"),
                ureq::json!({ "device_code": device_code }),
            ),
        };
        match answer {
            Ok(v) => parse_poll(&v),
            // One request that did not get through is not a failed sign-in.
            Err(_) => AuthPoll::Pending,
        }
    }

    /// The signed-in account, read fresh. `Refused` when the token is no
    /// longer one this server accepts.
    pub fn me(&self) -> Result<Account, ApiError> {
        let url = format!("{}/me", self.base);
        let v: serde_json::Value = match self.authed(self.agent.get(&url)).call() {
            Ok(res) => res
                .into_json()
                .map_err(|e| ApiError::Decode(e.to_string()))?,
            Err(ureq::Error::Status(code, _)) => return Err(ApiError::Status(code, "/me".into())),
            Err(e) => return Err(ApiError::Http(e.to_string())),
        };
        match serde_json::from_value::<Account>(v["account"].clone()) {
            Ok(account) if !account.id.is_empty() => Ok(account),
            _ => Err(ApiError::Refused(
                v["error"]
                    .as_str()
                    .unwrap_or("sign in required")
                    .to_string(),
            )),
        }
    }

    // ---- the account, on a game server --------------------------------------
    //
    // A node proxies these at its own paths (`wallet`, `skins`, above). With
    // no node the game server is asked directly, as the account the token
    // names.

    fn account_get(&self, path: &str) -> Result<ureq::Response, ApiError> {
        let url = format!("{}{}", self.base, path);
        match self.authed(self.agent.get(&url)).call() {
            Ok(res) => Ok(res),
            Err(ureq::Error::Status(401 | 403, res)) => Err(ApiError::Refused(refusal(res))),
            Err(ureq::Error::Status(code, _)) => Err(ApiError::Status(code, path.to_string())),
            Err(e) => Err(ApiError::Http(e.to_string())),
        }
    }

    pub fn account_inventory(&self) -> Result<Vec<SkinInstance>, ApiError> {
        self.account_get("/api/hassault/account/inventory")?
            .into_json()
            .map_err(|e| ApiError::Decode(e.to_string()))
    }

    pub fn account_wallet(&self) -> Result<Wallet, ApiError> {
        self.account_get("/api/hassault/account/wallet")?
            .into_json()
            .map_err(|e| ApiError::Decode(e.to_string()))
    }

    pub fn account_equip(&self, instance_id: &str) -> Result<(), ApiError> {
        self.post_json(
            &format!(
                "/api/hassault/account/equip?instance_id={}",
                urlencode(instance_id)
            ),
            ureq::json!({}),
        )
        .map(|_| ())
    }

    pub fn account_unequip(&self, weapon_id: &str) -> Result<(), ApiError> {
        self.post_json(
            &format!(
                "/api/hassault/account/unequip?weapon_id={}",
                urlencode(weapon_id)
            ),
            ureq::json!({}),
        )
        .map(|_| ())
    }

    pub fn account_buy_key(&self) -> Result<(), ApiError> {
        self.post_json("/api/hassault/account/keys/buy", ureq::json!({}))
            .map(|_| ())
    }

    /// Open an owned case with a key: the skin it made.
    pub fn account_open_case(&self, instance_id: &str) -> Result<SkinInstance, ApiError> {
        self.post_json(
            &format!(
                "/api/hassault/account/cases/open?instance_id={}",
                urlencode(instance_id)
            ),
            ureq::json!({}),
        )?
        .into_json()
        .map_err(|e| ApiError::Decode(e.to_string()))
    }

    pub fn account_buy_listing(&self, listing_id: &str) -> Result<(), ApiError> {
        self.post_json(
            &format!("/api/hassault/account/market/{}/buy", urlencode(listing_id)),
            ureq::json!({}),
        )
        .map(|_| ())
    }

    /// The `ws://…/ws` address matching this origin.
    ///
    /// Derived rather than configured separately: two addresses that must agree
    /// is two addresses that can disagree, and the failure — an HTTP call that
    /// works and a socket that never connects — reads as a backend fault.
    pub fn ws_url(&self) -> String {
        format!("{}/ws", self.ws_origin())
    }

    /// The match socket of a **game server**, for a client with no node.
    ///
    /// A node's `/ws` takes its player from the node's own signed-in account. The
    /// game server has no such thing to ask, so identity rides the address: a
    /// guest session under a callsign, exactly what the browser client opens
    /// (`apps/assault-web/src/auth.ts`). Everything after the upgrade is the same
    /// `hassault` envelope, which is why this is a second address and not a
    /// second protocol.
    pub fn guest_ws_url(&self, name: &str) -> String {
        format!(
            "{}/hassault-ws?guest=1&name={}",
            self.ws_origin(),
            urlencode(name)
        )
    }

    fn ws_origin(&self) -> String {
        let scheme = if self.base.starts_with("https://") {
            "wss://"
        } else {
            "ws://"
        };
        let host = self
            .base
            .trim_start_matches("https://")
            .trim_start_matches("http://");
        format!("{scheme}{host}")
    }

    fn get(&self, path: &str) -> Result<ureq::Response, ApiError> {
        let url = format!("{}{}", self.base, path);
        match self.agent.get(&url).call() {
            Ok(res) => Ok(res),
            Err(ureq::Error::Status(code, _)) => Err(ApiError::Status(code, path.to_string())),
            Err(e) => Err(ApiError::Http(e.to_string())),
        }
    }

    /// The rooms open on a game server, for the menu's list and its search.
    pub fn rooms(&self) -> Result<Vec<crate::front::RoomEntry>, ApiError> {
        #[derive(serde::Deserialize)]
        struct Listing {
            #[serde(default)]
            rooms: Vec<crate::front::RoomEntry>,
        }
        self.get("/api/hassault/rooms")?
            .into_json::<Listing>()
            .map(|l| l.rooms)
            .map_err(|e| ApiError::Decode(e.to_string()))
    }

    /// Ask the server where to play: the room a search should join.
    ///
    /// The server holds the one matchmaking rule, so this client and the
    /// browser's land in the same room however close together they ask. The
    /// room may have been opened for this search (`opened`); either way it is
    /// joined by id. A server too old to have the route answers 404 — see
    /// [`ApiError::is_missing`].
    pub fn matchmake(&self, maps: &[String], mode: Option<&str>) -> Result<Matched, ApiError> {
        self.post_json(
            "/api/hassault/matchmake",
            ureq::json!({ "maps": maps, "mode": mode.unwrap_or("") }),
        )?
        .into_json::<Matched>()
        .map_err(|e| ApiError::Decode(e.to_string()))
    }

    // ---- lobbies ------------------------------------------------------------
    //
    // A group gathered before the search (`hassault_lobby.py`). Polled over
    // HTTP: it exists before anyone has a match socket.

    /// Open a lobby. The token is this member's, for every later call.
    pub fn lobby_create(&self, name: &str) -> Result<LobbyEntry, ApiError> {
        self.post_json("/api/hassault/lobbies", ureq::json!({ "name": name }))?
            .into_json()
            .map_err(|e| ApiError::Decode(e.to_string()))
    }

    pub fn lobby_join(&self, code: &str, name: &str) -> Result<LobbyEntry, ApiError> {
        self.post_json(
            &format!("/api/hassault/lobbies/{}/join", urlencode(code)),
            ureq::json!({ "name": name }),
        )?
        .into_json()
        .map_err(|e| ApiError::Decode(e.to_string()))
    }

    /// The lobby as this member sees it. Asking is also the heartbeat.
    pub fn lobby_state(
        &self,
        code: &str,
        token: &str,
    ) -> Result<crate::front::LobbyView, ApiError> {
        let path = format!(
            "/api/hassault/lobbies/{}?token={}",
            urlencode(code),
            urlencode(token)
        );
        let url = format!("{}{}", self.base, path);
        match self.agent.get(&url).call() {
            Ok(res) => res.into_json().map_err(|e| ApiError::Decode(e.to_string())),
            Err(ureq::Error::Status(409, res)) => Err(ApiError::Refused(refusal(res))),
            Err(ureq::Error::Status(code, _)) => Err(ApiError::Status(code, "lobbies".into())),
            Err(e) => Err(ApiError::Http(e.to_string())),
        }
    }

    pub fn lobby_leave(&self, code: &str, token: &str) -> Result<(), ApiError> {
        self.post_json(
            &format!("/api/hassault/lobbies/{}/leave", urlencode(code)),
            ureq::json!({ "token": token }),
        )
        .map(|_| ())
    }

    /// The leader's search: one room with a seat for every member.
    pub fn lobby_play(
        &self,
        code: &str,
        token: &str,
        maps: &[String],
        mode: Option<&str>,
    ) -> Result<crate::front::LobbyView, ApiError> {
        self.post_json(
            &format!("/api/hassault/lobbies/{}/play", urlencode(code)),
            ureq::json!({ "token": token, "maps": maps, "mode": mode.unwrap_or("") }),
        )?
        .into_json()
        .map_err(|e| ApiError::Decode(e.to_string()))
    }

    /// POST a JSON body. A 409 is the server saying no in its own words.
    fn post_json(&self, path: &str, body: serde_json::Value) -> Result<ureq::Response, ApiError> {
        let url = format!("{}{}", self.base, path);
        match self.authed(self.agent.post(&url)).send_json(body) {
            Ok(res) => Ok(res),
            // Not there at all: an older server, which callers fall back from.
            Err(ureq::Error::Status(code @ (404 | 405), _)) => {
                Err(ApiError::Status(code, path.to_string()))
            }
            // Any other 4xx is the server saying no, with a reason to show.
            Err(ureq::Error::Status(400..=499, res)) => Err(ApiError::Refused(refusal(res))),
            Err(ureq::Error::Status(code, _)) => Err(ApiError::Status(code, path.to_string())),
            Err(e) => Err(ApiError::Http(e.to_string())),
        }
    }

    /// One room and who is in it, for the DEV TOOLS server view.
    pub fn room_detail(&self, id: &str) -> Result<crate::front::RoomDetail, ApiError> {
        self.get(&format!("/api/hassault/rooms/{id}"))?
            .into_json()
            .map_err(|e| ApiError::Decode(e.to_string()))
    }

    /// Every skin design there is, for the model viewer. The catalog, not the
    /// inventory: the viewer shows what a finish looks like, owned or not.
    pub fn skin_catalog(&self) -> Result<Vec<SkinDefinition>, ApiError> {
        self.get("/api/hassault/skins/catalog")?
            .into_json()
            .map_err(|e| ApiError::Decode(e.to_string()))
    }

    /// The aim drills on offer, for the DEV TOOLS tab.
    pub fn drills(&self) -> Result<Vec<crate::front::DrillEntry>, ApiError> {
        self.get("/api/hassault/drills")?
            .into_json()
            .map_err(|e| ApiError::Decode(e.to_string()))
    }

    /// The games a room can run, `(id, name)`, in the server's order.
    pub fn modes(&self) -> Result<Vec<(String, String)>, ApiError> {
        #[derive(serde::Deserialize)]
        struct Mode {
            #[serde(default)]
            id: String,
            #[serde(default)]
            name: String,
        }
        self.get("/api/hassault/modes")?
            .into_json::<Vec<Mode>>()
            .map(|modes| modes.into_iter().map(|m| (m.id, m.name)).collect())
            .map_err(|e| ApiError::Decode(e.to_string()))
    }

    pub fn maps(&self) -> Result<Vec<MapSummary>, ApiError> {
        self.get("/api/hassault/maps")?
            .into_json()
            .map_err(|e| ApiError::Decode(e.to_string()))
    }

    pub fn map_info(&self, name: &str) -> Result<MapInfo, ApiError> {
        self.get(&format!("/api/hassault/maps/{name}"))?
            .into_json()
            .map_err(|e| ApiError::Decode(e.to_string()))
    }

    pub fn map_lineups(&self, name: &str) -> Result<Vec<LineupSpec>, ApiError> {
        self.get(&format!("/api/hassault/maps/{name}/lineups"))?
            .into_json()
            .map_err(|e| ApiError::Decode(e.to_string()))
    }

    /// The raw cube planes. Sized from `cubic_size * plane_order.len()` so a
    /// truncated body is caught by `World::new` rather than read past.
    pub fn map_cubes(&self, name: &str, expected: usize) -> Result<Vec<u8>, ApiError> {
        let res = self.get(&format!("/api/hassault/maps/{name}/cubes"))?;
        // A cap, not the buffer size: `expected` is what we asked for, and a
        // reader that trusted a Content-Length could be handed a much larger one.
        let mut buf = Vec::with_capacity(expected.min(1 << 22));
        res.into_reader()
            .take((expected as u64) + 1)
            .read_to_end(&mut buf)
            .map_err(|e| ApiError::Http(e.to_string()))?;
        Ok(buf)
    }

    /// The node's settings bag. `{"values": {...}}` — the same document the
    /// browser reads, so the two surfaces cannot hold different preferences.
    pub fn settings(&self) -> Result<serde_json::Value, ApiError> {
        let res = self.get("/api/settings")?;
        let doc: serde_json::Value = res
            .into_json()
            .map_err(|e| ApiError::Decode(e.to_string()))?;
        Ok(doc.get("values").cloned().unwrap_or(doc))
    }

    /// Persist one setting. Called from the settings writer thread only — it
    /// blocks, and a frame must never wait on it.
    pub fn put_setting(&self, key: &str, value: &serde_json::Value) -> Result<(), ApiError> {
        let url = format!("{}/api/settings/{}", self.base, key);
        match self
            .agent
            .put(&url)
            .send_json(ureq::json!({ "value": value }))
        {
            Ok(_) => Ok(()),
            Err(ureq::Error::Status(code, _)) => Err(ApiError::Status(code, key.to_string())),
            Err(e) => Err(ApiError::Http(e.to_string())),
        }
    }

    /// The served body. See `HitboxSpec`.
    pub fn hitbox(&self) -> Result<HitboxSpec, ApiError> {
        self.get("/api/hassault/hitbox")?
            .into_json()
            .map_err(|e| ApiError::Decode(e.to_string()))
    }

    /// One aim drill, expanded for a run (`drills.expand`). `at` is where the
    /// player stands, which only the any-map drill reads.
    pub fn drill(
        &self,
        id: &str,
        map: &str,
        at: (f32, f32),
    ) -> Result<crate::drills::DrillSpec, ApiError> {
        self.get(&format!(
            "/api/hassault/drills/{id}?map={map}&x={:.2}&y={:.2}",
            at.0, at.1
        ))?
        .into_json()
        .map_err(|e| ApiError::Decode(e.to_string()))
    }

    /// The wallet, as the game server keeps it (through the node).
    pub fn wallet(&self) -> Result<Wallet, ApiError> {
        self.get("/api/hassault/wallet")?
            .into_json()
            .map_err(|e| ApiError::Decode(e.to_string()))
    }

    /// The market's active listings, cheapest first (the game server's).
    pub fn market(&self) -> Result<Vec<Listing>, ApiError> {
        self.get("/api/hassault/market?limit=12")?
            .into_json()
            .map_err(|e| ApiError::Decode(e.to_string()))
    }

    /// Buy one listing with credits.
    pub fn buy_listing(&self, listing_id: &str) -> Result<serde_json::Value, ApiError> {
        let url = format!(
            "{}/api/hassault/market/{}/buy",
            self.base,
            urlencode(listing_id)
        );
        self.send(
            self.agent.post(&url).send_json(ureq::json!({})),
            "market/buy",
        )
    }

    /// Spend credits on a key.
    pub fn buy_key(&self) -> Result<serde_json::Value, ApiError> {
        let url = format!("{}/api/hassault/wallet/keys/buy", self.base);
        self.send(
            self.agent.post(&url).send_json(ureq::json!({})),
            "wallet/keys/buy",
        )
    }

    /// Open an owned case with a key: the skin it made, inventory-shaped.
    pub fn open_case(&self, instance_id: &str) -> Result<SkinInstance, ApiError> {
        let url = format!(
            "{}/api/hassault/wallet/cases/open?instance_id={}",
            self.base,
            urlencode(instance_id)
        );
        self.send(
            self.agent.post(&url).send_json(ureq::json!({})),
            "wallet/cases/open",
        )
    }

    /// The agents a player may wear, and on which sides (`cosmetics.py`).
    pub fn agents(&self) -> Result<Vec<crate::menu::LoadoutAgent>, ApiError> {
        self.get("/api/hassault/agents")?
            .into_json()
            .map_err(|e| ApiError::Decode(e.to_string()))
    }

    pub fn weapons(&self) -> Result<Vec<WeaponSpec>, ApiError> {
        self.get("/api/hassault/weapons")?
            .into_json()
            .map_err(|e| ApiError::Decode(e.to_string()))
    }

    /// The item table, and how close you have to get to take one.
    ///
    /// Fetched for the `interval` / `zoomLevels` / `plane_order` reason: Train
    /// resolves its own ammunition pickups locally, and a copy of `respawn`,
    /// `mags` or the reach in Rust would be a range where items behave
    /// differently from a match.
    ///
    /// Non-fatal at the call site like the loadout: a node too old to answer
    /// leaves the range's items drawn but inert, which is a range missing a
    /// convenience rather than a client that will not start.
    pub fn items(&self) -> Result<ItemsResponse, ApiError> {
        self.get("/api/hassault/items")?
            .into_json()
            .map_err(|e| ApiError::Decode(e.to_string()))
    }

    /// The four grenades, in slot order.
    ///
    /// Non-fatal at the call site, like the loadout: a node that cannot answer
    /// leaves the tray empty and the throw key doing nothing, which is a game
    /// missing a mechanic rather than a client that will not start.
    pub fn tacticals(&self) -> Result<Vec<TacticalSpec>, ApiError> {
        self.get("/api/hassault/tacticals")?
            .into_json()
            .map_err(|e| ApiError::Decode(e.to_string()))
    }

    /// The constants a grenade's flight is integrated with.
    ///
    /// Non-fatal at the call site, and the fallback is *no preview at all*
    /// rather than a guessed one: a trajectory integrated with numbers this
    /// client invented would be an aiming aid confidently pointing somewhere the
    /// grenade will not go, which is worse than not drawing one.
    pub fn throw_physics(&self) -> Result<ThrowPhysics, ApiError> {
        self.get("/api/hassault/throw")?
            .into_json()
            .map_err(|e| ApiError::Decode(e.to_string()))
    }

    /// The developer console's registry: every CVar, ConCommand and macro.
    ///
    /// **Fetched, never declared.** `console.py` owns this table and
    /// `registry.ts` reads the same route; a Rust copy would be a third
    /// definition of the same thing, and the way a third definition fails is a
    /// console offering a command the node has never heard of.
    ///
    /// Non-fatal at the call site by design: an older node with no such route
    /// answers 404, and the console still runs — it loses completion and
    /// validation, not the ability to send a line. See `ClientCvars` for why a
    /// failed fetch also changes no rendering.
    pub fn console_definitions(&self) -> Result<Definitions, ApiError> {
        self.get("/api/hassault/console/definitions")?
            .into_json()
            .map_err(|e| ApiError::Decode(e.to_string()))
    }

    /// The player's inventory.
    ///
    /// There is no "what am I wearing" route and this client does not want one:
    /// asking for a second endpoint to save a four-line filter would be a second
    /// source of truth for the same fact. The browser reads the same list.
    pub fn skins(&self) -> Result<Vec<SkinInstance>, ApiError> {
        self.get("/api/hassault/skins/inventory")?
            .into_json()
            .map_err(|e| ApiError::Decode(e.to_string()))
    }
    // ---- the map designer ---------------------------------------------------
    //
    // There is no route here for reading a draft's *map*, and that absence is
    // the design. A draft is addressed as `draft:<id>`, so `map_info` and
    // `map_cubes` above already serve one — the same two calls that stand a
    // world up for a match stand one up for a map being edited. What follows is
    // only the half a match has no use for: the document, the edits, and the
    // ownership overlay.

    /// Open a map for editing. `from` is a bundled map name, or empty for blank.
    pub fn create_draft(&self, from: &str) -> Result<DraftInfo, ApiError> {
        let url = format!("{}/api/hassault/maps/drafts", self.base);
        let body = if from.is_empty() {
            ureq::json!({})
        } else {
            ureq::json!({ "from": from })
        };
        self.send(self.agent.post(&url).send_json(body), "maps/drafts")
    }

    pub fn draft(&self, id: &str) -> Result<DraftInfo, ApiError> {
        self.get(&format!("/api/hassault/maps/drafts/{id}"))?
            .into_json()
            .map_err(|e| ApiError::Decode(e.to_string()))
    }

    /// One typed edit. The response carries the new revision and the lint, so a
    /// caller never has to ask a second time to know whether to re-fetch.
    pub fn edit_draft(&self, id: &str, edit: serde_json::Value) -> Result<DraftInfo, ApiError> {
        let url = format!("{}/api/hassault/maps/drafts/{id}", self.base);
        self.send(
            self.agent.request("PATCH", &url).send_json(edit),
            "maps/drafts/edit",
        )
    }

    pub fn undo_draft(&self, id: &str) -> Result<DraftInfo, ApiError> {
        let url = format!("{}/api/hassault/maps/drafts/{id}/undo", self.base);
        self.send(self.agent.post(&url).call(), "maps/drafts/undo")
    }

    pub fn redo_draft(&self, id: &str) -> Result<DraftInfo, ApiError> {
        let url = format!("{}/api/hassault/maps/drafts/{id}/redo", self.base);
        self.send(self.agent.post(&url).call(), "maps/drafts/redo")
    }

    pub fn save_draft(&self, id: &str, name: &str) -> Result<SavedMap, ApiError> {
        let url = format!("{}/api/hassault/maps/drafts/{id}/save", self.base);
        self.send(
            self.agent
                .post(&url)
                .send_json(ureq::json!({ "name": name })),
            "maps/drafts/save",
        )
    }

    /// Which brush painted each cell, as little-endian `uint16`.
    ///
    /// Fetched rather than derived, because it is only knowable while the
    /// brushes are being applied — they compose by overwrite, so recovering it
    /// afterwards means replaying the whole list, which is the compile again.
    pub fn draft_owners(&self, id: &str, cubic_size: usize) -> Result<Vec<u8>, ApiError> {
        let res = self.get(&format!("/api/hassault/maps/drafts/{id}/owners"))?;
        let expected = cubic_size * 2;
        let mut buf = Vec::with_capacity(expected.min(1 << 22));
        res.into_reader()
            .take((expected as u64) + 1)
            .read_to_end(&mut buf)
            .map_err(|e| ApiError::Http(e.to_string()))?;
        Ok(buf)
    }

    /// The texture palette. Served for the `plane_order` reason: a local copy
    /// would eventually name a slot the node no longer catalogues.
    pub fn textures(&self) -> Result<Vec<TextureRow>, ApiError> {
        self.get("/api/hassault/textures")?
            .into_json()
            .map_err(|e| ApiError::Decode(e.to_string()))
    }

    /// Shared tail for the write calls above: one place that turns a `ureq`
    /// result into an `ApiError` and decodes the body, so eight methods do not
    /// carry eight copies of the same match.
    fn send<T: serde::de::DeserializeOwned>(
        &self,
        result: Result<ureq::Response, ureq::Error>,
        path: &str,
    ) -> Result<T, ApiError> {
        match result {
            Ok(res) => res.into_json().map_err(|e| ApiError::Decode(e.to_string())),
            // The status is kept rather than flattened: a 409 from `save` means
            // "that map exists, pass overwrite" and a 422 means "this document
            // will not build", and the editor says different things about them.
            Err(ureq::Error::Status(code, _)) => Err(ApiError::Status(code, path.to_string())),
            Err(e) => Err(ApiError::Http(e.to_string())),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_sign_in_poll_is_pending_done_or_failed() {
        use serde_json::json;
        assert_eq!(parse_poll(&json!({"pending": true})), AuthPoll::Pending);
        // A provider's "slow down" is pending with an error attached.
        assert_eq!(
            parse_poll(&json!({"pending": true, "error": "slow_down"})),
            AuthPoll::Pending
        );
        assert_eq!(
            parse_poll(&json!({"error": "access_denied"})),
            AuthPoll::Failed("access_denied".into())
        );
        assert_eq!(parse_poll(&json!({})), AuthPoll::Pending);
        let done = parse_poll(&json!({
            "token": "jwt",
            "account": {"id": "a1", "display_name": "Sable", "handle": null}
        }));
        assert_eq!(
            done,
            AuthPoll::Done {
                token: "jwt".into(),
                account: Account {
                    id: "a1".into(),
                    display_name: "Sable".into(),
                    handle: None
                }
            }
        );
    }

    #[test]
    fn a_token_makes_the_socket_the_accounts_and_none_leaves_a_guest() {
        let node = NodeApi::new("https://games.example/");
        assert_eq!(
            node.account_ws_url("a b"),
            "wss://games.example/hassault-ws?token=a%20b"
        );
        assert!(node.guest_ws_url("Sable").contains("guest=1"));
        assert!(NodeApi::new("http://x")
            .with_token(Some(""))
            .token
            .is_none());
        assert_eq!(
            NodeApi::new("http://x")
                .with_token(Some("t"))
                .token
                .as_deref(),
            Some("t")
        );
    }

    #[test]
    fn the_socket_address_follows_the_http_one() {
        assert_eq!(
            NodeApi::new("http://127.0.0.1:8000").ws_url(),
            "ws://127.0.0.1:8000/ws"
        );
        assert_eq!(
            NodeApi::new("https://node.example/").ws_url(),
            "wss://node.example/ws"
        );
    }

    #[test]
    fn a_game_server_is_joined_as_a_guest_on_its_own_socket() {
        // Not `/ws`: that path does not exist on the game server, and the failure
        // is a 404 on the upgrade that reads as the server being down.
        assert_eq!(
            NodeApi::new("https://horrible-games.fly.dev").guest_ws_url("Operative-417"),
            "wss://horrible-games.fly.dev/hassault-ws?guest=1&name=Operative-417"
        );
        // A callsign is typed by a person. Unencoded, the `&` would end the name
        // and start a parameter of the player's choosing.
        assert_eq!(
            NodeApi::new("http://127.0.0.1:9200/").guest_ws_url("a b&token=x"),
            "ws://127.0.0.1:9200/hassault-ws?guest=1&name=a%20b%26token%3Dx"
        );
    }

    #[test]
    fn a_null_is_read_as_a_default_not_a_parse_failure() {
        // Every `light` entity in every real map carries `"yaw": null`, so this
        // is not a defensive nicety — without it the client cannot load a single
        // map the node actually serves, while every hand-written fixture passes.
        let json = r#"{
            "name":"hd_crossing","ssize":128,"cubic_size":16384,
            "waterlevel":null,"plane_order":["type"],
            "entities":[{"type":1,"name":"light","x":63,"y":63,"z":9,"yaw":null,
                         "attrs":[112,255,240,206,0,0,0]}]
        }"#;
        let info: MapInfo = serde_json::from_str(json).unwrap();
        assert_eq!(info.waterlevel, 0.0);
        assert_eq!(info.entities[0].yaw, 0.0);
        assert_eq!(info.entities[0].name, "light");
    }

    #[test]
    fn a_weapon_is_read_with_the_wire_s_own_spelling() {
        // The camelCase keys are the trap: read as `zoom_levels` and
        // `hipfire_spread`, both come back empty on every weapon, and the only
        // symptom is a sniper with no scope and a crosshair that never opens.
        let json = r#"[{"id":"sniper","name":"sniper rifle","interval":1.5,"mag":5,
            "kickback":9.0,"spread":0.001,"hipfireSpread":0.027,
            "zoomLevels":[2.0,4.0],"damage":90,"pellets":1}]"#;
        let weapons: Vec<WeaponSpec> = serde_json::from_str(json).unwrap();
        assert_eq!(weapons[0].id, "sniper");
        assert_eq!(weapons[0].zoom_levels, vec![2.0, 4.0]);
        assert!((weapons[0].hipfire_spread - 0.027).abs() < 1e-6);
    }

    #[test]
    fn a_spray_pattern_survives_the_wire_s_camel_case() {
        // The same trap as `zoomLevels`, with two nastier failures. Read as
        // `spray_reset`, the reset arrives as `0.0` and the pattern restarts on
        // *every* shot — a rifle with no recoil at all. Read as
        // `residual_spread`, the cone arrives as `0.0` and the training range's
        // rifle becomes a perfect laser. Both look like features.
        let json = r#"[{"id":"assault","name":"rifle","interval":0.0857,"mag":20,
            "kickback":1.6,"spread":0.021,"hipfireSpread":0.021,"damage":21,"pellets":1,
            "spray":[[0.0,0.0],[0.0004,0.0092],[0.0009,0.0192]],
            "sprayReset":0.35,"residualSpread":0.004}]"#;
        let weapons: Vec<WeaponSpec> = serde_json::from_str(json).unwrap();
        let rifle = &weapons[0];
        assert_eq!(rifle.spray.len(), 3);
        assert!(
            (rifle.spray_reset - 0.35).abs() < 1e-6,
            "sprayReset was dropped"
        );
        assert!(
            (rifle.residual_spread - 0.004).abs() < 1e-6,
            "residualSpread was dropped"
        );
        // The cone the pattern leaves, not the one it replaced.
        assert!((rifle.residual_cone(0) - 0.004).abs() < 1e-6);
    }

    #[test]
    fn a_spray_offset_holds_at_the_last_entry_rather_than_wrapping() {
        // A pattern that restarted mid-magazine would be unlearnable, which
        // defeats the only reason it is a pattern.
        let json = r#"[{"id":"assault","name":"rifle","interval":0.1,"mag":20,
            "spread":0.02,"hipfireSpread":0.02,"damage":21,"pellets":1,
            "spray":[[0.0,0.0],[0.001,0.01]],"sprayReset":0.35,"residualSpread":0.004}]"#;
        let weapons: Vec<WeaponSpec> = serde_json::from_str(json).unwrap();
        let rifle = &weapons[0];
        assert_eq!(rifle.spray_offset(1), [0.001, 0.01]);
        assert_eq!(rifle.spray_offset(2), [0.001, 0.01]);
        assert_eq!(rifle.spray_offset(999), [0.001, 0.01]);
    }

    #[test]
    fn a_weapon_with_no_pattern_keeps_its_own_cone() {
        // Four of the five weapons, and any server too old to send one.
        let json = r#"[{"id":"sniper","name":"sniper","interval":1.0,"mag":5,
            "spread":0.002,"hipfireSpread":0.055,"damage":90,"pellets":1,
            "zoomLevels":[2.0,4.0]}]"#;
        let weapons: Vec<WeaponSpec> = serde_json::from_str(json).unwrap();
        let sniper = &weapons[0];
        assert!(sniper.spray.is_empty());
        assert_eq!(sniper.spray_offset(4), [0.0, 0.0]);
        assert!((sniper.residual_cone(0) - 0.055).abs() < 1e-6);
        assert!((sniper.residual_cone(1) - 0.002).abs() < 1e-6);
    }

    #[test]
    fn apply_spray_cannot_flip_the_aim_over_the_pole() {
        // A real pattern is a small climb and can never reach vertical, but a
        // table edited to something silly should bend the aim rather than invert
        // it — an unclamped pitch makes the view matrix NaN.
        let (_, pitch) = apply_spray(0.0, 1.5, [0.0, 5.0]);
        assert!(pitch < std::f32::consts::FRAC_PI_2);
        let (_, pitch) = apply_spray(0.0, -1.5, [0.0, -5.0]);
        assert!(pitch > -std::f32::consts::FRAC_PI_2);
    }

    #[test]
    fn an_inventory_is_read_with_the_wire_s_camel_case_and_survives_a_missing_definition() {
        // `r##` rather than `r#`: a colour literal contains `"#`, which ends a
        // single-hash raw string in the middle of the fixture.
        let json = r##"[
            {"instanceId":"a","skinId":"assault_slate","floatValue":0.0345,
             "isEquipped":true,"wearName":"Factory New",
             "definition":{"weaponId":"assault","baseColor":"#38bdf8",
                           "accentColor":"#f43f5e","patternType":"solid"}},
            {"instanceId":"b","skinId":"gone","floatValue":0.5,"isEquipped":true}
        ]"##;
        let items: Vec<SkinInstance> = serde_json::from_str(json).unwrap();
        assert!(items[0].is_equipped);
        assert_eq!(items[0].definition.as_ref().unwrap().weapon_id, "assault");
        // A definition the node could not resolve is `None`, not a default with
        // an empty colour that would render as black.
        assert!(items[1].definition.is_none());
    }

    #[test]
    fn map_info_tolerates_fields_this_build_does_not_know() {
        // The node's `MapInfo` carries a dozen keys this client has no use for,
        // and will grow more. Refusing to parse on an unknown key would make
        // every backend release a client release.
        let json = r#"{
            "name": "hd_pit", "title": "Pit", "ssize": 128, "cubic_size": 16384,
            "plane_order": ["type","floor"], "entities": [],
            "magic": "CUBE", "version": 10, "maprevision": 3, "some_new_field": 1
        }"#;
        let info: MapInfo = serde_json::from_str(json).unwrap();
        assert_eq!(info.ssize, 128);
        assert_eq!(info.plane_order.len(), 2);
    }
}
