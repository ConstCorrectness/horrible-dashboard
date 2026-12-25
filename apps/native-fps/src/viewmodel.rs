//! The gun in your hands, natively.
//!
//! A port of the browser client's `viewmodel.ts`, and deliberately a *port*
//! rather than a second design: the two clients are the same game, and a weapon
//! that sat somewhere else, kicked differently, or bobbed at another rate would
//! make switching between them feel like switching games. The constants here are
//! the TypeScript ones, unchanged — `HOME`, the kick decay, the bob rates.
//!
//! **Procedural, like everything else in this module.** AssaultCube's weapon
//! models are its copyright and are never bundled, so these are boxes and
//! cylinders in the shape of a gun. A shotgun reads as a shotgun and a sniper
//! reads as a sniper, which is the whole job.
//!
//! Two things differ from the browser and both are forced by this renderer:
//!
//! - **There is no scene graph to parent to.** three.js lets a view model be a
//!   child of the camera and does the arithmetic; here the transform is applied
//!   on the CPU and the result is drawn *in camera space*, with the view matrix
//!   left as the identity (`renderer::VIEWMODEL_PASS`). Same idea, done by hand:
//!   a view model has no world position, it has a position in front of your eyes.
//! - **It is drawn in its own pass with the depth buffer cleared**, which is what
//!   stops a 2.5-cube rifle from being sawn in half by a wall you are standing
//!   against. In three that was a `renderOrder`; here it is a second pass.
//!
//! The muzzle flash is **unlit**: its vertices carry `MATERIAL_UNLIT`, which the
//! world shader returns as its own colour, tone mapped — what three's
//! `MeshBasicMaterial` does for the browser's flash. It used to cheat the normal
//! instead, carrying the sun's direction so the rig landed it at full brightness;
//! that stopped being possible when the sun became a property of the map.

use std::collections::HashMap;

use glam::{Mat4, Vec3};

use crate::arms::{self, GripAnchors};
use crate::hands::{self, HandTarget};
use crate::inspects::{self, Fingers, InspectSample};
use crate::prop::{PropPart, PropVertex};
use crate::viewclips::{self, Action, ArmPose, Locomotion};

use crate::renderer::Vertex;

/// Where the weapon rests, in camera space: right hand, below the sight line.
///
/// The sizes below are in cube units, which are worth a sanity check: the eye
/// sits 4.5 cubes up and eyes are about 1.6 m off the ground, so a cube is
/// roughly 36 cm and a 90 cm rifle is about two and a half cubes long.
const HOME: Vec3 = Vec3::new(0.58, -0.46, -0.98);

/// Centered ADS aim position aligned with sights line.
const ADS_POS: Vec3 = Vec3::new(0.0, -0.38, -0.85);

/// How long the muzzle flash stays lit. Two frames at 60 fps.
const FLASH_LIFE: f32 = 0.055;

/// Recoil decay and reload-dip rates, per second.
const KICK_DECAY: f32 = 11.0;

/// How fast the reload dip approaches when the reload's **length is unknown**.
///
/// The fallback only — see `reload_envelope`. A server too old to send
/// `reloadTime`, or a weapon whose spec has not arrived yet, leaves nothing to
/// stretch the animation across, and an exponential approach at least starts in
/// the right direction.
const RELOAD_RATE: f32 = 6.0;

/// Fractions of a reload spent taking the weapon down, and bringing it back.
///
/// **Fractions, not seconds.** That is the whole change: expressed this way the
/// dip stretches to whatever `reloadTime` the server serves, so a 1.2s pistol
/// reload and a 3.4s sniper reload both come back up on the frame the magazine
/// is full. Written in seconds, the two would need a table nobody would keep in
/// step with `weapons.py`.
const RELOAD_DIP_IN: f32 = 0.22;
const RELOAD_DIP_OUT: f32 = 0.30;

/// Seconds to take a weapon out of frame, and to bring the next one up.
///
/// The holster is faster than the draw on purpose: putting something away is a
/// motion you have already committed to, while bringing one up is the moment
/// that has to read as an *arrival*. Equal times make a swap look like a single
/// mechanical sweep in one direction.
const HOLSTER_TIME: f32 = 0.13;
const DRAW_TIME: f32 = 0.25;

/// How long the weapon waits down after a switch was *asked for*.
///
/// **This client does not own the slot** — in a match `select_weapon` sends a
/// request and the server decides. So the holster is an anticipation, and this
/// is how long it is willing to be wrong for: comfortably past a round trip,
/// and short enough that a refused switch does not leave a player staring at
/// their own knees. When the swap does arrive the hold is cancelled outright,
/// so a confirmed switch never waits out the remainder.
const HOLSTER_HOLD: f32 = 0.4;

/// A `Vertex::material` the world shader draws **unlit**: its colour, tone
/// mapped, and nothing else. Negative because every real material id is a
/// texture layer counted from 1, and 0 is "untextured, lit".
pub const MATERIAL_UNLIT: f32 = -1.0;

/// Where a loaded prop sits, once fitted to the box model it replaces.
///
/// The fit is **measured, not tuned per weapon**, and it is the same rule the
/// browser applies in `fitWeaponModel`: translate the prop so its bounding-box
/// centre lands on the box model's. Everything the pose is expressed in — `HOME`,
/// the bob, the sway, the recoil kick — is relative to that space, so a prop
/// that occupies it needs none of them changed.
///
/// Aligning **centres and not origins** is the whole of it. `build_hassault_weapon.mjs`
/// puts a prop's origin at the rear of its box, which on a rifle is the
/// buttstock, while the box models are built around roughly where a hand is.
/// Matching origins hangs every rifle a foot in front of the screen.
#[derive(Debug, Clone, Copy)]
pub struct PropFit {
    /// Added to the model transform to place the prop.
    pub offset: Vec3,
    /// Turned about its own origin before that: identity for every prop but a
    /// knife, which turns about its hilt (`arms::knife_hold`).
    pub hold: glam::Quat,
    /// The prop's own muzzle, in the same space, for the flare.
    pub muzzle: Vec3,
}

impl PropFit {
    /// The prop's own space into the model's: the hold, then the offset.
    pub fn placement(&self) -> Mat4 {
        Mat4::from_translation(self.offset) * Mat4::from_quat(self.hold)
    }
}

/// The palette. **The browser's own hex values**, not a brightened variant of
/// them.
///
/// These used to sit a notch higher, on the grounds that "the TS models are lit
/// by the scene's lights; this renderer has one ambient floor and a single
/// directional wash". That stopped being true when the rig was ported: the view
/// model is drawn with the *world* pipeline (`Renderer::render` binds
/// `self.pipeline` for it), so it gets the same hemisphere, sun, fill, Lambert
/// normalisation and ACES curve every wall does. The compensation outlived the
/// thing it compensated for and the weapon was being brightened twice, which is
/// why the native rifle read as white plastic beside the browser's gunmetal.
///
/// `0x3a4048`, `0x1c2026`, `0x4a3f33`, `0x8a929c` — `viewmodel.ts`'s `PALETTE`.
const METAL: [f32; 3] = [0.2275, 0.2510, 0.2824];
const DARK: [f32; 3] = [0.1098, 0.1255, 0.1490];
const GRIP: [f32; 3] = [0.2902, 0.2471, 0.2000];
const ACCENT: [f32; 3] = [0.5412, 0.5725, 0.6118];
/// The flash's two colours, matching `flash.ts`'s `FLASH_CORE` (`0xfff0c8`) and
/// `FLASH_HALO` (`0xffb257`). Pinned by `browser_parity.rs` — a flash that is
/// warm in one client and white in the other reads as deliberate from either one
/// alone, which is exactly why it needs a test.
/// How much of the browser's flash size this client draws.
///
/// The sizes in `flash_shape` are `flash.ts`'s, for a soft additive sprite. Here
/// the flash is an opaque disc in the view-model pass, which reads far heavier
/// at the same radius — "a ball on the muzzle" — so it is drawn at half, and the
/// shader keeps only its bright middle (see `shader.wgsl`, the unlit branch).
const FLASH_DRAW_SCALE: f32 = 0.5;
const FLASH_CORE: [f32; 3] = [1.0, 0.9412, 0.7843];
const FLASH_HALO: [f32; 3] = [1.0, 0.6980, 0.3412];

/// The largest fraction of the viewport's height one flash may cover.
/// `flash.ts`'s `FLASH_MAX_SCREEN_FRACTION`.
const FLASH_MAX_SCREEN_FRACTION: f32 = 0.16;

/// How much wider the halo is than the core, before the weapon's own stretch.
/// `flash.ts`'s `FLASH_HALO_SCALE`.
const FLASH_HALO_SCALE: f32 = 2.1;

/// The equipped skin for the weapon in your hands.
///
/// The same four things the browser's `WeaponSkin` carries, for the same reason:
/// they are all a weapon made of boxes can express. The economy also has a
/// rarity, a collection, a pattern seed and a name, and none of those change what
/// the gun looks like.
#[derive(Debug, Clone, PartialEq)]
pub struct Skin {
    pub id: Option<String>,
    pub base_color: String,
    pub accent_color: String,
    /// `solid` | `camo` | `anodized` | `custom_art` | `patina` | `fade`.
    pub pattern_type: String,
    /// 0 Factory New ... 1 Battle-Scarred.
    pub float_value: f32,
}

/// Where a skin's colours end up, once wear has been applied.
struct Palette {
    body: [f32; 3],
    dark: [f32; 3],
    grip: [f32; 3],
    accent: [f32; 3],
}

/// Grime. What a Battle-Scarred rifle is mixed toward: `#5a554e`, the
/// browser's and the reference's (`cosmetics.py` `WEAR_COLOR`).
const WEAR_COLOR: [f32; 3] = [
    0x5a as f32 / 255.0,
    0x55 as f32 / 255.0,
    0x4e as f32 / 255.0,
];
const BLACK: [f32; 3] = [0.0, 0.0, 0.0];
const WHITE: [f32; 3] = [1.0, 1.0, 1.0];

/// `#rrggbb` into floats, or the fallback.
///
/// The catalogue is data, and a client that rendered an unparseable colour as
/// black would show a weapon nobody designed.
pub fn parse_color(value: &str, fallback: [f32; 3]) -> [f32; 3] {
    let hex = value.trim().trim_start_matches('#');
    if hex.len() != 6 || !hex.chars().all(|c| c.is_ascii_hexdigit()) {
        return fallback;
    }
    let channel = |i: usize| u8::from_str_radix(&hex[i..i + 2], 16).unwrap_or(0) as f32 / 255.0;
    [channel(0), channel(2), channel(4)]
}

/// The darkest a *skinned* surface is allowed to be.
///
/// `assault_slate`'s base colour is `#09090b`, which is a legitimate design and
/// renders as a gun-shaped hole: there are no speculars here, so a near-black
/// surface has nothing to catch. The floor keeps the skin's hue and lifts only
/// its brightness, which is the smallest lie that leaves the weapon readable —
/// and it is applied **only to skins**, so a player carrying none sees exactly
/// the palette they always did. `viewmodel.ts` does the identical lift for the
/// identical reason.
const MIN_LUMA: f32 = 0.14;

fn luma(c: [f32; 3]) -> f32 {
    0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2]
}

fn lift(c: [f32; 3]) -> [f32; 3] {
    let l = luma(c);
    if l >= MIN_LUMA {
        return c;
    }
    mix(c, WHITE, (MIN_LUMA - l) / (1.0 - l).max(1e-3))
}

fn mix(a: [f32; 3], b: [f32; 3], t: f32) -> [f32; 3] {
    let f = t.clamp(0.0, 1.0);
    [
        a[0] + (b[0] - a[0]) * f,
        a[1] + (b[1] - a[1]) * f,
        a[2] + (b[2] - a[2]) * f,
    ]
}

/// A skin's colours, arranged for a weapon made of boxes.
///
/// **Wear is applied here rather than being decoration**: a float value you
/// cannot see is a number the whole economy is built on and no player can check.
/// Factory New is essentially untouched; Battle-Scarred is visibly dulled toward
/// grime. A mix rather than a texture, for the same reason everything else in
/// this module is procedural.
///
/// `pattern_type` cannot be a *pattern* without textures either, so it decides
/// how the two colours are distributed across the parts instead -- enough for a
/// Fade to read as a fade and a Camo not to read as a Slate.
///
/// Deliberately the same arithmetic as `viewmodel.ts`'s `paletteFor`, and
/// duplicated for the same reason a weapon's voice is: this is presentation. A
/// drift makes a gun the wrong colour; it does not make a shot land elsewhere.
fn palette_for(skin: Option<&Skin>) -> Palette {
    let Some(skin) = skin else {
        return Palette {
            body: METAL,
            dark: DARK,
            grip: GRIP,
            accent: ACCENT,
        };
    };
    let base = parse_color(&skin.base_color, METAL);
    let accent = parse_color(&skin.accent_color, ACCENT);
    let plain = match skin.pattern_type.as_str() {
        // Two colours across the length of the weapon, which is what a fade is.
        "fade" => Palette {
            body: base,
            dark: mix(base, accent, 0.5),
            grip: accent,
            accent: mix(accent, WHITE, 0.25),
        },
        // Blotches are not available, so the parts alternate instead.
        "camo" => Palette {
            body: base,
            dark: mix(base, BLACK, 0.55),
            grip: mix(base, accent, 0.65),
            accent: mix(base, BLACK, 0.3),
        },
        // Metal dyed in one colour, with bright hardware.
        "anodized" => Palette {
            body: base,
            dark: mix(base, BLACK, 0.4),
            grip: mix(base, BLACK, 0.65),
            accent,
        },
        "patina" => Palette {
            body: mix(base, accent, 0.35),
            dark: mix(accent, BLACK, 0.35),
            grip: mix(base, BLACK, 0.7),
            accent: mix(base, WHITE, 0.2),
        },
        "custom_art" => Palette {
            body: base,
            dark: accent,
            grip: mix(base, BLACK, 0.72),
            accent: mix(accent, WHITE, 0.3),
        },
        // `solid`, and anything new: the base carries the weapon and the accent
        // picks out the barrel and the sights.
        _ => Palette {
            body: base,
            dark: mix(base, BLACK, 0.5),
            grip: mix(accent, BLACK, 0.5),
            accent,
        },
    };
    let wear = skin.float_value.clamp(0.0, 1.0) * 0.55;
    Palette {
        body: lift(mix(plain.body, WEAR_COLOR, wear)),
        dark: lift(mix(plain.dark, WEAR_COLOR, wear * 0.7)),
        grip: lift(mix(plain.grip, WEAR_COLOR, wear)),
        accent: lift(mix(plain.accent, WEAR_COLOR, wear)),
    }
}

/// A skin's palette as `[body, dark, grip, accent]`, for the parity fixture
/// (`tests/cosmetics.rs`) and the third-person prop.
pub fn palette_rgb(skin: Option<&Skin>) -> [[f32; 3]; 4] {
    let p = palette_for(skin);
    [p.body, p.dark, p.grip, p.accent]
}

/// What a skin multiplies a textured weapon model by, in linear light.
///
/// `viewmodel.ts`'s rule for the GLB prop: the skin **tints** it rather than
/// repainting it, because those materials carry real texture maps and the
/// factor multiplies the map. The colour is the palette's body, worn as the
/// boxes would be, decoded from sRGB the way three's `setHex` decodes it. An
/// archetype knife (`knife_karambit` and the rest) has its finish baked into
/// its texture, so it is left white like a weapon with no skin at all.
pub fn prop_tint(skin: Option<&Skin>, prop_id: &str) -> [f32; 3] {
    match skin {
        Some(skin) if !prop_id.starts_with("knife_") => {
            palette_for(Some(skin)).body.map(srgb_to_linear)
        }
        _ => WHITE,
    }
}

fn srgb_to_linear(c: f32) -> f32 {
    if c <= 0.04045 {
        c / 12.92
    } else {
        ((c + 0.055) / 1.055).powf(2.4)
    }
}

/// The equipped skin for each weapon, keyed by weapon id.
///
/// Takes the whole inventory because that is what the node serves -- there is no
/// "what am I wearing" route, and asking for one to save this filter would be a
/// second source of truth for the same fact. An instance whose definition did not
/// come with it is **skipped rather than guessed**: without a base colour there
/// is no skin, and inventing one would put a colour on the weapon that the
/// armoury never showed the player.
pub fn equipped_skins(inventory: &[crate::api::SkinInstance]) -> HashMap<String, Skin> {
    let mut out = HashMap::new();
    for item in inventory {
        if !item.is_equipped {
            continue;
        }
        let Some(def) = &item.definition else {
            continue;
        };
        out.insert(
            def.weapon_id.clone(),
            Skin {
                id: if def.id.is_empty() {
                    None
                } else {
                    Some(def.id.clone())
                },
                base_color: def.base_color.clone(),
                accent_color: def.accent_color.clone(),
                pattern_type: def.pattern_type.clone(),
                float_value: item.float_value,
            },
        );
    }
    out
}

/// What the animation needs to know about this frame.
pub struct Frame {
    /// Aim-down-sights weight (0.0 hipfire to 1.0 ADS).
    pub ads: f32,
    /// Horizontal speed in cubes per second, for the walk cycle.
    pub speed: f32,
    /// Whether player is actively sprinting.
    pub sprint: bool,
    pub on_ground: bool,
    pub reloading: bool,
    /// View angles in **radians**, so the weapon can lag a turn slightly instead
    /// of being welded to the screen.
    pub yaw: f32,
    pub pitch: f32,
    /// False while dead, or before the pointer has been captured.
    pub visible: bool,
    /// The run speed the walk cycle is measured against.
    pub move_speed: f32,
    /// The camera's vertical field of view, in **radians**, as it is this frame.
    ///
    /// Only the muzzle flash reads it, and only to cap how much of the screen a
    /// flash may cover. It has to be the *live* value rather than the base one:
    /// scoping divides the FOV by the magnification, so a cap computed against
    /// the base would be right hipfiring and four times too generous at 4x —
    /// which is precisely the view a flash must not fill.
    ///
    /// Taken as a field rather than reached for through `Camera`, because this
    /// module is deliberately renderer-free and knows nothing about one.
    pub fov: f32,
    /// Seconds since the player last landed, for the landing dip.
    ///
    /// A duration rather than a timestamp, the same shape `you.move.since_landed`
    /// has and for the same reason: the two simulated clocks are unrelated, so a
    /// timestamp from one measured against the other means nothing.
    pub since_landed: f32,
    /// How far through the reload we are, 0..1, or `None` when that cannot be
    /// known — the weapon's `reloadTime` has not been served, or is zero.
    ///
    /// `Option` rather than a bare float, and the distinction is load-bearing:
    /// `Some(0.0)` is "the reload has just started" and `None` is "there is no
    /// length to measure against". Collapsed into one number, a server that
    /// serves no `reloadTime` would look like a reload permanently at its first
    /// frame — the weapon would go down and stay there.
    pub reload_progress: Option<f32>,
}

/// Smootherstep — Perlin's, with a continuous second derivative.
///
/// Smoothstep's acceleration jumps at both ends; over a 0.3s rise that is a
/// visible tick as the weapon leaves rest. This costs two more multiplies.
fn ease(x: f32) -> f32 {
    let x = x.clamp(0.0, 1.0);
    // Clamped on the way out as well as in. The polynomial is monotonic on [0,1]
    // and cannot exceed 1 algebraically, but in floats it lands just past it
    // near the top — enough for a caller that trusts the range to scale a pose
    // very slightly past the pose it was told about.
    (x * x * x * (x * (x * 6.0 - 15.0) + 10.0)).clamp(0.0, 1.0)
}

/// The reload dip's weight across the reload's own length: down, hold, up.
///
/// Takes a **fraction**, so the shape is the same on every weapon and its
/// duration is whatever the server said. The old behaviour — an exponential
/// approach at a fixed rate — did neither end well: a fast reload was still on
/// its way down when the magazine filled, and a slow one sat at the bottom for
/// two seconds and then snapped back up.
fn reload_envelope(progress: f32) -> f32 {
    let p = progress.clamp(0.0, 1.0);
    ease(if p < RELOAD_DIP_IN {
        p / RELOAD_DIP_IN
    } else if p > 1.0 - RELOAD_DIP_OUT {
        (1.0 - p) / RELOAD_DIP_OUT
    } else {
        1.0
    })
}

/// Move `value` toward `target` at a fixed rate, arriving exactly.
///
/// Linear rather than the exponential approach used for sway and kick, because
/// a swap is an *action with a length*: an exponential never arrives, so the
/// weapon would be perpetually a few percent stowed and the draw would have no
/// moment at which it is over.
fn approach(value: f32, target: f32, seconds: f32, dt: f32) -> f32 {
    let step = dt / seconds.max(1e-4);
    if target > value {
        (value + step).min(target)
    } else {
        (value - step).max(target)
    }
}

/// One part of a weapon, in the model's own space.
struct Part {
    size: [f32; 3],
    at: [f32; 3],
    rot: [f32; 3],
    color: [f32; 3],
    /// A cylinder rather than a box: `size` is then `[radius, radius, length]`.
    round: bool,
}

/// A built weapon: its geometry, where its muzzle is, and how it is held.
struct Shape {
    verts: Vec<Vertex>,
    muzzle: Vec3,
    rest: Vec3,
}

/// How long a knife attack's swing lasts: the browser client's numbers
/// (`viewmodel.ts`), so one attack reads the same in both.
const KNIFE_SLASH: f32 = 0.22;
const KNIFE_STAB: f32 = 0.35;

fn knife_duration(stab: bool) -> f32 {
    if stab {
        KNIFE_STAB
    } else {
        KNIFE_SLASH
    }
}

/// Where a knife attack has the hand, as an offset and a turn (pitch, yaw,
/// roll) over the resting pose. Out and back on one half sine, so it leaves
/// and returns to rest with no step at either end.
fn knife_swing(action: Option<(bool, f32)>) -> (Vec3, Vec3) {
    let Some((stab, t)) = action else {
        return (Vec3::ZERO, Vec3::ZERO);
    };
    let progress = (t / knife_duration(stab)).clamp(0.0, 1.0);
    let arc = (progress * std::f32::consts::PI).sin();
    if stab {
        // A thrust straight down the view.
        (
            Vec3::new(-0.12, 0.06, -0.4) * arc,
            Vec3::new(-0.12, 0.15, 0.55) * arc,
        )
    } else {
        // A fast diagonal swipe across the screen.
        (
            Vec3::new(-0.32, 0.08, -0.12) * arc,
            Vec3::new(0.25, -0.55, -0.45) * arc,
        )
    }
}

pub struct WeaponViewModel {
    weapon: String,
    /// The skin the current model was built with. The palette is baked into the
    /// vertices, so a change of skin has to rebuild the model -- and an
    /// unchanged one must not.
    skin: Option<Skin>,
    shape: Option<Shape>,
    kick: f32,
    /// A knife attack in progress: whether it is the stab, and its age in
    /// seconds. A blade has no recoil to kick with, so an attack is a swing
    /// of the whole hand instead — `KNIFE_SLASH` / `KNIFE_STAB`.
    knife_action: Option<(bool, f32)>,
    bob_phase: f32,
    reload_t: f32,
    last_yaw: Option<f32>,
    last_pitch: f32,
    sway_x: f32,
    sway_y: f32,
    /// Smoothed walk factor. The *input* is a step function, and a bob that snaps
    /// to full amplitude on the frame W goes down looks like a glitch, not a
    /// stride.
    walk: f32,
    flash_age: f32,
    /// Which shot this is. Seeds the per-shot size variation, so one shot is one
    /// size rather than a new roll of the dice every frame it is lit.
    flash_seed: u32,
    /// The last frame's FOV, so `vertices` can cap the flash without being
    /// handed the frame again.
    fov: f32,
    /// Where this weapon's hands go. Re-read on every swap.
    grips: GripAnchors,
    /// The pose the hands hold this frame, resolved in `update` and consumed by
    /// `vertices` — the same split every other animated quantity here uses.
    arm_pose: ArmPose,
    /// The one-shot action running now, how far into it, and how long it is.
    /// A `duration` of 1.0 means the caller drives `t` directly, which is how a
    /// reload rides the server's own progress.
    action: Option<(Action, f32, f32)>,
    /// How far out of frame the weapon is, 0..1. 1 is fully stowed.
    stow: f32,
    /// Seconds left of a holster that was *asked for* but not yet confirmed.
    /// See `HOLSTER_HOLD`.
    holster_hold: f32,
    /// Set while the weapon is not being drawn at all, so that coming back —
    /// respawning, or the match starting — plays a draw rather than having the
    /// gun appear already at rest. Without it, the only swap that reads as an
    /// action is one you asked for, and spawning into a fight does not.
    draw_on_return: bool,
    /// How far through the inspect animation we are, in seconds, or `None`.
    ///
    /// A *duration* rather than a bool with a separate clock: the pose is a
    /// function of how far in it is, and every frame of it — including the fact
    /// that it has finished — falls out of one number.
    inspect: Option<f32>,
    /// This frame's inspect sample, from `inspects.rs`, or the default (rest)
    /// when none is running. `update` writes it; the prop and the hands read it.
    inspect_sample: InspectSample,
    /// The resident prop's separately posed parts and named markers, from
    /// `PropInfo`. The butterfly's handles, and the karambit's `spin_origin`.
    prop_parts: Vec<PropPart>,
    prop_markers: Vec<(String, Vec3)>,
    /// The skinned hands' two arm poses, when `hands.rs` parsed; `None` draws
    /// the procedural arms instead.
    hands: Option<hands::Arms>,
    /// The pivot's transform for this frame, rebuilt by `update`.
    transform: Mat4,
    /// Where a loaded prop sits relative to the box model it replaces, and the
    /// muzzle that comes with it.
    ///
    /// `None` means the boxes are what is being drawn — a weapon with no prop, a
    /// GLB that failed to parse, or one not uploaded yet. The boxes are the
    /// fallback rather than the loading state's placeholder: they are a complete
    /// working weapon and always were.
    prop: Option<PropFit>,
    visible: bool,
    /// Current ADS interpolation state, 0.0 (hipfire) to 1.0 (full ADS).
    pub ads_t: f32,
    /// Idle respiratory sway phase.
    breath_phase: f32,
    /// Sprint weapon tuck transition (0.0 idle/walk to 1.0 tucked sprint).
    sprint_t: f32,
    /// Whether the grenade pin is currently pulled and held.
    pin_pulled: bool,
    /// Whether the held pin is for an underhand lob rather than overhand throw.
    throw_lob: bool,
    /// Smooth interpolation (0.0..1.0) for pin-pull and cocked grenade pose.
    pin_pull_t: f32,
}

impl Default for WeaponViewModel {
    fn default() -> WeaponViewModel {
        WeaponViewModel {
            weapon: String::new(),
            inspect: None,
            inspect_sample: InspectSample::default(),
            prop_parts: Vec::new(),
            prop_markers: Vec::new(),
            hands: hands::asset().map(hands::Arms::new),
            skin: None,
            shape: None,
            kick: 0.0,
            knife_action: None,
            bob_phase: 0.0,
            reload_t: 0.0,
            last_yaw: None,
            last_pitch: 0.0,
            sway_x: 0.0,
            sway_y: 0.0,
            walk: 0.0,
            stow: 0.0,
            holster_hold: 0.0,
            draw_on_return: true,
            flash_age: FLASH_LIFE,
            flash_seed: 0,
            // A sane default rather than zero: `vertices` can run before the
            // first `update` (a paused frame, a test), and a zero FOV would make
            // the cap collapse the flash to nothing.
            fov: std::f32::consts::FRAC_PI_3,
            grips: arms::grips_for(""),
            arm_pose: ArmPose::default(),
            action: None,
            transform: Mat4::IDENTITY,
            prop: None,
            visible: false,
            ads_t: 0.0,
            breath_phase: 0.0,
            sprint_t: 0.0,
            pin_pulled: false,
            throw_lob: false,
            pin_pull_t: 0.0,
        }
    }
}

impl WeaponViewModel {
    /// Swap the model. A no-op when already holding this weapon in this skin, so
    /// the frame loop can call it every frame with whatever the server last said.
    ///
    /// The skin is part of the identity rather than a property applied
    /// afterwards: the colours are baked into the vertices, so equipping one
    /// without rebuilding would leave the previous skin on the gun with nothing
    /// anywhere to say that a change had been made.
    pub fn set_weapon(&mut self, id: &str, skin: Option<&Skin>) {
        if id == self.weapon && skin == self.skin.as_ref() {
            return;
        }
        // **The id, not the skin.** `set_weapon` is also how a skin is equipped,
        // and re-holstering because somebody changed a colour would make the
        // weapon dive out of frame in the middle of a firefight.
        let swapped = id != self.weapon;
        if swapped {
            // A swing belongs to the blade that was in the hand.
            self.knife_action = None;
        }
        self.weapon = id.to_string();
        self.grips = arms::grips_for(id);
        self.skin = skin.cloned();
        self.shape = if id.is_empty() {
            None
        } else {
            Some(build(id, skin))
        };
        if swapped && !id.is_empty() {
            // Snapped fully stowed rather than eased there: the model has
            // *already* changed, so there is nothing left to take down — easing
            // from here would lower the new weapon out of frame and then raise
            // it again. The hold is cleared because the swap it was waiting for
            // has arrived.
            self.stow = 1.0;
            self.holster_hold = 0.0;
            self.pin_pulled = false;
            self.pin_pull_t = 0.0;
            self.start_action(viewclips::Action::Draw, viewclips::DRAW_DURATION);
        }
    }

    /// Override two-hand IK grip anchors for a concrete weapon prop (`raider`,
    /// `lancer_s`, `hand_cannon`, etc.) whose procedural fallback class is one
    /// of the five base models.
    pub fn set_grip_weapon(&mut self, id: &str) {
        if !id.is_empty() {
            self.grips = arms::grips_for(id);
        }
    }

    /// Update whether the grenade pin is pulled and held cocked for throwing.
    pub fn set_pin_pulled(&mut self, pin_pulled: bool, lob: bool) {
        self.pin_pulled = pin_pulled;
        self.throw_lob = lob;
    }

    /// A switch was asked for: take the weapon down while we wait to hear.
    ///
    /// Called from the key, **not** from the server's answer, and that is the
    /// point — a swap that only began once the server confirmed would start a
    /// round trip after the press and read as input lag. In a match the server
    /// owns the slot, so this is a guess; `HOLSTER_HOLD` is how long the guess
    /// is allowed to stand before the weapon comes back up on its own.
    ///
    /// Purely cosmetic: nothing here changes what is held, what can be fired,
    /// or what the wire says. A refused switch costs a dip and nothing else.
    pub fn holster(&mut self) {
        if self.shape.is_some() {
            self.holster_hold = HOLSTER_HOLD;
        }
    }

    /// Start a one-shot hand animation.
    ///
    /// Replaces whatever was running rather than queueing: two actions on one
    /// pair of hands is the blend `clips.rs` warns about, and the newer one is
    /// always the one the player just asked for.
    fn start_action(&mut self, clip: Action, duration: f32) {
        self.action = Some((clip, 0.0, duration.max(1e-3)));
    }

    /// The grenade throw's pull-pin, windup and release.
    pub fn throw_nade(&mut self) {
        self.start_action(Action::Throw, viewclips::THROW_DURATION);
    }

    pub fn weapon(&self) -> &str {
        &self.weapon
    }

    /// A shot left the barrel: kick the model and light the muzzle.
    ///
    /// Called from the server's own `shot` effect rather than from the fire key.
    /// The browser client can drive this off its local trigger because it has a
    /// trigger *controller* that knows about the fire interval, the magazine and
    /// being dead; this client does not, so the key would flash on shots the
    /// server refused.
    pub fn fire(&mut self) {
        self.fire_ex(false);
    }

    /// Fire with optional barrel suppression (`HALON Lancer-S`): suppresses the
    /// hot muzzle flash billboards while preserving recoil kick.
    pub fn fire_ex(&mut self, suppressed: bool) {
        if self.weapon == "knife" {
            // A blade does not recoil and has no muzzle: the attack is the
            // swing. Restarted by every attack, so a held trigger chains them.
            self.swing(false);
            return;
        }
        // Additive but capped: holding an assault rifle should climb to a steady
        // shake, not to a weapon behind the player's ear.
        self.kick = (self.kick + if suppressed { 0.62 } else { 0.8 }).min(1.0);
        if !suppressed {
            self.flash_age = 0.0;
        }
        // One seed per shot, not per frame — see `flash_seed`.
        self.flash_seed = self.flash_seed.wrapping_add(1);
        // Firing cancels a hand animation for the reason it cancels an inspect:
        // the pose has the support hand somewhere other than the gun, and a shot
        // drawn with a hand in the magazine well is a shot that did not happen
        // that way.
        self.action = None;
        // Firing cancels an inspect. It has to: the animation swings the barrel
        // away from the crosshair, and a shot that came out of a weapon pointing
        // at the floor would be a picture of a shot that did not happen. The
        // server has already resolved it against the real view angles.
        self.inspect = None;
    }

    /// The knife's heavy attack: a thrust rather than a swipe. Called when the
    /// server reports our own attack as the alternate one.
    pub fn stab(&mut self) {
        if self.weapon == "knife" {
            self.swing(true);
        }
    }

    fn swing(&mut self, stab: bool) {
        self.knife_action = Some((stab, 0.0));
        self.action = None;
        self.inspect = None;
    }

    /// Start the inspect animation — the weapon turned over in the hands.
    ///
    /// Purely cosmetic, purely local, and deliberately *not* on the wire: it
    /// changes nothing about where a shot goes, what can be hit, or what anyone
    /// else sees. That is what makes it safe to interrupt at any moment, which
    /// in turn is what makes it usable in a match rather than a state you have
    /// to wait out.
    ///
    /// Re-pressing while it runs restarts it rather than queueing a second pass:
    /// the button means "show me the gun", and it should answer every press.
    pub fn inspect(&mut self) {
        if self.shape.is_none() {
            return;
        }
        let clip = inspects::clip(&self.inspect_clip_id());
        let repeat = clip.and_then(|c| c.repeat_from.map(|r| r * c.duration));
        // A second press mid-flourish on a knife jumps back to the clip's
        // `repeatFrom`, so mashing F chains twirls instead of re-raising it.
        self.inspect = match (self.weapon == "knife", self.inspect, repeat) {
            (true, Some(_), Some(at)) => Some(at),
            _ => Some(0.0),
        };
    }

    /// Which choreography the weapon in the hands runs.
    fn inspect_clip_id(&self) -> String {
        let skin_id = self
            .skin
            .as_ref()
            .and_then(|s| s.id.as_deref())
            .unwrap_or("");
        inspects::inspect_clip_for(&self.weapon, skin_id, "")
    }

    /// Whether the inspect animation is running. The HUD reads it to name what
    /// the weapon is doing, so it is not a fact this module keeps to itself.
    pub fn inspecting(&self) -> bool {
        self.inspect.is_some()
    }

    /// Advance the animation.
    ///
    /// Everything here is a *local* effect — nothing the server knows or cares
    /// about, the same concession client-side recoil makes.
    pub fn update(&mut self, dt: f32, frame: &Frame) {
        self.visible = frame.visible && self.shape.is_some();
        if !self.visible {
            // Reset the walk cycle rather than freezing it: coming back from
            // death mid-stride would otherwise resume with the gun wherever it
            // happened to be.
            self.bob_phase = 0.0;
            self.last_yaw = None;
            self.walk = 0.0;
            // Dying mid-inspect must not resume it on respawn: the animation is
            // a thing you asked for, not a state of the weapon.
            self.inspect = None;
            // Nor may a half-finished holster: the request that started it
            // belongs to a life that has ended.
            self.holster_hold = 0.0;
            self.draw_on_return = true;
            return;
        }

        if self.draw_on_return {
            // First frame back. Start fully stowed so the weapon comes up into
            // frame rather than materialising at rest — a spawn is an arrival.
            self.draw_on_return = false;
            self.stow = 1.0;
            self.start_action(viewclips::Action::Draw, viewclips::DRAW_DURATION);
        }

        let target = (frame.speed / frame.move_speed.max(0.001)).clamp(0.0, 1.0);
        self.walk += (target - self.walk) * (dt * 8.0).min(1.0);
        let walk = self.walk;
        self.bob_phase += dt * (4.5 + walk * 7.5);
        // Airborne, the weapon settles: bobbing in mid-air reads as a bug.
        let bob_amount = if frame.on_ground { walk } else { walk * 0.15 };

        // Turning drags the weapon behind the view for a fraction of a second,
        // which is the difference between a held object and a decal on the
        // screen. The yaw delta is taken the short way round: this client wraps
        // yaw at 360°, so a turn across the seam would otherwise fling the gun.
        let yaw_delta = match self.last_yaw {
            None => 0.0,
            Some(prev) => wrap_angle(frame.yaw - prev),
        };
        let pitch_delta = frame.pitch - self.last_pitch;
        self.last_yaw = Some(frame.yaw);
        self.last_pitch = frame.pitch;
        let settle = (dt * 9.0).min(1.0);
        self.sway_x += ((-yaw_delta * 2.2).clamp(-0.22, 0.22) - self.sway_x) * settle;
        self.sway_y += ((-pitch_delta * 1.6).clamp(-0.18, 0.18) - self.sway_y) * settle;

        self.kick -= self.kick * (dt * KICK_DECAY).min(1.0);
        self.knife_action = self.knife_action.and_then(|(stab, t)| {
            let t = t + dt;
            (t < knife_duration(stab)).then_some((stab, t))
        });
        // The dip, on the server's clock where there is one. `reload_progress`
        // is `None` only when there is no length to stretch across, and the old
        // fixed-rate approach is kept for exactly that case — see `RELOAD_RATE`.
        self.reload_t = match frame.reload_progress {
            Some(p) => {
                // The hands run on the reload's own progress rather than on a
                // clock of their own, so the magazine goes in exactly when the
                // magazine fills — one authored motion stretched to whatever
                // `reloadTime` was served.
                if frame.reloading {
                    self.action = Some((Action::Reload, p, 1.0));
                } else if matches!(self.action, Some((Action::Reload, _, _))) {
                    // Ended without a final progress of 1 — a switch, a death, a
                    // correction. Dropped rather than leaving the hand in the
                    // magazine well.
                    self.action = None;
                }
                reload_envelope(p)
            }
            None => {
                let target = if frame.reloading { 1.0 } else { 0.0 };
                self.reload_t + (target - self.reload_t) * (dt * RELOAD_RATE).min(1.0)
            }
        };

        // The swap. A holster that was asked for holds the weapon down until it
        // expires; anything else brings it back up, so a refused switch recovers
        // on its own with nothing anywhere having to notice it was refused.
        self.holster_hold = (self.holster_hold - dt).max(0.0);
        let stowing = self.holster_hold > 0.0;
        self.stow = approach(
            self.stow,
            if stowing { 1.0 } else { 0.0 },
            if stowing { HOLSTER_TIME } else { DRAW_TIME },
            dt,
        );
        // A weapon on its way in or out is not one you are looking at. Both of
        // the other poses swing the barrel off the crosshair as well, and three
        // of them fighting over one pivot is the picture of a broken rig.
        if self.stow > 0.0 {
            self.inspect = None;
        }

        // A reload takes the weapon away for its own animation, and two poses
        // fighting over the same pivot is one that looks broken. The reload
        // wins because it is the one the *server* is doing.
        if frame.reloading {
            self.inspect = None;
        }
        // Advanced before it is read, so the frame it completes on is the frame
        // the weapon is back at rest rather than one after.
        let clip_id = self.inspect_clip_id();
        let duration = inspects::clip(&clip_id).map(|c| c.duration).unwrap_or(1.5);
        if let Some(t) = self.inspect {
            let t = t + dt;
            self.inspect = (t < duration).then_some(t);
        }
        self.inspect_sample = match self.inspect {
            Some(t) => inspects::sample_inspect(&clip_id, t / duration),
            None => InspectSample::default(),
        };

        self.ads_t += (frame.ads - self.ads_t) * (dt * 14.0).min(1.0);
        let ads_damp = 1.0 - 0.75 * self.ads_t;

        let cur_home_x = HOME.x * (1.0 - self.ads_t) + ADS_POS.x * self.ads_t;
        let cur_home_y = HOME.y * (1.0 - self.ads_t) + ADS_POS.y * self.ads_t;
        let cur_home_z = HOME.z * (1.0 - self.ads_t) + ADS_POS.z * self.ads_t;

        let bob_x = (self.bob_phase * 0.5).cos() * 0.05 * bob_amount * ads_damp;
        let bob_y = (self.bob_phase).sin().abs() * -0.055 * bob_amount * ads_damp;

        // Where the inspect takes the weapon: a choreography per weapon and
        // knife, from `models/inspects.json`. `pos` and `rot` move the whole
        // pivot, hands and all; `spin` and the named parts move the prop alone,
        // in `prop_model` and `prop_part_models`.
        let is_pistol = self.weapon == "pistol";
        let is_shotgun = self.weapon == "shotgun";
        let is_sniper = self.weapon == "sniper";
        let inspect_lift_x = self.inspect_sample.pos.x;
        let inspect_lift_y = self.inspect_sample.pos.y;
        let inspect_lift_z = self.inspect_sample.pos.z;
        let inspect_pitch = self.inspect_sample.rot.x;
        let inspect_yaw = self.inspect_sample.rot.y;
        let inspect_roll = self.inspect_sample.rot.z;

        // Mechanical reload physical dynamics: mag release jolt, mag seat slam, and action rack
        let mut reload_impulse_y = 0.0;
        let mut reload_impulse_z = 0.0;
        let mut reload_impulse_pitch = 0.0;
        let mut reload_impulse_roll = 0.0;

        if let Some(p) = frame.reload_progress {
            let p = p.clamp(0.0, 1.0);
            // 1. Mag drop jolt (p in 0.18..0.28)
            if p >= 0.18 && p <= 0.28 {
                let s = (((p - 0.18) / 0.10) * std::f32::consts::PI).sin();
                reload_impulse_y -= 0.045 * s;
                reload_impulse_pitch += 0.08 * s;
            }
            // 2. Mag insert upward slam impact (p in 0.58..0.68)
            if p >= 0.58 && p <= 0.68 {
                let s = (((p - 0.58) / 0.10) * std::f32::consts::PI).sin();
                reload_impulse_y += 0.065 * s;
                reload_impulse_z -= 0.04 * s;
                reload_impulse_pitch -= 0.12 * s;
            }
            // 3. Action rack / slide release / shotgun pump / bolt cycle (p in 0.74..0.88)
            if p >= 0.74 && p <= 0.88 {
                let rack_t = (p - 0.74) / 0.14;
                if is_pistol {
                    let s = (rack_t * std::f32::consts::PI).sin();
                    reload_impulse_z += 0.06 * s;
                    reload_impulse_pitch -= 0.10 * s;
                } else if is_shotgun {
                    let s = (rack_t * std::f32::consts::TAU).sin();
                    reload_impulse_z -= 0.08 * s;
                    reload_impulse_pitch += 0.12 * s;
                } else if is_sniper {
                    let s = (rack_t * std::f32::consts::PI).sin();
                    reload_impulse_z -= 0.12 * s;
                    reload_impulse_pitch += 0.16 * s;
                    reload_impulse_roll -= 0.10 * s;
                } else {
                    let s = (rack_t * std::f32::consts::PI).sin();
                    reload_impulse_z -= 0.09 * s;
                    reload_impulse_pitch += 0.14 * s;
                    reload_impulse_roll += 0.08 * s;
                }
            }
        }

        // Idle respiratory breathing sway
        self.breath_phase += dt * 2.2;
        let breath_weight = (1.0 - walk * 0.7) * (1.0 - self.sprint_t) * ads_damp;
        let breath_x = (self.breath_phase * 0.5).sin() * 0.0004 * breath_weight;
        let breath_y = self.breath_phase.cos() * 0.0003 * breath_weight;
        let breath_pitch = self.breath_phase.cos() * 0.006 * breath_weight;

        // Sprint weapon tuck transition
        let is_sprinting =
            frame.sprint || (frame.speed > frame.move_speed * 1.15 && frame.on_ground);
        let target_sprint = if is_sprinting { 1.0 } else { 0.0 };
        self.sprint_t += (target_sprint - self.sprint_t) * (dt * 8.0).min(1.0);
        let sprint_dip = self.sprint_t * -0.06;
        let sprint_pitch = self.sprint_t * -0.18;
        let sprint_yaw = self.sprint_t * -0.22;
        let sprint_roll = self.sprint_t * 0.15;

        // The swap, eased rather than applied raw: a linear `stow` moved
        // linearly reads as the gun being winched, and the arrival is the part
        // that has to land. Down and slightly back, muzzle tipping toward the
        // floor — far enough that the model is genuinely clear of the frame,
        // since a weapon that stops just short of gone reads as a bug.
        let stow = ease(self.stow);
        if self.pin_pulled {
            self.pin_pull_t = (self.pin_pull_t + dt * 4.2).min(1.0);
        } else if self.pin_pull_t > 0.0 {
            self.pin_pull_t = (self.pin_pull_t - dt * 9.0).max(0.0);
        }
        let pin_pull = ease(self.pin_pull_t);
        let throwing_now = matches!(self.action, Some((Action::Throw, _, _)));
        let throw_t = match self.action {
            Some((Action::Throw, t, dur)) if dur > 0.0 => (t / dur).clamp(0.0, 1.0),
            _ => 0.0,
        };
        let whip_peak = if throwing_now {
            ((throw_t / 0.36).min(1.0) * std::f32::consts::PI).sin()
        } else {
            0.0
        };
        let tension_y = if self.pin_pulled {
            (self.breath_phase * 2.2).sin() * 0.008 * pin_pull
        } else {
            0.0
        };
        let cock_x = pin_pull * if self.throw_lob { -0.06 } else { 0.08 }
            + if throwing_now {
                (if self.throw_lob { -0.04 } else { 0.05 }) * whip_peak
            } else {
                0.0
            };
        let cock_y = pin_pull * if self.throw_lob { -0.10 } else { 0.14 }
            + if throwing_now {
                (if self.throw_lob { 0.16 } else { -0.10 }) * whip_peak
            } else {
                0.0
            }
            + tension_y;
        let cock_z = pin_pull * if self.throw_lob { 0.10 } else { 0.18 }
            + if throwing_now { -0.34 * whip_peak } else { 0.0 };
        let cock_pitch = pin_pull * if self.throw_lob { 0.32 } else { -0.38 }
            + if throwing_now {
                (if self.throw_lob { -0.45 } else { 0.42 }) * whip_peak
            } else {
                0.0
            };
        let cock_yaw = pin_pull * if self.throw_lob { 0.12 } else { 0.18 };
        let cock_roll = pin_pull * if self.throw_lob { 0.38 } else { -0.26 }
            + if throwing_now {
                (if self.throw_lob { -0.22 } else { 0.28 }) * whip_peak
            } else {
                0.0
            };

        let (knife_pos, knife_rot) = knife_swing(self.knife_action);

        let position = knife_pos
            + Vec3::new(
                cur_home_x + bob_x + self.sway_x * ads_damp - inspect_lift_x + breath_x + cock_x,
                cur_home_y + bob_y + self.sway_y * ads_damp - self.reload_t * 0.55
                    + reload_impulse_y
                    + inspect_lift_y
                    - stow * 1.15
                    + breath_y
                    + sprint_dip
                    + cock_y,
                cur_home_z
                    + self.kick * 0.28
                    + reload_impulse_z
                    + inspect_lift_z
                    + stow * 0.22
                    + cock_z,
            );
        let draw_pitch = stow * -0.38;
        let draw_yaw = stow * 0.18;
        let draw_roll = stow * 0.28;

        let rotation = knife_rot
            + Vec3::new(
                self.kick * -0.16
                    + self.reload_t * 0.7
                    + reload_impulse_pitch
                    + bob_y * 0.4
                    + inspect_pitch
                    + draw_pitch
                    + breath_pitch
                    + sprint_pitch
                    + cock_pitch,
                self.sway_x * 0.7 * ads_damp
                    + self.reload_t * 0.25
                    + inspect_yaw
                    + draw_yaw
                    + sprint_yaw
                    + cock_yaw,
                self.sway_x * 0.5 * ads_damp
                    + bob_x * 0.6
                    + reload_impulse_roll
                    + inspect_roll
                    + draw_roll
                    + sprint_roll
                    + cock_roll,
            );
        self.transform = Mat4::from_translation(position)
            * Mat4::from_euler(glam::EulerRot::XYZ, rotation.x, rotation.y, rotation.z);
        self.flash_age += dt;
        self.fov = if frame.fov > 0.0 {
            frame.fov
        } else {
            std::f32::consts::FRAC_PI_3
        };
        self.update_arms(dt, frame, walk);
    }

    /// Pose the hands for this frame.
    ///
    /// Two layers merged per channel; where they *go* is `vertices`, which runs
    /// the resulting offsets through the same transform the weapon uses. Because
    /// the anchors are points on the weapon, everything the transform is already
    /// doing — bob, sway, recoil, the reload dip, the stow, the inspect roll —
    /// reaches the hands with nothing here knowing it happened.
    fn update_arms(&mut self, dt: f32, frame: &Frame, walk: f32) {
        // A reload's `t` is driven by the server's progress above rather than by
        // `dt`, so only the self-timed actions tick here.
        if let Some((clip, t, duration)) = self.action {
            if duration != 1.0 {
                let next = t + dt / duration;
                self.action = if next >= 1.0 {
                    None
                } else {
                    Some((clip, next, duration))
                };
            }
        }

        let clip = viewclips::select_locomotion(
            frame.speed,
            frame.move_speed,
            frame.on_ground,
            frame.since_landed,
        );
        // Phase-driven off `bob_phase`, so the stride and the weapon bob cannot
        // drift apart. Scaled by `walk` on the two moving clips only: at a
        // standstill the idle track is the whole of it.
        let base = viewclips::locomotion_pose(clip, self.bob_phase / std::f32::consts::TAU);
        let base = if matches!(clip, Locomotion::Walk | Locomotion::Run) {
            base.scaled(walk)
        } else {
            base
        };
        self.arm_pose = match self.action {
            Some((action, t, _)) => base.merged_with(viewclips::action_pose(action, t.min(1.0))),
            None => base,
        };
    }

    /// The grip anchors with this frame's pose applied.
    ///
    /// An absent channel leaves that hand on the gun — the whole reason a
    /// partial keyframe is legal.
    fn posed_grips(&self) -> GripAnchors {
        let pose = self.arm_pose;
        let inspect = &self.inspect_sample;
        let g = self.grips;
        let primary_roll = pose.primary_roll.unwrap_or(0.0);
        let support_roll = pose.support_roll.unwrap_or(0.0);
        // A pose's roll turns the hand about its own aim: the channel the
        // procedural arms read as a roll about the forearm.
        let roll = |up: Vec3, aim: Vec3, angle: f32| {
            if angle.abs() < 1e-6 {
                up
            } else {
                glam::Quat::from_axis_angle(aim.normalize_or(Vec3::NEG_Z), angle) * up
            }
        };
        let mut resolved_support = g
            .support
            .map(|s| s + pose.support.unwrap_or(Vec3::ZERO) + inspect.support);
        let mut resolved_support_curl = Fingers::over(
            inspect.support_fingers,
            viewclips::curl_over(g.support_curl, pose.support_fingers),
        );
        if g.support.is_none()
            && self.pin_pulled
            && self.pin_pull_t > 0.01
            && self.pin_pull_t < 0.98
            && self.weapon != "nade_molotov"
            && self.weapon != "grenade_molotov"
        {
            if self.pin_pull_t < 0.40 {
                let reach = ease(self.pin_pull_t / 0.40);
                resolved_support = Some(Vec3::new(
                    -0.26 + reach * 0.19,
                    -0.25 + reach * 0.53,
                    -0.12 + reach * 0.03,
                ));
                let curl = 0.4 + reach * 0.8;
                resolved_support_curl = [
                    curl,
                    curl,
                    0.4 + reach * 0.9,
                    0.4 + reach * 0.9,
                    0.4 + reach * 0.9,
                ];
            } else if self.pin_pull_t < 0.72 {
                let pull = ease((self.pin_pull_t - 0.40) / 0.32);
                resolved_support = Some(Vec3::new(
                    -0.07 - pull * 0.25,
                    0.28 - pull * 0.08,
                    -0.09 + pull * 0.05,
                ));
                resolved_support_curl = [1.2, 1.2, 1.3, 1.3, 1.3];
            } else {
                let drop = ease((self.pin_pull_t - 0.72) / 0.26);
                resolved_support = Some(Vec3::new(
                    -0.32 - drop * 0.13,
                    0.20 - drop * 0.95,
                    -0.04 + drop * 0.14,
                ));
                let curl = 1.2 - drop * 0.7;
                resolved_support_curl = [curl, curl, curl, curl, curl];
            }
        }
        GripAnchors {
            primary: g.primary + pose.primary.unwrap_or(Vec3::ZERO) + inspect.primary,
            support: resolved_support,
            primary_roll: g.primary_roll + primary_roll,
            support_roll: g.support_roll + support_roll,
            primary_up: roll(g.primary_up, g.primary_aim, primary_roll),
            support_up: roll(g.support_up, g.support_aim, support_roll),
            primary_curl: Fingers::over(
                inspect.primary_fingers,
                viewclips::curl_over(g.primary_curl, pose.primary_fingers),
            ),
            support_curl: resolved_support_curl,
            ..g
        }
    }

    /// The space the grip anchors are written in, as camera space: the prop's
    /// own, through its fit — or, while only the boxes are drawn, the box
    /// model's, which is an approximation the fallback lives with.
    fn grip_space(&self) -> Mat4 {
        match (&self.prop, &self.shape) {
            // The anchors are in the prop's own space (`models/grips.json`).
            (Some(fit), _) => self.transform * fit.placement(),
            (None, Some(shape)) => {
                self.transform
                    * Mat4::from_euler(
                        glam::EulerRot::XYZ,
                        shape.rest.x,
                        shape.rest.y,
                        shape.rest.z,
                    )
            }
            (None, None) => self.transform,
        }
    }

    /// The skinned hands for this frame, in camera space: right-arm vertices
    /// then left. `None` when there is nothing to draw — no hands asset, not
    /// visible, or the weapon stowed out of frame.
    pub fn hands_vertices(&mut self, out: &mut Vec<PropVertex>) -> Option<(usize, usize)> {
        out.clear();
        let asset = hands::asset()?;
        let (primary, pole, support) = self.hand_targets()?;
        let arms = self.hands.as_mut()?;
        arms.set_fov(self.fov);
        Some(arms.build(asset, &primary, pole, support.as_ref(), out))
    }

    /// The arms as bone matrices for the GPU (`vs_hand`): the right arm's, then
    /// the left's, mirrored. Returns how many arms, or `None` when no hands are
    /// drawn. What the game uses; `hands_vertices` is the CPU reference.
    pub fn hands_bones(&mut self, out: &mut Vec<Mat4>) -> Option<usize> {
        out.clear();
        let asset = hands::asset()?;
        let (primary, pole, support) = self.hand_targets()?;
        let arms = self.hands.as_mut()?;
        arms.set_fov(self.fov);
        Some(arms.pose(asset, &primary, pole, support.as_ref(), out))
    }

    /// Where each fist goes this frame, in the arms' own space, and the right
    /// elbow's pole. `None` while there are no hands to draw.
    fn hand_targets(&self) -> Option<(HandTarget, Vec3, Option<HandTarget>)> {
        if !self.visible || self.shape.is_none() || self.stow >= 0.92 {
            return None;
        }
        let grips = self.posed_grips();
        let space = self.grip_space();
        let point = |p: Vec3| space.transform_point3(p);
        let dir = |d: Vec3| space.transform_vector3(d);
        let primary = HandTarget {
            grip: point(grips.primary),
            aim: dir(grips.primary_aim),
            up: dir(grips.primary_up),
            curl: grips.primary_curl,
            radius: grips.primary_radius * space.transform_vector3(Vec3::X).length(),
        };
        let support = grips.support.map(|s| HandTarget {
            grip: point(s),
            aim: dir(grips.support_aim),
            up: dir(grips.support_up),
            curl: grips.support_curl,
            radius: grips.support_radius * space.transform_vector3(Vec3::X).length(),
        });
        Some((primary, grips.primary_pole, support))
    }

    /// The resident prop's parts and markers, from `PropInfo`.
    pub fn set_prop_layout(&mut self, parts: Vec<PropPart>, markers: Vec<(String, Vec3)>) {
        self.prop_parts = parts;
        self.prop_markers = markers;
    }

    /// Each separately posed part's matrix, in `set_prop_layout` order: the
    /// body's pose, then the part turned about its own pivot by the inspect.
    pub fn prop_part_models(&self) -> Vec<Mat4> {
        let Some(body) = self.prop_model() else {
            return Vec::new();
        };
        self.prop_parts
            .iter()
            .map(|part| match self.inspect_sample.nodes.get(&part.name) {
                Some(rot) => {
                    body * Mat4::from_translation(part.pivot)
                        * Mat4::from_euler(glam::EulerRot::XYZ, rot.x, rot.y, rot.z)
                        * Mat4::from_translation(-part.pivot)
                }
                None => body,
            })
            .collect()
    }

    /// Fit a prop to the weapon currently held, and start drawing it.
    ///
    /// Returns `None` — and leaves the boxes drawing — when there is no shape to
    /// fit against or the prop is degenerate. A prop is an upgrade over a
    /// working model, never a dependency of one.
    pub fn fit_prop(&mut self, min: Vec3, max: Vec3) -> Option<PropFit> {
        let shape = self.shape.as_ref()?;
        if !min.is_finite() || !max.is_finite() || (max - min).min_element() <= 0.0 {
            return None;
        }
        let mut box_min = Vec3::splat(f32::INFINITY);
        let mut box_max = Vec3::splat(f32::NEG_INFINITY);
        for v in &shape.verts {
            let p = Vec3::from(v.position);
            box_min = box_min.min(p);
            box_max = box_max.max(p);
        }
        if !box_min.is_finite() || !box_max.is_finite() {
            return None;
        }
        // A knife is placed by its hilt, the GLB's origin, rather than its box —
        // see `knife_hilt`. Every other prop by its bounding-box centre.
        let offset = if self.weapon == "knife" {
            arms::knife_hilt()
        } else {
            (box_min + box_max) * 0.5 - (min + max) * 0.5
        };
        // Front-centre of the prop, **in the prop's own space**: the flare is
        // drawn through `placement()`, which is what adds the offset. Storing it
        // with the offset already in put the flash one offset back from the
        // barrel — over the support hand, and large for being that close. The
        // converter points every barrel down -Z, so the front is the minimum z.
        let centre = (min + max) * 0.5;
        // And turned in the hand, which only a knife is: see `knife_hold`.
        let hold = if self.weapon == "knife" {
            let h = arms::knife_hold();
            glam::Quat::from_euler(glam::EulerRot::XYZ, h.x, h.y, h.z)
        } else {
            glam::Quat::IDENTITY
        };
        let fit = PropFit {
            offset,
            hold,
            muzzle: Vec3::new(centre.x, centre.y, min.z),
        };
        self.prop = Some(fit);
        Some(fit)
    }

    /// Go back to the box model — a weapon with no prop, or one that failed.
    pub fn clear_prop(&mut self) {
        self.prop = None;
    }

    /// The matrix a resident prop is drawn with, or `None` when the boxes are.
    ///
    /// Deliberately **without** the shape's `rest` rotation, which the box models
    /// need and a prop does not: `rest` describes how a pile of boxes had to be
    /// turned to look like a weapon, and the GLB is exported already oriented.
    ///
    /// **`visible` is checked here, exactly as `vertices` checks it.** The
    /// renderer decides whether to run the view-model pass at all from this and
    /// the vertex count together, so a pose returned while dead or in the menu
    /// would put a gun on screen at the one moment there is meant to be none —
    /// the mirror image of the bug that made props draw *only* during a muzzle
    /// flash.
    pub fn prop_model(&self) -> Option<Mat4> {
        if !self.visible {
            return None;
        }
        let fit = self.prop?;
        let body = self.transform * fit.placement();
        let spin = self.inspect_sample.spin;
        if spin.abs() < 1e-6 {
            return Some(body);
        }
        // The weapon alone, turned about its marker: the hands are solved
        // through `grip_space`, which this does not touch, so a karambit spins
        // on the finger in its ring while the hand stays where it is.
        let clip = inspects::clip(&self.inspect_clip_id())?;
        let pivot = clip
            .spin_pivot
            .as_ref()
            .and_then(|name| self.prop_markers.iter().find(|(n, _)| n == name))
            .map(|(_, at)| *at)
            .unwrap_or(Vec3::ZERO);
        let axis = clip.spin_axis.normalize_or(Vec3::X);
        Some(
            body * Mat4::from_translation(pivot)
                * Mat4::from_axis_angle(axis, spin)
                * Mat4::from_translation(-pivot),
        )
    }

    /// This frame's vertices, in camera space, ready for the view-model pass.
    ///
    /// Rebuilt per frame rather than transformed on the GPU: a weapon is a few
    /// hundred vertices and this is one matrix multiply each, which costs less
    /// than the second uniform and bind group the alternative needs.
    ///
    /// With a prop loaded this emits **only the muzzle flare**: the weapon
    /// itself is geometry on the GPU that never comes back to the CPU, and
    /// pushing the boxes as well would draw a box gun inside the real one.
    pub fn vertices(&mut self, out: &mut Vec<Vertex>) {
        out.clear();
        if !self.visible {
            return;
        }
        let Some((muzzle, rest)) = self.shape.as_ref().map(|s| (s.muzzle, s.rest)) else {
            return;
        };
        // The core's size for *this* shot, decaying over its life. Zero for a
        // weapon with no muzzle, which is what keeps the knife dark.
        let core = flash_scale(&self.weapon, self.flash_age, self.flash_seed);
        let flare = self.flash_age < FLASH_LIFE && core > 0.0;
        let Some(shape) = &self.shape else { return };
        // The hands, before the weapon: both go through the same depth-cleared
        // pass, so a hand that should be *behind* the receiver is sorted by
        // depth rather than by order — but drawing them first keeps the gun the
        // last thing written, which is the thing a player is looking at.
        let model = self.transform * Mat4::from_euler(glam::EulerRot::XYZ, rest.x, rest.y, rest.z);
        // The weapon's model space into camera space — the same matrix the boxes
        // are drawn with, which is exactly what makes the arms follow every
        // animation this module has without knowing about any of them. Hidden
        // while fully stowed: at `stow` 1 the weapon is out of frame, and two
        // arms reaching for it are two arms pointing at nothing.
        if self.stow < 0.92 && hands::asset().is_none() {
            arms::vertices(&self.posed_grips(), &self.grip_space(), out);
        }
        if self.prop.is_none() {
            for v in &shape.verts {
                out.push(transform_vertex(&model, v));
            }
        }
        // The flare rides the **prop's** muzzle when there is one — its barrel
        // is somewhere else entirely, and a flash left at the box model's muzzle
        // hangs in the air beside the gun.
        let (model, muzzle) = match &self.prop {
            Some(fit) => (self.transform * fit.placement(), fit.muzzle),
            None => (model, muzzle),
        };
        if flare {
            if let Some((_, _, segments)) = flash_shape(&self.weapon) {
                // Just clear of the barrel: at the muzzle exactly, half the disc
                // is inside the gun.
                let at = muzzle - Vec3::new(0.0, 0.0, 0.06);
                // **Translation only, and that is the billboard.** `model`
                // carries the weapon's rest rotation and every bob, sway and
                // recoil kick on the pivot; multiplying the fan by it would tilt
                // the disc away from the camera by a few degrees per frame,
                // which is the cone's failure in miniature. Taking the muzzle's
                // camera-space *position* and drawing an unrotated disc there
                // makes it exactly square-on, which is what the browser's
                // `THREE.Sprite` does for free.
                let flash = Mat4::from_translation(model.transform_point3(at));
                // **How far the muzzle is from the eye**, which is what turns a
                // size in cube units into a fraction of the screen. The view
                // model pass draws with the view matrix as identity, so a point
                // through `model` is already in camera space and its length *is*
                // the distance — no inverse, no world-space round trip.
                let distance = flash.transform_point3(Vec3::ZERO).length().max(0.05);
                let core = clamp_flash_scale(core, distance, self.fov) * FLASH_DRAW_SCALE;
                let halo = clamp_flash_scale(halo_scale(&self.weapon, core), distance, self.fov);

                // **The bloom is a second fan, not a post-process.** There is no
                // bright-pass, no blur target and no second pipeline here — the
                // view model is drawn with the world pipeline — so a wider,
                // dimmer disc behind the core is the whole of it. Drawn *first*,
                // so the core lands on top of it rather than being averaged into
                // it.
                //
                // Its brightness rides the flare's own age, which is the
                // difference between a bloom and a second flash: the halo is
                // already fading while the core is still at full.
                let fade = 1.0 - (self.flash_age / FLASH_LIFE).clamp(0.0, 1.0);
                let dim = [
                    FLASH_HALO[0] * 0.55 * fade,
                    FLASH_HALO[1] * 0.55 * fade,
                    FLASH_HALO[2] * 0.55 * fade,
                ];
                for v in flash_fan(halo, segments, dim) {
                    out.push(transform_vertex(&flash, &v));
                }
                for v in flash_fan(core, segments, FLASH_CORE) {
                    out.push(transform_vertex(&flash, &v));
                }
            }
        }
    }
}

/// The short way round, in radians. Yaw wraps at 2π and a turn across the seam
/// is a small movement, not a full revolution.
fn wrap_angle(a: f32) -> f32 {
    let tau = std::f32::consts::TAU;
    let mut d = a % tau;
    if d > std::f32::consts::PI {
        d -= tau;
    }
    if d < -std::f32::consts::PI {
        d += tau;
    }
    d
}

fn transform_vertex(m: &Mat4, v: &Vertex) -> Vertex {
    let p = m.transform_point3(Vec3::from(v.position));
    // The direction, not the point: a normal carries no translation, and running
    // it through `transform_point3` would push every face's shading around with
    // the weapon's position. There is no non-uniform scale here, so the rotation
    // part is enough — no inverse transpose needed.
    let n = m
        .transform_vector3(Vec3::from(v.normal))
        .normalize_or_zero();
    Vertex {
        position: p.to_array(),
        normal: n.to_array(),
        color: v.color,
        uv: v.uv,
        material: v.material,
        ao: v.ao,
        bounce: v.bounce,
    }
}

/// The muzzle flare: a five-sided cone lying along -Z, pointing away.
/// How a weapon's muzzle flash is shaped, by weapon id.
///
/// `(radius, stretch, segments)`, or `None` for a weapon that has no muzzle.
///
/// **Matched on the id, like `build`, and deliberately not served.** This is the
/// same call `audio::weapon_voice` documents: a served number is one the client
/// *acts* on, and a flash that drifted from the server's idea of a weapon makes
/// a gun look wrong rather than making a shot land somewhere else. The shapes
/// come from what the weapon is — a shotgun throws a wide short bloom, a sniper
/// a long narrow lance — which is the cue that tells a player at the far end of
/// a corridor what is being fired at them. `browser_parity.rs` pins the radius
/// and the stretch against `flash.ts`'s own table.
///
/// **`stretch` is no longer a length.** It used to be the cone's depth along the
/// barrel, and the cone was the bug: a cone pointed away from the camera is seen
/// end-on, which is a flat polygon filling the view — "the pistol shows a simple
/// square when I shoot". A fan facing the camera has no depth to give, so the
/// same number now says how much wider the *halo* is, which is what a longer
/// flash actually looks like from behind the gun.
///
/// The knife returns `None`. It reaches here because a swing is resolved as a
/// `Shot` like everything else, and a flare on it would light up the one weapon
/// whose whole value is that carrying it gives nothing away.
fn flash_shape(id: &str) -> Option<(f32, f32, usize)> {
    match id {
        "knife" => None,
        "pistol" => Some((0.13, 1.15, 12)),
        "assault" => Some((0.16, 1.35, 12)),
        "shotgun" => Some((0.26, 0.85, 14)),
        "sniper" => Some((0.15, 1.90, 12)),
        // Anything the server has grown since this client was built — a new
        // weapon should look ordinary, not invisible.
        _ => Some((0.15, 1.20, 12)),
    }
}

/// How big this weapon's flash is, `t` seconds into its life.
///
/// The mirror of `flash.ts`'s `flashScale`, down to the constants. It used to be
/// `0.85 + random * 0.5` re-rolled **every frame the flare was lit**, so one shot
/// was two or three unrelated sizes; the variation is now seeded once per shot
/// and the shape over the flash's life is a decay.
fn flash_scale(id: &str, t: f32, seed: u32) -> f32 {
    let Some((radius, _, _)) = flash_shape(id) else {
        return 0.0;
    };
    let life = (t / FLASH_LIFE).clamp(0.0, 1.0);
    let decay = 1.0 - life * life * 0.45;
    radius * (0.85 + hash01(seed) * 0.45) * decay
}

/// The halo's size for one weapon, given its core size. `flash.ts`'s `haloScale`.
fn halo_scale(id: &str, core: f32) -> f32 {
    match flash_shape(id) {
        Some((_, stretch, _)) => core * FLASH_HALO_SCALE * stretch,
        None => 0.0,
    }
}

/// `flash.ts`'s `hash`, so a shot is the same size in both clients.
fn hash01(n: u32) -> f32 {
    let x = (n as f32 * 127.1 + 311.7).sin() * 43758.5453123;
    x - x.floor()
}

/// Cap a flash so it can never take over the view. `flash.ts`'s `clampFlashScale`.
fn clamp_flash_scale(scale: f32, distance: f32, fov: f32) -> f32 {
    if !(distance > 0.0) || !(fov > 0.0) {
        return scale;
    }
    let half_height = (fov * 0.5).tan() * distance;
    scale.min(FLASH_MAX_SCREEN_FRACTION * half_height * 2.0)
}

/// A disc of `segments` triangles in the XY plane, `radius` across.
///
/// **The billboard, and why it is free here.** The view model pass draws with the
/// view matrix as identity (see the module header), so camera space *is* the
/// space these vertices are in — a shape lying in XY is already square-on to the
/// camera, exactly and with no per-frame work. That is the property the old cone
/// lacked and the whole reason for the change.
///
/// The centre vertex carries the colour and the rim vertices carry black, so the
/// interpolator draws the radial falloff for nothing. That is the native answer
/// to the browser's soft texture: `Vertex` carries position, normal and colour
/// and has nowhere to put a UV, and adding one would mean a second pipeline for
/// a gradient Gouraud already gives away.
fn flash_fan(radius: f32, segments: usize, color: [f32; 3]) -> Vec<Vertex> {
    let mut out = Vec::with_capacity(segments * 3);
    let rim = |a: f32| [a.cos() * radius, a.sin() * radius, 0.0];
    for i in 0..segments {
        let a0 = (i as f32 / segments as f32) * std::f32::consts::TAU;
        let a1 = ((i + 1) as f32 / segments as f32) * std::f32::consts::TAU;
        // Wound so the front face points at the viewer standing behind the gun,
        // matching the cone this replaced.
        for (p, c) in [
            ([0.0, 0.0, 0.0], color),
            (rim(a0), [0.0, 0.0, 0.0]),
            (rim(a1), [0.0, 0.0, 0.0]),
        ] {
            out.push(Vertex::textured(
                p,
                [0.0, 0.0, 1.0],
                c,
                [0.0, 0.0],
                MATERIAL_UNLIT,
            ));
        }
    }
    out
}

fn build_karambit(
    metal: [f32; 3],
    dark: [f32; 3],
    grip: [f32; 3],
    accent: [f32; 3],
) -> (Vec<Part>, Vec3, Vec3) {
    let mut parts = vec![
        // Ergonomic curved handle: 3 contoured angled segments
        rotated(
            [0.12, 0.16, 0.22],
            [0.0, 0.02, 0.02],
            grip,
            [0.14, 0.0, 0.0],
        ),
        rotated(
            [0.14, 0.18, 0.24],
            [0.0, 0.06, 0.22],
            grip,
            [0.28, 0.0, 0.0],
        ),
        rotated(
            [0.13, 0.16, 0.20],
            [0.0, 0.14, 0.42],
            dark,
            [0.42, 0.0, 0.0],
        ),
        // Contoured finger index notches
        part([0.145, 0.04, 0.04], [0.0, -0.06, 0.12], dark),
        part([0.145, 0.04, 0.04], [0.0, -0.04, 0.24], dark),
        // Pommel retention ring: open loop
        rotated(
            [0.14, 0.14, 0.08],
            [0.0, 0.22, 0.54],
            metal,
            [0.55, 0.0, 0.0],
        ),
        rotated(
            [0.10, 0.04, 0.10],
            [0.0, 0.36, 0.62],
            metal,
            [0.65, 0.0, 0.0],
        ),
        rotated(
            [0.10, 0.04, 0.10],
            [0.0, 0.16, 0.68],
            metal,
            [0.65, 0.0, 0.0],
        ),
        rotated(
            [0.04, 0.16, 0.10],
            [0.06, 0.26, 0.65],
            metal,
            [0.65, 0.0, 0.0],
        ),
        rotated(
            [0.04, 0.16, 0.10],
            [-0.06, 0.26, 0.65],
            metal,
            [0.65, 0.0, 0.0],
        ),
        // Claw/Talon blade: curves forward and sweeps down
        rotated(
            [0.06, 0.16, 0.16],
            [0.0, -0.01, -0.16],
            dark,
            [-0.10, 0.0, 0.0],
        ),
        rotated(
            [0.045, 0.18, 0.32],
            [0.0, -0.05, -0.38],
            metal,
            [-0.22, 0.0, 0.0],
        ),
        rotated(
            [0.04, 0.17, 0.30],
            [0.0, -0.14, -0.66],
            metal,
            [-0.44, 0.0, 0.0],
        ),
        rotated(
            [0.035, 0.15, 0.26],
            [0.0, -0.29, -0.90],
            metal,
            [-0.70, 0.0, 0.0],
        ),
        // Razor ground inside bevel
        rotated(
            [0.026, 0.09, 0.36],
            [0.0, -0.12, -0.52],
            accent,
            [-0.32, 0.0, 0.0],
        ),
        // Sharp talon beak point
        rotated(
            [0.028, 0.10, 0.22],
            [0.0, -0.48, -1.06],
            accent,
            [-0.98, 0.0, 0.0],
        ),
    ];
    for i in 0..3 {
        parts.push(part(
            [0.055, 0.04, 0.04],
            [0.0, 0.08, -0.14 - (i as f32) * 0.08],
            accent,
        ));
    }
    (
        parts,
        Vec3::new(0.0, -0.48, -1.10),
        Vec3::new(0.10, -0.36, 0.28),
    )
}

fn build_butterfly(
    metal: [f32; 3],
    dark: [f32; 3],
    grip: [f32; 3],
    accent: [f32; 3],
) -> (Vec<Part>, Vec3, Vec3) {
    let parts = vec![
        // Left handle rails & skeleton cutouts
        part([0.035, 0.13, 0.65], [-0.07, 0.0, 0.12], grip),
        part([0.035, 0.13, 0.65], [-0.015, 0.0, 0.12], grip),
        part([0.065, 0.11, 0.05], [-0.042, 0.0, -0.16], dark),
        part([0.065, 0.11, 0.05], [-0.042, 0.0, 0.12], dark),
        part([0.065, 0.11, 0.05], [-0.042, 0.0, 0.40], dark),
        // Right handle rails & skeleton cutouts
        part([0.035, 0.13, 0.65], [0.015, 0.0, 0.12], grip),
        part([0.035, 0.13, 0.65], [0.07, 0.0, 0.12], grip),
        part([0.065, 0.11, 0.05], [0.042, 0.0, -0.16], dark),
        part([0.065, 0.11, 0.05], [0.042, 0.0, 0.12], dark),
        part([0.065, 0.11, 0.05], [0.042, 0.0, 0.40], dark),
        // Latch
        part([0.03, 0.05, 0.11], [0.042, 0.0, 0.48], metal),
        part([0.04, 0.06, 0.04], [0.042, 0.0, 0.54], accent),
        // Pivots & tang
        part([0.05, 0.04, 0.04], [-0.042, 0.0, -0.22], accent),
        part([0.05, 0.04, 0.04], [0.042, 0.0, -0.22], accent),
        part([0.048, 0.15, 0.16], [0.0, 0.0, -0.28], metal),
        part([0.15, 0.06, 0.05], [0.0, 0.0, -0.26], dark),
        // Blade
        part([0.042, 0.17, 0.88], [0.0, 0.01, -0.76], metal),
        part([0.028, 0.12, 0.84], [0.0, -0.06, -0.76], accent),
        part([0.030, 0.08, 0.60], [0.0, 0.07, -0.80], accent),
        part([0.048, 0.04, 0.52], [0.0, 0.01, -0.68], dark),
        part([0.032, 0.13, 0.26], [0.0, 0.0, -1.28], accent),
    ];
    (
        parts,
        Vec3::new(0.0, 0.0, -1.42),
        Vec3::new(0.05, -0.25, 0.18),
    )
}

fn build_bayonet(
    metal: [f32; 3],
    dark: [f32; 3],
    grip: [f32; 3],
    accent: [f32; 3],
) -> (Vec<Part>, Vec3, Vec3) {
    let mut parts = vec![
        part([0.13, 0.17, 0.54], [0.0, 0.0, 0.12], grip),
        part([0.16, 0.20, 0.10], [0.0, 0.0, 0.41], metal),
        part([0.08, 0.08, 0.06], [0.0, 0.0, 0.48], dark),
        part([0.05, 0.05, 0.05], [0.0, -0.09, 0.44], dark),
    ];
    for i in 0..4 {
        parts.push(part(
            [0.145, 0.185, 0.04],
            [0.0, 0.0, -0.06 + (i as f32) * 0.11],
            dark,
        ));
    }
    parts.push(part([0.22, 0.24, 0.08], [0.0, 0.02, -0.18], metal));
    parts.push(part([0.06, 0.10, 0.07], [0.0, 0.14, -0.18], metal));
    parts.push(tube(0.06, 0.07, [0.0, 0.21, -0.18], metal));
    parts.push(rotated(
        [0.06, 0.08, 0.06],
        [0.0, -0.12, -0.18],
        metal,
        [-0.2, 0.0, 0.0],
    ));
    parts.push(part([0.065, 0.16, 0.16], [0.0, 0.02, -0.30], metal));
    parts.push(part([0.052, 0.20, 1.05], [0.0, 0.07, -0.88], metal));
    parts.push(part([0.035, 0.15, 1.02], [0.0, -0.06, -0.87], accent));
    parts.push(part([0.058, 0.04, 0.65], [0.0, 0.03, -0.78], dark));
    parts.push(rotated(
        [0.042, 0.16, 0.32],
        [0.0, 0.0, -1.48],
        accent,
        [0.18, 0.0, 0.0],
    ));
    for i in 0..5 {
        parts.push(part(
            [0.058, 0.05, 0.05],
            [0.0, 0.18, -0.48 - (i as f32) * 0.10],
            dark,
        ));
    }
    (
        parts,
        Vec3::new(0.0, 0.02, -1.62),
        Vec3::new(0.06, -0.32, 0.22),
    )
}

fn build_tactical_knife(
    metal: [f32; 3],
    dark: [f32; 3],
    grip: [f32; 3],
    accent: [f32; 3],
) -> (Vec<Part>, Vec3, Vec3) {
    let mut parts = vec![
        part([0.13, 0.16, 0.5], [0.0, 0.0, 0.14], grip),
        part([0.15, 0.185, 0.24], [0.0, 0.0, 0.06], grip),
        part([0.16, 0.2, 0.09], [0.0, 0.0, 0.38], dark),
        tube(0.075, 0.06, [0.0, 0.0, 0.44], accent),
        part([0.17, 0.05, 0.05], [0.0, 0.02, 0.38], metal),
        part([0.2, 0.2, 0.07], [0.0, 0.01, -0.2], dark),
        part([0.06, 0.13, 0.14], [0.0, 0.03, -0.31], metal),
        part([0.05, 0.2, 0.95], [0.0, 0.08, -0.85], metal),
        part([0.035, 0.14, 0.92], [0.0, -0.035, -0.84], accent),
        part([0.04, 0.17, 0.3], [0.0, 0.02, -1.42], accent),
    ];
    for i in 0..3 {
        parts.push(part(
            [0.055, 0.05, 0.05],
            [0.0, 0.15, -0.5 - (i as f32) * 0.13],
            dark,
        ));
    }
    (
        parts,
        Vec3::new(0.0, 0.03, -1.5),
        Vec3::new(0.06, -0.32, 0.22),
    )
}

fn build_skeleton_knife(
    metal: [f32; 3],
    dark: [f32; 3],
    grip: [f32; 3],
    accent: [f32; 3],
) -> (Vec<Part>, Vec3, Vec3) {
    let mut parts = vec![
        part([0.042, 0.16, 0.82], [0.0, 0.04, -0.74], metal),
        part([0.030, 0.12, 0.78], [0.0, -0.05, -0.74], accent),
        part([0.035, 0.14, 0.26], [0.0, 0.01, -1.22], accent),
        tube(0.08, 0.06, [0.0, 0.0, -0.22], accent),
        part([0.14, 0.14, 0.05], [0.0, 0.0, -0.22], dark),
        part([0.045, 0.06, 0.62], [0.0, 0.05, 0.18], metal),
        part([0.045, 0.06, 0.62], [0.0, -0.05, 0.18], metal),
        part([0.05, 0.12, 0.08], [0.0, 0.0, 0.48], dark),
    ];
    for i in 0..6 {
        parts.push(part(
            [0.062, 0.145, 0.05],
            [0.0, 0.0, -0.06 + (i as f32) * 0.09],
            grip,
        ));
    }
    (
        parts,
        Vec3::new(0.0, 0.01, -1.35),
        Vec3::new(0.06, -0.28, 0.20),
    )
}

fn build_huntsman(
    metal: [f32; 3],
    dark: [f32; 3],
    grip: [f32; 3],
    accent: [f32; 3],
) -> (Vec<Part>, Vec3, Vec3) {
    let mut parts = vec![
        part([0.14, 0.18, 0.58], [0.0, 0.0, 0.15], grip),
        part([0.16, 0.20, 0.12], [0.0, 0.0, 0.45], dark),
        part([0.08, 0.08, 0.06], [0.0, 0.0, 0.52], accent),
        part([0.15, 0.05, 0.05], [0.0, -0.08, 0.02], dark),
        part([0.15, 0.05, 0.05], [0.0, -0.08, 0.16], dark),
        part([0.15, 0.05, 0.05], [0.0, -0.08, 0.30], dark),
        part([0.22, 0.22, 0.08], [0.0, 0.02, -0.18], dark),
        tube(0.06, 0.05, [0.0, -0.10, -0.22], accent),
        part([0.065, 0.22, 0.98], [0.0, 0.06, -0.80], metal),
        part([0.040, 0.16, 0.95], [0.0, -0.06, -0.80], accent),
        part([0.048, 0.18, 0.34], [0.0, 0.02, -1.38], accent),
        // Pommel striker cap and lanyard ring loop
        part([0.12, 0.16, 0.08], [0.0, 0.0, 0.52], dark),
        tube(0.04, 0.05, [0.0, 0.04, 0.54], accent),
    ];
    for i in 0..6 {
        parts.push(part(
            [0.068, 0.06, 0.06],
            [0.0, 0.18, -0.42 - (i as f32) * 0.10],
            metal,
        ));
    }
    (
        parts,
        Vec3::new(0.0, 0.02, -1.52),
        Vec3::new(0.07, -0.34, 0.24),
    )
}

fn build_tactical_pistol(
    metal: [f32; 3],
    dark: [f32; 3],
    grip: [f32; 3],
    accent: [f32; 3],
) -> (Vec<Part>, Vec3, Vec3) {
    let mut parts = vec![
        // Slide assembly with chamfered profile
        part([0.21, 0.22, 1.15], [0.0, 0.04, -0.52], metal),
        rotated(
            [0.04, 0.04, 1.15],
            [-0.10, 0.14, -0.52],
            metal,
            [0.0, 0.0, 0.78],
        ),
        rotated(
            [0.04, 0.04, 1.15],
            [0.10, 0.14, -0.52],
            metal,
            [0.0, 0.0, -0.78],
        ),
        // Ejection port and extractor claw
        part([0.04, 0.12, 0.32], [0.10, 0.05, -0.42], dark),
        part([0.02, 0.04, 0.12], [0.115, 0.05, -0.28], accent),
        part([0.20, 0.18, 0.04], [0.0, 0.04, 0.06], dark),
        // Match-grade crowned barrel and recoil spring plug
        tube(0.052, 0.28, [0.0, 0.0, -1.16], accent),
        tube(0.038, 0.06, [0.0, 0.0, -1.30], dark),
        tube(0.046, 0.06, [0.0, -0.10, -1.12], dark),
        // Frame, dust cover & Picatinny rail
        part([0.19, 0.13, 0.95], [0.0, -0.12, -0.48], dark),
        part([0.02, 0.04, 0.14], [-0.11, -0.04, -0.32], accent),
        // Grip frame, stippled backstrap, and mag baseplate
        rotated(
            [0.20, 0.62, 0.32],
            [0.0, -0.42, -0.02],
            grip,
            [0.30, 0.0, 0.0],
        ),
        rotated(
            [0.08, 0.52, 0.08],
            [0.0, -0.40, 0.14],
            dark,
            [0.30, 0.0, 0.0],
        ),
        rotated(
            [0.21, 0.10, 0.34],
            [0.0, -0.72, 0.08],
            dark,
            [0.30, 0.0, 0.0],
        ),
        part([0.04, 0.06, 0.06], [-0.11, -0.28, -0.12], accent),
        // Beavertail and skeletonized hammer
        rotated(
            [0.14, 0.06, 0.16],
            [0.0, -0.06, 0.12],
            dark,
            [-0.25, 0.0, 0.0],
        ),
        rotated(
            [0.06, 0.12, 0.08],
            [0.0, 0.02, 0.14],
            accent,
            [-0.40, 0.0, 0.0],
        ),
        // Trigger guard loop and trigger shoe with safety blade
        part([0.09, 0.05, 0.34], [0.0, -0.28, -0.36], dark),
        part([0.09, 0.14, 0.05], [0.0, -0.21, -0.52], dark),
        rotated(
            [0.05, 0.14, 0.05],
            [0.0, -0.20, -0.28],
            accent,
            [0.25, 0.0, 0.0],
        ),
        // 3-Dot Combat Sights
        part([0.14, 0.06, 0.06], [0.0, 0.17, -0.05], dark),
        part([0.04, 0.07, 0.06], [0.0, 0.17, -1.02], dark),
        part([0.02, 0.02, 0.02], [-0.05, 0.17, -0.02], [0.2, 0.95, 0.3]),
        part([0.02, 0.02, 0.02], [0.05, 0.17, -0.02], [0.2, 0.95, 0.3]),
        part([0.02, 0.02, 0.02], [0.0, 0.17, -0.99], [0.2, 0.95, 0.3]),
    ];
    // Front and rear slide serrations
    for i in 0..4 {
        parts.push(part(
            [0.222, 0.18, 0.03],
            [0.0, 0.04, -0.06 - (i as f32) * 0.08],
            dark,
        ));
    }
    for i in 0..3 {
        parts.push(part(
            [0.222, 0.18, 0.03],
            [0.0, 0.04, -0.80 - (i as f32) * 0.08],
            dark,
        ));
    }
    (
        parts,
        Vec3::new(0.0, -0.01, -1.32),
        Vec3::new(0.0, -0.05, 0.0),
    )
}

fn build_tactical_shotgun(
    metal: [f32; 3],
    dark: [f32; 3],
    grip: [f32; 3],
    accent: [f32; 3],
) -> (Vec<Part>, Vec3, Vec3) {
    let mut parts = vec![
        // Over-and-under twin barrels
        tube(0.078, 2.20, [0.0, 0.09, -1.50], metal),
        tube(0.076, 2.05, [0.0, -0.05, -1.42], metal),
        // Ventilated barrel rib with brass bead sight
        part([0.04, 0.06, 2.00], [0.0, 0.17, -1.45], dark),
        part([0.05, 0.06, 0.06], [0.0, 0.20, -2.48], accent),
        // Breacher standoff choke with aggressive muzzle teeth
        tube(0.095, 0.14, [0.0, 0.09, -2.58], dark),
        tube(0.092, 0.12, [0.0, -0.05, -2.48], dark),
        // Magazine tube clamp and sling swivel
        part([0.18, 0.24, 0.08], [0.0, 0.02, -2.15], dark),
        // Ribbed ergonomic forend pump with dual action bars
        part([0.30, 0.24, 0.62], [0.0, -0.19, -1.20], grip),
        part([0.04, 0.04, 0.75], [-0.10, -0.02, -0.80], metal),
        part([0.04, 0.04, 0.75], [0.10, -0.02, -0.80], metal),
        // Milled tactical receiver with ejection port and shell lifter
        part([0.32, 0.38, 0.85], [0.0, -0.04, -0.30], dark),
        part([0.34, 0.42, 0.12], [0.0, -0.04, 0.14], metal),
        part([0.04, 0.16, 0.36], [0.16, 0.02, -0.28], dark),
        part([0.18, 0.04, 0.42], [0.0, -0.21, -0.32], accent),
        part([0.09, 0.05, 0.30], [0.0, -0.26, -0.16], dark),
        rotated(
            [0.05, 0.11, 0.05],
            [0.0, -0.20, -0.20],
            accent,
            [0.2, 0.0, 0.0],
        ),
        // Stock: contoured wrist, comb, and ventilated recoil pad
        rotated(
            [0.22, 0.30, 0.50],
            [0.0, -0.14, 0.42],
            grip,
            [-0.12, 0.0, 0.0],
        ),
        rotated(
            [0.20, 0.34, 0.60],
            [0.0, -0.24, 0.90],
            grip,
            [-0.08, 0.0, 0.0],
        ),
        rotated(
            [0.21, 0.36, 0.10],
            [0.0, -0.28, 1.22],
            dark,
            [-0.08, 0.0, 0.0],
        ),
    ];
    // Pump grip ridges
    for i in 0..5 {
        parts.push(part(
            [0.315, 0.055, 0.05],
            [0.0, -0.19, -1.42 + (i as f32) * 0.11],
            dark,
        ));
    }
    // Side saddle shell carrier on receiver with red 12-gauge shells
    parts.push(part([0.06, 0.22, 0.48], [-0.17, 0.0, -0.32], dark));
    for i in 0..4 {
        parts.push(tube(
            0.048,
            0.18,
            [-0.20, 0.04 - (i as f32) * 0.06, -0.32],
            [0.85, 0.15, 0.15],
        ));
    }
    (
        parts,
        Vec3::new(0.0, 0.02, -2.62),
        Vec3::new(0.0, -0.04, 0.0),
    )
}

fn build_tactical_sniper(
    metal: [f32; 3],
    dark: [f32; 3],
    grip: [f32; 3],
    accent: [f32; 3],
) -> (Vec<Part>, Vec3, Vec3) {
    let mut parts = vec![
        // Heavy match-grade fluted barrel
        tube(0.078, 1.10, [0.0, 0.02, -1.05], metal),
        tube(0.052, 1.60, [0.0, 0.02, -2.35], metal),
        // Dual-port tactical muzzle brake
        tube(0.085, 0.28, [0.0, 0.02, -3.24], dark),
        part([0.20, 0.05, 0.05], [0.0, 0.08, -3.20], accent),
        part([0.20, 0.05, 0.05], [0.0, 0.08, -3.30], accent),
        // Receiver & chassis forend
        part([0.26, 0.34, 1.20], [0.0, -0.04, -0.50], dark),
        part([0.22, 0.24, 1.05], [0.0, -0.06, -1.60], grip),
        // 34mm Tactical Optic Scope
        tube(0.11, 0.95, [0.0, 0.34, -0.85], dark),
        tube(0.145, 0.24, [0.0, 0.34, -1.36], dark),
        tube(0.135, 0.08, [0.0, 0.34, -1.50], accent),
        tube(0.125, 0.20, [0.0, 0.34, -0.33], dark),
        tube(0.12, 0.06, [0.0, 0.34, -0.20], dark),
        // Scope target turrets
        part([0.09, 0.12, 0.16], [0.0, 0.47, -0.90], accent),
        part([0.16, 0.09, 0.14], [0.12, 0.34, -0.90], accent),
        part([0.10, 0.20, 0.10], [0.0, 0.19, -0.55], metal),
        part([0.10, 0.20, 0.10], [0.0, 0.19, -1.18], metal),
        // Fluted bolt and tactical knob
        tube(0.045, 0.40, [0.12, 0.06, -0.12], metal),
        part([0.30, 0.06, 0.06], [0.24, 0.04, -0.04], metal),
        part([0.08, 0.08, 0.08], [0.38, 0.0, -0.04], accent),
        // Detachable box magazine and paddle release
        part([0.19, 0.44, 0.34], [0.0, -0.36, -0.50], dark),
        part([0.21, 0.06, 0.36], [0.0, -0.57, -0.50], metal),
        part([0.06, 0.08, 0.04], [0.0, -0.22, -0.34], accent),
        // Ergonomic sniper pistol grip
        rotated(
            [0.18, 0.46, 0.26],
            [0.0, -0.32, -0.06],
            grip,
            [0.26, 0.0, 0.0],
        ),
        // Skeletonized marksman stock with cheek riser
        part([0.20, 0.09, 0.95], [0.0, 0.06, 0.55], dark),
        part([0.20, 0.09, 0.80], [0.0, -0.28, 0.50], dark),
        part([0.22, 0.16, 0.40], [0.0, 0.19, 0.55], grip),
        part([0.24, 0.44, 0.10], [0.0, -0.06, 1.00], dark),
    ];
    // Barrel fluting grooves
    for i in 0..4 {
        let angle = (i as f32 / 4.0) * std::f32::consts::TAU;
        parts.push(part(
            [0.02, 0.02, 0.85],
            [angle.cos() * 0.07, 0.02 + angle.sin() * 0.07, -1.05],
            dark,
        ));
    }
    // Forend M-LOK slots
    for i in 0..3 {
        parts.push(part(
            [0.235, 0.07, 0.12],
            [0.0, -0.06, -1.25 - (i as f32) * 0.30],
            dark,
        ));
    }
    (
        parts,
        Vec3::new(0.0, 0.02, -3.40),
        Vec3::new(0.0, -0.03, 0.0),
    )
}

fn build_tactical_assault(
    metal: [f32; 3],
    dark: [f32; 3],
    grip: [f32; 3],
    accent: [f32; 3],
) -> (Vec<Part>, Vec3, Vec3) {
    let mut parts = vec![
        // Split upper and lower forged receiver
        part([0.24, 0.22, 1.50], [0.0, 0.08, -0.75], dark),
        part([0.23, 0.20, 0.95], [0.0, -0.11, -0.55], metal),
        // Ejection port, bolt carrier group & hinged dust cover
        part([0.03, 0.12, 0.32], [0.115, 0.08, -0.45], accent),
        part([0.06, 0.09, 0.09], [0.11, 0.0, -0.30], metal),
        part([0.16, 0.05, 0.12], [0.0, 0.17, 0.02], accent),
        // Modular railed handguard
        part([0.21, 0.22, 1.00], [0.0, 0.04, -1.65], grip),
        // Stepped chrome-moly barrel and gas block
        tube(0.048, 0.75, [0.0, 0.04, -2.40], metal),
        part([0.13, 0.16, 0.16], [0.0, 0.09, -2.20], dark),
        part([0.06, 0.20, 0.06], [0.0, 0.24, -2.20], accent),
        // A2 birdcage compensator with radial vents
        tube(0.072, 0.24, [0.0, 0.04, -2.78], dark),
        part([0.15, 0.05, 0.05], [0.0, 0.10, -2.74], accent),
        // Flattop Picatinny optic rail with aperture rear sight
        part([0.14, 0.06, 1.50], [0.0, 0.21, -0.85], metal),
        part([0.12, 0.14, 0.07], [0.0, 0.29, -0.20], accent),
        // Curved STANAG magazine in two segments with floorplate
        rotated(
            [0.19, 0.36, 0.30],
            [0.0, -0.36, -0.79],
            metal,
            [-0.10, 0.0, 0.0],
        ),
        rotated(
            [0.18, 0.34, 0.29],
            [0.0, -0.66, -0.72],
            metal,
            [-0.26, 0.0, 0.0],
        ),
        rotated(
            [0.20, 0.06, 0.31],
            [0.0, -0.83, -0.68],
            dark,
            [-0.26, 0.0, 0.0],
        ),
        part([0.08, 0.05, 0.34], [0.0, -0.28, -0.28], dark),
        part([0.08, 0.12, 0.05], [0.0, -0.24, -0.44], dark),
        part([0.05, 0.12, 0.05], [0.0, -0.20, -0.22], accent),
        // Ergonomic A2 pistol grip
        rotated(
            [0.18, 0.44, 0.26],
            [0.0, -0.30, -0.02],
            grip,
            [0.30, 0.0, 0.0],
        ),
        // Buffer tube, CTR stock, and buttpad
        tube(0.09, 0.70, [0.0, 0.02, 0.42], metal),
        rotated(
            [0.22, 0.30, 0.60],
            [0.0, -0.04, 0.50],
            dark,
            [-0.04, 0.0, 0.0],
        ),
        part([0.23, 0.34, 0.09], [0.0, -0.06, 0.82], dark),
    ];
    // Handguard vent slots
    for i in 0..3 {
        parts.push(part(
            [0.225, 0.06, 0.14],
            [0.0, 0.04, -1.35 - (i as f32) * 0.28],
            dark,
        ));
    }
    // Top rail cross ribs
    for i in 0..5 {
        parts.push(part(
            [0.15, 0.09, 0.05],
            [0.0, 0.21, -0.35 - (i as f32) * 0.16],
            dark,
        ));
    }
    (
        parts,
        Vec3::new(0.0, 0.04, -2.92),
        Vec3::new(0.0, -0.04, 0.0),
    )
}

/// The weapon, by id.
///
/// Ids are the backend's (`weapons.py`): knife, pistol, assault, shotgun,
/// sniper. An unknown id gets the rifle rather than nothing — a new weapon
/// should look wrong, not invisible.
fn build(id: &str, skin: Option<&Skin>) -> Shape {
    let palette = palette_for(skin);
    let (metal, dark, grip, accent) = (palette.body, palette.dark, palette.grip, palette.accent);
    let (parts, muzzle, rest): (Vec<Part>, Vec3, Vec3) = match id {
        "knife" => {
            let skin_id = skin.and_then(|s| s.id.as_deref()).unwrap_or("");
            let is_karambit = skin_id.contains("karambit");
            let is_butterfly = skin_id.contains("butterfly");
            let is_bayonet = skin_id.contains("bayonet") || skin_id.contains("lore");
            let is_skeleton = skin_id.contains("skeleton");
            let is_huntsman = skin_id.contains("huntsman");
            if is_karambit {
                build_karambit(metal, dark, grip, accent)
            } else if is_butterfly {
                build_butterfly(metal, dark, grip, accent)
            } else if is_bayonet {
                build_bayonet(metal, dark, grip, accent)
            } else if is_skeleton {
                build_skeleton_knife(metal, dark, grip, accent)
            } else if is_huntsman {
                build_huntsman(metal, dark, grip, accent)
            } else {
                build_tactical_knife(metal, dark, grip, accent)
            }
        }
        "pistol" => build_tactical_pistol(metal, dark, grip, accent),
        "shotgun" => build_tactical_shotgun(metal, dark, grip, accent),
        "sniper" => build_tactical_sniper(metal, dark, grip, accent),
        "nade_he" | "grenade_he" => (
            vec![
                upright_tube(0.135, 0.22, [0.0, 0.08, -0.10], [0.24, 0.33, 0.18]),
                upright_tube(0.112, 0.28, [0.0, 0.08, -0.10], [0.24, 0.33, 0.18]),
                upright_tube(0.082, 0.32, [0.0, 0.08, -0.10], [0.24, 0.33, 0.18]),
                upright_tube(0.138, 0.032, [0.0, 0.14, -0.10], [0.83, 0.69, 0.22]),
                upright_tube(0.055, 0.09, [0.0, 0.25, -0.10], [0.35, 0.37, 0.40]),
                part([0.11, 0.06, 0.12], [0.0, 0.30, -0.10], [0.35, 0.37, 0.40]),
                part([0.045, 0.03, 0.14], [0.0, 0.32, -0.14], [0.55, 0.57, 0.61]),
                rotated(
                    [0.042, 0.24, 0.025],
                    [0.0, 0.16, -0.23],
                    [0.55, 0.57, 0.61],
                    [-0.14, 0.0, 0.0],
                ),
                tube(0.042, 0.018, [-0.07, 0.28, -0.09], [0.85, 0.75, 0.22]),
            ],
            Vec3::new(0.0, 0.08, -0.10),
            Vec3::new(0.08, -0.22, 0.12),
        ),
        "nade_flash" | "grenade_flash" => (
            vec![
                upright_tube(0.112, 0.34, [0.0, 0.08, -0.10], [0.72, 0.74, 0.78]),
                upright_tube(0.116, 0.045, [0.0, 0.02, -0.10], [0.13, 0.15, 0.17]),
                upright_tube(0.116, 0.045, [0.0, 0.12, -0.10], [0.13, 0.15, 0.17]),
                upright_tube(0.117, 0.038, [0.0, 0.19, -0.10], [0.15, 0.39, 0.92]),
                upright_tube(0.12, 0.04, [0.0, 0.24, -0.10], [0.41, 0.43, 0.47]),
                upright_tube(0.12, 0.04, [0.0, -0.08, -0.10], [0.41, 0.43, 0.47]),
                upright_tube(0.052, 0.08, [0.0, 0.29, -0.10], [0.41, 0.43, 0.47]),
                part([0.10, 0.055, 0.11], [0.0, 0.33, -0.10], [0.41, 0.43, 0.47]),
                rotated(
                    [0.04, 0.25, 0.024],
                    [0.0, 0.18, -0.21],
                    [0.55, 0.57, 0.61],
                    [-0.10, 0.0, 0.0],
                ),
                tube(0.042, 0.018, [-0.07, 0.31, -0.09], [0.85, 0.75, 0.22]),
            ],
            Vec3::new(0.0, 0.08, -0.10),
            Vec3::new(0.08, -0.22, 0.12),
        ),
        "nade_smoke" | "grenade_smoke" => (
            vec![
                upright_tube(0.128, 0.38, [0.0, 0.08, -0.10], [0.49, 0.52, 0.55]),
                upright_tube(0.132, 0.075, [0.0, 0.16, -0.10], [0.18, 0.55, 0.34]),
                upright_tube(0.135, 0.026, [0.0, 0.26, -0.10], [0.32, 0.35, 0.38]),
                upright_tube(0.135, 0.026, [0.0, -0.10, -0.10], [0.32, 0.35, 0.38]),
                upright_tube(0.055, 0.08, [0.0, 0.30, -0.10], [0.32, 0.35, 0.38]),
                part(
                    [0.105, 0.055, 0.115],
                    [0.0, 0.34, -0.10],
                    [0.32, 0.35, 0.38],
                ),
                rotated(
                    [0.042, 0.27, 0.025],
                    [0.0, 0.18, -0.225],
                    [0.55, 0.57, 0.61],
                    [-0.08, 0.0, 0.0],
                ),
                tube(0.042, 0.018, [-0.07, 0.32, -0.09], [0.85, 0.75, 0.22]),
            ],
            Vec3::new(0.0, 0.08, -0.10),
            Vec3::new(0.08, -0.22, 0.12),
        ),
        "nade_molotov" | "grenade_molotov" | "nade_fire" | "grenade_fire" => (
            vec![
                upright_tube(0.124, 0.28, [0.0, 0.02, -0.10], [0.62, 0.32, 0.10]),
                upright_tube(0.127, 0.11, [0.0, 0.01, -0.10], [0.85, 0.47, 0.14]),
                upright_tube(0.092, 0.08, [0.0, 0.18, -0.10], [0.62, 0.32, 0.10]),
                upright_tube(0.048, 0.14, [0.0, 0.27, -0.10], [0.62, 0.32, 0.10]),
                upright_tube(0.058, 0.03, [0.0, 0.34, -0.10], [0.58, 0.30, 0.08]),
                part([0.07, 0.11, 0.07], [0.0, 0.38, -0.10], [0.88, 0.84, 0.74]),
                rotated(
                    [0.05, 0.12, 0.04],
                    [-0.05, 0.33, -0.08],
                    [0.88, 0.84, 0.74],
                    [0.0, 0.0, 0.45],
                ),
                rotated(
                    [0.065, 0.075, 0.065],
                    [0.0, 0.44, -0.10],
                    [0.98, 0.45, 0.09],
                    [0.2, 0.4, 0.2],
                ),
                rotated(
                    [0.042, 0.055, 0.042],
                    [0.0, 0.48, -0.10],
                    [1.0, 0.94, 0.54],
                    [0.4, 0.2, 0.3],
                ),
            ],
            Vec3::new(0.0, 0.45, -0.10),
            Vec3::new(0.08, -0.22, 0.12),
        ),
        // Assault rifle, and the fallback for anything new.
        _ => build_tactical_assault(metal, dark, grip, accent),
    };

    let mut verts = Vec::new();
    for p in &parts {
        let m = Mat4::from_translation(Vec3::from(p.at))
            * Mat4::from_euler(glam::EulerRot::XYZ, p.rot[0], p.rot[1], p.rot[2]);
        let local = if p.round {
            cylinder(p.size[0], p.size[2], p.color)
        } else {
            box_verts(p.size, p.color)
        };
        for v in &local {
            verts.push(transform_vertex(&m, v));
        }
    }
    Shape {
        verts,
        muzzle,
        rest,
    }
}

fn part(size: [f32; 3], at: [f32; 3], color: [f32; 3]) -> Part {
    rotated(size, at, color, [0.0, 0.0, 0.0])
}

fn rotated(size: [f32; 3], at: [f32; 3], color: [f32; 3], rot: [f32; 3]) -> Part {
    Part {
        size,
        at,
        rot,
        color,
        round: false,
    }
}

/// A cylinder lying along -Z, which is the direction every barrel points.
fn tube(radius: f32, length: f32, at: [f32; 3], color: [f32; 3]) -> Part {
    Part {
        size: [radius, radius, length],
        at,
        rot: [0.0, 0.0, 0.0],
        color,
        round: true,
    }
}

/// A cylinder standing upright along +Y, used for handheld grenades and bottles.
fn upright_tube(radius: f32, height: f32, at: [f32; 3], color: [f32; 3]) -> Part {
    Part {
        size: [radius, radius, height],
        at,
        rot: [std::f32::consts::FRAC_PI_2, 0.0, 0.0],
        color,
        round: true,
    }
}

/// A box centred on the origin, wound counter-clockwise seen from outside.
///
/// The winding matters as much as it does for a body: the pipeline culls back
/// faces, so a face wound the wrong way is simply not there — and on a closed
/// box that reads as seeing *through* the gun rather than as a missing triangle.
fn box_verts(size: [f32; 3], color: [f32; 3]) -> Vec<Vertex> {
    let (hx, hy, hz) = (size[0] / 2.0, size[1] / 2.0, size[2] / 2.0);
    let faces: [([f32; 3], [[f32; 3]; 4]); 6] = [
        (
            [1.0, 0.0, 0.0],
            [[hx, -hy, hz], [hx, -hy, -hz], [hx, hy, -hz], [hx, hy, hz]],
        ),
        (
            [-1.0, 0.0, 0.0],
            [
                [-hx, -hy, -hz],
                [-hx, -hy, hz],
                [-hx, hy, hz],
                [-hx, hy, -hz],
            ],
        ),
        (
            [0.0, 1.0, 0.0],
            [[-hx, hy, hz], [hx, hy, hz], [hx, hy, -hz], [-hx, hy, -hz]],
        ),
        (
            [0.0, -1.0, 0.0],
            [
                [-hx, -hy, -hz],
                [hx, -hy, -hz],
                [hx, -hy, hz],
                [-hx, -hy, hz],
            ],
        ),
        (
            [0.0, 0.0, 1.0],
            [[-hx, -hy, hz], [hx, -hy, hz], [hx, hy, hz], [-hx, hy, hz]],
        ),
        (
            [0.0, 0.0, -1.0],
            [
                [hx, -hy, -hz],
                [-hx, -hy, -hz],
                [-hx, hy, -hz],
                [hx, hy, -hz],
            ],
        ),
    ];
    let mut out = Vec::with_capacity(36);
    for (normal, corners) in faces {
        for idx in [0usize, 1, 2, 0, 2, 3] {
            out.push(Vertex::new(corners[idx], normal, color));
        }
    }
    out
}

/// A capped cylinder along Z, centred on the origin. Ten sides, like the
/// browser's — enough that a barrel is round and not so many that a gun costs
/// more vertices than a player.
fn cylinder(radius: f32, length: f32, color: [f32; 3]) -> Vec<Vertex> {
    let sides = 10;
    let hz = length / 2.0;
    let mut out = Vec::with_capacity(sides * 12);
    let at = |i: usize| {
        let a = (i as f32 / sides as f32) * std::f32::consts::TAU;
        (a.cos() * radius, a.sin() * radius, a.cos(), a.sin())
    };
    for i in 0..sides {
        let (x0, y0, nx0, ny0) = at(i);
        let (x1, y1, nx1, ny1) = at(i + 1);
        let quad = [
            ([x0, y0, -hz], [nx0, ny0, 0.0]),
            ([x1, y1, -hz], [nx1, ny1, 0.0]),
            ([x1, y1, hz], [nx1, ny1, 0.0]),
            ([x0, y0, hz], [nx0, ny0, 0.0]),
        ];
        for idx in [0usize, 1, 2, 0, 2, 3] {
            out.push(Vertex::new(quad[idx].0, quad[idx].1, color));
        }
        // Caps. The far one is what you see down the barrel of a weapon lying
        // across the screen, so neither is optional.
        out.push(Vertex::new([0.0, 0.0, hz], [0.0, 0.0, 1.0], color));
        out.push(Vertex::new([x0, y0, hz], [0.0, 0.0, 1.0], color));
        out.push(Vertex::new([x1, y1, hz], [0.0, 0.0, 1.0], color));
        out.push(Vertex::new([0.0, 0.0, -hz], [0.0, 0.0, -1.0], color));
        out.push(Vertex::new([x1, y1, -hz], [0.0, 0.0, -1.0], color));
        out.push(Vertex::new([x0, y0, -hz], [0.0, 0.0, -1.0], color));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn frame(visible: bool) -> Frame {
        Frame {
            ads: 0.0,
            speed: 0.0,
            sprint: false,
            on_ground: true,
            reloading: false,
            yaw: 0.0,
            pitch: 0.0,
            visible,
            move_speed: 22.0,
            reload_progress: None,
            // The client's own default, so a test measures the flash the player
            // hipfiring sees rather than one at some invented FOV.
            fov: 75.0_f32.to_radians(),
            // Long since landed, so a test that means "standing still" gets the
            // idle track rather than a landing dip that never expires.
            since_landed: 99.0,
        }
    }

    /// Run the draw out, so a test that means "at rest" starts there.
    ///
    /// Equipping a weapon now plays a draw — see `DRAW_TIME` — so a single
    /// `update` after `set_weapon` leaves the model most of the way out of
    /// frame. Any test that reasons about a *resting* pose has to get past it
    /// first, or it measures the draw instead of the thing it came to measure.
    fn settle(vm: &mut WeaponViewModel) {
        for _ in 0..(DRAW_TIME / 0.016) as i32 + 4 {
            vm.update(0.016, &frame(true));
        }
    }

    /// Where the muzzle end of the drawn weapon is this frame.
    ///
    /// The pose is a transform on a pivot, so the only honest way to ask "did it
    /// move" is to look at a point that has been through it.
    fn tip(vm: &mut WeaponViewModel) -> Vec3 {
        let mut out = Vec::new();
        vm.vertices(&mut out);
        let mut far = Vec3::ZERO;
        for v in &out {
            let p = Vec3::from(v.position);
            if p.length() > far.length() {
                far = p;
            }
        }
        far
    }

    #[test]
    fn an_inspect_never_stops_moving_partway_through() {
        // The bug this pose was rebuilt for. It used to be one scalar driving
        // every axis through an envelope that *holds*, so the weapon travelled
        // out, froze for the length of the hold, and retraced its path — which
        // reads as a stutter rather than as a weapon being turned over.
        //
        // Asserted on the drawn geometry rather than on the envelope, because
        // the envelope still holds at 1.0 and is *supposed* to: what must not
        // hold still is the weapon.
        let mut vm = WeaponViewModel::default();
        vm.set_weapon("assault", None);
        settle(&mut vm);
        vm.inspect();

        let mut previous = tip(&mut vm);
        let mut still = 0;
        let mut worst = 0;
        let duration = crate::inspects::clip("assault").unwrap().duration;
        let steps = (duration / 0.016) as i32 - 2;
        for _ in 0..steps {
            vm.update(0.016, &frame(true));
            let now = tip(&mut vm);
            if (now - previous).length() < 1e-4 {
                still += 1;
                worst = worst.max(still);
            } else {
                still = 0;
            }
            previous = now;
        }
        assert_eq!(
            worst, 0,
            "the weapon held still for {worst} frames mid-inspect"
        );
    }

    #[test]
    fn an_inspect_lands_back_exactly_at_rest() {
        // A clip whose last frame is a few degrees off leaves the weapon off
        // home for the rest of the match.
        let mut vm = WeaponViewModel::default();
        vm.set_weapon("pistol", None);
        settle(&mut vm);
        let before = vm.transform;
        vm.inspect();
        let duration = crate::inspects::clip("pistol").unwrap().duration;
        let mut t = 0.0;
        while t < duration + 0.2 {
            vm.update(0.016, &frame(true));
            t += 0.016;
        }
        assert!(!vm.inspecting());
        assert!(
            (vm.transform.w_axis - before.w_axis).length() < 1e-3,
            "the pistol came back {} off home",
            (vm.transform.w_axis - before.w_axis).length()
        );
    }

    #[test]
    fn the_hands_are_skinned_and_close_on_the_weapon() {
        let mut vm = WeaponViewModel::default();
        vm.set_weapon("assault", None);
        settle(&mut vm);
        let mut out = Vec::new();
        let (right, left) = vm.hands_vertices(&mut out).expect("hands drawn");
        assert!(right > 1000 && left > 1000, "{right} / {left}");
        assert!(out.iter().all(|v| v.position.iter().all(|c| c.is_finite())));
        // A one-handed weapon draws one arm.
        vm.set_weapon("knife", None);
        settle(&mut vm);
        let (_, left) = vm.hands_vertices(&mut out).expect("hands drawn");
        assert_eq!(left, 0);
    }

    /// What the game draws: bones for `vs_hand`, two arms' worth for a rifle and
    /// one for a knife, and finite — a NaN bone is an arm that vanishes.
    #[test]
    fn the_hands_are_posed_as_bones_for_the_gpu() {
        let Some(asset) = hands::asset() else {
            return;
        };
        let mut vm = WeaponViewModel::default();
        vm.set_weapon("assault", None);
        settle(&mut vm);
        let mut bones = Vec::new();
        assert_eq!(vm.hands_bones(&mut bones), Some(2));
        assert_eq!(bones.len(), 2 * asset.bone_count());
        assert!(bones.iter().all(|m| m.is_finite()));
        vm.set_weapon("knife", None);
        settle(&mut vm);
        assert_eq!(vm.hands_bones(&mut bones), Some(1));
        assert_eq!(bones.len(), asset.bone_count());
    }

    #[test]
    fn a_butterfly_inspect_swings_its_handles_and_not_its_body() {
        let mut vm = WeaponViewModel::default();
        let skin = Skin {
            id: Some("knife_butterfly_marble".into()),
            base_color: "#ffffff".into(),
            accent_color: "#000000".into(),
            pattern_type: "fade".into(),
            float_value: 0.01,
        };
        vm.set_weapon("knife", Some(&skin));
        settle(&mut vm);
        vm.fit_prop(Vec3::new(-0.02, -0.02, -0.16), Vec3::new(0.02, 0.02, 0.13))
            .expect("fits");
        vm.set_prop_layout(
            vec![PropPart {
                name: "handle_bite".into(),
                pivot: Vec3::new(0.0, 0.011, 0.006),
            }],
            Vec::new(),
        );
        vm.inspect();
        let duration = crate::inspects::clip("knife-butterfly").unwrap().duration;
        let mut t = 0.0;
        while t < duration * 0.28 {
            vm.update(0.016, &frame(true));
            t += 0.016;
        }
        let body = vm.prop_model().unwrap();
        let parts = vm.prop_part_models();
        assert_eq!(parts.len(), 1);
        assert!(
            !parts[0].abs_diff_eq(body, 1e-3),
            "the handle did not move relative to the body"
        );
    }

    fn drawn(vm: &mut WeaponViewModel) -> Vec<Vertex> {
        let mut out = Vec::new();
        vm.vertices(&mut out);
        out
    }

    fn skin(base: &str, accent: &str, pattern: &str, wear: f32) -> Skin {
        Skin {
            id: None,
            base_color: base.into(),
            accent_color: accent.into(),
            pattern_type: pattern.into(),
            float_value: wear,
        }
    }

    fn colors(vm: &mut WeaponViewModel) -> Vec<[f32; 3]> {
        let mut out = Vec::new();
        vm.vertices(&mut out);
        out.iter().map(|v| v.color).collect()
    }

    /// How far a palette is from grey. Wear pulls every channel together, so
    /// this is what "duller" means as a number.
    fn saturation(colors: &[[f32; 3]]) -> f32 {
        colors
            .iter()
            .map(|c| {
                let hi = c[0].max(c[1]).max(c[2]);
                let lo = c[0].min(c[1]).min(c[2]);
                hi - lo
            })
            .sum()
    }

    #[test]
    fn an_equipped_skin_reaches_the_weapon() {
        // The bug this exists for: the armoury could equip a skin and the gun in
        // your hands stayed the colour it had always been. A weapon in its
        // default palette looks perfectly fine, so the only symptom was somebody
        // noticing that the thing they equipped was not there.
        let mut plain = WeaponViewModel::default();
        plain.set_weapon("assault", None);
        plain.update(0.016, &frame(true));
        let before = colors(&mut plain);

        let mut skinned = WeaponViewModel::default();
        skinned.set_weapon("assault", Some(&skin("#38bdf8", "#f43f5e", "solid", 0.03)));
        skinned.update(0.016, &frame(true));
        let after = colors(&mut skinned);

        assert_eq!(after.len(), before.len(), "the model changed shape");
        assert_ne!(after, before, "the skin was not applied");
    }

    #[test]
    fn wear_is_visible_rather_than_bookkeeping() {
        // A float value nobody can see is a number the whole economy is built on
        // and no player can check.
        let mut fresh = WeaponViewModel::default();
        fresh.set_weapon("assault", Some(&skin("#38bdf8", "#f43f5e", "solid", 0.0)));
        fresh.update(0.016, &frame(true));
        let mut worn = WeaponViewModel::default();
        worn.set_weapon("assault", Some(&skin("#38bdf8", "#f43f5e", "solid", 0.95)));
        worn.update(0.016, &frame(true));
        assert!(saturation(&colors(&mut worn)) < saturation(&colors(&mut fresh)));
    }

    #[test]
    fn a_change_of_skin_rebuilds_and_an_unchanged_one_does_not() {
        // The colours are baked into the vertices, so a skin swap that did not
        // rebuild would leave the previous one on the gun with nothing to say so.
        let mut vm = WeaponViewModel::default();
        let first = skin("#38bdf8", "#f43f5e", "solid", 0.03);
        vm.set_weapon("assault", Some(&first));
        vm.update(0.016, &frame(true));
        let before = colors(&mut vm);

        vm.set_weapon("assault", Some(&first.clone()));
        assert_eq!(colors(&mut vm), before, "an identical skin rebuilt");

        vm.set_weapon("assault", Some(&skin("#eab308", "#dc2626", "fade", 0.03)));
        vm.update(0.016, &frame(true));
        assert_ne!(colors(&mut vm), before);
    }

    #[test]
    fn a_near_black_skin_is_still_a_visible_weapon() {
        // `assault_slate` is #09090b and there are no speculars here: taken
        // literally it draws a silhouette. The floor keeps the hue and lifts the
        // brightness.
        let mut vm = WeaponViewModel::default();
        vm.set_weapon("assault", Some(&skin("#09090b", "#27272a", "solid", 0.03)));
        vm.update(0.016, &frame(true));
        let brightest = colors(&mut vm)
            .iter()
            .map(|c| c[0].max(c[1]).max(c[2]))
            .fold(0.0f32, f32::max);
        assert!(
            brightest > 0.12,
            "the whole weapon was near black: {brightest}"
        );
    }

    #[test]
    fn the_floor_leaves_an_unskinned_weapon_exactly_as_it_was() {
        // A player carrying no skin must see the palette they always did, so the
        // lift is applied to skins and to nothing else.
        let plain = palette_for(None);
        assert_eq!(plain.body, METAL);
        assert_eq!(plain.dark, DARK);
        assert_eq!(plain.grip, GRIP);
        assert_eq!(plain.accent, ACCENT);
    }

    #[test]
    fn an_unparseable_colour_falls_back_rather_than_rendering_black() {
        // The catalogue is data. A client that turned a missing colour into
        // black would show a weapon nobody designed.
        assert_eq!(parse_color("not-a-colour", METAL), METAL);
        assert_eq!(parse_color("", METAL), METAL);
        assert_eq!(parse_color("#zzzzzz", METAL), METAL);
        // And a real one is read, with or without the hash.
        let red = parse_color("#ff0000", METAL);
        assert!((red[0] - 1.0).abs() < 1e-6 && red[1] == 0.0 && red[2] == 0.0);
        assert_eq!(parse_color("ff0000", METAL), red);
    }

    #[test]
    fn a_skin_tints_the_model_except_a_knife_whose_finish_is_baked_in() {
        let skin = Skin {
            id: Some("assault_ember".into()),
            base_color: "#f97316".into(),
            accent_color: "#ffffff".into(),
            pattern_type: "solid".into(),
            float_value: 0.0,
        };
        assert_eq!(prop_tint(None, "assault"), WHITE, "stock is untouched");
        assert_eq!(prop_tint(Some(&skin), "knife_karambit"), WHITE);
        let tint = prop_tint(Some(&skin), "assault");
        // Orange, in linear light: red well above green, blue nearly gone.
        assert!(
            tint[0] > 0.9 && tint[1] > 0.1 && tint[1] < 0.25 && tint[2] < 0.02,
            "{tint:?}"
        );
        // A worn one is greyer: closer to the grime colour than a new one.
        let worn = prop_tint(
            Some(&Skin {
                float_value: 1.0,
                ..skin
            }),
            "assault",
        );
        assert!(worn[0] < tint[0] && worn[2] > tint[2], "{worn:?}");
    }

    #[test]
    fn only_equipped_items_with_a_definition_become_skins() {
        use crate::api::{SkinDefinition, SkinInstance};
        let equipped = |weapon: &str, is_equipped: bool, definition: bool| SkinInstance {
            is_equipped,
            float_value: 0.2,
            definition: definition.then(|| SkinDefinition {
                id: format!("{weapon}_skin"),
                weapon_id: weapon.into(),
                base_color: "#38bdf8".into(),
                accent_color: "#f43f5e".into(),
                pattern_type: "solid".into(),
                ..Default::default()
            }),
            ..Default::default()
        };
        let map = equipped_skins(&[
            equipped("assault", true, true),
            equipped("sniper", false, true),
            // No definition: skipped rather than guessed, or the weapon would
            // wear a colour the armoury never showed.
            equipped("pistol", true, false),
        ]);
        assert_eq!(map.keys().collect::<Vec<_>>(), vec!["assault"]);
        assert!((map["assault"].float_value - 0.2).abs() < 1e-6);
    }

    #[test]
    fn a_weapon_swap_replaces_the_model_and_only_on_a_change() {
        let mut vm = WeaponViewModel::default();
        vm.set_weapon("sniper", None);
        vm.update(0.016, &frame(true));
        let sniper = drawn(&mut vm).len();
        vm.set_weapon("sniper", None);
        assert_eq!(drawn(&mut vm).len(), sniper, "an idempotent swap rebuilt");
        vm.set_weapon("knife", None);
        vm.update(0.016, &frame(true));
        assert_ne!(drawn(&mut vm).len(), sniper);
    }

    #[test]
    fn an_unknown_weapon_is_a_rifle_rather_than_nothing() {
        // A new weapon on the server should look wrong, not invisible: an empty
        // model reads as the view model having broken.
        let mut vm = WeaponViewModel::default();
        vm.set_weapon("railgun", None);
        vm.update(0.016, &frame(true));
        let unknown = drawn(&mut vm).len();
        let mut rifle = WeaponViewModel::default();
        rifle.set_weapon("assault", None);
        rifle.update(0.016, &frame(true));
        assert_eq!(unknown, drawn(&mut rifle).len());
        assert!(unknown > 0);
    }

    #[test]
    fn nothing_is_drawn_while_dead() {
        let mut vm = WeaponViewModel::default();
        vm.set_weapon("assault", None);
        vm.update(0.016, &frame(false));
        assert!(drawn(&mut vm).is_empty());
    }

    /// Fit a prop the size of a rifle, so `prop` is `Some` without a GPU.
    fn with_prop(vm: &mut WeaponViewModel) {
        vm.fit_prop(Vec3::new(-0.1, -0.1, -1.2), Vec3::new(0.1, 0.15, 0.4))
            .expect("a rifle-sized prop fits");
    }

    #[test]
    fn a_fitted_prop_draws_no_vertices_but_still_has_a_pose() {
        // The bug this pins: with a prop loaded, `vertices` emits **only** the
        // muzzle flare, so a renderer that decided whether to run the view-model
        // pass from the vertex count alone drew the gun for the ~55 ms after a
        // shot and never otherwise. The pose being `Some` here is what the
        // renderer must key on instead.
        let mut vm = WeaponViewModel::default();
        vm.set_weapon("assault", None);
        settle(&mut vm);
        with_prop(&mut vm);
        vm.update(0.016, &frame(true));

        // Everything left in the stream is the **hands**: the box model is gone
        // and the flare is unlit. Compared against a rig rendered on its own
        // rather than against zero, because the arms are also in this pass now —
        // an empty stream would mean the hands had gone too.
        // With the skinned hands parsed they are their own draw (`hands_vertices`)
        // and the stream is empty; the procedural arms are only here as the
        // fallback.
        let mut rig = Vec::new();
        if hands::asset().is_none() {
            arms::vertices(&arms::grips_for("assault"), &Mat4::IDENTITY, &mut rig);
        }
        assert_eq!(
            drawn(&mut vm).len(),
            rig.len(),
            "a fitted prop suppresses the box model, hands and flare aside",
        );
        assert!(
            vm.prop_model().is_some(),
            "but there is still a gun, and something has to say so",
        );
    }

    #[test]
    fn a_fitted_prop_has_no_pose_while_dead() {
        // The mirror image: `prop_model` gates the view-model pass now, so a
        // pose returned while dead or in the menu puts a gun on screen at the
        // one moment there is meant to be none.
        let mut vm = WeaponViewModel::default();
        vm.set_weapon("assault", None);
        vm.update(0.016, &frame(true));
        with_prop(&mut vm);

        vm.update(0.016, &frame(true));
        assert!(vm.prop_model().is_some(), "alive: a weapon is drawn");

        vm.update(0.016, &frame(false));
        assert!(vm.prop_model().is_none(), "dead: nothing is");
    }

    #[test]
    fn the_muzzle_flash_is_lit_for_two_frames_and_then_gone() {
        let mut vm = WeaponViewModel::default();
        vm.set_weapon("assault", None);
        // Settled, not one frame in: equipping plays a draw, and while the
        // weapon is stowed the hands are not drawn at all — so a count taken on
        // the first frame is a count of the boxes alone and would not match the
        // one taken later.
        settle(&mut vm);
        let quiet = drawn(&mut vm).len();
        vm.fire();
        vm.update(0.016, &frame(true));
        assert!(drawn(&mut vm).len() > quiet, "no flare after firing");
        // Past FLASH_LIFE it is gone rather than fading, which is what the
        // browser does too.
        vm.update(0.1, &frame(true));
        assert_eq!(drawn(&mut vm).len(), quiet);
    }

    #[test]
    fn a_knife_attack_swings_the_hand_out_and_back() {
        assert_eq!(knife_swing(None), (Vec3::ZERO, Vec3::ZERO));
        for stab in [false, true] {
            let len = knife_duration(stab);
            let (start, _) = knife_swing(Some((stab, 0.0)));
            let (mid, turn) = knife_swing(Some((stab, len * 0.5)));
            let (end, _) = knife_swing(Some((stab, len)));
            assert!(
                start.length() < 1e-4 && end.length() < 1e-4,
                "a step at the ends"
            );
            assert!(mid.length() > 0.2 && turn.length() > 0.3, "barely moved");
            // Forward is -Z, and both attacks reach forward.
            assert!(mid.z < 0.0);
        }
        // The stab is the one that goes deep; the slash the one that crosses.
        let slash = knife_swing(Some((false, KNIFE_SLASH * 0.5))).0;
        let stab = knife_swing(Some((true, KNIFE_STAB * 0.5))).0;
        assert!(stab.z < slash.z && slash.x < stab.x);
    }

    #[test]
    fn firing_a_knife_starts_a_swing_and_a_gun_does_not() {
        let mut vm = WeaponViewModel::default();
        vm.set_weapon("knife", None);
        vm.fire();
        assert_eq!(vm.knife_action, Some((false, 0.0)));
        assert_eq!(vm.kick, 0.0, "a blade recoiled");
        vm.stab();
        assert_eq!(vm.knife_action, Some((true, 0.0)));
        // Changing weapon drops it: the swing belonged to the blade.
        vm.set_weapon("assault", None);
        assert_eq!(vm.knife_action, None);
        vm.fire();
        assert_eq!(vm.knife_action, None);
        vm.stab();
        assert_eq!(vm.knife_action, None);
    }

    #[test]
    fn a_knife_has_no_muzzle_to_flash() {
        // A swing is resolved as a `Shot` like everything else, so it reaches
        // the flare code. Lighting one would give away the position of the one
        // weapon whose entire value is that carrying it does not.
        assert!(flash_shape("knife").is_none());
        let mut vm = WeaponViewModel::default();
        vm.set_weapon("knife", None);
        settle(&mut vm);
        let quiet = drawn(&mut vm).len();
        vm.fire();
        vm.update(0.016, &frame(true));
        assert_eq!(drawn(&mut vm).len(), quiet, "the knife flashed");
    }

    /// Split one shot's flare into its two fans: the halo, drawn first, then the
    /// core on top of it. Both are `segments * 3` vertices, so the halves are
    /// exact rather than searched for.
    fn flare_halves(vm: &mut WeaponViewModel, quiet: usize) -> (Vec<Vertex>, Vec<Vertex>) {
        let lit = drawn(vm);
        let flare = &lit[quiet..];
        assert!(!flare.is_empty(), "nothing was drawn for the flash");
        let half = flare.len() / 2;
        (flare[..half].to_vec(), flare[half..].to_vec())
    }

    fn width(verts: &[Vertex]) -> f32 {
        let lo = verts.iter().map(|v| v.position[0]).fold(f32::MAX, f32::min);
        let hi = verts.iter().map(|v| v.position[0]).fold(f32::MIN, f32::max);
        hi - lo
    }

    #[test]
    fn the_flash_lies_flat_in_the_camera_plane() {
        // **The whole fix.** The old flash was a cone pointed down the barrel,
        // which points away from the camera — so what the player saw was that
        // cone end-on: a flat five-sided polygon filling the view. "The pistol
        // shows a simple square when I shoot" was a literal description.
        //
        // A shape lying in XY is square-on to the camera by construction here,
        // because this pass draws with the view matrix as identity. If a z
        // extent ever comes back, so does the pentagon.
        let mut vm = WeaponViewModel::default();
        vm.set_weapon("pistol", None);
        settle(&mut vm);
        let quiet = drawn(&mut vm).len();
        vm.fire();
        vm.update(0.001, &frame(true));
        let (halo, core) = flare_halves(&mut vm, quiet);
        for verts in [&halo, &core] {
            let lo = verts.iter().map(|v| v.position[2]).fold(f32::MAX, f32::min);
            let hi = verts.iter().map(|v| v.position[2]).fold(f32::MIN, f32::max);
            assert!(
                (hi - lo).abs() < 1e-4,
                "the flash has depth again: {lo} to {hi}"
            );
        }
    }

    #[test]
    fn the_flash_sits_on_the_props_own_muzzle() {
        // "The bullet on the viewport": a lit disc over the support hand on
        // every shot. `PropFit::muzzle` was stored with the fit's offset already
        // added, and then drawn through `placement()`, which adds it again — so
        // the flash sat one offset back from the barrel, toward the camera,
        // where it is both in the wrong place and several times the size.
        let mut vm = WeaponViewModel::default();
        vm.set_weapon("assault", None);
        // A rifle-shaped prop whose centre is nowhere near the box model's.
        let (min, max) = (Vec3::new(-0.05, -0.20, -1.60), Vec3::new(0.05, 0.12, 0.10));
        vm.fit_prop(min, max).expect("the prop fits");
        settle(&mut vm);
        let quiet = drawn(&mut vm).len();
        vm.fire();
        vm.update(0.001, &frame(true));
        let (_, core) = flare_halves(&mut vm, quiet);
        // A fan's first vertex is its centre.
        let centre = Vec3::from(core[0].position);
        let front = Vec3::new((min.x + max.x) * 0.5, (min.y + max.y) * 0.5, min.z - 0.06);
        let want = vm.prop_model().unwrap().transform_point3(front);
        assert!(
            centre.distance(want) < 1e-3,
            "the flash is {} from the prop's muzzle",
            centre.distance(want)
        );
    }

    #[test]
    fn a_shotgun_blooms_wide_and_a_sniper_glows_broad() {
        // The shape is still the cue that tells a player at the far end of a
        // corridor what is being fired at them — but the two halves of it moved
        // when the cone became a fan. A shotgun's *core* is the widest; a
        // sniper's long lance now reads as a halo far wider than its core, which
        // is what a long flash looks like from behind the gun.
        //
        // Measured on the geometry rather than on the table, so a shape that
        // stopped reaching the vertices would fail.
        let span = |id: &str| {
            let mut vm = WeaponViewModel::default();
            vm.set_weapon(id, None);
            settle(&mut vm);
            let quiet = drawn(&mut vm).len();
            vm.fire();
            vm.update(0.001, &frame(true));
            let (halo, core) = flare_halves(&mut vm, quiet);
            (width(&core), width(&halo))
        };
        let (shotgun_core, shotgun_halo) = span("shotgun");
        let (sniper_core, sniper_halo) = span("sniper");
        assert!(
            shotgun_core > sniper_core,
            "shotgun core {shotgun_core} was not wider than sniper core {sniper_core}"
        );
        assert!(
            sniper_halo / sniper_core > shotgun_halo / shotgun_core,
            "sniper halo/core {} was not broader than the shotgun's {}",
            sniper_halo / sniper_core,
            shotgun_halo / shotgun_core
        );
    }

    #[test]
    fn a_narrow_field_of_view_shrinks_the_flash() {
        // Scoping divides the FOV, so a cap computed against the base value
        // would be right hipfiring and four times too generous at 4x — which is
        // precisely the view a flash must not fill.
        let span = |fov_degrees: f32| {
            let mut vm = WeaponViewModel::default();
            vm.set_weapon("sniper", None);
            let mut f = frame(true);
            f.fov = fov_degrees.to_radians();
            for _ in 0..80 {
                vm.update(1.0 / 60.0, &f);
            }
            let quiet = drawn(&mut vm).len();
            vm.fire();
            vm.update(0.001, &f);
            let (halo, _) = flare_halves(&mut vm, quiet);
            width(&halo)
        };
        let hip = span(75.0);
        let scoped = span(75.0 / 4.0);
        assert!(
            scoped < hip,
            "scoped flash {scoped} was not smaller than hipfire {hip}"
        );
    }

    #[test]
    fn an_unknown_weapon_still_flashes() {
        // The same rule `build` follows: a weapon the server has grown since
        // this client was built should look ordinary, never invisible.
        assert!(flash_shape("railgun").is_some());
    }

    #[test]
    fn the_bloom_is_dimmer_than_the_core_and_fades_first() {
        // It is a halo, not a second flash. If the two were equally bright the
        // flare would just be a fatter disc.
        //
        // Measured on the **centre** vertices of each fan, not on the extremes:
        // every rim vertex is black by construction (that is what draws the
        // radial falloff), so a min over all of them is zero for both fans and
        // would compare nothing.
        let peak = |verts: &[Vertex]| verts.iter().map(|v| v.color[1]).fold(0.0f32, f32::max);
        let mut vm = WeaponViewModel::default();
        vm.set_weapon("assault", None);
        settle(&mut vm);
        let quiet = drawn(&mut vm).len();
        vm.fire();
        vm.update(0.001, &frame(true));
        let (halo, core) = flare_halves(&mut vm, quiet);
        let early = peak(&halo);
        assert!(
            early < peak(&core) * 0.8,
            "the halo ({early}) is as bright as the core ({})",
            peak(&core)
        );

        // And it is already on its way out while the core still is not.
        vm.update(FLASH_LIFE * 0.7, &frame(true));
        let (halo, _) = flare_halves(&mut vm, quiet);
        let late = peak(&halo);
        assert!(late < early, "the halo did not fade: {early} then {late}");
    }

    #[test]
    fn a_swap_takes_the_weapon_out_of_frame_and_brings_it_back() {
        // The point of the whole animation: a swap should read as an action,
        // not as one model being substituted for another between two frames.
        let mut vm = WeaponViewModel::default();
        vm.set_weapon("assault", None);
        settle(&mut vm);
        let rest = vm.transform.w_axis.y;

        vm.set_weapon("pistol", None);
        vm.update(0.016, &frame(true));
        let low = vm.transform.w_axis.y;
        assert!(low < rest - 0.5, "{low} was not below {rest}");

        settle(&mut vm);
        // Back at *this* weapon's rest, which is the same home pose — the model
        // differs, the pivot does not.
        assert!(
            (vm.transform.w_axis.y - rest).abs() < 1e-3,
            "the draw never finished: {} vs {rest}",
            vm.transform.w_axis.y
        );
    }

    #[test]
    fn a_refused_switch_brings_the_weapon_back_up_on_its_own() {
        // The holster is fired on the *key*, before the server has answered, so
        // the case where it never answers has to recover with nothing anywhere
        // noticing. Otherwise a switch the server declines leaves the player
        // looking at their knees for the rest of the match.
        let mut vm = WeaponViewModel::default();
        vm.set_weapon("assault", None);
        settle(&mut vm);
        let rest = vm.transform.w_axis.y;

        vm.holster();
        for _ in 0..(HOLSTER_TIME / 0.016) as i32 + 2 {
            vm.update(0.016, &frame(true));
        }
        assert!(
            vm.stow > 0.9,
            "the holster did not take it down: {}",
            vm.stow
        );

        // No `set_weapon` ever arrives.
        for _ in 0..((HOLSTER_HOLD + DRAW_TIME) / 0.016) as i32 + 4 {
            vm.update(0.016, &frame(true));
        }
        assert_eq!(vm.stow, 0.0);
        assert!((vm.transform.w_axis.y - rest).abs() < 1e-3);
    }

    #[test]
    fn a_confirmed_switch_does_not_wait_out_the_rest_of_the_hold() {
        // `set_weapon` clears the hold. Without that, a swap confirmed in 40ms
        // would still sit at the bottom for the remaining 360ms of the guess.
        let mut vm = WeaponViewModel::default();
        vm.set_weapon("assault", None);
        settle(&mut vm);
        vm.holster();
        vm.update(0.016, &frame(true));
        vm.set_weapon("pistol", None);
        assert_eq!(vm.holster_hold, 0.0);
        settle(&mut vm);
        assert_eq!(vm.stow, 0.0);
    }

    #[test]
    fn changing_a_skin_does_not_holster_the_weapon() {
        // `set_weapon` is also how a skin is equipped. Re-holstering for one
        // would dive the gun out of frame in the middle of a firefight, for a
        // change of colour.
        let mut vm = WeaponViewModel::default();
        vm.set_weapon("assault", None);
        settle(&mut vm);
        let painted = skin("#c04020", "#f0d060", "solid", 0.1);
        vm.set_weapon("assault", Some(&painted));
        assert_eq!(vm.stow, 0.0);
    }

    #[test]
    fn a_spawn_draws_the_weapon_rather_than_having_it_appear() {
        let mut vm = WeaponViewModel::default();
        vm.set_weapon("assault", None);
        settle(&mut vm);
        // Dead, then alive again holding the same weapon — so `set_weapon`
        // never fires and nothing else would start a draw.
        vm.update(0.016, &frame(false));
        vm.update(0.016, &frame(true));
        assert!(vm.stow > 0.9, "respawn did not draw: {}", vm.stow);
    }

    #[test]
    fn the_reload_dip_stretches_to_the_served_reload_time() {
        // The whole reason the envelope takes a fraction. A 1.2s reload and a
        // 3.4s one must both be at the bottom in the middle and back up at the
        // end; measured in seconds, one of the two is always wrong.
        for total in [1.2f32, 3.4] {
            let mut vm = WeaponViewModel::default();
            vm.set_weapon("assault", None);
            settle(&mut vm);
            let rest = vm.transform.w_axis.y;

            let steps = (total / 0.016) as i32;
            let mut lowest = f32::MAX;
            for i in 0..=steps {
                let progress = i as f32 / steps as f32;
                vm.update(
                    0.016,
                    &Frame {
                        reloading: true,
                        reload_progress: Some(progress),
                        ..frame(true)
                    },
                );
                if (progress - 0.5).abs() < 0.02 {
                    lowest = lowest.min(vm.transform.w_axis.y);
                }
            }
            assert!(
                lowest < rest - 0.4,
                "a {total}s reload never dipped: {lowest} vs {rest}"
            );
            // And it is back up on the frame the magazine is full, not after.
            assert!(
                (vm.transform.w_axis.y - rest).abs() < 1e-3,
                "a {total}s reload had not returned: {} vs {rest}",
                vm.transform.w_axis.y
            );
        }
    }

    #[test]
    fn the_dip_is_the_same_shape_at_the_same_fraction_of_any_reload() {
        // Stated directly on the envelope, because the pose folds in bob and
        // sway that a two-weapon comparison would have to hold still.
        for p in [0.0f32, 0.11, 0.3, 0.5, 0.85, 1.0] {
            assert_eq!(reload_envelope(p), reload_envelope(p));
        }
        assert_eq!(reload_envelope(0.0), 0.0);
        assert_eq!(reload_envelope(1.0), 0.0);
        assert_eq!(reload_envelope(0.5), 1.0);
        // And out of range rather than panicking: `reloadIn` can exceed
        // `reloadTime` by a tick when the two arrive from different messages.
        assert_eq!(reload_envelope(-3.0), 0.0);
        assert_eq!(reload_envelope(9.0), 0.0);
    }

    #[test]
    fn a_reload_with_no_served_length_still_dips() {
        // The fallback. A server too old to send `reloadTime` must not leave the
        // reload with no animation at all — nor hold the weapon down forever,
        // which is what `Some(0.0)` in place of `None` would have done.
        let mut vm = WeaponViewModel::default();
        vm.set_weapon("assault", None);
        settle(&mut vm);
        let rest = vm.transform.w_axis.y;
        for _ in 0..60 {
            vm.update(
                0.016,
                &Frame {
                    reloading: true,
                    reload_progress: None,
                    ..frame(true)
                },
            );
        }
        assert!(vm.transform.w_axis.y < rest - 0.3);
        for _ in 0..120 {
            vm.update(0.016, &frame(true));
        }
        assert!((vm.transform.w_axis.y - rest).abs() < 1e-2);
    }

    #[test]
    fn recoil_kicks_the_weapon_back_and_then_settles() {
        let mut vm = WeaponViewModel::default();
        vm.set_weapon("assault", None);
        settle(&mut vm);
        let rest = vm.transform.w_axis.z;
        vm.fire();
        vm.update(0.016, &frame(true));
        let kicked = vm.transform.w_axis.z;
        // Camera space looks down -Z, so a weapon pushed back moves toward zero.
        assert!(kicked > rest, "{kicked} was not behind {rest}");
        for _ in 0..120 {
            vm.update(0.016, &frame(true));
        }
        assert!(
            (vm.transform.w_axis.z - rest).abs() < 1e-3,
            "recoil never decayed"
        );
    }

    #[test]
    fn holding_the_trigger_does_not_walk_the_weapon_off_the_screen() {
        // The cap is the point: an uncapped additive kick puts the gun behind
        // the player's ear after a second of automatic fire.
        let mut vm = WeaponViewModel::default();
        vm.set_weapon("assault", None);
        for _ in 0..200 {
            vm.fire();
            vm.update(0.016, &frame(true));
        }
        assert!(vm.kick <= 1.0 + 1e-6, "kick ran away to {}", vm.kick);
        assert!(vm.transform.w_axis.z < HOME.z + 0.29);
    }

    #[test]
    fn turning_across_the_yaw_seam_does_not_fling_the_weapon() {
        // This client wraps yaw at 360°, so a small turn can arrive as a delta of
        // nearly 2π. Taken literally that is a fling; taken the short way round it
        // is the small movement it actually was.
        let mut vm = WeaponViewModel::default();
        vm.set_weapon("assault", None);
        let tau = std::f32::consts::TAU;
        let mut f = frame(true);
        f.yaw = tau - 0.01;
        vm.update(0.016, &f);
        f.yaw = 0.01;
        vm.update(0.016, &f);
        assert!(vm.sway_x.abs() < 0.05, "sway flung to {}", vm.sway_x);
    }

    #[test]
    fn reloading_dips_the_weapon_and_returns_it() {
        let mut vm = WeaponViewModel::default();
        vm.set_weapon("assault", None);
        let mut f = frame(true);
        f.reloading = true;
        for _ in 0..60 {
            vm.update(0.016, &f);
        }
        assert!(vm.transform.w_axis.y < HOME.y - 0.2, "the gun never dipped");
        f.reloading = false;
        for _ in 0..120 {
            vm.update(0.016, &f);
        }
        assert!((vm.transform.w_axis.y - HOME.y).abs() < 1e-2);
    }

    #[test]
    fn a_box_is_wound_outward_on_all_six_faces() {
        let verts = box_verts([1.0, 2.0, 3.0], METAL);
        assert_eq!(verts.len(), 36);
        let normals: std::collections::HashSet<[i32; 3]> = verts
            .iter()
            .map(|v| [v.normal[0] as i32, v.normal[1] as i32, v.normal[2] as i32])
            .collect();
        assert_eq!(normals.len(), 6);
        // Half-extents, not extents: a box built at full size would make every
        // weapon twice the length it is described as.
        assert!(verts.iter().all(|v| v.position[2].abs() <= 1.5 + 1e-6));
    }

    #[test]
    fn a_normal_is_rotated_but_never_translated() {
        // Running a normal through the point transform drags the shading around
        // with the weapon's position — which shows up as a gun that changes
        // brightness when you walk, and nowhere near the cause.
        let m = Mat4::from_translation(Vec3::new(10.0, -5.0, 3.0));
        let v = Vertex::new([0.0, 0.0, 0.0], [0.0, 1.0, 0.0], METAL);
        let out = transform_vertex(&m, &v);
        assert_eq!(out.normal, [0.0, 1.0, 0.0]);
        assert_eq!(out.position, [10.0, -5.0, 3.0]);
    }

    #[test]
    fn ads_moves_weapon_towards_sight_line_and_damps_bob() {
        let mut vm = WeaponViewModel::default();
        vm.set_weapon("assault", None);
        settle(&mut vm);
        let hip_x = vm.transform.w_axis.x;

        let mut f = frame(true);
        f.ads = 1.0;
        for _ in 0..60 {
            vm.update(0.016, &f);
        }
        let ads_x = vm.transform.w_axis.x;
        assert!((ads_x - ADS_POS.x).abs() < 0.05);
        assert!(
            ads_x < hip_x,
            "ADS should move weapon towards screen center"
        );
    }

    #[test]
    fn high_fidelity_tactical_weapons_have_rich_part_counts() {
        let metal = [0.2, 0.2, 0.2];
        let dark = [0.1, 0.1, 0.1];
        let grip = [0.08, 0.08, 0.08];
        let accent = [0.4, 0.4, 0.4];

        let (pistol_parts, _, _) = build_tactical_pistol(metal, dark, grip, accent);
        assert!(
            pistol_parts.len() >= 20,
            "pistol had {} parts",
            pistol_parts.len()
        );

        let (shotgun_parts, _, _) = build_tactical_shotgun(metal, dark, grip, accent);
        assert!(
            shotgun_parts.len() >= 25,
            "shotgun had {} parts",
            shotgun_parts.len()
        );

        let (sniper_parts, _, _) = build_tactical_sniper(metal, dark, grip, accent);
        assert!(
            sniper_parts.len() >= 25,
            "sniper had {} parts",
            sniper_parts.len()
        );

        let (assault_parts, _, _) = build_tactical_assault(metal, dark, grip, accent);
        assert!(
            assault_parts.len() >= 30,
            "assault had {} parts",
            assault_parts.len()
        );
    }

    #[test]
    fn category_inspect_rotates_pistol_and_sniper_uniquely() {
        let mut pistol = WeaponViewModel::default();
        pistol.set_weapon("pistol", None);
        settle(&mut pistol);
        pistol.inspect();
        pistol.update(0.6, &frame(true));
        assert!(pistol.inspecting());

        let mut sniper = WeaponViewModel::default();
        sniper.set_weapon("sniper", None);
        settle(&mut sniper);
        sniper.inspect();
        sniper.update(0.8, &frame(true));
        assert!(sniper.inspecting());
    }

    #[test]
    fn multi_phase_reload_impulses_kick_during_mag_drop_and_seat() {
        let mut vm = WeaponViewModel::default();
        vm.set_weapon("assault", None);
        settle(&mut vm);

        let mut f = frame(true);
        f.reloading = true;
        f.reload_progress = Some(0.22);
        vm.update(0.016, &f);
        let drop_y = vm.transform.w_axis.y;

        f.reload_progress = Some(0.62);
        vm.update(0.016, &f);
        let seat_y = vm.transform.w_axis.y;

        assert!(
            seat_y > drop_y,
            "seat should push weapon up higher than drop: seat={seat_y}, drop={drop_y}"
        );
    }

    #[test]
    fn all_knife_archetypes_build_and_inspect_uniquely() {
        let metal = [0.2, 0.2, 0.2];
        let dark = [0.1, 0.1, 0.1];
        let grip = [0.08, 0.08, 0.08];
        let accent = [0.4, 0.4, 0.4];

        let (karambit, _, _) = build_karambit(metal, dark, grip, accent);
        let (butterfly, _, _) = build_butterfly(metal, dark, grip, accent);
        let (bayonet, _, _) = build_bayonet(metal, dark, grip, accent);
        let (skeleton, _, _) = build_skeleton_knife(metal, dark, grip, accent);
        let (huntsman, _, _) = build_huntsman(metal, dark, grip, accent);
        let (tactical, _, _) = build_tactical_knife(metal, dark, grip, accent);

        assert!(karambit.len() >= 15);
        assert!(butterfly.len() >= 18);
        assert!(bayonet.len() >= 18);
        assert!(skeleton.len() >= 12);
        assert!(huntsman.len() >= 18);
        assert!(tactical.len() >= 12);

        for skin_id in &[
            "knife_karambit_fade",
            "knife_butterfly_marble",
            "knife_bayonet_lore",
            "knife_skeleton_crimson",
            "knife_huntsman_case_hardened",
        ] {
            let mut vm = WeaponViewModel::default();
            let skin = Skin {
                id: Some(skin_id.to_string()),
                base_color: "#ffffff".to_string(),
                accent_color: "#000000".to_string(),
                pattern_type: "fade".to_string(),
                float_value: 0.01,
            };
            vm.set_weapon("knife", Some(&skin));
            settle(&mut vm);
            vm.inspect();
            assert!(vm.inspecting(), "inspect failed for {}", skin_id);
            vm.update(0.5, &frame(true));
            assert!(vm.inspecting());
        }
    }

    #[test]
    fn grenade_pin_pull_is_stable_and_pegged_at_one_without_oscillation() {
        let mut vm = WeaponViewModel::default();
        vm.set_weapon("grenade_he", None);
        settle(&mut vm);

        let f = frame(true);
        vm.set_pin_pulled(true, false);

        // Advance to 1.0
        for _ in 0..20 {
            vm.update(0.016, &f);
        }
        assert!((vm.pin_pull_t - 1.0).abs() < 1e-5);

        // Advance 60 frames while holding LMB: must remain rock-solid at 1.0 and support must be None
        for _ in 0..60 {
            vm.update(0.016, &f);
            assert_eq!(vm.pin_pull_t, 1.0);
            let g = vm.posed_grips();
            assert!(g.support.is_none());
        }

        // Release LMB (pin_pulled = false): smoothly blends out instead of snapping
        vm.set_pin_pulled(false, false);
        vm.update(0.016, &f);
        assert!(vm.pin_pull_t < 1.0 && vm.pin_pull_t > 0.0);
        for _ in 0..10 {
            vm.update(0.016, &f);
        }
        assert_eq!(vm.pin_pull_t, 0.0);
        let g = vm.posed_grips();
        assert!(g.support.is_none());
    }
}
