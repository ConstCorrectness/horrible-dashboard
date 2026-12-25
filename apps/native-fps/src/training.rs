//! The training range: a gun that works when there is no server to ask.
//!
//! A port of `packages/core/src/modules/hassault/training.ts`, and it exists for
//! the same reason that file does. Training is where the movement is meant to be
//! *learnable* — the chained jump, the shoot-jump — and the shoot-jump cannot be
//! practised without a trigger. Offline there is nobody to send a `SelfState`, so
//! the range plays that part locally: it owns ammo, reloads, a handful of static
//! dummies, and the hitscan against them.
//!
//! **Nothing here is authoritative and none of it goes on a wire.** In a match
//! the server owns every one of these decisions and this file is not consulted.
//! That is also what lets it be this simple: no rewind, no lag compensation, no
//! validation, no budget — there is exactly one client and it is the only thing
//! that exists.
//!
//! Two shapes are deliberate, both inherited from the TS original:
//!
//! - **Targets are `PlayerRow`s.** The body builder already draws those, so a
//!   dummy is a body like any other rather than a second rendering path that
//!   would drift from the one people actually shoot at in matches.
//! - **`self_state()` returns the same `SelfState` a snapshot would have.** The
//!   HUD, the view model and the trigger then have no offline branch at all;
//!   they cannot tell which half of the game produced the state they are drawing.
//!   That is the whole trick, and it is why native Train now shows ammo, counts
//!   a magazine down, reloads, and lights a hitmarker.

use crate::api::{apply_spray, ItemReach, ItemRow, ItemSpec, WeaponSpec};
use crate::drills::{summarise, DrillEvent, DrillHit, DrillMover, DrillSpec, DrillStats};
use crate::physics::{body_height, spawn_at, Spawn};
use crate::protocol::{HitMarker, PlayerRow, SelfState};
use crate::trace::{
    aim_vector, damage_at, eye_position, falloff_start, ray_hits_body_sized, raycast_world_face,
    spread_vector, Vec3, FACE_NONE, HEAD_BAND,
};
use crate::world::World;

/// A body's height mid-crouch, from the crouch fraction alone.
fn crouched_height(crouch: f32) -> f32 {
    let probe = crate::physics::PlayerState {
        crouch,
        ..Default::default()
    };
    body_height(&probe)
}

/// How many dummies the range puts out, at most.
pub const MAX_TARGETS: usize = 6;

/// Seconds a downed target stays down before it stands back up.
pub const TARGET_RESPAWN: f32 = 3.0;

/// A target's health. Two body shots from the rifle, one from the sniper.
pub const TARGET_HP: f32 = 100.0;

#[derive(Debug, Clone, PartialEq)]
pub struct TargetHit {
    pub id: String,
    pub damage: f32,
    pub head: bool,
    pub killed: bool,
}

/// One trigger pull, resolved. `ends` carries an endpoint per pellet — a wall, a
/// body, or the end of the shot's range — because the caller wants to draw a
/// tracer whether or not anything was hit.
#[derive(Debug, Clone)]
pub struct RangeShot {
    pub origin: Vec3,
    pub ends: Vec<Vec3>,
    /// Which surface each pellet stopped against, parallel to `ends`.
    ///
    /// The same shape the server puts on the wire (`Fx::Shot::faces`), so bullet
    /// marks take one code path on the range and in a match. A range that left
    /// no marks would be the one place a player cannot look at their own spray
    /// pattern, which is what the range is for.
    pub faces: Vec<i32>,
    pub hits: Vec<TargetHit>,
}

#[derive(Debug, Clone)]
struct Target {
    id: String,
    name: String,
    x: f32,
    y: f32,
    z: f32,
    hp: f32,
    alive: bool,
    /// Seconds until it stands back up; only meaningful while down.
    down_for: f32,
    /// In a drill, the replayed body: its position, facing and crouch.
    mover: Option<DrillMover>,
}

impl Target {
    /// Standing, and shown by its schedule.
    fn hittable(&self) -> bool {
        self.alive && self.mover.as_ref().is_none_or(|m| m.visible())
    }

    fn crouch(&self) -> f32 {
        self.mover.as_ref().map_or(0.0, |m| m.state.crouch)
    }
}

/// How the shooter was moving when they fired: `RangeMotion` in
/// `training.ts`. The default is standing still.
#[derive(Debug, Clone, Copy, Default)]
pub struct RangeMotion {
    pub speed: f32,
    pub airborne: bool,
    pub crouch: f32,
}

/// Seconds of countdown before a drill's clock starts. `DRILL_COUNTDOWN` in
/// `training.ts`.
pub const DRILL_COUNTDOWN: f32 = 3.0;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DrillPhase {
    Countdown,
    Running,
    Done,
}

/// Where a drill is, for the clock and the results card.
#[derive(Debug, Clone)]
pub struct DrillStatus {
    pub id: String,
    pub name: String,
    pub phase: DrillPhase,
    /// Seconds left in the current phase; 0 once done.
    pub remaining: f32,
    pub stats: Option<DrillStats>,
}

/// The drill being run, if any. See `start_drill`.
struct Drill {
    spec: DrillSpec,
    phase: DrillPhase,
    countdown: f32,
    tick_acc: f32,
    ticks_done: u32,
    events: Vec<DrillEvent>,
    stats: Option<DrillStats>,
    /// Which targets were hittable after the last tick, to log appear/hide.
    shown: std::collections::HashSet<String>,
}

impl Drill {
    fn clock(&self) -> f64 {
        self.ticks_done as f64 / self.spec.tick_rate.max(1) as f64
    }
}

/// A tiny xorshift, so a shotgun's cone does not need `rand` as a dependency.
///
/// The spread pattern is cosmetic *here* — nothing is being adjudicated — so the
/// bar is "different every pull", not statistical quality. A real generator would
/// be a crate in the tree for one call site.
#[derive(Debug, Clone)]
pub struct Rng(u32);

impl Default for Rng {
    fn default() -> Rng {
        Rng(0x9E3779B9)
    }
}

impl Rng {
    pub fn seeded(seed: u32) -> Rng {
        Rng(if seed == 0 { 1 } else { seed })
    }

    pub fn next_f32(&mut self) -> f32 {
        let mut x = self.0;
        x ^= x << 13;
        x ^= x >> 17;
        x ^= x << 5;
        self.0 = x;
        // 24 bits is a float's mantissa; taking all 32 would round to 1.0 at the
        // top of the range, and `sqrt(1.0)` puts a pellet exactly on the cone.
        (x >> 8) as f32 / 16_777_216.0
    }
}

#[derive(Default)]
pub struct TrainingRange {
    targets: Vec<Target>,
    weapons: Vec<WeaponSpec>,
    slot: usize,
    ammo: Vec<i32>,
    reserve: Vec<i32>,
    reload_in: f32,
    pending_hits: Vec<TargetHit>,
    rng: Rng,
    /// The map's items, and when each is back.
    ///
    /// The range resolves **only the ammunition half** of a pickup, exactly as
    /// the browser's `TrainingRange` does. Health and armour mean nothing where
    /// nothing shoots back — `hp` here is a constant 100 — and faking them would
    /// teach a resource cycle the range does not have.
    items: Vec<RangeItem>,
    /// The served pickup reach. `None` until the table arrives, and a `None`
    /// means items are drawn but give nothing rather than being taken at a
    /// radius this client made up.
    reach: Option<ItemReach>,
    clock: f32,
    /// How far into the spray pattern this burst is, and when it last fired.
    ///
    /// Kept here rather than in a trigger controller because on the range this
    /// class plays both parts — there is no server to adopt an index from.
    /// Measured on `clock`, the range's own simulated time, which is the same
    /// quantity `player.sim_time` is on the server.
    spray_index: usize,
    last_range_fire_at: f32,
    /// The drill being run, if any. Its targets replace the free range's dummies
    /// and move by replaying the served schedule (`drills.rs`).
    drill: Option<Drill>,
    /// The range's loadout (`set_loadout`), or `None`: every weapon held.
    loadout: Option<crate::protocol::LoadoutSlots>,
}

/// One item the range will actually give you.
struct RangeItem {
    id: i32,
    at: [f32; 3],
    /// Reserve rounds per weapon, as a multiple of that weapon's magazine.
    mags: f32,
    respawn: f32,
    /// `clock` at which it comes back. Zero is available.
    back_at: f32,
}

impl TrainingRange {
    /// Start `spec`. The targets stand still through the countdown and start
    /// their schedules together when it ends — `startDrill` in `training.ts`.
    pub fn start_drill(&mut self, spec: DrillSpec) {
        let tick_dt = 1.0 / spec.tick_rate.max(1) as f32;
        self.targets = spec
            .targets
            .iter()
            .enumerate()
            .map(|(i, t)| {
                let mover = DrillMover::new(t, tick_dt);
                Target {
                    id: t.id.clone(),
                    name: format!("Target {}", i + 1),
                    x: mover.state.x,
                    y: mover.state.y,
                    z: mover.state.z,
                    hp: spec.hp,
                    alive: true,
                    down_for: 0.0,
                    mover: Some(mover),
                }
            })
            .collect();
        self.drill = Some(Drill {
            spec,
            phase: DrillPhase::Countdown,
            countdown: DRILL_COUNTDOWN,
            tick_acc: 0.0,
            ticks_done: 0,
            events: Vec::new(),
            stats: None,
            shown: Default::default(),
        });
    }

    /// Leave the drill, back to the free range (with no dummies until `place`).
    pub fn stop_drill(&mut self) {
        if self.drill.take().is_some() {
            self.targets.clear();
        }
    }

    /// The running drill's spec, for restarting it.
    pub fn drill_spec(&self) -> Option<&DrillSpec> {
        self.drill.as_ref().map(|d| &d.spec)
    }

    /// The drill's state for the clock and the results card, or `None`.
    pub fn drill_status(&self) -> Option<DrillStatus> {
        let drill = self.drill.as_ref()?;
        let tick_dt = 1.0 / drill.spec.tick_rate.max(1) as f32;
        let remaining = match drill.phase {
            DrillPhase::Countdown => drill.countdown.max(0.0),
            DrillPhase::Running => {
                drill.spec.ticks.saturating_sub(drill.ticks_done) as f32 * tick_dt
            }
            DrillPhase::Done => 0.0,
        };
        Some(DrillStatus {
            id: drill.spec.id.clone(),
            name: drill.spec.name.clone(),
            phase: drill.phase,
            remaining,
            stats: drill.stats.clone(),
        })
    }

    /// Log `appear` and `hide` for every target whose hittability just changed.
    fn note_visibility(&mut self) {
        let Some(drill) = self.drill.as_mut() else {
            return;
        };
        if drill.phase != DrillPhase::Running {
            return;
        }
        let t = drill.clock();
        for target in &self.targets {
            let now = target.hittable();
            let was = drill.shown.contains(&target.id);
            if now && !was {
                drill.shown.insert(target.id.clone());
                drill.events.push(DrillEvent::Appear {
                    t,
                    target: target.id.clone(),
                });
            } else if !now && was {
                drill.shown.remove(&target.id);
                // A kill already ended this appearance in the log; only a
                // schedule hiding a standing target is a `hide`.
                if target.alive {
                    drill.events.push(DrillEvent::Hide {
                        t,
                        target: target.id.clone(),
                    });
                }
            }
        }
    }

    /// Advance the drill: its countdown, then its targets in whole fixed ticks.
    /// Separate from `update` because it needs the world the targets walk on,
    /// and the free range does not.
    pub fn tick_drill(&mut self, dt: f32, world: &World) {
        let Some(drill) = self.drill.as_mut() else {
            return;
        };
        match drill.phase {
            DrillPhase::Done => return,
            DrillPhase::Countdown => {
                drill.countdown -= dt;
                if drill.countdown > 0.0 {
                    return;
                }
                drill.phase = DrillPhase::Running;
                self.note_visibility();
                return;
            }
            DrillPhase::Running => {}
        }
        // Whole fixed ticks only, whatever the frame rate: that is what makes
        // the schedule replay to the positions the server simulated.
        let tick_dt = 1.0 / drill.spec.tick_rate.max(1) as f32;
        drill.tick_acc += dt.min(0.25);
        loop {
            let Some(drill) = self.drill.as_mut() else {
                return;
            };
            if drill.tick_acc < tick_dt || drill.ticks_done >= drill.spec.ticks {
                break;
            }
            drill.tick_acc -= tick_dt;
            drill.ticks_done += 1;
            for target in &mut self.targets {
                if let Some(mover) = target.mover.as_mut() {
                    mover.advance(world);
                    target.x = mover.state.x;
                    target.y = mover.state.y;
                    target.z = mover.state.z;
                }
            }
            self.note_visibility();
        }
        if let Some(drill) = self.drill.as_mut() {
            if drill.ticks_done >= drill.spec.ticks {
                drill.phase = DrillPhase::Done;
                drill.stats = Some(summarise(&drill.events, drill.spec.seconds as f64));
            }
        }
    }

    pub fn set_weapons(&mut self, specs: &[WeaponSpec], slot: usize) {
        self.weapons = specs.to_vec();
        self.slot = slot.min(specs.len().saturating_sub(1));
        self.ammo = specs.iter().map(|w| w.mag).collect();
        self.reserve = specs.iter().map(|w| w.reserve).collect();
        self.reload_in = 0.0;
    }

    /// Put the map's items out, from the placements the server resolved.
    ///
    /// Takes the reach with them rather than hardcoding a radius: Train decides
    /// its own pickups, and a copy of that number here would be a range where
    /// items come off the floor at a different distance than they do in a match.
    ///
    /// Every item is *drawn* — that is `items.rs`'s business and it draws them
    /// all — but only the ammunition ones are listed here, because those are the
    /// only ones the range can honour.
    pub fn place_items(&mut self, rows: &[ItemRow], kinds: &[ItemSpec], reach: ItemReach) {
        self.reach = Some(reach);
        self.items = rows
            .iter()
            .filter_map(|row| {
                let spec = kinds.iter().find(|k| k.kind == row.kind)?;
                (spec.mags > 0.0).then_some(RangeItem {
                    id: row.id,
                    at: [row.x, row.y, row.z],
                    mags: spec.mags,
                    respawn: spec.respawn,
                    back_at: 0.0,
                })
            })
            .collect();
    }

    /// Ids of items currently taken, for the renderer.
    pub fn taken_items(&self) -> Vec<i32> {
        self.items
            .iter()
            .filter(|i| i.back_at > self.clock)
            .map(|i| i.id)
            .collect()
    }

    /// Take anything the body at `(x, y, z)` is standing on.
    ///
    /// Called from the frame loop with the player's own position, which is the
    /// offline equivalent of the server collecting after a step. **After** the
    /// step, for the same reason `_movement_consequences` runs there: you pick
    /// something up by having moved onto it.
    pub fn collect_items(&mut self, x: f32, y: f32, z: f32) {
        let Some(reach) = self.reach else { return };
        let clock = self.clock;
        for item in &mut self.items {
            if item.back_at > clock {
                continue;
            }
            if (item.at[0] - x).hypot(item.at[1] - y) > reach.radius {
                continue;
            }
            let dz = z - item.at[2];
            if dz < -reach.below || dz > reach.above {
                continue;
            }
            let mut rounds = 0;
            for (index, weapon) in self.weapons.iter().enumerate() {
                // `-1` is unlimited and stays unlimited, the same rule
                // `finish_reload` follows: topping up a bottomless reserve would
                // report rounds nobody received.
                if weapon.reserve < 0 {
                    continue;
                }
                let held = self.reserve.get(index).copied().unwrap_or(0);
                let gain = ((weapon.mag as f32 * item.mags).round() as i32)
                    .min(weapon.reserve - held)
                    .max(0);
                if gain == 0 {
                    continue;
                }
                self.reserve[index] = held + gain;
                rounds += gain;
            }
            // An item that can give nothing is not consumed — the server's rule,
            // and for the same reason: taking it off the floor having gained
            // nothing makes the map's rhythm a lie.
            if rounds > 0 {
                item.back_at = clock + item.respawn;
            }
        }
    }

    /// Put dummies out on the map's own spawn points.
    ///
    /// Spawn points rather than anywhere clever: a bundled map guarantees every
    /// one of them is standable (that is exactly what `test_hassault_bundled`
    /// checks), so this cannot put a target inside a wall on a map it has never
    /// seen. Nearest first, and never the one the player is standing on.
    pub fn place(&mut self, world: &World, from_x: f32, from_y: f32) {
        if std::env::var_os("NO_DUMMIES").is_some() {
            return;
        }
        let mut points: Vec<(f32, f32, f32, f32)> = world
            .spawns(None)
            .iter()
            .map(|e| {
                let placed = spawn_at(
                    world,
                    &Spawn {
                        x: e.x,
                        y: e.y,
                        z: e.z,
                        yaw: e.yaw,
                    },
                );
                let d = ((placed.x - from_x).powi(2) + (placed.y - from_y).powi(2)).sqrt();
                (placed.x, placed.y, placed.z, d)
            })
            // Two cubes is a body's width; anything nearer is the point we
            // spawned on, and a dummy standing inside you is not a target.
            .filter(|p| p.3 > 2.5)
            .collect();
        points.sort_by(|a, b| a.3.total_cmp(&b.3));
        points.truncate(MAX_TARGETS);

        self.targets = points
            .iter()
            .enumerate()
            .map(|(i, p)| Target {
                mover: None,
                id: format!("dummy{i}"),
                name: format!("Dummy {}", i + 1),
                x: p.0,
                y: p.1,
                z: p.2,
                hp: TARGET_HP,
                alive: true,
                down_for: 0.0,
            })
            .collect();
    }

    /// Whether the range has anything to shoot at.
    pub fn populated(&self) -> bool {
        !self.targets.is_empty()
    }

    pub fn slot(&self) -> usize {
        self.slot
    }

    /// The range's loadout, if one was set: what the number keys select.
    pub fn loadout(&self) -> Option<crate::protocol::LoadoutSlots> {
        self.loadout
    }

    /// Carry `slots`, as `setLoadout` in `training.ts`: the number keys select
    /// them, and nothing else is held.
    pub fn set_loadout(&mut self, slots: crate::protocol::LoadoutSlots) {
        self.loadout = Some(slots);
        self.slot = slots.primary.max(0) as usize;
        self.reload_in = 0.0;
        self.spray_index = 0;
    }

    pub fn select(&mut self, slot: usize) {
        let held = self
            .loadout
            .is_none_or(|s| [s.primary, s.secondary, s.melee].contains(&(slot as i32)));
        if slot < self.weapons.len() && slot != self.slot && held {
            self.slot = slot;
            // A switch cancels a reload, exactly as it does server-side —
            // otherwise the timer keeps running on a weapon you are no longer
            // holding and fills it while you are somewhere else.
            self.reload_in = 0.0;
            // And puts you back at the top of the pattern, the same rule
            // `_handle_combat` follows: a weapon you just drew must not fire
            // from halfway down someone else's recoil curve.
            self.spray_index = 0;
            // Combat Arms "QQ" quick-switch rechamber cancel for sniper
            if self.weapons[slot].id == "sniper" && self.clock - self.last_range_fire_at >= 0.50 {
                self.last_range_fire_at = self.clock - self.weapons[slot].interval;
            }
        }
    }

    /// Start a reload, reporting whether one actually began.
    ///
    /// The boolean is what the caller plays a sound off: a reload keypress on a
    /// full magazine must not make the noise, or the sound stops meaning "that
    /// player is briefly unable to shoot back", which is the whole reason a
    /// reload is audible.
    pub fn request_reload_started(&mut self) -> bool {
        let before = self.reload_in;
        self.request_reload();
        self.reload_in > 0.0 && before <= 0.0
    }

    pub fn request_reload(&mut self) {
        let Some(weapon) = self.weapons.get(self.slot) else {
            return;
        };
        if weapon.mag <= 0 || self.reload_in > 0.0 {
            return;
        }
        if self.ammo[self.slot] >= weapon.mag || self.reserve[self.slot] == 0 {
            return;
        }
        self.reload_in = weapon.reload_time;
        // A magazine change is the end of a burst by definition — `_begin_reload`.
        self.spray_index = 0;
    }

    /// Advance reload timers and stand downed targets back up.
    pub fn update(&mut self, dt: f32) {
        self.clock += dt;
        if self.reload_in > 0.0 {
            self.reload_in -= dt;
            if self.reload_in <= 0.0 {
                self.reload_in = 0.0;
                self.finish_reload();
            }
        }
        let drill_hp = self.drill.as_ref().map_or(TARGET_HP, |d| d.spec.hp);
        for target in &mut self.targets {
            if target.alive {
                continue;
            }
            target.down_for -= dt;
            if target.down_for <= 0.0 {
                target.alive = true;
                target.hp = drill_hp;
            }
        }
    }

    fn finish_reload(&mut self) {
        let Some(weapon) = self.weapons.get(self.slot) else {
            return;
        };
        let want = weapon.mag - self.ammo[self.slot];
        let have = self.reserve[self.slot];
        // `-1` is unlimited and stays unlimited: decrementing it would turn the
        // sidearm's bottomless reserve into four billion rounds on the first
        // reload, which is the same bug in both clients if either forgets.
        let taken = if have < 0 { want } else { want.min(have) };
        self.ammo[self.slot] += taken;
        if have > 0 {
            self.reserve[self.slot] = have - taken;
        }
    }

    /// Whether the trigger would do anything: a weapon, and a round in it.
    pub fn can_fire(&self) -> bool {
        let Some(weapon) = self.weapons.get(self.slot) else {
            return false;
        };
        self.reload_in <= 0.0 && (weapon.mag <= 0 || self.ammo[self.slot] > 0)
    }

    /// Resolve one trigger pull against the world and the dummies.
    ///
    /// The same shape as the server's `resolve_shot`, and for the same reason:
    /// the caller wants endpoints whether or not anything was hit.
    #[allow(clippy::too_many_arguments)]
    pub fn fire(
        &mut self,
        world: &World,
        x: f32,
        y: f32,
        z: f32,
        eye: f32,
        yaw: f32,
        pitch: f32,
        scoped: i32,
    ) -> Option<RangeShot> {
        self.fire_moving(
            world,
            x,
            y,
            z,
            eye,
            yaw,
            pitch,
            scoped,
            RangeMotion::default(),
        )
    }

    /// `fire`, with how the shooter was moving: the accuracy model's inputs
    /// that only the caller knows. `fire` is this standing still.
    #[allow(clippy::too_many_arguments)]
    pub fn fire_moving(
        &mut self,
        world: &World,
        x: f32,
        y: f32,
        z: f32,
        eye: f32,
        yaw: f32,
        pitch: f32,
        scoped: i32,
        motion: RangeMotion,
    ) -> Option<RangeShot> {
        let weapon = self.weapons.get(self.slot)?.clone();
        if self.reload_in > 0.0 {
            return None;
        }
        if weapon.mag > 0 {
            if self.ammo[self.slot] <= 0 {
                return None;
            }
            self.ammo[self.slot] -= 1;
        }

        let heads_only = self.drill.as_ref().is_some_and(|d| d.spec.head_only);
        let respawn = self
            .drill
            .as_ref()
            .map_or(TARGET_RESPAWN, |d| d.spec.respawn);

        let origin = eye_position(x, y, z, eye);
        // **The recoil pattern applies here too, and it has to.** A range that
        // taught a different recoil than a match would be worse than no range:
        // learning the spray is the whole point of Train, and learning the wrong
        // one is the failure this cannot have — the same argument the cone below
        // already makes for the scope.
        let since_last_shot = self.clock - self.last_range_fire_at;
        if since_last_shot > weapon.spray_reset {
            self.spray_index = 0;
        }
        self.last_range_fire_at = self.clock;
        let (aim_yaw, aim_pitch) = apply_spray(yaw, pitch, weapon.spray_offset(self.spray_index));
        self.spray_index += 1;
        let direction = aim_vector(aim_yaw, aim_pitch);
        // The accuracy model, exactly as the server fires it
        // (`weapons.shot_cone`). A range that let you run and gun would teach
        // the one habit a match punishes.
        let cone = weapon.shot_cone(&crate::trace::ShotContext {
            speed: motion.speed,
            airborne: motion.airborne,
            crouch: motion.crouch,
            scoped,
            since_last_shot,
        });
        let mut ends = Vec::new();
        let mut faces = Vec::new();
        let mut hits = Vec::new();

        for _ in 0..weapon.pellets.max(1) {
            let mut rng = std::mem::take(&mut self.rng);
            let dir = spread_vector(direction, cone, &mut || rng.next_f32());
            self.rng = rng;
            let (wall, face) = raycast_world_face(world, origin, dir, weapon.range);

            let mut best: Option<(f32, usize)> = None;
            for (i, target) in self.targets.iter().enumerate() {
                if !target.hittable() {
                    continue;
                }
                // A crouching drill target is a shorter body, exactly as a
                // crouching player is: the head moves.
                let height = crouched_height(target.crouch());
                let Some(distance) = ray_hits_body_sized(
                    origin,
                    dir,
                    [target.x, target.y, target.z],
                    crate::api::HitboxSpec::default().radius,
                    height,
                ) else {
                    continue;
                };
                // A body behind a wall is not a target: the wall is nearer, and
                // this comparison is the whole of cover.
                if distance >= wall {
                    continue;
                }
                if best.is_none_or(|(d, _)| distance < d) {
                    best = Some((distance, i));
                }
            }

            let Some((distance, index)) = best else {
                ends.push([
                    origin[0] + dir[0] * wall,
                    origin[1] + dir[1] * wall,
                    origin[2] + dir[2] * wall,
                ]);
                faces.push(face);
                continue;
            };

            let point = [
                origin[0] + dir[0] * distance,
                origin[1] + dir[1] * distance,
                origin[2] + dir[2] * distance,
            ];
            let target = &mut self.targets[index];
            // Relative to the top of the body, so the head is where the head is
            // on a crouched target too.
            let tall = crouched_height(target.crouch());
            let head = point[2] >= target.z + (tall - HEAD_BAND);
            let nutshot = !head
                && point[2] >= target.z + (tall * 0.38)
                && point[2] <= target.z + (tall * 0.55);
            let limbs = !head && !nutshot && point[2] < target.z + (tall * 0.38);
            let mult = if head {
                weapon.head_multiplier
            } else if heads_only {
                // Still a hit in the log; it just does nothing.
                0.0
            } else if nutshot {
                1.5
            } else if limbs {
                0.75
            } else {
                1.0
            };
            let amount = damage_at(&weapon, distance, falloff_start(&weapon)) * mult;
            target.hp -= amount;
            let killed = target.hp <= 0.0;
            if killed {
                target.alive = false;
                target.down_for = respawn;
            }
            hits.push(TargetHit {
                id: target.id.clone(),
                damage: amount,
                head,
                killed,
            });
            ends.push(point);
            // A body is not a surface — the wall behind it was never reached,
            // and a mark on it would be a lie about where the shot went.
            faces.push(FACE_NONE);
        }

        self.pending_hits.extend(hits.iter().cloned());
        if let Some(drill) = self.drill.as_mut() {
            if drill.phase == DrillPhase::Running {
                let t = drill.clock();
                drill.events.push(DrillEvent::Shot {
                    t,
                    hits: hits
                        .iter()
                        .map(|h| DrillHit {
                            target: h.id.clone(),
                            head: h.head,
                            killed: h.killed,
                        })
                        .collect(),
                });
                // A kill ends the appearance in the log.
                for h in hits.iter().filter(|h| h.killed) {
                    drill.shown.remove(&h.id);
                }
            }
        }
        Some(RangeShot {
            origin,
            ends,
            faces,
            hits,
        })
    }

    /// What a snapshot would have told us about ourselves.
    ///
    /// Hitmarkers drain on read, exactly as the server drains them when it builds
    /// a private view — so each is shown once whichever half of the game produced
    /// it, and the HUD needs no offline branch to avoid a marker that never
    /// clears.
    pub fn self_state(&mut self) -> SelfState {
        let weapon = self.weapons.get(self.slot);
        let hits = self
            .pending_hits
            .drain(..)
            .map(|h| HitMarker {
                victim: h.id,
                damage: h.damage,
                head: h.head,
                killed: h.killed,
                ..Default::default()
            })
            .collect();
        SelfState {
            // Nothing shoots back on the range, so this is always true: the
            // dummies are targets, not opponents, and a training death would
            // only interrupt.
            hp: 100.0,
            alive: true,
            weapon: self.slot as i32,
            ammo: self.ammo.get(self.slot).copied().unwrap_or(0),
            reserve: self.reserve.get(self.slot).copied().unwrap_or(0),
            mag: weapon.map(|w| w.mag).unwrap_or(0),
            reloading: self.reload_in > 0.0,
            reload_in: self.reload_in.max(0.0),
            hits,
            ..Default::default()
        }
    }

    /// The dummies as bodies the body builder can draw.
    pub fn rows(&self) -> Vec<PlayerRow> {
        self.targets
            .iter()
            // A pop-up hidden by its schedule is not drawn at all: a body
            // standing there unhittable would be a target that lies.
            .filter(|t| t.mover.as_ref().is_none_or(|m| m.visible()))
            .map(|t| PlayerRow {
                id: t.id.clone(),
                name: t.name.clone(),
                // Team 1 throughout: they render in the opposing colour, which is
                // the colour a thing you are meant to shoot at should be.
                team: 1,
                x: t.x,
                y: t.y,
                z: t.z,
                yaw: t.mover.as_ref().map_or(0.0, |m| m.state.yaw),
                crouch: t.crouch(),
                hp: t.hp.max(0.0),
                alive: t.alive,
                bot: true,
                ..Default::default()
            })
            .collect()
    }

    pub fn reset(&mut self) {
        self.drill = None;
        self.targets.clear();
        self.pending_hits.clear();
        self.reload_in = 0.0;
        self.spray_index = 0;
        self.last_range_fire_at = f32::NEG_INFINITY;
        self.ammo = self.weapons.iter().map(|w| w.mag).collect();
        self.reserve = self.weapons.iter().map(|w| w.reserve).collect();
        // The items stay placed — a reset restocks *you*, and putting every item
        // back at the same moment would hide the respawn cycle the range exists
        // to let you learn.
        for item in &mut self.items {
            item.back_at = 0.0;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::{Entity, MapInfo};

    fn world_with_spawns(spawns: &[(f32, f32)]) -> World {
        let ssize = 64;
        let n = (ssize * ssize) as usize;
        let mut bytes = Vec::with_capacity(n * 9);
        bytes.extend(std::iter::repeat_n(2u8, n)); // SPACE throughout
        bytes.extend(std::iter::repeat_n(0u8, n)); // floor
        bytes.extend(std::iter::repeat_n(16u8, n)); // ceil
        bytes.extend(std::iter::repeat_n(0u8, n * 6));
        let info = MapInfo {
            ssize,
            cubic_size: n,
            plane_order: [
                "type", "floor", "ceil", "wtex", "ftex", "ctex", "vdelta", "utex", "tag",
            ]
            .iter()
            .map(|s| s.to_string())
            .collect(),
            entities: spawns
                .iter()
                .map(|(x, y)| Entity {
                    // `playerstart`, matching `cgz.ENTITY_NAMES`.
                    kind: 2,
                    name: "playerstart".into(),
                    x: *x,
                    y: *y,
                    z: 12.0,
                    yaw: 0.0,
                    attrs: vec![0, 0],
                })
                .collect(),
            ..Default::default()
        };
        World::new(info, &bytes).expect("world")
    }

    fn rifle() -> WeaponSpec {
        WeaponSpec {
            id: "assault".into(),
            name: "Rifle".into(),
            damage: 60.0,
            range: 90.0,
            mag: 20,
            reserve: 60,
            reload_time: 1.5,
            pellets: 1,
            head_multiplier: 2.0,
            ..Default::default()
        }
    }

    fn sidearm() -> WeaponSpec {
        WeaponSpec {
            id: "pistol".into(),
            name: "Pistol".into(),
            damage: 35.0,
            range: 60.0,
            mag: 10,
            // The bottomless one.
            reserve: -1,
            reload_time: 1.0,
            pellets: 1,
            head_multiplier: 2.0,
            ..Default::default()
        }
    }

    pub(super) fn ranged() -> (World, TrainingRange) {
        let world = world_with_spawns(&[(10.0, 10.0), (30.0, 10.0), (50.0, 10.0)]);
        let mut range = TrainingRange::default();
        range.set_weapons(&[rifle(), sidearm()], 0);
        range.place(&world, 10.0, 10.0);
        (world, range)
    }

    #[test]
    fn dummies_stand_on_spawns_and_never_on_top_of_you() {
        let (_, range) = ranged();
        let rows = range.rows();
        // Three spawns, one of which is the one we are standing on.
        assert_eq!(rows.len(), 2);
        assert!(rows.iter().all(|r| r.bot && r.alive && r.team == 1));
        // Nearest first: x = 30 before x = 50.
        assert!(rows[0].x < rows[1].x);
        // Standing on the floor, not at the entity's absurd z.
        assert!(rows[0].z.abs() < 0.001, "placed at {}", rows[0].z);
    }

    #[test]
    fn a_shot_down_the_line_hits_the_nearest_dummy_and_spends_a_round() {
        let (world, mut range) = ranged();
        let shot = range
            .fire(&world, 10.0, 10.0, 0.0, 4.5, 0.0, 0.0, 0)
            .expect("fired");
        assert_eq!(shot.hits.len(), 1);
        assert_eq!(shot.hits[0].id, "dummy0");
        let you = range.self_state();
        assert_eq!(you.ammo, 19, "a round was not spent");
        // And the marker arrived exactly once.
        assert_eq!(you.hits.len(), 1);
        assert!(range.self_state().hits.is_empty(), "a marker repeated");
    }

    #[test]
    fn an_empty_magazine_refuses_the_trigger() {
        let (world, mut range) = ranged();
        for _ in 0..20 {
            assert!(range
                .fire(&world, 10.0, 10.0, 0.0, 4.5, 0.0, 0.0, 0)
                .is_some());
        }
        assert!(!range.can_fire());
        assert!(range
            .fire(&world, 10.0, 10.0, 0.0, 4.5, 0.0, 0.0, 0)
            .is_none());
        assert_eq!(range.self_state().ammo, 0);
    }

    #[test]
    fn a_reload_takes_time_and_then_fills_from_the_reserve() {
        let (world, mut range) = ranged();
        for _ in 0..5 {
            range.fire(&world, 10.0, 10.0, 0.0, 4.5, 0.0, 0.0, 0);
        }
        range.request_reload();
        assert!(range.self_state().reloading);
        // Mid-reload the trigger does nothing — the same rule the server keeps.
        assert!(!range.can_fire());
        range.update(1.6);
        let you = range.self_state();
        assert!(!you.reloading);
        assert_eq!(you.ammo, 20);
        assert_eq!(you.reserve, 55);
    }

    #[test]
    fn a_bottomless_reserve_stays_bottomless() {
        // The classic bug: decrementing `-1` turns the sidearm's unlimited
        // reserve into four billion rounds on the first reload.
        let (world, mut range) = ranged();
        range.select(1);
        range.fire(&world, 10.0, 10.0, 0.0, 4.5, 0.0, 0.0, 0);
        range.request_reload();
        range.update(1.1);
        let you = range.self_state();
        assert_eq!(you.ammo, 10);
        assert_eq!(you.reserve, -1);
    }

    #[test]
    fn switching_weapons_cancels_a_reload() {
        let (world, mut range) = ranged();
        range.fire(&world, 10.0, 10.0, 0.0, 4.5, 0.0, 0.0, 0);
        range.request_reload();
        range.select(1);
        assert!(!range.self_state().reloading, "the timer survived a switch");
        // And it did not quietly fill the weapon we walked away from.
        range.update(2.0);
        range.select(0);
        assert_eq!(range.self_state().ammo, 19);
    }

    #[test]
    fn a_level_shot_at_a_target_on_your_own_floor_is_a_headshot() {
        // Surprising and correct, and worth pinning because it decides how many
        // rounds a dummy takes: the eye sits at 4.5, a body is 5.2 tall, and the
        // head band is its top cube — 4.2 to 5.2. So shooting level at somebody
        // standing on the same floor hits their head. The server's `weapons.py`
        // and the browser's range agree; a client that "fixed" this would take
        // two rifle shots where a match takes one.
        let (world, mut range) = ranged();
        let shot = range
            .fire(&world, 10.0, 10.0, 0.0, 4.5, 0.0, 0.0, 0)
            .expect("fired");
        assert!(shot.hits[0].head);
        assert!((shot.hits[0].damage - 120.0).abs() < 0.01);
        assert!(shot.hits[0].killed, "60 × 2 is past a dummy's hundred");
    }

    #[test]
    fn a_downed_dummy_stands_back_up() {
        let (world, mut range) = ranged();
        range.fire(&world, 10.0, 10.0, 0.0, 4.5, 0.0, 0.0, 0);
        assert!(!range.rows()[0].alive);
        // A downed target is not a target: the next shot carries past it to the
        // one behind rather than spending itself on a body lying down.
        let past = range
            .fire(&world, 10.0, 10.0, 0.0, 4.5, 0.0, 0.0, 0)
            .expect("fired");
        assert_eq!(past.hits.len(), 1);
        assert_eq!(past.hits[0].id, "dummy1");

        range.update(TARGET_RESPAWN + 0.1);
        assert!(range.rows()[0].alive);
        assert_eq!(range.rows()[0].hp, TARGET_HP);
    }

    #[test]
    fn a_shot_into_the_floor_hits_nothing() {
        let (world, mut range) = ranged();
        let shot = range
            .fire(
                &world,
                10.0,
                10.0,
                0.0,
                4.5,
                0.0,
                -std::f32::consts::FRAC_PI_2,
                0,
            )
            .expect("fired");
        assert!(shot.hits.is_empty());
        // And it still reports where it stopped, because a tracer is drawn to it.
        assert_eq!(shot.ends.len(), 1);
        assert!((shot.ends[0][2] - 0.0).abs() < 0.01, "stopped mid-air");
    }

    #[test]
    fn the_state_it_hands_back_is_the_one_a_snapshot_would_have() {
        // The whole point of the file: the HUD and the trigger take one code
        // path in both halves of the game. If this drifts, native Train silently
        // grows an offline branch in every consumer.
        let (_, mut range) = ranged();
        let you = range.self_state();
        assert!(you.alive && you.hp == 100.0);
        assert_eq!(you.weapon, 0);
        assert_eq!(you.mag, 20);
        assert_eq!(you.ammo, 20);
        assert_eq!(you.respawn_in, 0.0);
    }

    #[test]
    fn the_generator_stays_inside_the_unit_interval() {
        // `sqrt(1.0)` would put a pellet exactly on the cone edge, and anything
        // above it outside — a shotgun whose spread is occasionally wrong by a
        // hair, which is not a bug anyone would ever find by looking.
        let mut rng = Rng::seeded(7);
        for _ in 0..10_000 {
            let v = rng.next_f32();
            assert!((0.0..1.0).contains(&v), "{v}");
        }
    }

    // -- items -----------------------------------------------------------------

    fn item_kinds() -> Vec<ItemSpec> {
        vec![
            ItemSpec {
                kind: "ammo".into(),
                name: "Ammo".into(),
                respawn: 20.0,
                mags: 2.0,
                ..Default::default()
            },
            ItemSpec {
                kind: "health".into(),
                name: "Health".into(),
                respawn: 25.0,
                health: 25.0,
                ..Default::default()
            },
        ]
    }

    const REACH: ItemReach = ItemReach {
        radius: 1.8,
        below: 1.25,
        above: 4.5,
    };

    fn ranged_with_items(rows: &[(i32, &str, f32, f32)]) -> (World, TrainingRange) {
        let (world, mut range) = ranged();
        let rows: Vec<ItemRow> = rows
            .iter()
            .map(|(id, kind, x, y)| ItemRow {
                id: *id,
                kind: (*kind).into(),
                x: *x,
                y: *y,
                z: 0.0,
            })
            .collect();
        range.place_items(&rows, &item_kinds(), REACH);
        (world, range)
    }

    /// Spend rounds the only way the range allows: by firing them.
    ///
    /// Worth doing the long way rather than reaching into the reserve, because
    /// "an ammo pickup does nothing until you have actually spent something" is
    /// the behaviour under test, not an obstacle to it.
    fn spend(world: &World, range: &mut TrainingRange, shots: usize) {
        for _ in 0..shots {
            range.fire(world, 10.0, 10.0, 0.0, 4.5, 0.0, 0.0, 0);
            range.request_reload();
            range.update(10.0);
        }
    }

    #[test]
    fn the_range_only_ever_gives_you_the_ammunition() {
        // Health means nothing where nothing shoots back — `hp` here is a
        // constant 100 — and faking it would teach a resource cycle the range
        // does not have. `items.rs` still *draws* the health pack.
        let (world, mut range) =
            ranged_with_items(&[(1, "ammo", 20.0, 10.0), (2, "health", 22.0, 10.0)]);
        spend(&world, &mut range, 4);
        range.collect_items(22.0, 10.0, 0.0);
        assert!(range.taken_items().is_empty(), "the range gave out health");

        range.collect_items(20.0, 10.0, 0.0);
        assert_eq!(range.taken_items(), vec![1]);
    }

    #[test]
    fn a_pickup_refills_finite_reserves_and_leaves_the_bottomless_one_alone() {
        let (world, mut range) = ranged_with_items(&[(1, "ammo", 20.0, 10.0)]);
        spend(&world, &mut range, 4);
        let before = range.self_state().reserve;
        assert!(before < 60, "nothing was spent");

        range.collect_items(20.0, 10.0, 0.0);
        assert!(range.self_state().reserve > before);

        // The sidearm's reserve is unlimited and stays unlimited, rather than
        // becoming a very large number.
        range.select(1);
        assert_eq!(range.self_state().reserve, -1);
    }

    #[test]
    fn an_item_that_can_give_nothing_is_not_consumed() {
        // Running over the ammo at full reserves and taking it off the floor for
        // twenty seconds, having gained nothing, is the quiet unfairness the
        // server's rule prevents — and the range follows the same one.
        let (_, mut range) = ranged_with_items(&[(1, "ammo", 20.0, 10.0)]);
        range.collect_items(20.0, 10.0, 0.0);
        assert!(range.taken_items().is_empty());
    }

    #[test]
    fn the_served_reach_is_what_decides_a_pickup() {
        let (world, mut range) = ranged_with_items(&[(1, "ammo", 20.0, 10.0)]);
        spend(&world, &mut range, 4);
        range.collect_items(20.0 + REACH.radius + 0.1, 10.0, 0.0);
        assert!(range.taken_items().is_empty());
        range.collect_items(20.0 + REACH.radius - 0.1, 10.0, 0.0);
        assert_eq!(range.taken_items(), vec![1]);
    }

    #[test]
    fn with_no_served_table_items_draw_but_give_nothing() {
        // A node too old to serve one. The range must not invent a reach.
        let (world, mut range) = ranged();
        spend(&world, &mut range, 4);
        range.collect_items(10.0, 10.0, 0.0);
        assert!(range.taken_items().is_empty());
    }

    #[test]
    fn a_taken_item_comes_back_rather_than_disappearing() {
        let (world, mut range) = ranged_with_items(&[(1, "ammo", 20.0, 10.0)]);
        spend(&world, &mut range, 4);
        range.collect_items(20.0, 10.0, 0.0);
        assert_eq!(range.taken_items(), vec![1]);

        range.update(19.0);
        assert_eq!(range.taken_items(), vec![1]);
        range.update(2.0);
        assert!(range.taken_items().is_empty());
    }

    #[test]
    fn a_reset_restocks_the_player_and_leaves_the_items_where_they_are() {
        let (world, mut range) = ranged_with_items(&[(1, "ammo", 20.0, 10.0)]);
        spend(&world, &mut range, 4);
        range.collect_items(20.0, 10.0, 0.0);
        range.reset();
        // Back on the floor: a reset is about you, and leaving an item down would
        // hide the cycle the range exists to let you learn.
        assert!(range.taken_items().is_empty());
    }
}
