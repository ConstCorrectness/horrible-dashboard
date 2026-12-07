//! The game's sound, synthesized from nothing — the Rust half of `audio.ts`.
//!
//! There are no audio files here and there will not be. AssaultCube's sounds are
//! copyright, the same restriction that keeps its maps and textures out of this
//! repo, so every noise is generated: a footstep is a filtered noise burst with
//! an envelope, a shot is a louder one with a thump under it.
//!
//! That constraint suits the mechanic. What the server sends is a **bearing and
//! a loudness** (`backend/modules/hassault/noise.py`) — never a position, because
//! broadcasting footstep positions and letting clients decide what is audible is
//! a wall hack made of sound. A bearing and a loudness is exactly pan and gain,
//! so there is nothing to look up and nothing to load: the first footstep of a
//! match is as instant as the last.
//!
//! ### How it reaches the speakers
//!
//! One cpal output stream, and **the audio thread owns every voice**. The game
//! thread never touches them: it sends a `Voice` down an `mpsc` channel, and the
//! callback drains the channel before mixing. A `Mutex<Vec<Voice>>` would have
//! been shorter and is the classic way to get an audible glitch — the audio
//! callback runs on a real-time thread, and blocking it on a lock the game thread
//! holds is a dropout, not a delay.
//!
//! Everything is mixed by hand because there is nothing to mix *with*: no graph,
//! no nodes, just a band-passed noise burst and an optional sine body summed into
//! the output buffer. Roughly what WebAudio is doing for the browser client, at
//! the scale this game needs (twelve simultaneous voices).

use std::sync::mpsc::{Receiver, SyncSender, TrySendError};

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};

use crate::api::WeaponSpec;
use crate::protocol::NoiseEvent;

/// A noise that would be inaudible is not worth a voice. The browser's floor.
const MIN_GAIN: f32 = 0.02;

/// Voices allowed to overlap.
///
/// A firefight between eight players can produce a lot of noise in one 50 ms
/// tick. Past this the newest are dropped, which is also roughly what ears do.
const MAX_VOICES: usize = 12;

/// How many voices can be queued between two audio callbacks.
///
/// Bounded on purpose: `try_send` on a full channel **drops the sound** rather
/// than blocking the game thread. A frame loop that waits on the audio thread is
/// a frame loop with the audio thread's scheduling jitter in it.
const QUEUE: usize = 64;

/// Acoustic environmental zones for spatial reverberation modeling.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum AcousticZone {
    #[default]
    OpenAir,
    SandstoneCorridor,
    StoneTunnels,
    IndoorEnclosure,
    WarehouseMetal,
}

impl AcousticZone {
    pub fn decay_mult(&self) -> f32 {
        match self {
            Self::OpenAir => 0.85,
            Self::SandstoneCorridor => 1.15,
            Self::StoneTunnels => 1.85,
            Self::IndoorEnclosure => 0.95,
            Self::WarehouseMetal => 1.50,
        }
    }

    pub fn apply(&self, timbre: &mut Timbre) {
        timbre.decay *= self.decay_mult();
    }
}

/// One kind of sound. The browser's `Timbre`, field for field.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Timbre {
    /// Centre of the band-pass, in Hz. Low is a thump, high is a snap.
    pub frequency: f32,
    /// How wide the band is. A narrow band rings, a wide one hisses.
    pub q: f32,
    /// Seconds of decay.
    pub decay: f32,
    /// Relative loudness, before distance falloff.
    pub gain: f32,
    /// A short sine thump under the noise, in Hz — 0 for none.
    pub body: f32,
    /// The starting pitch of a **sub-bass transient**, in Hz — 0 for none.
    ///
    /// Distinct from `body`, and the distinction is the whole of the punch. The
    /// body is a tone that lasts as long as the sound does and gives it weight;
    /// this is a fast downward sweep that is over in about 60 ms and gives it an
    /// *impact*. A gunshot with weight and no impact sounds like a door closing.
    ///
    /// **This field has no counterpart in the browser's `Timbre`.** Everything
    /// else here is that struct field for field; this one is a deliberate
    /// divergence, recorded in `docs/architecture/hassault-two-clients.mdx`. It
    /// changes nothing either client acts on — see `weapon_voice` on why a
    /// voice can drift where a number cannot.
    pub thump: f32,
}

/// One timbre per noise kind, mirroring `audio.ts`.
///
/// Chosen so the *kind* is identifiable without looking: a footstep is short and
/// mid-band, a landing has a low thump under it, death is the longest sound in
/// the game. Telling a reload from a footstep behind you is real information, so
/// they are deliberately far apart.
pub fn timbre(kind: &str) -> Timbre {
    match kind {
        "land" => Timbre {
            frequency: 380.0,
            q: 0.9,
            decay: 0.22,
            gain: 0.85,
            body: 62.0,
            thump: 55.0,
        },
        "jump" => Timbre {
            frequency: 900.0,
            q: 1.6,
            decay: 0.09,
            gain: 0.35,
            body: 0.0,
            thump: 0.0,
        },
        "shot" => Timbre {
            frequency: 1500.0,
            q: 0.7,
            decay: 0.3,
            gain: 1.0,
            body: 78.0,
            thump: 105.0,
        },
        // A kill you made. **A chord, not a ping**, and that is what separates
        // it from `pickup`: a narrow ring high up with a falling tone under it.
        // A bare sine at any pitch is already the vocabulary of "an item left
        // the map", and the two events are far too different to sound similar.
        //
        // Purely local — the server never sends this, and nobody else can hear
        // it. It is a confirmation to one player, so unlike every other timbre
        // here it carries no positional information at all.
        "kill" => Timbre {
            frequency: 3100.0,
            q: 6.5,
            decay: 0.26,
            gain: 0.6,
            // The `body` oscillator sweeps *down* over the decay, so this is a
            // falling fifth under the ring rather than a second static tone.
            body: 520.0,
            thump: 0.0,
        },
        "reload" => Timbre {
            frequency: 2400.0,
            q: 3.4,
            decay: 0.14,
            gain: 0.4,
            body: 0.0,
            thump: 0.0,
        },
        // An item leaving the map. Bright, short and unmistakably not a gun: the
        // sound has to be legible as "somebody took the armour" from across a
        // room, where a dull one would be mistaken for a footstep. The browser's
        // `pickup`, to the digit.
        "pickup" => Timbre {
            frequency: 1650.0,
            q: 5.5,
            decay: 0.16,
            gain: 0.45,
            body: 0.0,
            thump: 0.0,
        },
        // Breaking the surface. Low Q so the burst stays broadband — a splash is
        // noise, and a narrow filter turns it into a bell.
        "splash" => Timbre {
            frequency: 900.0,
            q: 0.6,
            decay: 0.34,
            gain: 0.75,
            body: 40.0,
            thump: 0.0,
        },
        "hurt" => Timbre {
            frequency: 300.0,
            q: 2.2,
            decay: 0.3,
            gain: 0.7,
            body: 120.0,
            thump: 0.0,
        },
        "die" => Timbre {
            frequency: 220.0,
            q: 1.4,
            decay: 0.6,
            gain: 0.9,
            body: 55.0,
            thump: 48.0,
        },
        // A grenade leaving the hand: a short soft rush, quieter than a footstep
        // so it is a cue for the thrower rather than an announcement to the room.
        "throw" => Timbre {
            frequency: 1100.0,
            q: 1.2,
            decay: 0.12,
            gain: 0.3,
            body: 0.0,
            thump: 0.0,
        },
        // The four detonations, and they have to be tellable apart with your
        // back turned — which is most of what a grenade is: information.
        //
        // **Low and long is an explosion; high and short is a bang.** The HE
        // gets the longest decay and the most body in the room, the flash is a
        // crack with no weight behind it, the smoke is a hiss, and fire is a low
        // roar. Without these rows every detonation fell through to the footstep
        // fallback below and an HE going off at your feet sounded like somebody
        // walking past.
        "explosion" => Timbre {
            frequency: 90.0,
            q: 0.5,
            decay: 0.9,
            gain: 1.0,
            body: 150.0,
            thump: 70.0,
        },
        "nade_flash" => Timbre {
            frequency: 2600.0,
            q: 0.6,
            decay: 0.35,
            gain: 1.0,
            body: 30.0,
            thump: 0.0,
        },
        "nade_smoke" => Timbre {
            frequency: 4200.0,
            q: 0.35,
            decay: 0.85,
            gain: 0.5,
            body: 0.0,
            thump: 0.0,
        },
        "nade_fire" => Timbre {
            frequency: 210.0,
            q: 0.45,
            decay: 1.1,
            gain: 0.7,
            body: 70.0,
            thump: 60.0,
        },
        // Radio comms push-to-talk mic key and release chirps
        "radio_on" => Timbre {
            frequency: 1850.0,
            q: 5.5,
            decay: 0.08,
            gain: 0.55,
            body: 880.0,
            thump: 0.0,
        },
        "radio_off" => Timbre {
            frequency: 1420.0,
            q: 4.5,
            decay: 0.06,
            gain: 0.45,
            body: 620.0,
            thump: 0.0,
        },
        // Shattering glass impact and crystalline fracture cascade
        "glass_shatter" => Timbre {
            frequency: 5400.0,
            q: 3.5,
            decay: 0.48,
            gain: 0.95,
            body: 220.0,
            thump: 0.0,
        },
        // Knife slash / deploy air whoosh
        "knife_slash" => Timbre {
            frequency: 2800.0,
            q: 2.5,
            decay: 0.11,
            gain: 0.5,
            body: 0.0,
            thump: 0.0,
        },
        // High-pitch electronic C4 detonator countdown chirp
        "bomb_beep" => Timbre {
            frequency: 1850.0,
            q: 8.0,
            decay: 0.08,
            gain: 0.65,
            body: 350.0,
            thump: 0.0,
        },
        // Ventilation duct hollow sheet-metal reverberation (hd_assault rooftop crawlway)
        "step_duct" => Timbre {
            frequency: 1850.0,
            q: 6.5,
            decay: 0.22,
            gain: 0.65,
            body: 320.0,
            thump: 0.0,
        },
        // Structural steel plates, catwalks, & missile silo hatches (hd_facility, hd_junkflea)
        "step_metal" => Timbre {
            frequency: 1450.0,
            q: 3.5,
            decay: 0.14,
            gain: 0.55,
            body: 240.0,
            thump: 0.0,
        },
        // Polished marble & ceramic tile (hd_bank, hd_facility lab floor)
        "step_marble" | "step_tile" => Timbre {
            frequency: 1100.0,
            q: 2.2,
            decay: 0.08,
            gain: 0.50,
            body: 120.0,
            thump: 0.0,
        },
        // Asphalt pavement & urban concrete (hd_assault, streets)
        "step_asphalt" | "step_concrete" => Timbre {
            frequency: 680.0,
            q: 1.3,
            decay: 0.11,
            gain: 0.48,
            body: 75.0,
            thump: 0.0,
        },
        // Scrap yard gravel & subterranean dirt trenches (hd_junkflea)
        "step_gravel" | "step_dirt" => Timbre {
            frequency: 520.0,
            q: 0.8,
            decay: 0.13,
            gain: 0.50,
            body: 40.0,
            thump: 0.0,
        },
        // Sandstone pavers & sun-bleached desert dust (hd_dust2)
        "step_sand" | "step_sandstone" => Timbre {
            frequency: 720.0,
            q: 1.1,
            decay: 0.12,
            gain: 0.52,
            body: 65.0,
            thump: 0.0,
        },
        "step_wood" => Timbre {
            frequency: 540.0,
            q: 2.0,
            decay: 0.13,
            gain: 0.52,
            body: 145.0,
            thump: 0.0,
        },
        "reload_magout" => Timbre {
            frequency: 1950.0,
            q: 3.8,
            decay: 0.12,
            gain: 0.45,
            body: 320.0,
            thump: 0.0,
        },
        "reload_magin" => Timbre {
            frequency: 1650.0,
            q: 3.2,
            decay: 0.14,
            gain: 0.50,
            body: 210.0,
            thump: 0.0,
        },
        "reload_bolt" => Timbre {
            frequency: 2650.0,
            q: 4.0,
            decay: 0.13,
            gain: 0.52,
            body: 380.0,
            thump: 0.0,
        },
        // Flashbang high-frequency acoustic tinnitus ringing
        "tinnitus" => Timbre {
            frequency: 4100.0,
            q: 12.0,
            decay: 2.8,
            gain: 0.70,
            body: 3850.0,
            thump: 0.0,
        },
        // Armored helmet headshot metallic ping ("dink") vs unhelmeted flesh crunch
        "helmet_dink" => Timbre {
            frequency: 3200.0,
            q: 7.5,
            decay: 0.16,
            gain: 0.95,
            body: 1400.0,
            thump: 0.0,
        },
        "flesh_headshot" => Timbre {
            frequency: 1900.0,
            q: 2.2,
            decay: 0.22,
            gain: 0.85,
            body: 95.0,
            thump: 45.0,
        },
        "impact_wallbang" => Timbre {
            frequency: 280.0,
            q: 2.0,
            decay: 0.18,
            gain: 0.85,
            body: 80.0,
            thump: 65.0,
        },
        // `step`, and the fallback for a kind this build does not know: a noise
        // the server invented later must still be *audible*, because the whole
        // mechanic is hearing that something happened.
        _ => Timbre {
            frequency: 620.0,
            q: 1.1,
            decay: 0.1,
            gain: 0.5,
            body: 90.0,
            thump: 0.0,
        },
    }
}

/// Sample rate of the embedded `.wav` sound effects (`tools/hassault_generate_sounds.py`).
const WAV_SAMPLE_RATE: f32 = 24_000.0;

macro_rules! include_wav {
    ($name:literal) => {
        (
            $name,
            include_bytes!(concat!(
                "../../web/public/sounds/hassault/",
                $name,
                ".wav"
            )) as &'static [u8],
        )
    };
}

const EMBEDDED_WAVS: [(&str, &[u8]); 26] = [
    include_wav!("step_concrete_1"),
    include_wav!("step_concrete_2"),
    include_wav!("step_metal_1"),
    include_wav!("step_metal_2"),
    include_wav!("step_wood_1"),
    include_wav!("step_wood_2"),
    include_wav!("step_sand_1"),
    include_wav!("step_sand_2"),
    include_wav!("step_tile_1"),
    include_wav!("step_tile_2"),
    include_wav!("land"),
    include_wav!("jump"),
    include_wav!("reload_magout"),
    include_wav!("reload_magin"),
    include_wav!("reload_bolt"),
    include_wav!("reload"),
    include_wav!("callout_spotted"),
    include_wav!("callout_watch"),
    include_wav!("callout_danger"),
    include_wav!("callout_utility"),
    include_wav!("callout_reloading"),
    include_wav!("callout_fire_in_the_hole"),
    include_wav!("callout_flashbang"),
    include_wav!("callout_smoke_out"),
    include_wav!("callout_bomb_planted"),
    include_wav!("callout_bomb_defused"),
];

fn decode_pcm16_wav(bytes: &[u8]) -> Vec<f32> {
    if bytes.len() <= 44 || &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WAVE" {
        return Vec::new();
    }
    bytes[44..]
        .chunks_exact(2)
        .map(|c| i16::from_le_bytes([c[0], c[1]]) as f32 / 32768.0)
        .collect()
}

fn wav_bank() -> &'static std::collections::HashMap<&'static str, Vec<f32>> {
    static BANK: std::sync::OnceLock<std::collections::HashMap<&'static str, Vec<f32>>> =
        std::sync::OnceLock::new();
    BANK.get_or_init(|| {
        EMBEDDED_WAVS
            .iter()
            .map(|&(name, bytes)| (name, decode_pcm16_wav(bytes)))
            .collect()
    })
}

static STEP_PARITY: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

/// Resolve a noise `kind` to its embedded `.wav` sample buffer, alternating `_1`/`_2`
/// variants on footstep surfaces so consecutive strides never sound identical.
pub fn wav_samples_for_kind(kind: &str) -> Option<&'static [f32]> {
    let bank = wav_bank();
    let alt = || -> usize {
        STEP_PARITY.fetch_add(1, std::sync::atomic::Ordering::Relaxed) & 1
    };
    let key: &str = match kind {
        "step" | "step_concrete" | "step_asphalt" => {
            if alt() == 0 {
                "step_concrete_1"
            } else {
                "step_concrete_2"
            }
        }
        "step_metal" | "step_duct" => {
            if alt() == 0 {
                "step_metal_1"
            } else {
                "step_metal_2"
            }
        }
        "step_wood" => {
            if alt() == 0 {
                "step_wood_1"
            } else {
                "step_wood_2"
            }
        }
        "step_sand" | "step_sandstone" | "step_gravel" | "step_dirt" => {
            if alt() == 0 {
                "step_sand_1"
            } else {
                "step_sand_2"
            }
        }
        "step_tile" | "step_marble" => {
            if alt() == 0 {
                "step_tile_1"
            } else {
                "step_tile_2"
            }
        }
        "ping_spotted" => "callout_spotted",
        "ping_watch" => "callout_watch",
        "ping_danger" => "callout_danger",
        "ping_utility" => "callout_utility",
        other => other,
    };
    bank.get(key).map(|v| v.as_slice()).filter(|s| !s.is_empty())
}

/// Map- and elevation-aware footstep surface selector matching `footstepKindForMap` in `audio.ts`.
pub fn footstep_kind_for_map(map_name: &str, _x: f32, y: f32, z: f32) -> &'static str {
    let m = map_name.to_ascii_lowercase();
    if m.contains("dust2") || m.contains("mirage") {
        if z > 4.5 {
            "step_wood"
        } else {
            "step_sand"
        }
    } else if m.contains("bank") || m.contains("office") {
        if z > 3.8 {
            "step_metal"
        } else {
            "step_tile"
        }
    } else if m.contains("nuke") || m.contains("facility") || m.contains("warehouse") {
        if z > 2.5 || z < -1.5 {
            "step_metal"
        } else {
            "step_concrete"
        }
    } else if m.contains("junkflea") {
        if z >= 3.5 {
            "step_metal"
        } else if z < -0.5 {
            "step_sand"
        } else {
            "step_concrete"
        }
    } else if m.contains("assault") {
        if z >= 8.8 {
            "step_duct"
        } else if z >= 4.0 {
            "step_metal"
        } else {
            "step_concrete"
        }
    } else if m.contains("inferno") || m.contains("italy") {
        if y > 80.0 && z > 2.0 {
            "step_wood"
        } else {
            "step_concrete"
        }
    } else {
        "step_concrete"
    }
}

/// A weapon's own voice, **derived from its balance numbers** rather than given a
/// table of its own.
///
/// The same reasoning as `shot_loudness` scaling with damage: tie the sound to
/// numbers the weapon already has and a balance change cannot leave the audio
/// describing the previous version of the gun. A weapon added to `weapons.py`
/// then arrives with a voice and no client release.
///
/// - **`rpm` picks the pitch** — a fast, small weapon cracks and a slow, heavy
///   one booms, which is the cue that separates a rifle from a sniper at range.
/// - **`pellets` widens the band** — more than one is a shotgun, and a wide band
///   is a blast rather than a bang.
/// - **`damage` sets the body and the decay** — weight, and how long it hangs.
///
/// This is deliberately the same arithmetic as `audio.ts`'s `weaponVoice`, and
/// deliberately duplicated rather than served: unlike `interval` or `zoomLevels`,
/// nothing here is a number the client *acts* on. A drift makes a gun sound
/// wrong, it does not make a shot land somewhere else.
pub fn weapon_voice(weapon: Option<&WeaponSpec>) -> Timbre {
    let Some(weapon) = weapon else {
        return timbre("shot");
    };
    // The knife, told apart exactly as `shot_loudness` tells it. A swing has to
    // *not* sound like a gun: being able to hear that somebody is carrying a
    // knife is the reason its silence is worth anything.
    if weapon.kickback <= 0.0 && weapon.range <= 6.0 {
        return Timbre {
            frequency: 2600.0,
            q: 2.2,
            decay: 0.12,
            gain: 0.45,
            body: 0.0,
            thump: 0.0,
        };
    }
    if weapon.suppressed {
        return Timbre {
            frequency: 2150.0,
            q: 3.6,
            decay: 0.09,
            gain: 0.58,
            body: 125.0,
            thump: 38.0,
        };
    }
    let fast = (weapon.rpm / 700.0).min(1.0);
    let heft = (weapon.damage / 90.0).min(1.0);
    Timbre {
        frequency: 900.0 + fast * 1100.0,
        q: if weapon.pellets > 1 { 0.35 } else { 0.75 },
        decay: 0.16 + heft * 0.2,
        gain: 1.0,
        body: 95.0 - heft * 42.0,
        thump: 120.0 - heft * 45.0,
    }
}

/// How long a sub-bass transient lasts, and how far it sweeps down.
///
/// Short and steep, because that is the difference between an impact and a
/// drone: 45 ms of decay is over before the noise burst is, so the thump is felt
/// at the *start* of the sound and then gets out of the way of it.
///
/// The sweep is the other half. A fixed low sine is a hum; a pitch that falls
/// away underneath the crack is what the ear reads as something large having
/// happened. `SUB_FLOOR` is where it lands, as a fraction of where it started.
const SUB_DECAY: f32 = 0.045;
const SUB_FLOOR: f32 = 0.42;

/// How loud the transient is against the rest of the voice.
///
/// **Deliberately under half.** The mixer clips rather than limiting — see
/// `GameAudio::open`, which explains why a limiter would be worse — so every
/// layer added here is spent out of the same headroom, and a sub loud enough to
/// be impressive on its own is a shot that clips into a click whenever two
/// people fire at once.
const SUB_GAIN: f32 = 0.45;

/// One sound being played, owned by the audio thread from the moment it is sent.
struct Voice {
    timbre: Timbre,
    gain: f32,
    /// Constant-power stereo gains, precomputed on the game thread so the audio
    /// callback runs no trigonometry per voice.
    left: f32,
    right: f32,
    /// Seconds elapsed.
    t: f32,
    /// Chamberlin state-variable filter state.
    low: f32,
    band: f32,
    /// The body oscillator's phase.
    phase: f32,
    /// The sub-bass transient's phase. **Its own**, not shared with the body:
    /// the two run at different frequencies, and one accumulator driven by two
    /// rates produces a phase that means neither of them — which is audible as a
    /// warble rather than as a thump.
    sub_phase: f32,
    rng: u32,
    /// Mixed round the flashbang's muffle. Only the ring itself: a filter that
    /// muffled the tinnitus would muffle the one sound a flash adds.
    dry: bool,
    /// Optional embedded `.wav` sample slice (24 kHz mono) for footsteps, reloads, and callouts.
    wav_samples: Option<&'static [f32]>,
}

impl Voice {
    /// One sample, as `(left, right)`.
    fn sample(&mut self, dt: f32) -> (f32, f32) {
        self.t += dt;
        if let Some(samples) = self.wav_samples {
            let pos = self.t * WAV_SAMPLE_RATE;
            let idx = pos as usize;
            if idx >= samples.len() {
                return (0.0, 0.0);
            }
            let frac = pos - idx as f32;
            let s0 = samples[idx];
            let s1 = samples.get(idx + 1).copied().unwrap_or(0.0);
            let out = (s0 + (s1 - s0) * frac) * self.gain;
            return (out * self.left, out * self.right);
        }
        // A 4 ms linear attack into an exponential decay — the browser's
        // envelope, which is what stops every sound starting with a click.
        let env = if self.t < 0.004 {
            self.t / 0.004
        } else {
            let k = (self.t - 0.004) / self.timbre.decay.max(1e-4);
            (-6.0 * k).exp()
        };

        // White noise through a band-pass. The filter is two integrators
        // (Chamberlin's SVF) rather than a biquad: same shape, and its
        // coefficients are `sin` and a reciprocal rather than a design step.
        self.rng ^= self.rng << 13;
        self.rng ^= self.rng >> 17;
        self.rng ^= self.rng << 5;
        let white = (self.rng >> 8) as f32 / (1u32 << 23) as f32 - 1.0;
        // The SVF's two coefficients, and **its stability condition is a
        // relationship between them**, not a bound on each: it holds while
        // `f < 2 - q`, so a bright centre frequency and a wide band are only
        // unstable *together*. Clamping them independently is what the first
        // version did, and the failure is not a quiet distortion — it is
        // full-scale noise, at the exact moment a shotgun goes off.
        let q = (1.0 / self.timbre.q.max(0.05)).min(1.5);
        let f = (2.0 * std::f32::consts::PI * self.timbre.frequency * dt)
            .sin()
            .min((2.0 - q) * 0.9);
        self.low += f * self.band;
        let high = white - self.low - q * self.band;
        self.band += f * high;
        let mut out = self.band * env * self.gain;

        if self.timbre.body > 0.0 {
            // A sine thump under the noise, dropping in pitch. What makes a
            // landing feel like weight arriving rather than a hiss.
            let hz = self.timbre.body * (1.0 - 0.4 * (self.t / self.timbre.decay).min(1.0));
            self.phase += hz * dt;
            if self.phase > 1.0 {
                self.phase -= 1.0;
            }
            out += (self.phase * std::f32::consts::TAU).sin() * env * self.gain * 0.7;
        }

        // The punch. A sine an octave or so under the body, sweeping down and
        // gone in about 45 ms — see `SUB_DECAY`. It has an envelope of its own
        // rather than riding `env`, which is what keeps it a transient on a
        // long sound: a sniper's 0.36 s tail would otherwise carry the sub the
        // whole way and turn a gunshot into a note.
        if self.timbre.thump > 0.0 {
            let sub_env = (-self.t / SUB_DECAY).exp();
            let hz = self.timbre.thump
                * (SUB_FLOOR + (1.0 - SUB_FLOOR) * (-self.t / (SUB_DECAY * 0.7)).exp());
            self.sub_phase += hz * dt;
            if self.sub_phase > 1.0 {
                self.sub_phase -= 1.0;
            }
            out += (self.sub_phase * std::f32::consts::TAU).sin() * sub_env * self.gain * SUB_GAIN;
        }
        (out * self.left, out * self.right)
    }

    fn done(&self) -> bool {
        if let Some(samples) = self.wav_samples {
            (self.t * WAV_SAMPLE_RATE) as usize >= samples.len()
        } else {
            self.t > self.timbre.decay + 0.05
        }
    }
}

/// The game's handle on the audio device.
pub struct GameAudio {
    tx: SyncSender<Voice>,
    volume: f32,
    /// The world's low-pass cutoff in Hz, as `f32` bits — written by the game
    /// thread (`set_muffle`), read once per buffer by the audio thread.
    muffle: std::sync::Arc<std::sync::atomic::AtomicU32>,
    /// Kept alive: dropping a cpal stream stops it. It is deliberately not sent
    /// anywhere — cpal's `Stream` is not `Send` on every platform, which is why
    /// the voices travel and the stream does not.
    _stream: cpal::Stream,
}

impl GameAudio {
    /// Open the default output device.
    ///
    /// `None` when there is no device or it refuses a config — a machine with no
    /// sound card, a headless CI box, a Linux session with no audio server. The
    /// caller plays on without sound rather than failing to start: this client
    /// is a *game*, and refusing to run because a speaker is missing would be the
    /// wrong trade.
    pub fn open() -> Option<GameAudio> {
        let device = cpal::default_host().default_output_device()?;
        let config = device.default_output_config().ok()?;
        let sample_rate = config.sample_rate() as f32;
        let channels = config.channels() as usize;
        let dt = 1.0 / sample_rate;

        let (tx, rx): (SyncSender<Voice>, Receiver<Voice>) = std::sync::mpsc::sync_channel(QUEUE);
        let mut voices: Vec<Voice> = Vec::with_capacity(MAX_VOICES);
        let muffle = std::sync::Arc::new(std::sync::atomic::AtomicU32::new(
            crate::flashbang::FLASH_OPEN_HZ.to_bits(),
        ));
        let muffle_in = muffle.clone();
        // The muffle's state: a one-pole low-pass per channel. One pole rather
        // than the browser's biquad — same cutoff, gentler slope, and no
        // coefficient design on the audio thread.
        let (mut lp_l, mut lp_r) = (0.0f32, 0.0f32);

        let stream = device
            .build_output_stream(
                config.config(),
                move |out: &mut [f32], _: &cpal::OutputCallbackInfo| {
                    // Drained here, not inside the sample loop: every voice this
                    // buffer will play is admitted once, up front.
                    while let Ok(voice) = rx.try_recv() {
                        if voices.len() < MAX_VOICES {
                            voices.push(voice);
                        }
                    }
                    let cutoff = f32::from_bits(muffle_in.load(std::sync::atomic::Ordering::Relaxed));
                    let open = cutoff >= crate::flashbang::FLASH_OPEN_HZ * 0.98;
                    let k = 1.0 - (-std::f32::consts::TAU * cutoff * dt).exp();
                    for frame in out.chunks_mut(channels) {
                        let (mut l, mut r) = (0.0f32, 0.0f32);
                        let (mut dl, mut dr) = (0.0f32, 0.0f32);
                        for voice in voices.iter_mut() {
                            let (vl, vr) = voice.sample(dt);
                            if voice.dry {
                                dl += vl;
                                dr += vr;
                            } else {
                                l += vl;
                                r += vr;
                            }
                        }
                        // Always run, so switching the muffle in or out does
                        // not step the filter state; bypassed when open.
                        lp_l += k * (l - lp_l);
                        lp_r += k * (r - lp_r);
                        if !open {
                            l = lp_l;
                            r = lp_r;
                        }
                        let (l, r) = (l + dl, r + dr);
                        // Clipped rather than normalised: a limiter that ducked
                        // the whole mix when a grenade went off would make every
                        // other cue quieter exactly when they matter most.
                        let (l, r) = (l.clamp(-1.0, 1.0), r.clamp(-1.0, 1.0));
                        for (i, sample) in frame.iter_mut().enumerate() {
                            // Mono devices get the left channel; anything past
                            // the second gets the right, which is wrong for 5.1
                            // and inaudibly so.
                            *sample = if i == 0 { l } else { r };
                        }
                    }
                    voices.retain(|v| !v.done());
                },
                |err| eprintln!("hassault: audio device error: {err}"),
                None,
            )
            .ok()?;
        stream.play().ok()?;
        Some(GameAudio {
            tx,
            volume: 1.0,
            muffle,
            _stream: stream,
        })
    }

    /// 0 silences it entirely.
    pub fn set_volume(&mut self, volume: f32) {
        self.volume = volume.clamp(0.0, 1.0);
    }

    /// Muffle the world by how white the screen is, 0..1: the flashbang's
    /// deafness. Per frame, with the flash's current alpha.
    pub fn set_muffle(&self, alpha: f32) {
        self.muffle.store(
            crate::flashbang::muffle_hz(alpha).to_bits(),
            std::sync::atomic::Ordering::Relaxed,
        );
    }

    /// The flashbang's ring, lasting as long as the flash: a narrow band of
    /// noise with a high sine under it, played round the muffle. The browser's
    /// `GameAudio.flashRing` is the same voice.
    pub fn flash_ring(&self, volume: f32, seconds: f32) {
        use crate::flashbang::{FLASH_RING_BODY, FLASH_RING_GAIN, FLASH_RING_HZ, FLASH_RING_Q};
        let timbre = Timbre {
            frequency: FLASH_RING_HZ,
            q: FLASH_RING_Q,
            decay: seconds.max(0.1),
            gain: FLASH_RING_GAIN,
            body: FLASH_RING_BODY,
            thump: 0.0,
        };
        self.send(timbre, volume * self.volume, 0.0, true, None);
    }

    /// Play one noise.
    ///
    /// `listener_yaw` rotates the world bearing into the listener's own frame,
    /// which is what makes the pan mean anything: a sound on your left has to
    /// move to your right when you turn around.
    pub fn play(
        &self,
        kind: &str,
        volume: f32,
        bearing: f32,
        listener_yaw: f32,
        up: i32,
        voice: Option<Timbre>,
    ) {
        let volume = volume * self.volume;
        if volume < MIN_GAIN {
            return;
        }
        let wav = if voice.is_none() {
            wav_samples_for_kind(kind)
        } else {
            None
        };
        let mut timbre = voice.unwrap_or_else(|| self::timbre(kind));
        // Sounds from above and below are *tilted*, not positioned: stereo has no
        // elevation, and a filter tilt is the cue headphones actually convey.
        timbre.frequency *= match up {
            i32::MIN..=-1 => 0.8,
            0 => 1.0,
            _ => 1.25,
        };
        // The angle of the bearing relative to the listener
        let rel_angle = bearing - listener_yaw;
        let pan = rel_angle.sin().clamp(-1.0, 1.0);
        let cos_angle = rel_angle.cos();

        // Directional HRTF Pinna and Contralateral Head-Shadowing:
        // Rear sound sources are filtered by ear pinna acoustic shadow
        if cos_angle < -0.15 {
            timbre.frequency *= 0.88;
            timbre.q *= 1.12;
        }

        self.send(timbre, volume, pan, false, wav);
    }

    fn send(
        &self,
        timbre: Timbre,
        volume: f32,
        pan: f32,
        dry: bool,
        wav_samples: Option<&'static [f32]>,
    ) {
        if volume < MIN_GAIN {
            return;
        }
        let gain = if wav_samples.is_some() {
            (volume * timbre.gain * 1.15).min(1.0)
        } else {
            volume * timbre.gain
        };
        let voice = Voice {
            timbre,
            gain,
            // Constant power, like WebAudio's stereo panner: a sound panned hard
            // left must not be quieter than the same sound centred.
            left: ((1.0 - pan) * 0.5).sqrt(),
            right: ((1.0 + pan) * 0.5).sqrt(),
            t: 0.0,
            low: 0.0,
            band: 0.0,
            phase: 0.0,
            sub_phase: 0.0,
            // Seeded per voice so two footsteps are never the same waveform,
            // which is audible immediately — as a machine gun rather than a
            // person walking.
            rng: 0x2545_f491 ^ (volume.to_bits().rotate_left(7)) ^ timbre.frequency.to_bits(),
            dry,
            wav_samples,
        };
        match self.tx.try_send(voice) {
            Ok(()) => {}
            // A full queue is a tick that made more noise than the audio thread
            // has woken up for. Dropping the newest is what MAX_VOICES does
            // anyway, one buffer later.
            Err(TrySendError::Full(_)) => {}
            Err(TrySendError::Disconnected(_)) => {}
        }
    }

    /// Play one noise within an acoustic environmental reverb zone.
    pub fn play_in_zone(
        &self,
        kind: &str,
        volume: f32,
        bearing: f32,
        listener_yaw: f32,
        up: i32,
        voice: Option<Timbre>,
        zone: AcousticZone,
    ) {
        let mut timbre = voice.unwrap_or_else(|| self::timbre(kind));
        zone.apply(&mut timbre);
        self.play(kind, volume, bearing, listener_yaw, up, Some(timbre));
    }

    /// Play a noise the server sent us.
    ///
    /// `weapons` is the served loadout, so a shot's `weapon` id becomes that
    /// gun's voice. An unrecognised weapon still plays, in the generic shot
    /// voice — the alternative is a gunshot you cannot hear because your client
    /// is older than the server.
    pub fn heard(&self, event: &NoiseEvent, listener_yaw: f32, weapons: &[WeaponSpec]) {
        let voice = if event.kind == "shot" && !event.weapon.is_empty() {
            Some(weapon_voice(weapons.iter().find(|w| w.id == event.weapon)))
        } else {
            None
        };
        self.play(
            &event.kind,
            event.volume,
            event.bearing,
            listener_yaw,
            event.up,
            voice,
        );
    }

    /// Play one of *our own* noises, at full volume and dead centre.
    ///
    /// The server deliberately does not send these back: they need no round trip,
    /// and a footstep that arrives 50 ms after the step does not sound like a
    /// footstep.
    pub fn own(&self, kind: &str, volume: f32, weapon: Option<&WeaponSpec>) {
        let voice = weapon.map(|w| weapon_voice(Some(w)));
        self.play(kind, volume, 0.0, 0.0, 0, voice);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spec(id: &str) -> WeaponSpec {
        WeaponSpec {
            id: id.into(),
            name: id.into(),
            damage: 30.0,
            rpm: 700.0,
            pellets: 1,
            range: 200.0,
            kickback: 4.0,
            ..Default::default()
        }
    }

    #[test]
    fn a_slow_heavy_weapon_booms_and_a_fast_one_cracks() {
        // The cue that separates a rifle from a sniper across a map, and it is
        // read off `rpm` so a balance change moves the sound with it.
        let mut sniper = spec("sniper");
        sniper.rpm = 62.0;
        sniper.damage = 90.0;
        let assault = weapon_voice(Some(&spec("assault")));
        let sniper = weapon_voice(Some(&sniper));
        assert!(sniper.frequency < assault.frequency);
        assert!(sniper.decay > assault.decay);
        assert!(sniper.body < assault.body);
    }

    #[test]
    fn pellets_widen_the_band() {
        let mut shotgun = spec("shotgun");
        shotgun.pellets = 8;
        assert!(weapon_voice(Some(&shotgun)).q < weapon_voice(Some(&spec("assault"))).q);
    }

    #[test]
    fn the_knife_does_not_sound_like_a_gun() {
        // Hearing that somebody is carrying a knife is the reason its silence is
        // worth anything, so it has to be unmistakably not a gunshot rather than
        // a quieter one.
        let mut knife = spec("knife");
        knife.kickback = 0.0;
        knife.range = 5.0;
        let voice = weapon_voice(Some(&knife));
        assert_eq!(voice.body, 0.0);
        assert!(voice.gain < weapon_voice(Some(&spec("assault"))).gain);
    }

    #[test]
    fn an_unknown_weapon_is_still_audible() {
        // A client older than the server must still hear a gunshot.
        assert_eq!(weapon_voice(None), timbre("shot"));
        assert!(timbre("something-new").gain > 0.0);
    }

    #[test]
    fn a_voice_decays_to_silence_and_then_retires() {
        let mut voice = Voice {
            timbre: timbre("shot"),
            gain: 1.0,
            left: 1.0,
            right: 1.0,
            t: 0.0,
            low: 0.0,
            band: 0.0,
            phase: 0.0,
            sub_phase: 0.0,
            rng: 12345,
            dry: false,
            wav_samples: None,
        };
        let dt = 1.0 / 48_000.0;
        let mut peak_early: f32 = 0.0;
        let mut peak_late: f32 = 0.0;
        for i in 0..24_000 {
            let (l, _) = voice.sample(dt);
            if i < 480 {
                peak_early = peak_early.max(l.abs());
            } else if i > 20_000 {
                peak_late = peak_late.max(l.abs());
            }
            // The stability check that matters: an SVF driven past its limit does
            // not distort quietly, it produces full-scale noise.
            assert!(l.is_finite() && l.abs() < 4.0, "sample {i} was {l}");
        }
        assert!(peak_early > peak_late * 10.0, "{peak_early} vs {peak_late}");
        assert!(voice.done());
    }

    #[test]
    fn the_filter_stays_stable_at_the_brightest_timbre() {
        // The knife's 2600 Hz against a low sample rate is the worst case in the
        // game: the SVF's coefficient must be clamped before it reaches 2.
        let mut voice = Voice {
            timbre: Timbre {
                frequency: 2600.0,
                q: 0.05,
                decay: 0.2,
                gain: 1.0,
                body: 0.0,
                thump: 0.0,
            },
            gain: 1.0,
            left: 1.0,
            right: 1.0,
            t: 0.0,
            low: 0.0,
            band: 0.0,
            phase: 0.0,
            sub_phase: 0.0,
            rng: 99,
            dry: false,
            wav_samples: None,
        };
        let dt = 1.0 / 8_000.0;
        for _ in 0..8_000 {
            let (l, r) = voice.sample(dt);
            assert!(l.is_finite() && r.is_finite());
            assert!(l.abs() < 8.0, "{l}");
        }
    }

    #[test]
    fn embedded_wav_buffers_decode_and_play_cleanly() {
        assert_eq!(wav_bank().len(), 26);
        for (name, samples) in wav_bank() {
            assert!(!samples.is_empty(), "{name} should decode to non-empty PCM");
            let peak = samples.iter().fold(0.0f32, |m, &s| m.max(s.abs()));
            assert!(peak > 0.1 && peak <= 1.0, "{name} peak {peak}");
        }
        let samples = wav_samples_for_kind("callout_fire_in_the_hole").expect("callout_fire_in_the_hole");
        let mut voice = Voice {
            timbre: timbre("callout_fire_in_the_hole"),
            gain: 0.8,
            left: 0.707,
            right: 0.707,
            t: 0.0,
            low: 0.0,
            band: 0.0,
            phase: 0.0,
            sub_phase: 0.0,
            rng: 1,
            dry: false,
            wav_samples: Some(samples),
        };
        let dt = 1.0 / 48_000.0;
        let mut max_out = 0.0f32;
        while !voice.done() {
            let (l, r) = voice.sample(dt);
            assert!(l.is_finite() && r.is_finite());
            max_out = max_out.max(l.abs());
        }
        assert!(max_out > 0.05);
    }
}
