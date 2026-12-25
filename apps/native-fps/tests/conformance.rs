//! This client's seat at the shared-fixture table.
//!
//! `packages/core/src/modules/hassault/__tests__/physics-vectors.json` is replayed
//! by three suites now:
//!
//! - `backend/tests/test_hassault_physics.py` — the server's simulation,
//! - `packages/core/.../__tests__/conformance.test.ts` — the browser client's,
//! - this file — the native client's.
//!
//! The fixture pins **agreement**, not correctness: each side's own unit tests
//! are what argue any of it is right. What this catches is the failure mode that
//! has no other symptom — a client that predicts movement slightly differently
//! from the server it is predicting *for*. Nothing throws; the player simply ends
//! up a little away from where everyone else thinks they are, and it presents as
//! shots that miss things you are looking at.
//!
//! Two things here are copied rather than shared, and both are deliberate:
//!
//! - **`build_world` is a third copy** of the fixture's rect→grid expansion,
//!   mirroring `build_world` in the Python file and `buildWorld` in the vitest
//!   one. Sharing it would mean a Rust crate reaching into the TS package, and
//!   the expansion is a dozen lines whose disagreement the vectors themselves
//!   would immediately expose.
//! - **The path is relative to the crate**, so this fails loudly if the fixture
//!   moves rather than quietly testing nothing.

use std::path::PathBuf;

use hassault_native::api::{apply_spray, Entity, MapInfo, ThrowPhysics, WeaponSpec};
use hassault_native::arc;
use hassault_native::physics::{
    apply_impulse, spawn_at, step, MoveInput, PlayerState, Spawn, KNIFE_SPEED_BOOST,
};
use hassault_native::summary::{MatchTally, Summary};
use hassault_native::trace::{
    aim_vector, damage_at, falloff_start, ray_hits_body_sized, raycast_world_face, BODY_HEIGHT,
};
use hassault_native::world::{World, LADDER_ENTITY, SOLID, SPACE};
use serde_json::Value;

const PLANES: [&str; 9] = [
    "type", "floor", "ceil", "wtex", "ftex", "ctex", "vdelta", "utex", "tag",
];

fn vectors() -> Value {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../packages/core/src/modules/hassault/__tests__/physics-vectors.json");
    let text = std::fs::read_to_string(&path).unwrap_or_else(|e| {
        panic!(
            "conformance vectors missing at {} ({e}) — this test is the only thing \
             keeping the native client's physics in step with the server's",
            path.display()
        )
    });
    serde_json::from_str(&text).expect("vectors are not valid JSON")
}

fn f(v: &Value, key: &str, default: f32) -> f32 {
    v.get(key).and_then(Value::as_f64).unwrap_or(default as f64) as f32
}

fn b(v: &Value, key: &str, default: bool) -> bool {
    v.get(key).and_then(Value::as_bool).unwrap_or(default)
}

/// Build a world from the fixture's rect description.
///
/// Everything starts SOLID so a spec only has to describe the space it cares
/// about — the same convention the other two suites use.
fn build_world(spec: &Value) -> World {
    let ssize = spec["ssize"].as_i64().unwrap() as i32;
    let n = (ssize * ssize) as usize;
    let mut types = vec![SOLID; n];
    let mut floor = vec![0u8; n];
    let mut ceil = vec![16u8; n];
    let mut vdelta = vec![0u8; n];

    for rect in spec["rects"].as_array().unwrap() {
        let (x0, x1) = (rect["x0"].as_i64().unwrap(), rect["x1"].as_i64().unwrap());
        let (y0, y1) = (rect["y0"].as_i64().unwrap(), rect["y1"].as_i64().unwrap());
        for y in y0..=y1 {
            for x in x0..=x1 {
                let i = (y * ssize as i64 + x) as usize;
                types[i] = f(rect, "type", SPACE as f32) as u8;
                // `& 0xFF` because a floor can be negative and the plane is bytes;
                // `World` reads them back as i8, which is where the sign returns.
                floor[i] = (f(rect, "floor", 0.0) as i32 & 0xFF) as u8;
                ceil[i] = (f(rect, "ceil", 16.0) as i32 & 0xFF) as u8;
                vdelta[i] = f(rect, "vdelta", 0.0) as u8;
            }
        }
    }

    let mut bytes = Vec::with_capacity(n * 9);
    bytes.extend_from_slice(&types);
    bytes.extend_from_slice(&floor);
    bytes.extend_from_slice(&ceil);
    bytes.extend(std::iter::repeat_n(0u8, n * 3)); // wtex, ftex, ctex
    bytes.extend_from_slice(&vdelta);
    bytes.extend(std::iter::repeat_n(0u8, n * 2)); // utex, tag

    // Ladders go in as *entities*, so `World::new` resolves them with the same
    // `ladders_from` the map pipeline uses — the derivation is part of what these
    // vectors pin, not a span handed to each side.
    let entities = spec["ladders"]
        .as_array()
        .map(|list| {
            list.iter()
                .map(|l| Entity {
                    kind: LADDER_ENTITY,
                    name: "ladder".to_string(),
                    x: l["x"].as_f64().unwrap() as f32,
                    y: l["y"].as_f64().unwrap() as f32,
                    attrs: vec![l["height"].as_i64().unwrap() as i32],
                    ..Default::default()
                })
                .collect()
        })
        .unwrap_or_default();

    let info = MapInfo {
        ssize,
        cubic_size: n,
        plane_order: PLANES.iter().map(|s| s.to_string()).collect(),
        // Absent means the fixture world has no water. `World::new` maps a zero
        // to `NO_WATER` for exactly this reason.
        waterlevel: spec["waterlevel"].as_f64().unwrap_or(0.0) as f32,
        entities,
        ..Default::default()
    };
    World::new(info, &bytes).expect("fixture world")
}

#[test]
fn movement_matches_the_server_and_the_browser_client() {
    let data = vectors();
    let cases = data["cases"].as_array().expect("cases");
    let tol = data["tolerance"].as_f64().unwrap() as f32;
    assert!(!cases.is_empty(), "the fixture has no movement cases");

    for case in cases {
        let name = case["name"].as_str().unwrap_or("?");
        let world = build_world(&data["worlds"][case["world"].as_str().unwrap()]);
        let start = &case["start"];
        let mut player = PlayerState {
            x: f(start, "x", 0.0),
            y: f(start, "y", 0.0),
            z: f(start, "z", 0.0),
            vel_x: f(start, "vel_x", 0.0),
            vel_y: f(start, "vel_y", 0.0),
            vel_z: f(start, "vel_z", 0.0),
            yaw: f(start, "yaw", 0.0),
            pitch: f(start, "pitch", 0.0),
            on_ground: b(start, "on_ground", false),
            crouch: f(start, "crouch", 0.0),
            ..Default::default()
        };

        for raw in case["steps"].as_array().unwrap() {
            if raw.get("yaw").is_some() {
                player.yaw = f(raw, "yaw", 0.0);
            }
            step(
                &world,
                &mut player,
                &MoveInput {
                    forward: f(raw, "forward", 0.0),
                    strafe: f(raw, "strafe", 0.0),
                    jump: b(raw, "jump", false),
                    crouch: b(raw, "crouch", false),
                    walk: b(raw, "walk", false),
                    sprint: false,
                    knife: b(raw, "knife", false),
                    knife_boost: f(raw, "knife_boost", KNIFE_SPEED_BOOST),
                    noclip: false,
                },
                f(raw, "dt", 0.0),
            );
            // **After** the step, which is where the match server applies weapon
            // recoil (`simulate` steps, then `_handle_combat` fires). Applying it
            // before would put the kick into the same frame's integration and
            // shift every shoot-jump by one step.
            if let Some(imp) = raw.get("impulse").and_then(Value::as_array) {
                apply_impulse(
                    &mut player,
                    imp[0].as_f64().unwrap() as f32,
                    imp[1].as_f64().unwrap() as f32,
                    imp[2].as_f64().unwrap() as f32,
                );
            }
        }

        let expect = &case["expect"];
        for (label, got, want) in [
            ("x", player.x, f(expect, "x", 0.0)),
            ("y", player.y, f(expect, "y", 0.0)),
            ("z", player.z, f(expect, "z", 0.0)),
            ("velX", player.vel_x, f(expect, "velX", 0.0)),
            ("velY", player.vel_y, f(expect, "velY", 0.0)),
            ("velZ", player.vel_z, f(expect, "velZ", 0.0)),
            ("crouch", player.crouch, f(expect, "crouch", 0.0)),
        ] {
            assert!(
                (got - want).abs() <= tolerance(tol),
                "{name}: {label} was {got}, the other implementations get {want}"
            );
        }
        assert_eq!(
            player.on_ground,
            b(expect, "onGround", false),
            "{name}: onGround"
        );
    }
}

#[test]
fn spawn_placement_matches() {
    // In the fixture for the same reason `step` is: it is one rule with three
    // implementations, and a disagreement about where a player starts is a desync
    // from the very first frame.
    let data = vectors();
    let spawns = data["spawns"].as_array().expect("spawns");
    let tol = data["tolerance"].as_f64().unwrap() as f32;
    assert!(!spawns.is_empty(), "the fixture has no spawn cases");

    for case in spawns {
        let name = case["name"].as_str().unwrap_or("?");
        let world = build_world(&data["worlds"][case["world"].as_str().unwrap()]);
        let e = &case["entity"];
        let placed = spawn_at(
            &world,
            &Spawn {
                x: f(e, "x", 0.0),
                y: f(e, "y", 0.0),
                z: f(e, "z", 0.0),
                yaw: f(e, "yaw", 0.0),
            },
        );
        let expect = &case["expect"];
        for (label, got, want) in [
            ("x", placed.x, f(expect, "x", 0.0)),
            ("y", placed.y, f(expect, "y", 0.0)),
            ("z", placed.z, f(expect, "z", 0.0)),
            ("yaw", placed.yaw, f(expect, "yaw", 0.0)),
        ] {
            assert!(
                (got - want).abs() <= tolerance(tol),
                "{name}: {label} was {got}, expected {want}"
            );
        }
        assert_eq!(
            placed.on_ground,
            b(expect, "onGround", true),
            "{name}: onGround"
        );
    }
}

/// The fixture's tolerance is 1e-9, which is a **double**'s tolerance.
///
/// This implementation is `f32`, matching the wire and the renderer, so it cannot
/// meet it — and pretending otherwise by loosening the fixture would loosen it for
/// the two implementations that *can*. The floor here is single-precision epsilon
/// scaled for the magnitudes involved (positions up to ~512, velocities up to
/// ~30): about six significant figures, which is far tighter than any drift that
/// could affect play and far looser than f64 noise.
fn tolerance(fixture: f32) -> f32 {
    fixture.max(1e-3)
}

/// The shot geometry, replayed from the same fixture.
///
/// Added when the training range was ported: `trace.rs` is a fourth copy of
/// arithmetic that already exists in `weapons.py`, `trace.ts` and this crate's
/// own physics, and the fixture carried `traces`/`bodies` for a year with only
/// two of the three implementations reading them. A copy with no seat at this
/// table is a copy that drifts, and the drift has no symptom except shots that
/// miss things you are looking at.
#[test]
fn shot_geometry_matches_the_server_and_the_browser_client() {
    let vectors = vectors();
    let worlds = &vectors["worlds"];
    let tol = f(&vectors, "tolerance", 1e-9);

    let cases = vectors["traces"].as_array().expect("traces");
    assert!(!cases.is_empty(), "the fixture lost its trace cases");
    for case in cases {
        let name = case["name"].as_str().unwrap_or("unnamed");
        let world = build_world(&worlds[case["world"].as_str().expect("world")]);
        let origin = vec3(&case["origin"]);
        let direction = aim_vector(f(case, "yaw", 0.0), f(case, "pitch", 0.0));
        let (got, face) =
            raycast_world_face(&world, origin, direction, f(case, "max_distance", 100.0));
        let want = f(case, "expect", 0.0);
        assert!(
            (got - want).abs() <= tolerance(tol),
            "{name}: stopped at {got}, the other two clients say {want}"
        );
        // Which surface stopped the ray — what a bullet mark is oriented by. A
        // port that got the sign backwards draws every mark on the inside of
        // the wall it hit: invisible, and indistinguishable from decals never
        // having been implemented.
        //
        // `null` is a case the generator found genuinely ambiguous: a shot into
        // a cell corner crosses both boundaries at once, and which face wins is
        // decided by the last bit of `cos(yaw)`, which no two languages' libms
        // agree on. The distance is still pinned; only the face is dropped.
        if let Some(want_face) = case["face"].as_i64() {
            assert_eq!(
                face, want_face as i32,
                "{name}: hit face {face}, the other two clients say {want_face}"
            );
        }
    }

    let bodies = vectors["bodies"].as_array().expect("bodies");
    assert!(!bodies.is_empty(), "the fixture lost its body cases");
    for case in bodies {
        let name = case["name"].as_str().unwrap_or("unnamed");
        let origin = vec3(&case["origin"]);
        let direction = aim_vector(f(case, "yaw", 0.0), f(case, "pitch", 0.0));
        // A case may name a shorter body: crouching is a real height change,
        // and the case that pins it ("the same shot sails over it") is exactly
        // the one a replay that assumed the standing height would pass wrongly.
        let got = ray_hits_body_sized(
            origin,
            direction,
            vec3(&case["feet"]),
            f(
                case,
                "radius",
                hassault_native::api::HitboxSpec::default().radius,
            ),
            f(case, "height", BODY_HEIGHT),
        );
        match case["expect"].as_f64() {
            // A miss is a distinct answer, not a large distance: the fixture
            // spells it `null` and reading that as 0.0 would turn every miss in
            // the table into a point-blank hit.
            None => assert!(got.is_none(), "{name}: hit at {got:?}, expected a miss"),
            Some(want) => {
                let want = want as f32;
                let got = got.unwrap_or_else(|| panic!("{name}: missed, expected {want}"));
                assert!(
                    (got - want).abs() <= tolerance(tol),
                    "{name}: entered at {got}, the other two clients say {want}"
                );
            }
        }
    }
}

/// "Was this a match?", replayed from its own shared fixture.
///
/// A second file rather than a block in `physics-vectors.json`, because it pins
/// nothing about physics and has only two seats at the table: `results.py` on
/// the node and `summary.rs` here. The browser does not decide this — it reads
/// the card the server assembled.
///
/// What this catches: this client scoring a session as **TOP OF THE BOARD**
/// while the dashboard's card for the same session says nothing happened. Both
/// arrived at `mine >= best` with `best = -1` independently, so both had the
/// same bug, and only a shared table makes "we fixed it in both" checkable.
#[test]
fn match_verdicts_match_the_server() {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../packages/core/src/modules/hassault/__tests__/result-vectors.json");
    let text = std::fs::read_to_string(&path).unwrap_or_else(|e| {
        panic!(
            "result vectors missing at {} ({e}) — regenerate with              scripts/gen_hassault_result_vectors.py",
            path.display()
        )
    });
    let vectors: Value = serde_json::from_str(&text).expect("result vectors are not valid JSON");
    let cases = vectors["verdicts"].as_array().expect("verdicts");
    assert!(!cases.is_empty(), "the fixture lost its verdict cases");

    for case in cases {
        let name = case["name"].as_str().unwrap_or("unnamed");
        let kills = case["kills"].as_i64().unwrap_or(0) as i32;
        let best = case["bestOther"].as_i64().unwrap_or(-1) as i32;
        let mut summary = Summary {
            kills,
            deaths: case["deaths"].as_i64().unwrap_or(0) as i32,
            // The native half of the predicate counts hits, not damage — see
            // `Summary::is_recordable` for why, and the generator for the
            // guarantee that the two never disagree on a case in this file.
            tally: MatchTally {
                hits: case["hits"].as_u64().unwrap_or(0) as u32,
                ..MatchTally::default()
            },
            opponents: case["opponents"].as_u64().unwrap_or(0) as usize,
            // Served, not derived — so unlike `hits` this term is the same
            // number on both sides by construction, and the generator needs no
            // care to keep the two predicates agreeing about it.
            objectives: case["objectives"].as_i64().unwrap_or(0) as i32,
            ..Summary::default()
        };
        summary.recordable = summary.is_recordable();
        summary.won = summary.recordable && kills >= best;
        summary.mvp = summary.recordable && kills > best;

        let want = &case["expect"];
        assert_eq!(
            summary.recordable,
            want["recordable"].as_bool().unwrap(),
            "{name}: recordable"
        );
        assert_eq!(summary.won, want["won"].as_bool().unwrap(), "{name}: won");
        assert_eq!(summary.mvp, want["mvp"].as_bool().unwrap(), "{name}: mvp");
        assert_eq!(
            summary.verdict(),
            want["verdict"].as_str().unwrap(),
            "{name}: verdict"
        );
    }
}

/// The recoil pattern's *application*, replayed from the shared fixture.
///
/// The offsets themselves are served and appear in the fixture verbatim, so
/// there is one copy of the numbers by construction. What can drift is what each
/// of the four consumers does with one — the server, the browser's camera, the
/// browser's range, and this client — and the mistake that matters is silent:
/// the table is **absolute** and a camera accumulates, so applying the absolute
/// walks the crosshair away by the running sum and reads as a badly-chosen
/// constant rather than as a bug.
#[test]
fn spray_application_matches_the_server_and_the_browser_client() {
    let vectors = vectors();
    let tol = f(&vectors, "tolerance", 1e-9);
    let table = vectors["weapons"].as_object().expect("served weapons");
    let cases = vectors["sprays"].as_array().expect("sprays");
    assert!(!cases.is_empty(), "the fixture lost its spray cases");

    for case in cases {
        let name = case["name"].as_str().unwrap_or("unnamed");
        let id = case["weapon"].as_str().expect("a weapon id");
        // Deserialized through the client's own `WeaponSpec`, not read out of
        // the JSON by hand — that is what makes this also a test of the
        // `camelCase` renames, whose failure mode is a silent zero.
        let weapon: WeaponSpec =
            serde_json::from_value(table[id].clone()).expect("a served weapon");

        let index = case["index"].as_u64().unwrap_or(0) as usize;
        let offset = weapon.spray_offset(index);
        let (yaw, pitch) = apply_spray(f(case, "yaw", 0.0), f(case, "pitch", 0.0), offset);
        let want = &case["expect"];
        let want_offset = want["offset"].as_array().expect("an offset");

        let close = |got: f32, expect: f64, what: &str| {
            assert!(
                (got - expect as f32).abs() <= tolerance(tol),
                "{name}: {what} was {got}, the other clients say {expect}"
            );
        };
        close(offset[0], want_offset[0].as_f64().unwrap(), "offset yaw");
        close(offset[1], want_offset[1].as_f64().unwrap(), "offset pitch");
        close(yaw, want["yaw"].as_f64().unwrap(), "aimed yaw");
        close(pitch, want["pitch"].as_f64().unwrap(), "aimed pitch");

        // And the direction built from those angles, so a port that applied the
        // offset to the *vector* instead of to the angles is caught rather than
        // agreeing on every intermediate number and still being wrong.
        let direction = aim_vector(yaw, pitch);
        let want_dir = want["direction"].as_array().expect("a direction");
        for i in 0..3 {
            close(direction[i], want_dir[i].as_f64().unwrap(), "direction");
        }

        let scoped = case["scoped"].as_i64().unwrap_or(0) as i32;
        close(
            weapon.residual_cone(scoped),
            want["cone"].as_f64().unwrap(),
            "residual cone",
        );
    }
}

/// The predicted throw, replayed from the shared fixture.
///
/// A fourth implementation of arithmetic the server owns, so it gets a seat at
/// the table like the shot geometry did. What it would look like if it drifted:
/// an aiming aid confidently pointing somewhere the grenade will not go, which
/// is worse than not drawing one at all.
///
/// **A looser tolerance than the rest of this file, and the fixture says so.**
/// The global 1e-9 is right for a single movement step and wrong for an
/// integrator run for two seconds, where the three ports' float widths diverge
/// steadily. Pinned tighter this goes flaky, and a flaky test gets deleted.
#[test]
fn throw_previews_match_the_server_and_the_browser_client() {
    let vectors = vectors();
    let worlds = &vectors["worlds"];
    let tol = f(&vectors, "throwTolerance", 1e-4);
    let seconds = f(&vectors, "throwPreviewSeconds", 2.0);
    let samples = vectors["throwArcSamples"].as_u64().unwrap_or(48) as usize;
    assert_eq!(
        samples,
        hassault_native::arc::ARC_SAMPLES,
        "this client samples the arc at a different rate than the fixture was built at"
    );
    assert!(
        (seconds - hassault_native::arc::ARC_PREVIEW_SECONDS).abs() < 1e-6,
        "this client looks a different distance ahead than the fixture was built for"
    );

    // The served constants, straight out of the fixture's own weapon-table
    // sibling — `/throw` has no table block of its own, so they come from the
    // one place a test may read them: the values the generator ran with.
    let physics = ThrowPhysics {
        gravity: 55.0,
        throw_speed: 68.0,
        lob_scale: 0.42,
        medium_scale: 0.72,
        throw_inherit: 0.75,
        throw_inherit_up: 1.65,
        throw_jump_forward: 0.55,
        throw_forward: 1.3,
        throw_drop: 0.35,
        rest_speed: 1.2,
        substep: 1.0 / 160.0,
        max_substeps: 64,
    };

    let cases = vectors["throws"].as_array().expect("throws");
    assert!(!cases.is_empty(), "the fixture lost its throw cases");
    for case in cases {
        let name = case["name"].as_str().unwrap_or("unnamed");
        let world = build_world(&worlds[case["world"].as_str().expect("world")]);
        let (yaw, pitch) = (f(case, "yaw", 0.0), f(case, "pitch", 0.0));
        let lob = b(case, "lob", false);
        let inherit = vec3(&case["inherit"]);

        let origin = arc::throw_origin(
            f(case, "x", 0.0),
            f(case, "y", 0.0),
            f(case, "eyeZ", 0.0),
            yaw,
            pitch,
            &physics,
        );
        let velocity = arc::throw_velocity(yaw, pitch, lob, inherit, &physics);
        let want = &case["expect"];
        let want_origin = vec3(&want["origin"]);
        let want_velocity = vec3(&want["velocity"]);
        for i in 0..3 {
            assert!(
                (origin[i] - want_origin[i]).abs() <= tol,
                "{name}: origin {origin:?}, the others say {want_origin:?}"
            );
            assert!(
                (velocity[i] - want_velocity[i]).abs() <= tol,
                "{name}: velocity {velocity:?}, the others say {want_velocity:?}"
            );
        }

        let got = arc::simulate_throw(&world, origin, velocity, &physics, seconds);
        assert_eq!(
            got.landed,
            b(want, "landed", false),
            "{name}: landed disagreed"
        );
        match want["contact"].as_array() {
            // Still in the air after the preview window. A real answer, not a
            // failure — a marker at the end of the window would claim it landed
            // there.
            None => assert!(
                got.contact.is_none(),
                "{name}: contacted at {:?}, the others say it was still flying",
                got.contact
            ),
            Some(_) => {
                let expect = vec3(&want["contact"]);
                let at = got
                    .contact
                    .unwrap_or_else(|| panic!("{name}: no contact, expected {expect:?}"));
                for i in 0..3 {
                    assert!(
                        (at[i] - expect[i]).abs() <= tol,
                        "{name}: contacted at {at:?}, the others say {expect:?}"
                    );
                }
            }
        }
    }
}

fn vec3(v: &Value) -> [f32; 3] {
    let a = v.as_array().expect("a three-component point");
    [
        a[0].as_f64().unwrap() as f32,
        a[1].as_f64().unwrap() as f32,
        a[2].as_f64().unwrap() as f32,
    ]
}

/// The flashbang's curve and countdown, replayed from the fixture the server
/// generated (`scripts/gen_hassault_flash_vectors.py`). The browser replays the
/// same file in `flashbang.test.ts`; a fourth seat at this table is how the
/// white on one client comes to clear before the other's.
#[test]
fn the_flash_curve_matches_the_server_and_the_browser_client() {
    use hassault_native::flashbang::{flash_alpha, FlashFields, FLASH_BLIND};
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../packages/core/src/modules/hassault/__tests__/flash-vectors.json");
    let text = std::fs::read_to_string(&path).expect("flash vectors missing");
    let vectors: Value = serde_json::from_str(&text).expect("flash vectors are not JSON");
    let tol = 1e-5_f32;
    assert_eq!(vectors["blind"].as_f64().unwrap() as f32, FLASH_BLIND);
    for case in vectors["alpha"].as_array().expect("alpha") {
        let g = |k: &str| case[k].as_f64().unwrap() as f32;
        let got = flash_alpha(g("peak"), g("hold"), g("fade"), g("fadeTotal"));
        assert!((got - g("alpha")).abs() < tol, "alpha {case}: got {got}");
    }
    for series in vectors["steps"].as_array().expect("steps") {
        let g = |k: &str| series[k].as_f64().unwrap() as f32;
        let mut state = FlashFields {
            peak: g("peak"),
            hold: g("hold"),
            fade: g("fade"),
            fade_total: g("fade"),
        };
        for (i, want) in series["series"].as_array().unwrap().iter().enumerate() {
            state = state.step(g("dt"));
            let w = |k: &str| want[k].as_f64().unwrap() as f32;
            // f32 against f64 accumulated over a few hundred steps.
            let loose = 1e-3_f32;
            assert!((state.hold - w("hold")).abs() < loose, "step {i}: hold");
            assert!((state.fade - w("fade")).abs() < loose, "step {i}: fade");
            assert!(
                (state.alpha() - w("alpha")).abs() < loose,
                "step {i}: alpha"
            );
        }
    }
}

/// The training range does the falloff arithmetic the server does in a match.
/// It used to guess the falloff start as a third of the range, which agreed with
/// the browser and with no weapon in the server's table.
#[test]
fn training_falloff_matches_the_server() {
    let vectors = vectors();
    let table = vectors["weapons"].as_object().expect("served weapons");
    let cases = vectors["falloffs"].as_array().expect("falloffs");
    assert!(!cases.is_empty(), "the fixture lost its falloff cases");

    for case in cases {
        let id = case["weapon"].as_str().expect("a weapon id");
        let weapon: WeaponSpec =
            serde_json::from_value(table[id].clone()).expect("a served weapon");
        assert!(
            weapon.falloff_start.is_some(),
            "{id}: `falloffStart` did not deserialize; check the rename"
        );
        let distance = f(case, "distance", 0.0);
        let got = damage_at(&weapon, distance, falloff_start(&weapon));
        let want = f(case, "expect", -1.0);
        assert!(
            (got - want).abs() < 1e-3,
            "{id} at {distance}: {got} != server {want}"
        );
    }
}

fn fixture(name: &str) -> Value {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../packages/core/src/modules/hassault/__tests__")
        .join(name);
    let text = std::fs::read_to_string(&path).unwrap_or_else(|_| panic!("{name} missing"));
    serde_json::from_str(&text).unwrap_or_else(|_| panic!("{name} is not JSON"))
}

fn spec_of(v: &Value) -> hassault_native::crosshair::Spec {
    use hassault_native::crosshair::{Color, Spec, Style};
    let f = |k: &str| v[k].as_f64().unwrap_or(f64::NAN);
    let rgb = v["rgb"].as_array().expect("rgb");
    // The fixture carries out-of-range bytes on purpose (300, -4, 89.6); a
    // `Spec` holds `u8`, so they arrive as the reference clamps them.
    let byte = |i: usize| (rgb[i].as_f64().unwrap() + 0.5).floor().clamp(0.0, 255.0) as u8;
    let color = v["color"].as_str().unwrap();
    Spec {
        style: Style::parse(v["style"].as_str().unwrap()).unwrap_or_default(),
        size: f("size"),
        gap: f("gap"),
        thickness: f("thickness"),
        outline: f("outline"),
        alpha: f("alpha"),
        dot: v["dot"].as_bool().unwrap(),
        t_style: v["tStyle"].as_bool().unwrap(),
        dynamic: v["dynamic"].as_bool().unwrap(),
        color: if color == "custom" {
            Color::Custom
        } else {
            Color::parse(color).unwrap_or(Color::White)
        },
        rgb: [byte(0), byte(1), byte(2)],
    }
}

fn assert_spec(got: hassault_native::crosshair::Spec, want: &Value, what: &str) {
    let tol = 1e-9;
    let w = spec_of(want);
    assert_eq!(got.style, w.style, "{what}: style");
    for (name, g, e) in [
        ("size", got.size, w.size),
        ("gap", got.gap, w.gap),
        ("thickness", got.thickness, w.thickness),
        ("outline", got.outline, w.outline),
        ("alpha", got.alpha, w.alpha),
    ] {
        assert!((g - e).abs() < tol, "{what}: {name} {g} != {e}");
    }
    assert_eq!(
        (got.dot, got.t_style, got.dynamic, got.color, got.rgb),
        (w.dot, w.t_style, w.dynamic, w.color, w.rgb),
        "{what}"
    );
}

/// The crosshair spec, its share code and its shapes, replayed from the fixture
/// the Python reference generated (`scripts/gen_hassault_crosshair_vectors.py`).
/// The browser replays the same file in `crosshair.test.ts`: this is what makes
/// one share code draw the same rectangles in both clients.
#[test]
fn the_crosshair_matches_the_reference_and_the_browser_client() {
    use hassault_native::crosshair::{self as xh, Geometry, Layer};
    let v = fixture("crosshair-vectors.json");
    let tol = 1e-9;
    assert_eq!(v["prefix"].as_str().unwrap(), xh::PREFIX);
    assert_eq!(v["version"].as_u64().unwrap() as u8, xh::VERSION);
    assert_eq!(v["lumaFloor"].as_i64().unwrap(), xh::LUMA_FLOOR);
    assert_eq!(v["outlineAlpha"].as_f64().unwrap(), xh::OUTLINE_ALPHA);
    assert_eq!(v["pipAlpha"].as_f64().unwrap(), xh::PIP_ALPHA);
    assert_eq!(v["conePxPerRad"].as_f64().unwrap(), xh::CONE_PX_PER_RAD);
    let styles: Vec<&str> = xh::Style::ALL.iter().map(|s| s.key()).collect();
    assert_eq!(v["styles"], serde_json::json!(styles));
    for (name, rgb) in v["namedColors"].as_object().unwrap() {
        let c = xh::Color::parse(name).expect("a named colour");
        assert_eq!(serde_json::json!(c.named_rgb().unwrap()), *rgb, "{name}");
    }
    assert_spec(xh::Spec::default(), &v["default"], "default");
    let presets: serde_json::Map<String, Value> = xh::PRESETS
        .iter()
        .map(|(n, c)| (n.to_lowercase(), Value::from(*c)))
        .collect();
    assert_eq!(v["presets"], Value::Object(presets));

    for c in v["crc8"].as_array().unwrap() {
        let bytes: Vec<u8> = c["bytes"]
            .as_array()
            .unwrap()
            .iter()
            .map(|b| b.as_u64().unwrap() as u8)
            .collect();
        assert_eq!(xh::crc8(&bytes) as u64, c["crc"].as_u64().unwrap());
    }
    for c in v["hudUnit"].as_array().unwrap() {
        let got = xh::hud_unit(
            c["height"].as_f64().unwrap(),
            c["hudScale"].as_f64().unwrap(),
        );
        assert_eq!(got, c["unit"].as_f64().unwrap(), "{c}");
    }
    for c in v["coneGap"].as_array().unwrap() {
        let got = xh::cone_gap_px(c["cone"].as_f64().unwrap(), c["unit"].as_f64().unwrap());
        assert!((got - c["px"].as_f64().unwrap()).abs() < tol, "{c}");
    }
    for c in v["encode"].as_array().unwrap() {
        let spec = spec_of(&c["spec"]);
        assert_spec(spec.normalized(), &c["normalized"], "normalize");
        assert_eq!(
            xh::encode(spec),
            c["code"].as_str().unwrap(),
            "{}",
            c["spec"]
        );
    }
    for c in v["decode"].as_array().unwrap() {
        let code = c["code"].as_str().unwrap();
        let got = xh::decode(code).unwrap_or_else(|e| panic!("{code}: {e:?}"));
        assert_spec(got, &c["spec"], code);
    }
    for c in v["rejects"].as_array().unwrap() {
        let code = c["code"].as_str().unwrap();
        let got = xh::decode(code).expect_err(code);
        assert_eq!(got.reason(), c["reason"].as_str().unwrap(), "{code}");
    }
    for c in v["rects"].as_array().unwrap() {
        let got = xh::crosshair_rects(
            spec_of(&c["spec"]),
            c["coneGap"].as_f64().unwrap(),
            c["unit"].as_f64().unwrap(),
        );
        let want = c["shapes"].as_array().unwrap();
        assert_eq!(got.len(), want.len(), "{}", c["spec"]);
        for (g, w) in got.iter().zip(want) {
            let n = |k: &str| w[k].as_f64().unwrap();
            let layer = match g.layer {
                Layer::Outline => "outline",
                Layer::Fill => "fill",
            };
            assert_eq!(layer, w["layer"].as_str().unwrap());
            assert!((g.alpha - n("alpha")).abs() < tol);
            match g.geometry {
                Geometry::Rect { x, y, w: rw, h } => {
                    assert_eq!(w["kind"], "rect");
                    for (got, k) in [(x, "x"), (y, "y"), (rw, "w"), (h, "h")] {
                        assert!((got - n(k)).abs() < tol, "{k}: {got} vs {}", n(k));
                    }
                }
                Geometry::Ring { r0, r1 } => {
                    assert_eq!(w["kind"], "ring");
                    assert!((r0 - n("r0")).abs() < tol && (r1 - n("r1")).abs() < tol);
                }
            }
        }
    }
    for c in v["fromSettings"].as_array().unwrap() {
        assert_spec(
            xh::Spec::from_settings(&c["bag"]),
            &c["spec"],
            "fromSettings",
        );
    }
    for c in v["toSettings"].as_array().unwrap() {
        let rows: serde_json::Map<String, Value> = spec_of(&c["spec"])
            .to_settings()
            .into_iter()
            .map(|(k, v)| (k.to_string(), v))
            .collect();
        let want = c["rows"].as_object().unwrap();
        assert_eq!(rows.len(), want.len(), "{}", c["spec"]);
        for (k, w) in want {
            let g = &rows[k];
            match (g.as_f64(), w.as_f64()) {
                (Some(a), Some(b)) => assert!((a - b).abs() < tol, "{k}"),
                _ => assert_eq!(g, w, "{k}"),
            }
        }
    }
}

/// The native client's reading of every `hassault.*` key it knows, against the
/// served schema (`scripts/gen_hassault_settings_vectors.py`): defaults, clamps,
/// snapped choices, enums and the old FOV row. The pane manifest is checked
/// against the same file by `settings-schema.test.ts`.
#[test]
fn the_settings_clamps_are_the_schemas() {
    use hassault_native::settings::Settings;
    use serde_json::json;
    let v = fixture("settings-vectors.json");
    let read = |bag: Value, key: &str| {
        Settings::from_values(&bag)
            .value_for(key)
            .unwrap_or_else(|| panic!("{key} has no native value"))
    };
    let same = |got: &Value, want: &Value, what: &str| match (got.as_f64(), want.as_f64()) {
        (Some(a), Some(b)) => assert!((a - b).abs() < 1e-6, "{what}: {a} != {b}"),
        _ => assert_eq!(got, want, "{what}"),
    };
    let mut checked = 0;
    for row in v["settings"].as_array().unwrap() {
        if !row["native"].as_bool().unwrap_or(false) {
            continue;
        }
        checked += 1;
        let key = row["key"].as_str().unwrap();
        let default = &row["default"];
        same(&read(json!({}), key), default, &format!("{key} default"));
        match row["type"].as_str().unwrap() {
            "number" => {
                let (lo, hi) = (row["min"].as_f64().unwrap(), row["max"].as_f64().unwrap());
                let (below, above) = match row["choices"].as_array() {
                    Some(c) => (c[0].clone(), c[c.len() - 1].clone()),
                    None => (json!(lo), json!(hi)),
                };
                same(
                    &read(json!({ key: lo - 1000.0 }), key),
                    &below,
                    &format!("{key} below"),
                );
                same(
                    &read(json!({ key: hi + 1000.0 }), key),
                    &above,
                    &format!("{key} above"),
                );
                if let Some(choices) = row["choices"].as_array() {
                    for c in choices {
                        same(&read(json!({ key: c }), key), c, &format!("{key} = {c}"));
                    }
                }
            }
            "boolean" => {
                let flipped = json!(!default.as_bool().unwrap());
                same(&read(json!({ key: flipped }), key), &flipped, key);
            }
            _ => {
                if let Some(values) = row["enum"].as_array() {
                    for e in values {
                        same(&read(json!({ key: e }), key), e, &format!("{key} = {e}"));
                    }
                    same(
                        &read(json!({ key: "no-such-value" }), key),
                        default,
                        &format!("{key} unknown"),
                    );
                }
                if row["hexColor"].as_bool().unwrap_or(false) {
                    same(
                        &read(json!({ key: "#ff8000" }), key),
                        &json!("#ff8000"),
                        key,
                    );
                }
            }
        }
        for alias in row["aliases"].as_array().into_iter().flatten() {
            let alias = alias.as_str().unwrap();
            same(&read(json!({ alias: 100 }), key), &json!(100), alias);
            same(
                &read(json!({ alias: 100, key: 80 }), key),
                &json!(80),
                alias,
            );
        }
    }
    assert!(checked > 30, "only {checked} native keys in the schema");
}

// ---------------------------------------------------------------------------
// Remote bodies: `interp-vectors.json`
// ---------------------------------------------------------------------------
//
// `rewinds` are the server's own `PositionHistory.rewind`: passing them means
// this client draws a body on the line the server judges a shot against.
// `extrapolations` and `interpClock` are the reference render clock in
// `scripts/gen_hassault_vectors.py`, which `net.ts` replays too.

use hassault_native::interp::{self as interp, InterpClock, SnapshotBuffer};
use hassault_native::protocol::PlayerRow;

fn interp_vectors() -> Value {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../packages/core/src/modules/hassault/__tests__/interp-vectors.json");
    let text = std::fs::read_to_string(&path)
        .unwrap_or_else(|e| panic!("interp vectors missing at {} ({e})", path.display()));
    serde_json::from_str(&text).expect("interp vectors are not valid JSON")
}

fn buffered(frames: &Value) -> SnapshotBuffer {
    let mut buffer = SnapshotBuffer::new();
    for frame in frames.as_array().unwrap() {
        let t = frame["t"].as_f64().unwrap();
        let players = frame["positions"]
            .as_object()
            .unwrap()
            .iter()
            .map(|(id, at)| PlayerRow {
                id: id.clone(),
                x: at[0].as_f64().unwrap() as f32,
                y: at[1].as_f64().unwrap() as f32,
                z: at[2].as_f64().unwrap() as f32,
                alive: true,
                ..Default::default()
            })
            .collect();
        // Arrival time is irrelevant: these replay `sample_at`, not the clock.
        buffer.push(t, players, t);
    }
    buffer
}

fn assert_positions(buffer: &SnapshotBuffer, queries: &Value, tol: f64) {
    for q in queries.as_array().unwrap() {
        let t = q["t"].as_f64().unwrap();
        let got = buffer.sample_at(t, "nobody");
        for (id, want) in q["expect"].as_object().unwrap() {
            let row = got
                .iter()
                .find(|r| &r.id == id)
                .unwrap_or_else(|| panic!("t={t}: {id} missing"));
            for (axis, v) in [row.x, row.y, row.z].into_iter().enumerate() {
                let w = want[axis].as_f64().unwrap();
                assert!(
                    (f64::from(v) - w).abs() < tol,
                    "t={t} {id} axis {axis}: {v} vs {w}"
                );
            }
        }
    }
}

#[test]
fn the_render_clock_runs_on_the_shared_constants() {
    let v = interp_vectors();
    let c = &v["interp"];
    for (key, ours) in [
        ("tickMs", interp::TICK_MS),
        ("minDelayMs", interp::MIN_DELAY_MS),
        ("maxDelayMs", interp::MAX_DELAY_MS),
        ("jitterGain", interp::JITTER_GAIN),
        ("windowMs", interp::WINDOW_MS),
        ("easeUp", interp::EASE_UP),
        ("easeDown", interp::EASE_DOWN),
        ("snapMs", interp::SNAP_MS),
        ("warmupMs", interp::WARMUP_MS),
        ("extrapolateMs", interp::EXTRAPOLATE_MS),
        ("extrapolateMaxSpeed", interp::EXTRAPOLATE_MAX_SPEED),
    ] {
        assert_eq!(c[key].as_f64(), Some(ours), "{key}");
    }
    assert_eq!(
        c.as_object().unwrap().len(),
        11,
        "a constant this port does not pin"
    );
}

#[test]
fn bodies_are_drawn_on_the_servers_rewind_curve() {
    let v = interp_vectors();
    let tol = v["positionTolerance"].as_f64().unwrap();
    let buffer = buffered(&v["rewinds"]["frames"]);
    assert_positions(&buffer, &v["rewinds"]["queries"], tol);
}

#[test]
fn a_starved_body_is_extrapolated_like_the_reference() {
    let v = interp_vectors();
    let tol = v["positionTolerance"].as_f64().unwrap();
    let buffer = buffered(&v["extrapolations"]["frames"]);
    assert_positions(&buffer, &v["extrapolations"]["queries"], tol);
}

#[test]
fn the_render_clock_matches_the_reference() {
    let v = interp_vectors();
    let tol = v["clockTolerance"].as_f64().unwrap();
    for case in v["interpClock"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let probes = case["probes"].as_array().unwrap();
        let mut clock = InterpClock::default();
        let mut next = 0;
        for (i, push) in case["pushes"].as_array().unwrap().iter().enumerate() {
            clock.push(push[0].as_f64().unwrap(), push[1].as_f64().unwrap());
            while next < probes.len() && probes[next]["after"].as_u64() == Some(i as u64) {
                let p = &probes[next];
                next += 1;
                let at = p["at"].as_f64().unwrap();
                let rt = clock.render_time(at).unwrap();
                let d = clock.delay(at).unwrap();
                let (want_rt, want_d) = (
                    p["renderTime"].as_f64().unwrap(),
                    p["delay"].as_f64().unwrap(),
                );
                assert!(
                    (rt - want_rt).abs() < tol,
                    "{name} @ {at}: render {rt} vs {want_rt}"
                );
                assert!(
                    (d - want_d).abs() < tol,
                    "{name} @ {at}: delay {d} vs {want_d}"
                );
            }
        }
        assert_eq!(next, probes.len(), "{name}: probes not reached");
    }
}
