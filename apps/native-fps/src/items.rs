//! Items lying on the map.
//!
//! **A renderer for something the server already decided**, the same contract
//! `nades.rs` has and the same one the browser's `items.ts` has. Placements come
//! from `MapInfo` (the server resolved each item onto the floor beneath it — an
//! entity's `z` is the mapper's eye, not the ground), and *availability* comes
//! from the snapshot's `itemsOut`. Nothing here decides whether a pickup
//! happened: two players reaching the armour in the same tick is exactly the
//! case the server exists to settle.
//!
//! Shapes are built from primitives, like every other surface in this game:
//! AssaultCube's item models are its copyright and are never bundled, so a health
//! pack is two boxes in a cross and an armour plate is a bevelled slab. The
//! **colours** are the browser's, to the digit, and `tests/browser_parity.rs`
//! pins them — a health pack that is red in one client and orange in the other is
//! precisely the divergence that file exists to catch, and it is invisible from
//! either client alone.
//!
//! Two behaviours are load-bearing rather than decoration, and both are the
//! browser's:
//!
//! - **A taken item is drawn as absent, not deleted.** It sinks and fades, and
//!   its floor ring stays, dimmed. Players learn spawn timings off that ring, and
//!   an item that simply vanished would make the map's rhythm invisible — which
//!   is most of what makes an item worth fighting over.
//! - **One clock drives every item's bob**, so a whole map's items rise and fall
//!   together. Per-item phase looks livelier and reads as noise; in motion, a
//!   synchronised field is much easier to pick a *missing* item out of.
//!
//! ## Coordinates
//!
//! The wire and `MapInfo` are cube space — `x`, `y` horizontal, `z` up. The
//! renderer is `[x, z, y]`. The mapping happens **once**, where a vertex is
//! emitted, exactly as `nades.rs` and `bodies.rs` do it. Carrying two conventions
//! around in one module is how an item ends up drawn inside the floor.

use std::collections::HashSet;

use crate::api::ItemRow;
use crate::nades::{push_sphere, rgb};
use crate::protocol::ModeShared;
use crate::renderer::Vertex;

/// Body colour per kind, matching `TINT` in the browser's `items.ts` exactly.
/// Warm for what heals, cool for what protects, brass for ammunition.
pub const TINT_HEALTH: u32 = 0xe4534a;
pub const TINT_HELMET: u32 = 0x6f97c4;
pub const TINT_ARMOUR: u32 = 0x4c7fd4;
pub const TINT_AMMO: u32 = 0xc9a227;
pub const TINT_CLIPS: u32 = 0xb08d2a;
pub const TINT_GRENADE: u32 = 0x5d6b45;

/// How high above the floor an item floats, in cubes. The browser's `HOVER`.
const HOVER: f32 = 0.9;
/// Half-amplitude of the bob, and its rate. The browser's `BOB` / `BOB_SPEED`.
const BOB: f32 = 0.18;
const BOB_SPEED: f32 = 1.6;
const SPIN_SPEED: f32 = 0.9;

/// Seconds an item takes to sink away when taken, and to pop back on return.
const FADE: f32 = 0.22;

/// The floor ring: inner and outer radius, and how many segments it is drawn in.
const RING_INNER: f32 = 0.55;
const RING_OUTER: f32 = 0.78;
const RING_SEGMENTS: usize = 20;
/// The ring sits just off the floor, or it z-fights with it.
const RING_LIFT: f32 = 0.03;

/// One item, and how present it currently is.
struct LiveItem {
    id: i32,
    kind: String,
    /// Cube-space position of the item's resting point, on the floor.
    at: [f32; 3],
    /// 1 = fully there, 0 = taken. Eased toward `wanted`, never snapped: the snap
    /// is what makes a respawn look like a rendering glitch.
    presence: f32,
    wanted: f32,
}

/// Every item on one map.
#[derive(Default)]
pub struct ItemField {
    items: Vec<LiveItem>,
    elapsed: f32,
}

impl ItemField {
    /// Adopt a map's placements. Called once, when the map is loaded.
    ///
    /// An unknown kind is **kept and drawn in a fallback colour** rather than
    /// dropped: a node that grows a seventh item type should leave this client
    /// showing something on the floor where one is, not a bare patch that reads
    /// as an empty spawn. It is reported once through `divergence`.
    pub fn place(rows: &[ItemRow]) -> ItemField {
        let mut items = Vec::with_capacity(rows.len());
        for row in rows {
            if tint(&row.kind).is_none() {
                crate::divergence::note_item_kind(&row.kind);
            }
            items.push(LiveItem {
                id: row.id,
                kind: row.kind.clone(),
                at: [row.x, row.y, row.z],
                presence: 1.0,
                wanted: 1.0,
            });
        }
        ItemField {
            items,
            elapsed: 0.0,
        }
    }

    /// Tell the field which items are currently gone.
    ///
    /// Takes an `Option` because the wire distinguishes **absent** from **empty**:
    /// a server that never sends `itemsOut` does not do items, and reading its
    /// silence as "none are gone" would pop every taken item back into existence
    /// once a tick.
    pub fn sync(&mut self, taken: Option<&Vec<i32>>) {
        let Some(taken) = taken else { return };
        let gone: HashSet<i32> = taken.iter().copied().collect();
        for item in &mut self.items {
            item.wanted = if gone.contains(&item.id) { 0.0 } else { 1.0 };
        }
    }

    /// Mark one item taken right now, from a `pickup` effect.
    ///
    /// The effect and the next snapshot say the same thing, and this exists only
    /// so the sink starts on the frame the pickup was announced rather than up to
    /// a tick later — at 20 Hz that difference is visible on an item somebody
    /// took in front of you.
    pub fn take(&mut self, id: i32) {
        if let Some(item) = self.items.iter_mut().find(|i| i.id == id) {
            item.wanted = 0.0;
        }
    }

    pub fn update(&mut self, dt: f32) {
        self.elapsed += dt;
        let step = (dt / FADE).min(1.0);
        for item in &mut self.items {
            item.presence += (item.wanted - item.presence) * step;
        }
    }

    pub fn is_empty(&self) -> bool {
        self.items.is_empty()
    }

    /// The items, as opaque triangles for the body pass.
    ///
    /// Opaque and in the same buffer as the players and grenades: an item is a
    /// small solid object and wants no pass of its own.
    pub fn vertices(&self, out: &mut Vec<Vertex>) {
        let bob = (self.elapsed * BOB_SPEED).sin() * BOB;
        let spin = self.elapsed * SPIN_SPEED;

        for item in &self.items {
            let colour = tint(&item.kind).unwrap_or(FALLBACK_TINT);
            // The ring never disappears: it is the timer players read the map
            // from, so it is drawn at every presence including zero, only dimmer.
            let ring_shade = 0.35 + item.presence * 0.4;
            push_ring(
                out,
                [item.at[0], item.at[1], item.at[2] + RING_LIFT],
                scale(rgb(colour), ring_shade),
            );

            if item.presence <= 0.02 {
                continue;
            }
            // Grounded contact shadow disc directly beneath the floating item.
            push_contact_shadow(
                out,
                [item.at[0], item.at[1], item.at[2] + 0.02],
                0.44 * (0.65 + item.presence * 0.35),
            );
            // Sinks into the floor as it goes rather than shrinking in place: an
            // item being *taken off the floor* is the thing being depicted.
            let z = item.at[2] + HOVER + bob - (1.0 - item.presence) * (HOVER + BOB);
            let size = 0.35 + item.presence * 0.65;
            push_shape(
                out,
                &item.kind,
                [item.at[0], item.at[1], z],
                size,
                spin,
                rgb(colour),
            );
        }
    }
}

/// Colour for a kind, or `None` for one this build has never heard of.
pub fn tint(kind: &str) -> Option<u32> {
    match kind {
        "health" => Some(TINT_HEALTH),
        "helmet" => Some(TINT_HELMET),
        "armour" => Some(TINT_ARMOUR),
        "ammo" | "ammo_assault" | "ammo_sniper" => Some(TINT_AMMO),
        "clips" => Some(TINT_CLIPS),
        "grenade" => Some(TINT_GRENADE),
        _ => None,
    }
}

/// What an unrecognised kind is drawn in. Deliberately not one of the six, so it
/// reads as "something is here that this client does not know" rather than as a
/// health pack.
const FALLBACK_TINT: u32 = 0x9aa0a6;

fn scale(c: [f32; 3], k: f32) -> [f32; 3] {
    [c[0] * k, c[1] * k, c[2] * k]
}

/// One item's silhouette, from primitives.
///
/// Refined with multi-part tactical detailing to eliminate primitive toy blockiness.
fn push_shape(
    out: &mut Vec<Vertex>,
    kind: &str,
    at: [f32; 3],
    size: f32,
    spin: f32,
    colour: [f32; 3],
) {
    let white = [0.92, 0.92, 0.92];
    let dark = [0.14, 0.15, 0.18];
    let red_cross = [0.88, 0.12, 0.12];
    match kind {
        // Halo 3-style Tactical Medic Trauma Hardcase with carry handle & dual-face cross
        "health" => {
            let medic_green = [0.13, 0.77, 0.37];
            // Main hardcase shell
            push_box(
                out,
                at,
                [0.84 * size, 0.34 * size, 0.56 * size],
                spin,
                white,
            );
            // Protective lower bumper band
            push_box(
                out,
                [at[0], at[1], at[2] - 0.22 * size],
                [0.88 * size, 0.36 * size, 0.12 * size],
                spin,
                dark,
            );
            // Green medic status strip
            push_box(
                out,
                [at[0], at[1], at[2] - 0.22 * size],
                [0.26 * size, 0.38 * size, 0.05 * size],
                spin,
                medic_green,
            );
            // Top carry handle bar
            push_box(
                out,
                [at[0], at[1], at[2] + 0.32 * size],
                [0.34 * size, 0.10 * size, 0.08 * size],
                spin,
                dark,
            );
            // Red cross emblem: horizontal bar (projects through front & back)
            push_box(
                out,
                [at[0], at[1], at[2] + 0.02 * size],
                [0.42 * size, 0.38 * size, 0.13 * size],
                spin,
                red_cross,
            );
            // Red cross emblem: vertical bar
            push_box(
                out,
                [at[0], at[1], at[2] + 0.02 * size],
                [0.13 * size, 0.38 * size, 0.42 * size],
                spin,
                red_cross,
            );
        }
        // Ballistic FAST Combat Helmet with NVG shroud and brim
        "helmet" => {
            push_sphere(
                out,
                at,
                [0.45 * size, 0.45 * size, 0.32 * size],
                12,
                8,
                colour,
            );
            // Brim / rim lip
            push_box(out, at, [0.48 * size, 0.48 * size, 0.08 * size], spin, dark);
            // Front NVG mount plate
            push_box(out, at, [0.14 * size, 0.50 * size, 0.14 * size], spin, dark);
        }
        // Tactical Ballistic Plate Carrier with trauma plate insert
        "armour" => {
            // Main vest carrier body
            push_box(
                out,
                at,
                [0.70 * size, 0.28 * size, 0.85 * size],
                spin,
                colour,
            );
            // Raised front trauma plate insert
            push_box(
                out,
                at,
                [0.55 * size, 0.34 * size, 0.55 * size],
                spin,
                scale(colour, 1.25),
            );
            // Heavy shoulder harness straps
            push_box(out, at, [0.74 * size, 0.30 * size, 0.12 * size], spin, dark);
        }
        // Military Steel Ammunition Canister
        "ammo" | "ammo_assault" | "ammo_sniper" => {
            // Main steel ammo box
            push_box(
                out,
                at,
                [0.75 * size, 0.40 * size, 0.50 * size],
                spin,
                colour,
            );
            // Top lid rim
            push_box(
                out,
                at,
                [0.79 * size, 0.44 * size, 0.12 * size],
                spin,
                scale(colour, 0.85),
            );
            // Front latch clasp
            push_box(out, at, [0.16 * size, 0.46 * size, 0.18 * size], spin, dark);
        }
        // Dual Clamped STANAG 30-round Magazines
        "clips" => {
            push_box(
                out,
                at,
                [0.22 * size, 0.38 * size, 0.65 * size],
                spin,
                colour,
            );
            // Steel mag coupler clamp
            push_box(out, at, [0.26 * size, 0.44 * size, 0.18 * size], spin, dark);
        }
        // M67 Fragmentation Grenade
        "grenade" => {
            push_sphere(
                out,
                at,
                [0.25 * size, 0.25 * size, 0.35 * size],
                10,
                8,
                colour,
            );
            // Fuse neck & safety spoon lever
            push_box(out, at, [0.10 * size, 0.10 * size, 0.50 * size], spin, dark);
            push_box(
                out,
                at,
                [0.06 * size, 0.26 * size, 0.24 * size],
                spin,
                scale(colour, 0.6),
            );
        }
        _ => push_box(out, at, [0.5 * size; 3], spin, colour),
    }
}

/// An axis-aligned box in **cube** space, spun about the vertical, emitted in
/// render coordinates.
///
/// Wound counter-clockwise seen from outside, matching the world mesher and
/// `push_sphere` — the body pass culls back faces, so a box wound the other way
/// is invisible rather than inside-out.
fn push_box(out: &mut Vec<Vertex>, centre: [f32; 3], size: [f32; 3], spin: f32, colour: [f32; 3]) {
    let (hx, hy, hz) = (size[0] / 2.0, size[1] / 2.0, size[2] / 2.0);
    let (sin, cos) = spin.sin_cos();
    // Cube space: rotate about z, then map to render space at emission.
    let place = |p: [f32; 3]| -> [f32; 3] {
        let x = p[0] * cos - p[1] * sin;
        let y = p[0] * sin + p[1] * cos;
        [centre[0] + x, centre[2] + p[2], centre[1] + y]
    };
    let rotate_n = |n: [f32; 3]| -> [f32; 3] {
        let x = n[0] * cos - n[1] * sin;
        let y = n[0] * sin + n[1] * cos;
        [x, n[2], y]
    };

    let faces: [([f32; 3], [[f32; 3]; 4]); 6] = [
        (
            [1.0, 0.0, 0.0],
            [[hx, -hy, -hz], [hx, hy, -hz], [hx, hy, hz], [hx, -hy, hz]],
        ),
        (
            [-1.0, 0.0, 0.0],
            [
                [-hx, hy, -hz],
                [-hx, -hy, -hz],
                [-hx, -hy, hz],
                [-hx, hy, hz],
            ],
        ),
        (
            [0.0, 1.0, 0.0],
            [[hx, hy, -hz], [-hx, hy, -hz], [-hx, hy, hz], [hx, hy, hz]],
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
                [-hx, hy, -hz],
                [hx, hy, -hz],
                [hx, -hy, -hz],
                [-hx, -hy, -hz],
            ],
        ),
    ];
    for (normal, corners) in faces {
        let n = rotate_n(normal);
        for idx in [0usize, 1, 2, 0, 2, 3] {
            out.push(Vertex::new(place(corners[idx]), n, colour));
        }
    }
}

/// A flat annulus lying on the floor, in cube space.
///
/// Drawn face-up only: it sits on the ground, so the underside is inside the
/// floor and a second ring of triangles for it would be vertices nobody can ever
/// see.
fn push_ring(out: &mut Vec<Vertex>, centre: [f32; 3], colour: [f32; 3]) {
    let up = [0.0, 1.0, 0.0];
    let at = |angle: f32, r: f32| -> [f32; 3] {
        [
            centre[0] + angle.cos() * r,
            centre[2],
            centre[1] + angle.sin() * r,
        ]
    };
    for i in 0..RING_SEGMENTS {
        let a0 = (i as f32 / RING_SEGMENTS as f32) * std::f32::consts::TAU;
        let a1 = ((i + 1) as f32 / RING_SEGMENTS as f32) * std::f32::consts::TAU;
        let quad = [
            at(a0, RING_INNER),
            at(a1, RING_INNER),
            at(a1, RING_OUTER),
            at(a0, RING_OUTER),
        ];
        for idx in [0usize, 2, 1, 0, 3, 2] {
            out.push(Vertex::new(quad[idx], up, colour));
        }
    }
}

/// A soft dark disc beneath a floating pickup so it reads as anchored to the floor.
fn push_contact_shadow(out: &mut Vec<Vertex>, centre: [f32; 3], radius: f32) {
    let up = [0.0, 1.0, 0.0];
    let c = [centre[0], centre[2], centre[1]];
    let col = [0.04, 0.05, 0.07];
    let segs = 12usize;
    for i in 0..segs {
        let a0 = (i as f32 / segs as f32) * std::f32::consts::TAU;
        let a1 = ((i + 1) as f32 / segs as f32) * std::f32::consts::TAU;
        let p0 = [centre[0] + a0.cos() * radius, centre[2], centre[1] + a0.sin() * radius];
        let p1 = [centre[0] + a1.cos() * radius, centre[2], centre[1] + a1.sin() * radius];
        out.push(Vertex::new(c, up, col));
        out.push(Vertex::new(p1, up, col));
        out.push(Vertex::new(p0, up, col));
    }
}

/// Planted C4 blink frequency (Hz) accelerating as detonation approaches,
/// matching `plantedBlinkHz` in `packages/core/src/modules/hassault/drops.ts`.
pub fn planted_blink_hz(fuse_in: f32) -> f32 {
    if fuse_in <= 0.0 {
        return 1.0;
    }
    if fuse_in <= 3.0 {
        8.3
    } else if fuse_in <= 8.0 {
        4.0
    } else if fuse_in <= 15.0 {
        2.0
    } else if fuse_in <= 25.0 {
        1.33
    } else {
        1.0
    }
}

fn push_scaled_ring(
    out: &mut Vec<Vertex>,
    centre: [f32; 3],
    inner: f32,
    outer: f32,
    colour: [f32; 3],
) {
    let up = [0.0, 1.0, 0.0];
    let at = |angle: f32, r: f32| -> [f32; 3] {
        [
            centre[0] + angle.cos() * r,
            centre[2],
            centre[1] + angle.sin() * r,
        ]
    };
    for i in 0..RING_SEGMENTS {
        let a0 = (i as f32 / RING_SEGMENTS as f32) * std::f32::consts::TAU;
        let a1 = ((i + 1) as f32 / RING_SEGMENTS as f32) * std::f32::consts::TAU;
        let quad = [at(a0, inner), at(a1, inner), at(a1, outer), at(a0, outer)];
        for idx in [0usize, 2, 1, 0, 3, 2] {
            out.push(Vertex::new(quad[idx], up, colour));
        }
    }
}

/// Emit 3D triangles for Defuse floor objects: dropped weapons (`ModeShared.drops`),
/// dropped Defusal Kits (`ModeShared.kits`), and the C4 explosive satchel
/// (`ModeShared.bomb` in `"dropped"`, `"planted"`, and `"defused"` states).
pub fn push_mode_objects(out: &mut Vec<Vertex>, state: Option<&ModeShared>, elapsed: f32) {
    let Some(state) = state else { return };
    let bob = (elapsed * 2.2).sin() * 0.06;
    let spin = elapsed * 1.2;

    // 1. Dropped firearms lying flat on their side
    for drop in &state.drops {
        let len = match drop.slot {
            3 => 0.78,
            4 | 8 | 9 => 1.28,
            _ => 0.96,
        };
        let body_col = match drop.slot {
            3 => rgb(0x7c5a3a),
            4 | 8 | 9 => rgb(0x3f4f3a),
            _ => rgb(0x4b5563),
        };
        let dark = [0.13, 0.15, 0.18];
        let at = [drop.x, drop.y, drop.z + 0.3 + bob];
        push_box(out, at, [len, 0.16, 0.08], spin, body_col);
        push_box(
            out,
            [at[0], at[1], at[2] + 0.02],
            [len * 0.45, 0.24, 0.05],
            spin,
            dark,
        );
    }

    // 2. Dropped Defusal Kits (cyan tactical tool pouch)
    for kit in &state.kits {
        let at = [kit.x, kit.y, kit.z + 0.24 + bob * 0.7];
        push_box(out, at, [0.34, 0.26, 0.14], spin * 0.8, rgb(0x1f3a52));
        push_box(
            out,
            [at[0], at[1], at[2] + 0.08],
            [0.24, 0.08, 0.04],
            spin * 0.8,
            rgb(0x38bdf8),
        );
    }

    // 3. C4 Explosive satchel (`dropped`, `planted`, or `defused`)
    let bomb = &state.bomb;
    let active = matches!(bomb.state.as_str(), "dropped" | "planted" | "defused");
    if !active {
        return;
    }
    let dropped = bomb.state == "dropped";
    let planted = bomb.state == "planted";
    let c_spin = if dropped { spin * 0.6 } else { 0.0 };
    let z = if dropped {
        bomb.z + 0.3 + bob
    } else {
        bomb.z + 0.075
    };
    let at = [bomb.x, bomb.y, z];

    // Dual olive-drab charge blocks + dark polymer straps + keypad housing + wire bridge
    let charge = rgb(0x5c6448);
    let strap = rgb(0x23272e);
    let keypad = rgb(0x181b20);
    let wire = rgb(0xd93829);
    push_box(out, at, [0.52, 0.36, 0.14], c_spin, charge);
    push_box(out, at, [0.30, 0.38, 0.155], c_spin, strap);
    push_box(
        out,
        [at[0], at[1], at[2] + 0.09],
        [0.24, 0.20, 0.06],
        c_spin,
        keypad,
    );
    push_box(
        out,
        [at[0], at[1], at[2] + 0.125],
        [0.18, 0.03, 0.02],
        c_spin,
        wire,
    );

    if dropped {
        let lit = (elapsed * 1.2).fract() < 0.45;
        if lit {
            push_sphere(
                out,
                [at[0], at[1], at[2] + 0.14],
                [0.045, 0.045, 0.045],
                8,
                6,
                rgb(0xff5a36),
            );
        }
    } else if planted {
        let hz = planted_blink_hz(bomb.fuse_in);
        let cycle = (elapsed * hz).fract();
        let lit = cycle < 0.42;
        let led_col = if lit { rgb(0xff2e24) } else { rgb(0x450d0a) };
        push_sphere(
            out,
            [at[0], at[1], at[2] + 0.14],
            [0.05, 0.05, 0.05],
            8,
            6,
            led_col,
        );
        // Expanding floor pulse ring synchronized with the C4 countdown cadence
        let ring_scale = 1.0 + cycle * 2.4;
        let fade = 1.0 - cycle;
        push_scaled_ring(
            out,
            [bomb.x, bomb.y, bomb.z + RING_LIFT],
            0.26 * ring_scale,
            0.35 * ring_scale,
            scale(rgb(0xff2e24), 0.35 + 0.65 * fade),
        );
    } else {
        // Defused: steady cyan safe LED
        push_sphere(
            out,
            [at[0], at[1], at[2] + 0.14],
            [0.05, 0.05, 0.05],
            8,
            6,
            rgb(0x38bdf8),
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(id: i32, kind: &str) -> ItemRow {
        ItemRow {
            id,
            kind: kind.to_string(),
            x: 10.0,
            y: 12.0,
            z: 3.0,
        }
    }

    /// Every vertex's y, which is *height* in render space.
    fn heights(verts: &[Vertex]) -> Vec<f32> {
        verts.iter().map(|v| v.position[1]).collect()
    }

    #[test]
    fn an_absent_items_out_is_not_the_same_as_an_empty_one() {
        // The bug this prevents: reading a server's silence as "none are gone"
        // pops every taken item back into existence once a tick.
        let mut field = ItemField::place(&[row(0, "health")]);
        field.sync(Some(&vec![0]));
        field.update(1.0);
        assert!(field.items[0].presence < 0.05, "not taken");

        field.sync(None);
        field.update(1.0);
        assert!(
            field.items[0].presence < 0.05,
            "an absent itemsOut brought a taken item back"
        );
    }

    #[test]
    fn a_taken_item_sinks_rather_than_vanishing() {
        let mut field = ItemField::place(&[row(0, "armour")]);
        field.sync(Some(&vec![0]));
        // One frame in: on its way out, not gone.
        field.update(1.0 / 60.0);
        assert!(field.items[0].presence < 1.0);
        assert!(field.items[0].presence > 0.5, "snapped instead of easing");
    }

    #[test]
    fn the_floor_ring_is_drawn_even_when_the_item_is_gone() {
        // Players learn spawn timings off the ring. An item that took its ring
        // with it would make the map's rhythm invisible, which is most of what
        // makes an item worth fighting over.
        let mut field = ItemField::place(&[row(0, "health")]);
        field.sync(Some(&vec![0]));
        field.update(10.0);
        let mut verts = Vec::new();
        field.vertices(&mut verts);
        assert_eq!(
            verts.len(),
            RING_SEGMENTS * 6,
            "a fully taken item should draw its ring and nothing else"
        );
    }

    #[test]
    fn a_present_item_draws_a_body_above_its_ring() {
        let mut field = ItemField::place(&[row(0, "health")]);
        field.update(0.0);
        let mut verts = Vec::new();
        field.vertices(&mut verts);
        let hs = heights(&verts);
        let top = hs.iter().cloned().fold(f32::MIN, f32::max);
        // The ring sits on the floor; the body floats a cube up.
        assert!(top > 3.0 + HOVER * 0.5, "the body is not above the floor");
    }

    #[test]
    fn an_unknown_kind_is_still_drawn() {
        // A node that grows a seventh item type should leave this client showing
        // *something* where one is: a bare patch of floor reads as an empty
        // spawn, which is worse than an unfamiliar box.
        let mut field = ItemField::place(&[row(0, "jetpack")]);
        field.update(0.0);
        let mut verts = Vec::new();
        field.vertices(&mut verts);
        assert!(
            verts.len() > RING_SEGMENTS * 6,
            "an unknown kind drew no body"
        );
    }

    #[test]
    fn a_pickup_effect_starts_the_sink_before_the_next_snapshot() {
        let mut field = ItemField::place(&[row(7, "ammo")]);
        field.take(7);
        field.update(1.0 / 60.0);
        assert!(field.items[0].presence < 1.0);
    }

    #[test]
    fn every_kind_the_server_can_place_has_a_colour() {
        // Mirrors `pickups.ITEMS` on the server. A kind added there and not here
        // still draws, but in the fallback grey — this is what says so.
        for kind in ["clips", "ammo", "grenade", "health", "helmet", "armour"] {
            assert!(tint(kind).is_some(), "no colour for '{kind}'");
        }
    }

    #[test]
    fn planted_c4_sits_on_the_floor_and_accelerates_blink() {
        use crate::protocol::{ModeBomb, ModeDrop, ModeKit};

        assert_eq!(planted_blink_hz(35.0), 1.0);
        assert_eq!(planted_blink_hz(20.0), 1.33);
        assert_eq!(planted_blink_hz(12.0), 2.0);
        assert_eq!(planted_blink_hz(6.0), 4.0);
        assert_eq!(planted_blink_hz(2.0), 8.3);

        let mut verts = Vec::new();
        let state = ModeShared {
            bomb: ModeBomb {
                state: "planted".into(),
                site: "A".into(),
                x: 14.0,
                y: 28.0,
                z: 2.0,
                fuse_in: 4.0,
                ..Default::default()
            },
            drops: vec![ModeDrop {
                id: "d1".into(),
                slot: 2,
                x: 5.0,
                y: 9.0,
                z: 0.0,
            }],
            kits: vec![ModeKit {
                id: "k1".into(),
                x: 8.0,
                y: 9.0,
                z: 0.0,
            }],
            ..Default::default()
        };
        push_mode_objects(&mut verts, Some(&state), 0.1);
        assert!(!verts.is_empty());
    }
}
