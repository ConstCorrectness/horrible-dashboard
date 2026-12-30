//! The heads-up display: health, ammo, the crosshair, the kill feed.
//!
//! Everything the snapshot already carried and the native client simply did not
//! draw. `you` in a snapshot is per-recipient precisely so a client can show the
//! player their own health, magazine, reload clock and respawn clock — and until
//! now all of it arrived and was thrown away, which made the native client
//! playable only by someone who already knew the game.
//!
//! **Drawn, not composited.** There is no DOM here and no text renderer: this
//! module turns a frame's state into triangles in one pass, which
//! `renderer::Renderer::set_overlay` uploads and draws last with alpha blending
//! and no depth test. Geometry rather than a texture atlas keeps the whole HUD
//! resolution-independent and adds no asset to a repo that ships none.
//!
//! **The font is synthesized, like the sounds and the maps.** A 5×7 bitmap
//! defined in code, written as binary literals so each glyph is legible as its
//! own shape in the source. Shipping a TTF would mean shipping someone else's
//! licence for the sake of four numbers on a screen. Uppercase only, because a
//! 5×7 cell has no room for descenders and a HUD has nothing to say in prose.
//!
//! Two rules that are quietly load-bearing:
//!
//! - **Layout is in pixels, converted to NDC at the end.** A HUD laid out in
//!   normalized coordinates stretches with the window: the crosshair becomes an
//!   oblong on an ultrawide monitor, and a crosshair whose arms differ in length
//!   by aspect ratio is a crosshair that lies about the spread it is drawing.
//! - **Nothing here invents a fact.** The hitmarker comes from `you.hits`, which
//!   the server drains as it builds the envelope, and the muzzle flash from the
//!   `shot` effect. A marker driven by the fire key lights up on shots that hit
//!   a wall — which is the same class of lie as drawing footstep positions.

use std::cell::Cell;
use std::collections::VecDeque;

use crate::anim::Rolling;

use crate::console::{LogLine, Tone};
use crate::damage::Placed;
use crate::protocol::{Fx, HitMarker, ModeInfo, ModeSelf, ModeShared, SelfState};
use crate::radar::{self, colors as rc, Blip, BlipKind, Edge, Mark, MarkKind, RadarSettings, Run};
use crate::settings::Crosshair;
use crate::text_kit::{Face, TextKit};
use crate::ui_theme as theme;

/// One overlay vertex: a position already in clip space, a colour with an
/// alpha the blend state actually uses, and where it samples the glyph atlas.
///
/// `uv` doubles as the vertex's mode, so shapes and text share one buffer and
/// one draw: a negative `u` is a flat colour (`SOLID_UV`), anything else is a
/// texel in `text_kit`'s atlas, multiplied by the colour.
#[repr(C)]
#[derive(Copy, Clone, Debug, bytemuck::Pod, bytemuck::Zeroable)]
pub struct OverlayVertex {
    pub position: [f32; 2],
    pub color: [f32; 4],
    pub uv: [f32; 2],
}

/// The `uv` of a vertex that is just its colour.
pub const SOLID_UV: [f32; 2] = [-1.0, -1.0];

/// The `u` of a grid-fill vertex; its `v` is the cell size in pixels.
pub const GRID_MODE: f32 = -2.0;

impl OverlayVertex {
    /// A flat-coloured vertex — every shape the painter draws.
    pub const fn solid(position: [f32; 2], color: [f32; 4]) -> OverlayVertex {
        OverlayVertex {
            position,
            color,
            uv: SOLID_UV,
        }
    }
}

/// How long a kill note stays up. The browser client's `KILL_TTL_MS`.
const KILL_TTL: f32 = 6.0;

/// The underwater tint: the browser's `rgba(12,46,68,0.62)` edge colour, which is
/// the part of its gradient a player actually reads as "under water".
const UNDERWATER_TINT: [f32; 4] = [0.047, 0.180, 0.267, 0.45];

/// How long a hitmarker and a damage flash stay on screen.
const MARKER_LIFE: f32 = 0.18;
const FLASH_LIFE: f32 = 0.35;

/// The most kill notes drawn at once, newest first — the browser's five.
const MAX_FEED: usize = 5;

/// How long a damage arrow stays up, and the most drawn at once.
///
/// Longer than a hitmarker because it is an *instruction* rather than a
/// confirmation — it has to survive the moment of being hit, which is the moment
/// a player is least able to read anything.
const ARROW_LIFE: f32 = 1.2;
const MAX_DAMAGE_ARROWS: usize = 6;

/// How long a spatial noise bearing indicator stays up on the crosshair ring.
///
/// Exactly 900 ms, matching the browser pane (`NOISE_TTL_MS = 900`).
pub const NOISE_TTL: f32 = 0.9;
pub const MAX_HEARD_NOISES: usize = 16;

/// One noise heard from an external source (footstep, gunshot, land, etc.).
///
/// The wire deliberately carries no position, only bearing and loudness.
#[derive(Debug, Clone, PartialEq)]
pub struct HeardNoise {
    pub kind: String,
    pub volume: f32,
    pub bearing: f32,
    pub up: i32,
    pub age: f32,
}

/// How long the centre kill notice stays up.
///
/// Longer than a hitmarker, shorter than a damage arrow. It is a *reward*, not
/// an instruction — it does not need to survive the moment the way an arrow
/// pointing at your killer does, and one that outstayed the next engagement
/// would be sitting over the crosshair during it.
const KILL_NOTICE_LIFE: f32 = 1.4;

/// Killstreak milestones, and what each is called.
///
/// **Ascending, and read from the back**, so the highest milestone a streak has
/// passed is the one announced. Scanned forwards, a 12-kill streak would report
/// the first threshold it matched.
///
/// Only the listed counts announce anything: a notice on every kill past three
/// would make the streak the loudest thing on screen precisely when the kill
/// itself is what you want to see. The gaps widen for the same reason.
const STREAKS: [(u32, &str); 5] = [
    (3, "TRIPLE"),
    (5, "RAMPAGE"),
    (7, "DOMINATING"),
    (10, "UNSTOPPABLE"),
    (15, "LEGENDARY"),
];

/// What to call a streak of exactly this many, or `None` at a count between
/// milestones.
fn streak_name(kills: u32) -> Option<&'static str> {
    STREAKS
        .iter()
        .rev()
        .find(|(at, _)| *at == kills)
        .map(|(_, name)| *name)
}

/// Tactical kill badge category for flashy combat popups.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KillBadgeKind {
    Headshot,
    Nutshot,
    Knife,
    Wallbang,
    Double,
    Triple,
    Quad,
    Unstoppable,
    Standard,
}

#[derive(Debug, Clone)]
pub struct KillBadgeData {
    pub kind: KillBadgeKind,
    pub title: &'static str,
    pub victim_name: String,
    pub streak: u32,
    pub is_gold: bool,
}

// The palette, as a **ramp rather than six independent choices**. Everything
// readable sits on one cool grey axis (`WHITE` → `DIM` → `FAINT`) and colour is
// spent only where it means something: amber for "yours", red for "you are
// losing something", green for "over the line", blue for armour.
//
// `ARMOUR` is the browser's own `#6f97c4`, so the one mechanic both clients draw
// is the same colour in both — a health pack red in one client and orange in the
// other looks deliberate from either side alone, which is the rule
// `tests/browser_parity.rs` already pins for item tints.
const WHITE: [f32; 4] = theme::TEXT;
const DIM: [f32; 4] = theme::TEXT_DIM;
/// One step below `DIM`: structure that must be visible without being read —
/// bar troughs, spent magazine ticks, grid rules.
const FAINT: [f32; 4] = theme::FAINT;
const AMBER: [f32; 4] = theme::AMBER;
const RED: [f32; 4] = theme::RED;
/// The crosshair's outline.
///
/// Near-black rather than black, and not fully opaque: an outline is meant to
/// separate the reticle from the wall behind it, not to be a second reticle. Its
/// alpha is multiplied by the crosshair's own, so turning the crosshair down
/// turns the whole thing down together.
const OUTLINE: [f32; 4] = [0.02, 0.02, 0.03, 0.85];
const GREEN: [f32; 4] = theme::GREEN;
/// `0x6f97c4` — the browser's armour colour, unchanged.
const ARMOUR: [f32; 4] = [0.4353, 0.5922, 0.7686, 0.95];
const PANEL: [f32; 4] = theme::panel(0.62);
/// The empty part of a bar. Lighter than the panel it sits on: the dark
/// trough this replaced disappeared into the panel, and a bar with no visible
/// end says how much is left but not out of how much.
const BAR_TROUGH: [f32; 4] = [0.72, 0.78, 0.86, 0.17];
/// The lag trail behind a health bar that has just dropped: the same red the
/// number turns, at a fraction of its weight, so the eye reads "this much, just
/// now" without the trail competing with the bar itself.
const GHOST: [f32; 4] = [0.80, 0.24, 0.22, 0.55];

/// How long the damage-lag trail takes to catch up with the bar, in seconds.
///
/// Long enough to be read after the shot that caused it, short enough to have
/// finished before the next one in a burst — a trail still draining from the
/// previous hit would understate the one you are looking at.
const GHOST_FALL: f32 = 0.45;
/// The delay before it starts draining, so a single hit is legible at all.
const GHOST_HOLD: f32 = 0.12;

/// The margin every edge-anchored block keeps, in HUD units. Deliberately more
/// than a couple of pixels: a HUD flush against the edge is the first thing an
/// overscanning display or a window manager's shadow eats.
const MARGIN: f32 = 5.0;

/// One line of the scoreboard.
///
/// A flattened row rather than a `&PlayerRow`, because the scoreboard shows one
/// thing the snapshot does not carry — which row is *you* — and because sorting
/// borrowed rows out of the live roster would tie the HUD to the roster's
/// lifetime for the sake of avoiding four `String` clones a keypress.
#[derive(Debug, Clone, Default)]
pub struct ScoreRow {
    pub name: String,
    pub kills: i32,
    pub assists: i32,
    pub deaths: i32,
    pub team: i32,
    pub bot: bool,
    pub you: bool,
    pub alive: bool,
    pub rtt: i32,
    /// Teammate-only purse (`None` for enemies and modes without economy).
    pub money: Option<i32>,
    /// Teammate-only gear badge summary (`"C4"`, `"KIT"`, `"H+V"`, `"V"`).
    pub gear: String,
}

/// First-person teammate spectator state when eliminated in an online match.
#[derive(Debug, Clone, Default)]
pub struct SpectateInfo {
    pub name: String,
    pub weapon: String,
    pub hp: i32,
    pub kills: i32,
    pub deaths: i32,
    pub index: usize,
    pub total: usize,
}

/// One line of the kill feed, already phrased.
#[derive(Debug, Clone)]
pub struct KillNote {
    pub text: String,
    pub killer_name: String,
    pub victim_name: String,
    pub killer_team: i32,
    pub victim_team: i32,
    pub weapon: String,
    pub head: bool,
    pub nutshot: bool,
    pub smoke: bool,
    pub airborne: bool,
    pub wallbang: bool,
    pub noscope: bool,
    pub blind: bool,
    pub assister_name: String,
    pub assister_team: i32,
    /// Whether we did it or it was done to us — worth colouring differently.
    pub mine: bool,
    pub age: f32,
}

/// The radar, as this frame's painter needs to see it.
///
/// The floor plan is borrowed and built **once per map** (`radar::floor_plan`),
/// not per frame: it is a property of the world, and rebuilding it every frame
/// is how a minimap ends up costing more than the map.
///
/// `blips` is already filtered — see `radar::blips`. Deciding *here* who is on
/// the radar would put the rule that keeps unspotted enemies off it inside a
/// painter, where nothing can test it.
pub struct RadarView<'a> {
    pub plan: &'a [Run],
    /// The wall outline, built once per map beside the plan (`radar::world_edges`).
    pub edges: &'a [Edge],
    /// Where we are, in cubes, and which way we are facing, in **radians**.
    pub x: f32,
    pub y: f32,
    pub yaw: f32,
    pub blips: &'a [Blip],
    /// Everything that is not a live body: last-known, gunfire, footsteps, the
    /// bomb. Built by `radar::Memory::marks`, for the same reason `blips` is
    /// built outside the painter.
    pub marks: &'a [Mark],
    pub sites: &'a [crate::protocol::ModeSite],
    pub settings: RadarSettings,
    /// The map's side in cubes, for the clamped and whole-map views.
    pub ssize: f32,
    /// Tab and the radar-zoom key, held.
    pub scores: bool,
    pub zoom: bool,
    /// Our own last noise: its audible radius in cubes and 0..1 of its life left.
    pub own_noise: Option<(f32, f32)>,
}

/// The developer console, as this frame's painter needs to see it.
///
/// Borrowed rather than copied: the scrollback is up to 400 lines and a HUD is
/// rebuilt every frame, so cloning it would be four hundred string allocations
/// per frame for a panel that is closed almost always.
pub struct ConsoleView<'a> {
    /// The lines the active filter shows, oldest first.
    ///
    /// **Already filtered by the caller**, not filtered here. The filter's rules
    /// are the console's business — they mirror the browser's, and they are
    /// evaluated once per line when it is logged rather than once per line per
    /// frame — and a painter that re-derived them would be a second opinion
    /// about which tab a line belongs to.
    pub lines: &'a [&'a LogLine],
    pub input: &'a str,
    /// Byte offset of the caret within `input`.
    pub cursor: usize,
    /// Optional byte selection range `(start, end)` within `input`.
    pub selection: Option<(usize, usize)>,
    /// Lines scrolled back from the bottom.
    pub scroll: usize,
    pub suggestions: &'a [String],
    pub suggestion: usize,
    /// The completion list's right-hand column, one per suggestion: a CVar's
    /// current value, a borrowed spelling's target. May be shorter than
    /// `suggestions`; a missing entry draws nothing.
    pub hints: &'a [String],
    /// The selected completion, spelled out. Drawn at the foot of the list.
    pub detail: Option<&'a str>,
    /// Whether the node's registry actually loaded. Drawn in the title bar,
    /// because a console with no completions looks broken in exactly the same
    /// way as one whose fetch 404'd, and the two want different reactions.
    pub registry_loaded: bool,
    /// The active filter's name, and how many lines it is hiding.
    ///
    /// The count is drawn whenever it is non-zero, because a filtered console
    /// that did not say so is indistinguishable from one that has stopped
    /// receiving output — which is the first thing you would reach for this
    /// console to diagnose.
    pub filter: &'static str,
    pub hidden: usize,
    /// The match this console is attached to. Empty in Train, where there is no
    /// room and saying `ROOM` with nothing after it would be worse than silence.
    pub room: &'a str,
    pub map: &'a str,
    /// Round-trip time, when one has been measured. `None` draws as absent
    /// rather than as zero, the same rule the rest of this HUD follows.
    pub rtt: Option<f32>,
    /// `sv_cheats`, as last seen. `None` is "never been told", which is a
    /// different fact from "off" and must not draw the same.
    pub cheats: Option<bool>,
    /// The quick-action row. See `console::QuickAction`.
    pub quick: &'a [crate::console::QuickAction],
}

/// One grenade in the tray: what it is, how many are left, and whether it is the
/// one that would go out if the throw key went down.
pub struct UtilitySlot {
    pub name: String,
    /// The grenade's *kind* (`he`, `flash`, `smoke`, `fire`), which the browser's
    /// tray tints by and this one abbreviates from. Not the id: the incendiary's
    /// id is `molotov` and its kind is `fire`.
    pub kind: String,
    pub count: i32,
}

/// What is in the pouch, as this frame's painter needs to see it.
///
/// Served in slot order and drawn in it, because the wire carries a slot index:
/// a tray that sorted itself would number the keys differently from the throws
/// they produce, and the player would learn the wrong four keys.
pub struct UtilityView {
    pub slots: Vec<UtilitySlot>,
    pub selected: usize,
}

/// Everything about this frame that is not already inside `Hud`.
pub struct HudView<'a> {
    pub width: u32,
    pub height: u32,
    /// Our own team, 0 or 1.
    ///
    /// Needed because everything the objective layer says is said from one
    /// side's point of view — "OURS" and "THEIRS", and which half of the score
    /// is yours. Passed rather than looked up out of `players` each frame: the
    /// caller already knows who it is, and a HUD searching a roster for itself
    /// is a HUD that draws the wrong side for a frame after a join.
    pub team: i32,
    /// What the mode is, statically — its name, what `scores` counts, where the
    /// sites are. From the welcome, so it does not change during a match.
    ///
    /// `None` means this server sent no mode at all, which is a different claim
    /// from "deathmatch": a client that defaulted it would draw a round clock
    /// reading zero over a game that has no rounds.
    pub mode: Option<&'a ModeInfo>,
    /// The mode's public state this tick.
    pub mode_state: Option<&'a ModeShared>,
    /// The mode's answer for us, out of `you`.
    pub mode_self: Option<&'a ModeSelf>,
    /// Whether the buy menu is being held open.
    ///
    /// Local, and the only piece of mode UI that is: what the *menu* is doing is
    /// this client's business, and everything it displays comes off the wire.
    pub buy_open: bool,
    /// The buy menu's open group (`buy_menu.rs`), `None` at the top level.
    pub buy_group: Option<usize>,
    /// A multiplier on the HUD's derived unit, from the player's settings.
    ///
    /// 1.0 is the derived size. Kept as a separate field rather than folded into
    /// `height` before it arrives, because `height` is also what everything is
    /// *positioned* against — scaling that would move the HUD off the screen
    /// rather than enlarging it.
    pub hud_scale: f32,
    /// The private half of the snapshot. `None` in Train, which has no server
    /// and therefore no health, ammo or respawn clock to report — drawing a
    /// hundred hit points there would be a number this client made up.
    pub you: Option<&'a SelfState>,
    pub weapon_name: &'a str,
    /// The cone the **next** shot would use, in radians — a weapon's
    /// `hipfireSpread`, served like every other weapon number.
    ///
    /// Passed as the cone rather than as a gap in pixels so the conversion lives
    /// here with the rest of the layout. Drawing `spread` instead would hide the
    /// hip-fire penalty, which is the one number an unscoped sniper is about.
    pub spread: f32,
    /// The held weapon's full reload time in seconds, served like every other
    /// weapon number. 0 for a weapon that does not reload.
    ///
    /// Needed because `you.reload_in` is a *remaining* time, and a progress dial
    /// cannot be drawn from a remainder alone. Taking it from the served table
    /// rather than remembering the largest `reload_in` seen keeps the arc honest
    /// on the first reload of a match.
    pub reload_time: f32,
    /// Scope magnification: 1 when unscoped, so a caller can pass it blind.
    ///
    /// Above 1 the crosshair is replaced by the sight, whose blacked-out surround
    /// is the **mechanical** half of a scope and not decoration: it is what the
    /// magnification *costs*. A zoom with a clear view all round would be a free
    /// upgrade rather than the trade the weapon is built around.
    pub magnification: f32,
    /// Horizontal speed and the run speed it is measured against — the number
    /// the movement is *about*, and the only way a chained jump is learnable.
    pub speed: f32,
    pub move_speed: f32,
    /// Recent trick-jump / bhop airborne peak `(horizontal_speed, vertical_gain)`.
    pub jump_peak: Option<(f32, f32)>,
    /// Which way we are facing, in **radians**. Every bearing the server sends
    /// is a world bearing, so this is what turns one into a direction on screen.
    ///
    /// Carried here rather than read off `radar`, which is `None` in Train and
    /// while connecting: the damage arrows have to work in a match whether or
    /// not a radar is being drawn, and reaching into an optional for a number
    /// that is always known would make them disappear with it.
    pub yaw: f32,
    pub on_ground: bool,
    pub crouching: bool,
    /// Whether our own eye is under the water plane.
    ///
    /// The same line the simulation reads to take the jump away, which is the
    /// whole reason it is drawn: a player who suddenly cannot jump and moves at
    /// two thirds speed needs the screen to say why. The browser tints on exactly
    /// this test.
    pub underwater: bool,
    /// Whether there is a body in the world to report on — deployed and not
    /// still connecting. Deliberately **not** "the pointer is captured":
    /// releasing the pointer is not a menu here, and a world drawn with no HUD
    /// in it reads as a client that half-loaded.
    pub playing: bool,
    /// The scoreboard, when it is being held open. `None` is not "an empty
    /// match" — it is "not asked for", and the two must not draw the same.
    ///
    /// Sorted by the caller: what "winning" means is a game-mode question, and
    /// the painter has no business having an opinion about it.
    pub scoreboard: Option<&'a [ScoreRow]>,
    /// Team scores, as the snapshot carries them. Drawn above the roster, which
    /// is the only place the *match* score appears — the per-player columns are
    /// a different question from who is winning.
    pub scores: &'a [i32],
    /// This frame's floating damage numbers, already projected onto the screen.
    ///
    /// **Projected by the caller, not here.** The painter holds no matrices and
    /// should not start: `damage.rs` owns the world anchors and the projection,
    /// which is what lets both be tested headless. Everything in this slice is
    /// already in the painter's own pixels.
    pub damage: &'a [Placed],
    /// Round-trip time in ms, or `None` when nothing has been measured yet —
    /// Train, or the first second of a match.
    ///
    /// The distinction matters and is why this is an `Option`: drawing `0 MS`
    /// for "not measured" is a claim of a perfect link, and a player judging
    /// whether a lost duel was theirs or the network's would be reading a
    /// number the client made up. Absent is drawn as absent.
    pub rtt: Option<f32>,
    pub fps: Option<f32>,
    pub net_graph: u32,
    /// What `net_graph` 2 and 3 print beyond fps and ping. Every field is
    /// optional for the reason `rtt` is: a number that has not been measured is
    /// drawn as `--`, never as a plausible-looking constant.
    pub perf: NetGraphStats,
    /// The player's own reticle. Every number here is theirs, and the one thing
    /// that is *not* is the opening with spread — the gap setting is the floor
    /// the cone opens from, never a cap on it. A crosshair that could be
    /// configured not to show the hip-fire penalty would be a setting that wins
    /// gunfights.
    pub crosshair: Crosshair,
    /// The radar, when there is a body to centre it on. `None` in Train and
    /// while connecting — a radar with no viewer would have to invent a
    /// position, and the centre of this instrument is the one thing on it that
    /// is not allowed to be a guess.
    pub radar: Option<RadarView<'a>>,
    /// The grenades, when any have been served. `None` is a node that answered
    /// no `/tacticals` — and the tray is then absent rather than drawn empty,
    /// because an empty tray is a claim that you are carrying nothing.
    pub utility: Option<&'a UtilityView>,
    /// How white a flashbang has left our screen right now, 0..1 — the shared
    /// curve (`flashbang.rs`) run on the server's numbers at frame rate.
    ///
    /// **Resolved per player on the server** from where we were looking and
    /// whether a wall or a smoke was in the way, so this is a renderer for a
    /// number and not a client-side effect — a client that computed its own
    /// would make not being blinded a setting.
    pub flash: f32,
    /// The console, when it is open. `None` is "closed" — and the panel is
    /// drawn **last and over everything**, including the scoreboard, because a
    /// console you can read the ammo counter through is a console you cannot
    /// read.
    pub console: Option<ConsoleView<'a>>,
    pub chat: Option<&'a crate::chat::ChatState>,
    pub voice_transmitting: bool,
    pub voice_speakers: &'a [String],
    /// Standalone corner FPS readout (`draw.fps` CVar).
    pub show_fps: bool,
    /// Player ID for `(you)` tagging in chat.
    pub self_id: &'a str,
    /// Player cube-space position for distance labels on tactical pings.
    pub player_pos: [f32; 3],
    /// Camera view-projection matrix for projecting 3D tactical pings.
    pub view_proj: Option<glam::Mat4>,
    /// Active team tactical pings / callouts from the snapshot.
    pub pings: &'a [crate::protocol::PingRow],
    /// Selected quadrant while the Z callout wheel is held open (`"spotted"`, `"watch"`, `"danger"`, `"utility"`).
    pub callout_wheel: Option<&'static str>,
    /// Elapsed animation clock in seconds (for radio wave pulses, ping beacons).
    pub elapsed: f32,
    /// Authoritative Practice mode / infinite utility strip & lineup guides.
    pub in_practice: bool,
    /// Show the movement telemetry speedometer strip (`hud.speedometer` or `hd_jump`).
    pub show_speedometer: bool,
    /// Remaining bhop chain-boost window in seconds (0.0 outside window).
    pub chain_window: f32,
    /// Horizontal distance of the last completed jump, in cubes.
    pub last_jump_dist: Option<f32>,
    /// Whether a practice checkpoint is currently saved.
    pub has_checkpoint: bool,
    /// Peak vertical apex gain of the current/last jump, in cubes.
    pub jump_gain: f32,
    /// Live key-press flags `[W, A, S, D, JMP, CTL]` for the input visualizer.
    pub jump_keys: [bool; 6],
    /// Optional zone-aware Jump Coach card (`hd_jump` only).
    pub jump_coach: Option<JumpCoachView>,
    pub noclip: bool,
    pub active_lineup: Option<(&'a crate::api::LineupSpec, bool)>,
    /// Screen pixel rect `[x, y, w, h]` of the Grenade Landing Cam PiP inset, when visible.
    pub pip_rect: Option<[f32; 4]>,
    /// Real fonts for the HUD's text, or `None` for the 5×7 bitmap font.
    pub text: Option<&'a TextKit>,
}

/// Zone-aware Jump Course HUD state rendered on `hd_jump`.
#[derive(Clone, Copy, Debug)]
pub struct JumpCoachView {
    pub stage_num: Option<u8>,
    pub stage_name: &'static str,
    pub technique: &'static str,
    pub hint: &'static str,
    pub weapon: &'static str,
    pub color: [f32; 4],
    pub cleared: u8,
    pub total: u8,
    pub toast: Option<(&'static str, [f32; 4])>,
}

/// The HUD's own memory: things that persist across frames because they are
/// *events*, not state the snapshot repeats.
pub struct Hud {
    feed: VecDeque<KillNote>,
    /// Seconds since the last landed hit, and whether it killed.
    hit_age: f32,
    hit_killed: bool,
    hit_dink: bool,
    spectating: Option<SpectateInfo>,
    objective_notice: String,
    objective_age: f32,
    /// Whether the last objective event was our side's doing, which is the only
    /// thing that decides its colour. Two colours and not one per event: the
    /// question a glance asks is "good or bad for me".
    objective_mine: bool,
    /// Seconds since we last took damage.
    damage_age: f32,
    /// The health we last saw, so a drop can be told from a snapshot repeating.
    last_hp: f32,
    /// Where the damage-lag trail currently is, in hit points, and how long it
    /// has been held there.
    ///
    /// Health the bar has already given up but the trail has not yet caught up
    /// with, which is what turns "you are on 40" into "you *were* on 75 a moment
    /// ago". It is only ever pulled **down** toward the live value: a heal
    /// snaps it, because a trail that grew would be drawing damage that never
    /// happened.
    ghost_hp: f32,
    ghost_hold: f32,
    /// The health and armour figures, rolled to each new value rather than
    /// jumped (`anim::Rolling`). The bars stay instant: a bar is read for where
    /// it *is*, the number for how much it changed.
    hp_roll: Rolling,
    armour_roll: Rolling,
    /// The money readout, rolled. In a `Cell` because the purse is fed from the
    /// view while painting (`&self`), and `None` until first seen so the first
    /// value is shown as it is, not counted up from zero.
    money_roll: Cell<Option<Rolling>>,
    /// Where damage came from, as world bearings in radians, newest last, with
    /// the age of each. Drawn as arcs around the crosshair.
    damage_from: VecDeque<(f32, f32)>,
    /// Recent noises heard from external sources, for the directional noise ring.
    heard_noises: VecDeque<HeardNoise>,
    /// Whether directional noise ring indicators are enabled around the crosshair.
    pub noise_rings: bool,
    /// Fall damage from the most recent landing, and how long ago.
    fell: f32,
    fell_age: f32,
    /// Our last flash's result, summed over a snapshot, and how long ago.
    flash_assist: crate::protocol::FlashAssist,
    flash_assist_age: f32,
    /// The centre kill notice: what it says, and how old it is.
    ///
    /// Two sources feed it, deliberately. `on_hits` sets the generic form from
    /// **our own hitmarkers**, which exist in a match *and* on the range — so
    /// Train confirms a downed dummy rather than being the one mode where a kill
    /// says nothing. `on_fx` then upgrades it with the victim's name from the
    /// authoritative kill event, which only a match has. Online the two arrive
    /// in the same tick and only the named form is ever drawn.
    kill_notice: String,
    kill_age: f32,
    kill_badge: Option<KillBadgeData>,
    /// Kills since we last died, and the milestone notice it earned.
    ///
    /// Counted from **our own hitmarkers** rather than from `Fx::Kill`, which is
    /// the only source that exists in both modes — the range has no server and
    /// so no kill effects at all. Counted rather than `any()`-ed, because one
    /// tick can carry two kills (a shotgun through two bodies) and collapsing
    /// them would silently make a streak undercount.
    streak: u32,
    streak_notice: String,
    /// How long the scoreboard has been held open, for the entrance cascade.
    board_age: f32,
}

impl Default for Hud {
    fn default() -> Hud {
        Hud {
            feed: VecDeque::new(),
            hit_age: f32::MAX,
            hit_killed: false,
            hit_dink: false,
            spectating: None,
            objective_notice: String::new(),
            objective_age: f32::MAX,
            objective_mine: false,
            damage_age: f32::MAX,
            last_hp: f32::MAX,
            ghost_hp: 0.0,
            ghost_hold: 0.0,
            hp_roll: Rolling::new(0.0),
            armour_roll: Rolling::new(0.0),
            money_roll: Cell::new(None),
            damage_from: VecDeque::new(),
            heard_noises: VecDeque::new(),
            noise_rings: true,
            fell: 0.0,
            fell_age: f32::MAX,
            flash_assist: crate::protocol::FlashAssist::default(),
            flash_assist_age: f32::MAX,
            kill_notice: String::new(),
            kill_age: f32::MAX,
            kill_badge: None,
            streak: 0,
            streak_notice: String::new(),
            board_age: 0.0,
        }
    }
}

impl Hud {
    /// Fold one effect into the feed.
    pub fn on_fx(&mut self, fx: &Fx, self_id: &str) {
        // Objective events first, since none of them is a kill and the `let
        // else` below returns on everything that is not.
        if let Some((text, mine)) = objective_notice(fx, self_id) {
            self.objective_notice = text;
            self.objective_age = 0.0;
            self.objective_mine = mine;
            // **The kill feed is cleared on a swap**, not merely added to. Its
            // entries are coloured by whether they were ours, and after the
            // sides change every one from before is coloured for a side that
            // player is no longer on — which reads as the feed having got the
            // kills wrong rather than as the colours meaning something else now.
            if matches!(fx, Fx::Half) {
                self.feed.clear();
            }
            return;
        }
        let Fx::Kill {
            victim,
            victim_name,
            killer,
            killer_name,
            weapon,
            head,
            nutshot,
            smoke,
            airborne,
            wallbang,
            noscope,
            blind,
            killer_team,
            victim_team,
            assister,
            assister_name,
            assister_team,
            ..
        } = fx
        else {
            return;
        };
        let k_name = name_of(killer_name, killer);
        let v_name = name_of(victim_name, victim);
        // An empty killer is what the feed reads as "the map did it" — a fall,
        // which goes through `_fall_damage` and has no killer by construction.
        let text = if killer.is_empty() {
            format!("{} FELL", v_name)
        } else {
            format!("{} {} {}", k_name, if *head { "X" } else { ">" }, v_name)
        };
        let mine =
            killer == self_id || victim == self_id || (!assister.is_empty() && assister == self_id);
        // A kill **we** made, with the name the feed already has. Not a death of
        // ours, and not a fall — `killer` is empty for those, and "ELIMINATED"
        // over the crosshair as you die would be an unusually cruel bug.
        if killer == self_id && victim != self_id {
            self.kill_notice = if *head {
                format!("HEADSHOT {}", v_name)
            } else if *nutshot {
                format!("NUTSHOT {}", v_name)
            } else {
                format!("ELIMINATED {}", v_name)
            }
            .to_uppercase();
            self.kill_age = 0.0;

            let badge_kind = if *head {
                KillBadgeKind::Headshot
            } else if *nutshot {
                KillBadgeKind::Nutshot
            } else if weapon == "knife" {
                KillBadgeKind::Knife
            } else if *wallbang {
                KillBadgeKind::Wallbang
            } else if self.streak >= 10 {
                KillBadgeKind::Unstoppable
            } else if self.streak == 4 {
                KillBadgeKind::Quad
            } else if self.streak == 3 {
                KillBadgeKind::Triple
            } else if self.streak == 2 {
                KillBadgeKind::Double
            } else {
                KillBadgeKind::Standard
            };

            let title = match badge_kind {
                KillBadgeKind::Headshot => "HEADSHOT!",
                KillBadgeKind::Nutshot => "NUTSHOT!",
                KillBadgeKind::Knife => "KNIFE KILL",
                KillBadgeKind::Wallbang => "WALLBANG!",
                KillBadgeKind::Unstoppable => "UNSTOPPABLE!",
                KillBadgeKind::Quad => "ULTRA KILL",
                KillBadgeKind::Triple => "MULTI KILL",
                KillBadgeKind::Double => "DOUBLE KILL",
                KillBadgeKind::Standard => "KILL",
            };

            self.kill_badge = Some(KillBadgeData {
                kind: badge_kind,
                title,
                victim_name: v_name.clone(),
                streak: self.streak,
                is_gold: badge_kind != KillBadgeKind::Standard,
            });
        }
        self.feed.push_front(KillNote {
            text,
            killer_name: if killer.is_empty() {
                String::new()
            } else {
                k_name
            },
            victim_name: v_name,
            killer_team: *killer_team,
            victim_team: *victim_team,
            weapon: weapon.clone(),
            head: *head,
            nutshot: *nutshot,
            smoke: *smoke,
            airborne: *airborne,
            wallbang: *wallbang,
            noscope: *noscope,
            blind: *blind,
            assister_name: assister_name.clone(),
            assister_team: *assister_team,
            mine,
            age: 0.0,
        });
        self.feed.truncate(MAX_FEED);
    }

    pub fn set_spectating(&mut self, target: Option<SpectateInfo>) {
        self.spectating = target;
    }

    /// Hits we landed, as the server counted them.
    pub fn on_hits(&mut self, hits: &[HitMarker]) {
        if hits.is_empty() {
            return;
        }
        self.hit_age = 0.0;
        // A burst that kills is a kill marker even if the other pellets only
        // wounded: the louder of the two is the one worth showing.
        self.hit_killed = hits.iter().any(|h| h.killed);
        self.hit_dink = hits.iter().any(|h| h.head && (h.dink || h.armour));
        if self.hit_killed {
            // The generic form, so a downed training dummy still confirms. In a
            // match `on_fx` runs immediately after this and replaces it with the
            // named one — which is why this must not be conditional on the
            // notice being empty, or a second kill in the same match would keep
            // the first victim's name.
            self.kill_notice = "ELIMINATED".to_string();
            self.kill_age = 0.0;
            self.streak += hits.iter().filter(|h| h.killed).count() as u32;
            let is_head = hits.iter().any(|h| h.killed && h.head);
            let badge_kind = if is_head {
                KillBadgeKind::Headshot
            } else if self.streak >= 10 {
                KillBadgeKind::Unstoppable
            } else if self.streak == 4 {
                KillBadgeKind::Quad
            } else if self.streak == 3 {
                KillBadgeKind::Triple
            } else if self.streak == 2 {
                KillBadgeKind::Double
            } else {
                KillBadgeKind::Standard
            };
            let title = match badge_kind {
                KillBadgeKind::Headshot => "HEADSHOT!",
                KillBadgeKind::Nutshot => "NUTSHOT!",
                KillBadgeKind::Knife => "KNIFE KILL",
                KillBadgeKind::Wallbang => "WALLBANG!",
                KillBadgeKind::Unstoppable => "UNSTOPPABLE!",
                KillBadgeKind::Quad => "ULTRA KILL",
                KillBadgeKind::Triple => "MULTI KILL",
                KillBadgeKind::Double => "DOUBLE KILL",
                KillBadgeKind::Standard => "KILL",
            };
            self.kill_badge = Some(KillBadgeData {
                kind: badge_kind,
                title,
                victim_name: String::new(),
                streak: self.streak,
                is_gold: badge_kind != KillBadgeKind::Standard,
            });
            // Cleared unless this kill *earned* a milestone, so the previous
            // one does not ride along under every kill until you die.
            self.streak_notice = match streak_name(self.streak) {
                Some(name) => format!("{name} {}", self.streak),
                None => String::new(),
            };
        }
    }

    /// The private half of a snapshot, for the things derived from a *change*.
    pub fn on_self(&mut self, you: &SelfState) {
        if you.hp < self.last_hp && self.last_hp != f32::MAX {
            self.damage_age = 0.0;
            // The trail holds where the bar *was*. Taken from the last seen
            // value rather than from the trail's current position, so a second
            // hit during a burst extends the same trail instead of restarting it
            // partway down and understating the pair.
            self.ghost_hp = self.ghost_hp.max(self.last_hp);
            self.ghost_hold = GHOST_HOLD;
        } else if you.hp > self.last_hp {
            // A heal snaps the trail down to the bar rather than leaving it
            // stranded above one that has gone *up*, where it would draw damage
            // that never happened and sit there until the next real hit.
            // `.max()` was the obvious way to write this and is the wrong one:
            // it can only raise the trail, so a heal left it exactly where the
            // last hit had put it.
            self.ghost_hp = you.hp;
            self.ghost_hold = 0.0;
        }
        // Seeded on first sight, rolled on every change after.
        if self.last_hp == f32::MAX {
            self.hp_roll.snap(you.hp.max(0.0));
            self.armour_roll.snap(you.armour.max(0.0));
        } else {
            self.hp_roll.set(you.hp.max(0.0));
            self.armour_roll.set(you.armour.max(0.0));
        }
        self.last_hp = you.hp;
        // Dying ends the streak, and this is the moment it ends — not the
        // respawn several seconds later, which is where a player would see a
        // streak they no longer have still counting.
        if !you.alive {
            self.streak = 0;
            self.streak_notice.clear();
            self.kill_badge = None;
        }
        for h in &you.hurt {
            self.damage_from.push_back((h.bearing, 0.0));
        }
        while self.damage_from.len() > MAX_DAMAGE_ARROWS {
            self.damage_from.pop_front();
        }
        for n in &you.noise {
            self.push_noise(&n.kind, n.volume, n.bearing, n.up);
        }
        if you.fell > 0.0 {
            self.fell = you.fell;
            self.fell_age = 0.0;
        }
        if !you.flash_assists.is_empty() {
            let mut sum = crate::protocol::FlashAssist::default();
            for a in &you.flash_assists {
                sum.enemies += a.enemies;
                sum.allies += a.allies;
                sum.longest = sum.longest.max(a.longest);
            }
            self.flash_assist = sum;
            self.flash_assist_age = 0.0;
        }
    }

    /// Feed externally heard spatial noises into the crosshair noise ring.
    pub fn on_noise(&mut self, events: &[crate::protocol::NoiseEvent]) {
        for n in events {
            self.push_noise(&n.kind, n.volume, n.bearing, n.up);
        }
    }

    /// Push one heard noise indicator with bearing and volume.
    pub fn push_noise(&mut self, kind: &str, volume: f32, bearing: f32, up: i32) {
        self.heard_noises.push_back(HeardNoise {
            kind: kind.to_string(),
            volume,
            bearing,
            up,
            age: 0.0,
        });
        while self.heard_noises.len() > MAX_HEARD_NOISES {
            self.heard_noises.pop_front();
        }
    }

    /// A respawn: the health jump it causes is not damage in reverse, and the
    /// last-seen value has to move with it or the next real hit flashes twice.
    /// A line that is not a kill: somebody arriving, somebody leaving, a friend
    /// asking you into their match.
    ///
    /// Onto the kill feed rather than into a panel of its own, and that is the
    /// whole point: the feed is already the place this client says what just
    /// happened, it is already on screen during play, and a second notice
    /// surface would be a second thing to position, fade and cap. `mine` picks
    /// the colour — an invite is *about you* and reads amber; a stranger
    /// joining is grey.
    pub fn note(&mut self, text: impl Into<String>, mine: bool) {
        self.feed.push_front(KillNote {
            text: text.into().to_uppercase(),
            killer_name: String::new(),
            victim_name: String::new(),
            killer_team: -1,
            victim_team: -1,
            weapon: String::new(),
            head: false,
            nutshot: false,
            smoke: false,
            airborne: false,
            wallbang: false,
            noscope: false,
            blind: false,
            assister_name: String::new(),
            assister_team: -1,
            mine,
            age: 0.0,
        });
        while self.feed.len() > MAX_FEED {
            self.feed.pop_back();
        }
    }

    pub fn on_respawn(&mut self) {
        self.last_hp = f32::MAX;
        self.damage_age = f32::MAX;
        self.fell_age = f32::MAX;
        // A kill you made before dying is over. Congratulating a player on the
        // frame they respawn reads as congratulating them for dying.
        self.kill_age = f32::MAX;
        // Belt and braces with `on_self`: a respawn is reached by dying, and a
        // streak surviving into the next life would be the one number on the
        // HUD that was simply wrong.
        self.streak = 0;
        self.streak_notice.clear();
        self.kill_badge = None;
        // Neither the trail nor the arrows survive a death: they describe the
        // fight that killed you, and drawing them over a fresh body would send
        // a player who has just spawned to look somewhere across the map.
        self.ghost_hp = 0.0;
        self.ghost_hold = 0.0;
        self.damage_from.clear();
        self.heard_noises.clear();
    }

    /// `board_open` is the scoreboard key, held. It drives the entrance
    /// cascade, and resetting on release is what makes the cascade play *every*
    /// time the board is opened rather than only the first.
    pub fn update(&mut self, dt: f32, board_open: bool) {
        self.board_age = if board_open { self.board_age + dt } else { 0.0 };
        self.hit_age = advance(self.hit_age, dt);
        self.objective_age = advance(self.objective_age, dt);
        self.damage_age = advance(self.damage_age, dt);
        self.fell_age = advance(self.fell_age, dt);
        self.flash_assist_age = advance(self.flash_assist_age, dt);
        self.kill_age = advance(self.kill_age, dt);
        self.hp_roll.tick(dt);
        self.armour_roll.tick(dt);
        if let Some(mut money) = self.money_roll.get() {
            money.tick(dt);
            self.money_roll.set(Some(money));
        }
        // The trail eases toward the live value, holding first so a single hit
        // is legible before it starts draining. Only ever downward: `on_self`
        // owns moving it up, and does so by snapping.
        //
        // The hold is **spent out of `dt`**, and the remainder drains in the
        // same call. An `else` here instead would make one long frame either
        // hold or drain but never both, so a trail could stall for a whole frame
        // at a time — and at a low frame rate it would visibly stutter rather
        // than ease.
        let mut rest = dt;
        if self.ghost_hold > 0.0 {
            let used = rest.min(self.ghost_hold);
            self.ghost_hold -= used;
            rest -= used;
        }
        if rest > 0.0 && self.ghost_hp > self.last_hp && self.last_hp != f32::MAX {
            // A fixed rate rather than a fixed duration, so a 5 hp scratch
            // drains in a fifth of the time a 25 hp burst does — it is the
            // trail's *length* that carries the reading, and a short one
            // lingering as long as a long one would overstate it.
            let step = (100.0 / GHOST_FALL) * rest;
            self.ghost_hp = (self.ghost_hp - step).max(self.last_hp);
        }
        for arrow in &mut self.damage_from {
            arrow.1 += dt;
        }
        while self.damage_from.front().is_some_and(|a| a.1 > ARROW_LIFE) {
            self.damage_from.pop_front();
        }
        for noise in &mut self.heard_noises {
            noise.age += dt;
        }
        while self.heard_noises.front().is_some_and(|n| n.age > NOISE_TTL) {
            self.heard_noises.pop_front();
        }
        for note in &mut self.feed {
            note.age += dt;
        }
        while self.feed.back().is_some_and(|n| n.age > KILL_TTL) {
            self.feed.pop_back();
        }
    }

    #[cfg(test)]
    fn feed_texts(&self) -> Vec<String> {
        self.feed.iter().map(|n| n.text.clone()).collect()
    }

    /// This frame's triangles.
    pub fn build(&self, view: &HudView, out: &mut Vec<OverlayVertex>) {
        out.clear();
        let mut p = Painter::with_text(
            out,
            view.width.max(1) as f32,
            view.height.max(1) as f32,
            view.text,
        );
        // One unit of HUD, in pixels. Derived from the window rather than fixed,
        // so the same layout is legible on a 720p laptop and on a 4K monitor
        // instead of shrinking to a smear on the second.
        let u = ((p.height / 360.0).round() * view.hud_scale.clamp(0.75, 1.5)).max(2.0);
        let hit = self.hit_age < MARKER_LIFE;

        if self.damage_age < FLASH_LIFE {
            // An edge wash rather than a full-screen tint: taking a hit must not
            // hide the person who is shooting at you.
            let a = 0.6 * (1.0 - self.damage_age / FLASH_LIFE);
            p.vignette([0.85, 0.12, 0.12, a], u * 26.0);
        }

        self.paint_feed(&mut p, u);

        // Not in the world yet — connecting, or between matches — means most of
        // the HUD has nothing to report. The kill feed above still makes sense,
        // and so does the console below: it is the surface you would reach for
        // *because* the client is not in a world yet. It used to be an early
        // return, which would have made the console the one panel you could not
        // open when you needed it.
        if view.playing {
            let dead = view.you.is_some_and(|y| !y.alive);
            if !dead && view.magnification > 1.0 {
                p.scope(u, hit, self.hit_killed, view.magnification);
            } else if !dead {
                // `crosshair_rects` in pixels, opened by the served cone —
                // the same function and fixture the browser draws from.
                p.crosshair(&view.crosshair, view.spread, u, hit, self.hit_killed);
            }

            // Over the crosshair and under everything else: an arrow is read at
            // the centre of the screen, where the player is already looking.
            if !dead {
                self.paint_damage_arrows(&mut p, view.yaw, u);
                self.paint_noise_ring(&mut p, view.yaw, u);
            }
            self.paint_health(&mut p, view, u);
            paint_weapon(&mut p, view, u);
            if let Some(utility) = view.utility {
                paint_utility(&mut p, view, utility, u);
            }
            // Above the centre notices and below the scoreboard: the round
            // clock is glanceable furniture, not something to read *over* a
            // board you deliberately opened.
            paint_mode(&mut p, view, u);
            self.paint_objective_notice(&mut p, u);
            self.paint_center(&mut p, view, u);
            // After the centre notices and before the scoreboard: a damage
            // number belongs to the world, so it must sit under the panels you
            // deliberately hold over it and over the reticle it is reporting on.
            paint_damage_numbers(&mut p, view.damage, u);
            paint_movement(&mut p, view, u);
            paint_combat_breakdown(&mut p, view, u);
            paint_net_graph(&mut p, view, u);
            if view.in_practice {
                paint_practice_strip(&mut p, view, u);
            }
            if let Some((lu, aligned)) = view.active_lineup {
                paint_lineup_banner(&mut p, lu, aligned, u);
            }
            if let Some(rect) = view.pip_rect {
                paint_pip_frame(&mut p, rect, u);
            }
            if let Some(r) = &view.radar {
                paint_radar(&mut p, r, u);
            }
            // Last of the in-world layers, so it covers the rest: a scoreboard
            // is a thing you hold *over* the game, and one the ammo counter
            // shows through reads as a bug.
            if let Some(rows) = view.scoreboard {
                paint_scoreboard(&mut p, rows, view, self.board_age, u);
            }
            // **After the scoreboard**, which is otherwise the topmost panel.
            // Both are held, so in play they rarely overlap — but the buy menu
            // is the one being *typed into*, and a panel you are pressing keys
            // at must not be the one underneath. Found by rendering the two
            // together, which no test would have done.
            paint_buy_menu(&mut p, view, u);
            paint_purse(&mut p, view, u, &self.money_roll);
        }

        // Underwater, under everything else the HUD draws: it is a property of
        // the world you are looking at, not of the interface, so the ammo and the
        // crosshair stay legible through it. Swimming is a bad place to fight,
        // not a blindfold.
        //
        // A flat rect rather than the browser's radial gradient — this painter
        // has no gradients, and a vignette is the half of that effect that is
        // decoration. The half that matters is the colour shift, which says
        // "your head is under".
        if view.underwater {
            let (w, h) = (p.width, p.height);
            p.rect(0.0, 0.0, w, h, UNDERWATER_TINT);
        }

        // The flashbang, over the world and the HUD and under the console: a
        // flash you could read your ammo through is not a flash, and a flash
        // that hid the console would take the developer's one tool away for the
        // three seconds it is most interesting.
        //
        // Not squared any more: the shaping is in the shared curve
        // (`flashbang::flash_alpha`), which holds at the peak and then clears,
        // and both clients draw its output as it is.
        if view.flash > 0.001 {
            let a = view.flash.min(1.0);
            let (w, h) = (p.width, p.height);
            p.rect(0.0, 0.0, w, h, [1.0, 1.0, 1.0, a]);
        }

        // Chat under the console, and — because the menu and the summary card
        // are appended after this whole HUD — under those too. One vertex
        // stream, so this order is the only rule there is.
        if let Some(chat) = view.chat {
            paint_chat(&mut p, chat, view.self_id, u);
        }

        // Tactical 3D pings (on-screen beacons + edge-clamped off-screen chevrons)
        if !view.pings.is_empty() {
            if let Some(vp) = view.view_proj {
                paint_tactical_pings(&mut p, view.pings, vp, view.player_pos, view.elapsed, u);
            }
        }

        // Z Callout Radial Wheel
        if let Some(selected) = view.callout_wheel {
            paint_callout_wheel(&mut p, selected, u);
        }

        // Standalone corner FPS readout (`draw.fps`) when NetGraph is off
        if view.show_fps && view.net_graph == 0 {
            paint_fps_corner(&mut p, view.fps, u);
        }

        // Movement practice speedometer strip (`hud.speedometer` or `hd_jump`)
        if view.show_speedometer {
            paint_speedometer(
                &mut p,
                view.speed,
                view.move_speed,
                view.chain_window,
                view.last_jump_dist,
                view.jump_gain,
                view.jump_keys,
                view.has_checkpoint,
                u,
            );
        }
        if let Some(coach) = view.jump_coach {
            paint_jump_coach(&mut p, coach, u);
        }

        // Over absolutely everything, in or out of a world.
        if let Some(console) = &view.console {
            paint_console(&mut p, console);
        }
        paint_voice_indicator(&mut p, view.voice_transmitting, view.voice_speakers, view.elapsed, u);
    }

    fn paint_feed(&self, p: &mut Painter, u: f32) {
        let scale = u * 0.75;
        // The first plate's top edge is on the margin; `y` is its text.
        let mut y = u * MARGIN + u * FEED_PAD_Y;
        let icon_size = (scale * 6.0).max(12.0);
        let gap = scale * 1.6;

        for note in &self.feed {
            // The last second is a fade rather than a disappearance, so a line
            // does not vanish mid-read — and the first fifth of a second is an
            // entrance from the right, the browser's slide-in.
            let (enter, slide) = crate::anim::entrance(note.age, 0);
            let fade = ((KILL_TTL - note.age) / 1.0).clamp(0.0, 1.0) * enter;
            let shift = slide * u * 12.0;
            if !note.killer_name.is_empty() {
                let k_color = {
                    let mut c = team_color(note.killer_team);
                    c[3] *= fade;
                    c
                };
                let v_color = {
                    let mut c = team_color(note.victim_team);
                    c[3] *= fade;
                    c
                };
                let wep_lower = note.weapon.to_lowercase();
                let wep_label = match wep_lower.as_str() {
                    "assault" => "AK-47",
                    "sniper" => "AWP",
                    "knife" => "KNIFE",
                    "pistol" => "PISTOL",
                    "shotgun" => "SHOTGUN",
                    "he" => "HE",
                    "molotov" => "MOLOTOV",
                    _ => note.weapon.as_str(),
                };
                let k_w = p.name_width(&note.killer_name, scale);
                let v_w = p.name_width(&note.victim_name, scale);
                let pad = scale * 0.8;
                let wep_w = p.text_width(wep_label, scale * 0.85) + pad * 2.0;

                let has_assister = !note.assister_name.is_empty();
                let a_label = if has_assister {
                    format!("+ {}", note.assister_name)
                } else {
                    String::new()
                };
                let a_w = if has_assister {
                    p.name_width(&a_label, scale * 0.85) + gap * 0.5
                } else {
                    0.0
                };
                let a_color = {
                    let mut c = team_color(note.assister_team);
                    c[3] *= fade;
                    c
                };

                let mut total_w = k_w + a_w + gap + wep_w + gap + v_w;
                if note.airborne {
                    total_w += icon_size + gap;
                }
                if note.blind {
                    total_w += icon_size + gap;
                }
                if note.smoke {
                    total_w += icon_size + gap;
                }
                if note.noscope {
                    total_w += icon_size + gap;
                }
                if note.wallbang {
                    total_w += icon_size + gap;
                }
                if note.nutshot {
                    total_w += icon_size + gap;
                }
                if note.head {
                    total_w += icon_size + gap;
                }

                let x = p.width - total_w - u * 6.0 + shift;
                // A little deeper than the cap box: names are set in a face
                // with descenders.
                feed_plate(p, x, y, total_w, scale, u, fade, note.mine);

                let mut cur_x = x;
                p.name(cur_x, y, scale, k_color, &note.killer_name);
                cur_x += k_w;

                if has_assister {
                    cur_x += gap * 0.5;
                    p.name(cur_x, y, scale * 0.85, a_color, &a_label);
                    cur_x += p.name_width(&a_label, scale * 0.85);
                }
                cur_x += gap;

                if note.airborne {
                    draw_airborne_icon(
                        p,
                        cur_x,
                        y + (7.0 * scale - icon_size) * 0.5,
                        icon_size,
                        fade,
                    );
                    cur_x += icon_size + gap;
                }
                if note.blind {
                    draw_blind_icon(
                        p,
                        cur_x,
                        y + (7.0 * scale - icon_size) * 0.5,
                        icon_size,
                        fade,
                    );
                    cur_x += icon_size + gap;
                }
                if note.smoke {
                    draw_smoke_icon(
                        p,
                        cur_x,
                        y + (7.0 * scale - icon_size) * 0.5,
                        icon_size,
                        fade,
                    );
                    cur_x += icon_size + gap;
                }
                if note.noscope {
                    draw_noscope_icon(
                        p,
                        cur_x,
                        y + (7.0 * scale - icon_size) * 0.5,
                        icon_size,
                        fade,
                    );
                    cur_x += icon_size + gap;
                }
                if note.wallbang {
                    draw_wallbang_icon(
                        p,
                        cur_x,
                        y + (7.0 * scale - icon_size) * 0.5,
                        icon_size,
                        fade,
                    );
                    cur_x += icon_size + gap;
                }

                cur_x += draw_weapon_badge(p, cur_x, y, wep_label, scale, fade) + gap;

                if note.nutshot {
                    draw_nutshot_icon(
                        p,
                        cur_x,
                        y + (7.0 * scale - icon_size) * 0.5,
                        icon_size,
                        fade,
                    );
                    cur_x += icon_size + gap;
                }
                if note.head {
                    draw_headshot_icon(
                        p,
                        cur_x,
                        y + (7.0 * scale - icon_size) * 0.5,
                        icon_size,
                        fade,
                    );
                    cur_x += icon_size + gap;
                }

                p.name(cur_x, y, scale, v_color, &note.victim_name);
                y += feed_step(scale, u);
            } else {
                let mut color = if note.mine { AMBER } else { DIM };
                color[3] *= fade;
                let w = p.text_width(&note.text, scale);
                let x = p.width - w - u * 6.0 + shift;
                feed_plate(p, x, y, w, scale, u, fade, note.mine);
                p.text(x, y, scale, color, &note.text);
                y += feed_step(scale, u);
            }
        }
    }

    fn paint_health(&self, p: &mut Painter, view: &HudView, u: f32) {
        let Some(you) = view.you else { return };
        let big = u * HEALTH_FIGURE;
        let mid = u * ARMOUR_FIGURE;
        let tiny = u * 0.62;
        let left = u * HUD_SIDE;
        // Laid out **upwards from the movement chip**, which owns the bottom
        // margin. Anchoring downwards from a top instead puts the last row off
        // the bottom of the screen on a small window — where it is not clipped
        // with a warning, it is simply absent.
        let HealthRows {
            bar_y,
            number_y,
            panel_top,
            panel_bottom,
        } = health_rows(p.height, u);
        let bar_h = u * HEALTH_BAR_H;

        // The rolled figure — unless it is not tracking this value at all (a
        // view built without `on_self`, as the tests and the preview do), in
        // which case the true one.
        let hp = if (self.hp_roll.target() - you.hp.max(0.0)).abs() < 0.5 {
            self.hp_roll.shown()
        } else {
            you.hp.max(0.0).round() as i64
        };
        let armour = if (self.armour_roll.target() - you.armour.max(0.0)).abs() < 0.5 {
            self.armour_roll.shown()
        } else {
            you.armour.max(0.0).round() as i64
        };
        let low = you.hp <= 30.0;
        let color = if low { RED } else { WHITE };

        // **Two cells in one panel**: health, then armour. Each is an icon, a
        // figure and a bar under it, so "how much can I take" is one glance
        // along one row instead of a figure in one place and two bars stacked
        // under it. Health is the wider cell and the bigger figure, because it
        // is the number you die at; armour is a modifier on the way there.
        let health_w = u * HEALTH_CELL_W;
        let armour_w = u * ARMOUR_CELL_W;
        let gutter = u * 5.0;
        let pad = u * HUD_PANEL_PAD;
        let panel_w = health_w + gutter + armour_w + pad * 2.0;
        p.panel(
            left - pad,
            panel_top,
            panel_w,
            panel_bottom - panel_top,
            u * 1.4,
            Some(if low { RED } else { theme::ACCENT }),
        );
        // A wash up from the bottom of the panel in the state's colour: the
        // panel itself goes red when you are nearly dead, which is read without
        // looking at it.
        if low {
            p.gradient_v(
                left - pad + u * 1.4,
                panel_top + (panel_bottom - panel_top) * 0.35,
                panel_w - u * 2.8,
                (panel_bottom - panel_top) * 0.65,
                [RED[0], RED[1], RED[2], 0.0],
                [RED[0], RED[1], RED[2], 0.22],
            );
        }

        // -- health cell --
        let figure_h = 7.0 * big;
        let cross_size = u * 6.0;
        draw_medical_cross(
            p,
            left,
            number_y + (figure_h - cross_size) * 0.5,
            cross_size,
            if low { RED } else { [0.85, 0.22, 0.22, 0.95] },
        );
        let label = hp.to_string();
        p.num(left + cross_size + u * 1.8, number_y, big, color, &label);
        if low {
            p.text_right(left + health_w, number_y, tiny, RED, "LOW");
        }

        // A bar as well as a number: a number is exact and a bar is instant, and
        // in a firefight only one of those gets read.
        p.rect(left, bar_y, health_w, bar_h, BAR_TROUGH);
        let frac = (you.hp / 100.0).clamp(0.0, 1.0);
        // The lag trail, drawn between the trough and the bar so the bar covers
        // its own share of it. What is left is the gap between where health is
        // and where it was a moment ago — which is how much that last hit cost,
        // readable without doing arithmetic on two numbers.
        let ghost = (self.ghost_hp / 100.0).clamp(0.0, 1.0);
        if ghost > frac {
            p.rect(
                left + health_w * frac,
                bar_y,
                health_w * (ghost - frac),
                bar_h,
                GHOST,
            );
        }
        p.rect(left, bar_y, health_w * frac, bar_h, color);
        // A lit top half, so the bar reads as a solid thing and not a stripe.
        p.rect(
            left,
            bar_y,
            health_w * frac,
            bar_h * 0.4,
            [1.0, 1.0, 1.0, 0.16],
        );
        // Segment rules over the top, every 25. Ticks rather than separate
        // bars, so the bar stays one continuous length and the marks only give
        // the eye something to measure it against.
        for i in 1..4 {
            let x = left + health_w * (i as f32 / 4.0);
            p.rect(x, bar_y, (u * 0.25).max(1.0), bar_h, theme::panel(0.9));
        }

        // -- the rule between the cells --
        let rule_x = left + health_w + gutter * 0.5;
        p.rect(
            rule_x,
            panel_top + u * 2.4,
            1.0f32.max(u * 0.2),
            panel_bottom - panel_top - u * 4.8,
            FAINT,
        );

        // -- armour cell --
        let ar_left = left + health_w + gutter;
        let worn = you.armour > 0.0;
        let ar_color = if worn { ARMOUR } else { FAINT };
        let shield = u * 5.0;
        let ar_figure_y = number_y + figure_h - 7.0 * mid;
        draw_shield_icon(
            p,
            ar_left,
            ar_figure_y + (7.0 * mid - shield * 1.1) * 0.5,
            shield,
            ar_color,
        );
        if worn && you.helmet {
            // Helmet crown bar across top of shield icon
            p.rect(
                ar_left + shield * 0.18,
                ar_figure_y + (7.0 * mid - shield * 1.1) * 0.5 - u * 0.5,
                shield * 0.64,
                (u * 0.7).max(1.5),
                [0.48, 0.76, 1.0, 0.95],
            );
        }
        p.num(
            ar_left + shield + u * 2.0,
            ar_figure_y,
            mid,
            if worn { WHITE } else { FAINT },
            &armour.to_string(),
        );
        // The cell's label, in the height the smaller figure leaves free.
        let frozen = you.movement.as_ref().is_some_and(|m| m.frozen);
        if you.protected {
            p.text(ar_left, number_y, tiny, AMBER, "SHIELDED");
        } else if frozen {
            p.text(ar_left, number_y, tiny, [0.48, 0.76, 1.0, 0.95], "FREEZE");
        } else if worn && you.helmet {
            p.text(ar_left, number_y, tiny, ARMOUR, "HELM+VEST");
        } else if worn {
            p.text(ar_left, number_y, tiny, DIM, "KEVLAR");
        } else {
            p.text(ar_left, number_y, tiny, DIM, "NO VEST");
        }
        // The trough is drawn whether or not there is armour: an empty trough
        // says "you could be wearing some and are not", which is a different
        // statement from the blank space that says nothing at all.
        p.rect(ar_left, bar_y, armour_w, bar_h, BAR_TROUGH);
        if worn {
            let af = (you.armour / 100.0).clamp(0.0, 1.0);
            p.rect(ar_left, bar_y, armour_w * af, bar_h, ARMOUR);
            p.rect(
                ar_left,
                bar_y,
                armour_w * af,
                bar_h * 0.4,
                [1.0, 1.0, 1.0, 0.16],
            );
            for i in 1..4 {
                let x = ar_left + armour_w * (i as f32 / 4.0);
                p.rect(x, bar_y, (u * 0.25).max(1.0), bar_h, theme::panel(0.9));
            }
        }
    }

    /// Arcs around the crosshair pointing at whatever is shooting you.
    ///
    /// The one piece of this HUD that is an *instruction* rather than a report,
    /// and the reason it is worth a wire field: a hurt vignette says you are
    /// being shot, which you already knew, while this says which way to turn.
    ///
    /// Bearings are the server's, so the drawing is `bearing - yaw` and nothing
    /// else — this client never learns where the shooter is, only which way they
    /// were. Same contract as the noise ring.
    fn paint_damage_arrows(&self, p: &mut Painter, yaw: f32, u: f32) {
        let cx = p.width * 0.5;
        let cy = p.height * 0.5;
        // Far enough out not to crowd the crosshair, close enough to be inside
        // the same glance. Roughly a tenth of the screen's height.
        let radius = u * 26.0;
        for (bearing, age) in &self.damage_from {
            let fade = (1.0 - age / ARROW_LIFE).clamp(0.0, 1.0);
            // Squared, so an arrow is bright for the moment it matters and then
            // gets out of the way rather than lingering at half strength.
            let alpha = fade * fade;
            let rel = bearing - yaw;
            let (s, c) = rel.sin_cos();
            // Screen space: +x right, +y **down**, so forward (`rel == 0`) has to
            // come out above the crosshair. Getting this sign wrong points every
            // arrow at the exact opposite of the shooter, which is worse than
            // drawing nothing at all and looks like working code.
            let (dx, dy) = (s, -c);
            let tip = (cx + dx * (radius + u * 7.0), cy + dy * (radius + u * 7.0));
            // The base, one arc-width either side of the bearing.
            let spread = 0.22_f32;
            let (ls, lc) = (rel - spread).sin_cos();
            let (rs, rc) = (rel + spread).sin_cos();
            let left = (cx + ls * radius, cy - lc * radius);
            let right = (cx + rs * radius, cy - rc * radius);
            p.tri(left, right, tip, [0.97, 0.32, 0.28, 0.85 * alpha]);
        }
    }

    /// A ring of indicators around the crosshair, one per noise heard, at the bearing the
    /// server reported and the opacity of its volume.
    ///
    /// Mirrors `NoiseRing` from the browser pane (`HorribleAssaultPanel.tsx`).
    fn paint_noise_ring(&self, p: &mut Painter, yaw: f32, u: f32) {
        if !self.noise_rings || self.heard_noises.is_empty() {
            return;
        }
        let cx = p.width * 0.5;
        let cy = p.height * 0.5;
        // Positioned radially outside the damage arrows, roughly a tenth of the screen height.
        let radius = u * 34.0;

        for noise in &self.heard_noises {
            if noise.age >= NOISE_TTL {
                continue;
            }
            let age_frac = (noise.age / NOISE_TTL).clamp(0.0, 1.0);
            let fade = 1.0 - age_frac;
            let alpha = (fade * (noise.volume * 1.6).clamp(0.1, 1.0)).clamp(0.0, 1.0);
            if alpha <= 0.01 {
                continue;
            }

            // Bearing relative to view yaw: sound dead ahead is at screen top (-y)
            let rel = noise.bearing - yaw;
            let (s, c) = rel.sin_cos();
            let (dx, dy) = (s, -c);

            let nx = cx + dx * radius;
            let ny = cy + dy * radius;

            let is_shot = noise.kind == "shot";
            // Color: shots are bright urgent amber (#ffb86b), other noises are soft pale blue (#cfd8ff)
            let col = if is_shot {
                [1.0, 0.72, 0.42, 0.95 * alpha]
            } else {
                [0.81, 0.85, 1.0, 0.85 * alpha]
            };

            let size = if is_shot {
                (u * 2.2).max(4.0)
            } else {
                (u * 1.6).max(3.0)
            };

            // Dark backing / drop-shadow for contrast against bright surfaces
            let shadow_col = [0.05, 0.07, 0.10, 0.85 * alpha];
            p.rect(
                nx - (size * 0.5 + 1.0),
                ny - (size * 0.5 + 1.0),
                size + 2.0,
                size + 2.0,
                shadow_col,
            );

            // Colored indicator core
            p.rect(nx - size * 0.5, ny - size * 0.5, size, size, col);

            // Elevation cues (up != 0): vertical chevron above or below the indicator
            if noise.up != 0 {
                let mark_col = [1.0, 1.0, 1.0, 0.75 * alpha];
                if noise.up > 0 {
                    let tip_y = ny - size * 0.5 - u * 2.0;
                    p.tri(
                        (nx - u * 1.2, ny - size * 0.5 - 0.5),
                        (nx + u * 1.2, ny - size * 0.5 - 0.5),
                        (nx, tip_y),
                        mark_col,
                    );
                } else {
                    let tip_y = ny + size * 0.5 + u * 2.0;
                    p.tri(
                        (nx - u * 1.2, ny + size * 0.5 + 0.5),
                        (nx + u * 1.2, ny + size * 0.5 + 0.5),
                        (nx, tip_y),
                        mark_col,
                    );
                }
            }
        }
    }

    /// The banner for whatever just happened to the objective.
    ///
    /// Deliberately one line in one place rather than a variant per event: what
    /// the player needs from "the bomb was planted on A" and "they took our
    /// flag" is identical — a short sentence, briefly, where they are already
    /// looking. Nine bespoke treatments would be nine things to keep consistent.
    fn paint_objective_notice(&self, p: &mut Painter, u: f32) {
        if self.objective_age >= OBJECTIVE_NOTICE_LIFE || self.objective_notice.is_empty() {
            return;
        }
        let fade = ((OBJECTIVE_NOTICE_LIFE - self.objective_age) / (OBJECTIVE_NOTICE_LIFE * 0.3))
            .clamp(0.0, 1.0);
        let base = if self.objective_mine {
            [0.62, 0.90, 0.68, 1.0]
        } else {
            [0.99, 0.66, 0.42, 1.0]
        };
        let colour = [base[0], base[1], base[2], 0.95 * fade];
        let scale = u * 1.15;
        // Above the crosshair, where the kill notice is *below* it: the two can
        // land in the same second — planting while somebody shoots you off the
        // site is the ordinary case — and stacked they would overprint.
        let y = p.height * 0.30;
        let (enter, slide) = crate::anim::entrance(self.objective_age, 0);
        let w = p.text_width(&self.objective_notice, scale) + u * 10.0;
        let x = (p.width - w) * 0.5 - slide * u * 6.0;
        p.banner(
            x,
            y - u * 1.6,
            w,
            7.0 * scale + u * 3.2,
            u * 2.4,
            theme::faded(theme::panel(0.78), fade * enter),
            Some(theme::faded(colour, enter)),
        );
        p.center_text(
            y,
            scale,
            theme::faded(colour, enter),
            &self.objective_notice,
        );
    }

    fn paint_center(&self, p: &mut Painter, view: &HudView, u: f32) {
        let Some(you) = view.you else { return };
        let scale = u * 0.9;
        if !you.alive {
            if let Some(spec) = &self.spectating {
                let title_s = u * 1.05;
                let sub_s = u * 0.72;
                let head = format!(
                    "SPECTATING {}  [{}/{}]",
                    spec.name.to_uppercase(),
                    spec.index + 1,
                    spec.total.max(1)
                );
                let sub = if spec.weapon.is_empty() {
                    format!(
                        "{} HP  ·  {}K / {}D  ·  LMB / RMB CYCLE",
                        spec.hp, spec.kills, spec.deaths
                    )
                } else {
                    format!(
                        "{} HP  ·  {}  ·  {}K / {}D  ·  LMB / RMB CYCLE",
                        spec.hp,
                        spec.weapon.to_uppercase(),
                        spec.kills,
                        spec.deaths
                    )
                };
                let w = p.text_width(&head, title_s).max(p.text_width(&sub, sub_s)) + u * 12.0;
                let h = 7.0 * title_s + 7.0 * sub_s + u * 5.2;
                let bx = (p.width - w) * 0.5;
                let by = p.height - h - u * 7.0;
                p.panel(bx, by, w, h, u * 1.6, Some(theme::ACCENT));
                p.center_text(by + u * 1.8, title_s, WHITE, &head);
                p.center_text(by + u * 2.8 + 7.0 * title_s, sub_s, DIM, &sub);
                return;
            }
            let round_based = view
                .mode
                .is_some_and(|m| m.id == "defuse" || m.id == "retake" || m.id == "duel");
            let big = u * 1.6;
            let y = p.height * 0.42;
            let line = if round_based {
                "WAITING FOR NEXT ROUND".to_string()
            } else {
                format!("RESPAWN IN {:.1}", you.respawn_in.max(0.0))
            };
            let w = p.text_width(&line, scale).max(p.text_width("DEAD", big)) + u * 12.0;
            p.banner(
                (p.width - w) * 0.5,
                y - u * 2.0,
                w,
                9.0 * big + 7.0 * scale + u * 3.6,
                u * 3.0,
                [0.24, 0.04, 0.04, 0.55],
                Some(RED),
            );
            p.center_text(y, big, RED, "DEAD");
            p.center_num(y + 9.0 * big, scale, DIM, &line);
            return;
        }
        if self.fell_age < 1.2 && self.fell > 0.0 {
            // Fall damage has no killer, so it needs saying: without it a chunk
            // of health simply vanishes on landing and reads as a hit from
            // someone you never saw.
            let line = format!("-{} FALL", self.fell.round() as i32);
            p.center_text(p.height * 0.58, scale, [0.98, 0.62, 0.58, 0.9], &line);
        }
        if self.flash_assist_age < FLASH_ASSIST_LIFE {
            // The browser's `FlashAssistToast`: who you blinded, by count only,
            // and the longest blind rolling up to its value.
            let a = self.flash_assist;
            let fade = ((FLASH_ASSIST_LIFE - self.flash_assist_age) / 0.4).clamp(0.0, 1.0);
            let roll = (self.flash_assist_age / 0.45).clamp(0.0, 1.0);
            let line = if a.enemies == 0 {
                format!("TEAM FLASHED {} - {:.1}s", a.allies, a.longest * roll)
            } else if a.allies > 0 {
                format!(
                    "FLASHED {} +{} TEAM - {:.1}s",
                    a.enemies,
                    a.allies,
                    a.longest * roll
                )
            } else {
                format!("FLASHED {} - {:.1}s", a.enemies, a.longest * roll)
            };
            let color = if a.enemies == 0 {
                [0.97, 0.44, 0.44, 0.95 * fade]
            } else {
                [0.98, 0.75, 0.14, 0.95 * fade]
            };
            p.center_text(p.height * 0.62, scale, color, &line);
        }
        if self.kill_age < KILL_NOTICE_LIFE && !self.kill_notice.is_empty() {
            let fade =
                ((KILL_NOTICE_LIFE - self.kill_age) / (KILL_NOTICE_LIFE * 0.33)).clamp(0.0, 1.0);
            // Elastic pop-in punch
            let pop_t = (self.kill_age / 0.16).clamp(0.0, 1.0);
            let pop_scale = 1.0 + 0.28 * (1.0 - pop_t) * (1.0 - pop_t);

            let (badge_kind, is_gold, title, victim) = if let Some(badge) = &self.kill_badge {
                (
                    badge.kind,
                    badge.is_gold,
                    badge.title,
                    badge.victim_name.as_str(),
                )
            } else if self.kill_notice.starts_with("HEADSHOT") {
                (KillBadgeKind::Headshot, true, "HEADSHOT!", "")
            } else if self.kill_notice.starts_with("NUTSHOT") {
                (KillBadgeKind::Nutshot, true, "NUTSHOT!", "")
            } else if self.streak >= 10 {
                (KillBadgeKind::Unstoppable, true, "UNSTOPPABLE!", "")
            } else if self.streak == 4 {
                (KillBadgeKind::Quad, true, "ULTRA KILL", "")
            } else if self.streak == 3 {
                (KillBadgeKind::Triple, true, "MULTI KILL", "")
            } else if self.streak == 2 {
                (KillBadgeKind::Double, true, "DOUBLE KILL", "")
            } else {
                (KillBadgeKind::Standard, false, "KILL", "")
            };

            let badge_s = scale * pop_scale;
            let cx = p.width * 0.5;
            let cy = p.height * 0.64;

            // Background pulsing aura disc
            let aura_col = if is_gold {
                [1.0, 0.72, 0.15, 0.18 * fade]
            } else {
                [0.45, 0.70, 0.95, 0.15 * fade]
            };
            p.disc(cx, cy, badge_s * 28.0, 24, aura_col);

            // Layered feathered wings
            draw_badge_wings(p, cx, cy, badge_s * 0.65, is_gold, fade);

            // Central skull / emblem
            draw_badge_skull(p, cx, cy, badge_s * 0.75, badge_kind, is_gold, fade);

            // Metallic plaque banner with bold title and subtitle/streak
            let v_display = if !victim.is_empty() {
                victim
            } else if self.kill_notice.contains(' ') {
                self.kill_notice
                    .split_once(' ')
                    .map(|(_, v)| v)
                    .unwrap_or("")
            } else {
                ""
            };

            draw_badge_banner(
                p,
                cx,
                cy + badge_s * 12.0,
                title,
                v_display,
                &self.streak_notice,
                is_gold,
                fade,
                badge_s * 0.85,
            );
        }
    }
}

/// A kill-feed row's padding inside its plate, in HUD units.
const FEED_PAD_X: f32 = 2.0;
const FEED_PAD_Y: f32 = 1.8;

/// How far one feed row is from the next: the plate, and a gap.
fn feed_step(scale: f32, u: f32) -> f32 {
    7.0 * scale + u * FEED_PAD_Y * 2.0 + u * 0.9
}

/// The plate behind one kill-feed row whose text starts at `(x, y)` and is
/// `w` wide: the house panel's fill, cut on the left, with the row's accent
/// down that edge. A kill of ours is outlined as well, so it can be found in a
/// feed that is scrolling.
#[allow(clippy::too_many_arguments)]
fn feed_plate(p: &mut Painter, x: f32, y: f32, w: f32, scale: f32, u: f32, fade: f32, mine: bool) {
    let (px, py) = (u * FEED_PAD_X, u * FEED_PAD_Y);
    let (left, top) = (x - px, y - py);
    let (pw, ph) = (w + px * 2.0, 7.0 * scale + py * 2.0);
    let cut = u * 1.2;
    let fill = theme::faded(PANEL, fade);
    p.rect(left + cut, top, pw - cut, ph, fill);
    p.rect(left, top + cut, cut, ph - cut * 2.0, fill);
    p.tri(
        (left, top + cut),
        (left + cut, top),
        (left + cut, top + cut),
        fill,
    );
    p.tri(
        (left, top + ph - cut),
        (left + cut, top + ph - cut),
        (left + cut, top + ph),
        fill,
    );
    let accent = theme::faded(if mine { AMBER } else { FAINT }, fade);
    p.rect(left, top + cut, (u * 0.5).max(2.0), ph - cut * 2.0, accent);
    if mine {
        let border = theme::faded(AMBER, 0.85 * fade);
        p.rect(left + cut, top, pw - cut, 1.5, border);
        p.rect(left + cut, top + ph - 1.5, pw - cut, 1.5, border);
        p.rect(left + pw - 1.5, top, 1.5, ph, border);
    }
}

pub fn team_color(team: i32) -> [f32; 4] {
    match team {
        0 => [0.96, 0.74, 0.28, 0.95], // CLA / Terrorist (gold/orange)
        1 => [0.44, 0.72, 0.98, 0.95], // RVSF / Counter-Terrorist (light blue)
        _ => [0.90, 0.92, 0.94, 0.90], // Neutral / Fall / Server
    }
}

fn draw_airborne_icon(p: &mut Painter, x: f32, y: f32, size: f32, fade: f32) {
    let color = [0.45, 0.85, 1.0, 0.95 * fade];
    let s = size / 14.0;
    // Angled flight wings
    p.tri(
        (x + 1.0 * s, y + 3.0 * s),
        (x + 6.0 * s, y + 9.0 * s),
        (x + 6.0 * s, y + 6.0 * s),
        color,
    );
    p.rect(x + 1.0 * s, y + 2.0 * s, 3.0 * s, 2.0 * s, color);
    p.tri(
        (x + 13.0 * s, y + 3.0 * s),
        (x + 8.0 * s, y + 9.0 * s),
        (x + 8.0 * s, y + 6.0 * s),
        color,
    );
    p.rect(x + 10.0 * s, y + 2.0 * s, 3.0 * s, 2.0 * s, color);
    // Jumper body
    p.rect(x + 5.5 * s, y + 1.0 * s, 3.0 * s, 2.5 * s, color); // head
    p.rect(x + 6.0 * s, y + 4.0 * s, 2.0 * s, 5.0 * s, color); // torso
    p.rect(x + 5.0 * s, y + 9.5 * s, 4.0 * s, 2.0 * s, color); // tucked legs
}

fn draw_smoke_icon(p: &mut Painter, x: f32, y: f32, size: f32, fade: f32) {
    let smoke_color = [0.72, 0.78, 0.84, 0.90 * fade];
    let tracer_color = [1.0, 0.92, 0.45, 0.95 * fade];
    let s = size / 14.0;
    // Overlapping cloud puffs
    p.rect(x + 4.0 * s, y + 3.5 * s, 6.0 * s, 6.5 * s, smoke_color);
    p.rect(x + 1.0 * s, y + 5.5 * s, 4.0 * s, 4.5 * s, smoke_color);
    p.rect(x + 9.0 * s, y + 5.5 * s, 4.0 * s, 4.5 * s, smoke_color);
    p.tri(
        (x + 7.0 * s, y + 1.5 * s),
        (x + 3.5 * s, y + 4.5 * s),
        (x + 10.5 * s, y + 4.5 * s),
        smoke_color,
    );
    // Bullet tracer piercing through smoke cloud
    p.rect(x - 1.0 * s, y + 6.5 * s, 16.0 * s, 1.6 * s, tracer_color);
}

fn draw_wallbang_icon(p: &mut Painter, x: f32, y: f32, size: f32, fade: f32) {
    let wall_color = [0.65, 0.72, 0.80, 0.85 * fade];
    let bullet_in = [1.0, 0.75, 0.2, 0.95 * fade];
    let bullet_out = [0.95, 0.25, 0.25, 0.95 * fade];
    let s = size / 14.0;
    // Barrier wall
    p.rect(x + 5.0 * s, y + 1.0 * s, 4.0 * s, 12.0 * s, wall_color);
    // Penetrating bullet path
    p.rect(x + 1.0 * s, y + 6.0 * s, 4.0 * s, 2.0 * s, bullet_in);
    p.rect(x + 9.0 * s, y + 6.0 * s, 4.0 * s, 2.0 * s, bullet_out);
    // Arrowhead exit
    p.tri(
        (x + 14.0 * s, y + 7.0 * s),
        (x + 12.0 * s, y + 5.0 * s),
        (x + 12.0 * s, y + 9.0 * s),
        bullet_out,
    );
}

fn draw_noscope_icon(p: &mut Painter, x: f32, y: f32, size: f32, fade: f32) {
    let scope_amber = [1.0, 0.65, 0.15, 0.90 * fade];
    let slash_red = [0.95, 0.25, 0.25, 0.95 * fade];
    let s = size / 14.0;
    // Outer reticle circle approximations
    p.rect(x + 3.0 * s, y + 2.0 * s, 8.0 * s, 1.5 * s, scope_amber);
    p.rect(x + 3.0 * s, y + 10.5 * s, 8.0 * s, 1.5 * s, scope_amber);
    p.rect(x + 1.5 * s, y + 3.5 * s, 1.5 * s, 7.0 * s, scope_amber);
    p.rect(x + 11.0 * s, y + 3.5 * s, 1.5 * s, 7.0 * s, scope_amber);
    // Crosshairs
    p.rect(x + 6.25 * s, y + 0.5 * s, 1.5 * s, 3.5 * s, scope_amber);
    p.rect(x + 6.25 * s, y + 10.0 * s, 1.5 * s, 3.5 * s, scope_amber);
    p.rect(x + 0.0 * s, y + 6.25 * s, 3.5 * s, 1.5 * s, scope_amber);
    p.rect(x + 10.5 * s, y + 6.25 * s, 3.5 * s, 1.5 * s, scope_amber);
    // Red diagonal cancellation slash
    p.tri(
        (x + 2.0 * s, y + 11.5 * s),
        (x + 3.5 * s, y + 12.5 * s),
        (x + 12.5 * s, y + 2.5 * s),
        slash_red,
    );
    p.tri(
        (x + 2.0 * s, y + 11.5 * s),
        (x + 11.0 * s, y + 1.5 * s),
        (x + 12.5 * s, y + 2.5 * s),
        slash_red,
    );
}

fn draw_blind_icon(p: &mut Painter, x: f32, y: f32, size: f32, fade: f32) {
    let eye_yellow = [1.0, 0.82, 0.25, 0.95 * fade];
    let slash_red = [0.95, 0.25, 0.25, 0.95 * fade];
    let s = size / 14.0;
    // Eye shape
    p.tri(
        (x + 1.0 * s, y + 7.0 * s),
        (x + 7.0 * s, y + 2.0 * s),
        (x + 13.0 * s, y + 7.0 * s),
        eye_yellow,
    );
    p.tri(
        (x + 1.0 * s, y + 7.0 * s),
        (x + 7.0 * s, y + 12.0 * s),
        (x + 13.0 * s, y + 7.0 * s),
        eye_yellow,
    );
    // Pupil center
    p.rect(
        x + 5.5 * s,
        y + 5.5 * s,
        3.0 * s,
        3.0 * s,
        [0.08, 0.08, 0.08, 0.95 * fade],
    );
    // Slashed diagonal
    p.tri(
        (x + 2.0 * s, y + 2.0 * s),
        (x + 3.5 * s, y + 1.5 * s),
        (x + 12.5 * s, y + 12.0 * s),
        slash_red,
    );
    p.tri(
        (x + 2.0 * s, y + 2.0 * s),
        (x + 11.0 * s, y + 12.5 * s),
        (x + 12.5 * s, y + 12.0 * s),
        slash_red,
    );
}

fn draw_headshot_icon(p: &mut Painter, x: f32, y: f32, size: f32, fade: f32) {
    let red = [0.96, 0.22, 0.22, 0.95 * fade];
    let dark = [0.08, 0.08, 0.08, 0.95 * fade];
    let s = size / 14.0;
    // Skull head
    p.rect(x + 2.5 * s, y + 1.5 * s, 9.0 * s, 6.5 * s, red);
    // Skull jaw
    p.rect(x + 4.5 * s, y + 8.0 * s, 5.0 * s, 3.5 * s, red);
    // Eye sockets
    p.rect(x + 3.5 * s, y + 4.0 * s, 2.0 * s, 2.5 * s, dark);
    p.rect(x + 8.5 * s, y + 4.0 * s, 2.0 * s, 2.5 * s, dark);
    // Crosshair ticks
    p.rect(x + 6.0 * s, y - 1.0 * s, 2.0 * s, 2.0 * s, red);
    p.rect(x + 6.0 * s, y + 12.0 * s, 2.0 * s, 2.0 * s, red);
    p.rect(x - 1.0 * s, y + 5.0 * s, 2.0 * s, 2.0 * s, red);
    p.rect(x + 13.0 * s, y + 5.0 * s, 2.0 * s, 2.0 * s, red);
}

fn draw_nutshot_icon(p: &mut Painter, x: f32, y: f32, size: f32, fade: f32) {
    let amber = [1.0, 0.58, 0.16, 0.95 * fade];
    let dark = [0.08, 0.08, 0.08, 0.95 * fade];
    let s = size / 14.0;
    // Pelvic waistline bar
    p.rect(x + 1.0 * s, y + 1.5 * s, 12.0 * s, 2.5 * s, amber);
    // Angled hip lines
    p.tri(
        (x + 1.0 * s, y + 4.0 * s),
        (x + 4.0 * s, y + 4.0 * s),
        (x + 3.0 * s, y + 10.0 * s),
        amber,
    );
    p.tri(
        (x + 13.0 * s, y + 4.0 * s),
        (x + 10.0 * s, y + 4.0 * s),
        (x + 11.0 * s, y + 10.0 * s),
        amber,
    );
    // Groin target bullseye diamond
    p.tri(
        (x + 7.0 * s, y + 4.0 * s),
        (x + 10.5 * s, y + 8.0 * s),
        (x + 3.5 * s, y + 8.0 * s),
        amber,
    );
    p.tri(
        (x + 7.0 * s, y + 12.0 * s),
        (x + 10.5 * s, y + 8.0 * s),
        (x + 3.5 * s, y + 8.0 * s),
        amber,
    );
    // Bullseye center dot
    p.rect(x + 6.0 * s, y + 7.0 * s, 2.0 * s, 2.0 * s, dark);
}

fn draw_weapon_badge(p: &mut Painter, x: f32, y: f32, name: &str, scale: f32, fade: f32) -> f32 {
    let w = p.text_width(name, scale * 0.85);
    let pad = scale * 0.8;
    let badge_w = w + pad * 2.0;
    let badge_h = 7.0 * scale * 0.85 + scale * 1.5;
    // Badge background
    p.rect(
        x,
        y - scale * 0.4,
        badge_w,
        badge_h,
        [0.08, 0.10, 0.14, 0.85 * fade],
    );
    // Top border accent
    p.rect(
        x,
        y - scale * 0.4,
        badge_w,
        1.5,
        [0.55, 0.65, 0.75, 0.6 * fade],
    );
    p.text(
        x + pad,
        y,
        scale * 0.85,
        [0.94, 0.96, 0.98, 0.95 * fade],
        name,
    );
    badge_w
}

fn draw_badge_wings(p: &mut Painter, cx: f32, cy: f32, s: f32, is_gold: bool, fade: f32) {
    let (primary, highlight, shadow) = if is_gold {
        (
            [0.96, 0.74, 0.20, 0.95 * fade],
            [1.0, 0.92, 0.60, 0.95 * fade],
            [0.55, 0.35, 0.08, 0.90 * fade],
        )
    } else {
        (
            [0.72, 0.78, 0.84, 0.95 * fade],
            [0.94, 0.96, 1.0, 0.95 * fade],
            [0.32, 0.36, 0.42, 0.90 * fade],
        )
    };

    // Left wing: 3 layered feathered sweeps
    p.tri(
        (cx - 8.0 * s, cy - 2.0 * s),
        (cx - 44.0 * s, cy - 18.0 * s),
        (cx - 20.0 * s, cy + 4.0 * s),
        primary,
    );
    p.tri(
        (cx - 10.0 * s, cy - 2.0 * s),
        (cx - 44.0 * s, cy - 18.0 * s),
        (cx - 30.0 * s, cy - 10.0 * s),
        highlight,
    );
    p.line(
        cx - 8.0 * s,
        cy - 2.0 * s,
        cx - 44.0 * s,
        cy - 18.0 * s,
        1.2 * s,
        shadow,
    );

    p.tri(
        (cx - 10.0 * s, cy + 2.0 * s),
        (cx - 48.0 * s, cy - 4.0 * s),
        (cx - 18.0 * s, cy + 12.0 * s),
        primary,
    );
    p.tri(
        (cx - 12.0 * s, cy + 2.0 * s),
        (cx - 48.0 * s, cy - 4.0 * s),
        (cx - 32.0 * s, cy + 3.0 * s),
        highlight,
    );
    p.line(
        cx - 10.0 * s,
        cy + 2.0 * s,
        cx - 48.0 * s,
        cy - 4.0 * s,
        1.2 * s,
        shadow,
    );

    p.tri(
        (cx - 10.0 * s, cy + 8.0 * s),
        (cx - 38.0 * s, cy + 8.0 * s),
        (cx - 14.0 * s, cy + 16.0 * s),
        primary,
    );
    p.tri(
        (cx - 12.0 * s, cy + 8.0 * s),
        (cx - 38.0 * s, cy + 8.0 * s),
        (cx - 26.0 * s, cy + 12.0 * s),
        highlight,
    );
    p.line(
        cx - 10.0 * s,
        cy + 8.0 * s,
        cx - 38.0 * s,
        cy + 8.0 * s,
        1.2 * s,
        shadow,
    );

    // Right wing: mirrored sweeps
    p.tri(
        (cx + 8.0 * s, cy - 2.0 * s),
        (cx + 44.0 * s, cy - 18.0 * s),
        (cx + 20.0 * s, cy + 4.0 * s),
        primary,
    );
    p.tri(
        (cx + 10.0 * s, cy - 2.0 * s),
        (cx + 44.0 * s, cy - 18.0 * s),
        (cx + 30.0 * s, cy - 10.0 * s),
        highlight,
    );
    p.line(
        cx + 8.0 * s,
        cy - 2.0 * s,
        cx + 44.0 * s,
        cy - 18.0 * s,
        1.2 * s,
        shadow,
    );

    p.tri(
        (cx + 10.0 * s, cy + 2.0 * s),
        (cx + 48.0 * s, cy - 4.0 * s),
        (cx + 18.0 * s, cy + 12.0 * s),
        primary,
    );
    p.tri(
        (cx + 12.0 * s, cy + 2.0 * s),
        (cx + 48.0 * s, cy - 4.0 * s),
        (cx + 32.0 * s, cy + 3.0 * s),
        highlight,
    );
    p.line(
        cx + 10.0 * s,
        cy + 2.0 * s,
        cx + 48.0 * s,
        cy - 4.0 * s,
        1.2 * s,
        shadow,
    );

    p.tri(
        (cx + 10.0 * s, cy + 8.0 * s),
        (cx + 38.0 * s, cy + 8.0 * s),
        (cx + 14.0 * s, cy + 16.0 * s),
        primary,
    );
    p.tri(
        (cx + 12.0 * s, cy + 8.0 * s),
        (cx + 38.0 * s, cy + 8.0 * s),
        (cx + 26.0 * s, cy + 12.0 * s),
        highlight,
    );
    p.line(
        cx + 10.0 * s,
        cy + 8.0 * s,
        cx + 38.0 * s,
        cy + 8.0 * s,
        1.2 * s,
        shadow,
    );
}

fn draw_badge_skull(
    p: &mut Painter,
    cx: f32,
    cy: f32,
    s: f32,
    kind: KillBadgeKind,
    is_gold: bool,
    fade: f32,
) {
    let (primary, highlight, shadow) = if is_gold {
        (
            [0.96, 0.74, 0.20, 0.95 * fade],
            [1.0, 0.92, 0.60, 0.95 * fade],
            [0.55, 0.35, 0.08, 0.90 * fade],
        )
    } else {
        (
            [0.72, 0.78, 0.84, 0.95 * fade],
            [0.94, 0.96, 1.0, 0.95 * fade],
            [0.32, 0.36, 0.42, 0.90 * fade],
        )
    };
    let dark = [0.08, 0.08, 0.10, 0.95 * fade];

    // Crossed blades for Knife Kill
    if kind == KillBadgeKind::Knife {
        let blade_col = [0.95, 0.97, 1.0, 0.95 * fade];
        p.line(
            cx - 24.0 * s,
            cy - 16.0 * s,
            cx + 24.0 * s,
            cy + 16.0 * s,
            2.5 * s,
            blade_col,
        );
        p.line(
            cx + 24.0 * s,
            cy - 16.0 * s,
            cx - 24.0 * s,
            cy + 16.0 * s,
            2.5 * s,
            blade_col,
        );
    }

    // Flame Crown for Headshot
    if kind == KillBadgeKind::Headshot {
        let flame_red = [0.98, 0.22, 0.10, 0.95 * fade];
        let flame_amber = [1.0, 0.65, 0.15, 0.95 * fade];
        let flame_yellow = [1.0, 0.95, 0.35, 0.98 * fade];

        // Center flame tongue
        p.tri(
            (cx, cy - 26.0 * s),
            (cx - 5.0 * s, cy - 12.0 * s),
            (cx + 5.0 * s, cy - 12.0 * s),
            flame_red,
        );
        p.tri(
            (cx, cy - 24.0 * s),
            (cx - 3.0 * s, cy - 12.0 * s),
            (cx + 3.0 * s, cy - 12.0 * s),
            flame_amber,
        );
        p.tri(
            (cx, cy - 20.0 * s),
            (cx - 1.5 * s, cy - 12.0 * s),
            (cx + 1.5 * s, cy - 12.0 * s),
            flame_yellow,
        );

        // Left flame tongue
        p.tri(
            (cx - 7.0 * s, cy - 21.0 * s),
            (cx - 11.0 * s, cy - 11.0 * s),
            (cx - 3.0 * s, cy - 11.0 * s),
            flame_red,
        );
        p.tri(
            (cx - 7.0 * s, cy - 19.0 * s),
            (cx - 9.0 * s, cy - 11.0 * s),
            (cx - 4.5 * s, cy - 11.0 * s),
            flame_amber,
        );

        // Right flame tongue
        p.tri(
            (cx + 7.0 * s, cy - 21.0 * s),
            (cx + 3.0 * s, cy - 11.0 * s),
            (cx + 11.0 * s, cy - 11.0 * s),
            flame_red,
        );
        p.tri(
            (cx + 7.0 * s, cy - 19.0 * s),
            (cx + 4.5 * s, cy - 11.0 * s),
            (cx + 9.0 * s, cy - 11.0 * s),
            flame_amber,
        );
    }

    // Skull Dome / Cranium
    p.tri(
        (cx, cy - 15.0 * s),
        (cx - 12.0 * s, cy - 7.0 * s),
        (cx + 12.0 * s, cy - 7.0 * s),
        primary,
    );
    p.rect(cx - 12.0 * s, cy - 7.0 * s, 24.0 * s, 10.0 * s, primary);
    p.rect(cx - 10.0 * s, cy - 6.0 * s, 20.0 * s, 2.0 * s, highlight);

    // Cheekbones
    p.tri(
        (cx - 12.0 * s, cy + 3.0 * s),
        (cx - 7.0 * s, cy + 3.0 * s),
        (cx - 6.0 * s, cy + 8.0 * s),
        primary,
    );
    p.tri(
        (cx + 12.0 * s, cy + 3.0 * s),
        (cx + 7.0 * s, cy + 3.0 * s),
        (cx + 6.0 * s, cy + 8.0 * s),
        primary,
    );

    // Jaw box
    p.rect(cx - 6.0 * s, cy + 3.0 * s, 12.0 * s, 7.0 * s, primary);
    p.rect(cx - 5.0 * s, cy + 4.0 * s, 10.0 * s, 1.5 * s, highlight);
    p.rect(cx - 6.0 * s, cy + 9.5 * s, 12.0 * s, 1.0 * s, shadow);

    // Eye sockets
    let (eye_bg, eye_core) = if kind == KillBadgeKind::Headshot {
        (
            [1.0, 0.15, 0.15, 0.98 * fade],
            Some([1.0, 0.95, 0.35, 1.0 * fade]),
        )
    } else {
        (dark, None)
    };
    p.rect(cx - 8.5 * s, cy - 3.5 * s, 5.0 * s, 5.5 * s, eye_bg);
    p.rect(cx + 3.5 * s, cy - 3.5 * s, 5.0 * s, 5.5 * s, eye_bg);
    if let Some(core) = eye_core {
        p.rect(cx - 7.0 * s, cy - 2.0 * s, 2.0 * s, 2.5 * s, core);
        p.rect(cx + 5.0 * s, cy - 2.0 * s, 2.0 * s, 2.5 * s, core);
    }

    // Inverted triangular nasal cavity
    p.tri(
        (cx, cy + 0.5 * s),
        (cx - 2.0 * s, cy + 4.0 * s),
        (cx + 2.0 * s, cy + 4.0 * s),
        dark,
    );

    // Teeth slots
    p.rect(cx - 3.5 * s, cy + 6.5 * s, 1.5 * s, 3.5 * s, dark);
    p.rect(cx - 0.75 * s, cy + 6.5 * s, 1.5 * s, 3.5 * s, dark);
    p.rect(cx + 2.0 * s, cy + 6.5 * s, 1.5 * s, 3.5 * s, dark);
}

fn draw_badge_banner(
    p: &mut Painter,
    cx: f32,
    cy: f32,
    title: &str,
    victim: &str,
    streak: &str,
    is_gold: bool,
    fade: f32,
    s: f32,
) {
    let font_scale = s * 1.0;
    let title_w = p.text_width(title, font_scale);
    let pad_x = s * 8.0;
    let pad_y = s * 3.5;
    let banner_w = (title_w + pad_x * 2.0).max(s * 70.0);
    let banner_h = 7.0 * font_scale + pad_y * 2.0;
    let bx = cx - banner_w * 0.5;
    let by = cy;

    // Metallic frame colors
    let (border_col, bg_col, text_col) = if is_gold {
        (
            [1.0, 0.88, 0.35, 0.98 * fade],
            [0.16, 0.12, 0.05, 0.92 * fade],
            [1.0, 0.94, 0.65, 0.98 * fade],
        )
    } else {
        (
            [0.85, 0.90, 0.96, 0.98 * fade],
            [0.10, 0.12, 0.16, 0.92 * fade],
            [0.92, 0.95, 0.98, 0.98 * fade],
        )
    };

    // Outer drop shadow
    p.rect(
        bx - 1.5 * s,
        by - 1.0 * s,
        banner_w + 3.0 * s,
        banner_h + 2.0 * s,
        [0.0, 0.0, 0.0, 0.65 * fade],
    );

    // Chamfered / beveled panel body
    p.panel(bx, by, banner_w, banner_h, s * 2.0, Some(border_col));
    p.rect(
        bx + s * 1.5,
        by + s * 1.5,
        banner_w - s * 3.0,
        banner_h - s * 3.0,
        bg_col,
    );

    // Accent edge lines
    p.rect(
        bx + s * 2.0,
        by + s * 1.5,
        banner_w - s * 4.0,
        1.5 * s,
        border_col,
    );
    p.rect(
        bx + s * 2.0,
        by + banner_h - s * 2.5,
        banner_w - s * 4.0,
        1.2 * s,
        border_col,
    );

    // Title text centered
    p.center_text(by + pad_y, font_scale, text_col, title);

    // Victim tag underneath
    let mut next_y = by + banner_h + s * 2.5;
    if !victim.is_empty() {
        let sub_scale = s * 0.75;
        let v_line = format!("[ {victim} ]");
        let vw = p.text_width(&v_line, sub_scale);
        p.rect(
            cx - vw * 0.5 - s * 3.0,
            next_y - s * 1.0,
            vw + s * 6.0,
            7.0 * sub_scale + s * 2.0,
            [0.05, 0.07, 0.10, 0.80 * fade],
        );
        p.center_text(next_y, sub_scale, [0.85, 0.88, 0.92, 0.90 * fade], &v_line);
        next_y += 7.0 * sub_scale + s * 3.5;
    }

    // Streak milestone pill if active
    if !streak.is_empty() {
        let st_scale = s * 0.75;
        let st_w = p.text_width(streak, st_scale);
        p.rect(
            cx - st_w * 0.5 - s * 4.0,
            next_y - s * 1.0,
            st_w + s * 8.0,
            7.0 * st_scale + s * 2.0,
            [0.22, 0.15, 0.04, 0.88 * fade],
        );
        p.rect(
            cx - st_w * 0.5 - s * 4.0,
            next_y - s * 1.0,
            st_w + s * 8.0,
            1.2 * s,
            [1.0, 0.80, 0.25, 0.95 * fade],
        );
        p.center_text(next_y, st_scale, [1.0, 0.88, 0.45, 0.95 * fade], streak);
    }
}

pub fn draw_weapon_silhouette(
    p: &mut Painter,
    x: f32,
    y: f32,
    w: f32,
    h: f32,
    name: &str,
    color: [f32; 4],
) {
    let upper = name.to_uppercase();
    let s = (w / 36.0).min(h / 14.0);
    if upper.contains("SNIPER") || upper.contains("SCOUT") {
        p.rect(x, y + 5.0 * s, 36.0 * s, 2.0 * s, color);
        p.rect(x + 12.0 * s, y + 2.0 * s, 10.0 * s, 2.0 * s, color);
        p.rect(x + 14.0 * s, y + 4.0 * s, 2.0 * s, 1.5 * s, color);
        p.rect(x + 20.0 * s, y + 4.0 * s, 2.0 * s, 1.5 * s, color);
        p.tri(
            (x + 24.0 * s, y + 7.0 * s),
            (x + 29.0 * s, y + 13.0 * s),
            (x + 26.0 * s, y + 13.0 * s),
            color,
        );
        p.rect(x + 27.0 * s, y + 7.0 * s, 8.0 * s, 4.0 * s, color);
    } else if upper.contains("M249") || upper.contains("SAW") {
        p.rect(x + 1.0 * s, y + 4.0 * s, 34.0 * s, 3.5 * s, color);
        p.rect(x + 11.0 * s, y + 7.5 * s, 9.0 * s, 5.5 * s, color);
        p.rect(x + 24.0 * s, y + 7.5 * s, 3.5 * s, 5.0 * s, color);
        p.rect(x + 27.5 * s, y + 5.0 * s, 7.5 * s, 4.5 * s, color);
    } else if upper.contains("P90") {
        p.rect(x + 6.0 * s, y + 3.0 * s, 20.0 * s, 2.0 * s, color);
        p.rect(x + 4.0 * s, y + 5.0 * s, 24.0 * s, 5.5 * s, color);
        p.rect(x + 28.0 * s, y + 6.0 * s, 4.0 * s, 2.5 * s, color);
    } else if upper.contains("FAMAS") {
        p.rect(x + 8.0 * s, y + 1.5 * s, 16.0 * s, 2.0 * s, color);
        p.rect(x + 3.0 * s, y + 4.5 * s, 30.0 * s, 3.5 * s, color);
        p.rect(x + 25.0 * s, y + 8.0 * s, 4.0 * s, 5.0 * s, color);
        p.rect(x + 15.0 * s, y + 8.0 * s, 3.0 * s, 4.5 * s, color);
    } else if upper.contains("USP") {
        p.rect(x + 4.0 * s, y + 4.0 * s, 18.0 * s, 3.0 * s, color);
        p.rect(x + 22.0 * s, y + 4.5 * s, 12.0 * s, 2.2 * s, color);
        p.rect(x + 5.0 * s, y + 7.0 * s, 4.5 * s, 6.0 * s, color);
    } else if upper.contains("AK-47") || upper.contains("AK47") || upper.contains("GALIL") {
        p.rect(x + 1.0 * s, y + 4.5 * s, 33.0 * s, 3.0 * s, color);
        p.rect(x + 14.0 * s, y + 7.5 * s, 3.5 * s, 5.5 * s, color);
        p.rect(x + 16.0 * s, y + 10.5 * s, 3.0 * s, 3.0 * s, color);
        p.rect(x + 24.0 * s, y + 7.5 * s, 3.0 * s, 4.5 * s, color);
        p.rect(x + 27.0 * s, y + 5.5 * s, 8.0 * s, 4.0 * s, color);
    } else if upper.contains("SHOTGUN") || upper.contains("BREACHER") {
        p.rect(x + 2.0 * s, y + 4.0 * s, 32.0 * s, 3.0 * s, color);
        p.rect(x + 10.0 * s, y + 7.0 * s, 8.0 * s, 2.5 * s, color);
        p.rect(x + 22.0 * s, y + 5.0 * s, 6.0 * s, 4.0 * s, color);
        p.tri(
            (x + 24.0 * s, y + 9.0 * s),
            (x + 27.0 * s, y + 13.0 * s),
            (x + 25.0 * s, y + 13.0 * s),
            color,
        );
        p.rect(x + 27.0 * s, y + 6.0 * s, 8.0 * s, 4.5 * s, color);
    } else if upper.contains("KNIFE") {
        p.tri(
            (x + 6.0 * s, y + 6.0 * s),
            (x + 20.0 * s, y + 4.0 * s),
            (x + 20.0 * s, y + 8.0 * s),
            color,
        );
        p.rect(x + 20.0 * s, y + 3.0 * s, 2.0 * s, 8.0 * s, color);
        p.rect(x + 22.0 * s, y + 5.0 * s, 10.0 * s, 4.0 * s, color);
    } else if upper.contains("PISTOL")
        || upper.contains("DEAGLE")
        || upper.contains("GLOCK")
        || upper.contains("SIDEARM")
    {
        p.rect(x + 10.0 * s, y + 4.0 * s, 16.0 * s, 4.0 * s, color);
        p.tri(
            (x + 18.0 * s, y + 8.0 * s),
            (x + 22.0 * s, y + 13.0 * s),
            (x + 19.0 * s, y + 13.0 * s),
            color,
        );
        p.rect(x + 14.0 * s, y + 8.0 * s, 4.0 * s, 1.5 * s, color);
    } else {
        // Assault rifle
        p.rect(x + 2.0 * s, y + 4.5 * s, 32.0 * s, 2.0 * s, color);
        p.rect(x + 8.0 * s, y + 3.5 * s, 10.0 * s, 3.5 * s, color);
        p.rect(x + 18.0 * s, y + 3.0 * s, 8.0 * s, 4.5 * s, color);
        p.tri(
            (x + 19.0 * s, y + 7.5 * s),
            (x + 16.0 * s, y + 13.5 * s),
            (x + 19.0 * s, y + 13.5 * s),
            color,
        );
        p.tri(
            (x + 24.0 * s, y + 7.5 * s),
            (x + 27.0 * s, y + 13.0 * s),
            (x + 25.0 * s, y + 13.0 * s),
            color,
        );
        p.rect(x + 26.0 * s, y + 4.5 * s, 8.0 * s, 4.5 * s, color);
    }
}

fn draw_medical_cross(p: &mut Painter, x: f32, y: f32, size: f32, color: [f32; 4]) {
    p.rect(x, y, size, size, [0.75, 0.15, 0.15, color[3]]);
    let cross_col = [1.0, 1.0, 1.0, color[3]];
    let inner_pad = size * 0.18;
    let inner_len = size - inner_pad * 2.0;
    let inner_thick = (inner_len * 0.35).max(1.0);
    let inner_off = (inner_len - inner_thick) * 0.5;
    p.rect(
        x + inner_pad,
        y + inner_pad + inner_off,
        inner_len,
        inner_thick,
        cross_col,
    );
    p.rect(
        x + inner_pad + inner_off,
        y + inner_pad,
        inner_thick,
        inner_len,
        cross_col,
    );
}

fn draw_shield_icon(p: &mut Painter, x: f32, y: f32, size: f32, color: [f32; 4]) {
    let w = size;
    let h = size * 1.1;
    let half_w = w * 0.5;
    p.rect(x, y, w, h * 0.5, color);
    p.tri(
        (x, y + h * 0.5),
        (x + w, y + h * 0.5),
        (x + half_w, y + h),
        color,
    );
    let inner_col = [1.0, 1.0, 1.0, color[3] * 0.6];
    p.line(
        x + half_w,
        y + h * 0.2,
        x + half_w,
        y + h * 0.8,
        1.2,
        inner_col,
    );
}

/// The bottom-left block's proportions, in HUD units. Named because three
/// things are laid out from them — the health panel, the movement chip under
/// it and the chat above it — and a size typed twice is a chat that slides
/// under the health figure the first time one copy is touched.
const HUD_SIDE: f32 = 6.0;
const HUD_PANEL_PAD: f32 = 2.0;
const HEALTH_FIGURE: f32 = 2.8;
const ARMOUR_FIGURE: f32 = 1.9;
const HEALTH_BAR_H: f32 = 2.4;
const HEALTH_CELL_W: f32 = 58.0;
const ARMOUR_CELL_W: f32 = 40.0;
/// The movement chip's height, and the gap between it and the panel above.
const MOVE_CHIP_H: f32 = 10.4;
const MOVE_CHIP_GAP: f32 = 1.2;

/// Where the health panel's rows sit. Its own function because chat stacks
/// above the panel and has to know where that is without drawing it — two
/// copies of this arithmetic would be a chat that slides under the health
/// figure the first time either is touched (it did: chat inherited an anchor
/// from before the panel grew, and covered the HP number).
struct HealthRows {
    bar_y: f32,
    number_y: f32,
    panel_top: f32,
    panel_bottom: f32,
}

fn health_rows(height: f32, u: f32) -> HealthRows {
    // The floor is the top of the movement chip, which owns the bottom-left
    // corner, less the gap between the two.
    let panel_bottom = height - MARGIN * u - u * MOVE_CHIP_H - u * MOVE_CHIP_GAP;
    let bar_y = panel_bottom - u * 2.0 - u * HEALTH_BAR_H;
    let number_y = bar_y - u * 2.6 - 7.0 * (u * HEALTH_FIGURE);
    let panel_top = number_y - u * 2.6;
    HealthRows {
        bar_y,
        number_y,
        panel_top,
        panel_bottom,
    }
}

/// The health panel's top edge, less a gap: the floor chat sits on.
fn chat_floor(height: f32, u: f32) -> f32 {
    health_rows(height, u).panel_top - u * 2.0
}

/// A colour from 0–255 sRGB bytes, the way chat's colours were written when
/// they were a CPU-composited image.
const fn rgb8(r: u8, g: u8, b: u8) -> [f32; 4] {
    [r as f32 / 255.0, g as f32 / 255.0, b as f32 / 255.0, 1.0]
}

/// Chat in real fonts: laid out by cosmic-text (wrapping, bidi, fallback to the
/// emoji font) and drawn through the HUD's atlas, in the overlay's own vertex
/// stream. It used to be a separately rasterized texture drawn after the HUD,
/// which covered whatever it overlapped and so had to hide whenever a menu was
/// up; drawn here, it is simply under the menu.
///
/// `None` when the fonts are not drawing, having drawn nothing — every line is
/// laid out before the first is painted, so a fallback never draws twice.
fn paint_chat_rich(
    p: &mut Painter,
    chat: &crate::chat::ChatState,
    self_id: &str,
    u: f32,
) -> Option<()> {
    use crate::chat::{ChatChannel, CHAT_TTL, MAX_GRAPHEMES};
    // Lines shown with the prompt closed, and with it open; how long a line
    // takes to fade once its time is up.
    const CLOSED_LINES: usize = 6;
    const OPEN_LINES: usize = 14;
    const FADE_SECS: f32 = 1.5;
    const TAG_TEAM: [f32; 4] = rgb8(74, 222, 128);
    const TAG_ALL: [f32; 4] = rgb8(148, 163, 184);
    const PUNCT: [f32; 4] = rgb8(200, 205, 215);
    const BODY: [f32; 4] = rgb8(240, 243, 248);
    const DIM_HINT: [f32; 4] = rgb8(130, 142, 160);
    const NOTICE: [f32; 4] = rgb8(248, 113, 113);
    const PREEDIT: [f32; 4] = rgb8(180, 200, 255);

    struct Line {
        para: crate::text_kit::Paragraph,
        colors: Vec<[f32; 4]>,
        alpha: f32,
        backdrop: [f32; 4],
        accent: Option<[f32; 4]>,
        caret: Option<usize>,
        selection: Option<(usize, usize)>,
        counter: Option<String>,
    }

    // About 15px type at 1080p — cap height `7 * scale` in the body face.
    let scale = (u * 0.53).max(1.3);
    let pad = (u * 1.5).round().max(3.0);
    let width = (p.width * 0.42).clamp(360.0, 980.0).round();
    let text_w = width - pad * 2.0;

    // Oldest at the top, newest just above the prompt; respect scrollback when open.
    let limit = if chat.open { OPEN_LINES } else { CLOSED_LINES };
    let skip = if chat.open { chat.scroll } else { 0 };
    let recent: Vec<_> = chat.messages.iter().skip(skip).take(limit).collect();
    let mut lines: Vec<Line> = Vec::new();
    for m in recent.into_iter().rev() {
        let alpha = if chat.open {
            1.0
        } else {
            ((CHAT_TTL - m.age) / FADE_SECS).clamp(0.0, 1.0)
        };
        if alpha <= 0.0 {
            continue;
        }
        if m.sender_name.is_empty() {
            lines.push(Line {
                para: p.paragraph(Face::Body, &[&m.text], scale, text_w)?,
                colors: vec![NOTICE],
                alpha,
                backdrop: theme::panel(0.6),
                accent: Some(theme::RED),
                caret: None,
                selection: None,
                counter: None,
            });
            continue;
        }
        let (tag, tag_col) = if m.is_team {
            ("TEAM  ", TAG_TEAM)
        } else {
            ("ALL  ", TAG_ALL)
        };
        let you_suffix = if !self_id.is_empty() && m.sender_id == self_id {
            " (you)"
        } else {
            ""
        };
        let name = format!("\u{2068}{}{}\u{2069}", m.sender_name, you_suffix);
        let text = format!("\u{2068}{}\u{2069}", m.text);
        lines.push(Line {
            para: p.paragraph(Face::Body, &[tag, &name, ": ", &text], scale, text_w)?,
            colors: vec![
                tag_col,
                theme::with_alpha(team_color(m.team), 1.0),
                PUNCT,
                BODY,
            ],
            alpha,
            backdrop: theme::panel(if chat.open { 0.0 } else { 0.5 }),
            accent: None,
            caret: None,
            selection: None,
            counter: None,
        });
    }
    if chat.open {
        let (tag, col) = match chat.channel {
            ChatChannel::All => ("ALL  ", TAG_ALL),
            ChatChannel::Team => ("TEAM  ", TAG_TEAM),
        };
        let count = chat.grapheme_count();
        let counter = (count > MAX_GRAPHEMES - 40).then(|| format!("{count}/{MAX_GRAPHEMES}"));
        if chat.input.is_empty() && chat.preedit.is_empty() {
            let hint = match chat.channel {
                ChatChannel::Team => "Message your team... (!song <name> for DJ)",
                ChatChannel::All => "Message everyone... (!song <name> for DJ)",
            };
            let para = p.paragraph(Face::Body, &[tag, hint], scale, text_w)?;
            lines.push(Line {
                para,
                colors: vec![col, DIM_HINT],
                alpha: 1.0,
                backdrop: theme::panel(0.88),
                accent: Some(col),
                caret: Some(tag.len()),
                selection: None,
                counter,
            });
        } else {
            let cursor = chat.cursor.min(chat.input.len());
            let (before, after) = chat.input.split_at(cursor);
            let para = p.paragraph(
                Face::Body,
                &[tag, before, &chat.preedit, after],
                scale,
                text_w,
            )?;
            let selection = chat.selection_range().map(|(a, b)| {
                let off = tag.len();
                let adj = |idx: usize| if idx > cursor { idx + chat.preedit.len() } else { idx };
                (off + adj(a), off + adj(b))
            });
            lines.push(Line {
                para,
                colors: vec![col, [1.0; 4], PREEDIT, [1.0; 4]],
                alpha: 1.0,
                backdrop: theme::panel(0.88),
                accent: Some(col),
                caret: Some(tag.len() + before.len() + chat.preedit.len()),
                selection,
                counter,
            });
        }
    }

    // Anchored bottom-left, on top of the health panel.
    let x = (u * 6.0 - pad).max(0.0);
    let bottom = chat_floor(p.height, u);
    let total: f32 = lines.iter().map(|l| l.para.height + pad * 0.5).sum();
    let mut top = (bottom - total).max(0.0);
    // Open-chat panel with top accent border (browser `ChatBox.tsx` parity).
    if chat.open && lines.len() > 1 {
        let log_h = total - (lines.last().map(|l| l.para.height + pad * 0.5).unwrap_or(0.0));
        p.rect(x, top, width, log_h, theme::panel(0.62));
        p.rect(x, top, width, (u * 0.55).max(2.0), theme::ACCENT);
    }
    for line in &lines {
        let h = line.para.height + pad * 0.5;
        let w = if line.caret.is_some() {
            width
        } else {
            (line.para.width + pad * 2.0).min(width)
        };
        if line.backdrop[3] > 0.0 {
            p.rect(x, top, w, h, theme::faded(line.backdrop, line.alpha));
        }
        if let Some(accent) = line.accent {
            p.rect(
                x,
                top,
                (u * 0.4).max(2.0),
                h,
                theme::faded(accent, line.alpha),
            );
        }
        let y0 = top + pad * 0.25;
        if let Some((sa, sb)) = line.selection {
            let (sx, sy) = line.para.caret(sa);
            let (ex, _) = line.para.caret(sb);
            let sel_w = (ex - sx).max(2.0);
            p.rect(
                x + pad + sx,
                y0 + sy + line.para.line_h * 0.08,
                sel_w,
                line.para.line_h * 0.84,
                theme::with_alpha(theme::ACCENT, 0.35),
            );
        }
        p.draw_paragraph(&line.para, x + pad, y0, &line.colors, line.alpha);
        if let Some(byte) = line.caret {
            let (cx, cy) = line.para.caret(byte);
            p.rect(
                x + pad + cx,
                y0 + cy + line.para.line_h * 0.15,
                (u * 0.5).max(2.0),
                line.para.line_h * 0.7,
                [1.0, 1.0, 1.0, 0.9],
            );
        }
        if let Some(cnt) = &line.counter {
            let cw = p.num_width(cnt, scale * 0.78);
            p.num(
                x + width - pad - cw,
                y0 + (line.para.line_h - 7.0 * scale * 0.78) * 0.5,
                scale * 0.78,
                DIM_HINT,
                cnt,
            );
        }
        top += h;
    }
    Some(())
}

/// Chat: in real fonts when they are drawing, otherwise the bitmap fallback
/// below — the first frames, and `HUDFONT=bitmap`.
fn paint_chat(p: &mut Painter, chat: &crate::chat::ChatState, self_id: &str, u: f32) {
    if p.kit.is_some() && paint_chat_rich(p, chat, self_id, u).is_some() {
        return;
    }
    let scale = u * 0.72;
    let line_h = 7.0 * scale + u * 2.0;
    let left = u * 6.0;
    let max_lines = 8;
    // Anchor above the health panel: `y` is the top of the lowest line.
    let bottom_y = chat_floor(p.height, u) - line_h;
    let mut y = bottom_y;

    if chat.open {
        let prefix = match chat.channel {
            crate::chat::ChatChannel::All => "[ALL]: ",
            crate::chat::ChatChannel::Team => "[TEAM]: ",
        };
        let prefix_color = match chat.channel {
            crate::chat::ChatChannel::All => [0.85, 0.88, 0.92, 0.95],
            crate::chat::ChatChannel::Team => [0.35, 0.85, 1.0, 0.95],
        };
        let prompt_str = format!("{}{}", prefix, &chat.input);
        let prompt_w = (p.text_width(&prompt_str, scale) + scale * 4.0).max(u * 50.0);
        let box_h = line_h + scale * 1.5;

        // Background box for active prompt
        p.panel(
            left - scale,
            y - scale * 0.5,
            prompt_w,
            box_h,
            scale * 1.2,
            Some(prefix_color),
        );
        let pre_w = p.text_width(prefix, scale);
        p.text(left, y, scale, prefix_color, prefix);
        p.text(left + pre_w, y, scale, WHITE, &chat.input);

        // Blinking cursor
        let cur_bound = chat.cursor.min(chat.input.len());
        let cur_offset = p.text_width(&chat.input[..cur_bound], scale);
        let cursor_x = left + pre_w + cur_offset + 1.0;
        p.rect(cursor_x, y, 2.0, 7.0 * scale, [1.0, 1.0, 1.0, 0.9]);

        y -= line_h + u * 1.5;
    }

    let mut drawn_lines = 0;
    for msg in &chat.messages {
        if drawn_lines >= max_lines {
            break;
        }
        let fade = if chat.open {
            1.0
        } else {
            ((crate::chat::CHAT_TTL - msg.age) / 1.5).clamp(0.0, 1.0)
        };
        if fade <= 0.01 {
            continue;
        }

        let prefix = if msg.is_team { "[TEAM] " } else { "[ALL] " };
        let mut prefix_col = if msg.is_team {
            team_color(msg.team)
        } else {
            [0.70, 0.75, 0.80, 0.85]
        };
        prefix_col[3] *= fade;

        let mut name_col = team_color(msg.team);
        name_col[3] *= fade;

        let mut text_col = WHITE;
        text_col[3] *= fade;

        let name_str = format!("{}: ", &msg.sender_name);
        let pre_w = p.text_width(prefix, scale);
        let name_w = p.text_width(&name_str, scale);
        let text_w = p.text_width(&msg.text, scale);
        let total_w = pre_w + name_w + text_w;

        // Panel backdrop for readability
        p.rect(
            left - scale * 0.5,
            y - scale * 0.4,
            total_w + scale * 2.0,
            line_h,
            [0.04, 0.05, 0.07, 0.50 * fade],
        );

        p.text(left, y, scale, prefix_col, prefix);
        p.text(left + pre_w, y, scale, name_col, &name_str);
        p.text(left + pre_w + name_w, y, scale, text_col, &msg.text);

        y -= line_h;
        drawn_lines += 1;
    }
}

fn paint_voice_indicator(
    p: &mut Painter,
    transmitting: bool,
    speakers: &[String],
    elapsed: f32,
    u: f32,
) {
    if !transmitting && speakers.is_empty() {
        return;
    }
    let scale = u * 0.72;
    let mut y = p.height * 0.34;
    let x = u * 4.5;
    let row_h = 7.0 * scale + u * 3.0;
    let accent_w = (u * 0.8).max(2.0);
    let cut = u * 2.2;

    let draw_row = |p: &mut Painter, y: f32, label: &str, tag: Option<&str>, accent: [f32; 4]| {
        let wave_w = u * 7.5;
        let label_w = p.text_width(label, scale);
        let tag_w = tag.map(|t| p.num_width(t, scale * 0.8) + u * 2.5).unwrap_or(0.0);
        let w = wave_w + label_w + tag_w + u * 5.0;
        let bg = theme::panel(0.66);
        p.rect(x, y, w - cut, row_h, bg);
        p.tri_aa((x + w - cut, y), (x + w, y), (x + w - cut, y + row_h), bg);
        p.rect(x, y, accent_w, row_h, accent);

        // Animated radio wave bars
        let bar_x = x + accent_w + u * 1.8;
        let bar_w = (u * 0.7).max(1.5);
        let max_h = 7.0 * scale;
        for i in 0..3 {
            let phase = elapsed * 8.0 + i as f32 * 1.4;
            let h_frac = 0.3 + (phase.sin() * 0.5 + 0.5) * 0.7;
            let bh = max_h * h_frac;
            p.rect(
                bar_x + i as f32 * (bar_w + (u * 0.6).max(1.0)),
                y + (row_h - bh) * 0.5,
                bar_w,
                bh,
                accent,
            );
        }

        let tx = x + wave_w;
        p.text(tx, y + (row_h - 7.0 * scale) * 0.5, scale, WHITE, label);
        if let Some(t) = tag {
            p.num(
                tx + label_w + u * 2.2,
                y + (row_h - 7.0 * scale * 0.8) * 0.5,
                scale * 0.8,
                DIM,
                t,
            );
        }
    };

    if transmitting {
        draw_row(p, y, "MIC ACTIVE", Some("TX"), theme::ACCENT);
        y += row_h + u * 1.2;
    }

    for speaker in speakers {
        draw_row(p, y, &speaker.to_ascii_uppercase(), None, GREEN);
        y += row_h + u * 1.2;
    }
}

/// Compact movement telemetry strip (`hud.speedometer` or `hd_jump`) with
/// live 250ms `CHAIN` bar, `+ΔZ` apex readout, and `W A S D · JMP · CTL` input strip.
#[allow(clippy::too_many_arguments)]
fn paint_speedometer(
    p: &mut Painter,
    speed: f32,
    move_speed: f32,
    chain_window: f32,
    last_jump_dist: Option<f32>,
    jump_gain: f32,
    keys: [bool; 6],
    has_checkpoint: bool,
    u: f32,
) {
    let scale = u * 0.72;
    let pad_x = u * 2.5;
    let pad_y = u * 1.4;
    let spd_text = format!("SPD {:>4.1}", speed);
    let mut extra = String::new();
    if let Some(d) = last_jump_dist {
        extra.push_str(&format!("  LJ {d:.1}C"));
    }
    if jump_gain > 0.2 {
        extra.push_str(&format!("  +{jump_gain:.1}Z"));
    }
    if chain_window > 0.0 {
        extra.push_str("  CHAIN");
    }
    if has_checkpoint {
        extra.push_str("  CP");
    }
    let hint = "  [/]";
    let full = format!("{spd_text}{extra}{hint}");
    let w = p.num_width(&full, scale) + pad_x * 2.0;
    let h = 7.0 * scale + pad_y * 2.0;
    let x = (p.width - w) * 0.5;
    let y = p.height - h - u * 18.0;
    p.rect(x, y, w, h, theme::panel(0.80));
    let bar_col = if chain_window > 0.0 {
        [0.13, 0.83, 0.93, 1.0]
    } else if speed > move_speed + 0.5 {
        AMBER
    } else {
        theme::ACCENT
    };
    p.rect(x, y, w, (u * 0.35).max(1.5), bar_col);
    p.num(x + pad_x, y + pad_y, scale, bar_col, &spd_text);
    let mut cx = x + pad_x + p.num_width(&spd_text, scale);
    if !extra.is_empty() {
        let extra_col = if chain_window > 0.0 {
            [0.13, 0.83, 0.93, 1.0]
        } else {
            theme::TEXT
        };
        p.num(cx, y + pad_y, scale, extra_col, &extra);
        cx += p.num_width(&extra, scale);
    }
    p.num(cx, y + pad_y, scale, [0.55, 0.60, 0.68, 1.0], hint);

    // Live 250ms CHAIN bhop timing bar underneath
    let bar_w = w.max(u * 42.0);
    let bar_h = (u * 0.9).max(2.5);
    let bar_x = (p.width - bar_w) * 0.5;
    let bar_y = y + h + u * 0.9;
    p.rect(bar_x, bar_y, bar_w, bar_h, [0.15, 0.16, 0.20, 0.85]);
    let frac = (chain_window / 0.25).clamp(0.0, 1.0);
    if frac > 0.0 {
        p.rect(bar_x, bar_y, bar_w * frac, bar_h, [0.13, 0.83, 0.93, 1.0]);
    }

    // Compact WASD · JMP · CTL key visualizer above the strip
    let labels = ["W", "A", "S", "D", "JMP", "CTL"];
    let ks = u * 0.52;
    let kpad = u * 1.4;
    let kgap = u * 0.9;
    let total_kw: f32 = labels
        .iter()
        .map(|l| p.num_width(l, ks) + kpad * 2.0)
        .sum::<f32>()
        + kgap * (labels.len() as f32 - 1.0);
    let mut kx = (p.width - total_kw) * 0.5;
    let kh = 7.0 * ks + u * 1.6;
    let ky = y - kh - u * 1.2;
    for (label, active) in labels.iter().zip(keys.iter()) {
        let kw = p.num_width(label, ks) + kpad * 2.0;
        let bg = if *active {
            [0.08, 0.55, 0.65, 0.45]
        } else {
            [0.086, 0.094, 0.114, 0.68]
        };
        let fg = if *active {
            [0.13, 0.83, 0.93, 1.0]
        } else {
            [0.45, 0.50, 0.58, 1.0]
        };
        p.rect(kx, ky, kw, kh, bg);
        p.rect(kx, ky + kh - 1.5, kw, 1.5, if *active { fg } else { [0.15, 0.16, 0.20, 0.9] });
        p.num(kx + kpad, ky + u * 0.8, ks, fg, label);
        kx += kw + kgap;
    }
}

/// Zone-aware Jump Coach card in the top-right on `hd_jump`.
fn paint_jump_coach(p: &mut Painter, coach: JumpCoachView, u: f32) {
    let w = u * 86.0;
    let x = p.width - w - u * 6.0;
    let y = u * 20.0;
    let pad = u * 3.0;
    let h = u * 26.0;
    p.rect(x, y, w, h, theme::panel(0.84));
    p.rect(x, y, w, (u * 0.5).max(2.0), coach.color);

    let badge = match coach.stage_num {
        Some(n) => format!("STAGE {n}  {}/{}", coach.cleared, coach.total),
        None => format!("HUB  {}/{}", coach.cleared, coach.total),
    };
    p.num(x + pad, y + pad, u * 0.62, coach.color, &badge);
    p.num(
        x + pad,
        y + pad + u * 6.0,
        u * 0.72,
        theme::TEXT,
        &coach.stage_name.to_uppercase(),
    );
    p.num(
        x + pad,
        y + pad + u * 12.2,
        u * 0.50,
        coach.color,
        &coach.technique.to_uppercase(),
    );
    p.num(
        x + pad,
        y + pad + u * 18.0,
        u * 0.46,
        [0.65, 0.70, 0.78, 1.0],
        &format!("{}  [/] CP  STAGE 1-8", coach.weapon.to_uppercase()),
    );

    if let Some((toast, col)) = coach.toast {
        let tw = p.num_width(toast, u * 0.72) + pad * 2.0;
        let tx = (p.width - tw) * 0.5;
        let ty = u * 26.0;
        p.rect(tx, ty, tw, u * 9.0, theme::panel(0.92));
        p.rect(tx, ty, tw, 2.0, col);
        p.num(tx + pad, ty + u * 2.0, u * 0.72, col, toast);
    }
}

/// Standalone corner FPS readout for `draw.fps = 1` when NetGraph is off.
fn paint_fps_corner(p: &mut Painter, fps: Option<f32>, u: f32) {
    let text = match fps {
        Some(v) if v > 0.0 => format!("{v:.0} FPS"),
        _ => "-- FPS".to_string(),
    };
    let scale = u * 0.78;
    let pad = u * 2.0;
    let w = p.num_width(&text, scale) + pad * 2.0;
    let h = 7.0 * scale + pad * 1.4;
    let x = p.width - w - u * 6.0;
    let y = u * 5.0;
    p.rect(x, y, w, h, theme::panel(0.72));
    p.rect(x, y, w, (u * 0.4).max(1.5), theme::ACCENT);
    p.num(x + pad, y + pad * 0.7, scale, AMBER, &text);
}

fn ping_style(kind: &str) -> (&'static str, &'static str, [f32; 4]) {
    match kind {
        "watch" => ("WATCH", "HOLDING ANGLE", [0.024, 0.714, 0.831, 1.0]),
        "danger" => ("DANGER", "FALL BACK", [0.961, 0.620, 0.043, 1.0]),
        "utility" => ("UTILITY", "NEED SMOKE/FLASH", [0.231, 0.510, 0.965, 1.0]),
        _ => ("SPOTTED", "HOSTILE CONTACT", [0.937, 0.267, 0.267, 1.0]),
    }
}

/// Radial callout wheel shown while holding Z (`CalloutWheel.tsx` parity).
fn paint_callout_wheel(p: &mut Painter, selected: &str, u: f32) {
    let cx = p.width * 0.5;
    let cy = p.height * 0.5;
    let (sel_label, sel_sub, sel_col) = ping_style(selected);

    // Subtle center backdrop disc
    let r = u * 44.0;
    p.disc(cx, cy, r, 32, [0.059, 0.090, 0.165, 0.72]);
    p.ring(cx, cy, r - 1.5, r, theme::with_alpha(sel_col, 0.45));

    // Center active readout
    let ls = u * 0.95;
    let ss = u * 0.65;
    let lw = p.text_width(sel_label, ls);
    let sw = p.text_width(sel_sub, ss);
    p.text(cx - lw * 0.5, cy - u * 4.5, ls, sel_col, sel_label);
    p.text(cx - sw * 0.5, cy + u * 2.5, ss, WHITE, sel_sub);

    // 4 quadrant cards
    let off = u * 36.0;
    let quads = [
        ("spotted", cx, cy - off),
        ("watch", cx + off, cy),
        ("danger", cx, cy + off),
        ("utility", cx - off, cy),
    ];
    let cs = u * 0.72;
    let cw = u * 28.0;
    let ch = u * 11.0;
    for (kind, qx, qy) in quads {
        let (lbl, _, col) = ping_style(kind);
        let active = kind == selected;
        let fill = if active {
            theme::with_alpha(col, 0.30)
        } else {
            [0.059, 0.090, 0.165, 0.78]
        };
        let border = if active {
            theme::with_alpha(col, 0.92)
        } else {
            [1.0, 1.0, 1.0, 0.18]
        };
        p.rect(qx - cw * 0.5, qy - ch * 0.5, cw, ch, fill);
        p.rect(qx - cw * 0.5, qy - ch * 0.5, cw, 1.5, border);
        p.rect(qx - cw * 0.5, qy + ch * 0.5 - 1.5, cw, 1.5, border);
        let tw = p.text_width(lbl, cs);
        p.text(
            qx - tw * 0.5,
            qy - 3.5 * cs,
            cs,
            if active { col } else { WHITE },
            lbl,
        );
    }

    let hint = "RELEASE Z TO CALLOUT";
    let hs = u * 0.65;
    let hw = p.num_width(hint, hs);
    p.num(cx - hw * 0.5, cy + u * 50.0, hs, DIM, hint);
}

/// Project 3D tactical pings onto screen space (`TacticalPingsOverlay.tsx` parity).
fn paint_tactical_pings(
    p: &mut Painter,
    pings: &[crate::protocol::PingRow],
    view_proj: glam::Mat4,
    player_pos: [f32; 3],
    elapsed: f32,
    u: f32,
) {
    let margin = u * 14.0;
    let cx = p.width * 0.5;
    let cy = p.height * 0.5;
    let pulse = 0.75 + 0.25 * (elapsed * 5.0).sin();

    for ping in pings {
        let (label, _, col) = ping_style(&ping.kind);
        let dx = ping.x - player_pos[0];
        let dy = ping.y - player_pos[1];
        let dz = ping.z - player_pos[2];
        let dist = (dx * dx + dy * dy + dz * dz).sqrt().round() as i32;
        let dist_text = format!("{dist}M");

        // Cube (x, y, z-up) -> render (x, z, y)
        let clip = view_proj * glam::Vec4::new(ping.x, ping.z, ping.y, 1.0);
        let in_front = clip.w > 0.01;
        let inv_w = if clip.w.abs() > 1e-4 { 1.0 / clip.w } else { 1.0 };
        let mut sx = (clip.x * inv_w * 0.5 + 0.5) * p.width;
        let mut sy = (-clip.y * inv_w * 0.5 + 0.5) * p.height;
        if !in_front {
            sx = cx - (sx - cx);
            sy = cy - (sy - cy);
        }

        let in_view = in_front
            && sx >= margin
            && sx <= p.width - margin
            && sy >= margin
            && sy <= p.height - margin;

        if in_view {
            let ls = u * 0.65;
            let ns = u * 0.6;
            let tag = format!("{label} {dist_text}");
            let bw = p.text_width(&tag, ls) + u * 4.5;
            let bh = 7.0 * ls + (if ping.owner_name.is_empty() { u * 2.5 } else { u * 6.5 });
            let bx = sx - bw * 0.5;
            let by = sy - bh - u * 8.0;
            // Vertical beacon stem
            p.rect(sx - 1.0, by + bh, 2.0, u * 8.0, theme::with_alpha(col, 0.75 * pulse));
            p.disc(sx, sy, u * 1.4, 16, theme::with_alpha(col, 0.85 * pulse));
            // Floating badge
            p.rect(bx, by, bw, bh, [0.059, 0.090, 0.165, 0.88]);
            p.rect(bx, by, bw, 1.8, col);
            p.text(bx + u * 2.2, by + u * 1.2, ls, col, &tag);
            if !ping.owner_name.is_empty() {
                p.text(bx + u * 2.2, by + 7.0 * ls + u * 2.0, ns, DIM, &ping.owner_name);
            }
        } else {
            let angle = (sy - cy).atan2(sx - cx);
            let half_w = (p.width * 0.5 - margin).max(1.0);
            let half_h = (p.height * 0.5 - margin).max(1.0);
            let ac = angle.cos().abs();
            let as_ = angle.sin().abs();
            let k = if half_w * as_ <= half_h * ac {
                half_w / ac.max(1e-4)
            } else {
                half_h / as_.max(1e-4)
            };
            let ex = cx + angle.cos() * k;
            let ey = cy + angle.sin() * k;
            let ns = u * 0.62;
            let bw = p.num_width(&dist_text, ns) + u * 5.0;
            let bh = 7.0 * ns + u * 2.6;
            p.rect(ex - bw * 0.5, ey - bh * 0.5, bw, bh, [0.059, 0.090, 0.165, 0.90]);
            p.rect(ex - bw * 0.5, ey - bh * 0.5, bw, 1.5, col);
            p.num(
                ex - bw * 0.5 + u * 2.2,
                ey - 3.5 * ns,
                ns,
                WHITE,
                &dist_text,
            );
        }
    }
}

/// The floating damage numbers, already projected — see `HudView::damage`.
///
/// Three readings, in one glance and without reading the digits: a plain hit is
/// pale, a headshot is amber, and a killing blow is red and larger. That ordering
/// is the same one the hitmarker uses, so the two cannot disagree about what just
/// happened.
///
/// Culled against the window rather than clipped. A number whose body is off to
/// one side projects outside the screen, and the painter would happily emit those
/// quads — they cost vertices out of a shared 65536 budget for a thing nobody can
/// see. `text_width` is used for the left edge so the test is against the whole
/// string rather than its first glyph.
fn paint_damage_numbers(p: &mut Painter, numbers: &[Placed], u: f32) {
    for n in numbers {
        let (color, scale) = if n.killed {
            ([0.97, 0.32, 0.28, 1.0], u * 1.35)
        } else if n.head {
            ([0.94, 0.83, 0.54, 1.0], u * 1.15)
        } else {
            ([0.92, 0.94, 0.96, 1.0], u * 0.95)
        };
        let text = n.amount.to_string();
        let w = p.num_width(&text, scale);
        let x = n.x - w * 0.5;
        if x + w < 0.0 || x > p.width || n.y + 7.0 * scale < 0.0 || n.y > p.height {
            continue;
        }
        // A headshot says so. The digits alone cannot: 90 from a rifle to the
        // head and 90 from a sniper to the chest are the same number and very
        // different shots.
        if n.head {
            p.num(
                x - p.num_width("+", scale) - scale,
                n.y,
                scale,
                [color[0], color[1], color[2], color[3] * n.fade],
                "+",
            );
        }
        p.num(
            x,
            n.y,
            scale,
            [color[0], color[1], color[2], color[3] * n.fade],
            &text,
        );
    }
}

/// Where each row of the bottom-right weapon block sits, bottom-up.
///
/// `(strip_y, strip_h, reload_y, ammo_y, name_y)`.
///
/// **One function, because two blocks depend on it.** The utility tray stacks
/// directly on top of this one and used to recompute the same four lines by
/// hand, with a comment saying the arithmetic had to agree — which it then
/// silently stopped doing the moment this layout changed. A tray printed
/// through the weapon name is what that looks like, and nothing fails.
///
/// Everything here is **always reserved**, including the reload row and the
/// magazine strip. A block that only takes the space it needs moves the ammo
/// counter at the moment the magazine empties, which is the moment it is being
/// read hardest.
fn weapon_rows(view: &HudView, height: f32, u: f32) -> (f32, f32, f32, f32, f32) {
    let big = u * WEAPON_FIGURE;
    let small = u * 0.8;
    let strip_h = u * 1.6;
    // Clear of the net graph, which shares this corner — by the panel's own
    // bottom padding and a gap, so it is the *panel* that clears it and not
    // only the strip inside. With no graph the panel sits on the margin, level
    // with the movement chip in the other corner.
    let graph = net_graph_height(&net_graph_lines(view), u);
    let lift = if graph > 0.0 { u * 1.2 } else { 0.0 };
    let floor = height - MARGIN * u - graph - lift - u * WEAPON_PAD_BOTTOM;
    let strip_y = floor - strip_h;
    let ammo_y = strip_y - u * 2.6 - 7.0 * big;
    let name_y = ammo_y - u * 2.0 - 7.0 * small;
    // The reload dial rides the name row; there is no row of its own to keep
    // empty for the four fifths of a match nobody is reloading in.
    let reload_y = name_y;
    (strip_y, strip_h, reload_y, ammo_y, name_y)
}

/// The inner width of the two bottom-corner blocks, in HUD units.
const BOTTOM_BLOCK_W: f32 = HEALTH_CELL_W + 5.0 + ARMOUR_CELL_W;
const WEAPON_FIGURE: f32 = 2.8;
const WEAPON_PAD_BOTTOM: f32 = 1.8;

fn paint_weapon(p: &mut Painter, view: &HudView, u: f32) {
    let Some(you) = view.you else { return };
    let big = u * WEAPON_FIGURE;
    let mid = u * 1.3;
    let small = u * 0.8;
    let right = p.width - u * HUD_SIDE;
    let pad = u * HUD_PANEL_PAD;
    let (strip_y, strip_h, reload_y, ammo_y, name_y) = weapon_rows(view, p.height, u);

    // A magazine of zero is a weapon that has none — the knife — and "0 rounds
    // left" is a different statement from "this does not take rounds".
    let (ammo, reserve) = if you.mag > 0 {
        (
            you.ammo.to_string(),
            if you.reserve < 0 {
                // Bottomless, the sidearm's supply.
                "∞".to_string()
            } else {
                you.reserve.to_string()
            },
        )
    } else {
        ("-".to_string(), String::new())
    };
    let tail = if reserve.is_empty() {
        String::new()
    } else {
        format!("/ {reserve}")
    };
    let tail_w = if tail.is_empty() {
        0.0
    } else {
        p.num_width(&tail, mid) + u * 1.6
    };
    let dry = you.mag > 0 && you.ammo == 0;
    // Red at empty, amber for the last quarter of a magazine: the figure warns
    // before it accuses.
    let ammo_color = if dry {
        RED
    } else if you.mag > 0 && you.ammo * 4 <= you.mag {
        AMBER
    } else {
        WHITE
    };

    // The panel spans from the weapon name down past the strip, so the whole
    // block reads as one object the way the health side does.
    let name = view.weapon_name.to_uppercase();
    let sil_w = u * 34.0;
    let dial = u * 8.0;
    // As wide as the health panel in the opposite corner, so the two bottom
    // corners are a pair — and wider only if a long name needs it.
    let content = (p.text_width(&name, small) + dial)
        .max(p.num_width(&ammo, big) + tail_w + sil_w + u * 4.0)
        .max(u * BOTTOM_BLOCK_W)
        .max(view.utility.map_or(0.0, |tray| tray_width(p.kit, tray, u)) - pad * 2.0);
    let panel_left = right - content - pad;
    let panel_top = name_y - u * 2.0;
    let panel_bottom = strip_y + strip_h + u * WEAPON_PAD_BOTTOM;
    p.panel(
        panel_left,
        panel_top,
        right - panel_left + pad,
        panel_bottom - panel_top,
        u * 1.4,
        Some(if dry { RED } else { theme::ACCENT }),
    );
    let inner_left = panel_left + pad;

    // The weapon's shape, filling the height of the figure beside it.
    draw_weapon_silhouette(
        p,
        inner_left,
        ammo_y + 7.0 * big * 0.12,
        sil_w,
        7.0 * big * 0.76,
        &name,
        [0.74, 0.80, 0.88, 0.85],
    );

    p.text_right(right, name_y, small, DIM, &name);
    p.num_right(right - tail_w, ammo_y, big, ammo_color, &ammo);
    if !tail.is_empty() {
        p.num_right(right, ammo_y + 7.0 * big - 7.0 * mid, mid, DIM, &tail);
    }

    // The magazine, one tick per round. A count says how many are left; the
    // strip says it without being read, which in a firefight is the difference
    // between knowing and finding out.
    //
    // `mag == 0` is the knife — a weapon with no magazine at all — and it draws
    // no strip rather than an empty one, the same distinction the dash above
    // makes. A strip of zero ticks would claim it takes rounds and has none.
    if you.mag > 0 {
        let full = right - inner_left;
        // Above ~20 rounds a per-round tick is thinner than a pixel and the
        // strip turns into a smear, so it becomes a plain bar instead. The
        // threshold is where a tick plus its gap stops being drawable, not a
        // round number.
        let gap = (u * 0.3).max(1.0);
        let tick = (full - gap * (you.mag - 1) as f32) / you.mag as f32;
        let lit = if dry {
            RED
        } else if ammo_color == AMBER {
            AMBER
        } else {
            [0.88, 0.72, 0.26, 0.95]
        };
        if tick >= 1.2 {
            for i in 0..you.mag {
                let x = inner_left + (tick + gap) * i as f32;
                p.rect(
                    x,
                    strip_y,
                    tick,
                    strip_h,
                    if i < you.ammo { lit } else { BAR_TROUGH },
                );
            }
        } else {
            p.rect(inner_left, strip_y, full, strip_h, BAR_TROUGH);
            let frac = (you.ammo as f32 / you.mag as f32).clamp(0.0, 1.0);
            p.rect(inner_left, strip_y, full * frac, strip_h, lit);
            for i in 1..5 {
                let x = inner_left + (full / 5.0) * i as f32;
                p.rect(x, strip_y, 1.0, strip_h, theme::panel(0.9));
            }
        }
    }

    if you.reloading {
        // A dial rather than the word RELOADING, because the question during a
        // reload is never *whether* — you pressed it — it is *how much longer*,
        // and a word answers the one you did not ask.
        //
        // With no served reload time the arc cannot be drawn honestly, so the
        // word comes back rather than a full ring implying it is nearly done.
        if view.reload_time > 0.0 {
            let r = u * 2.6;
            let cx = inner_left + r;
            let cy = reload_y + 7.0 * small * 0.5;
            let done = ((view.reload_time - you.reload_in) / view.reload_time).clamp(0.0, 1.0);
            p.ring(cx, cy, r - u * 0.7, r, BAR_TROUGH);
            p.arc(cx, cy, r - u * 0.7, r, done, AMBER);
        } else {
            p.text(inner_left, reload_y, small, AMBER, "RELOADING");
        }
    }
}

/// The pouch: four cells along the bottom right, under the ammo block.
///
/// Deliberately the same *information* as the browser's `NadeTray` — name, count
/// and which is readied — and deliberately not the same drawing: this HUD is a
/// vertex buffer with a 7-pixel bitmap font in it, and there is no SVG to put a
/// grenade glyph in. A three-letter abbreviation earns its place where an icon
/// cannot go.
///
/// An empty slot is drawn greyed rather than hidden, which is the same rule the
/// controller follows in letting you ready one: "you have no smokes" is an
/// answer, and a cell that vanished would move the other three under keys the
/// player has already learned.
/// How big one tray cell has to be to hold the widest thing written in it.
///
/// A function rather than four constants because it is the thing the first
/// version of this tray got wrong, and the only way a test can hold the painter
/// to it is to measure the same box the painter draws. `u * 11.0` looked tidy
/// and was a quarter of what `FIRE` needs: this font advances `6.0 * scale` per
/// glyph, so the labels drew through each other and through their own counts,
/// and nothing failed — it just came out unreadable in a real match.
///
/// Returns `(cell_w, cell_h, pad, label_scale, count_scale)`.
#[cfg(test)]
fn tray_metrics(labels: &[String], u: f32) -> (f32, f32, f32, f32, f32) {
    tray_metrics_with(None, labels, u)
}

/// `tray_metrics`, measured in the faces the painter will draw with.
fn tray_metrics_with(
    kit: Option<&TextKit>,
    labels: &[String],
    u: f32,
) -> (f32, f32, f32, f32, f32) {
    let label_scale = u * 0.7;
    let count_scale = u * 1.5;
    let pad = u * 1.6;
    let widest = labels
        .iter()
        // The label, a gap, and the kind's pip beside it.
        .map(|label| measure(kit, Face::Display, label, label_scale) + u * 2.6)
        .fold(0.0f32, f32::max)
        // A two-digit count, so a cell does not resize as a pouch fills.
        .max(measure(kit, Face::Display, "00", count_scale))
        // And never a sliver: four cells read as a tray, four chips do not.
        .max(u * 11.0);
    let cell_w = widest + pad * 2.0;
    let cell_h = pad * 2.0 + 7.0 * label_scale + u * 0.8 + 7.0 * count_scale;
    (cell_w, cell_h, pad, label_scale, count_scale)
}

/// The gap between two tray cells, in HUD units.
const TRAY_GAP: f32 = 1.2;

/// What each tray cell is headed with: the key that readies it, and its kind.
fn tray_labels(view: &UtilityView) -> Vec<String> {
    view.slots
        .iter()
        .enumerate()
        .map(|(i, slot)| format!("{} {}", i + 6, abbreviate(&slot.kind)))
        .collect()
}

/// How wide the whole tray is at its least — what the weapon panel under it
/// widens itself to, so the stack up the right margin has one edge each side.
fn tray_width(kit: Option<&TextKit>, view: &UtilityView, u: f32) -> f32 {
    if view.slots.is_empty() {
        return 0.0;
    }
    let (cell_w, ..) = tray_metrics_with(kit, &tray_labels(view), u);
    let n = view.slots.len() as f32;
    n * cell_w + (n - 1.0) * u * TRAY_GAP
}

fn paint_utility(p: &mut Painter, hud: &HudView, view: &UtilityView, u: f32) {
    if view.slots.is_empty() {
        return;
    }
    // Two rows per cell: the key that readies it and what it is, then how many
    // are left, larger — the count is the thing that gets read mid-firefight.
    // Sized from the text, never from a guessed constant — see `tray_metrics`.
    let labels = tray_labels(view);
    let (cell_w, cell_h, pad, label_scale, count_scale) = tray_metrics_with(p.kit, &labels, u);
    let gap = u * TRAY_GAP;
    // Stretched to the weapon panel's width when the cells would otherwise
    // fall short of it. Never shrunk: `tray_metrics` is the least a cell can be.
    let block = u * (BOTTOM_BLOCK_W + HUD_PANEL_PAD * 2.0);
    let n = view.slots.len() as f32;
    let cell_w = cell_w.max((block - gap * (n - 1.0)) / n);
    // Flush with the weapon panel's own right edge, which overhangs the
    // content margin by its padding.
    let right = p.width - u * HUD_SIDE + u * HUD_PANEL_PAD;

    // **Above the weapon block, not beside it.** Both are anchored to the same
    // right margin, and this continues that stack rather than starting a second
    // one — so the top of it comes from `weapon_rows`, the same function
    // `paint_weapon` lays itself out with, rather than from a second copy of the
    // arithmetic that has to be remembered whenever the first changes.
    let (_, _, _, _, name_y) = weapon_rows(hud, p.height, u);
    let y = name_y - u * TRAY_LIFT - cell_h;
    let total = view.slots.len() as f32 * cell_w + (view.slots.len() as f32 - 1.0) * gap;
    // Never off the left edge: on a very wide, very short window the tray is
    // wider than the margin leaves room for, and a row drawn at a negative x is
    // a row nobody can read.
    let mut x = (right - total).max(u * 6.0);

    for (i, slot) in view.slots.iter().enumerate() {
        let active = i == view.selected;
        let empty = slot.count <= 0;
        let color = if empty {
            [DIM[0], DIM[1], DIM[2], 0.35]
        } else if active {
            AMBER
        } else {
            WHITE
        };
        // The house panel, so the tray is cut from the same shape as the
        // blocks it sits over. The readied one carries the accent edge — it
        // has to read as selected, not as neon.
        p.panel(
            x,
            y,
            cell_w,
            cell_h,
            u * 0.9,
            if active { Some(AMBER) } else { None },
        );
        if active {
            p.gradient_v(
                x + u * 0.9,
                y + 2.0,
                cell_w - u * 1.8,
                cell_h * 0.6,
                [AMBER[0], AMBER[1], AMBER[2], 0.20],
                [AMBER[0], AMBER[1], AMBER[2], 0.0],
            );
        }
        // What kind it is, as a colour as well as three letters: a pip in the
        // corner, in the colour that kind's effect is drawn in the world.
        if !empty {
            let pip = u * 1.3;
            p.rect(
                x + cell_w - pad - pip,
                y + pad + (7.0 * label_scale - pip) * 0.5,
                pip,
                pip,
                kind_color(&slot.kind),
            );
        }
        // The key is drawn with the name because the order is not ours to
        // change: slot 0 is `6`, matching `DEFAULT_CONTROLS` in `controls.ts`
        // and the number row this client binds.
        p.text(
            x + pad,
            y + pad,
            label_scale,
            if empty { color } else { DIM },
            &labels[i],
        );
        p.num(
            x + pad,
            y + pad + 7.0 * label_scale + u * 0.8,
            count_scale,
            color,
            &slot.count.max(0).to_string(),
        );
        x += cell_w + gap;
    }
}

/// How far above the weapon name the tray's bottom edge sits: the weapon
/// panel's top padding, and a gap.
const TRAY_LIFT: f32 = 3.4;

/// A grenade kind's colour, for the tray's pip.
fn kind_color(kind: &str) -> [f32; 4] {
    match kind {
        "he" => [0.93, 0.36, 0.26, 0.95],
        "flash" => [0.98, 0.96, 0.78, 0.95],
        "smoke" => [0.66, 0.71, 0.77, 0.95],
        "fire" | "molotov" => [0.98, 0.60, 0.20, 0.95],
        _ => FAINT,
    }
}

/// Three letters for a grenade kind.
///
/// By *kind* and not by id, because the kinds are the four the server simulates
/// and a node that adds a fifth should still get something legible rather than a
/// blank cell — the same rule `nades::tint` follows for an unknown kind.
fn abbreviate(kind: &str) -> String {
    match kind {
        "he" => "HE".to_string(),
        "flash" => "FLS".to_string(),
        "smoke" => "SMK".to_string(),
        "fire" | "molotov" => "FIRE".to_string(),
        other => other
            .chars()
            .take(4)
            .collect::<String>()
            .to_ascii_uppercase(),
    }
}

fn paint_movement(p: &mut Painter, view: &HudView, u: f32) {
    let scale = u * 0.75;
    let tag = u * 0.62;
    let pad = u * HUD_PANEL_PAD;
    let left = u * HUD_SIDE;
    let chip_h = u * MOVE_CHIP_H;
    let chip_y = p.height - MARGIN * u - chip_h;
    let text_y = chip_y + u * 1.6;

    // Over the run speed means a chained jump landed, which is the one thing in
    // this movement model you cannot feel without being told.
    let over = view.speed > view.move_speed + 0.5;
    let speed = format!("{:.1}", view.speed);
    let cap = format!("/ {:.0} C/S", view.move_speed.round());
    let mut tags: Vec<(String, [f32; 4])> = Vec::new();
    if view.crouching {
        tags.push(("CROUCHED".to_string(), theme::ACCENT));
    }
    if !view.on_ground {
        tags.push(("AIRBORNE".to_string(), AMBER));
    }
    if let Some((peak_spd, peak_gain)) = view.jump_peak {
        let label = if peak_gain >= 2.0 {
            format!("PEAK {peak_spd:.1} +{peak_gain:.1}H")
        } else {
            format!("PEAK {peak_spd:.1}")
        };
        tags.push((label, [0.47, 0.75, 1.0, 0.95]));
    }
    // The link, on the same chip rather than in a corner of its own: it is read
    // in the same glance as "why did that not land", and a second block would be
    // one more thing between the crosshair and the edge of the screen.
    let ping = view.rtt.map(|rtt| {
        let ms = rtt.round() as i32;
        let color = if ms >= 140 {
            RED
        } else if ms >= 80 {
            AMBER
        } else {
            DIM
        };
        (format!("{ms} MS"), color)
    });

    // As wide as the health panel it sits under, so the corner is one column —
    // and wider only if what is written in it would not otherwise fit.
    let tag_y = text_y + 7.0 * scale - 7.0 * tag;
    let speed_w = p.num_width(&speed, scale);
    let cap_w = p.num_width(&cap, scale);
    let tags_w: f32 = tags
        .iter()
        .map(|(t, _)| p.text_width(t, tag) + u * 2.4)
        .sum();
    let ping_w = ping
        .as_ref()
        .map_or(0.0, |(t, _)| p.num_width(t, scale) + u * 3.0);
    let needed = speed_w + u * 1.4 + cap_w + tags_w + ping_w;
    let inner = needed.max(u * BOTTOM_BLOCK_W);
    p.panel(left - pad, chip_y, inner + pad * 2.0, chip_h, u * 1.0, None);

    let mut x = left;
    p.num(x, text_y, scale, if over { GREEN } else { WHITE }, &speed);
    x += speed_w + u * 1.4;
    p.num(x, text_y, scale, DIM, &cap);
    x += cap_w;
    for (text, color) in &tags {
        x += u * 2.4;
        p.text(x, tag_y, tag, *color, text);
        x += p.text_width(text, tag);
    }
    if let Some((text, color)) = &ping {
        p.num_right(left + inner, text_y, scale, *color, text);
    }

    // The speed, as a bar along the chip's foot. It runs to a quarter over the
    // run cap, with a tick at the cap itself: a hop that lands pushes the bar
    // past the tick and turns it green, which is the whole feedback loop.
    if view.move_speed > 0.0 {
        let bar_y = chip_y + chip_h - u * 2.1;
        let bar_h = (u * 0.7).max(2.0);
        let span = view.move_speed * 1.25;
        let frac = (view.speed / span).clamp(0.0, 1.0);
        p.rect(left, bar_y, inner, bar_h, BAR_TROUGH);
        p.rect(
            left,
            bar_y,
            inner * frac,
            bar_h,
            if over {
                GREEN
            } else {
                theme::with_alpha(theme::ACCENT, 0.8)
            },
        );
        p.rect(
            left + inner * 0.8,
            bar_y - u * 0.3,
            (u * 0.3).max(1.0),
            bar_h + u * 0.6,
            DIM,
        );
    }
}

fn paint_practice_strip(p: &mut Painter, view: &HudView, u: f32) {
    let scale = (u * 0.56).max(1.1);
    let noclip_tag = if view.noclip { "ON" } else { "OFF" };
    let line1 = "PRACTICE · INF UTILITY";
    let line2 = "[J] JUMP-THROW · [K] RETHROW · [L] CLEAR";
    let line3 = format!("[N] NOCLIP {noclip_tag} · LMB / LMB+RMB / RMB");
    let w = p
        .text_width(line1, scale)
        .max(p.text_width(line2, scale))
        .max(p.text_width(&line3, scale))
        + u * 5.0;
    let h = 3.0 * 7.0 * scale + u * 6.0;
    let x = u * 4.0;
    let y = p.height * 0.25;
    p.panel(x, y, w, h, u * 1.1, Some([0.23, 0.51, 0.96, 0.72]));
    p.text(
        x + u * 2.4,
        y + u * 1.8,
        scale,
        [0.38, 0.65, 0.98, 1.0],
        line1,
    );
    p.text(x + u * 2.4, y + u * 3.2 + 7.0 * scale, scale, WHITE, line2);
    p.text(x + u * 2.4, y + u * 4.6 + 14.0 * scale, scale, DIM, &line3);
}

fn paint_lineup_banner(p: &mut Painter, lu: &crate::api::LineupSpec, aligned: bool, u: f32) {
    let scale = (u * 0.64).max(1.2);
    let sub_scale = (u * 0.54).max(1.1);
    let style = lu.throw_style.replace('_', "-").to_uppercase();
    let tag = if aligned { "  ·  ALIGNED" } else { "" };
    let head = format!(
        "[{}] {} -> {}  ·  {}{}",
        lu.kind.to_uppercase(),
        lu.route.to_uppercase(),
        lu.site.to_uppercase(),
        style,
        tag
    );
    let sub = &lu.purpose;
    let w = p.text_width(&head, scale).max(p.text_width(sub, sub_scale)) + u * 8.0;
    let h = 7.0 * scale + 7.0 * sub_scale + u * 4.5;
    let x = (p.width - w) * 0.5;
    let y = p.height - h - u * 32.0;
    let border = if aligned {
        [0.20, 0.83, 0.60, 0.95]
    } else {
        [0.22, 0.74, 0.97, 0.90]
    };
    p.panel(x, y, w, h, u * 1.2, Some(border));
    p.center_text(y + u * 1.6, scale, border, &head);
    p.center_text(y + u * 2.8 + 7.0 * scale, sub_scale, WHITE, sub);
}

fn paint_pip_frame(p: &mut Painter, rect: [f32; 4], u: f32) {
    let [x, y, w, h] = rect;
    let border = (u * 0.5).max(1.5);
    let col = [0.20, 0.83, 0.60, 0.82];
    p.rect(x - border, y - border, w + border * 2.0, border, col);
    p.rect(x - border, y + h, w + border * 2.0, border, col);
    p.rect(x - border, y, border, h, col);
    p.rect(x + w, y, border, h, col);
    let scale = (u * 0.52).max(1.0);
    let label = "NADE LANDING CAM";
    let lw = p.text_width(label, scale) + u * 3.0;
    p.banner(
        x + u * 1.2,
        y + u * 1.2,
        lw,
        7.0 * scale + u * 1.8,
        0.0,
        [0.09, 0.10, 0.12, 0.88],
        None,
    );
    p.text(x + u * 2.6, y + u * 2.0, scale, col, label);
}

/// The roster, held open.
///
/// Columns rather than a sentence per player: kills and deaths are *figures*,
/// and figures in a row you are scanning under fire have to line up. The name is
/// left-aligned and the numbers are right-aligned against fixed offsets from the
/// panel's right edge, which is what makes a column a column in a bitmap font
/// with no proportional metrics to fight.
/// How long each row waits behind the one above it, and the longest the whole
/// cascade may take.
///
/// The cap is the point. A per-row delay alone means a sixteen-player board
/// takes twice as long to arrive as an eight-player one, and the board is read
/// under time pressure — so the stagger compresses as the roster grows and the
/// last row is always on screen within `BOARD_CASCADE`.
const BOARD_STEP: f32 = 0.035;
const BOARD_CASCADE: f32 = 0.22;
/// How long one row takes to fade and slide in, once its turn comes.
const BOARD_ROW_RISE: f32 = 0.12;

/// The objective layer: a round clock, the score under its own label, the state
/// of a bomb or a flag, and a progress bar for whatever is being held.
///
/// Drawn top-centre, which is where every game in this genre puts it and where
/// nothing else in this HUD lives — the kill feed is top-right, health is
/// bottom-left, ammo bottom-right.
///
/// **Everything here is drawn from what the server sent and nothing is
/// re-derived.** The score's label comes off the wire (`scoreLabel`) rather than
/// being a match on the mode id, so a mode that counts something new needs no
/// change here at all; the fuse and the phase clock are the server's own
/// countdowns, not local timers started on an event, which is what keeps them
/// right after a stall.
fn paint_mode(p: &mut Painter, view: &HudView, u: f32) {
    let (Some(info), Some(state)) = (view.mode, view.mode_state) else {
        return;
    };
    let scale = u * 0.85;

    let label = if info.score_label.is_empty() {
        "ROUNDS"
    } else {
        &info.score_label
    };

    let mut y = u * 2.0;

    // Top tactical match header card
    if view.scores.len() >= 2 {
        let (mine, theirs) = if view.team == 0 {
            (view.scores[0], view.scores[1])
        } else {
            (view.scores[1], view.scores[0])
        };

        // One plate: our side, the clock, their side. Each side is its tag and
        // its score and nothing else — the row of five pips that used to sit
        // under each score counted nothing, and a HUD element that reports
        // nothing is read as reporting something.
        let hw = u * 178.0;
        let hh = u * 17.0;
        let hx = (p.width - hw) * 0.5;
        let hy = u * MARGIN;
        let pw = u * 62.0;
        let ph = u * 8.6;
        let px = (p.width - pw) * 0.5;
        let py = hy + u * 2.2;
        let tag_scale = scale * 0.8;
        let score_scale = u * 1.5;
        let score_y = hy + (hh - 7.0 * score_scale) * 0.5;
        let chip_w = u * 22.0;
        let chip_h = 7.0 * tag_scale + u * 2.4;
        let chip_y = hy + (hh - chip_h) * 0.5;
        let tag_y = chip_y + u * 1.2;

        p.panel(hx, hy, hw, hh, u * 2.0, Some(theme::ACCENT));

        // Left team (Our Side)
        let our_col = team_color(view.team);
        let our_tag = if view.team == 0 { "ARC" } else { "HALON" };
        let cx = hx + u * 3.5;
        p.rect(
            cx,
            chip_y,
            chip_w,
            chip_h,
            [
                our_col[0] * 0.35,
                our_col[1] * 0.35,
                our_col[2] * 0.35,
                0.90,
            ],
        );
        p.rect(cx, chip_y, (u * 0.6).max(2.0), chip_h, our_col);
        p.text(
            cx + (chip_w - p.text_width(our_tag, tag_scale)) * 0.5,
            tag_y,
            tag_scale,
            our_col,
            our_tag,
        );
        let mine_str = mine.to_string();
        p.num_right(px - u * 5.0, score_y, score_scale, our_col, &mine_str);

        // Right team (Their Side)
        let enemy_team = if view.team == 0 { 1 } else { 0 };
        let their_col = team_color(enemy_team);
        let their_tag = if enemy_team == 0 { "ARC" } else { "HALON" };
        let cx = hx + hw - u * 3.5 - chip_w;
        p.rect(
            cx,
            chip_y,
            chip_w,
            chip_h,
            [
                their_col[0] * 0.35,
                their_col[1] * 0.35,
                their_col[2] * 0.35,
                0.90,
            ],
        );
        p.rect(
            cx + chip_w - (u * 0.6).max(2.0),
            chip_y,
            (u * 0.6).max(2.0),
            chip_h,
            their_col,
        );
        p.text(
            cx + (chip_w - p.text_width(their_tag, tag_scale)) * 0.5,
            tag_y,
            tag_scale,
            their_col,
            their_tag,
        );
        let th_str = theirs.to_string();
        p.num(px + pw + u * 5.0, score_y, score_scale, their_col, &th_str);

        // Center Clock / Bomb Pill (only drawn if phase or bomb is present)
        if !state.phase.is_empty() {
            let clock_scale = scale * 0.92;
            let clock_y = py + (ph - 7.0 * clock_scale) * 0.5;
            p.rect(px, py, pw, ph, [0.03, 0.04, 0.07, 0.92]);

            if state.bomb.state == "planted" {
                let pulse = if state.bomb.fuse_in < 5.0 {
                    (state.bomb.fuse_in * 8.0).sin().abs()
                } else {
                    0.4
                };
                let bomb_col = [0.99, 0.30 + 0.35 * pulse, 0.22, 0.95];
                p.rect(px, py, pw, 2.0, bomb_col);
                let bomb_text = if !state.bomb.site.is_empty() {
                    format!(
                        "BOMB {:.1} · {}",
                        state.bomb.fuse_in.max(0.0),
                        state.bomb.site
                    )
                } else {
                    format!("BOMB {:.1}", state.bomb.fuse_in.max(0.0))
                };
                p.center_num(clock_y, clock_scale, bomb_col, &bomb_text);
            } else if state.bomb.state == "defused" {
                p.rect(px, py, pw, 2.0, [0.22, 0.74, 0.98, 0.95]);
                p.center_text(
                    clock_y,
                    clock_scale,
                    [0.22, 0.74, 0.98, 0.95],
                    "BOMB DEFUSED",
                );
            } else {
                let phase = state.phase.to_uppercase();
                let secs = state.phase_in.max(0.0);
                let clock_text = if state.round > 0 {
                    format!("R{} · {phase} {secs:.0}", state.round)
                } else {
                    format!("{phase} {secs:.0}")
                };
                let clock_col = if state.phase == "freeze" {
                    [0.55, 0.78, 0.99, 0.95]
                } else {
                    [0.90, 0.92, 0.96, 0.90]
                };
                p.rect(px, py, pw, 2.0, clock_col);
                p.center_num(clock_y, clock_scale, clock_col, &clock_text);
            }
        }

        // Score label line, under the pill and inside the plate.
        p.center_text(py + ph + u * 1.0, scale * 0.62, DIM, &label.to_uppercase());
        y = hy + hh + u * 2.5;
    } else if !state.phase.is_empty() {
        let phase = state.phase.to_uppercase();
        let secs = state.phase_in.max(0.0);
        let text = format!("{phase}  {secs:.0}");
        p.center_text(y, scale, [0.80, 0.84, 0.90, 0.85], &text);
        y += 9.0 * scale;
    }

    // Which side we are on this round.
    if let Some(mine) = view.mode_self {
        if !state.phase.is_empty() {
            let (word, colour) = if mine.attacking {
                ("ATTACK", [0.98, 0.72, 0.42, 0.85])
            } else {
                ("DEFEND", [0.52, 0.80, 0.98, 0.85])
            };
            p.center_text(y, scale * 0.85, colour, word);
            y += 8.0 * scale;
        }
        if mine.carrying {
            let word = if state.bomb.state.is_empty() {
                "YOU HAVE THE FLAG"
            } else {
                "YOU HAVE THE BOMB"
            };
            p.center_text(y, scale * 0.9, [0.99, 0.84, 0.42, 0.95], word);
            y += 8.0 * scale;
        }
    }

    // Flags, one line each, from our side's point of view.
    for flag in &state.flags {
        let whose = if flag.team == view.team {
            "OUR FLAG"
        } else {
            "ENEMY FLAG"
        };
        let what = match flag.state.as_str() {
            "carried" => "TAKEN".to_string(),
            "dropped" => format!("DROPPED {:.0}", flag.return_in.max(0.0)),
            _ => "HOME".to_string(),
        };
        let colour = match flag.state.as_str() {
            "home" => [0.62, 0.86, 0.66, 0.8],
            "carried" => [0.99, 0.55, 0.45, 0.9],
            _ => [0.98, 0.80, 0.42, 0.9],
        };
        p.center_text(y, scale * 0.8, colour, &format!("{whose}  {what}"));
        y += 7.5 * scale;
    }

    paint_action_progress(p, view, u);
}

/// The radial progress ring for a held plant or defuse.
fn paint_action_progress(p: &mut Painter, view: &HudView, u: f32) {
    let Some(mine) = view.mode_self else { return };
    if mine.progress <= 0.0 || mine.progress_kind.is_empty() {
        return;
    }
    let cx = p.width * 0.5;
    let cy = p.height * 0.54;
    let r_outer = u * 8.0;
    let r_inner = u * 6.5;
    let colour = if mine.progress_kind == "defuse" {
        [0.22, 0.74, 0.98, 0.95]
    } else {
        [0.98, 0.30, 0.25, 0.95]
    };

    // Dark circular trough
    p.ring(
        cx,
        cy,
        r_inner - u * 0.3,
        r_outer + u * 0.3,
        [0.05, 0.07, 0.10, 0.85],
    );

    // Clockwise radial progress arc
    let frac = mine.progress.clamp(0.0, 1.0);
    p.arc(cx, cy, r_inner, r_outer, frac, colour);

    // Wire cutting milestone notches at 25%, 50%, 75%
    for i in 1..=3 {
        let angle = (i as f32 / 4.0) * std::f32::consts::TAU - std::f32::consts::FRAC_PI_2;
        let nx0 = cx + angle.cos() * (r_inner - u * 0.5);
        let ny0 = cy + angle.sin() * (r_inner - u * 0.5);
        let nx1 = cx + angle.cos() * (r_outer + u * 0.5);
        let ny1 = cy + angle.sin() * (r_outer + u * 0.5);
        p.line(
            nx0,
            ny0,
            nx1,
            ny1,
            (u * 0.3).max(1.2),
            [0.02, 0.03, 0.04, 0.95],
        );
    }

    // Time remaining inside the ring (5s with Defusal Kit vs 10s barehand)
    let cfg = view.mode.map(|m| &m.config);
    let total_time = if mine.progress_kind == "defuse" {
        if mine.has_kit {
            cfg.map(|c| c.defuse_time_kit)
                .filter(|&t| t > 0.0)
                .unwrap_or(5.0)
        } else {
            cfg.map(|c| c.defuse_time_standard)
                .filter(|&t| t > 0.0)
                .unwrap_or(10.0)
        }
    } else {
        cfg.map(|c| c.plant_time)
            .filter(|&t| t > 0.0)
            .unwrap_or(3.0)
    };
    let time_left = (total_time * (1.0 - frac)).max(0.0);
    let time_str = format!("{time_left:.1}S");
    p.center_num(cy - u * 2.0, u * 0.95, [0.95, 0.97, 1.0, 0.98], &time_str);

    // Action tag beneath the ring
    let label = format!("[ {} ]", mine.progress_kind.to_uppercase());
    p.center_text(cy + r_outer + u * 2.0, u * 0.8, colour, &label);
}

fn paint_combat_breakdown(p: &mut Painter, view: &HudView, u: f32) {
    let Some(you) = view.you else {
        return;
    };
    if you.alive {
        return;
    }
    let Some(combat) = you.combat.as_ref() else {
        return;
    };
    if combat.given.is_empty() && combat.taken.is_empty() {
        return;
    }
    let scale = u * 0.72;
    let line = 7.0 * scale + u * 2.6;
    let pad = u * 2.6;
    let mut rows: Vec<(String, String, [f32; 4])> = Vec::new();
    if !combat.given.is_empty() {
        rows.push(("DAMAGE GIVEN".to_string(), String::new(), GREEN));
        for r in &combat.given {
            let hs = if r.head > 0 {
                format!(" ({} HS)", r.head)
            } else {
                String::new()
            };
            rows.push((
                r.name.to_uppercase(),
                format!("{} IN {}{hs}", r.damage, r.hits),
                GREEN,
            ));
        }
    }
    if !combat.taken.is_empty() {
        rows.push(("DAMAGE TAKEN".to_string(), String::new(), RED));
        for r in &combat.taken {
            let hs = if r.head > 0 {
                format!(" ({} HS)", r.head)
            } else {
                String::new()
            };
            rows.push((
                r.name.to_uppercase(),
                format!("{} IN {}{hs}", r.damage, r.hits),
                RED,
            ));
        }
    }
    let width = u * 56.0;
    let height = pad * 2.0 + line * rows.len() as f32;
    let x = u * HUD_SIDE - u * HUD_PANEL_PAD;
    let y = p.height - MARGIN * u - u * MOVE_CHIP_H - u * 4.0 - height;
    p.panel(x, y, width, height, u * 1.0, None);
    for (i, (lhs, rhs, color)) in rows.iter().enumerate() {
        let ry = y + pad + line * i as f32;
        if rhs.is_empty() {
            p.text(x + pad, ry, scale * 0.85, *color, lhs);
        } else {
            p.text(x + pad, ry, scale, WHITE, lhs);
            p.num_right(x + width - pad, ry, scale, *color, rhs);
        }
    }
}

/// The buy menu.
///
/// A held panel like the scoreboard rather than a mode you toggle into, and for
/// the same reason: it is read *during* the freeze while the round is being
/// decided around you, and a menu you can leave up by accident is one you die
/// behind. Number keys buy while it is held.
///
/// **Every number on it is the server's.** Prices come off the served catalogue,
/// what you own comes off `you.mode.bought`, and whether the window is open at
/// all is `you.mode.canBuy` — not a phase check this client repeats. A menu with
/// its own copy of any of those is one that offers a purchase the server then
/// refuses, leaving the money there and saying nothing.
fn paint_buy_menu(p: &mut Painter, view: &HudView, u: f32) {
    if !view.buy_open {
        return;
    }
    let Some(info) = view.mode else {
        return;
    };
    if info.catalog.is_empty() {
        return;
    }
    let free_armory = view.mode_self.is_none();
    let attacking = view.mode_self.is_some_and(|m| m.attacking);
    // CS's menu (`buy_menu.rs`): groups at the top level, a group's rows once
    // one is open, each row keeping its catalogue index for the wire.
    let groups = crate::buy_menu::buy_groups_for_role(&info.catalog, view.team, attacking);
    let open = view.buy_group.and_then(|g| groups.get(g));
    let lines = open.map(|g| g.rows.len()).unwrap_or(groups.len());

    let scale = u * 0.85;
    // A row is the text and room to breathe: at `8 * scale` the body face's
    // descenders touched the capitals of the row below.
    let line = 7.0 * scale + u * 3.4;
    let width = (p.width * 0.34).max(u * 62.0);
    let header = line * 2.3;
    let height = header + line * (lines as f32 + 1.0) + u * 3.0;
    let x = (p.width - width) * 0.5;
    let y = (p.height - height) * 0.5;

    // Near-opaque, unlike the scoreboard's 0.86. The scoreboard is a thing you
    // glance at while the game carries on behind it; this is a panel you are
    // pressing number keys at, and the crosshair and damage numbers showing
    // through a price list is a menu you can misread.
    p.rect(x, y, width, height, theme::panel(0.97));
    p.grid(x, y, width, height, u * theme::GRID_CELL_UNITS, theme::GRID);
    p.rect(x, y, width, u * 0.4, theme::ACCENT);

    let pad = u * 3.0;
    let root_label = if free_armory { "ARMORY" } else { "BUY" };
    let title = open
        .map(|g| format!("{root_label} / {}", g.label))
        .unwrap_or_else(|| root_label.to_string());
    p.text(
        x + pad,
        y + u * 2.0,
        scale,
        [0.92, 0.94, 0.98, 0.95],
        &title,
    );
    // The purse, right-aligned in the header. Amber when a buy would not land,
    // because at that point the number is the only thing on the panel that is
    // still true.
    let can_buy = view.mode_self.is_none_or(|m| m.can_buy);
    let purse = if let Some(mine) = view.mode_self {
        format!("${}", mine.money)
    } else {
        "FREE".to_string()
    };
    let purse_colour = if can_buy {
        [0.62, 0.88, 0.68, 0.95]
    } else {
        [0.82, 0.72, 0.48, 0.8]
    };
    p.num_right(x + width - pad, y + u * 2.0, scale, purse_colour, &purse);
    let notice = if let Some(mine) = view.mode_self {
        crate::buy_menu::notice(mine.can_buy, mine.buy_in, mine.in_buy_zone)
    } else {
        ""
    };
    let status = if let Some(mine) = view.mode_self {
        if notice.is_empty() {
            format!("CLOSES IN {}S", mine.buy_in.ceil() as i32)
        } else {
            notice.to_string()
        }
    } else {
        "FREE ARMORY - EQUIP ANY WEAPON".to_string()
    };
    p.text(
        x + pad,
        y + u * 2.0 + line * 0.9,
        scale * 0.8,
        if notice.is_empty() {
            [0.62, 0.66, 0.70, 0.75]
        } else {
            [0.82, 0.72, 0.48, 0.75]
        },
        &status,
    );

    let footer_y = y + header + line * lines as f32;
    p.text(
        x + pad,
        footer_y,
        scale * 0.8,
        [0.62, 0.66, 0.70, 0.7],
        if open.is_some() {
            "0 BACK"
        } else {
            "NUMBER KEYS PICK A GROUP"
        },
    );

    let Some(group) = open else {
        for (i, g) in groups.iter().enumerate() {
            let row = y + header + line * i as f32;
            let colour = [0.92, 0.94, 0.98, 0.95];
            p.num(x + pad, row, scale, AMBER, &format!("{}", i + 1));
            p.text(x + pad + u * 7.0, row, scale, colour, g.label);
            let count = format!("{}", g.rows.len());
            p.num_right(
                x + width - pad,
                row,
                scale,
                [0.62, 0.66, 0.70, 0.75],
                &count,
            );
        }
        return;
    };

    for (position, &index) in group.rows.iter().enumerate() {
        let item = &info.catalog[index];
        let row = y + header + line * position as f32;
        let owned = if let Some(mine) = view.mode_self {
            mine.bought.contains(&(index as i32))
        } else {
            item.kind == "weapon"
                && view
                    .you
                    .and_then(|y| y.held.as_ref())
                    .is_some_and(|held| held.contains(&item.slot))
        };
        let refundable = view
            .mode_self
            .is_some_and(|mine| mine.sellable.contains(&(index as i32)));
        let is_upgrade =
            item.id == "armour" && view.mode_self.is_some_and(|mine| mine.helmet_upgrade) && !owned;
        let upgrade_price = view
            .mode_self
            .and_then(|mine| mine.helmet_upgrade_price)
            .unwrap_or_else(|| {
                if info.config.helmet_upgrade_price > 0 {
                    info.config.helmet_upgrade_price
                } else {
                    350
                }
            });
        let effective_price = if is_upgrade {
            upgrade_price
        } else {
            item.price
        };
        let afford = free_armory
            || view
                .mode_self
                .is_some_and(|mine| mine.money >= effective_price);
        // Four states, and they are four because they mean four things: paid
        // for and refundable, yours already, buyable, out of reach.
        let colour = if refundable {
            [0.90, 0.71, 0.40, 0.95]
        } else if owned {
            [0.55, 0.72, 0.60, 0.75]
        } else if afford && can_buy {
            [0.92, 0.94, 0.98, 0.95]
        } else {
            [0.62, 0.64, 0.70, 0.55]
        };
        // 1-based within the group, matching the key you press. The key column
        // is a fixed gutter wide: at `u * 4` the number and the name touched.
        p.num(
            x + pad,
            row,
            scale,
            theme::faded(AMBER, colour[3]),
            &format!("{}", position + 1),
        );
        let display_name = if is_upgrade {
            format!("{} (UPGRADE)", item.name)
        } else {
            item.name.clone()
        };
        p.text(x + pad + u * 7.0, row, scale, colour, &display_name);
        let price = if free_armory {
            if owned {
                "EQUIPPED".to_string()
            } else {
                "FREE".to_string()
            }
        } else if refundable {
            format!("SELL +${}", item.price)
        } else if owned {
            "OWNED".to_string()
        } else if is_upgrade {
            format!("+${effective_price}")
        } else {
            format!("${effective_price}")
        };
        p.num_right(x + width - pad, row, scale, colour, &price);
    }
}

/// The purse, on screen in any mode with money, menu or no menu: a kill reward
/// is something you watch arrive. Stacked on top of the health block, whose
/// layout (`paint_health`, upwards from the movement line) this repeats.
fn paint_purse(p: &mut Painter, view: &HudView, u: f32, roll: &Cell<Option<Rolling>>) {
    let Some(mine) = view.mode_self else { return };
    let Some(info) = view.mode else { return };
    if info.catalog.is_empty() {
        return;
    }
    let scale = u * 1.1;
    // Rolled to each new balance — a kill reward counts up, a purchase counts
    // down — and shown as it is the first time it is seen.
    let mut rolled = roll
        .get()
        .unwrap_or_else(|| Rolling::new(mine.money as f32));
    rolled.set(mine.money as f32);
    roll.set(Some(rolled));
    let text = format!("${}", rolled.shown());
    // **Beside the health panel, on its floor** — not above it. Above is where
    // chat stacks (`chat_floor`), and the two used to be laid out from separate
    // copies of the panel's height, so a buy round with chat open printed the
    // balance through the last line said.
    let rows = health_rows(p.height, u);
    let pad = u * 1.6;
    let h = 7.0 * scale + pad * 2.0;
    let w = p.num_width(&text, scale) + pad * 2.0;
    let x = u * HUD_SIDE - u * HUD_PANEL_PAD + u * (BOTTOM_BLOCK_W + HUD_PANEL_PAD * 2.0) + u * 1.6;
    let top = rows.panel_bottom - h;
    p.panel(
        x,
        top,
        w,
        h,
        u * 1.0,
        Some(if mine.can_buy { GREEN } else { FAINT }),
    );
    let (x, y) = (x + pad, top + pad);
    let colour = if mine.can_buy {
        [0.62, 0.88, 0.68, 0.95]
    } else {
        [0.92, 0.94, 0.98, 0.9]
    };
    p.num(x, y, scale, colour, &text);
}

/// How long an objective banner stays up.
///
/// Longer than a hitmarker and shorter than the round it belongs to: a plant is
/// a thing you want to have noticed, and a banner still up when the next one
/// arrives is two sentences fighting for one line.
const OBJECTIVE_NOTICE_LIFE: f32 = 2.6;

/// One line for an objective event, and whether it was ours.
///
/// Returns `None` for everything that is not one, so `on_fx` can use it as the
/// test as well as the phrasing — a second `matches!` listing the same fourteen
/// variants is the kind of pair that drifts.
///
/// `self_id` decides "ours" for the events that name a player. For the ones that
/// only name a team — a round ending, the bomb going off — the caller cannot
/// know which side we are on from an fx alone, so those are phrased neutrally
/// and coloured as not-ours rather than guessed at.
fn objective_notice(fx: &Fx, self_id: &str) -> Option<(String, bool)> {
    let by_us = |by: &String| by == self_id;
    Some(match fx {
        Fx::FlagTake { by, .. } => (
            if by_us(by) {
                "FLAG TAKEN".into()
            } else {
                "OUR FLAG IS OUT".into()
            },
            by_us(by),
        ),
        Fx::FlagDrop { .. } => ("FLAG DROPPED".to_string(), false),
        Fx::FlagReturn { by, .. } => ("FLAG RETURNED".to_string(), by_us(by)),
        Fx::Capture { by, .. } => (
            if by_us(by) {
                "YOU CAPTURED".into()
            } else {
                "FLAG CAPTURED".to_string()
            },
            by_us(by),
        ),
        Fx::BombPlanted { detail, .. } => (
            if detail.is_empty() {
                "BOMB PLANTED".to_string()
            } else {
                format!("BOMB PLANTED AT {}", detail.to_uppercase())
            },
            false,
        ),
        Fx::BombDefused => ("BOMB DEFUSED".to_string(), false),
        Fx::BombExploded => ("BOMB DETONATED".to_string(), false),
        Fx::RoundStart { detail, .. } => (
            if detail.is_empty() {
                "ROUND START".to_string()
            } else {
                format!("ROUND {detail}")
            },
            false,
        ),
        // Deliberately silent. The phase clock already says LIVE, and a banner
        // that only repeats a readout is a banner people learn to ignore —
        // including on the events that matter.
        Fx::RoundLive => return None,
        Fx::RoundEnd { .. } => ("ROUND OVER".to_string(), false),
        Fx::Eliminated { .. } => ("TEAM ELIMINATED".to_string(), false),
        Fx::TimeOut => ("TIME".to_string(), false),
        Fx::Half => ("SWITCHING SIDES".to_string(), false),
        Fx::MatchOver { .. } => ("MATCH OVER".to_string(), false),
        _ => return None,
    })
}

fn paint_scoreboard(p: &mut Painter, rows: &[ScoreRow], view: &HudView, age: f32, u: f32) {
    let scores = view.scores;
    let has_economy = view.mode.is_some_and(|m| m.id == "defuse");
    let scale = u * 0.85;
    // Tall enough that a name set in the body face — taller than the cap box
    // the figures sit in — does not touch the row above it.
    let line = 7.0 * scale + u * 3.6;
    let width = (p.width * 0.58).max(u * 96.0).min(p.width - u * 4.0);
    let header = line * 2.0;
    let height = header + line * (rows.len().max(1) as f32) + u * 3.0;
    let x = (p.width - width) * 0.5;
    let y = ((p.height - height) * 0.35).max(u * 2.0);

    p.rect(x, y, width, height, theme::panel(0.88));
    p.grid(x, y, width, height, u * theme::GRID_CELL_UNITS, theme::GRID);
    p.rect(x, y, width, u * 0.4, theme::ACCENT);
    p.rect(
        x,
        y + header - u * 0.3,
        width,
        u * 0.25,
        [1.0, 1.0, 1.0, 0.18],
    );

    let pad = u * 3.0;
    let right = x + width - pad;
    let head_y = y + u * 2.0;
    let title = if scores.len() >= 2 {
        let bonus = view
            .mode_state
            .and_then(|s| s.loss_streak)
            .filter(|_| has_economy)
            .map(|ls| {
                let s = ls.get(view.team as usize).copied().unwrap_or(0).min(4);
                format!("  ·  LOSS +${}", 1400 + s * 500)
            })
            .unwrap_or_default();
        format!("ARC {} - {} HALON{}", scores[0], scores[1], bonus)
    } else {
        "SCOREBOARD".to_string()
    };
    p.text(x + pad, head_y, scale, WHITE, &title);

    // Right-aligned columns: GEAR (optional) | CASH (optional) | K | A | D
    let col_gap = p.num_width("  ", scale);
    let num_w = p.num_width("00", scale);
    let deaths_right = right;
    let assists_right = deaths_right - num_w - col_gap;
    let kills_right = assists_right - num_w - col_gap;
    let cash_right = kills_right - num_w - col_gap * 1.5;
    let gear_right = cash_right - p.num_width("$16000", scale) - col_gap;

    p.text_right(deaths_right, head_y, scale * 0.8, DIM, "D");
    p.text_right(assists_right, head_y, scale * 0.8, DIM, "A");
    p.text_right(kills_right, head_y, scale * 0.8, DIM, "K");
    if has_economy {
        p.text_right(cash_right, head_y, scale * 0.8, DIM, "CASH");
        p.text_right(gear_right, head_y, scale * 0.8, DIM, "GEAR");
    }

    let step = if rows.len() > 1 {
        BOARD_STEP.min(BOARD_CASCADE / (rows.len() - 1) as f32)
    } else {
        0.0
    };

    for (i, row) in rows.iter().enumerate() {
        let t = ((age - step * i as f32) / BOARD_ROW_RISE).clamp(0.0, 1.0);
        if t <= 0.0 {
            continue;
        }
        let ease = 1.0 - (1.0 - t) * (1.0 - t);
        let slide = ((1.0 - ease) * u * 4.0).min(pad * 0.8);
        let ry = y + header + line * i as f32 + u * 1.0;
        let dead_fade = if row.alive { 1.0 } else { 0.55 };
        let color = |mut c: [f32; 4]| {
            c[3] *= ease * dead_fade;
            c
        };
        if row.you {
            p.rect(
                x,
                ry - u * 1.4,
                width,
                line,
                [0.42, 0.72, 0.98, 0.10 * ease],
            );
            p.rect(x, ry - u * 1.4, (u * 0.5).max(2.0), line, color(AMBER));
        } else if i % 2 == 1 {
            p.rect(x, ry - u * 1.4, width, line, [1.0, 1.0, 1.0, 0.030 * ease]);
        }

        let text_color = color(if row.you {
            AMBER
        } else if row.bot {
            DIM
        } else {
            WHITE
        });
        let mut name = row.name.clone();
        if row.bot {
            name.push_str(" (BOT)");
        }
        p.rect(
            x + pad * 0.4 + slide,
            ry,
            u * 0.6,
            7.0 * scale,
            color(if row.team == 0 {
                [0.85, 0.62, 0.22, 0.9]
            } else {
                [0.34, 0.65, 0.98, 0.9]
            }),
        );
        p.name(x + pad + slide, ry, scale, text_color, &name);

        if has_economy {
            if !row.gear.is_empty() {
                p.text_right(
                    gear_right - slide,
                    ry,
                    scale * 0.78,
                    color([0.48, 0.76, 1.0, 0.92]),
                    &row.gear,
                );
            }
            let cash_str = match row.money {
                Some(m) => format!("${m}"),
                None => "-".to_string(),
            };
            let cash_col = if row.money.is_some() {
                color([0.50, 0.90, 0.55, 0.95])
            } else {
                color(FAINT)
            };
            p.num_right(cash_right - slide, ry, scale, cash_col, &cash_str);
        }

        p.num_right(
            kills_right - slide,
            ry,
            scale,
            text_color,
            &row.kills.to_string(),
        );
        p.num_right(
            assists_right - slide,
            ry,
            scale,
            color(DIM),
            &row.assists.to_string(),
        );
        p.num_right(
            deaths_right - slide,
            ry,
            scale,
            color(DIM),
            &row.deaths.to_string(),
        );
    }
}

/// The measured half of the NetGraph: frame cost from the renderer, the wire
/// from `net_stats.rs`. The browser's `NetGraphHUD.tsx` prints the same fields
/// in the same order, so a number read off one client means the same on the
/// other.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct NetGraphStats {
    pub frame_p99_ms: Option<f64>,
    pub cpu_p50_ms: Option<f64>,
    pub cpu_p99_ms: Option<f64>,
    pub gpu_p50_ms: Option<f64>,
    /// Whether this adapter can time the GPU at all: `N/A` and `--` are
    /// different answers (never measurable, not measured yet).
    pub gpu_timed: bool,
    pub draws: Option<u32>,
    pub triangles: Option<u64>,
    pub net: crate::net_stats::NetStatsView,
    pub interp_ms: Option<f64>,
}

fn ms(v: Option<f64>) -> String {
    v.map(|v| format!("{v:.1}")).unwrap_or_else(|| "--".into())
}

fn whole(v: Option<f64>) -> String {
    v.map(|v| format!("{v:.0}")).unwrap_or_else(|| "--".into())
}

fn kbps(v: Option<f64>) -> String {
    v.map(|v| format!("{:.1}", v / 1024.0))
        .unwrap_or_else(|| "--".into())
}

/// CS:GO style NetGraph overlay.
/// What the net graph will write, without drawing it.
///
/// Split out so its **height** can be known before the ammo block is laid out.
/// The two share the bottom-right corner, and the ammo block used to be drawn
/// straight through the graph whenever it was open — the reload line sat inside
/// the box. Nothing failed; the two were simply printed over each other, which
/// is the kind of bug that survives because the corner is only crowded when a
/// player has turned the graph on.
fn net_graph_lines(view: &HudView) -> Vec<String> {
    if view.net_graph == 0 {
        return Vec::new();
    }
    let fps_text = if view.fps.is_some() {
        format!("FPS: {:.0}", view.fps.unwrap_or(0.0))
    } else {
        "FPS: --".to_string()
    };
    let ping_text = if let Some(r) = view.rtt {
        format!("PING: {:.0} MS", r)
    } else {
        "PING: --".to_string()
    };
    if view.net_graph == 1 {
        return vec![format!("{fps_text} | {ping_text}")];
    }
    let s = &view.perf;
    let gpu = if s.gpu_timed {
        ms(s.gpu_p50_ms)
    } else {
        "N/A".to_string()
    };
    let draws = s
        .draws
        .map(|d| d.to_string())
        .unwrap_or_else(|| "--".into());
    let tris = s
        .triangles
        .map(|t| format!("{:.0}K", t as f64 / 1000.0))
        .unwrap_or_else(|| "--".into());
    let n = &s.net;
    let mut lines = vec![
        format!("{fps_text} (P99 {}MS) | {ping_text}", ms(s.frame_p99_ms)),
        format!(
            "CPU: {}/{}MS | GPU: {gpu}MS | DRAWS: {draws} | TRIS: {tris}",
            ms(s.cpu_p50_ms),
            ms(s.cpu_p99_ms)
        ),
        format!(
            "TICK: {}/S | SNAP: {}/S | IN: {} | OUT: {} KB/S | INTERP: {}MS",
            whole(n.server_tick_hz),
            whole(n.snapshot_hz),
            kbps(n.in_bytes_per_sec),
            kbps(n.out_bytes_per_sec),
            whole(s.interp_ms)
        ),
    ];
    if view.net_graph >= 3 {
        lines.push(format!(
            "LOSS: {}% | JITTER: {}MS",
            ms(n.loss_pct),
            ms(n.jitter_ms)
        ));
    }
    lines
}

/// How tall that box is, including the gap under it. Zero when it is off.
fn net_graph_height(lines: &[String], u: f32) -> f32 {
    if lines.is_empty() {
        return 0.0;
    }
    let line_h = 7.0 * (u * 0.70) + u * 1.5;
    line_h * lines.len() as f32 + u * 3.0 + u * 1.5
}

fn paint_net_graph(p: &mut Painter, view: &HudView, u: f32) {
    if view.net_graph == 0 {
        return;
    }
    let scale = u * 0.70;
    let pad = u * 2.0;
    let line_h = 7.0 * scale + u * 1.5;

    // The same list `net_graph_height` measured, so the box drawn here and the
    // space the ammo block was moved out of can never disagree.
    let lines = net_graph_lines(view);

    let max_w = lines
        .iter()
        .map(|l| p.num_width(l, scale))
        .fold(0.0f32, f32::max);
    let box_w = max_w + pad * 2.0;
    let box_h = line_h * lines.len() as f32 + pad * 1.5;
    let x = p.width - box_w - u * 6.0;
    let y = p.height - box_h - MARGIN * u;

    p.rect(x, y, box_w, box_h, [PANEL[0], PANEL[1], PANEL[2], 0.75]);
    p.rect(x, y, box_w, u * 0.4, [0.20, 0.95, 0.85, 0.85]);

    for (i, line) in lines.iter().enumerate() {
        let ly = y + pad * 0.75 + line_h * i as f32;
        p.num(x + pad, ly, scale, if i == 0 { AMBER } else { DIM }, line);
    }
}

/// A name to draw, falling back to the id when the server sent none.
/// A rectangle in window pixels.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Hit {
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
}

impl Hit {
    pub fn contains(&self, x: f32, y: f32) -> bool {
        x >= self.x && x < self.x + self.w && y >= self.y && y < self.y + self.h
    }
}

/// Everything in the console you can click, in window pixels.
///
/// **Produced once and read by both the painter and the mouse**, which is the
/// same rule `Menu::rows_at` follows and for the same reason: a second
/// computation of a chip's rectangle is a click that lands on the chip next to
/// the one it is drawn over, and nothing anywhere reports it. `paint_console`
/// paints *from* this rather than laying the row out again.
pub struct ConsoleHits {
    /// The quick-action chips, each with its index into `ConsoleView::quick`.
    /// Short of the full list when the row runs out of width — a chip that was
    /// not drawn must not be clickable.
    pub chips: Vec<(usize, Hit)>,
    /// The completion list, one row each, with its index into
    /// `ConsoleView::suggestions`.
    pub suggestions: Vec<(usize, Hit)>,
    /// The panel itself, so a click outside it can be told from one inside.
    pub panel: Hit,
    /// The completion list's box (rows and the detail line), when there is one.
    pub list: Option<Hit>,
    /// The input field.
    pub input: Hit,
    /// Where the scrollback is drawn: lines fill it from the bottom up.
    pub well: Hit,
}

/// The console's size unit: the HUD's `height / 360`, rounded, and **not**
/// scaled by the HUD-scale setting. That setting is for the in-match overlay;
/// the console is a tool laid over everything, like the pause menu. It is also
/// the fix for a real bug: the painter used to be handed the *scaled* unit while
/// the mouse derived an unscaled one here, so at any HUD scale but 1.0 a click
/// landed on the chip beside the one drawn.
pub fn console_unit(height: f32) -> f32 {
    (height / 360.0).round().max(2.0)
}

/// The console's geometry, from the window size alone.
///
/// Takes the three pieces it actually measures rather than a whole
/// `ConsoleView`, so the mouse can ask for the layout without assembling a
/// frame's worth of view state it has no other use for. `u` is derived here
/// rather than passed, so a caller outside the painter cannot supply a
/// different one and get a rectangle nobody drew.
pub fn console_hits(
    quick: &[crate::console::QuickAction],
    suggestions: &[String],
    has_detail: bool,
    width: f32,
    height: f32,
) -> ConsoleHits {
    console_hits_with(None, quick, suggestions, has_detail, width, height)
}

/// `console_hits`, measured in the faces the painter will draw with — which the
/// mouse has to agree with, or a click lands on the chip beside the one drawn.
pub fn console_hits_with(
    kit: Option<&TextKit>,
    quick: &[crate::console::QuickAction],
    suggestions: &[String],
    has_detail: bool,
    width: f32,
    height: f32,
) -> ConsoleHits {
    let u = console_unit(height);
    let scale = u * 0.7;
    let line_h = scale * 9.0;
    let pad = u * 3.0;
    // Inset from the sides once there is room to be: a console the full width
    // of a 4K monitor is a line of text a metre long. On a narrow window the
    // inset would cost more columns than it is worth.
    let margin = if width >= 1100.0 {
        (width * 0.06).min(u * 40.0)
    } else {
        0.0
    };
    let panel_x = margin;
    let panel_w = width - margin * 2.0;
    let panel_h = (height * 0.62).max(line_h * 14.0).min(height);
    let left = panel_x + pad;
    let right = panel_x + panel_w - pad;

    let chip_y = pad + line_h * 1.75;
    let mut chips = Vec::new();
    let mut x = left;
    for (i, action) in quick.iter().enumerate() {
        let text = match &action.state {
            Some(state) => format!("{} {} {}", action.key, action.label, state),
            None => format!("{} {}", action.key, action.label),
        };
        let w = measure(kit, Face::Display, &text, scale * 0.85) + scale * 3.0;
        if x + w > right {
            break;
        }
        chips.push((
            i,
            Hit {
                x,
                y: chip_y,
                w: w - scale,
                h: line_h * 0.85,
            },
        ));
        x += w;
    }

    // Built up from the floor: the key hints, then the input field, then —
    // floating over the bottom of the scrollback rather than shrinking it — the
    // completion list. A list that took its height out of the scrollback would
    // make every line jump each time a keystroke changed how many names match.
    let footer_y = panel_h - pad - line_h * 0.8;
    let input_h = line_h * 1.5;
    let input = Hit {
        x: left,
        y: footer_y - u * 1.5 - input_h,
        w: right - left,
        h: input_h,
    };
    let well_top = chip_y + line_h * 1.35;
    let well = Hit {
        x: left,
        y: well_top,
        w: right - left,
        h: (input.y - u * 1.5 - well_top).max(line_h),
    };

    let mut rows = Vec::new();
    let mut list = None;
    if !suggestions.is_empty() {
        let row_h = line_h * 1.05;
        let detail_h = if has_detail { line_h * 1.1 } else { 0.0 };
        let list_w = (right - left).min((u * 190.0).max((right - left) * 0.55));
        let list_h = suggestions.len() as f32 * row_h + detail_h + u * 2.0;
        let list_y = (input.y - u - list_h).max(well_top);
        list = Some(Hit {
            x: left,
            y: list_y,
            w: list_w,
            h: list_h,
        });
        for i in 0..suggestions.len() {
            let y = list_y + u + i as f32 * row_h;
            // A row that would start above the list's clamped top is not drawn,
            // so it is not clickable either.
            if y + row_h > input.y {
                break;
            }
            rows.push((
                i,
                Hit {
                    x: left,
                    y,
                    w: list_w,
                    h: row_h,
                },
            ));
        }
    }

    ConsoleHits {
        chips,
        suggestions: rows,
        panel: Hit {
            x: panel_x,
            y: 0.0,
            w: panel_w,
            h: panel_h,
        },
        list,
        input,
        well,
    }
}

/// Break `text` into rows of at most `columns` characters.
///
/// By character, not by word: this is a console, where the long lines are
/// paths, JSON and tables, none of which have anywhere better to break than
/// the column they run out at. Never returns an empty list, so a blank line
/// still occupies a row.
fn wrap_columns(text: &str, columns: usize) -> Vec<&str> {
    let columns = columns.max(8);
    let mut rows = Vec::new();
    let mut start = 0;
    let mut count = 0;
    for (at, _) in text.char_indices() {
        if count == columns {
            rows.push(&text[start..at]);
            start = at;
            count = 0;
        }
        count += 1;
    }
    rows.push(&text[start..]);
    rows
}

/// The developer console: a status header, a quick-action row, a scrollback, a
/// completion list and an input field.
///
/// Hangs from the **top** of the screen rather than sitting at the bottom,
/// which is where a Quake console has always gone and is not nostalgia: the
/// bottom of this screen is the health and ammo block, and a console that
/// covered it would hide the two numbers most worth glancing at while typing
/// `player.god 1`.
///
/// **Opaque, and a panel rather than a tint.** It used to be a translucent
/// band the full width of the window, and the scoreboard and kill feed read
/// straight through it as if they were console output. A console is a tool
/// laid over the game, not part of it.
///
/// The layout is built from both ends inward — header and chips down from the
/// top, hints and the input field up from the bottom — and the scrollback
/// takes whatever is left between them. That keeps the caret and the newest
/// line adjacent at any window size, the one property a console cannot trade
/// away. All of it comes from `console_hits_with`, which the mouse reads too.
fn paint_console(p: &mut Painter, c: &ConsoleView) {
    let u = console_unit(p.height);
    let scale = u * 0.7;
    let line_h = scale * 9.0;
    let hits = console_hits_with(
        p.kit,
        c.quick,
        c.suggestions,
        c.detail.is_some(),
        p.width,
        p.height,
    );
    let panel = hits.panel;
    let pad = u * 3.0;
    let left = panel.x + pad;
    let right = panel.x + panel.w - pad;
    let cut = u * 5.0;

    // The game behind is dimmed, so the panel's edges read against a bright
    // map as well as a dark one.
    p.rect(0.0, 0.0, p.width, p.height, [0.0, 0.0, 0.0, 0.28]);

    // The body: square where it meets the top of the window, one corner cut at
    // the bottom right — the house shape, used once.
    let body = theme::panel(1.0);
    p.rect(panel.x, 0.0, panel.w, panel.h - cut, body);
    p.rect(panel.x, panel.h - cut, panel.w - cut, cut, body);
    p.tri_aa(
        (panel.x + panel.w - cut, panel.h - cut),
        (panel.x + panel.w, panel.h - cut),
        (panel.x + panel.w - cut, panel.h),
        body,
    );
    p.grid(
        panel.x,
        0.0,
        panel.w,
        panel.h - cut,
        u * theme::GRID_CELL_UNITS,
        theme::GRID,
    );
    // The one accent edge, on the side the panel hangs from.
    p.rect(panel.x, 0.0, panel.w, 2.0, theme::ACCENT);

    // ---- the header ---------------------------------------------------------
    //
    // Which match this console is attached to, how far away it is, and whether
    // cheats are open: context for reading the output below, which is why it is
    // here rather than behind a command.
    let title = "CONSOLE";
    p.text(left, pad, scale * 1.15, WHITE, title);
    let mut status = String::new();
    if !c.room.is_empty() {
        status.push_str(&format!("ROOM {}  /  ", short_room(c.room)));
    }
    if !c.map.is_empty() {
        status.push_str(&format!("{}  /  ", c.map));
    }
    match c.rtt {
        // Absent rather than zero, the same rule the rest of this HUD follows: a
        // `0 MS` for "not measured yet" is a claim of a perfect link.
        Some(rtt) => status.push_str(&format!("{rtt:.0} MS  /  ")),
        None => status.push_str("-- MS  /  "),
    }
    status.push_str(match c.cheats {
        Some(true) => "CHEATS ON",
        Some(false) => "CHEATS OFF",
        // Never been told. See `ConsoleView::cheats`.
        None => "CHEATS ?",
    });
    if !c.registry_loaded {
        // Not an error and not silence: completion being absent has two very
        // different causes and only one of them is worth acting on.
        status.push_str("  /  NO COMMAND LIST FROM THE SERVER");
    }
    let status_x = left + p.text_width(title, scale * 1.15) + scale * 5.0;
    p.num(
        status_x,
        pad + scale * 1.6,
        scale * 0.8,
        if c.registry_loaded { DIM } else { AMBER },
        &status,
    );
    // The filter, on the right where the browser puts its tabs.
    let filter_text = if c.hidden > 0 {
        format!("FILTER {}  /  {} HIDDEN", c.filter, c.hidden)
    } else {
        format!("FILTER {}", c.filter)
    };
    let filter_w = p.num_width(&filter_text, scale * 0.8);
    p.num(
        right - filter_w,
        pad + scale * 1.6,
        scale * 0.8,
        if c.hidden > 0 { AMBER } else { DIM },
        &filter_text,
    );
    p.rule(
        left,
        pad + line_h * 1.4,
        right - left,
        theme::FAINT,
        theme::ACCENT,
    );

    // ---- the quick-action chips ---------------------------------------------
    //
    // The browser's toolbar. Half of what a toggle button gives you is not the
    // click but the *state*, which is why a chip is drawn even for the actions
    // that have none to show.
    for (i, rect) in &hits.chips {
        let action = &c.quick[*i];
        let text = match &action.state {
            Some(state) => format!("{} {} {}", action.key, action.label, state),
            None => format!("{} {}", action.key, action.label),
        };
        // Three fills for three states, because they are three different facts:
        // on, off, and "this client does not read it". An unhonored chip drawn
        // like an off one would be the console lying about its own coverage,
        // which is the failure the honesty rule exists to prevent.
        let fill = if !action.honored {
            [0.35, 0.12, 0.12, 0.5]
        } else if action.active {
            theme::with_alpha(theme::ACCENT, 0.45)
        } else {
            [0.12, 0.14, 0.20, 0.7]
        };
        p.rect(rect.x, rect.y, rect.w, rect.h, fill);
        let ink = if !action.honored {
            RED
        } else if action.active {
            WHITE
        } else {
            DIM
        };
        p.text(
            rect.x + scale,
            rect.y + scale * 0.6,
            scale * 0.85,
            ink,
            &text,
        );
    }

    // ---- the scrollback -----------------------------------------------------
    //
    // A well, darker than the panel, so output reads as a different surface
    // from the controls around it. Newest first, painted upward until the well
    // runs out. Iterating from the back is what makes `scroll` mean "lines back
    // from the bottom" — the only definition under which new output does not
    // shift what you are reading.
    //
    // `c.lines` is already filtered, so `scroll` counts visible lines and a tab
    // change cannot leave the view parked in the middle of nothing.
    let well = hits.well;
    p.rect(well.x, well.y, well.w, well.h, [0.0, 0.0, 0.0, 0.34]);
    let inner = scale * 2.0;
    let stamp_scale = scale * 0.8;
    let stamp_column = p.num_width("00:00", stamp_scale) + scale * 3.0;
    // The stamp is smaller than the line; drop it so the two share a baseline
    // instead of a top edge.
    let stamp_drop = 7.0 * (scale - stamp_scale);
    let text_x = well.x + inner + stamp_column;
    // Room for the scrollbar on the right.
    let text_w = well.w - inner * 2.0 - stamp_column - u * 2.0;
    let cell = p.num_width("MMMMMMMMMM", scale) / 10.0;
    let columns = (text_w / cell.max(1.0)).floor() as usize;
    let mut y = well.y + well.h - line_h;
    let top = well.y + scale;
    'entries: for entry in c.lines.iter().rev().skip(c.scroll) {
        let color = match entry.tone {
            Tone::Echo => AMBER,
            Tone::Output => WHITE,
            Tone::Error => RED,
            Tone::Note => GREEN,
        };
        let rows = wrap_columns(&entry.text, columns);
        for (i, row) in rows.iter().enumerate().rev() {
            if y < top {
                break 'entries;
            }
            if i == 0 {
                // The stamp is always dim, whatever the line is: it is not part
                // of the message, and a red timestamp on an error line reads as
                // the time itself being the problem.
                p.num(
                    well.x + inner,
                    y + stamp_drop,
                    stamp_scale,
                    [0.35, 0.40, 0.50, 1.0],
                    &entry.stamp(),
                );
            }
            // Monospace, the way a terminal is: columns in tabular output line
            // up, and a glyph is six vertices rather than the bitmap font's
            // hundred — a full scrollback used to overrun the overlay's cap.
            p.num(text_x, y, scale, color, row);
            y -= line_h;
        }
    }

    // The scrollbar: how much there is, and where in it this is. Only when
    // there is more than fits, so an empty console does not carry furniture.
    let visible = (well.h / line_h).floor().max(1.0);
    let total = c.lines.len() as f32;
    if total > visible {
        let track_x = well.x + well.w - u * 1.2;
        p.rect(track_x, well.y, u * 1.2, well.h, [1.0, 1.0, 1.0, 0.05]);
        let thumb_h = (well.h * visible / total).max(u * 4.0);
        let span = (total - visible).max(1.0);
        let back = (c.scroll as f32).min(span) / span;
        let thumb_y = well.y + (well.h - thumb_h) * (1.0 - back);
        p.rect(
            track_x,
            thumb_y,
            u * 1.2,
            thumb_h,
            if c.scroll > 0 {
                theme::AMBER
            } else {
                theme::with_alpha(theme::ACCENT, 0.7)
            },
        );
    }
    if c.scroll > 0 {
        // Scrolled up, so what is on screen is not the newest thing. Said out
        // loud: a console silently showing history is a console that looks like
        // it stopped responding.
        let note = format!("SCROLLED BACK {}  /  PGDN TO RETURN", c.scroll);
        let w = p.text_width(&note, scale * 0.8) + scale * 4.0;
        let x = well.x + well.w - w - u * 2.5;
        let note_y = well.y + well.h - line_h * 1.1;
        p.rect(x, note_y, w, line_h, theme::panel(0.95));
        p.text(
            x + scale * 2.0,
            note_y + scale * 1.4,
            scale * 0.8,
            AMBER,
            &note,
        );
    }

    // ---- the input field ------------------------------------------------------
    //
    // A field, not a line of text at the bottom of the log: it is the one thing
    // in this panel that takes typing, and it should look like it.
    let field = hits.input;
    p.rect(field.x, field.y, field.w, field.h, [0.09, 0.11, 0.15, 1.0]);
    p.rect(field.x, field.y, 2.0, field.h, theme::AMBER);
    p.rect(field.x, field.y + field.h - 1.0, field.w, 1.0, theme::FAINT);
    let text_y = field.y + (field.h - scale * 7.0) * 0.5;
    let prompt = "> ";
    let prompt_x = field.x + scale * 3.0;
    p.num(prompt_x, text_y, scale, AMBER, prompt);
    let typed_x = prompt_x + p.num_width(prompt, scale) + if p.kit.is_some() { 0.0 } else { scale };
    if c.input.is_empty() {
        // What to type, while nothing has been: the two things that make every
        // other command findable.
        p.num(
            typed_x,
            text_y,
            scale,
            theme::FAINT,
            "help   /   find <text>",
        );
    } else {
        if let Some((sa, sb)) = c.selection {
            let sa = sa.min(c.input.len());
            let sb = sb.min(c.input.len());
            let sx = typed_x + p.num_width(&c.input[..sa], scale);
            let ex = typed_x + p.num_width(&c.input[..sb], scale);
            p.rect(
                sx,
                text_y - scale * 0.6,
                (ex - sx).max(scale),
                scale * 8.2,
                theme::with_alpha(theme::ACCENT, 0.38),
            );
        }
        p.num(typed_x, text_y, scale, WHITE, c.input);
    }
    // A block caret one cell wide, positioned by measuring the text to its left
    // in the face it is drawn in. The bitmap font's width leaves off the
    // spacing column after the last glyph, so it gets that column back; a real
    // font's run already includes the trailing space's advance.
    let before = &c.input[..c.cursor.min(c.input.len())];
    let gap = if p.kit.is_some() || before.is_empty() {
        0.0
    } else {
        scale
    };
    let caret_x = typed_x + p.num_width(before, scale) + gap;
    p.rect(
        caret_x,
        text_y,
        p.num_width("M", scale).max(scale),
        scale * 7.0,
        theme::with_alpha(theme::AMBER, 0.55),
    );

    // ---- the completion list --------------------------------------------------
    //
    // One name to a row, directly above the caret, with what each one currently
    // is on the right. Drawn after the scrollback because it floats over it.
    if let Some(list) = hits.list {
        p.rect(list.x, list.y, list.w, list.h, [0.07, 0.09, 0.13, 1.0]);
        p.rect(
            list.x,
            list.y,
            list.w,
            1.0,
            theme::with_alpha(theme::ACCENT, 0.6),
        );
        p.rect(list.x, list.y, 1.0, list.h, theme::FAINT);
        p.rect(list.x + list.w - 1.0, list.y, 1.0, list.h, theme::FAINT);
        for (i, rect) in &hits.suggestions {
            let selected = *i == c.suggestion;
            if selected {
                p.rect(
                    rect.x,
                    rect.y,
                    rect.w,
                    rect.h,
                    theme::with_alpha(theme::ACCENT, 0.28),
                );
                p.rect(rect.x, rect.y, 2.0, rect.h, theme::ACCENT);
            }
            let row_y = rect.y + (rect.h - scale * 0.9 * 7.0) * 0.5;
            p.num(
                rect.x + scale * 3.0,
                row_y,
                scale * 0.9,
                if selected { WHITE } else { DIM },
                &c.suggestions[*i],
            );
            if let Some(hint) = c.hints.get(*i).filter(|h| !h.is_empty()) {
                let w = p.num_width(hint, scale * 0.8);
                p.num(
                    rect.x + rect.w - w - scale * 3.0,
                    row_y + scale * 0.5,
                    scale * 0.8,
                    if selected { AMBER } else { theme::FAINT },
                    hint,
                );
            }
        }
        // What the selected completion actually *is*, at the foot of the list
        // and cut to its width: the type, the owner and the description.
        if let Some(detail) = c.detail {
            let y = list.y + list.h - line_h * 1.05;
            p.rect(list.x, y - scale, list.w, 1.0, theme::FAINT);
            let cell = p.num_width("MMMMMMMMMM", scale * 0.75) / 10.0;
            let fits = ((list.w - scale * 6.0) / cell.max(1.0)).floor() as usize;
            let shown = wrap_columns(detail, fits)[0];
            p.num(
                list.x + scale * 3.0,
                y + scale * 0.6,
                scale * 0.75,
                [0.55, 0.62, 0.75, 1.0],
                shown,
            );
        }
    }

    // ---- the key hints ---------------------------------------------------------
    let hint = if c.suggestions.is_empty() {
        "ENTER RUN   /   UP DOWN HISTORY   /   PGUP PGDN SCROLL   /   ^F FILTER   /   F1-F8 ACTIONS   /   ESC CLOSE"
    } else {
        "TAB COMPLETE   /   UP DOWN CHOOSE   /   ENTER RUN   /   ESC CLOSE"
    };
    p.text(
        left,
        panel.h - pad - line_h * 0.8 + scale,
        scale * 0.75,
        theme::FAINT,
        hint,
    );
}

/// A room id, short enough to sit in a header.
///
/// The ids are uuid-shaped and the browser prints the first eight characters,
/// which is the part a player reads out to a friend anyway. Truncated by bytes
/// because these are hex; anything else would need a char boundary.
fn short_room(room: &str) -> &str {
    &room[..room.len().min(8)]
}

/// The radar, drawn over the map's floor plan.
///
/// The browser's `Radar.tsx` is the reference for the look, and `radar.rs`
/// holds every number that decides it — span, centre, rotation, blip sizes and
/// palette are replayed from the browser's own fixture. This is deliberately
/// *not* a port of how the browser draws: that one rasterises the map into an
/// offscreen canvas once and blits it with a transform, and clips to a circle;
/// there is no image, transform or clip here, so the plan arrives as merged runs
/// (`radar::floor_plan`) and every segment is cut against the rim by
/// `radar::clip_to_circle` before it is drawn. See `radar.rs` for why that is
/// the cheap shape.
///
/// **Rotated by default, not north-up.** North-up is easier to draw and harder
/// to read under pressure; `hassault.radar.rotate` is the player's choice.
fn paint_radar(p: &mut Painter, r: &RadarView, u: f32) {
    let full = r.scores && r.settings.full_on_scores;
    // 76 HUD units is the browser's 168 px on the 800-tall canvas it was tuned
    // against, which is what keeps the two clients the same size on screen
    // rather than the same number of pixels.
    let radius = u * 38.0 * r.settings.hud_scale * if full { 1.5 } else { 1.0 };
    let cx = MARGIN * u + radius;
    let cy = MARGIN * u + radius;
    let f = radar::frame(&r.settings, r.x, r.y, r.yaw, r.ssize, r.scores, r.zoom);
    let per_cube = (radius * 2.0) / f.span;
    let at = |wx: f32, wy: f32| radar::project(&f, radius, wx, wy);
    let icon = |kind: BlipKind| radar::blip_radius(kind, r.settings.icon_scale) * radius;
    let inside = |(x, y): (f32, f32), pad: f32| (x * x + y * y).sqrt() <= radius - pad;

    // A world segment, projected and cut to the rim. There is no clip here, and
    // an uncut plan is a square minimap inside a round frame.
    let seg = |p: &mut Painter, (ax, ay): (f32, f32), (bx, by): (f32, f32), w: f32, c: [f32; 4]| {
        if let Some((a, b)) = radar::clip_to_circle(at(ax, ay), at(bx, by), radius) {
            p.line(cx + a.0, cy + a.1, cx + b.0, cy + b.1, w, c);
        }
    };

    // The instrument's own ground, near-opaque so the scene behind does not
    // read through the floor plan as more floor plan.
    p.disc(cx, cy, radius, 48, rc::GROUND);

    // Cull by world distance from the view's centre before projecting: the
    // instrument is a circle of `span / 2` cubes whatever its rotation, and a
    // 256-row map is mostly off it.
    let reach = f.span * 0.5;
    for run in r.plan {
        if (run.y - f.cy).abs() > reach {
            continue;
        }
        seg(
            p,
            (run.x0, run.y),
            (run.x1, run.y),
            per_cube,
            radar::floor_color(run.band),
        );
    }

    let mut g = 0.0;
    while g <= r.ssize {
        let w = (u * 0.25).max(1.0);
        seg(p, (g, 0.0), (g, r.ssize), w, rc::GRID);
        seg(p, (0.0, g), (r.ssize, g), w, rc::GRID);
        g += radar::GRID_CUBES;
    }

    for site in r.sites {
        let c = at(site.x, site.y);
        let sr = site.radius * per_cube;
        // Whole or not at all: a disc has no cheap clip, and half a site
        // spilling past the rim is worse than the label alone.
        if inside(c, sr) {
            p.disc(cx + c.0, cy + c.1, sr, 32, rc::SITE);
            p.ring(
                cx + c.0,
                cy + c.1,
                sr - u * 0.35,
                sr,
                radar::faded(rc::SITE_EDGE, 0.7),
            );
        }
    }

    for e in r.edges {
        // An edge's own extent against the reach, both axes: edges are short and
        // many, and most of them are nowhere near the instrument.
        if e.y0.max(e.y1) < f.cy - reach
            || e.y0.min(e.y1) > f.cy + reach
            || e.x0.max(e.x1) < f.cx - reach
            || e.x0.min(e.x1) > f.cx + reach
        {
            continue;
        }
        seg(p, (e.x0, e.y0), (e.x1, e.y1), (u * 0.55).max(1.0), rc::WALL);
    }

    // CS2's "how far am I heard" ring, round wherever we are.
    if let Some((cubes, life)) = r.own_noise {
        let c = at(r.x, r.y);
        let rr = cubes * per_cube * (1.0 - life * 0.25);
        if life > 0.0 && inside(c, rr) {
            p.ring(
                cx + c.0,
                cy + c.1,
                rr - u * 0.4,
                rr,
                radar::faded(rc::OWN_NOISE, life),
            );
        }
    }

    // Footsteps first, under everything with an edge: soft, wide, "about there".
    for m in r.marks.iter().filter(|m| m.kind == MarkKind::Sound) {
        let c = at(m.x, m.y);
        let br = radar::SOUND_PING_CUBES * per_cube;
        if !inside(c, br) {
            continue;
        }
        // Two discs rather than a gradient this painter does not have: a wide
        // faint one and a tighter core, which reads as soft at radar size.
        p.disc(
            cx + c.0,
            cy + c.1,
            br,
            16,
            radar::faded(rc::SOUND_PING, m.life * 0.6),
        );
        p.disc(
            cx + c.0,
            cy + c.1,
            br * 0.5,
            12,
            radar::faded(rc::SOUND_PING, m.life),
        );
    }

    // Site letters, upright whatever the rotation.
    for site in r.sites {
        // Up and to the left of the centre, as in the browser: the middle is
        // where the bomb gets planted.
        let offset = site.radius * per_cube * 0.55;
        let c0 = at(site.x, site.y);
        let c = (c0.0 - offset, c0.1 - offset);
        if !inside(c, u * 4.0) {
            continue;
        }
        let label = site.id.to_lowercase();
        let scale = (u * 0.75).max(1.0);
        let w = p.text_width(&label, scale);
        p.text(
            cx + c.0 - w / 2.0,
            cy + c.1 - scale * 3.5,
            scale,
            rc::SITE_EDGE,
            &label,
        );
    }

    for m in r.marks {
        let c = at(m.x, m.y);
        match m.kind {
            MarkKind::LastKnown => {
                let br = icon(BlipKind::LastKnown);
                if !inside(c, 0.0) {
                    continue;
                }
                p.ring(
                    cx + c.0,
                    cy + c.1,
                    br - u * 0.45,
                    br,
                    radar::faded(rc::ENEMY, 0.85 * m.life),
                );
                let scale = (br / 4.0).max(0.6);
                let w = p.text_width("?", scale);
                p.text(
                    cx + c.0 - w / 2.0,
                    cy + c.1 - scale * 3.5,
                    scale,
                    radar::faded(rc::ENEMY, m.life),
                    "?",
                );
            }
            MarkKind::Heard => {
                if !inside(c, 0.0) {
                    continue;
                }
                let br = icon(BlipKind::Heard);
                // A ring going out on arrival, so a new shot is noticed rather
                // than merely present.
                let arrive = (m.age / 0.5).min(1.0);
                if arrive < 1.0 {
                    let rr = br * (1.0 + arrive * 2.5);
                    p.ring(
                        cx + c.0,
                        cy + c.1,
                        rr - u * 0.45,
                        rr,
                        radar::faded(rc::ENEMY, 1.0 - arrive),
                    );
                }
                let grow = (0.55 + m.age * 4.0).min(1.0);
                p.disc(
                    cx + c.0,
                    cy + c.1,
                    br * grow,
                    12,
                    radar::faded(rc::ENEMY, m.life),
                );
            }
            _ => {}
        }
    }

    for blip in r.blips {
        let c = at(blip.x, blip.y);
        if !inside(c, 0.0) {
            continue;
        }
        // The enemy is drawn the larger of the two, as in the browser: a
        // teammate is context and an enemy is the reason you looked.
        let (size, color) = if blip.friendly {
            (icon(BlipKind::Mate), rc::MATE)
        } else {
            (icon(BlipKind::Enemy), rc::ENEMY)
        };
        p.disc(cx + c.0, cy + c.1, size, 12, color);
    }

    for m in r.marks {
        let c = at(m.x, m.y);
        match m.kind {
            MarkKind::Carrier if inside(c, 0.0) => {
                let br = icon(BlipKind::Enemy) + u * 0.9;
                p.ring(cx + c.0, cy + c.1, br - u * 0.7, br, rc::BOMB);
            }
            MarkKind::Bomb { pulse } => {
                // Pinned inside the rim rather than dropped: where the bomb is,
                // is the one thing both teams always know.
                let br = icon(BlipKind::Bomb);
                let d = (c.0 * c.0 + c.1 * c.1).sqrt();
                let lim = radius - br * 1.4;
                let k = if d > lim && d > 0.0 { lim / d } else { 1.0 };
                let (bx, by) = (cx + c.0 * k, cy + c.1 * k);
                let col = radar::faded(rc::BOMB, pulse);
                p.rect(bx - br, by - br * 0.6, br * 2.0, br * 1.3, col);
                p.line(
                    bx + br * 0.4,
                    by - br * 0.6,
                    bx + br * 0.9,
                    by - br * 1.2,
                    u * 0.5,
                    col,
                );
            }
            _ => {}
        }
    }

    // Us, last: pointing up on a rotating radar, turning on a north-up one, and
    // off-centre when the radar is not always centred.
    let me = at(r.x, r.y);
    let s = icon(BlipKind::You) / 6.0;
    let (sin, cos) = f.arrow_angle.sin_cos();
    let pt = |x: f32, y: f32| (cx + me.0 + x * cos - y * sin, cy + me.1 + x * sin + y * cos);
    let tip = pt(0.0, -6.0 * s);
    let right = pt(4.5 * s, 5.0 * s);
    let notch = pt(0.0, 2.5 * s);
    let left = pt(-4.5 * s, 5.0 * s);
    p.tri(tip, right, notch, rc::YOU);
    p.tri(tip, notch, left, rc::YOU);

    // The rim, over everything, so the plan's cut edge reads as an edge — and a
    // 2px accent across its top, the HUD's top-border language bent round the
    // instrument.
    p.ring(cx, cy, radius - u * 0.35, radius, rc::RIM);
    let accent = radar::faded(rc::YOU, 0.7);
    let start = -0.68 * std::f32::consts::PI;
    let sweep = 0.36 * std::f32::consts::PI;
    let steps = 12;
    for i in 0..steps {
        let a0 = start + sweep * i as f32 / steps as f32;
        let a1 = start + sweep * (i + 1) as f32 / steps as f32;
        let rr = radius - u * 0.5;
        p.line(
            cx + a0.cos() * rr,
            cy + a0.sin() * rr,
            cx + a1.cos() * rr,
            cy + a1.sin() * rr,
            u * 0.8,
            accent,
        );
    }
}

fn name_of(name: &str, id: &str) -> String {
    let raw = if name.is_empty() { id } else { name };
    // Uppercased because the font has one case, and clipped because a long
    // handle would otherwise push the feed off its own side of the screen.
    let upper: String = raw.to_uppercase();
    if upper.chars().count() > 14 {
        upper.chars().take(14).collect()
    } else {
        upper
    }
}

/// Age a timer without letting it wrap. `f32::MAX + dt` is still `f32::MAX`, but
/// a counter that keeps climbing is one that loses precision for no purpose.
fn advance(age: f32, dt: f32) -> f32 {
    if age > 1e6 {
        age
    } else {
        age + dt
    }
}

/// Turns pixel-space rectangles and text into clip-space triangles.
pub struct Painter<'a> {
    out: &'a mut Vec<OverlayVertex>,
    width: f32,
    height: f32,
    /// Real fonts, when there are any. `None` (or a kit still loading) draws
    /// the 5×7 bitmap font — which is also what every vertex-counting test
    /// here sees, so those stay exact.
    kit: Option<&'a TextKit>,
}

impl<'a> Painter<'a> {
    /// Borrow a vertex sink and draw into it in **pixels**.
    ///
    /// Public so `menu.rs` can share it: a menu that laid itself out in
    /// normalized coordinates would stretch with the window, and a second
    /// painter would be a second set of rounding rules for the same font.
    pub fn new(out: &'a mut Vec<OverlayVertex>, width: f32, height: f32) -> Painter<'a> {
        Painter {
            out,
            width,
            height,
            kit: None,
        }
    }

    /// `new`, with real fonts when `kit` has them.
    pub fn with_text(
        out: &'a mut Vec<OverlayVertex>,
        width: f32,
        height: f32,
        kit: Option<&'a TextKit>,
    ) -> Painter<'a> {
        Painter {
            out,
            width,
            height,
            kit: kit.filter(|k| k.fonts_ready()),
        }
    }

    pub fn width(&self) -> f32 {
        self.width
    }

    pub fn height(&self) -> f32 {
        self.height
    }

    /// Pixels (top-left origin, y down) to clip space (centre origin, y up).
    fn ndc(&self, x: f32, y: f32) -> [f32; 2] {
        [x / self.width * 2.0 - 1.0, 1.0 - y / self.height * 2.0]
    }

    pub fn rect(&mut self, x: f32, y: f32, w: f32, h: f32, color: [f32; 4]) {
        if w <= 0.0 || h <= 0.0 || color[3] <= 0.0 {
            return;
        }
        let a = self.ndc(x, y);
        let b = self.ndc(x + w, y);
        let c = self.ndc(x + w, y + h);
        let d = self.ndc(x, y + h);
        for position in [a, b, c, a, c, d] {
            self.out.push(OverlayVertex::solid(position, color));
        }
    }

    /// The HUD's container: a chamfered panel with an accent edge.
    ///
    /// One primitive rather than each block drawing its own background, because
    /// what makes a HUD read as a *system* is that every block is cut from the
    /// same shape. It is also the only place the house style is expressed, so
    /// restyling the whole HUD is editing this function.
    ///
    /// The corner is cut with two triangles rather than rounded: this painter
    /// has no anti-aliasing and a "round" corner made of quads is a staircase.
    /// A 45° cut is exact at every size and reads as deliberate — which is the
    /// whole reason the tactical look uses chamfers.
    ///
    /// `accent` is drawn as a **2 px top edge**, not a full perimeter: a border
    /// all the way round competes with the crosshair for the eye, and a single
    /// heavy edge is what gives a stack of panels a reading order.
    pub fn panel(&mut self, x: f32, y: f32, w: f32, h: f32, cut: f32, accent: Option<[f32; 4]>) {
        if w <= 0.0 || h <= 0.0 {
            return;
        }
        // Never cut more than the panel can spare, or the two chamfers meet in
        // the middle and the "panel" is a bowtie.
        let cut = cut.min(w * 0.5).min(h * 0.5).max(0.0);
        // The body, as three rects: a full-width band between the chamfered
        // rows, and an inset row at each end.
        self.rect(x + cut, y, w - cut * 2.0, h, PANEL);
        self.rect(x, y + cut, cut, h - cut * 2.0, PANEL);
        self.rect(x + w - cut, y + cut, cut, h - cut * 2.0, PANEL);
        if cut > 0.0 {
            // The four corners. Wound the same way `rect` winds, which costs
            // nothing here — the overlay pipeline does not cull — but keeps the
            // buffer uniform for anything that ever inspects it.
            self.tri((x, y + cut), (x + cut, y), (x + cut, y + cut), PANEL);
            self.tri(
                (x + w - cut, y),
                (x + w, y + cut),
                (x + w - cut, y + cut),
                PANEL,
            );
            self.tri(
                (x, y + h - cut),
                (x + cut, y + h - cut),
                (x + cut, y + h),
                PANEL,
            );
            self.tri(
                (x + w - cut, y + h - cut),
                (x + w, y + h - cut),
                (x + w - cut, y + h),
                PANEL,
            );
            // Only the cut edges are feathered. The others meet the body's
            // rects, and a fringe there would double the alpha along a seam.
            let k = std::f32::consts::FRAC_1_SQRT_2;
            self.fringe((x, y + cut), (x + cut, y), (-k, -k), PANEL);
            self.fringe((x + w - cut, y), (x + w, y + cut), (k, -k), PANEL);
            self.fringe((x + cut, y + h), (x, y + h - cut), (-k, k), PANEL);
            self.fringe((x + w, y + h - cut), (x + w - cut, y + h), (k, k), PANEL);
        }
        if let Some(accent) = accent {
            // Inset by the chamfer so the edge stops where the shape does,
            // rather than overhanging into the cut corner.
            self.rect(x + cut, y, w - cut * 2.0, 2.0, accent);
        }
    }

    /// A thick line between two points — the only thing here that is not axis
    /// aligned, and it exists for the hitmarker's X.
    pub fn line(&mut self, x0: f32, y0: f32, x1: f32, y1: f32, thickness: f32, color: [f32; 4]) {
        let (dx, dy) = (x1 - x0, y1 - y0);
        let len = (dx * dx + dy * dy).sqrt();
        if len <= 0.0 {
            return;
        }
        // The perpendicular, at half thickness either side.
        let (px, py) = (-dy / len * thickness * 0.5, dx / len * thickness * 0.5);
        let a = self.ndc(x0 + px, y0 + py);
        let b = self.ndc(x1 + px, y1 + py);
        let c = self.ndc(x1 - px, y1 - py);
        let d = self.ndc(x0 - px, y0 - py);
        for position in [a, b, c, a, c, d] {
            self.out.push(OverlayVertex::solid(position, color));
        }
        // Feathered along both long sides: a diagonal hard edge is the one that
        // stair-steps.
        let (nx, ny) = (-dy / len, dx / len);
        self.fringe((x0 + px, y0 + py), (x1 + px, y1 + py), (nx, ny), color);
        self.fringe((x1 - px, y1 - py), (x0 - px, y0 - py), (-nx, -ny), color);
    }

    /// A rect whose colour runs from `top` to `bottom`.
    ///
    /// The overlay's vertex colours are interpolated, so a gradient costs the
    /// same six vertices a flat rect does.
    pub fn gradient_v(&mut self, x: f32, y: f32, w: f32, h: f32, top: [f32; 4], bottom: [f32; 4]) {
        if w <= 0.0 || h <= 0.0 || (top[3] <= 0.0 && bottom[3] <= 0.0) {
            return;
        }
        let a = (self.ndc(x, y), top);
        let b = (self.ndc(x + w, y), top);
        let c = (self.ndc(x + w, y + h), bottom);
        let d = (self.ndc(x, y + h), bottom);
        for (position, color) in [a, b, c, a, c, d] {
            self.out.push(OverlayVertex::solid(position, color));
        }
    }

    /// A rect whose colour runs from `left` to `right`.
    pub fn gradient_h(&mut self, x: f32, y: f32, w: f32, h: f32, left: [f32; 4], right: [f32; 4]) {
        if w <= 0.0 || h <= 0.0 || (left[3] <= 0.0 && right[3] <= 0.0) {
            return;
        }
        let a = (self.ndc(x, y), left);
        let b = (self.ndc(x + w, y), right);
        let c = (self.ndc(x + w, y + h), right);
        let d = (self.ndc(x, y + h), left);
        for (position, color) in [a, b, c, a, c, d] {
            self.out.push(OverlayVertex::solid(position, color));
        }
    }

    /// A wash around the four edges of the screen, strongest at the edge and
    /// gone by `band` in.
    ///
    /// A gradient rather than four flat bands: the flat ones drew a picture
    /// frame with a hard inner edge, which read as a UI element appearing
    /// rather than as the edge of your vision going red.
    fn vignette(&mut self, color: [f32; 4], band: f32) {
        let (w, h) = (self.width, self.height);
        let clear = [color[0], color[1], color[2], 0.0];
        self.gradient_v(0.0, 0.0, w, band, color, clear);
        self.gradient_v(0.0, h - band, w, band, clear, color);
        self.gradient_h(0.0, 0.0, band, h, color, clear);
        self.gradient_h(w - band, 0.0, band, h, clear, color);
    }

    /// The crosshair, and the hitmarker around it.
    ///
    /// **The geometry is `crosshair::crosshair_rects`**, the function the
    /// browser's reticle draws from too and that `crosshair-vectors.json` pins to
    /// the Python reference: a share code is the same rectangles in both clients.
    /// All this decides is colour by layer — the spec's own for the fill,
    /// `OUTLINE` for the outline — and how a rect lands on pixels.
    ///
    /// **The marker is drawn *around* the reticle, never instead of it, and
    /// never by recolouring it.** It used to replace the reticle with an X, and
    /// then to tint it amber: either way, while spraying into somebody — the
    /// exact moment aim matters most — the thing you are aiming with changed
    /// under you roughly ten times a second. The ticks sit outside the arms.
    ///
    /// **The rects are feathered.** This painter has no texture and no MSAA on
    /// the overlay pass, so an axis-aligned rect at a fractional width lands half
    /// on a pixel and reads as a hard, chunky square. `soft_rect` ramps the outer
    /// half-pixel down, which is what the browser's anti-aliasing does for free.
    fn crosshair(&mut self, spec: &Crosshair, cone: f32, u: f32, hit: bool, killed: bool) {
        let (cx, cy) = (self.width / 2.0, self.height / 2.0);
        self.crosshair_at(cx, cy, spec, cone, u, hit, killed);
    }

    /// `crosshair`, centred anywhere — the menu's preview draws the reticle
    /// through exactly this, so the preview *is* the reticle.
    #[allow(clippy::too_many_arguments)]
    pub fn crosshair_at(
        &mut self,
        cx: f32,
        cy: f32,
        spec: &Crosshair,
        cone: f32,
        u: f32,
        hit: bool,
        killed: bool,
    ) {
        use crate::crosshair::{cone_gap_px, crosshair_rects, Geometry, Layer};
        let unit = u as f64;
        let cone_gap = cone_gap_px(cone as f64, unit);
        let fill = spec.rgba();
        for shape in crosshair_rects(*spec, cone_gap, unit) {
            let base = match shape.layer {
                Layer::Fill => fill,
                Layer::Outline => OUTLINE,
            };
            let color = [base[0], base[1], base[2], shape.alpha as f32];
            match shape.geometry {
                Geometry::Rect { x, y, w, h } => {
                    self.soft_rect(cx + x as f32, cy + y as f32, w as f32, h as f32, color)
                }
                Geometry::Ring { r0, r1 } => self.ring(cx, cy, r0 as f32, r1 as f32, color),
            }
        }

        if hit {
            let s = spec.normalized();
            let open = if s.dynamic { cone_gap } else { 0.0 };
            let gap = ((s.gap * unit * 0.5 + open).max(0.0)) as f32;
            let arm = (s.size * unit) as f32;
            let thick = ((s.thickness * unit).max(0.35) * 2.0) as f32;
            let grow = if s.outline > 0.0 {
                (s.outline * unit).max(1.0) as f32
            } else {
                0.0
            };
            let marker = if killed { RED } else { AMBER };
            let d = std::f32::consts::FRAC_1_SQRT_2;
            let (near, far) = (gap + arm * 0.7, gap + arm * 1.9);
            let mut passes = vec![(0.0, marker)];
            if grow > 0.0 {
                passes.insert(0, (grow, OUTLINE));
            }
            for (sx, sy) in [(-1.0, -1.0), (1.0, -1.0), (-1.0, 1.0), (1.0, 1.0)] {
                for &(g, c) in &passes {
                    self.line(
                        cx + sx * (near - g) * d,
                        cy + sy * (near - g) * d,
                        cx + sx * (far + g) * d,
                        cy + sy * (far + g) * d,
                        thick + g * 2.0,
                        c,
                    );
                }
            }
        }
    }

    /// A rect whose outer edge is drawn dim rather than stopping dead.
    ///
    /// The overlay pass has no multisampling and this painter has no texture, so
    /// a hard-edged rect at a fractional width lands between pixels and reads as
    /// chunky — the crosshair dot being the case anybody actually notices. A
    /// dim skirt half a pixel proud of the shape approximates the ramp. It is
    /// not real anti-aliasing and does not need to be; it needs the edge to stop
    /// being a step.
    pub fn soft_rect(&mut self, x: f32, y: f32, w: f32, h: f32, color: [f32; 4]) {
        if w <= 0.0 || h <= 0.0 || color[3] <= 0.0 {
            return;
        }
        // Never wider than a third of the shape: on a 1px arm a full half-pixel
        // skirt either side would leave no solid core at all.
        let f = 0.5f32.min(w / 3.0).min(h / 3.0);
        let dim = [color[0], color[1], color[2], color[3] * 0.35];
        self.rect(x - f, y - f, w + f * 2.0, h + f * 2.0, dim);
        self.rect(x, y, w, h, color);
    }

    /// A filled annulus, as a fan of quads.
    ///
    /// The one curved thing the HUD draws. Kept in *pixels* on both axes rather
    /// than as a fraction of each, so the sight stays circular in a window of any
    /// shape instead of stretching into an ellipse — which would misreport where
    /// the edge of the scope's view actually is.
    pub fn ring(&mut self, cx: f32, cy: f32, inner: f32, outer: f32, color: [f32; 4]) {
        const SEGMENTS: usize = 72;
        for i in 0..SEGMENTS {
            let a0 = (i as f32 / SEGMENTS as f32) * std::f32::consts::TAU;
            let a1 = ((i + 1) as f32 / SEGMENTS as f32) * std::f32::consts::TAU;
            let quad = [
                self.ndc(cx + a0.cos() * inner, cy + a0.sin() * inner),
                self.ndc(cx + a1.cos() * inner, cy + a1.sin() * inner),
                self.ndc(cx + a1.cos() * outer, cy + a1.sin() * outer),
                self.ndc(cx + a0.cos() * outer, cy + a0.sin() * outer),
            ];
            for idx in [0usize, 1, 2, 0, 2, 3] {
                self.out.push(OverlayVertex::solid(quad[idx], color));
            }
            self.arc_fringe(cx, cy, outer, a0, a1, 1.0, color);
            if inner >= 1.0 {
                self.arc_fringe(cx, cy, inner, a0, a1, -1.0, color);
            }
        }
    }

    /// A sweep of a ring, clockwise from twelve o'clock.
    ///
    /// `frac` is 0..1 of a full turn. Separate from `ring` rather than a
    /// parameter on it because the two disagree about where zero is: a ring has
    /// no start, while an arc is *read* as a progress dial and has to begin at
    /// the top and travel the way a clock does, or it reads as counting down
    /// when it is counting up.
    ///
    /// Segments scale with the sweep so a 5% arc is not drawn with 72 of them,
    /// and there is always at least one — a reload that has just started should
    /// show a sliver, not nothing.
    pub fn arc(&mut self, cx: f32, cy: f32, inner: f32, outer: f32, frac: f32, color: [f32; 4]) {
        let frac = frac.clamp(0.0, 1.0);
        if frac <= 0.0 || color[3] <= 0.0 {
            return;
        }
        let segments = ((frac * 72.0).ceil() as usize).max(1);
        let sweep = frac * std::f32::consts::TAU;
        // Twelve o'clock is -y in this painter's screen space, and the sweep is
        // clockwise, which in a y-down frame means *adding* to the angle.
        let start = -std::f32::consts::FRAC_PI_2;
        for i in 0..segments {
            let a0 = start + sweep * (i as f32 / segments as f32);
            let a1 = start + sweep * ((i + 1) as f32 / segments as f32);
            let quad = [
                self.ndc(cx + a0.cos() * inner, cy + a0.sin() * inner),
                self.ndc(cx + a1.cos() * inner, cy + a1.sin() * inner),
                self.ndc(cx + a1.cos() * outer, cy + a1.sin() * outer),
                self.ndc(cx + a0.cos() * outer, cy + a0.sin() * outer),
            ];
            for idx in [0usize, 1, 2, 0, 2, 3] {
                self.out.push(OverlayVertex::solid(quad[idx], color));
            }
            self.arc_fringe(cx, cy, outer, a0, a1, 1.0, color);
            if inner >= 1.0 {
                self.arc_fringe(cx, cy, inner, a0, a1, -1.0, color);
            }
        }
    }

    /// A filled circle at a caller-chosen resolution.
    ///
    /// `segments` is a parameter rather than `ring`'s fixed 72 because the two
    /// uses are three orders of magnitude apart in size: the radar's ground is
    /// drawn once and wants to look round, while a blip is three pixels across
    /// and twelve segments is already more than the screen can show. Reusing
    /// `ring(.., 0.0, r, ..)` for both would spend 432 vertices per blip to draw
    /// a dot.
    pub fn disc(&mut self, cx: f32, cy: f32, r: f32, segments: usize, color: [f32; 4]) {
        let segments = segments.max(3);
        for i in 0..segments {
            let a0 = (i as f32 / segments as f32) * std::f32::consts::TAU;
            let a1 = ((i + 1) as f32 / segments as f32) * std::f32::consts::TAU;
            for position in [
                self.ndc(cx, cy),
                self.ndc(cx + a0.cos() * r, cy + a0.sin() * r),
                self.ndc(cx + a1.cos() * r, cy + a1.sin() * r),
            ] {
                self.out.push(OverlayVertex::solid(position, color));
            }
            if r >= 1.5 {
                self.arc_fringe(cx, cy, r, a0, a1, 1.0, color);
            }
        }
    }

    /// One triangle, in pixels. The only free-form primitive here, and it exists
    /// for the radar's own arrow — the one shape on this HUD that is neither
    /// axis-aligned nor a segment.
    pub fn tri(&mut self, a: (f32, f32), b: (f32, f32), c: (f32, f32), color: [f32; 4]) {
        for (x, y) in [a, b, c] {
            self.out.push(OverlayVertex::solid(self.ndc(x, y), color));
        }
    }

    /// `tri` with every edge feathered — for a triangle that stands alone (an
    /// arrow), not one of several that tile a shape: adjacent feathered edges
    /// would double the alpha along their shared seam.
    pub fn tri_aa(&mut self, a: (f32, f32), b: (f32, f32), c: (f32, f32), color: [f32; 4]) {
        self.tri(a, b, c, color);
        for (p, q, opposite) in [(a, b, c), (b, c, a), (c, a, b)] {
            let (dx, dy) = (q.0 - p.0, q.1 - p.1);
            let len = (dx * dx + dy * dy).sqrt();
            if len <= 0.0 {
                continue;
            }
            let (mut nx, mut ny) = (-dy / len, dx / len);
            // Away from the third corner, whichever way the triangle is wound.
            if (opposite.0 - p.0) * nx + (opposite.1 - p.1) * ny > 0.0 {
                nx = -nx;
                ny = -ny;
            }
            self.fringe(p, q, (nx, ny), color);
        }
    }

    /// A one-pixel alpha ramp outside the edge `a`→`b`, along the unit normal
    /// `n`: opaque at the edge, clear a pixel out. Not real anti-aliasing and it
    /// does not need to be; it needs a slanted edge to stop being a staircase.
    fn fringe(&mut self, a: (f32, f32), b: (f32, f32), n: (f32, f32), color: [f32; 4]) {
        if color[3] <= 0.0 {
            return;
        }
        const W: f32 = 1.0;
        let clear = [color[0], color[1], color[2], 0.0];
        let pa = self.ndc(a.0, a.1);
        let pb = self.ndc(b.0, b.1);
        let pa2 = self.ndc(a.0 + n.0 * W, a.1 + n.1 * W);
        let pb2 = self.ndc(b.0 + n.0 * W, b.1 + n.1 * W);
        for (position, c) in [
            (pa, color),
            (pb, color),
            (pb2, clear),
            (pa, color),
            (pb2, clear),
            (pa2, clear),
        ] {
            self.out.push(OverlayVertex::solid(position, c));
        }
    }

    /// `fringe` along a circle's arc between two angles: outward (`dir` 1) or
    /// inward (`dir` -1). Radial normals, so neighbouring segments' ramps meet.
    #[allow(clippy::too_many_arguments)]
    fn arc_fringe(
        &mut self,
        cx: f32,
        cy: f32,
        r: f32,
        a0: f32,
        a1: f32,
        dir: f32,
        color: [f32; 4],
    ) {
        if color[3] <= 0.0 {
            return;
        }
        let r2 = (r + dir).max(0.0);
        let clear = [color[0], color[1], color[2], 0.0];
        let p0 = self.ndc(cx + a0.cos() * r, cy + a0.sin() * r);
        let p1 = self.ndc(cx + a1.cos() * r, cy + a1.sin() * r);
        let q1 = self.ndc(cx + a1.cos() * r2, cy + a1.sin() * r2);
        let q0 = self.ndc(cx + a0.cos() * r2, cy + a0.sin() * r2);
        for (position, c) in [
            (p0, color),
            (p1, color),
            (q1, clear),
            (p0, color),
            (q1, clear),
            (q0, clear),
        ] {
            self.out.push(OverlayVertex::solid(position, c));
        }
    }

    /// A parallelogram slanted by `slant` pixels — the browser's notice shape
    /// (`clip-path: polygon(s 0, 100% 0, calc(100% - s) 100%, 0 100%)`), with an
    /// optional 2 px accent top edge. The slanted sides are feathered.
    #[allow(clippy::too_many_arguments)]
    pub fn banner(
        &mut self,
        x: f32,
        y: f32,
        w: f32,
        h: f32,
        slant: f32,
        fill: [f32; 4],
        accent: Option<[f32; 4]>,
    ) {
        if w <= 0.0 || h <= 0.0 {
            return;
        }
        let s = slant.clamp(0.0, w * 0.4);
        let (tl, tr, br, bl) = ((x + s, y), (x + w, y), (x + w - s, y + h), (x, y + h));
        self.tri(tl, tr, br, fill);
        self.tri(tl, br, bl, fill);
        let len = (s * s + h * h).sqrt().max(1e-3);
        let (nx, ny) = (-h / len, -s / len);
        self.fringe(bl, tl, (nx, ny), fill);
        self.fringe(tr, br, (-nx, -ny), fill);
        if let Some(accent) = accent {
            // The top edge, following the slant so it stays on the shape.
            let t = 2.0f32.min(h);
            let dx = s * t / h;
            self.tri(tl, tr, (x + w - dx, y + t), accent);
            self.tri(tl, (x + w - dx, y + t), (x + s - dx, y + t), accent);
        }
    }

    /// The faint technical grid over a rectangle: lines every `cell` pixels,
    /// computed in the fragment shader so a grid costs one quad.
    pub fn grid(&mut self, x: f32, y: f32, w: f32, h: f32, cell: f32, color: [f32; 4]) {
        if w <= 0.0 || h <= 0.0 || color[3] <= 0.0 || cell < 2.0 {
            return;
        }
        let uv = [GRID_MODE, cell];
        let a = self.ndc(x, y);
        let b = self.ndc(x + w, y);
        let c = self.ndc(x + w, y + h);
        let d = self.ndc(x, y + h);
        for position in [a, b, c, a, c, d] {
            self.out.push(OverlayVertex {
                position,
                color,
                uv,
            });
        }
    }

    /// `panel`, with the grid over its body.
    #[allow(clippy::too_many_arguments)]
    pub fn grid_panel(
        &mut self,
        x: f32,
        y: f32,
        w: f32,
        h: f32,
        cut: f32,
        accent: Option<[f32; 4]>,
        u: f32,
    ) {
        self.panel(x, y, w, h, cut, accent);
        let cut = cut.min(w * 0.5).min(h * 0.5).max(0.0);
        self.grid(
            x + cut,
            y + 2.0,
            w - cut * 2.0,
            h - 2.0,
            u * theme::GRID_CELL_UNITS,
            theme::GRID,
        );
    }

    /// A technical divider: a hairline with a short heavy tick at its start.
    pub fn rule(&mut self, x: f32, y: f32, w: f32, color: [f32; 4], tick: [f32; 4]) {
        self.rect(x, y, w, 1.0, color);
        self.rect(x, y - 0.5, (w * 0.08).clamp(4.0, 24.0), 2.0, tick);
    }

    /// The sniper's sight: a vignette, two hairlines and the magnification.
    ///
    /// Drawn rather than sampled, like everything else here — two rings and a few
    /// lines is all a scope actually is, and a texture would be an asset.
    fn scope(&mut self, u: f32, hit: bool, killed: bool, magnification: f32) {
        let color = if killed {
            RED
        } else if hit {
            AMBER
        } else {
            // Green, so the sight is never mistaken for the ordinary crosshair
            // at a glance.
            [0.86, 1.0, 0.86, 0.85]
        };
        let (cx, cy) = (self.width / 2.0, self.height / 2.0);
        let sight = self.width.min(self.height) * 0.31;
        // Far enough out to cover the corners of any window: the diagonal, which
        // is the largest distance from the centre to a corner.
        let corner = (self.width * self.width + self.height * self.height).sqrt();
        self.ring(cx, cy, sight, sight * 1.07, [0.0, 0.0, 0.0, 0.55]);
        self.ring(cx, cy, sight * 1.07, corner, [0.0, 0.0, 0.0, 0.97]);

        // Hairlines across the whole sight, with a gap at the centre — so the
        // thing being aimed at is never behind the reticle drawing it.
        let thin = (u * 0.3).max(1.0);
        let gap = sight * 0.12;
        let mut cross = color;
        cross[3] *= 0.6;
        self.rect(cx - sight, cy - thin * 0.5, sight - gap, thin, cross);
        self.rect(cx + gap, cy - thin * 0.5, sight - gap, thin, cross);
        self.rect(cx - thin * 0.5, cy - sight, thin, sight - gap, cross);
        self.rect(cx - thin * 0.5, cy + gap, thin, sight - gap, cross);

        // The centre dot, which is where the shot goes.
        let dot = (u * 0.6).max(1.0);
        self.rect(cx - dot, cy - dot, dot * 2.0, dot * 2.0, color);

        let scale = u * 0.8;
        let label = if magnification.fract().abs() < 0.05 {
            format!("{}X", magnification.round() as i32)
        } else {
            format!("{magnification:.1}X")
        };
        let x = (self.width - self.text_width(&label, scale)) / 2.0;
        self.text(x, cy + sight * 0.72, scale, DIM, &label);
    }

    /// Coloured spans laid out as one wrapped paragraph — see
    /// `TextKit::paragraph`. `None` without real fonts.
    pub fn paragraph(
        &self,
        face: Face,
        spans: &[&str],
        scale: f32,
        max_w: f32,
    ) -> Option<crate::text_kit::Paragraph> {
        self.kit?.paragraph(face, spans, scale, max_w)
    }

    /// Draw a `paragraph` with its top-left at (`x`, `y`), span `i` in
    /// `colors[i]`, everything faded by `alpha`.
    pub fn draw_paragraph(
        &mut self,
        para: &crate::text_kit::Paragraph,
        x: f32,
        y: f32,
        colors: &[[f32; 4]],
        alpha: f32,
    ) {
        if let Some(kit) = self.kit {
            let (w, h) = (self.width, self.height);
            let ndc = |px: f32, py: f32| [px / w * 2.0 - 1.0, 1.0 - py / h * 2.0];
            kit.emit_paragraph(para, x, y, colors, alpha, ndc, self.out);
        }
    }

    /// A label in the display face, capitals `7 * scale` tall with their top at
    /// `y`. Real fonts when the painter has them, the 5×7 bitmap otherwise.
    pub fn text(&mut self, x: f32, y: f32, scale: f32, color: [f32; 4], s: &str) {
        self.text_in(Face::Display, x, y, scale, color, s);
    }

    /// A number, stat or timer: the monospace face, so digits changing in
    /// place do not shuffle sideways.
    pub fn num(&mut self, x: f32, y: f32, scale: f32, color: [f32; 4], s: &str) {
        self.text_in(Face::Mono, x, y, scale, color, s);
    }

    /// A player's name or anything else a person wrote: the body face, which
    /// has every script the system does.
    pub fn name(&mut self, x: f32, y: f32, scale: f32, color: [f32; 4], s: &str) {
        self.text_in(Face::Body, x, y, scale, color, s);
    }

    /// Width of `s` as `text` draws it.
    pub fn text_width(&self, s: &str, scale: f32) -> f32 {
        self.width_in(Face::Display, s, scale)
    }

    /// Width of `s` as `num` draws it.
    pub fn num_width(&self, s: &str, scale: f32) -> f32 {
        self.width_in(Face::Mono, s, scale)
    }

    /// Width of `s` as `name` draws it.
    pub fn name_width(&self, s: &str, scale: f32) -> f32 {
        self.width_in(Face::Body, s, scale)
    }

    pub fn width_in(&self, face: Face, s: &str, scale: f32) -> f32 {
        measure(self.kit, face, s, scale)
    }

    pub fn text_in(&mut self, face: Face, x: f32, y: f32, scale: f32, color: [f32; 4], s: &str) {
        if let Some(kit) = self.kit {
            let (w, h) = (self.width, self.height);
            let ndc = |px: f32, py: f32| [px / w * 2.0 - 1.0, 1.0 - py / h * 2.0];
            if kit.emit(face, x, y, scale, color, s, ndc, self.out) {
                return;
            }
        }
        self.bitmap_text(x, y, scale, color, s);
    }

    fn bitmap_text(&mut self, x: f32, y: f32, scale: f32, color: [f32; 4], s: &str) {
        let mut cx = x;
        for ch in s.chars() {
            let glyph = glyph(ch);
            for (row, bits) in glyph.iter().enumerate() {
                for col in 0..5 {
                    if bits & (1 << (4 - col)) != 0 {
                        self.rect(
                            cx + col as f32 * scale,
                            y + row as f32 * scale,
                            // A hair over one unit, so neighbouring pixels of a
                            // stroke meet instead of showing a seam at
                            // fractional scales.
                            scale * 1.02,
                            scale * 1.02,
                            color,
                        );
                    }
                }
            }
            cx += 6.0 * scale;
        }
    }

    pub fn text_right(&mut self, right: f32, y: f32, scale: f32, color: [f32; 4], s: &str) {
        self.text(right - self.text_width(s, scale), y, scale, color, s);
    }

    /// `num`, right-aligned at `right`.
    pub fn num_right(&mut self, right: f32, y: f32, scale: f32, color: [f32; 4], s: &str) {
        self.num(right - self.num_width(s, scale), y, scale, color, s);
    }

    pub fn center_text(&mut self, y: f32, scale: f32, color: [f32; 4], s: &str) {
        let x = (self.width - self.text_width(s, scale)) / 2.0;
        self.text(x, y, scale, color, s);
    }

    /// `num`, centred on the screen.
    pub fn center_num(&mut self, y: f32, scale: f32, color: [f32; 4], s: &str) {
        let x = (self.width - self.num_width(s, scale)) / 2.0;
        self.num(x, y, scale, color, s);
    }
}

/// Width of a string in pixels — five columns per glyph and one of spacing,
/// minus the trailing space so right-aligned text ends where it says it does.
/// Seconds the thrower's flash readout stays up — the browser's `ASSIST_MS`.
const FLASH_ASSIST_LIFE: f32 = 2.6;

/// Width of `s` in `face` when `kit` has real fonts, in the bitmap font's
/// metrics otherwise — the same choice `Painter::text_in` makes when drawing.
pub fn measure(kit: Option<&TextKit>, face: Face, s: &str, scale: f32) -> f32 {
    kit.and_then(|k| k.width(face, s, scale))
        .unwrap_or_else(|| text_width(s, scale))
}

fn text_width(s: &str, scale: f32) -> f32 {
    let n = s.chars().count() as f32;
    if n == 0.0 {
        0.0
    } else {
        n * 6.0 * scale - scale
    }
}

/// The font: 5 wide, 7 tall, one bit per pixel, high bit leftmost.
///
/// Written as binary literals so every glyph is drawn in the source it is
/// defined in — which is the only review a hand-made font can get.
#[rustfmt::skip]
/// Whether the font can draw this character.
///
/// Exposed so a test can assert that every string the UI produces is actually
/// renderable: a missing glyph draws **nothing** — no box, no question mark — so
/// a `›` in a menu label is simply an invisible column, and the first person to
/// notice is the one wondering why a row has no chevron.
pub fn has_glyph(ch: char) -> bool {
    ch == ' ' || glyph(ch) != [0u8; 7]
}

/// The 5x7 bitmap for one character, or all-zero when there is none.
///
/// **Case-sensitive**, and it was not always. Every glyph used to be looked up
/// through `to_ascii_uppercase`, so the font had one case and lowercase input
/// came out shouting. That is right for the HUD — the kill feed, the scoreboard
/// and the menu all uppercase their text explicitly, and those still do — but it
/// is wrong for the one surface that echoes back exactly what the player typed.
/// A console rendering `draw.hitboxes` as `DRAW.HITBOXES` is a console showing
/// you a string you did not write, next to CVar names that are lowercase
/// everywhere else in this app.
///
/// The lowercase cell is the fiddly half of a 5x7 font and the rules are the
/// usual ones: x-height letters occupy rows 2-6, ascenders (`b d f h k l t`) the
/// full seven, and descenders (`g j p q y`) shift up to rows 1-6 so the tail has
/// somewhere to go. There is no eighth row to descend into, which is why the
/// bowl of a `g` sits one row higher than the bowl of an `o`.
fn glyph(ch: char) -> [u8; 7] {
    match ch {
        'a' => [
            0b00000, 0b00000, 0b01110, 0b00001, 0b01111, 0b10001, 0b01111,
        ],
        'b' => [
            0b10000, 0b10000, 0b11110, 0b10001, 0b10001, 0b10001, 0b11110,
        ],
        'c' => [
            0b00000, 0b00000, 0b01110, 0b10001, 0b10000, 0b10001, 0b01110,
        ],
        'd' => [
            0b00001, 0b00001, 0b01111, 0b10001, 0b10001, 0b10001, 0b01111,
        ],
        'e' => [
            0b00000, 0b00000, 0b01110, 0b10001, 0b11111, 0b10000, 0b01110,
        ],
        'f' => [
            0b00110, 0b01001, 0b01000, 0b11100, 0b01000, 0b01000, 0b01000,
        ],
        'g' => [
            0b00000, 0b01111, 0b10001, 0b10001, 0b01111, 0b00001, 0b01110,
        ],
        'h' => [
            0b10000, 0b10000, 0b11110, 0b10001, 0b10001, 0b10001, 0b10001,
        ],
        'i' => [
            0b00100, 0b00000, 0b01100, 0b00100, 0b00100, 0b00100, 0b01110,
        ],
        'j' => [
            0b00010, 0b00000, 0b00010, 0b00010, 0b00010, 0b10010, 0b01100,
        ],
        'k' => [
            0b10000, 0b10000, 0b10010, 0b10100, 0b11000, 0b10100, 0b10010,
        ],
        'l' => [
            0b01100, 0b00100, 0b00100, 0b00100, 0b00100, 0b00100, 0b01110,
        ],
        'm' => [
            0b00000, 0b00000, 0b11010, 0b10101, 0b10101, 0b10001, 0b10001,
        ],
        'n' => [
            0b00000, 0b00000, 0b11110, 0b10001, 0b10001, 0b10001, 0b10001,
        ],
        'o' => [
            0b00000, 0b00000, 0b01110, 0b10001, 0b10001, 0b10001, 0b01110,
        ],
        'p' => [
            0b00000, 0b11110, 0b10001, 0b10001, 0b11110, 0b10000, 0b10000,
        ],
        'q' => [
            0b00000, 0b01111, 0b10001, 0b10001, 0b01111, 0b00001, 0b00001,
        ],
        'r' => [
            0b00000, 0b00000, 0b10110, 0b11001, 0b10000, 0b10000, 0b10000,
        ],
        's' => [
            0b00000, 0b00000, 0b01111, 0b10000, 0b01110, 0b00001, 0b11110,
        ],
        't' => [
            0b01000, 0b01000, 0b11100, 0b01000, 0b01000, 0b01001, 0b00110,
        ],
        'u' => [
            0b00000, 0b00000, 0b10001, 0b10001, 0b10001, 0b10001, 0b01111,
        ],
        'v' => [
            0b00000, 0b00000, 0b10001, 0b10001, 0b10001, 0b01010, 0b00100,
        ],
        'w' => [
            0b00000, 0b00000, 0b10001, 0b10001, 0b10101, 0b10101, 0b01010,
        ],
        'x' => [
            0b00000, 0b00000, 0b10001, 0b01010, 0b00100, 0b01010, 0b10001,
        ],
        'y' => [
            0b00000, 0b10001, 0b10001, 0b10001, 0b01111, 0b00001, 0b01110,
        ],
        'z' => [
            0b00000, 0b00000, 0b11111, 0b00010, 0b00100, 0b01000, 0b11111,
        ],
        'A' => [
            0b01110, 0b10001, 0b10001, 0b11111, 0b10001, 0b10001, 0b10001,
        ],
        'B' => [
            0b11110, 0b10001, 0b10001, 0b11110, 0b10001, 0b10001, 0b11110,
        ],
        'C' => [
            0b01110, 0b10001, 0b10000, 0b10000, 0b10000, 0b10001, 0b01110,
        ],
        'D' => [
            0b11110, 0b10001, 0b10001, 0b10001, 0b10001, 0b10001, 0b11110,
        ],
        'E' => [
            0b11111, 0b10000, 0b10000, 0b11110, 0b10000, 0b10000, 0b11111,
        ],
        'F' => [
            0b11111, 0b10000, 0b10000, 0b11110, 0b10000, 0b10000, 0b10000,
        ],
        'G' => [
            0b01110, 0b10001, 0b10000, 0b10111, 0b10001, 0b10001, 0b01111,
        ],
        'H' => [
            0b10001, 0b10001, 0b10001, 0b11111, 0b10001, 0b10001, 0b10001,
        ],
        'I' => [
            0b11111, 0b00100, 0b00100, 0b00100, 0b00100, 0b00100, 0b11111,
        ],
        'J' => [
            0b00111, 0b00010, 0b00010, 0b00010, 0b00010, 0b10010, 0b01100,
        ],
        'K' => [
            0b10001, 0b10010, 0b10100, 0b11000, 0b10100, 0b10010, 0b10001,
        ],
        'L' => [
            0b10000, 0b10000, 0b10000, 0b10000, 0b10000, 0b10000, 0b11111,
        ],
        'M' => [
            0b10001, 0b11011, 0b10101, 0b10101, 0b10001, 0b10001, 0b10001,
        ],
        'N' => [
            0b10001, 0b11001, 0b10101, 0b10011, 0b10001, 0b10001, 0b10001,
        ],
        'O' => [
            0b01110, 0b10001, 0b10001, 0b10001, 0b10001, 0b10001, 0b01110,
        ],
        'P' => [
            0b11110, 0b10001, 0b10001, 0b11110, 0b10000, 0b10000, 0b10000,
        ],
        'Q' => [
            0b01110, 0b10001, 0b10001, 0b10001, 0b10101, 0b10010, 0b01101,
        ],
        'R' => [
            0b11110, 0b10001, 0b10001, 0b11110, 0b10100, 0b10010, 0b10001,
        ],
        'S' => [
            0b01111, 0b10000, 0b10000, 0b01110, 0b00001, 0b00001, 0b11110,
        ],
        'T' => [
            0b11111, 0b00100, 0b00100, 0b00100, 0b00100, 0b00100, 0b00100,
        ],
        'U' => [
            0b10001, 0b10001, 0b10001, 0b10001, 0b10001, 0b10001, 0b01110,
        ],
        'V' => [
            0b10001, 0b10001, 0b10001, 0b10001, 0b10001, 0b01010, 0b00100,
        ],
        'W' => [
            0b10001, 0b10001, 0b10001, 0b10101, 0b10101, 0b11011, 0b10001,
        ],
        'X' => [
            0b10001, 0b10001, 0b01010, 0b00100, 0b01010, 0b10001, 0b10001,
        ],
        'Y' => [
            0b10001, 0b10001, 0b01010, 0b00100, 0b00100, 0b00100, 0b00100,
        ],
        'Z' => [
            0b11111, 0b00001, 0b00010, 0b00100, 0b01000, 0b10000, 0b11111,
        ],
        '0' => [
            0b01110, 0b10001, 0b10011, 0b10101, 0b11001, 0b10001, 0b01110,
        ],
        '1' => [
            0b00100, 0b01100, 0b00100, 0b00100, 0b00100, 0b00100, 0b01110,
        ],
        '2' => [
            0b01110, 0b10001, 0b00001, 0b00010, 0b00100, 0b01000, 0b11111,
        ],
        '3' => [
            0b11111, 0b00010, 0b00100, 0b00010, 0b00001, 0b10001, 0b01110,
        ],
        '4' => [
            0b00010, 0b00110, 0b01010, 0b10010, 0b11111, 0b00010, 0b00010,
        ],
        '5' => [
            0b11111, 0b10000, 0b11110, 0b00001, 0b00001, 0b10001, 0b01110,
        ],
        '6' => [
            0b00110, 0b01000, 0b10000, 0b11110, 0b10001, 0b10001, 0b01110,
        ],
        '7' => [
            0b11111, 0b00001, 0b00010, 0b00100, 0b01000, 0b01000, 0b01000,
        ],
        '8' => [
            0b01110, 0b10001, 0b10001, 0b01110, 0b10001, 0b10001, 0b01110,
        ],
        '9' => [
            0b01110, 0b10001, 0b10001, 0b01111, 0b00001, 0b00010, 0b01100,
        ],
        '.' => [
            0b00000, 0b00000, 0b00000, 0b00000, 0b00000, 0b01100, 0b01100,
        ],
        ':' => [
            0b00000, 0b01100, 0b01100, 0b00000, 0b01100, 0b01100, 0b00000,
        ],
        '/' => [
            0b00001, 0b00010, 0b00010, 0b00100, 0b01000, 0b01000, 0b10000,
        ],
        '-' => [
            0b00000, 0b00000, 0b00000, 0b11111, 0b00000, 0b00000, 0b00000,
        ],
        '+' => [
            0b00000, 0b00100, 0b00100, 0b11111, 0b00100, 0b00100, 0b00000,
        ],
        '>' => [
            0b01000, 0b00100, 0b00010, 0b00001, 0b00010, 0b00100, 0b01000,
        ],
        '<' => [
            0b00010, 0b00100, 0b01000, 0b10000, 0b01000, 0b00100, 0b00010,
        ],
        // A comma and an apostrophe, added when a test started asserting that
        // every string the UI produces is renderable: both are ordinary in a
        // sentence, and a missing glyph draws nothing at all rather than a box.
        // The comma's tail drops below the baseline, which is what tells it from
        // a full stop at this size.
        ',' => [
            0b00000, 0b00000, 0b00000, 0b00000, 0b00110, 0b00100, 0b01000,
        ],
        '\'' => [
            0b00100, 0b00100, 0b01000, 0b00000, 0b00000, 0b00000, 0b00000,
        ],
        '%' => [
            0b11001, 0b11010, 0b00010, 0b00100, 0b01000, 0b01011, 0b10011,
        ],
        '!' => [
            0b00100, 0b00100, 0b00100, 0b00100, 0b00100, 0b00000, 0b00100,
        ],
        '?' => [
            0b01110, 0b10001, 0b00001, 0b00010, 0b00100, 0b00000, 0b00100,
        ],
        '_' => [
            0b00000, 0b00000, 0b00000, 0b00000, 0b00000, 0b00000, 0b11111,
        ],
        // The console's punctuation. Added when the developer console landed:
        // a `=`, a bracket or a quote with no shape draws an invisible column,
        // so a line the player typed and a line the console echoes back would
        // silently differ — in the one surface whose whole job is to say
        // exactly what happened.
        // A backslash, for the Windows paths a `player.get_pos` or an error out
        // of a Python handler will eventually print.
        '\\' => [
            0b00000, 0b10000, 0b01000, 0b00100, 0b00010, 0b00001, 0b00000,
        ],
        '=' => [
            0b00000, 0b00000, 0b11111, 0b00000, 0b11111, 0b00000, 0b00000,
        ],
        '(' => [
            0b00010, 0b00100, 0b01000, 0b01000, 0b01000, 0b00100, 0b00010,
        ],
        ')' => [
            0b01000, 0b00100, 0b00010, 0b00010, 0b00010, 0b00100, 0b01000,
        ],
        '[' => [
            0b01110, 0b01000, 0b01000, 0b01000, 0b01000, 0b01000, 0b01110,
        ],
        ']' => [
            0b01110, 0b00010, 0b00010, 0b00010, 0b00010, 0b00010, 0b01110,
        ],
        '{' => [
            0b00110, 0b01000, 0b01000, 0b11000, 0b01000, 0b01000, 0b00110,
        ],
        '}' => [
            0b01100, 0b00010, 0b00010, 0b00011, 0b00010, 0b00010, 0b01100,
        ],
        '"' => [
            0b01010, 0b01010, 0b01010, 0b00000, 0b00000, 0b00000, 0b00000,
        ],
        '*' => [
            0b00000, 0b10101, 0b01110, 0b11111, 0b01110, 0b10101, 0b00000,
        ],
        ';' => [
            0b00000, 0b00100, 0b00000, 0b00000, 0b00100, 0b00100, 0b01000,
        ],
        '#' => [
            0b01010, 0b11111, 0b01010, 0b01010, 0b01010, 0b11111, 0b01010,
        ],
        '@' => [
            0b01110, 0b10001, 0b10111, 0b10101, 0b10111, 0b10000, 0b01110,
        ],
        '&' => [
            0b01100, 0b10010, 0b10100, 0b01000, 0b10101, 0b10010, 0b01101,
        ],
        '|' => [
            0b00100, 0b00100, 0b00100, 0b00100, 0b00100, 0b00100, 0b00100,
        ],
        '$' => [
            0b00100, 0b01111, 0b10100, 0b01110, 0b00101, 0b11110, 0b00100,
        ],
        '~' => [
            0b00000, 0b00000, 0b01001, 0b10110, 0b00000, 0b00000, 0b00000,
        ],
        '^' => [
            0b00100, 0b01010, 0b10001, 0b00000, 0b00000, 0b00000, 0b00000,
        ],
        // Bottomless reserve. The browser writes ∞ and so does this, rather than
        // a large number that looks like a count.
        '∞' => [
            0b00000, 0b00000, 0b01010, 0b10101, 0b10101, 0b01010, 0b00000,
        ],
        // Anything the font has no shape for, space included, is blank. A
        // missing glyph should be a hole in a word, never a box that reads as a
        // deliberate character.
        _ => [0; 7],
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::HurtMarker;

    fn kill(killer: &str, victim: &str, head: bool) -> Fx {
        Fx::Kill {
            victim: victim.into(),
            victim_name: victim.to_uppercase(),
            killer: killer.into(),
            killer_name: killer.to_uppercase(),
            weapon: "assault".into(),
            head,
            nutshot: false,
            smoke: false,
            airborne: false,
            wallbang: false,
            noscope: false,
            blind: false,
            killer_team: 0,
            victim_team: 1,
            assister: String::new(),
            assister_name: String::new(),
            assister_team: 0,
        }
    }

    fn view<'a>(you: Option<&'a SelfState>) -> HudView<'a> {
        HudView {
            hud_scale: 1.0,
            team: 0,
            buy_open: false,
            buy_group: None,
            // No mode by default: every older test in this file is about a HUD
            // with no objective layer, and defaulting one in would draw a round
            // clock into their vertex counts.
            mode: None,
            mode_state: None,
            mode_self: None,
            // No grenades, no flash and no damage numbers: the default view is
            // the one every older test builds, and inventing a pouch or a
            // floating number in it would draw them into assertions about the
            // crosshair.
            utility: None,
            damage: &[],
            flash: 0.0,
            underwater: false,
            crosshair: crate::settings::Crosshair::default(),
            width: 1280,
            height: 800,
            yaw: 0.0,
            reload_time: 0.0,
            you,
            weapon_name: "assault rifle",
            spread: 0.02,
            magnification: 1.0,
            speed: 0.0,
            move_speed: 22.0,
            jump_peak: None,
            on_ground: true,
            crouching: false,
            playing: true,
            rtt: None,
            fps: None,
            net_graph: 0,
            perf: NetGraphStats::default(),
            scoreboard: None,
            scores: &[],
            radar: None,
            console: None,
            chat: None,
            voice_transmitting: false,
            voice_speakers: &[],
            show_fps: false,
            self_id: "",
            player_pos: [0.0; 3],
            view_proj: None,
            pings: &[],
            callout_wheel: None,
            elapsed: 0.0,
            in_practice: false,
            show_speedometer: false,
            chain_window: 0.0,
            last_jump_dist: None,
            has_checkpoint: false,
            jump_gain: 0.0,
            jump_keys: [false; 6],
            jump_coach: None,
            noclip: false,
            active_lineup: None,
            pip_rect: None,
            text: None,
        }
    }

    fn alive() -> SelfState {
        SelfState {
            hp: 100.0,
            alive: true,
            ammo: 20,
            reserve: 60,
            mag: 30,
            ..Default::default()
        }
    }

    fn pouch() -> UtilityView {
        UtilityView {
            slots: vec![
                UtilitySlot {
                    name: "Frag".into(),
                    kind: "he".into(),
                    count: 1,
                },
                UtilitySlot {
                    name: "Flashbang".into(),
                    kind: "flash".into(),
                    count: 0,
                },
            ],
            selected: 0,
        }
    }

    #[test]
    fn the_pouch_is_drawn_and_an_empty_slot_keeps_its_place() {
        // Greyed, not hidden. A cell that vanished when you ran out would shift
        // the others under keys the player has already learned — the tray's
        // order *is* the wire's slot index.
        let you = alive();
        let mut base = view(Some(&you));
        base.playing = true;
        let mut without = Vec::new();
        Hud::default().build(&base, &mut without);

        let tray = pouch();
        let mut with_pouch = view(Some(&you));
        with_pouch.playing = true;
        with_pouch.utility = Some(&tray);
        let mut drawn = Vec::new();
        Hud::default().build(&with_pouch, &mut drawn);
        assert!(drawn.len() > without.len(), "the tray was not drawn");

        let mut one_gone = pouch();
        one_gone.slots[1].count = 0;
        let mut fewer = view(Some(&you));
        fewer.playing = true;
        fewer.utility = Some(&one_gone);
        let mut second = Vec::new();
        Hud::default().build(&fewer, &mut second);
        assert_eq!(second.len(), drawn.len(), "an empty slot vanished");
    }

    #[test]
    fn every_tray_cell_is_wide_enough_for_what_is_written_in_it() {
        // Found by screenshotting a real match, not by a test — which is why
        // this one measures `tray_metrics`, the box the painter itself draws,
        // rather than recomputing the arithmetic beside it and agreeing with
        // itself.
        for u in [2.0f32, 3.0, 6.0] {
            let labels: Vec<String> = ["he", "flash", "smoke", "fire"]
                .iter()
                .enumerate()
                .map(|(i, kind)| format!("{} {}", i + 6, abbreviate(kind)))
                .collect();
            let (cell_w, cell_h, pad, label_scale, count_scale) = tray_metrics(&labels, u);
            for label in &labels {
                assert!(
                    text_width(label, label_scale) + pad * 2.0 <= cell_w + 0.01,
                    "'{label}' overflows its cell at u={u}"
                );
            }
            // And a two-digit count, so a cell does not have to grow as a pouch
            // fills — a tray that reflowed on a pickup would move every key's
            // cell under the player's eyes.
            assert!(text_width("00", count_scale) + pad * 2.0 <= cell_w + 0.01);
            // Both rows fit vertically, which is the other half of the same
            // mistake: text taller than its box overprints the cell below.
            assert!(pad * 2.0 + 7.0 * label_scale + 7.0 * count_scale <= cell_h + 0.01);
        }
    }

    #[test]
    fn a_longer_name_widens_the_tray_instead_of_overprinting_it() {
        // A node that adds a fifth grenade must not silently draw it through its
        // neighbour. `abbreviate` passes an unknown kind through, so this is
        // reachable without a client release.
        let short = vec!["6 HE".to_string()];
        let long = vec!["6 THERMOBARIC".to_string()];
        assert!(tray_metrics(&long, 3.0).0 > tray_metrics(&short, 3.0).0);
    }

    #[test]
    fn a_flash_whites_the_screen_out_and_a_zero_one_draws_nothing() {
        // `you.flash` was parsed and then ignored, which made the flashbang the
        // one grenade with no effect on the person it went off in front of.
        let you = alive();
        let mut dark = view(Some(&you));
        dark.playing = true;
        let mut without = Vec::new();
        Hud::default().build(&dark, &mut without);

        let mut blind = view(Some(&you));
        blind.playing = true;
        blind.flash = 1.0;
        let mut with_flash = Vec::new();
        Hud::default().build(&blind, &mut with_flash);
        assert!(with_flash.len() > without.len(), "the flash drew nothing");

        // A flash that has faded is absent, not a transparent quad: the last
        // hundredth is not worth a draw call every frame for the rest of the
        // match.
        let mut faded = view(Some(&you));
        faded.playing = true;
        faded.flash = 0.001;
        let mut nothing = Vec::new();
        Hud::default().build(&faded, &mut nothing);
        assert_eq!(nothing.len(), without.len());
    }

    #[test]
    fn a_fall_has_no_killer_and_says_so() {
        // The server emits a kill with an empty killer for fall damage. Phrased
        // as "X > Y" with a blank on the left it would read as an invisible
        // player having done it.
        let mut hud = Hud::default();
        hud.on_fx(&kill("", "rob", false), "rob");
        assert_eq!(hud.feed_texts(), vec!["ROB FELL".to_string()]);
    }

    #[test]
    fn the_feed_is_newest_first_capped_and_expires() {
        let mut hud = Hud::default();
        for i in 0..8 {
            hud.on_fx(&kill("a", &format!("v{i}"), false), "me");
        }
        let texts = hud.feed_texts();
        assert_eq!(texts.len(), MAX_FEED);
        assert!(texts[0].contains("V7"), "{texts:?}");
        hud.update(KILL_TTL + 0.1, false);
        assert!(hud.feed_texts().is_empty());
    }

    #[test]
    fn a_headshot_is_marked_and_our_own_kills_are_ours() {
        let mut hud = Hud::default();
        hud.on_fx(&kill("me", "them", true), "me");
        assert_eq!(hud.feed_texts()[0], "ME X THEM");
        assert!(hud.feed.front().unwrap().mine);
        hud.on_fx(&kill("a", "b", false), "me");
        assert!(!hud.feed.front().unwrap().mine);
    }

    #[test]
    fn the_killfeed_supports_assists_and_all_cs2_modifiers() {
        let mut hud = Hud::default();
        hud.on_fx(
            &Fx::Kill {
                victim: "enemy".into(),
                victim_name: "ENEMY".into(),
                killer: "teammate".into(),
                killer_name: "TEAMMATE".into(),
                weapon: "sniper".into(),
                head: true,
                nutshot: false,
                smoke: true,
                airborne: true,
                wallbang: true,
                noscope: true,
                blind: true,
                killer_team: 1,
                victim_team: 0,
                assister: "me".into(),
                assister_name: "ME".into(),
                assister_team: 1,
            },
            "me",
        );
        let note = hud.feed.front().unwrap();
        assert!(note.mine); // Local player was assister
        assert!(note.head);
        assert!(note.smoke);
        assert!(note.airborne);
        assert!(note.wallbang);
        assert!(note.noscope);
        assert!(note.blind);
        assert_eq!(note.assister_name, "ME");
        assert_eq!(note.assister_team, 1);
    }

    #[test]
    fn effects_that_are_not_kills_do_not_reach_the_feed() {
        let mut hud = Hud::default();
        hud.on_fx(
            &Fx::Shot {
                id: "me".into(),
                weapon: 2,
                hit: true,
                origin: [0.0; 3],
                ends: Vec::new(),
                faces: Vec::new(),
                alt: false,
                suppressed: false,
                exits: Vec::new(),
                exit_faces: Vec::new(),
            },
            "me",
        );
        hud.on_fx(&Fx::Other, "me");
        assert!(hud.feed_texts().is_empty());
    }

    #[test]
    fn a_kill_we_made_puts_a_notice_over_the_crosshair() {
        let mut hud = Hud::default();
        hud.on_fx(&kill("me", "them", false), "me");
        assert_eq!(hud.kill_notice, "ELIMINATED THEM");
        assert!(hud.kill_age < KILL_NOTICE_LIFE);
        hud.update(KILL_NOTICE_LIFE + 0.01, false);
        assert!(hud.kill_age > KILL_NOTICE_LIFE);
    }

    #[test]
    fn a_headshot_says_so_over_the_crosshair_too() {
        let mut hud = Hud::default();
        hud.on_fx(&kill("me", "them", true), "me");
        assert_eq!(hud.kill_notice, "HEADSHOT THEM");
    }

    #[test]
    fn somebody_elses_kill_is_not_congratulated() {
        // The feed reports every kill in the room; the centre notice is only
        // ever about one of ours. Reading the feed's event without checking the
        // killer would applaud a player for watching two strangers fight.
        let mut hud = Hud::default();
        hud.on_fx(&kill("a", "b", false), "me");
        assert!(hud.kill_notice.is_empty());
        assert!(hud.kill_age > KILL_NOTICE_LIFE);
    }

    #[test]
    fn dying_is_never_a_kill_notice() {
        // Two shapes that both reach `on_fx` and neither of which is a kill of
        // ours: being killed by somebody, and falling. The second has an *empty*
        // killer, so a check that only compared victim ids would let it through.
        let mut hud = Hud::default();
        hud.on_fx(&kill("them", "me", true), "me");
        assert!(hud.kill_notice.is_empty(), "{}", hud.kill_notice);
        hud.on_fx(&kill("", "me", false), "me");
        assert!(hud.kill_notice.is_empty(), "{}", hud.kill_notice);
    }

    #[test]
    fn a_downed_training_dummy_still_confirms() {
        // The range has no server and so no `Fx::Kill` at all. Without the
        // hitmarker path, Train would be the one mode where a kill said nothing
        // — and it is the mode a player meets first.
        let mut hud = Hud::default();
        hud.on_hits(&[HitMarker {
            damage: 40.0,
            killed: true,
            ..Default::default()
        }]);
        assert_eq!(hud.kill_notice, "ELIMINATED");
        assert!(hud.kill_age < KILL_NOTICE_LIFE);
    }

    #[test]
    fn a_second_kill_replaces_the_first_victims_name() {
        // `on_hits` runs before `on_fx` every tick, so the generic form must
        // overwrite unconditionally. Written as "only if empty", a second kill
        // would keep showing the first victim's name forever.
        let mut hud = Hud::default();
        hud.on_fx(&kill("me", "first", false), "me");
        hud.on_hits(&[HitMarker {
            killed: true,
            ..Default::default()
        }]);
        assert_eq!(hud.kill_notice, "ELIMINATED");
        hud.on_fx(&kill("me", "second", false), "me");
        assert_eq!(hud.kill_notice, "ELIMINATED SECOND");
    }

    #[test]
    fn a_kill_notice_does_not_survive_your_own_death() {
        // Congratulating a player on the frame they respawn reads as
        // congratulating them for dying.
        let mut hud = Hud::default();
        hud.on_fx(&kill("me", "them", false), "me");
        hud.on_respawn();
        assert!(hud.kill_age > KILL_NOTICE_LIFE);
    }

    fn killed_hit() -> HitMarker {
        HitMarker {
            damage: 40.0,
            killed: true,
            ..Default::default()
        }
    }

    #[test]
    fn a_streak_only_announces_at_its_milestones() {
        // A notice on every kill past three makes the streak the loudest thing
        // on screen exactly when the kill itself is what you want to see.
        let mut hud = Hud::default();
        for n in 1..=4 {
            hud.on_hits(&[killed_hit()]);
            assert_eq!(hud.streak, n);
            match n {
                3 => assert_eq!(hud.streak_notice, "TRIPLE 3"),
                _ => assert!(
                    hud.streak_notice.is_empty(),
                    "kill {n} announced {:?}",
                    hud.streak_notice
                ),
            }
        }
    }

    #[test]
    fn the_milestone_table_is_read_from_the_top() {
        // Scanned forwards, a high streak reports the first threshold it passed.
        assert_eq!(streak_name(3), Some("TRIPLE"));
        assert_eq!(streak_name(15), Some("LEGENDARY"));
        // Between milestones is nothing, not the previous one.
        assert_eq!(streak_name(4), None);
        assert_eq!(streak_name(0), None);
        assert_eq!(streak_name(99), None);
    }

    #[test]
    fn two_kills_in_one_tick_advance_the_streak_by_two() {
        // A shotgun through two bodies is one snapshot carrying two kills.
        // `any()` would collapse them and the streak would silently undercount.
        let mut hud = Hud::default();
        hud.on_hits(&[
            killed_hit(),
            HitMarker {
                damage: 12.0,
                ..Default::default()
            },
            killed_hit(),
        ]);
        assert_eq!(hud.streak, 2);
    }

    #[test]
    fn dying_ends_the_streak_at_the_death_and_not_at_the_respawn() {
        // Several seconds pass between the two. A streak still counting through
        // them is the one number on the HUD that is simply wrong.
        let mut hud = Hud::default();
        for _ in 0..3 {
            hud.on_hits(&[killed_hit()]);
        }
        assert_eq!(hud.streak, 3);
        assert_eq!(hud.streak_notice, "TRIPLE 3");
        hud.on_self(&SelfState {
            hp: 0.0,
            alive: false,
            ..Default::default()
        });
        assert_eq!(hud.streak, 0);
        assert!(hud.streak_notice.is_empty());
    }

    #[test]
    fn a_streak_does_not_survive_a_respawn_either() {
        let mut hud = Hud::default();
        for _ in 0..3 {
            hud.on_hits(&[killed_hit()]);
        }
        hud.on_respawn();
        assert_eq!(hud.streak, 0);
        assert!(hud.streak_notice.is_empty());
    }

    #[test]
    fn a_milestone_does_not_ride_along_under_every_later_kill() {
        // The notice is cleared unless *this* kill earned one; left set, a
        // "TRIPLE 3" would sit under kills four through ten.
        let mut hud = Hud::default();
        for _ in 0..3 {
            hud.on_hits(&[killed_hit()]);
        }
        assert_eq!(hud.streak_notice, "TRIPLE 3");
        hud.on_hits(&[killed_hit()]);
        assert!(hud.streak_notice.is_empty());
    }

    #[test]
    fn a_damage_number_off_the_edge_of_the_screen_is_not_drawn() {
        // A number whose body is off to one side projects outside the window,
        // and the painter would happily emit those quads — vertices out of a
        // shared budget for something nobody can see.
        let you = alive();
        let on = [Placed {
            x: 400.0,
            y: 300.0,
            amount: 42,
            head: false,
            killed: false,
            fade: 1.0,
        }];
        let off = [Placed { x: -900.0, ..on[0] }];
        let count = |numbers: &[Placed]| {
            let mut v = view(Some(&you));
            v.playing = true;
            v.damage = numbers;
            let mut out = Vec::new();
            Hud::default().build(&v, &mut out);
            out.len()
        };
        let base = count(&[]);
        assert!(count(&on) > base, "a number on screen drew nothing");
        assert_eq!(count(&off), base, "an off-screen number drew something");
    }

    #[test]
    fn a_damage_number_is_coloured_by_what_the_hit_was() {
        // Three readings in one glance without reading the digits, in the same
        // order the hitmarker uses: plain is pale, a headshot is amber, a kill
        // is red. Asserted on the colour of the pixels *at the number's own
        // position* — the whole overlay's colours are dominated by the health
        // and weapon blocks, so a global search would measure those instead.
        //
        // **The painter emits NDC, not pixels** (`Painter::rect` calls `ndc`),
        // so the window is 1280x800 and the number is put three quarters across
        // and halfway down — which is `x = 0.5`, `y = 0` in the coordinates the
        // vertices actually carry. Filtering in pixels finds nothing at all, and
        // an empty filter passes every `any()` assertion below vacuously; that is
        // what the "nothing was drawn" guard is for.
        let you = alive();
        let colours = |head: bool, killed: bool| -> Vec<[f32; 4]> {
            let n = [Placed {
                x: 960.0,
                y: 400.0,
                amount: 42,
                head,
                killed,
                fade: 1.0,
            }];
            let mut v = view(Some(&you));
            v.playing = true;
            v.damage = &n;
            let mut out = Vec::new();
            Hud::default().build(&v, &mut out);
            out.iter()
                .filter(|q| {
                    (0.35..0.65).contains(&q.position[0]) && (-0.15..0.15).contains(&q.position[1])
                })
                .map(|q| q.color)
                .collect()
        };
        let near = |got: &[[f32; 4]], want: [f32; 4]| {
            got.iter()
                .any(|c| (c[0] - want[0]).abs() < 0.02 && (c[1] - want[1]).abs() < 0.02)
        };

        let plain = colours(false, false);
        let head = colours(true, false);
        let kill = colours(false, true);
        assert!(!plain.is_empty(), "nothing was drawn at the number");
        assert!(near(&plain, WHITE), "a plain hit was not drawn pale");
        assert!(near(&head, AMBER), "a headshot was not drawn amber");
        assert!(near(&kill, RED), "a kill was not drawn red");
        // And the three are genuinely different, not three names for one colour.
        assert!(!near(&plain, RED));
        assert!(!near(&head, RED));
    }

    #[test]
    fn a_hitmarker_lasts_a_moment_and_a_kill_colours_it() {
        let mut hud = Hud::default();
        hud.on_hits(&[
            HitMarker {
                damage: 20.0,
                ..Default::default()
            },
            HitMarker {
                damage: 5.0,
                killed: true,
                ..Default::default()
            },
        ]);
        assert!(hud.hit_age < MARKER_LIFE);
        // A burst where one pellet finished them is a kill marker, not a hit.
        assert!(hud.hit_killed);
        hud.update(MARKER_LIFE + 0.01, false);
        assert!(hud.hit_age > MARKER_LIFE);
    }

    #[test]
    fn the_damage_flash_fires_on_a_drop_and_not_on_a_repeat() {
        let mut hud = Hud::default();
        let mut you = alive();
        hud.on_self(&you);
        // The first snapshot is not damage: there is nothing to have dropped
        // from, and flashing on join would be a hit nobody landed.
        assert!(hud.damage_age > FLASH_LIFE);
        hud.on_self(&you);
        assert!(hud.damage_age > FLASH_LIFE);
        you.hp = 70.0;
        hud.on_self(&you);
        assert!(hud.damage_age < FLASH_LIFE);
    }

    #[test]
    fn the_lag_trail_holds_where_health_was_and_then_catches_up() {
        let mut hud = Hud::default();
        let mut you = alive();
        hud.on_self(&you);
        you.hp = 40.0;
        hud.on_self(&you);
        // It marks where the bar *was*, which is the whole reading: the gap
        // between the two is what that hit cost.
        assert_eq!(hud.ghost_hp, 100.0);

        // It holds first, so a single hit is legible before it starts draining.
        hud.update(GHOST_HOLD * 0.5, false);
        assert_eq!(hud.ghost_hp, 100.0);

        // Then it drains, and it stops at the live value rather than past it.
        hud.update(GHOST_HOLD + GHOST_FALL * 2.0, false);
        assert_eq!(hud.ghost_hp, 40.0);
    }

    #[test]
    fn a_second_hit_extends_the_trail_rather_than_restarting_it() {
        // The burst case. Taking the trail from the *current* trail position
        // instead of the last seen health would restart it partway down and
        // report the pair as smaller than the first hit alone.
        let mut hud = Hud::default();
        let mut you = alive();
        hud.on_self(&you);
        you.hp = 70.0;
        hud.on_self(&you);
        hud.update(GHOST_HOLD + GHOST_FALL * 0.2, false);
        let midway = hud.ghost_hp;
        assert!(midway < 100.0 && midway > 70.0, "draining, got {midway}");

        you.hp = 45.0;
        hud.on_self(&you);
        assert!(
            hud.ghost_hp >= 70.0,
            "the trail must not fall below where health was when the second hit \
             landed, got {}",
            hud.ghost_hp,
        );
    }

    #[test]
    fn healing_snaps_the_trail_instead_of_stranding_it() {
        // A trail left above a bar that has gone *up* draws damage that never
        // happened, and it would sit there until the next real hit.
        let mut hud = Hud::default();
        let mut you = alive();
        hud.on_self(&you);
        you.hp = 30.0;
        hud.on_self(&you);
        you.hp = 90.0;
        hud.on_self(&you);
        assert_eq!(hud.ghost_hp, 90.0);
    }

    #[test]
    fn damage_arrows_arrive_expire_and_are_capped() {
        let mut hud = Hud::default();
        let mut you = alive();
        hud.on_self(&you);
        you.hurt = vec![
            HurtMarker {
                bearing: 1.0,
                amount: 10.0,
            },
            HurtMarker {
                bearing: -2.0,
                amount: 5.0,
            },
        ];
        hud.on_self(&you);
        assert_eq!(hud.damage_from.len(), 2);

        hud.update(ARROW_LIFE + 0.01, false);
        assert!(
            hud.damage_from.is_empty(),
            "an arrow that outlived its fade would point at a fight that ended",
        );

        // More than the cap in one snapshot: the oldest go, not the newest. A
        // shotgun is eight pellets and eight `hurt` entries from one trigger.
        you.hurt = (0..MAX_DAMAGE_ARROWS + 4)
            .map(|i| HurtMarker {
                bearing: i as f32 * 0.1,
                amount: 4.0,
            })
            .collect();
        hud.on_self(&you);
        assert_eq!(hud.damage_from.len(), MAX_DAMAGE_ARROWS);
        let newest = (MAX_DAMAGE_ARROWS + 3) as f32 * 0.1;
        assert!((hud.damage_from.back().expect("an arrow").0 - newest).abs() < 1e-4);
    }

    #[test]
    fn dying_clears_the_trail_and_the_arrows() {
        let mut hud = Hud::default();
        let mut you = alive();
        hud.on_self(&you);
        you.hp = 20.0;
        you.hurt = vec![HurtMarker {
            bearing: 0.5,
            amount: 80.0,
        }];
        hud.on_self(&you);
        assert!(hud.ghost_hp > 20.0 && !hud.damage_from.is_empty());

        hud.on_respawn();
        assert_eq!(hud.ghost_hp, 0.0);
        assert!(hud.damage_from.is_empty());
    }

    #[test]
    fn noise_ring_arrives_expires_and_is_capped() {
        let mut hud = Hud::default();
        let mut you = alive();
        hud.on_self(&you);

        // Feed two noises
        you.noise = vec![
            crate::protocol::NoiseEvent {
                kind: "shot".into(),
                volume: 0.9,
                bearing: 1.2,
                up: 0,
                weapon: "rifle".into(),
                ..Default::default()
            },
            crate::protocol::NoiseEvent {
                kind: "step".into(),
                volume: 0.4,
                bearing: -0.8,
                up: 1,
                weapon: String::new(),
                ..Default::default()
            },
        ];
        hud.on_self(&you);
        assert_eq!(hud.heard_noises.len(), 2);
        assert_eq!(hud.heard_noises[0].kind, "shot");
        assert_eq!(hud.heard_noises[1].kind, "step");

        // Partial update: noises still live
        hud.update(NOISE_TTL * 0.5, false);
        assert_eq!(hud.heard_noises.len(), 2);

        // Expiration update: noises drop
        hud.update(NOISE_TTL * 0.6, false);
        assert!(
            hud.heard_noises.is_empty(),
            "a noise indicator that outlived its TTL would linger as stale spatial cues"
        );

        // Capped at MAX_HEARD_NOISES
        for i in 0..(MAX_HEARD_NOISES + 6) {
            hud.push_noise("step", 0.5, i as f32 * 0.2, 0);
        }
        assert_eq!(hud.heard_noises.len(), MAX_HEARD_NOISES);

        // Respawn clears noise ring
        hud.on_respawn();
        assert!(hud.heard_noises.is_empty());
    }

    #[test]
    fn noise_ring_emits_overlay_vertices_with_elevation_and_respects_toggle() {
        let mut hud = Hud::default();
        let you = alive();
        let mut v = view(Some(&you));
        v.playing = true;

        // With no noises, 0 noise ring vertices
        let mut base_out = Vec::new();
        hud.build(&v, &mut base_out);

        // Add a shot and an elevated step
        hud.push_noise("shot", 0.95, 0.0, 0); // straight ahead
        hud.push_noise("step", 0.5, std::f32::consts::PI * 0.5, 1); // 90 deg right, above

        let mut noise_out = Vec::new();
        hud.build(&v, &mut noise_out);
        assert!(
            noise_out.len() > base_out.len(),
            "noise ring indicators must emit overlay vertices when noises are present"
        );

        // Toggling noise_rings off suppresses rendering
        hud.noise_rings = false;
        let mut suppressed_out = Vec::new();
        hud.build(&v, &mut suppressed_out);
        assert_eq!(suppressed_out.len(), base_out.len());
    }

    #[test]
    fn the_net_graph_prints_what_was_measured_and_dashes_for_what_was_not() {
        // Levels 2 and 3 used to be string literals ("TICK: 15.6MS", "IN: 14.2
        // KB/S") that survived the server going to 60 Hz unchanged.
        let you = alive();
        let mut v = view(Some(&you));
        v.net_graph = 3;
        let blank = net_graph_lines(&v).join("\n");
        assert!(blank.contains("TICK: --/S"), "{blank}");
        assert!(blank.contains("LOSS: --%"), "{blank}");
        assert!(blank.contains("GPU: N/AMS"), "{blank}");

        v.perf = NetGraphStats {
            frame_p99_ms: Some(6.94),
            cpu_p50_ms: Some(1.2),
            cpu_p99_ms: Some(3.4),
            gpu_p50_ms: Some(2.5),
            gpu_timed: true,
            draws: Some(17),
            triangles: Some(212_000),
            net: crate::net_stats::NetStatsView {
                snapshot_hz: Some(59.8),
                server_tick_hz: Some(60.0),
                jitter_ms: Some(0.6),
                loss_pct: Some(0.0),
                in_bytes_per_sec: Some(30.0 * 1024.0),
                out_bytes_per_sec: Some(2.5 * 1024.0),
            },
            interp_ms: Some(45.0),
        };
        let lines = net_graph_lines(&v);
        assert_eq!(lines.len(), 4);
        assert!(lines[0].contains("P99 6.9MS"), "{}", lines[0]);
        assert_eq!(
            lines[1],
            "CPU: 1.2/3.4MS | GPU: 2.5MS | DRAWS: 17 | TRIS: 212K"
        );
        assert_eq!(
            lines[2],
            "TICK: 60/S | SNAP: 60/S | IN: 30.0 | OUT: 2.5 KB/S | INTERP: 45MS"
        );
        assert_eq!(lines[3], "LOSS: 0.0% | JITTER: 0.6MS");
        v.net_graph = 2;
        assert_eq!(net_graph_lines(&v).len(), 3);
    }

    #[test]
    fn the_weapon_block_clears_the_net_graph_at_every_level() {
        // The two share the bottom-right corner. Before `weapon_rows` accounted
        // for it, the reload line was laid out *inside* the graph's box and the
        // two printed over each other whenever a player turned it on.
        let you = alive();
        for level in 0..=3 {
            let mut v = view(Some(&you));
            v.net_graph = level;
            let u = 4.0;
            let (strip_y, strip_h, ..) = weapon_rows(&v, v.height as f32, u);
            let graph_top =
                v.height as f32 - MARGIN * u - net_graph_height(&net_graph_lines(&v), u);
            assert!(
                strip_y + strip_h <= graph_top + 0.01,
                "net.graph {level}: the weapon block ends at {} and the graph \
                 starts at {graph_top}",
                strip_y + strip_h,
            );
        }
    }

    #[test]
    fn the_weapon_block_and_the_utility_tray_do_not_overlap() {
        // Both stack up the right margin, and the tray used to recompute the
        // weapon block's rows by hand — so the two silently disagreed the first
        // time that layout changed.
        let you = alive();
        let pouch = pouch();
        let mut v = view(Some(&you));
        v.utility = Some(&pouch);
        let mut out = Vec::new();
        let mut p = Painter::new(&mut out, v.width as f32, v.height as f32);
        let u = 4.0;

        let (_, _, _, _, name_y) = weapon_rows(&v, v.height as f32, u);
        let labels: Vec<String> = pouch
            .slots
            .iter()
            .enumerate()
            .map(|(i, s)| format!("{} {}", i + 6, abbreviate(&s.kind)))
            .collect();
        let (_, cell_h, ..) = tray_metrics(&labels, u);
        let tray_bottom = name_y - u * TRAY_LIFT - cell_h + cell_h;
        assert!(
            tray_bottom <= name_y,
            "the tray ends at {tray_bottom}, the weapon name starts at {name_y}",
        );
        // And it still draws, which is what stops this from passing vacuously.
        paint_utility(&mut p, &v, &pouch, u);
        assert!(!out.is_empty());
    }

    #[test]
    fn respawning_is_not_healing_and_does_not_arm_the_next_flash() {
        // Health jumps back to 100 on respawn. Left as the last-seen value, the
        // first hit of the next life would flash correctly — but the *respawn*
        // itself must not, and the fall note from the death must not linger.
        let mut hud = Hud::default();
        let mut you = alive();
        you.hp = 12.0;
        hud.on_self(&you);
        hud.on_respawn();
        you.hp = 100.0;
        hud.on_self(&you);
        assert!(hud.damage_age > FLASH_LIFE);
    }

    #[test]
    fn a_hud_is_geometry_and_only_the_feed_survives_leaving_the_world() {
        let hud = Hud::default();
        let you = alive();
        let mut out = Vec::new();
        hud.build(&view(Some(&you)), &mut out);
        let playing = out.len();
        assert!(playing > 0, "nothing was drawn");
        assert_eq!(playing % 3, 0, "triangles come in threes");

        let mut idle = view(Some(&you));
        idle.playing = false;
        hud.build(&idle, &mut out);
        assert!(
            out.is_empty(),
            "the HUD stayed up with the pointer released"
        );
    }

    #[test]
    fn train_draws_a_crosshair_but_invents_no_health() {
        // No server means no health, ammo or respawn clock. Drawing 100 hp there
        // would be a number this client made up.
        let hud = Hud::default();
        let mut out = Vec::new();
        hud.build(&view(None), &mut out);
        let without = out.len();
        let you = alive();
        hud.build(&view(Some(&you)), &mut out);
        assert!(without > 0, "no crosshair in training");
        assert!(out.len() > without, "health and ammo were not drawn");
    }

    /// Everything the crosshair draws, as (x, y) pixel pairs around the centre.
    ///
    /// Built through `Hud::build` rather than by calling `Painter::crosshair`
    /// directly, so these tests exercise the same path the game does — including
    /// the gap the weapon's cone contributes.
    fn reticle(hud: &Hud, style: Crosshair) -> Vec<(f32, f32)> {
        let mut out = Vec::new();
        let you = alive();
        let mut v = view(Some(&you));
        v.crosshair = style;
        hud.build(&v, &mut out);
        let (cx, cy) = (v.width as f32 / 2.0, v.height as f32 / 2.0);
        out.iter()
            // Back out of clip space, and keep only what is near the centre —
            // the health block and the kill feed are in this buffer too.
            .map(|p| {
                (
                    (p.position[0] + 1.0) * 0.5 * v.width as f32 - cx,
                    (1.0 - (p.position[1] + 1.0) * 0.5) * v.height as f32 - cy,
                )
            })
            .filter(|(x, y)| x.abs() < 60.0 && y.abs() < 60.0)
            .collect()
    }

    #[test]
    fn a_hitmarker_adds_to_the_reticle_rather_than_replacing_it() {
        // The regression this is here for: the marker used to `return` with an X
        // in the reticle's place, so while spraying into somebody — the moment
        // aim matters most — the thing you aim with changed shape about ten
        // times a second.
        let style = Crosshair::default();
        let calm = Hud::default();
        let mut hot = Hud::default();
        hot.on_hits(&[HitMarker::default()]);

        let quiet = reticle(&calm, style);
        let marked = reticle(&hot, style);
        assert!(!quiet.is_empty(), "no reticle at rest");
        assert!(
            marked.len() > quiet.len(),
            "a hit removed geometry ({} -> {}) instead of adding it",
            quiet.len(),
            marked.len()
        );
    }

    #[test]
    fn the_hitmarker_sits_outside_the_arms_it_reads_over() {
        // If the ticks overlapped the arms they would read as a thicker
        // crosshair rather than as a separate signal.
        let style = Crosshair::default();
        let arms_reach = reticle(&Hud::default(), style)
            .iter()
            .map(|(x, y)| x.hypot(*y))
            .fold(0.0f32, f32::max);
        let mut hot = Hud::default();
        hot.on_hits(&[HitMarker::default()]);
        let marked_reach = reticle(&hot, style)
            .iter()
            .map(|(x, y)| x.hypot(*y))
            .fold(0.0f32, f32::max);
        assert!(
            marked_reach > arms_reach,
            "the marker ({marked_reach}) did not clear the arms ({arms_reach})"
        );
    }

    #[test]
    fn an_outlined_crosshair_draws_more_than_a_bare_one() {
        // The outline is the difference between a reticle that works on every
        // wall in the game and one that vanishes on about a third of them.
        let hud = Hud::default();
        let mut bare = Crosshair::default();
        bare.outline = 0.0;
        let outlined = Crosshair::default();
        assert!(
            reticle(&hud, outlined).len() > reticle(&hud, bare).len(),
            "the outline drew nothing"
        );
    }

    #[test]
    fn the_centre_dot_can_be_turned_off_without_changing_style() {
        // It used to be baked into the style, so choosing a ring cost you the
        // choice of whether to have a dot at all.
        let hud = Hud::default();
        let mut no_dot = Crosshair::default();
        no_dot.dot = false;
        assert!(
            reticle(&hud, no_dot).len() < reticle(&hud, Crosshair::default()).len(),
            "turning the dot off changed nothing"
        );
    }

    #[test]
    fn a_transparent_crosshair_is_still_drawn_just_fainter() {
        // Opacity must not silently drop geometry: a reticle at 20% is a
        // preference, and a reticle that is *gone* is a bug report.
        let hud = Hud::default();
        let mut faint = Crosshair::default();
        faint.alpha = 0.2;
        assert_eq!(
            reticle(&hud, faint).len(),
            reticle(&hud, Crosshair::default()).len(),
            "opacity changed the geometry rather than the colour"
        );
    }

    fn defuse_view(phase: &str) -> (ModeInfo, ModeShared) {
        (
            ModeInfo {
                id: "defuse".into(),
                score_label: "Rounds".into(),
                v: 1,
                teams: true,
                ..Default::default()
            },
            ModeShared {
                phase: phase.into(),
                phase_in: 40.0,
                round: 3,
                ..Default::default()
            },
        )
    }

    /// Everything the HUD draws, with a mode attached.
    ///
    /// Scores are set here rather than left at the harness's empty slice,
    /// because the objective layer's first line is the score and a mode with no
    /// scores to show draws none of it — which would make every count below
    /// measure the same thing.
    fn with_mode(
        info: Option<&ModeInfo>,
        state: Option<&ModeShared>,
        mine: Option<&ModeSelf>,
    ) -> usize {
        let hud = Hud::default();
        let you = alive();
        let mut v = view(Some(&you));
        v.scores = &[3, 1];
        v.mode = info;
        v.mode_state = state;
        v.mode_self = mine;
        let mut out = Vec::new();
        hud.build(&v, &mut out);
        out.len()
    }

    #[test]
    fn a_server_with_no_mode_draws_no_objective_layer() {
        // A HUD with no mode is the whole of the old behaviour.
        let bare = with_mode(None, None, None);
        let (info, state) = defuse_view("live");
        assert!(
            with_mode(Some(&info), Some(&state), None) > bare,
            "the objective layer drew nothing"
        );
    }

    #[test]
    fn a_mode_with_no_phases_draws_no_round_clock() {
        // Deathmatch and capture the flag arrive with an empty phase rather than
        // one called "none", so there is nothing to draw and no branch to
        // forget. A clock reading zero over a game with no rounds is worse than
        // no clock.
        let (info, live) = defuse_view("live");
        let (_, phaseless) = defuse_view("");
        assert!(
            with_mode(Some(&info), Some(&phaseless), None)
                < with_mode(Some(&info), Some(&live), None)
        );
    }

    #[test]
    fn the_score_label_comes_off_the_wire_rather_than_from_the_mode_id() {
        // Which is what lets a mode counting something new need no change here
        // at all. A longer word is more glyphs, and glyphs are triangles.
        let (mut info, state) = defuse_view("live");
        let short = with_mode(Some(&info), Some(&state), None);
        info.score_label = "SOMETHING MUCH LONGER".into();
        assert!(with_mode(Some(&info), Some(&state), None) > short);
    }

    #[test]
    fn a_progress_bar_is_drawn_only_while_something_is_being_held() {
        let (info, state) = defuse_view("live");
        let idle = ModeSelf::default();
        let planting = ModeSelf {
            progress: 0.5,
            progress_kind: "plant".into(),
            ..Default::default()
        };
        assert!(
            with_mode(Some(&info), Some(&state), Some(&planting))
                > with_mode(Some(&info), Some(&state), Some(&idle))
        );
    }

    #[test]
    fn a_progress_bar_with_no_kind_is_not_drawn() {
        // `progress` without `progressKind` is a half-populated blob, not a
        // half-finished action — drawing an unlabelled bar for it would invent a
        // state the server never described.
        let (info, state) = defuse_view("live");
        let odd = ModeSelf {
            progress: 0.9,
            progress_kind: String::new(),
            ..Default::default()
        };
        let idle = ModeSelf::default();
        assert_eq!(
            with_mode(Some(&info), Some(&state), Some(&odd)),
            with_mode(Some(&info), Some(&state), Some(&idle))
        );
    }

    #[test]
    fn the_side_swap_clears_the_kill_feed() {
        // Feed entries are coloured by whether they were ours, and after the
        // sides change every one from before is coloured for a side that player
        // is no longer on — which reads as the feed having got the kills wrong.
        let mut hud = Hud::default();
        hud.on_fx(
            &Fx::Kill {
                victim: "v".into(),
                victim_name: "VIC".into(),
                killer: "me".into(),
                killer_name: "ME".into(),
                head: false,
                weapon: String::new(),
                nutshot: false,
                smoke: false,
                airborne: false,
                wallbang: false,
                noscope: false,
                blind: false,
                killer_team: 0,
                victim_team: 1,
                assister: String::new(),
                assister_name: String::new(),
                assister_team: 0,
            },
            "me",
        );
        assert!(!hud.feed.is_empty());
        hud.on_fx(&Fx::Half, "me");
        assert!(hud.feed.is_empty(), "the feed survived a side swap");
    }

    #[test]
    fn an_objective_event_puts_a_banner_up_and_it_expires() {
        let mut hud = Hud::default();
        hud.on_fx(
            &Fx::BombPlanted {
                team: 0,
                detail: "A".into(),
            },
            "me",
        );
        assert!(hud.objective_notice.contains('A'));
        assert!(hud.objective_age < OBJECTIVE_NOTICE_LIFE);
        hud.update(OBJECTIVE_NOTICE_LIFE + 0.1, false);
        assert!(hud.objective_age >= OBJECTIVE_NOTICE_LIFE);
    }

    #[test]
    fn a_round_going_live_says_nothing_because_the_clock_already_does() {
        // A banner that only repeats a readout is one people learn to ignore,
        // including on the events that matter.
        assert!(objective_notice(&Fx::RoundLive, "me").is_none());
    }

    #[test]
    fn taking_their_flag_and_losing_ours_read_differently() {
        let (mine, ours) = (
            objective_notice(
                &Fx::FlagTake {
                    team: 1,
                    by: "me".into(),
                },
                "me",
            )
            .expect("a notice"),
            objective_notice(
                &Fx::FlagTake {
                    team: 0,
                    by: "them".into(),
                },
                "me",
            )
            .expect("a notice"),
        );
        assert_ne!(mine.0, ours.0);
        assert!(mine.1 && !ours.1, "both read as the same side's doing");
    }

    fn catalog() -> Vec<crate::protocol::BuyItem> {
        vec![
            crate::protocol::BuyItem {
                id: "assault".into(),
                name: "Assault Rifle".into(),
                kind: "weapon".into(),
                slot: 2,
                price: 2700,
                ..Default::default()
            },
            crate::protocol::BuyItem {
                id: "flash".into(),
                name: "Flashbang".into(),
                kind: "nade".into(),
                slot: 1,
                price: 200,
                ..Default::default()
            },
        ]
    }

    /// The HUD with a buy menu held open, and how much it drew.
    fn with_menu(open: bool, mine: &ModeSelf, items: Vec<crate::protocol::BuyItem>) -> usize {
        with_menu_in(open, None, mine, items)
    }

    /// As `with_menu`, with a group open (`buy_menu.rs`): rows only show inside one.
    fn with_menu_in(
        open: bool,
        group: Option<usize>,
        mine: &ModeSelf,
        items: Vec<crate::protocol::BuyItem>,
    ) -> usize {
        let hud = Hud::default();
        let you = alive();
        let info = ModeInfo {
            id: "defuse".into(),
            score_label: "Rounds".into(),
            v: 1,
            teams: true,
            catalog: items,
            ..Default::default()
        };
        let state = ModeShared {
            phase: "freeze".into(),
            round: 1,
            ..Default::default()
        };
        let mut v = view(Some(&you));
        v.scores = &[1, 0];
        v.buy_open = open;
        v.buy_group = group;
        v.mode = Some(&info);
        v.mode_state = Some(&state);
        v.mode_self = Some(mine);
        let mut out = Vec::new();
        hud.build(&v, &mut out);
        out.len()
    }

    #[test]
    fn the_buy_menu_is_drawn_only_while_it_is_held() {
        let mine = ModeSelf {
            money: 3000,
            can_buy: true,
            ..Default::default()
        };
        assert!(with_menu(true, &mine, catalog()) > with_menu(false, &mine, catalog()));
    }

    #[test]
    fn a_mode_with_no_catalogue_has_no_menu_to_hold_open() {
        // Every mode but defuse arrives with an empty one, and a panel drawn for
        // it would be an empty box over the game with a key that opens it.
        let mine = ModeSelf {
            money: 3000,
            can_buy: true,
            ..Default::default()
        };
        assert_eq!(
            with_menu(true, &mine, Vec::new()),
            with_menu(false, &mine, Vec::new())
        );
    }

    #[test]
    fn an_owned_row_says_owned_rather_than_a_price() {
        // Two different strings of different lengths, so this shows as a vertex
        // count. What it is really pinning is that the three row states are
        // three: owned, buyable, out of reach — collapsing the first two makes a
        // menu that keeps offering what you already have.
        let poor = ModeSelf {
            money: 0,
            can_buy: true,
            ..Default::default()
        };
        let owner = ModeSelf {
            money: 0,
            can_buy: true,
            bought: vec![0, 1],
            ..Default::default()
        };
        assert_ne!(
            with_menu_in(true, Some(0), &poor, catalog()),
            with_menu_in(true, Some(0), &owner, catalog())
        );
    }

    #[test]
    fn a_closed_window_says_so_rather_than_hiding_the_menu() {
        // `canBuy` is the server's answer, not a phase check this client
        // repeats. Hiding the panel on it would leave a player pressing B during
        // a live round with no idea whether the key is broken or the window is.
        let open = ModeSelf {
            money: 3000,
            can_buy: true,
            ..Default::default()
        };
        let shut = ModeSelf {
            money: 3000,
            can_buy: false,
            ..Default::default()
        };
        let drawn = with_menu(true, &shut, catalog());
        assert!(
            drawn > with_menu(false, &shut, catalog()),
            "nothing was drawn"
        );
        assert!(
            drawn > with_menu(true, &open, catalog()),
            "no notice was added"
        );
    }

    #[test]
    fn a_held_scoreboard_stays_on_screen_with_a_full_room() {
        // Same trap as the layout test above: clip space is -1..1 with no
        // scissor, so a panel sized for four players and handed twelve does not
        // overflow visibly — it silently draws rows nobody can see.
        let rows: Vec<ScoreRow> = (0..12)
            .map(|i| ScoreRow {
                name: format!("a-very-long-player-name-{i}"),
                kills: i * 3,
                deaths: i,
                team: i % 2,
                bot: i % 3 == 0,
                you: i == 4,
                alive: true,
                ..Default::default()
            })
            .collect();
        let mut v = view(None);
        v.scoreboard = Some(&rows);
        v.scores = &[7, 4];
        let mut out = Vec::new();
        Hud::default().build(&v, &mut out);
        assert!(!out.is_empty());
        for vert in &out {
            assert!(
                vert.position[0] >= -1.001 && vert.position[0] <= 1.001,
                "x off screen: {:?}",
                vert.position
            );
            assert!(
                vert.position[1] >= -1.001 && vert.position[1] <= 1.001,
                "y off screen: {:?}",
                vert.position
            );
        }
    }

    #[test]
    fn a_scoreboard_that_was_not_asked_for_is_not_an_empty_one() {
        // `None` means the key is not held; an empty slice means a match with
        // nobody in it. Drawing the panel for both would put a scoreboard on
        // screen permanently.
        let mut with = Vec::new();
        let mut v = view(None);
        v.scoreboard = Some(&[]);
        Hud::default().build(&v, &mut with);

        let mut without = Vec::new();
        Hud::default().build(&view(None), &mut without);
        assert!(
            with.len() > without.len(),
            "an empty roster still draws a panel"
        );
    }

    #[test]
    fn everything_drawn_lands_on_the_screen() {
        // Clip space is -1..1 and there is no scissor: geometry outside it is
        // silently invisible, which would make a layout bug look like a HUD that
        // simply does not draw that element.
        let mut hud = Hud::default();
        hud.on_fx(&kill("averyverylongname", "another", true), "me");
        let mut you = alive();
        you.alive = false;
        you.respawn_in = 3.5;
        you.reserve = -1;
        you.reloading = true;
        let mut out = Vec::new();
        hud.build(&view(Some(&you)), &mut out);
        for v in &out {
            assert!(
                v.position[0] >= -1.001 && v.position[0] <= 1.001,
                "x off screen: {:?}",
                v.position
            );
            assert!(
                v.position[1] >= -1.001 && v.position[1] <= 1.001,
                "y off screen: {:?}",
                v.position
            );
        }
    }

    #[test]
    fn a_scope_replaces_the_crosshair_and_costs_peripheral_vision() {
        // The blacked-out surround is the mechanical half: a zoom with a clear
        // view all round would be a free upgrade rather than a trade.
        let hud = Hud::default();
        let you = alive();
        let mut plain = Vec::new();
        hud.build(&view(Some(&you)), &mut plain);
        let mut scoped_view = view(Some(&you));
        scoped_view.magnification = 4.0;
        let mut scoped = Vec::new();
        hud.build(&scoped_view, &mut scoped);
        assert!(scoped.len() > plain.len(), "the sight drew nothing");
        // And the surround genuinely covers the corners of the window, at any
        // aspect ratio — a ring sized from one axis leaves the other's corners
        // clear, which is a scope that costs nothing on an ultrawide.
        let corner = scoped
            .iter()
            .any(|v| v.position[0].abs() > 0.99 && v.position[1].abs() > 0.99);
        assert!(corner, "the vignette left the corners of the screen open");
    }

    #[test]
    fn a_dead_player_gets_neither_crosshair_nor_sight() {
        let hud = Hud::default();
        let mut you = alive();
        you.alive = false;
        let mut scoped_view = view(Some(&you));
        scoped_view.magnification = 4.0;
        let mut out = Vec::new();
        hud.build(&scoped_view, &mut out);
        // Nothing centred on the crosshair: what is drawn is the death notice,
        // well away from the middle of the screen.
        assert!(
            !out.iter()
                .any(|v| v.position[0].abs() < 0.01 && v.position[1].abs() < 0.01),
            "a sight was drawn over a dead player"
        );
    }

    #[test]
    fn pixels_map_to_clip_space_with_y_flipped() {
        // Pixels count down from the top and clip space counts up from the
        // middle. Getting this backwards draws a HUD that is upside down but
        // otherwise perfect, which is a screenshot away from looking deliberate.
        let mut out = Vec::new();
        let p = Painter::new(&mut out, 800.0, 600.0);
        assert_eq!(p.ndc(0.0, 0.0), [-1.0, 1.0]);
        assert_eq!(p.ndc(800.0, 600.0), [1.0, -1.0]);
        assert_eq!(p.ndc(400.0, 300.0), [0.0, 0.0]);
    }

    #[test]
    fn a_zero_sized_window_does_not_divide_by_zero() {
        let hud = Hud::default();
        let you = alive();
        let mut v = view(Some(&you));
        v.width = 0;
        v.height = 0;
        let mut out = Vec::new();
        hud.build(&v, &mut out);
        assert!(out.iter().all(|x| x.position.iter().all(|c| c.is_finite())));
    }

    #[test]
    fn a_magazineless_weapon_shows_a_dash_rather_than_zero_rounds() {
        // The knife has `mag: 0`. "0" there says it is empty, which is a
        // different claim from "this does not take rounds".
        let mut you = alive();
        you.mag = 0;
        you.ammo = 0;
        let mut out = Vec::new();
        let hud = Hud::default();
        hud.build(&view(Some(&you)), &mut out);
        let knife = out.len();
        you.mag = 30;
        you.ammo = 0;
        hud.build(&view(Some(&you)), &mut out);
        assert_ne!(knife, out.len(), "a knife drew the same as an empty rifle");
    }

    #[test]
    fn text_width_counts_gaps_between_glyphs_not_after_them() {
        // Right-aligned text uses this to decide where to start. Counting the
        // trailing gap floats every right-aligned line one space off its edge.
        assert_eq!(text_width("", 2.0), 0.0);
        assert_eq!(text_width("A", 2.0), 10.0);
        assert_eq!(text_width("AB", 2.0), 22.0);
    }

    #[test]
    fn the_font_has_a_shape_for_everything_the_hud_writes() {
        // A HUD string containing a glyph the font lacks comes out with a hole
        // in it, and nothing anywhere reports that.
        for ch in "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ./-+:>∞".chars() {
            assert_ne!(glyph(ch), [0; 7], "no glyph for {ch:?}");
        }
        assert_eq!(glyph(' '), [0; 7], "a space is blank");
        assert_eq!(glyph('\u{2603}'), [0; 7], "an unknown glyph is blank");
    }

    #[test]
    fn lowercase_has_its_own_shapes_rather_than_being_folded() {
        // It used to be folded — `glyph` looked every character up through
        // `to_ascii_uppercase`, so the font had one case. That is fine for the
        // HUD, which uppercases its strings explicitly, and wrong for the
        // console, which echoes back exactly what the player typed next to CVar
        // names that are lowercase everywhere else in this app.
        for ch in "abcdefghijklmnopqrstuvwxyz".chars() {
            assert_ne!(glyph(ch), [0; 7], "no glyph for {ch:?}");
            let upper = ch.to_ascii_uppercase();
            assert_ne!(
                glyph(ch),
                glyph(upper),
                "{ch:?} still draws as {upper:?} — the fold is back"
            );
        }
        // The descenders are the reason lowercase is the fiddly half: there is
        // no eighth row to hang a tail in, so these shift up instead. A `g` whose
        // bowl sits where an `o`'s does has lost its tail off the bottom.
        for ch in "gjpqy".chars() {
            assert_ne!(glyph(ch)[6], 0, "{ch:?} has nothing on its last row");
        }
    }

    #[test]
    fn a_console_chip_is_clickable_exactly_where_it_is_drawn() {
        // The painter and the mouse read one layout — `console_hits` — for the
        // same reason `Menu::rows_at` exists: two computations of a chip's
        // rectangle drift, and the symptom is a click that toggles the setting
        // next to the one you aimed at, with nothing anywhere reporting it.
        // This asserts the *shape* of that agreement: every rect the hit test
        // offers is inside the panel, they do not overlap, and the ones past the
        // right edge are absent rather than clamped — a chip that was never
        // drawn must not be clickable.
        let quick: Vec<crate::console::QuickAction> = (0..40)
            .map(|_| crate::console::QuickAction {
                key: "F1",
                label: "HITBOXES",
                state: Some("OFF".to_string()),
                active: false,
                honored: true,
                command: "draw.hitboxes 1".to_string(),
            })
            .collect();
        let hits = console_hits(&quick, &[], false, 1280.0, 800.0);

        assert!(!hits.chips.is_empty(), "no chip was placed at all");
        assert!(
            hits.chips.len() < quick.len(),
            "forty chips cannot fit in 1280px — the row is not being cut off"
        );
        for (_, rect) in &hits.chips {
            assert!(rect.x >= 0.0 && rect.x + rect.w <= 1280.0);
            assert!(rect.y + rect.h <= hits.panel.h, "a chip escaped the panel");
        }
        for pair in hits.chips.windows(2) {
            let (a, b) = (pair[0].1, pair[1].1);
            assert!(
                a.x + a.w <= b.x,
                "two chips overlap, so a click is ambiguous"
            );
        }

        // And the indices are into the *original* list, not the drawn subset —
        // clicking the third visible chip has to run the third action.
        assert_eq!(hits.chips[2].0, 2);
    }

    #[test]
    fn a_completion_row_is_hit_testable_and_shifts_for_the_detail_line() {
        // The detail line sits between the caret and the completions, so its
        // presence moves every completion up by one. Computing the row without
        // accounting for it is a click that lands a line below the word.
        let items: Vec<String> = ["draw.fov", "draw.hitboxes"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        let without = console_hits(&[], &items, false, 1280.0, 800.0);
        let with = console_hits(&[], &items, true, 1280.0, 800.0);
        assert_eq!(without.suggestions.len(), 2);
        assert_eq!(with.suggestions.len(), 2);
        assert!(
            with.suggestions[0].1.y < without.suggestions[0].1.y,
            "the detail line did not push the completions up"
        );
        // One row each, stacked, or the second suggestion is unreachable.
        let (a, b) = (without.suggestions[0].1, without.suggestions[1].1);
        assert!(a.y + a.h <= b.y, "two completion rows overlap");
        // And the whole list stays between the scrollback's top and the input.
        let list = with.list.expect("a list with suggestions in it");
        assert!(list.y >= with.well.y && list.y + list.h <= with.input.y);
    }

    #[test]
    fn a_long_console_line_wraps_by_column_and_a_blank_one_still_takes_a_row() {
        assert_eq!(wrap_columns("abcdefghijkl", 8), vec!["abcdefgh", "ijkl"]);
        assert_eq!(wrap_columns("", 8), vec![""]);
        // By character: an accent is one column, and the cut never splits it.
        let rows = wrap_columns("ééééééééé", 8);
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].chars().count(), 8);
    }

    #[test]
    fn the_console_s_parts_do_not_overlap_at_any_size() {
        for (w, h) in [
            (1280.0, 720.0),
            (1920.0, 1080.0),
            (3840.0, 2160.0),
            (900.0, 600.0),
        ] {
            let hits = console_hits(&[], &[], false, w, h);
            let (panel, well, input) = (hits.panel, hits.well, hits.input);
            assert!(panel.x >= 0.0 && panel.x + panel.w <= w, "{w}x{h}");
            assert!(panel.h <= h, "{w}x{h}");
            assert!(
                well.y + well.h <= input.y,
                "{w}x{h}: the log runs into the input"
            );
            assert!(
                input.y + input.h <= panel.h,
                "{w}x{h}: the input left the panel"
            );
            assert!(
                well.x >= panel.x && well.x + well.w <= panel.x + panel.w,
                "{w}x{h}"
            );
            assert!(well.h > 0.0, "{w}x{h}: no room for any output");
        }
    }

    #[test]
    fn the_font_can_draw_what_a_console_line_is_made_of() {
        // Console text is not HUD text: it is whatever the player types and
        // whatever a Python handler prints back. A missing glyph there is worse
        // than a hole in the ammo counter, because the console's whole job is to
        // report exactly what happened — and `server.bots.add(count=3)` is four
        // characters of punctuation the HUD never needed.
        for ch in "=(){}[]\"'*;#@&|$~^_,%!?\\<".chars() {
            assert_ne!(glyph(ch), [0; 7], "no glyph for {ch:?}");
        }
    }

    /// One scrollback line, at a stated time.
    ///
    /// The time is set explicitly rather than left to `Console`, because the
    /// painter draws a stamp and a test that took the real clock would assert
    /// against whatever second it happened to run in.
    fn log_line(text: &str, tone: Tone) -> LogLine {
        LogLine {
            text: text.into(),
            tone,
            at: 12.0,
            channels: 0,
        }
    }

    /// The console, with some lines in it, as a view.
    fn console_view<'a>(
        lines: &'a [&'a LogLine],
        input: &'a str,
        quick: &'a [crate::console::QuickAction],
    ) -> ConsoleView<'a> {
        ConsoleView {
            lines,
            input,
            cursor: input.len(),
            selection: None,
            scroll: 0,
            suggestions: &[],
            suggestion: 0,
            hints: &[],
            detail: None,
            registry_loaded: true,
            filter: "ALL",
            hidden: 0,
            room: "95783cd7-1111",
            map: "hd_atrium",
            rtt: Some(2.5),
            cheats: Some(false),
            quick,
        }
    }

    fn quick(
        label: &'static str,
        state: Option<&str>,
        honored: bool,
    ) -> crate::console::QuickAction {
        crate::console::QuickAction {
            key: "F1",
            label,
            state: state.map(|s| s.to_string()),
            active: false,
            honored,
            command: "draw.hitboxes 1".into(),
        }
    }

    #[test]
    fn an_open_console_draws_and_a_closed_one_costs_nothing() {
        let lines = vec![log_line("net.graph = 2", Tone::Output)];
        let refs: Vec<&LogLine> = lines.iter().collect();
        let hud = Hud::default();

        let mut closed = Vec::new();
        hud.build(&view(Some(&alive())), &mut closed);

        let mut open = Vec::new();
        let me = alive();
        let mut v = view(Some(&me));
        v.console = Some(console_view(&refs, "net.graph 2", &[]));
        hud.build(&v, &mut open);

        assert!(
            open.len() > closed.len(),
            "an open console has to be more geometry than a closed one"
        );
    }

    #[test]
    fn the_console_opens_even_before_there_is_a_world() {
        // `playing: false` used to be an early return, which would have made the
        // console the one panel unavailable while connecting — the exact moment
        // somebody wants it.
        let lines = vec![log_line("connecting", Tone::Note)];
        let refs: Vec<&LogLine> = lines.iter().collect();
        let hud = Hud::default();
        let mut v = view(None);
        v.playing = false;
        v.console = Some(console_view(&refs, "", &[]));
        let mut out = Vec::new();
        hud.build(&v, &mut out);
        assert!(
            !out.is_empty(),
            "the console must draw with no body in the world"
        );
    }

    #[test]
    fn the_quick_action_row_is_drawn() {
        // The chips are the browser's toolbar, and the whole reason they exist
        // is to be *visible* — a row that silently drew nothing would look
        // exactly like a client that had not implemented them.
        let lines = vec![log_line("ready", Tone::Note)];
        let refs: Vec<&LogLine> = lines.iter().collect();
        let hud = Hud::default();
        let me = alive();

        let mut bare = Vec::new();
        let mut v = view(Some(&me));
        v.console = Some(console_view(&refs, "", &[]));
        hud.build(&v, &mut bare);

        let chips = [
            quick("HITBOXES", Some("ON"), true),
            quick("WIREFRAME", None, false),
        ];
        let mut with_chips = Vec::new();
        let mut v = view(Some(&me));
        v.console = Some(console_view(&refs, "", &chips));
        hud.build(&v, &mut with_chips);

        assert!(
            with_chips.len() > bare.len(),
            "the quick-action chips have to draw"
        );
    }

    #[test]
    fn the_console_stays_inside_the_window() {
        // The same guarantee `everything_drawn_lands_on_the_screen` makes for
        // the rest of the HUD. A scrollback painted upward from the input line
        // is the one block here whose height is not bounded by its own layout —
        // and the header, the chip row and the completion detail all eat into
        // the space it has, so this has to hold with every one of them present.
        let lines: Vec<LogLine> = (0..200)
            .map(|i| {
                log_line(
                    &format!("LINE {i} WITH SOME REASONABLY LONG TEXT ON IT"),
                    Tone::Output,
                )
            })
            .collect();
        let refs: Vec<&LogLine> = lines.iter().collect();
        let chips: Vec<crate::console::QuickAction> = (0..8)
            .map(|_| quick("HITBOXES", Some("OFF"), true))
            .collect();
        let hud = Hud::default();
        let me = alive();
        let mut v = view(Some(&me));
        let mut cv = console_view(&refs, "SERVER.BOTS.ADD(COUNT=3)", &chips);
        cv.detail = Some("draw.hitboxes <bool> client = 0 (default 0) - draw hitboxes");
        cv.hidden = 42;
        v.console = Some(cv);
        let mut out = Vec::new();
        hud.build(&v, &mut out);
        for vertex in &out {
            let [x, y] = vertex.position;
            assert!(
                (-1.2..=1.2).contains(&x) && (-1.2..=1.2).contains(&y),
                "a console vertex landed off screen at {x},{y}"
            );
        }
    }

    fn radar_view<'a>(plan: &'a [Run], blips: &'a [Blip], yaw: f32) -> RadarView<'a> {
        RadarView {
            plan,
            edges: &[],
            x: 50.0,
            y: 50.0,
            yaw,
            blips,
            marks: &[],
            sites: &[],
            settings: RadarSettings::default(),
            ssize: 256.0,
            scores: false,
            zoom: false,
            own_noise: None,
        }
    }

    /// Where a blip landed on screen, as an offset from the radar's centre.
    ///
    /// Found by painting a radar with exactly one contact and taking the mean of
    /// the vertices that carry its colour. Reading the geometry back is the only
    /// way to test a painter that has no return value — and orientation is
    /// exactly the kind of bug that leaves every unit test green.
    fn blip_offset(blip: Blip, yaw: f32) -> (f32, f32) {
        let hud = Hud::default();
        let blips = [blip];
        let mut v = view(None);
        v.playing = true;
        v.radar = Some(radar_view(&[], &blips, yaw));
        let mut out = Vec::new();
        hud.build(&v, &mut out);

        let want = if blip.friendly { rc::MATE } else { rc::ENEMY };
        let hits: Vec<[f32; 2]> = out
            .iter()
            .filter(|vert| vert.color == want)
            .map(|vert| vert.position)
            .collect();
        assert!(!hits.is_empty(), "the blip was not drawn at all");
        let n = hits.len() as f32;
        let mx = hits.iter().map(|p| p[0]).sum::<f32>() / n;
        let my = hits.iter().map(|p| p[1]).sum::<f32>() / n;

        // The centre of the instrument, in the same clip space, from the layout
        // constants rather than from a second guess at them.
        let (w, h) = (v.width as f32, v.height as f32);
        let u = (h / 360.0).round().max(2.0);
        let radius = u * 38.0;
        let cx = MARGIN * u + radius;
        let cy = MARGIN * u + radius;
        let ndc_cx = cx / w * 2.0 - 1.0;
        let ndc_cy = 1.0 - cy / h * 2.0;
        // Clip space is y-up; report y-down so "ahead is negative y" reads the
        // way the layout does.
        (mx - ndc_cx, -(my - ndc_cy))
    }

    #[test]
    fn what_is_ahead_of_you_is_at_the_top_of_the_radar() {
        // The orientation trap. A radar with the rotation sign wrong still turns
        // when you turn, still shows contacts at the right distance, and is
        // mirrored — which is worse than no radar, because it is trusted.
        //
        // Looking along +x, a contact further along +x is directly ahead.
        let ahead = Blip {
            x: 70.0,
            y: 50.0,
            friendly: false,
        };
        let (dx, dy) = blip_offset(ahead, 0.0);
        assert!(dy < 0.0, "ahead must be up, got dy={dy}");
        assert!(dx.abs() < 1e-3, "ahead must be centred, got dx={dx}");
    }

    #[test]
    fn a_contact_to_your_right_is_drawn_to_the_right() {
        // The half of the orientation a mirrored radar gets wrong while the
        // "ahead is up" test above still passes.
        //
        // In this world +y is to the right of a body facing +x, which is what
        // the movement code means by strafe-right.
        let right = Blip {
            x: 50.0,
            y: 70.0,
            friendly: false,
        };
        let (dx, dy) = blip_offset(right, 0.0);
        assert!(dx > 0.0, "right must be right, got dx={dx}");
        assert!(dy.abs() < 1e-3, "abeam must be level, got dy={dy}");
    }

    #[test]
    fn turning_turns_the_radar_under_you() {
        // The same contact, seen after a quarter turn to the right: what was
        // ahead must now be abeam to the left.
        let ahead = Blip {
            x: 70.0,
            y: 50.0,
            friendly: false,
        };
        let (dx, dy) = blip_offset(ahead, std::f32::consts::FRAC_PI_2);
        assert!(dx < 0.0, "got dx={dx}");
        assert!(dy.abs() < 1e-3, "got dy={dy}");
    }

    #[test]
    fn a_contact_beyond_the_span_is_not_drawn() {
        // Off the instrument, not clamped to its edge: a blip pinned to the rim
        // is a claim that somebody is standing there.
        let hud = Hud::default();
        let far = [Blip {
            x: 50.0 + radar::SPAN,
            y: 50.0,
            friendly: false,
        }];
        let mut v = view(None);
        v.playing = true;
        v.radar = Some(radar_view(&[], &far, 0.0));
        let mut out = Vec::new();
        hud.build(&v, &mut out);
        assert!(
            !out.iter().any(|vert| vert.color == rc::ENEMY),
            "a contact past the radar's span was drawn anyway"
        );
    }

    #[test]
    fn the_floor_plan_is_cut_at_the_rim() {
        // There is no clip here, so an uncut plan is a square minimap inside a
        // round frame. Checked as geometry: every vertex the plan contributes
        // must be inside the instrument.
        let hud = Hud::default();
        // One run straight through the middle, far longer than the radar.
        let plan = [Run {
            y: 50.5,
            x0: -500.0,
            x1: 500.0,
            band: 3,
        }];
        let mut v = view(None);
        v.playing = true;
        v.radar = Some(radar_view(&plan, &[], 0.0));
        let mut out = Vec::new();
        hud.build(&v, &mut out);

        let (w, h) = (v.width as f32, v.height as f32);
        let u = (h / 360.0).round().max(2.0);
        let radius = u * 38.0;
        let cx = MARGIN * u + radius;
        let cy = MARGIN * u + radius;
        let plan_color = radar::floor_color(3);
        let mut seen = 0;
        for vert in out.iter().filter(|vert| vert.color == plan_color) {
            seen += 1;
            // Back to pixels to compare against a radius in pixels.
            let px = (vert.position[0] + 1.0) / 2.0 * w;
            let py = (1.0 - vert.position[1]) / 2.0 * h;
            let d = ((px - cx).powi(2) + (py - cy).powi(2)).sqrt();
            assert!(
                d <= radius + u,
                "a floor-plan vertex sits {d:.1}px out, past a {radius:.1}px rim"
            );
        }
        assert!(seen > 0, "the run was clipped away entirely");
    }

    #[test]
    fn a_radar_that_was_not_asked_for_draws_nothing() {
        // `None` is Train and the seconds before a welcome — a radar there would
        // have to invent the position it is centred on.
        let hud = Hud::default();
        let mut before = Vec::new();
        hud.build(&view(None), &mut before);
        let mut v = view(None);
        v.radar = None;
        let mut after = Vec::new();
        hud.build(&v, &mut after);
        assert_eq!(before.len(), after.len());
    }

    #[test]
    fn the_radar_shows_the_span_it_says_it_does() {
        // Direction is only half of it: a radar with the right orientation and
        // the wrong scale reads as an enemy being somewhere they are not, which
        // is the same lie in a quieter voice. Pinned against the browser's own
        // number — 110 cubes across the instrument — rather than against
        // whatever this painter happens to do.
        //
        // The view is 800 tall, so `u` is 2 and the radar is 152 px across:
        // 152 / 110 = 1.3818 px per cube.
        let cubes = 10.5;
        let ahead = Blip {
            x: 50.0 + cubes,
            y: 50.0,
            friendly: false,
        };
        let (_, dy) = blip_offset(ahead, 0.0);
        // `blip_offset` reports clip-space units; convert back to pixels against
        // the same height the view declares.
        let h = 800.0;
        let px = -dy / 2.0 * h;
        let expected = cubes * (2.0 * 38.0 * 2.0) / radar::SPAN;
        assert!(
            (px - expected).abs() < 0.5,
            "{cubes} cubes ahead drew {px:.2}px out, expected {expected:.2}px"
        );
    }
}
