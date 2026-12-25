//! The pause menu: Escape, and everything you can change without leaving.
//!
//! Escape used to just release the pointer, which was the right *reflex* to serve
//! — "give me my mouse back" — and nothing else. Now it opens this, which does
//! that too: the pointer is released whenever the menu is up, because a menu you
//! cannot click is a menu with a second, worse set of controls.
//!
//! **Rows, not widgets.** Every line is one of three things — an action, a choice
//! that cycles, or a number that steps — and all three are driven by the same
//! four keys and the same click. That is deliberate: a native menu built out of
//! bespoke controls is where a client starts needing a UI framework, and this one
//! has a 5×7 font and a rectangle painter. What it costs is a colour *picker*;
//! what it buys is that the whole menu is 300 lines and testable without a GPU.
//!
//! Layout and hit-testing are the same arithmetic run twice — `rows_at` produces
//! the on-screen rectangle for every row, and both drawing and the mouse read it.
//! Two copies of that arithmetic is how a menu develops the bug where clicking a
//! row activates the one above it.

use crate::controls::{self, Controls};
use crate::hud::{OverlayVertex, Painter};
use crate::radar;
use crate::settings::Settings;
use crate::text_kit::TextKit;
use crate::ui_theme as theme;

/// Which page is showing. Flat rather than a stack: there are three of them, and
/// a back button that always means "up one" needs no history.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Page {
    #[default]
    Root,
    Crosshair,
    /// CS's `cl_radar_*` rows.
    Radar,
    Video,
    /// The rows a quality preset writes, one by one.
    Advanced,
    /// Where the picture goes and what draws it: fullscreen mode, monitor,
    /// exclusive mode, frame queue, GPU and API.
    Display,
    Controls,
    /// One group of key bindings, reached from CONTROLS.
    Keys(KeyGroup),
    /// What each side carries and wears (`hassault.loadout`, `hassault.agents`).
    Loadout,
    /// Credits, keys and cases (`hassault_wallet.py`, through the node).
    Store,
    /// The cheapest market listings (`hassault_trading.py`, through the node).
    Market,
    /// Recording this match, and whether every match is recorded (`demo.rs`).
    Replays,
}

/// The key pages, grouped as the pane's Controls screen groups them
/// (`CONTROL_GROUPS` in `controls.ts`), so a key is found in the same place in
/// both clients.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KeyGroup {
    Movement,
    Combat,
    Utility,
    Communication,
}

impl KeyGroup {
    pub const ALL: [KeyGroup; 4] = [
        KeyGroup::Movement,
        KeyGroup::Combat,
        KeyGroup::Utility,
        KeyGroup::Communication,
    ];

    fn title(self) -> &'static str {
        match self {
            KeyGroup::Movement => "MOVEMENT",
            KeyGroup::Combat => "COMBAT",
            KeyGroup::Utility => "UTILITY",
            KeyGroup::Communication => "COMMUNICATION",
        }
    }
}

/// Every action the native client acts on, with its row label and page.
/// Ping and drop are left out: they exist in the pane only, and a row
/// here would be a binding that does nothing.
pub const KEY_ROWS: &[(controls::Action, &str, KeyGroup)] = {
    use controls::Action as A;
    use KeyGroup::*;
    &[
        (A::Forward, "MOVE FORWARD", Movement),
        (A::Back, "MOVE BACK", Movement),
        (A::Left, "STRAFE LEFT", Movement),
        (A::Right, "STRAFE RIGHT", Movement),
        (A::Jump, "JUMP", Movement),
        (A::Crouch, "CROUCH", Movement),
        (A::Walk, "WALK", Movement),
        (A::Sprint, "SPRINT", Movement),
        (A::Noclip, "NOCLIP", Movement),
        (A::Reload, "RELOAD", Combat),
        (A::Inspect, "INSPECT WEAPON", Combat),
        (A::Quickswitch, "QUICK SWITCH", Combat),
        (A::Weapon1, "PRIMARY", Combat),
        (A::Weapon2, "SECONDARY", Combat),
        (A::Weapon3, "KNIFE", Combat),
        (A::Weapon4, "WEAPON 4", Combat),
        (A::Weapon5, "WEAPON 5", Combat),
        (A::Scores, "SCOREBOARD", Combat),
        (A::RadarZoom, "RADAR ZOOM (HOLD)", Combat),
        (A::NadeHe, "HE GRENADE", Utility),
        (A::NadeFlash, "FLASHBANG", Utility),
        (A::NadeSmoke, "SMOKE", Utility),
        (A::NadeMolotov, "INCENDIARY", Utility),
        (A::Throw, "THROW", Utility),
        (A::Lob, "UNDERHAND THROW", Utility),
        (A::JumpThrow, "JUMP THROW", Utility),
        (A::RethrowNade, "RETHROW UTILITY", Utility),
        (A::ClearNades, "CLEAR SMOKES", Utility),
        (A::Use, "USE", Utility),
        (A::Buy, "BUY MENU", Utility),
        (A::Voice, "PUSH TO TALK", Communication),
        (A::ChatAll, "CHAT - EVERYONE", Communication),
        (A::ChatTeam, "CHAT - TEAM", Communication),
    ]
};

impl Page {
    /// Where Escape and BACK go. The two video sub-pages return to VIDEO rather
    /// than to the top: backing out of ADVANCED to tweak the FOV next door
    /// should not cost a trip through the root.
    fn parent(self) -> Page {
        match self {
            Page::Advanced | Page::Display => Page::Video,
            Page::Keys(_) => Page::Controls,
            _ => Page::Root,
        }
    }
}

/// What a row does when you activate or step it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Action {
    Resume,
    Open(Page),
    Back,
    Quit,
    CrosshairStyle,
    CrosshairSize,
    CrosshairGap,
    CrosshairThickness,
    CrosshairOutline,
    CrosshairOutlineWidth,
    CrosshairDot,
    CrosshairTStyle,
    CrosshairDynamic,
    CrosshairAlpha,
    CrosshairColor,
    /// Step through the presets, as share codes.
    CrosshairPreset,
    /// Read an `HXC1-` code off the clipboard and apply it. The app owns it:
    /// reading the clipboard is a child process, and a frame never waits on one.
    CrosshairPaste,
    /// Put the current code on the clipboard. The app owns it, like paste.
    CrosshairCopy,
    /// Start or stop recording this match. The app owns it: the recorder and
    /// the file it writes are the match's.
    Record,
    /// Record every match from the moment it is joined.
    AutoRecord,
    /// Windowed, borderless or exclusive — one row, three states.
    Fullscreen,
    RenderScale,
    Quality,
    Vsync,
    Fov,
    Msaa,
    Fxaa,
    Anisotropy,
    Textures,
    Shadows,
    ShadowQuality,
    MapLights,
    Bloom,
    Sky,
    Sharpen,
    Brightness,
    Monitor,
    ExclusiveMode,
    FrameLatency,
    Gpu,
    GraphicsApi,
    GpuPreference,
    /// Start again on the GPU and API just chosen.
    Restart,
    FpsLimit,
    ShowHitboxes,
    GrenadeArc,
    RadarScale,
    RadarHudScale,
    RadarIconScale,
    RadarRotate,
    RadarCentered,
    RadarFullOnScores,
    RadarSoundPings,
    Sensitivity,
    /// Wait for the next key and bind it to this action.
    Bind(controls::Action),
    /// Every key back to the shipped defaults.
    ResetKeys,
    /// Step a side's weapon in a slot: side 0 is T, 1 CT; slot 0 primary, 1
    /// secondary. The app saves it (`Menu::step_loadout`).
    LoadoutPick(u8, u8),
    /// Step a side's agent.
    AgentPick(u8),
    /// Spend credits on a key. The app owns the request.
    BuyKey,
    /// Open the owned case at this row of the store. The app owns the request.
    OpenCase(u8),
    /// Buy the listing at this row of the market. The app owns the request.
    BuyListing(u8),
}

/// What the STORE page shows. Filled by the app from the node's `/wallet`;
/// `None` balance means not read yet, or not available (the note says why).
#[derive(Debug, Clone, Default)]
pub struct StoreTable {
    pub wallet: Option<crate::api::Wallet>,
    /// The market page's listings, cheapest first; `None` until read.
    pub listings: Option<Vec<crate::api::Listing>>,
}

/// One weapon the loadout page can offer: the served table, trimmed.
#[derive(Debug, Clone, Default)]
pub struct LoadoutWeapon {
    pub id: String,
    pub name: String,
    pub slot: String,
    /// `any`, `t` or `ct`; empty is `any`.
    pub side: String,
}

/// One agent the loadout page can offer (`GET /api/hassault/agents`).
#[derive(Debug, Clone, Default, serde::Deserialize)]
pub struct LoadoutAgent {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub sides: Vec<String>,
}

/// What the loadout page shows and steps. Filled by the app at launch; the
/// menu owns stepping it, the app owns saving it.
#[derive(Debug, Clone, Default)]
pub struct LoadoutTable {
    pub weapons: Vec<LoadoutWeapon>,
    pub agents: Vec<LoadoutAgent>,
    /// The stored `hassault.loadout`, per side or flat (`Null` = never chosen).
    pub choice: serde_json::Value,
    /// The stored `hassault.agents`, `{t: id, ct: id}`.
    pub agent_choice: serde_json::Value,
}

pub const SIDE_KEYS: [&str; 2] = ["t", "ct"];
pub const SLOT_KEYS: [&str; 2] = ["primary", "secondary"];
const SLOT_DEFAULTS: [&str; 2] = ["assault", "pistol"];

impl LoadoutTable {
    pub fn offered(&self, side: usize, slot: usize) -> Vec<&LoadoutWeapon> {
        self.weapons
            .iter()
            .filter(|w| {
                w.slot == SLOT_KEYS[slot]
                    && (matches!(w.side.as_str(), "" | "any") || w.side == SIDE_KEYS[side])
            })
            .collect()
    }

    /// The per-side half of `choice`, reading a flat choice as both sides.
    pub fn side_choice(&self, side: usize) -> serde_json::Value {
        let per_side = SIDE_KEYS
            .iter()
            .any(|s| self.choice.get(*s).is_some_and(|v| v.is_object()));
        if per_side {
            self.choice
                .get(SIDE_KEYS[side])
                .cloned()
                .unwrap_or(serde_json::Value::Null)
        } else {
            self.choice.clone()
        }
    }

    /// The weapon a side carries in a slot, as the server would resolve it.
    pub fn picked(&self, side: usize, slot: usize) -> Option<&LoadoutWeapon> {
        let offered = self.offered(side, slot);
        let wanted = self.side_choice(side);
        let wanted = wanted
            .get(SLOT_KEYS[slot])
            .and_then(|v| v.as_str())
            .unwrap_or("");
        offered
            .iter()
            .find(|w| w.id == wanted)
            .or_else(|| offered.iter().find(|w| w.id == SLOT_DEFAULTS[slot]))
            .or_else(|| offered.first())
            .copied()
    }

    pub fn agents_for(&self, side: usize) -> Vec<&LoadoutAgent> {
        self.agents
            .iter()
            .filter(|a| a.sides.iter().any(|s| s == SIDE_KEYS[side]))
            .collect()
    }

    /// Carry the next (or previous) weapon a side is offered in a slot.
    /// Returns the setting to save and its new value, the document as the pane
    /// stores it; `None` when the slot has nothing to step to.
    ///
    /// On the table rather than the menu because two things step it: the pause
    /// menu's LOADOUT page and the front end's loadout screen.
    pub fn step_weapon(
        &mut self,
        side: usize,
        slot: usize,
        step: i32,
    ) -> Option<(&'static str, String)> {
        let offered: Vec<String> = self
            .offered(side, slot)
            .iter()
            .map(|w| w.id.clone())
            .collect();
        if offered.is_empty() {
            return None;
        }
        let current = self
            .picked(side, slot)
            .map(|w| w.id.clone())
            .unwrap_or_default();
        let at = offered.iter().position(|id| *id == current).unwrap_or(0);
        let next = &offered[(at as i32 + step).rem_euclid(offered.len() as i32) as usize];
        // Always written per side, so a flat choice becomes two.
        let mut doc = serde_json::Map::new();
        for (i, key) in SIDE_KEYS.iter().enumerate() {
            let half = self.side_choice(i);
            let mut half = half.as_object().cloned().unwrap_or_default();
            if i == side {
                half.insert(
                    SLOT_KEYS[slot].to_string(),
                    serde_json::Value::String(next.clone()),
                );
            }
            doc.insert(key.to_string(), serde_json::Value::Object(half));
        }
        self.choice = serde_json::Value::Object(doc);
        Some(("hassault.loadout", self.choice.to_string()))
    }

    /// Wear the next (or previous) agent a side is offered. As `step_weapon`.
    pub fn step_agent(&mut self, side: usize, step: i32) -> Option<(&'static str, String)> {
        let offered: Vec<String> = self.agents_for(side).iter().map(|a| a.id.clone()).collect();
        if offered.is_empty() {
            return None;
        }
        let current = self.agent(side).map(|a| a.id.clone()).unwrap_or_default();
        let at = offered.iter().position(|id| *id == current).unwrap_or(0);
        let next = offered[(at as i32 + step).rem_euclid(offered.len() as i32) as usize].clone();
        let mut doc = self.agent_choice.as_object().cloned().unwrap_or_default();
        doc.insert(SIDE_KEYS[side].to_string(), serde_json::Value::String(next));
        self.agent_choice = serde_json::Value::Object(doc);
        Some(("hassault.agents", self.agent_choice.to_string()))
    }

    pub fn agent(&self, side: usize) -> Option<&LoadoutAgent> {
        let offered = self.agents_for(side);
        let wanted = self
            .agent_choice
            .get(SIDE_KEYS[side])
            .and_then(|v| v.as_str())
            .unwrap_or("");
        offered
            .iter()
            .find(|a| a.id == wanted)
            .or_else(|| offered.first())
            .copied()
    }
}

/// One line of the menu, as it will be drawn.
pub struct Row {
    pub label: String,
    /// The right-hand side: the current value, or empty for a plain action.
    pub value: String,
    pub action: Action,
}

/// Where a row sits on screen, in pixels. Produced once and used by both the
/// painter and the mouse, so they cannot disagree about what you clicked.
#[derive(Debug, Clone, Copy)]
pub struct RowRect {
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
}

impl RowRect {
    fn contains(&self, px: f32, py: f32) -> bool {
        px >= self.x && px <= self.x + self.w && py >= self.y && py <= self.y + self.h
    }
}

// Sizes at 1080p. Everything is multiplied by `zoom(height)`, so the menu is
// the same fraction of the screen at 720p and at 4K — it used to be fixed
// pixels, a third the size at 4K.
const PANEL_W: f32 = 460.0;
const ROW_H: f32 = 34.0;
const HEADER: f32 = 64.0;
const FOOTER: f32 = 40.0;

/// The menu's scale: the HUD's own unit (`height / 360`, rounded) over its
/// 1080p value. Not the HUD scale setting: that is for the in-match overlay,
/// and a menu that shrank with it could shrink below what can be clicked.
pub fn zoom(height: f32) -> f32 {
    (height / 360.0).round().max(2.0) / 3.0
}

/// Whether a value reads as a figure — set in the monospace face, so a column
/// of them lines up and a stepping number does not shuffle sideways.
fn is_figure(value: &str) -> bool {
    value
        .chars()
        .next()
        .is_some_and(|c| c.is_ascii_digit() || c == '-' || c == '+')
        && value
            .chars()
            .all(|c| c.is_ascii_digit() || ".,-+%x ms".contains(c))
}

// The menu's roles, over the shared palette (`ui_theme`). Menu text is a
// little more opaque than the HUD's: it sits on a solid panel, not over the
// world.
pub(crate) const TEXT: [f32; 4] = theme::with_alpha(theme::TEXT, 0.95);
pub(crate) const TEXT_DIM: [f32; 4] = theme::with_alpha(theme::TEXT_DIM, 0.85);
pub(crate) const ACCENT: [f32; 4] = theme::ACCENT;
pub(crate) const PANEL_BG: [f32; 4] = theme::panel(0.96);
const ROW_BG: [f32; 4] = [1.0, 1.0, 1.0, 0.05];
const SELECTED_BG: [f32; 4] = theme::with_alpha(theme::ACCENT, 0.14);
pub(crate) const SCRIM: [f32; 4] = theme::SCRIM;

#[derive(Default)]
pub struct Menu {
    pub open: bool,
    pub page: Page,
    /// The highlighted row. Kept in range by `rows`, never trusted from input:
    /// a page change shortens the list, and a cursor left past the end would
    /// draw a highlight on nothing and activate whatever ended up there.
    cursor: usize,
    /// Last known pointer position, in window pixels.
    pointer: (f32, f32),
    /// A bind row was activated and the next key press is its new key. The
    /// menu owns the keyboard while this is set: Escape cancels, Backspace
    /// clears, anything else is bound.
    pub listening: Option<controls::Action>,
    /// What the last paste or copy said, and whether it worked — drawn under
    /// the crosshair preview. Set by the app, which owns the clipboard.
    pub note: Option<(String, bool)>,
    /// The LOADOUT page's table. Empty weapons hides the page.
    pub loadout: LoadoutTable,
    /// The STORE page's table.
    pub store: StoreTable,
    /// Whether this client has a node to ask for a wallet (not a guest build).
    pub store_available: bool,
    /// Opened from the main menu rather than from a match: the same pages under
    /// a SETTINGS title, with no match to resume, leave or re-arm. The front
    /// end has its own loadout screen and its own way out.
    pub front: bool,
    /// Settings are kept in a file on this machine, not on a node: a client
    /// with no node. Only changes what the footer says — which used to be
    /// "SAVED ON THE NODE" to a player who has none.
    pub local: bool,
    /// Seconds this match has been recording for, `None` when it is not. Set
    /// by the app each frame.
    pub recording: Option<f32>,
}

impl Menu {
    pub fn toggle(&mut self) {
        self.open = !self.open;
        self.listening = None;
        if self.open {
            // Always opens at the top level. Reopening three pages deep, where
            // you left off ten minutes ago, is disorienting every time.
            self.page = Page::Root;
            self.cursor = 0;
        }
    }

    pub fn close(&mut self) {
        self.open = false;
        self.listening = None;
    }

    /// Escape, in the menu. One step out rather than straight to the game, so a
    /// sub-page has a way back that is not the mouse.
    pub fn escape(&mut self) -> bool {
        // Waiting for a key: Escape cancels that and nothing more.
        if self.listening.take().is_some() {
            return false;
        }
        match self.page {
            Page::Root => {
                self.open = false;
                true
            }
            page => {
                self.page = page.parent();
                self.cursor = 0;
                false
            }
        }
    }

    /// BACK on a page: the same step Escape takes.
    pub fn back(&mut self) {
        self.page = self.page.parent();
        self.cursor = 0;
    }

    pub fn rows(&self, settings: &Settings, keys: &Controls, in_match: bool) -> Vec<Row> {
        let row = |label: &str, value: String, action: Action| Row {
            label: label.to_string(),
            value,
            action,
        };
        let bind = |action: controls::Action, label: &str| Row {
            label: label.to_string(),
            value: if self.listening == Some(action) {
                "PRESS A KEY".to_string()
            } else {
                bound_keys(keys, action)
            },
            action: Action::Bind(action),
        };
        match self.page {
            Page::Root if self.front => vec![
                row("BACK", String::new(), Action::Resume),
                row(
                    "CROSSHAIR",
                    String::from(">"),
                    Action::Open(Page::Crosshair),
                ),
                row("RADAR", String::from(">"), Action::Open(Page::Radar)),
                row("VIDEO", String::from(">"), Action::Open(Page::Video)),
                row("CONTROLS", String::from(">"), Action::Open(Page::Controls)),
                row("REPLAYS", String::from(">"), Action::Open(Page::Replays)),
            ],
            Page::Root => vec![
                row("RESUME", String::new(), Action::Resume),
                row(
                    "CROSSHAIR",
                    String::from(">"),
                    Action::Open(Page::Crosshair),
                ),
                row("RADAR", String::from(">"), Action::Open(Page::Radar)),
                row("VIDEO", String::from(">"), Action::Open(Page::Video)),
                row("CONTROLS", String::from(">"), Action::Open(Page::Controls)),
                row(
                    "REPLAYS",
                    match self.recording {
                        Some(_) => "REC >".to_string(),
                        None => ">".to_string(),
                    },
                    Action::Open(Page::Replays),
                ),
            ]
            .into_iter()
            .chain(
                (!self.loadout.weapons.is_empty())
                    .then(|| row("LOADOUT", String::from(">"), Action::Open(Page::Loadout))),
            )
            .chain(
                self.store_available
                    .then(|| row("STORE", String::from(">"), Action::Open(Page::Store))),
            )
            .chain(
                self.store_available
                    .then(|| row("MARKET", String::from(">"), Action::Open(Page::Market))),
            )
            .chain([row(
                // A match is left by disconnecting; Train is left by closing.
                // Saying which one this is avoids the worst possible surprise
                // in a menu — a button that ends something you were winning.
                if in_match { "LEAVE MATCH" } else { "QUIT" },
                String::new(),
                Action::Quit,
            )])
            .collect(),
            Page::Replays => {
                let mut rows = vec![row("BACK", String::new(), Action::Back)];
                if !self.front {
                    rows.push(row(
                        "RECORD THIS MATCH",
                        match self.recording {
                            Some(s) => format!("REC {}:{:02}", s as u32 / 60, s as u32 % 60),
                            None => "OFF".to_string(),
                        },
                        Action::Record,
                    ));
                }
                rows.push(row(
                    "RECORD EVERY MATCH",
                    on_off(settings.auto_record),
                    Action::AutoRecord,
                ));
                rows
            }
            Page::Market => {
                let mut rows = Vec::new();
                match &self.store.listings {
                    None => rows.push(row("LISTINGS", "...".into(), Action::Back)),
                    Some(list) if list.is_empty() => {
                        rows.push(row("NOTHING LISTED", String::new(), Action::Back))
                    }
                    Some(list) => {
                        for (i, listing) in list.iter().enumerate().take(12) {
                            rows.push(row(
                                &format!("BUY {}", listing.name().to_uppercase()),
                                listing.price.to_string(),
                                Action::BuyListing(i as u8),
                            ));
                        }
                    }
                }
                rows.push(row("BACK", String::new(), Action::Back));
                rows
            }
            Page::Store => {
                let mut rows = Vec::new();
                match &self.store.wallet {
                    None => rows.push(row("CREDITS", "...".into(), Action::Back)),
                    Some(w) => {
                        rows.push(row("CREDITS", w.balance.to_string(), Action::Back));
                        rows.push(row("KEYS", w.keys.to_string(), Action::Back));
                        rows.push(row("BUY KEY", w.key_price.to_string(), Action::BuyKey));
                        for (i, case) in w.cases.iter().enumerate().take(12) {
                            rows.push(row(
                                &format!("OPEN {}", case.name.to_uppercase()),
                                if w.keys > 0 {
                                    "1 KEY".into()
                                } else {
                                    "NO KEY".into()
                                },
                                Action::OpenCase(i as u8),
                            ));
                        }
                    }
                }
                rows.push(row("BACK", String::new(), Action::Back));
                rows
            }
            Page::Loadout => {
                let table = &self.loadout;
                let mut rows = Vec::new();
                for (side, name) in ["T", "CT"].iter().enumerate() {
                    for (slot, slot_name) in ["PRIMARY", "SECONDARY"].iter().enumerate() {
                        let value = table
                            .picked(side, slot)
                            .map(|w| w.name.to_uppercase())
                            .unwrap_or_default();
                        rows.push(row(
                            &format!("{name} {slot_name}"),
                            value,
                            Action::LoadoutPick(side as u8, slot as u8),
                        ));
                    }
                    if table.agents_for(side).len() > 1 {
                        let value = table
                            .agent(side)
                            .map(|a| a.name.to_uppercase())
                            .unwrap_or_default();
                        rows.push(row(
                            &format!("{name} AGENT"),
                            value,
                            Action::AgentPick(side as u8),
                        ));
                    }
                }
                rows.push(row("BACK", String::new(), Action::Back));
                rows
            }
            Page::Crosshair => {
                let c = &settings.crosshair;
                let code = crate::crosshair::encode(*c);
                let preset = crate::crosshair::PRESETS
                    .iter()
                    .find(|(_, p)| *p == code)
                    .map(|(name, _)| name.to_string())
                    .unwrap_or_else(|| "CUSTOM".to_string());
                vec![
                    row("PRESET", preset, Action::CrosshairPreset),
                    row("STYLE", c.style.label().to_string(), Action::CrosshairStyle),
                    row("SIZE", format!("{:.1}", c.size), Action::CrosshairSize),
                    row("GAP", format!("{:.1}", c.gap), Action::CrosshairGap),
                    row(
                        "THICKNESS",
                        format!("{:.1}", c.thickness),
                        Action::CrosshairThickness,
                    ),
                    row(
                        "COLOUR",
                        c.color.label().to_string(),
                        Action::CrosshairColor,
                    ),
                    row("OUTLINE", on_off(c.outline > 0.0), Action::CrosshairOutline),
                    row(
                        "OUTLINE WIDTH",
                        format!("{:.1}", settings.crosshair_outline),
                        Action::CrosshairOutlineWidth,
                    ),
                    row("CENTRE DOT", on_off(c.dot), Action::CrosshairDot),
                    row("T-STYLE", on_off(c.t_style), Action::CrosshairTStyle),
                    row("DYNAMIC", on_off(c.dynamic), Action::CrosshairDynamic),
                    row(
                        "OPACITY",
                        format!("{:.0}%", c.alpha * 100.0),
                        Action::CrosshairAlpha,
                    ),
                    row("PASTE CODE", String::new(), Action::CrosshairPaste),
                    row("COPY CODE", String::new(), Action::CrosshairCopy),
                    row("BACK", String::new(), Action::Back),
                ]
            }
            Page::Radar => {
                let r = &settings.radar;
                vec![
                    row("ZOOM", format!("{:.2}", r.scale), Action::RadarScale),
                    row(
                        "SIZE",
                        format!("{:.2}X", r.hud_scale),
                        Action::RadarHudScale,
                    ),
                    row(
                        "ICON SIZE",
                        format!("{:.2}", r.icon_scale),
                        Action::RadarIconScale,
                    ),
                    row("ROTATE WITH VIEW", on_off(r.rotate), Action::RadarRotate),
                    row("ALWAYS CENTRED", on_off(r.centered), Action::RadarCentered),
                    row(
                        "WHOLE MAP ON TAB",
                        on_off(r.full_on_scores),
                        Action::RadarFullOnScores,
                    ),
                    row(
                        "SOUND PINGS",
                        on_off(r.sound_pings),
                        Action::RadarSoundPings,
                    ),
                    row("BACK", String::new(), Action::Back),
                ]
            }
            Page::Video => vec![
                row(
                    "DISPLAY",
                    display_mode_label(&settings.video).into(),
                    Action::Fullscreen,
                ),
                row(
                    "RESOLUTION",
                    format!("{:.0}%", settings.video.render_scale * 100.0),
                    Action::RenderScale,
                ),
                row(
                    "FIELD OF VIEW",
                    format!("{:.0}", settings.video.fov),
                    Action::Fov,
                ),
                // The preset, and the page of rows it writes one step away. A
                // row changed there leaves the level where it was and this reads
                // CUSTOM, so the preset never shadows a choice.
                row(
                    "QUALITY",
                    if settings.video.matches_preset() {
                        settings.video.quality.label().to_string()
                    } else {
                        format!("CUSTOM ({})", settings.video.quality.label())
                    },
                    Action::Quality,
                ),
                row("ADVANCED", String::from(">"), Action::Open(Page::Advanced)),
                row(
                    "DISPLAY AND GPU",
                    String::from(">"),
                    Action::Open(Page::Display),
                ),
                row("VSYNC", on_off(settings.video.vsync), Action::Vsync),
                row(
                    "FRAME CAP",
                    if settings.video.fps_limit == 0 {
                        "UNCAPPED".to_string()
                    } else {
                        format!("{} FPS", settings.video.fps_limit)
                    },
                    Action::FpsLimit,
                ),
                // On the video page rather than a debug one, because it is a
                // thing you turn on for thirty seconds to answer a question and
                // then turn off — and a debug page is somewhere you never look.
                row(
                    "SHOW HITBOXES",
                    on_off(settings.show_hitboxes),
                    Action::ShowHitboxes,
                ),
                // Practice only: drawn in Train and in a room you host.
                row(
                    "GRENADE TRAJECTORY",
                    on_off(settings.grenade_arc),
                    Action::GrenadeArc,
                ),
                row("BACK", String::new(), Action::Back),
            ],
            Page::Advanced => vec![
                row(
                    "ANTI-ALIASING",
                    match settings.video.samples() {
                        1 => "OFF".to_string(),
                        n => format!("{n}X MSAA"),
                    },
                    Action::Msaa,
                ),
                row(
                    "TEXTURE FILTERING",
                    match settings.video.anisotropy {
                        1 => "TRILINEAR".to_string(),
                        n => format!("{n}X ANISO"),
                    },
                    Action::Anisotropy,
                ),
                row(
                    "TEXTURE QUALITY",
                    settings.video.textures.label().to_string(),
                    Action::Textures,
                ),
                row("SHADOWS", on_off(settings.video.shadows), Action::Shadows),
                row(
                    "SHADOW QUALITY",
                    format!(
                        "{} {}",
                        settings.video.shadow_level.label(),
                        settings.video.shadow_level.quality().size
                    ),
                    Action::ShadowQuality,
                ),
                row(
                    "MAP LIGHTS",
                    match settings.video.map_lights {
                        0 => "OFF".to_string(),
                        n => format!("{n}"),
                    },
                    Action::MapLights,
                ),
                row("FXAA", on_off(settings.video.fxaa), Action::Fxaa),
                row("BLOOM", percent_or_off(settings.video.bloom), Action::Bloom),
                row("SKY", on_off(settings.video.sky), Action::Sky),
                row(
                    "SHARPENING",
                    percent_or_off(settings.video.sharpen),
                    Action::Sharpen,
                ),
                row(
                    "BRIGHTNESS",
                    format!("{:.0}%", settings.video.brightness * 100.0),
                    Action::Brightness,
                ),
                row("BACK", String::new(), Action::Back),
            ],
            Page::Display => {
                let running = crate::gpu::running().map(|a| a.name.as_str());
                let chosen = settings.gpu.adapter_name();
                // A star where the saved choice is not what is running yet —
                // the one thing a row whose change needs a restart has to say.
                let pending = settings.gpu.adapter != 0 && chosen != running;
                vec![
                    row(
                        "DISPLAY",
                        display_mode_label(&settings.video).into(),
                        Action::Fullscreen,
                    ),
                    row(
                        "MONITOR",
                        crate::display::monitor_label(settings.video.monitor),
                        Action::Monitor,
                    ),
                    row(
                        "EXCLUSIVE MODE",
                        crate::display::mode_label(settings.video.exclusive_mode),
                        Action::ExclusiveMode,
                    ),
                    row(
                        "FRAME QUEUE",
                        match settings.video.frame_latency {
                            1 => "1 (LOWEST LAG)".to_string(),
                            n => format!("{n}"),
                        },
                        Action::FrameLatency,
                    ),
                    row(
                        "GPU",
                        format!(
                            "{}{}",
                            chosen
                                .map(crate::gpu::menu_label)
                                .unwrap_or_else(|| "AUTO".to_string()),
                            if pending { " *" } else { "" }
                        ),
                        Action::Gpu,
                    ),
                    row(
                        "GRAPHICS API",
                        settings.gpu.backend.label().to_string(),
                        Action::GraphicsApi,
                    ),
                    row(
                        "GPU PREFERENCE",
                        if settings.gpu.low_power {
                            "POWER SAVING"
                        } else {
                            "PERFORMANCE"
                        }
                        .to_string(),
                        Action::GpuPreference,
                    ),
                    row("RESTART TO APPLY", String::new(), Action::Restart),
                    row("BACK", String::new(), Action::Back),
                ]
            }
            Page::Controls => {
                let mut rows = vec![
                    row(
                        "SENSITIVITY",
                        format!("{:.2}", settings.sensitivity),
                        Action::Sensitivity,
                    ),
                    // Also on COMMUNICATION; here as well because it is the one
                    // binding people come to this page looking for.
                    bind(controls::Action::Voice, "PUSH TO TALK"),
                ];
                rows.extend(
                    KeyGroup::ALL
                        .iter()
                        .map(|g| row(g.title(), String::from(">"), Action::Open(Page::Keys(*g)))),
                );
                rows.push(row("RESET KEYS", String::new(), Action::ResetKeys));
                rows.push(row("BACK", String::new(), Action::Back));
                rows
            }
            Page::Keys(group) => KEY_ROWS
                .iter()
                .filter(|(_, _, g)| *g == group)
                .map(|(action, label, _)| bind(*action, label))
                .chain(std::iter::once(row("BACK", String::new(), Action::Back)))
                .collect(),
        }
    }

    /// The subtitle under the page title. Where a page needs a sentence, this is
    /// it — a menu row is four words and some settings genuinely need more.
    fn hint(&self) -> &'static str {
        if self.listening.is_some() {
            return "PRESS A KEY - ESC CANCELS, BACKSPACE CLEARS";
        }
        match self.page {
            Page::Root if self.front => "ESC GOES BACK - ARROWS AND ENTER, OR THE MOUSE",
            Page::Root => "ESC RESUMES - ARROWS AND ENTER, OR THE MOUSE",
            Page::Crosshair => "SHARE CODES WORK IN THE BROWSER TOO",
            Page::Radar => "LOWER ZOOM SHOWS MORE MAP - HOLD M TO ZOOM OUT",
            Page::Video => "RESOLUTION SCALES THE WORLD, NEVER THE HUD",
            Page::Advanced => "QUALITY WRITES THESE - CHANGING ONE MAKES IT CUSTOM",
            Page::Display => "* GPU AND API CHANGES APPLY ON RESTART",
            Page::Controls => "SENSITIVITY IS DIVIDED BY THE SCOPE ZOOM",
            Page::Keys(_) => "ENTER OR CLICK A ROW, THEN PRESS ITS NEW KEY",
            Page::Loadout => "EACH SIDE CARRIES ITS OWN - APPLIES AT YOUR NEXT SPAWN",
            Page::Store => "CREDITS ARE EARNED IN SERVER MATCHES - KEYS OPEN CASES",
            Page::Market => "A SALE PAYS THE SELLER THE PRICE LESS A BURNT 10% FEE",
            Page::Replays => "SAVED TO THE REPLAYS TAB - WATCH OR EXPORT THEM FROM THE MAIN MENU",
        }
    }

    fn title(&self) -> &'static str {
        match self.page {
            Page::Root if self.front => "SETTINGS",
            Page::Root => "PAUSED",
            Page::Crosshair => "CROSSHAIR",
            Page::Radar => "RADAR",
            Page::Video => "VIDEO",
            Page::Advanced => "ADVANCED VIDEO",
            Page::Display => "DISPLAY AND GPU",
            Page::Controls => "CONTROLS",
            Page::Keys(group) => group.title(),
            Page::Loadout => "LOADOUT",
            Page::Store => "STORE",
            Page::Market => "MARKET",
            Page::Replays => "REPLAYS",
        }
    }

    /// Step a loadout or agent row, returning the setting to save and its new
    /// value (the JSON document, as the pane stores it). `None` for any other
    /// action, or a slot with nothing to step to.
    pub fn step_loadout(&mut self, action: Action, step: i32) -> Option<(&'static str, String)> {
        match action {
            Action::LoadoutPick(side, slot) => {
                self.loadout.step_weapon(side as usize, slot as usize, step)
            }
            Action::AgentPick(side) => self.loadout.step_agent(side as usize, step),
            _ => None,
        }
    }

    /// Where every row lands, in window pixels.
    pub fn rows_at(&self, count: usize, width: f32, height: f32) -> Vec<RowRect> {
        let k = zoom(height);
        let panel_h = (HEADER + count as f32 * ROW_H + FOOTER) * k;
        let x = (width - PANEL_W * k) / 2.0;
        let y = (height - panel_h) / 2.0;
        (0..count)
            .map(|i| RowRect {
                x: x + 16.0 * k,
                y: y + (HEADER + i as f32 * ROW_H) * k,
                w: (PANEL_W - 32.0) * k,
                h: ROW_H * k,
            })
            .collect()
    }

    pub fn move_cursor(&mut self, delta: i32, count: usize) {
        if count == 0 {
            return;
        }
        let n = count as i32;
        // Wrapping, because a list this short has no scrollbar and pressing down
        // at the bottom to reach the top is the shape everybody expects.
        self.cursor = (((self.cursor as i32 + delta) % n + n) % n) as usize;
    }

    pub fn cursor(&self) -> usize {
        self.cursor
    }

    /// Point the cursor at whatever the mouse is over. Returns true if it moved,
    /// so the caller can make a sound only when the selection actually changes.
    pub fn hover(&mut self, x: f32, y: f32, count: usize, width: f32, height: f32) -> bool {
        self.pointer = (x, y);
        for (i, rect) in self.rows_at(count, width, height).iter().enumerate() {
            if rect.contains(x, y) {
                let moved = self.cursor != i;
                self.cursor = i;
                return moved;
            }
        }
        false
    }

    /// Which row a click at the last pointer position lands on, if any.
    pub fn hit(&self, count: usize, width: f32, height: f32) -> Option<usize> {
        let (x, y) = self.pointer;
        self.rows_at(count, width, height)
            .iter()
            .position(|r| r.contains(x, y))
    }

    pub fn build(
        &self,
        settings: &Settings,
        keys: &Controls,
        in_match: bool,
        width: f32,
        height: f32,
        text: Option<&TextKit>,
        out: &mut Vec<OverlayVertex>,
    ) {
        if !self.open {
            return;
        }
        let rows = self.rows(settings, keys, in_match);
        let rects = self.rows_at(rows.len(), width, height);
        let mut p = Painter::with_text(out, width, height, text);

        // The world is still being drawn behind this and still moving — a scrim
        // is what makes the text readable over it without hiding that the game
        // is there.
        p.rect(0.0, 0.0, width, height, SCRIM);

        let k = zoom(height);
        let panel_w = PANEL_W * k;
        let panel_h = (HEADER + rows.len() as f32 * ROW_H + FOOTER) * k;
        let px = (width - panel_w) / 2.0;
        let py = (height - panel_h) / 2.0;
        // An angular sheet: chamfered top-right like the browser's buy menu, a
        // faint grid under the rows, and a 2px accent along the top edge rather
        // than a border all round — a full outline on a translucent panel reads
        // as a dialog box from another decade.
        let cut = 14.0 * k;
        p.rect(px, py + cut, panel_w, panel_h - cut, PANEL_BG);
        p.rect(px, py, panel_w - cut, cut, PANEL_BG);
        p.tri_aa(
            (px + panel_w - cut, py),
            (px + panel_w, py + cut),
            (px + panel_w - cut, py + cut),
            PANEL_BG,
        );
        p.grid(px, py, panel_w, panel_h, 18.0 * k, theme::GRID);
        p.rect(px, py, panel_w - cut, 2.0, ACCENT);

        // The page title: the display face, tracked and heavy, the hint in the
        // muted token under it.
        p.text(px + 16.0 * k, py + 16.0 * k, 2.6 * k, TEXT, self.title());
        p.text(px + 16.0 * k, py + 42.0 * k, 1.3 * k, TEXT_DIM, self.hint());

        let label_scale = 1.7 * k;
        for (i, (row, rect)) in rows.iter().zip(rects.iter()).enumerate() {
            let selected = i == self.cursor;
            p.rect(
                rect.x,
                rect.y + 2.0 * k,
                rect.w,
                rect.h - 4.0 * k,
                if selected { SELECTED_BG } else { ROW_BG },
            );
            if selected {
                // The selection marker is a bar on the leading edge, not a
                // highlight colour on the text: the text has to stay readable,
                // and a row whose label changes colour when picked reads as
                // disabled to about half the people who see it.
                p.rect(rect.x, rect.y + 2.0 * k, 3.0 * k, rect.h - 4.0 * k, ACCENT);
            }
            let text_y = rect.y + (rect.h - 7.0 * label_scale) / 2.0;
            p.text(
                rect.x + 14.0 * k,
                text_y,
                label_scale,
                if selected { TEXT } else { TEXT_DIM },
                &row.label,
            );
            if !row.value.is_empty() {
                // The value as a chip: a figure in the monospace face, a word in
                // the display face, and the stepping arrows only on the row they
                // would act on.
                let figure = is_figure(&row.value);
                let vw = if figure {
                    p.num_width(&row.value, label_scale)
                } else {
                    p.text_width(&row.value, label_scale)
                };
                let arrows = 9.0 * k;
                let right = rect.x + rect.w - 10.0 * k;
                let chip_x = right - vw - arrows * 2.0 - 8.0 * k;
                p.rect(
                    chip_x,
                    rect.y + 6.0 * k,
                    right - chip_x,
                    rect.h - 12.0 * k,
                    if selected {
                        [1.0, 1.0, 1.0, 0.06]
                    } else {
                        [1.0, 1.0, 1.0, 0.025]
                    },
                );
                let colour = if selected { ACCENT } else { TEXT_DIM };
                let vx = right - arrows - 4.0 * k - vw;
                if figure {
                    p.num(vx, text_y, label_scale, colour, &row.value);
                } else {
                    p.text(vx, text_y, label_scale, colour, &row.value);
                }
                if selected {
                    let cy = rect.y + rect.h / 2.0;
                    let a = 3.5 * k;
                    let lx = chip_x + 4.0 * k;
                    p.tri_aa((lx + a, cy - a), (lx + a, cy + a), (lx, cy), ACCENT);
                    let rx = right - 4.0 * k;
                    p.tri_aa((rx - a, cy - a), (rx - a, cy + a), (rx, cy), ACCENT);
                }
            }
        }

        if self.page == Page::Crosshair {
            self.preview(&mut p, settings, px + panel_w + 12.0 * k, py);
        }

        let footer_y = py + panel_h - FOOTER * k + 14.0 * k;
        p.rule(
            px + 16.0 * k,
            footer_y - 8.0 * k,
            panel_w - 32.0 * k,
            [1.0, 1.0, 1.0, 0.10],
            ACCENT,
        );
        p.text(
            px + 16.0 * k,
            footer_y,
            1.3 * k,
            TEXT_DIM,
            "< > CHANGES A VALUE",
        );
        p.text_right(
            px + panel_w - 16.0 * k,
            footer_y,
            1.3 * k,
            TEXT_DIM,
            if self.local {
                "SAVED ON THIS COMPUTER"
            } else {
                "SAVED ON THE NODE"
            },
        );
    }
}

impl Menu {
    /// The crosshair page's preview: the reticle over three surfaces — open sky,
    /// sunlit sandstone, a shadowed interior — at a little spread, with the share
    /// code and the last paste's verdict under it.
    ///
    /// Drawn by `Painter::crosshair_at`, the HUD's own reticle, at the HUD's own
    /// unit, so what this shows is what the match will show.
    fn preview(&self, p: &mut Painter, settings: &Settings, x: f32, y: f32) {
        let k = zoom(p.height());
        let tile = 120.0 * k;
        const SURFACES: [(&str, [f32; 4]); 3] = [
            ("SKY", [0.66, 0.80, 0.90, 1.0]),
            ("SANDSTONE", [0.78, 0.62, 0.40, 1.0]),
            ("SHADOW", [0.10, 0.11, 0.13, 1.0]),
        ];
        let (w, h) = (tile * 3.0 + 4.0 * k + 32.0 * k, (HEADER + 74.0) * k + tile);
        let x = x.min(p.width() - w - 8.0).max(8.0);
        p.rect(x, y, w, h, PANEL_BG);
        p.grid(x, y, w, h, 18.0 * k, theme::GRID);
        p.rect(x, y, w, 2.0, ACCENT);
        p.text(x + 16.0 * k, y + 18.0 * k, 2.0 * k, TEXT, "PREVIEW");
        let unit = crate::crosshair::hud_unit(p.height() as f64, settings.video.hud_scale as f64);
        for (i, (label, color)) in SURFACES.iter().enumerate() {
            let tx = x + 16.0 * k + i as f32 * (tile + 2.0 * k);
            let ty = y + (HEADER - 12.0) * k;
            p.rect(tx, ty, tile, tile, *color);
            p.text(tx + 6.0 * k, ty + tile - 14.0 * k, 1.1 * k, TEXT_DIM, label);
            p.crosshair_at(
                tx + tile / 2.0,
                ty + tile / 2.0,
                &settings.crosshair,
                0.012,
                unit as f32,
                false,
                false,
            );
        }
        let code = crate::crosshair::encode(settings.crosshair);
        let below = y + (HEADER - 12.0 + 14.0) * k + tile;
        // The share code is an identifier: monospace, so it can be read back.
        p.num(x + 16.0 * k, below, 1.5 * k, ACCENT, &code);
        if let Some((note, ok)) = &self.note {
            p.text(
                x + 16.0 * k,
                below + 22.0 * k,
                1.2 * k,
                if *ok {
                    TEXT_DIM
                } else {
                    [0.97, 0.32, 0.28, 0.95]
                },
                note,
            );
        }
    }
}

/// Apply one row's action to the settings, returning every key that changed.
///
/// A `Vec` and not one key, because a preset is not one key: stepping QUALITY
/// writes the individual rows under it, and returning only `KEY_QUALITY` would
/// persist a level whose knobs came back at their old values on the next start.
///
/// Returned rather than written here so the caller owns persistence: this
/// function is pure, which is what lets every one of the stepping rules below be
/// tested without a window, a GPU or a node.
///
/// `step` is +1 or -1. An action that is not a value ignores it — activating a
/// choice row with Enter steps it forwards, which is the behaviour that makes
/// one control work for both the keyboard and the mouse.
pub fn apply(action: Action, step: i32, settings: &mut Settings) -> Vec<&'static str> {
    use crate::settings::*;
    match action {
        // Keys live in `Controls`, not `Settings`; the caller binds and saves.
        Action::Resume
        | Action::Open(_)
        | Action::Back
        | Action::Quit
        | Action::Bind(_)
        | Action::ResetKeys => vec![],
        // Documents, not settings this client interprets: `Menu::step_loadout`.
        Action::LoadoutPick(..) | Action::AgentPick(_) => vec![],
        // Requests to the node, made by the app on a worker thread.
        Action::BuyKey | Action::OpenCase(_) | Action::BuyListing(_) => vec![],
        // The app owns the clipboard.
        Action::CrosshairPaste | Action::CrosshairCopy => vec![],
        // The app owns the recorder.
        Action::Record => vec![],
        Action::CrosshairPreset => {
            let presets = crate::crosshair::PRESETS;
            let code = crate::crosshair::encode(settings.crosshair);
            let at = presets.iter().position(|(_, p)| *p == code);
            let next = match at {
                Some(i) => cycle(&[0, 1, 2, 3, 4, 5], i, step),
                None => 0,
            };
            if let Ok(spec) = crate::crosshair::decode(presets[next].1) {
                set_crosshair(settings, spec);
            }
            crate::crosshair::KEYS.to_vec()
        }
        Action::CrosshairStyle => {
            settings.crosshair.style = cycle(&CrosshairStyle::ALL, settings.crosshair.style, step);
            vec![KEY_CROSSHAIR_STYLE]
        }
        Action::CrosshairColor => {
            // A custom colour (pasted, or set in the browser) steps onto the
            // named ones; there is no hex field to type into here.
            settings.crosshair.color =
                cycle(&CrosshairColor::NAMED, settings.crosshair.color, step);
            settings.crosshair = settings.crosshair.normalized();
            vec![KEY_CROSSHAIR_COLOR]
        }
        Action::CrosshairSize => {
            settings.crosshair.size = step_f64(settings.crosshair.size, step, 0.5, 1.0, 12.0);
            vec![KEY_CROSSHAIR_SIZE]
        }
        Action::CrosshairGap => {
            settings.crosshair.gap = step_f64(settings.crosshair.gap, step, 0.5, -5.0, 20.0);
            vec![KEY_CROSSHAIR_GAP]
        }
        Action::CrosshairThickness => {
            settings.crosshair.thickness =
                step_f64(settings.crosshair.thickness, step, 0.1, 0.2, 3.0);
            vec![KEY_CROSSHAIR_THICKNESS]
        }
        Action::CrosshairOutline => {
            settings.crosshair.outline = if settings.crosshair.outline > 0.0 {
                0.0
            } else {
                settings.crosshair_outline.max(0.1)
            };
            vec![KEY_CROSSHAIR_OUTLINE, KEY_CROSSHAIR_OUTLINE_THICKNESS]
        }
        Action::CrosshairOutlineWidth => {
            settings.crosshair_outline = step_f64(settings.crosshair_outline, step, 0.1, 0.1, 2.0);
            if settings.crosshair.outline > 0.0 {
                settings.crosshair.outline = settings.crosshair_outline;
            }
            vec![KEY_CROSSHAIR_OUTLINE_THICKNESS]
        }
        Action::CrosshairDot => {
            settings.crosshair.dot = !settings.crosshair.dot;
            vec![KEY_CROSSHAIR_DOT]
        }
        Action::CrosshairTStyle => {
            settings.crosshair.t_style = !settings.crosshair.t_style;
            vec![KEY_CROSSHAIR_T_STYLE]
        }
        Action::CrosshairDynamic => {
            settings.crosshair.dynamic = !settings.crosshair.dynamic;
            vec![KEY_CROSSHAIR_DYNAMIC]
        }
        Action::CrosshairAlpha => {
            settings.crosshair.alpha = step_f64(settings.crosshair.alpha, step, 0.05, 0.15, 1.0);
            vec![KEY_CROSSHAIR_ALPHA]
        }
        Action::Fullscreen => {
            // Windowed, borderless, exclusive — a cycle, since there is no order
            // to them that one direction would violate.
            const MODES: [(bool, bool); 3] = [(false, false), (true, false), (true, true)];
            let current = (
                settings.video.fullscreen,
                settings.video.fullscreen && settings.video.exclusive,
            );
            let (fullscreen, exclusive) = cycle(&MODES, current, step);
            settings.video.fullscreen = fullscreen;
            settings.video.exclusive = exclusive;
            vec![KEY_FULLSCREEN, KEY_DISPLAY_MODE]
        }
        Action::Monitor => {
            let count = crate::display::monitor_count() as u32;
            let all: Vec<u32> = (0..=count).collect();
            settings.video.monitor = cycle(&all, settings.video.monitor.min(count), step);
            // A mode belongs to a monitor; the next one's list may not have it.
            settings.video.exclusive_mode = (0, 0, 0);
            vec![KEY_MONITOR, KEY_EXCLUSIVE_MODE]
        }
        Action::ExclusiveMode => {
            let modes = crate::display::modes();
            settings.video.exclusive_mode =
                step_clamped(&modes, settings.video.exclusive_mode, step);
            vec![KEY_EXCLUSIVE_MODE]
        }
        Action::FrameLatency => {
            settings.video.frame_latency = (settings.video.frame_latency as i32 + step.signum())
                .clamp(FRAME_LATENCY_RANGE.0 as i32, FRAME_LATENCY_RANGE.1 as i32)
                as u32;
            vec![KEY_FRAME_LATENCY]
        }
        Action::Gpu => {
            let count = crate::gpu::adapters().len();
            let all: Vec<usize> = (0..=count).collect();
            settings.gpu.adapter = cycle(&all, settings.gpu.adapter.min(count), step);
            vec![KEY_GPU_ADAPTER]
        }
        Action::GraphicsApi => {
            settings.gpu.backend = cycle(
                &crate::gpu::BackendPref::available(),
                settings.gpu.backend,
                step,
            );
            vec![KEY_GPU_BACKEND]
        }
        Action::GpuPreference => {
            settings.gpu.low_power = !settings.gpu.low_power;
            vec![KEY_GPU_POWER]
        }
        // Handled by the app, which owns the process.
        Action::Restart => vec![],
        Action::Vsync => {
            settings.video.vsync = !settings.video.vsync;
            vec![KEY_VSYNC]
        }
        Action::ShowHitboxes => {
            settings.show_hitboxes = !settings.show_hitboxes;
            vec![KEY_SHOW_HITBOXES]
        }
        Action::GrenadeArc => {
            settings.grenade_arc = !settings.grenade_arc;
            vec![KEY_GRENADE_ARC]
        }
        Action::AutoRecord => {
            settings.auto_record = !settings.auto_record;
            vec![crate::settings::KEY_AUTO_RECORD]
        }
        Action::RadarScale => {
            let (lo, hi) = radar::SCALE_RANGE;
            settings.radar.scale = step_value(settings.radar.scale, step, 0.05, lo, hi);
            vec![radar::KEY_SCALE]
        }
        Action::RadarHudScale => {
            let (lo, hi) = radar::HUD_SCALE_RANGE;
            settings.radar.hud_scale = step_value(settings.radar.hud_scale, step, 0.05, lo, hi);
            vec![radar::KEY_HUD_SCALE]
        }
        Action::RadarIconScale => {
            let (lo, hi) = radar::ICON_SCALE_RANGE;
            settings.radar.icon_scale = step_value(settings.radar.icon_scale, step, 0.05, lo, hi);
            vec![radar::KEY_ICON_SCALE]
        }
        Action::RadarRotate => {
            settings.radar.rotate = !settings.radar.rotate;
            vec![radar::KEY_ROTATE]
        }
        Action::RadarCentered => {
            settings.radar.centered = !settings.radar.centered;
            vec![radar::KEY_CENTERED]
        }
        Action::RadarFullOnScores => {
            settings.radar.full_on_scores = !settings.radar.full_on_scores;
            vec![radar::KEY_FULL_ON_SCORES]
        }
        Action::RadarSoundPings => {
            settings.radar.sound_pings = !settings.radar.sound_pings;
            vec![radar::KEY_SOUND_PINGS]
        }
        Action::Quality => {
            let quality = cycle(&Quality::ALL, settings.video.quality, step);
            settings.video.apply_preset(quality);
            let mut keys = Video::PRESET_KEYS.to_vec();
            keys.push(KEY_ANTIALIAS);
            keys
        }
        Action::Fov => {
            settings.video.fov =
                step_value(settings.video.fov, step, 5.0, FOV_RANGE.0, FOV_RANGE.1);
            vec![KEY_FOV]
        }
        Action::Msaa => {
            // Only the counts this GPU grants, so the row never shows a value
            // the renderer would snap away from. Stepped from the *effective*
            // count for the same reason.
            let offered: Vec<u32> = crate::gpu::sample_counts()
                .iter()
                .copied()
                .filter(|c| MSAA_COUNTS.contains(c))
                .collect();
            settings.video.msaa = step_clamped(&offered, settings.video.samples(), step);
            vec![KEY_MSAA, KEY_ANTIALIAS]
        }
        Action::Anisotropy => {
            settings.video.anisotropy =
                step_clamped(&ANISOTROPY_LEVELS, settings.video.anisotropy, step);
            vec![KEY_ANISOTROPY]
        }
        Action::Textures => {
            settings.video.textures =
                step_clamped(&TextureQuality::ALL, settings.video.textures, step);
            vec![KEY_TEXTURES]
        }
        Action::Shadows => {
            settings.video.shadows = !settings.video.shadows;
            vec![KEY_SHADOWS]
        }
        Action::ShadowQuality => {
            settings.video.shadow_level =
                step_clamped(&ShadowLevel::ALL, settings.video.shadow_level, step);
            vec![KEY_SHADOW_QUALITY]
        }
        Action::MapLights => {
            settings.video.map_lights =
                step_clamped(&MAP_LIGHT_COUNTS, settings.video.map_lights, step);
            vec![KEY_MAP_LIGHTS]
        }
        Action::Bloom => {
            settings.video.bloom = step_value(
                settings.video.bloom,
                step,
                0.25,
                BLOOM_RANGE.0,
                BLOOM_RANGE.1,
            );
            vec![KEY_BLOOM]
        }
        Action::Sky => {
            settings.video.sky = !settings.video.sky;
            vec![KEY_SKY]
        }
        Action::Fxaa => {
            settings.video.fxaa = !settings.video.fxaa;
            vec![KEY_FXAA]
        }
        Action::Sharpen => {
            settings.video.sharpen = step_value(
                settings.video.sharpen,
                step,
                0.1,
                SHARPEN_RANGE.0,
                SHARPEN_RANGE.1,
            );
            vec![KEY_SHARPEN]
        }
        Action::Brightness => {
            settings.video.brightness = step_value(
                settings.video.brightness,
                step,
                0.05,
                BRIGHTNESS_RANGE.0,
                BRIGHTNESS_RANGE.1,
            );
            vec![KEY_BRIGHTNESS]
        }
        Action::FpsLimit => {
            // Clamped rather than wrapped, unlike the choice rows above. A cap is
            // an ordered scale with a meaningful end, and wrapping it means one
            // step past UNCAPPED lands on 360 — which is the row doing the
            // opposite of what the player just asked for.
            let current = FPS_LIMITS
                .iter()
                .position(|c| *c == settings.video.fps_limit)
                .unwrap_or(0);
            let next =
                (current as i32 + step.signum().max(-1)).clamp(0, FPS_LIMITS.len() as i32 - 1);
            settings.video.fps_limit = FPS_LIMITS[next as usize];
            vec![KEY_FPS_LIMIT]
        }
        Action::RenderScale => {
            // Discrete steps rather than a continuous slider: the render target
            // is reallocated on every change, and a value that lands on 73%
            // helps nobody.
            const SCALES: [f32; 7] = [0.5, 0.75, 0.9, 1.0, 1.25, 1.5, 2.0];
            let current = SCALES
                .iter()
                .position(|s| (*s - settings.video.render_scale).abs() < 0.01)
                .unwrap_or(SCALES.len() - 1);
            let next = (current as i32 + step.signum().max(-1)).clamp(0, SCALES.len() as i32 - 1);
            settings.video.render_scale = SCALES[next as usize];
            vec![KEY_RENDER_SCALE]
        }
        Action::Sensitivity => {
            settings.sensitivity = step_value(settings.sensitivity, step, 0.05, 0.05, 10.0);
            vec![KEY_SENSITIVITY]
        }
    }
}

/// What a bind row shows: the primary key and the alternate, or `-` for none.
fn bound_keys(keys: &Controls, action: controls::Action) -> String {
    let codes = keys.keys(action);
    if codes.is_empty() {
        return "-".to_string();
    }
    codes
        .iter()
        .map(|c| controls::key_label(c))
        .collect::<Vec<_>>()
        .join(" / ")
}

fn on_off(on: bool) -> String {
    if on { "ON" } else { "OFF" }.to_string()
}

fn percent_or_off(v: f32) -> String {
    if v <= 0.001 {
        "OFF".to_string()
    } else {
        format!("{:.0}%", v * 100.0)
    }
}

fn display_mode_label(video: &crate::settings::Video) -> &'static str {
    match (video.fullscreen, video.exclusive) {
        (false, _) => "WINDOWED",
        (true, false) => "BORDERLESS",
        (true, true) => "EXCLUSIVE",
    }
}

/// Step an ordered list without wrapping: for scales with a meaningful end,
/// where one step past the top landing on the bottom would do the opposite of
/// what was asked.
fn step_clamped<T: Copy + PartialEq>(all: &[T], current: T, step: i32) -> T {
    if all.is_empty() {
        return current;
    }
    let at = all.iter().position(|v| *v == current).unwrap_or(0) as i32;
    let next = (at + step.signum()).clamp(0, all.len() as i32 - 1);
    all[next as usize]
}

/// Step through a fixed list, wrapping. Wrapping and not clamping, because a
/// choice row is a cycle: five colours with no way back from the last one would
/// need a second key to mean "the other direction", which is what `step` is for
/// on the *keyboard* and what the mouse does not have.
fn cycle<T: Copy + PartialEq>(all: &[T], current: T, step: i32) -> T {
    if all.is_empty() {
        return current;
    }
    let n = all.len() as i32;
    let at = all.iter().position(|v| *v == current).unwrap_or(0) as i32;
    let next = ((at + step.signum()) % n + n) % n;
    all[next as usize]
}

/// Replace the whole crosshair — a preset or a pasted code — keeping the
/// outline width in step so the width row shows what is drawn.
pub fn set_crosshair(settings: &mut Settings, spec: crate::settings::Crosshair) {
    let spec = spec.normalized();
    if spec.outline > 0.0 {
        settings.crosshair_outline = spec.outline;
    }
    settings.crosshair = spec;
}

/// `step_value` for the crosshair's f64 fields, normalized onto the spec's own
/// quanta so the menu can never hold a value a share code cannot carry.
fn step_f64(current: f64, step: i32, size: f64, min: f64, max: f64) -> f64 {
    let next = current + size * step.signum() as f64;
    let snapped = ((next / size) + 0.5).floor() * size;
    // Through the quantizer: 0.1 * 7 is 0.7000000000000001, 7 / 10 is 0.7.
    let k = (1.0 / size).round();
    ((snapped.clamp(min, max) * k + 0.5).floor()) / k
}

/// Step a number and clamp it. Rounded to the step, so a value nudged up and
/// back down lands on exactly where it started rather than drifting by float
/// error into `0.7999999`, which is then what the menu prints.
fn step_value(current: f32, step: i32, size: f32, min: f32, max: f32) -> f32 {
    let next = current + size * step.signum() as f32;
    let snapped = (next / size).round() * size;
    snapped.clamp(min, max)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::settings::{CrosshairColor, KEY_CROSSHAIR_COLOR};

    fn menu() -> (Menu, Settings) {
        let m = Menu {
            open: true,
            ..Default::default()
        };
        (m, Settings::default())
    }

    #[test]
    fn escape_walks_out_one_page_at_a_time() {
        // Straight to the game from three pages in is how you lose a setting you
        // were halfway through changing.
        let (mut m, _) = menu();
        m.page = Page::Video;
        assert!(!m.escape(), "a sub-page closed the whole menu");
        assert_eq!(m.page, Page::Root);
        assert!(m.escape());
        assert!(!m.open);
    }

    #[test]
    fn the_cursor_wraps_and_never_leaves_the_list() {
        let (mut m, s) = menu();
        let count = m.rows(&s, &Controls::default(), false).len();
        m.move_cursor(-1, count);
        assert_eq!(m.cursor(), count - 1, "up from the top wraps to the bottom");
        m.move_cursor(1, count);
        assert_eq!(m.cursor(), 0);
        // And a zero-length list is a no-op rather than a modulo by zero.
        m.move_cursor(1, 0);
    }

    #[test]
    fn opening_the_menu_always_starts_at_the_top() {
        let (mut m, _) = menu();
        m.page = Page::Crosshair;
        m.close();
        m.toggle();
        assert_eq!(m.page, Page::Root);
        assert_eq!(m.cursor(), 0);
    }

    #[test]
    fn a_click_lands_on_the_row_it_is_drawn_over() {
        // The bug this exists to prevent: layout and hit-testing drifting apart,
        // so clicking a row activates its neighbour. Both read `rows_at`.
        let (mut m, s) = menu();
        let count = m.rows(&s, &Controls::default(), false).len();
        let rects = m.rows_at(count, 1920.0, 1080.0);
        for (i, rect) in rects.iter().enumerate() {
            let (cx, cy) = (rect.x + rect.w / 2.0, rect.y + rect.h / 2.0);
            m.hover(cx, cy, count, 1920.0, 1080.0);
            assert_eq!(m.cursor(), i);
            assert_eq!(m.hit(count, 1920.0, 1080.0), Some(i));
        }
    }

    #[test]
    fn a_click_outside_the_panel_hits_nothing() {
        let (mut m, s) = menu();
        let count = m.rows(&s, &Controls::default(), false).len();
        m.hover(4.0, 4.0, count, 1920.0, 1080.0);
        assert_eq!(m.hit(count, 1920.0, 1080.0), None);
    }

    #[test]
    fn a_choice_cycles_in_both_directions_and_wraps() {
        let (_, mut s) = menu();
        assert_eq!(
            apply(Action::CrosshairColor, 1, &mut s),
            vec![KEY_CROSSHAIR_COLOR]
        );
        assert_eq!(s.crosshair.color, CrosshairColor::Green);
        apply(Action::CrosshairColor, -1, &mut s);
        assert_eq!(s.crosshair.color, CrosshairColor::White);
        // Backwards off the front wraps to the end rather than sticking.
        apply(Action::CrosshairColor, -1, &mut s);
        assert_eq!(s.crosshair.color, CrosshairColor::Red);
    }

    #[test]
    fn a_number_clamps_at_both_ends_and_snaps_to_its_step() {
        let (_, mut s) = menu();
        for _ in 0..50 {
            apply(Action::CrosshairSize, 1, &mut s);
        }
        assert_eq!(s.crosshair.size, 12.0);
        for _ in 0..100 {
            apply(Action::CrosshairSize, -1, &mut s);
        }
        assert_eq!(s.crosshair.size, 1.0);
        // Up then down returns exactly, rather than drifting into a value the
        // menu then prints as 2.9000001.
        apply(Action::CrosshairSize, 1, &mut s);
        apply(Action::CrosshairSize, -1, &mut s);
        assert_eq!(s.crosshair.size, 1.0);
    }

    #[test]
    fn the_render_scale_clamps_rather_than_wrapping() {
        // The one choice row that must *not* wrap: stepping past 100% round to
        // 50% would quarter the resolution of somebody trying to raise it.
        let (_, mut s) = menu();
        for _ in 0..10 {
            apply(Action::RenderScale, 1, &mut s);
        }
        assert_eq!(s.video.render_scale, 2.0);
        for _ in 0..10 {
            apply(Action::RenderScale, -1, &mut s);
        }
        assert_eq!(s.video.render_scale, 0.5);
    }

    #[test]
    fn a_toggle_ignores_the_direction() {
        let (_, mut s) = menu();
        let before = s.video.vsync;
        apply(Action::Vsync, -1, &mut s);
        assert_eq!(s.video.vsync, !before);
        apply(Action::Vsync, 1, &mut s);
        assert_eq!(s.video.vsync, before);
    }

    #[test]
    fn navigation_actions_change_nothing_and_save_nothing() {
        let (_, mut s) = menu();
        for action in [
            Action::Resume,
            Action::Back,
            Action::Quit,
            Action::Open(Page::Video),
        ] {
            assert!(apply(action, 1, &mut s).is_empty());
        }
        assert_eq!(s.crosshair.size, Settings::default().crosshair.size);
    }

    #[test]
    fn from_the_front_end_the_root_is_settings_with_nothing_to_leave() {
        let (mut m, s) = menu();
        m.front = true;
        m.loadout.weapons.push(LoadoutWeapon::default());
        m.store_available = true;
        let rows = m.rows(&s, &Controls::default(), false);
        assert_eq!(rows[0].label, "BACK");
        assert_eq!(rows[0].action, Action::Resume);
        assert!(rows.iter().all(|r| r.action != Action::Quit));
        assert!(rows.iter().all(|r| !matches!(
            r.action,
            Action::Open(Page::Loadout | Page::Store | Page::Market)
        )));
        assert_eq!(m.title(), "SETTINGS");
    }

    #[test]
    fn stepping_a_weapon_writes_both_sides_and_wraps() {
        let mut table = LoadoutTable::default();
        for (id, side) in [("assault", "any"), ("raider", "t"), ("lancer", "ct")] {
            table.weapons.push(LoadoutWeapon {
                id: id.into(),
                name: id.to_uppercase(),
                slot: "primary".into(),
                side: side.into(),
            });
        }
        // T is offered assault and raider; CT never sees raider.
        let (key, raw) = table.step_weapon(0, 0, 1).expect("something to step to");
        assert_eq!(key, "hassault.loadout");
        let doc: serde_json::Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(doc["t"]["primary"], "raider");
        assert!(doc["ct"].is_object());
        assert_eq!(table.picked(0, 0).unwrap().id, "raider");
        assert_eq!(table.picked(1, 0).unwrap().id, "assault");
        table.step_weapon(0, 0, 1);
        assert_eq!(table.picked(0, 0).unwrap().id, "assault");
        // A slot with nothing in it has nothing to step to.
        assert!(table.step_weapon(0, 1, 1).is_none());
    }

    #[test]
    fn leaving_says_which_thing_it_leaves() {
        let (m, s) = menu();
        let solo = m
            .rows(&s, &Controls::default(), false)
            .pop()
            .expect("a last row")
            .label;
        let match_ = m
            .rows(&s, &Controls::default(), true)
            .pop()
            .expect("a last row")
            .label;
        assert_eq!(solo, "QUIT");
        assert_eq!(match_, "LEAVE MATCH");
    }

    #[test]
    fn every_key_the_native_client_acts_on_has_a_row_and_push_to_talk_is_up_front() {
        let (mut m, s) = menu();
        let keys = Controls::default();
        let mut listed = Vec::new();
        for group in KeyGroup::ALL {
            m.page = Page::Keys(group);
            let rows = m.rows(&s, &keys, false);
            assert!(
                rows.len() * ROW_H as usize + 104 < 720,
                "{group:?} overflows 720p"
            );
            listed.extend(rows.iter().filter_map(|r| match r.action {
                Action::Bind(a) => Some(a),
                _ => None,
            }));
        }
        for (action, name, _) in controls::DEFAULTS {
            let pane_only = matches!(name, &"ping" | &"drop");
            assert_eq!(listed.contains(action), !pane_only, "{name}");
        }
        m.page = Page::Controls;
        let ptt = m
            .rows(&s, &keys, false)
            .into_iter()
            .find(|r| r.action == Action::Bind(controls::Action::Voice))
            .expect("push to talk on the controls page");
        assert_eq!(ptt.value, "V");
        m.listening = Some(controls::Action::Voice);
        let rows = m.rows(&s, &keys, false);
        assert!(rows.iter().any(|r| r.value == "PRESS A KEY"));
        m.page = Page::Keys(KeyGroup::Combat);
        // Escape while waiting for a key cancels the wait, then steps up.
        assert!(!m.escape());
        assert_eq!((m.page, m.listening), (Page::Keys(KeyGroup::Combat), None));
        assert!(!m.escape());
        assert_eq!(m.page, Page::Controls);
    }

    #[test]
    fn every_label_is_in_the_font() {
        // A missing glyph draws *nothing* — no box, no fallback — so a `›` in a
        // label is an invisible column and a `←` in the footer is a sentence
        // that starts mid-word. Both shipped, and both looked like a layout bug
        // rather than a character the 5×7 font has never had.
        let (mut m, s) = menu();
        for page in [
            Page::Root,
            Page::Crosshair,
            Page::Video,
            Page::Advanced,
            Page::Display,
            Page::Controls,
            Page::Keys(KeyGroup::Movement),
            Page::Keys(KeyGroup::Combat),
            Page::Keys(KeyGroup::Utility),
            Page::Keys(KeyGroup::Communication),
        ] {
            m.page = page;
            for row in m.rows(&s, &Controls::default(), true) {
                for ch in row.label.chars().chain(row.value.chars()) {
                    assert!(crate::hud::has_glyph(ch), "{page:?}: no glyph for {ch:?}");
                }
            }
            for ch in m.title().chars().chain(m.hint().chars()) {
                assert!(crate::hud::has_glyph(ch), "{page:?}: no glyph for {ch:?}");
            }
        }
    }

    #[test]
    fn every_page_draws_something_and_a_closed_menu_draws_nothing() {
        let (mut m, s) = menu();
        for page in [
            Page::Root,
            Page::Crosshair,
            Page::Video,
            Page::Advanced,
            Page::Display,
            Page::Controls,
            Page::Keys(KeyGroup::Movement),
            Page::Keys(KeyGroup::Combat),
            Page::Keys(KeyGroup::Utility),
            Page::Keys(KeyGroup::Communication),
        ] {
            m.page = page;
            let mut out = Vec::new();
            m.build(
                &s,
                &Controls::default(),
                false,
                1920.0,
                1080.0,
                None,
                &mut out,
            );
            assert!(!out.is_empty(), "{page:?} drew nothing");
            // Every vertex inside clip space, or the panel is off screen.
            assert!(out
                .iter()
                .all(|v| v.position[0].abs() <= 1.5 && v.position[1].abs() <= 1.5));
        }
        m.close();
        let mut out = Vec::new();
        m.build(
            &s,
            &Controls::default(),
            false,
            1920.0,
            1080.0,
            None,
            &mut out,
        );
        assert!(out.is_empty());
    }

    #[test]
    fn a_preset_replaces_the_whole_crosshair_and_saves_every_row() {
        let (_, mut s) = menu();
        let keys = apply(Action::CrosshairPreset, 1, &mut s);
        assert_eq!(keys, crate::crosshair::KEYS.to_vec());
        // The default is the first preset, so one step is the second.
        let code = crate::crosshair::encode(s.crosshair);
        assert_eq!(code, crate::crosshair::PRESETS[1].1);
    }

    #[test]
    fn turning_the_outline_off_and_on_keeps_its_width() {
        let (_, mut s) = menu();
        apply(Action::CrosshairOutlineWidth, 1, &mut s);
        let width = s.crosshair.outline;
        assert!((width - 0.4).abs() < 1e-9);
        apply(Action::CrosshairOutline, 1, &mut s);
        assert_eq!(s.crosshair.outline, 0.0);
        apply(Action::CrosshairOutline, 1, &mut s);
        assert_eq!(s.crosshair.outline, width);
    }
}
