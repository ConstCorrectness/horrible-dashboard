/**
 * Jump Course (`hd_jump`) stage catalog, zone detection, goal completion, and
 * live movement technique helpers.
 *
 * Mirrors `jumpStages` in `backend/modules/hassault/maps/hd_jump.json` (checked
 * by `__tests__/jump-course.test.ts` so both stay in exact sync).
 */

export type JumpStageColor = 'lime' | 'orange' | 'cyan' | 'magenta' | 'gold';

export interface JumpStageWarp {
  x: number;
  y: number;
  z: number;
  yaw: number;
}

export interface JumpStageGoal {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  minZ: number;
}

export interface JumpStage {
  id: string;
  number: number;
  name: string;
  color: JumpStageColor;
  technique: string;
  hint: string;
  recommendedWeapon: string;
  warp: JumpStageWarp;
  bounds: [number, number, number, number];
  goal: JumpStageGoal;
}

export const HD_JUMP_HUB_WARP: JumpStageWarp & { label: string } = {
  label: 'Hub',
  x: 112,
  y: 112,
  z: 4,
  yaw: 45,
};

export const HD_JUMP_STAGES: readonly JumpStage[] = [
  {
    id: 's1_fundamentals',
    number: 1,
    name: 'Fundamentals',
    color: 'lime',
    technique: '+1c Step / +2..+4c Jump / 6..12c Gaps',
    hint: 'Walk straight over +1c. Standing jumps cap at +4c (orange +5c needs Ctrl).',
    recommendedWeapon: 'Rifle',
    warp: { x: 33, y: 41, z: 4, yaw: 0 },
    bounds: [22, 18, 172, 68],
    goal: { x0: 158, y0: 34, x1: 170, y1: 48, minZ: 13.5 },
  },
  {
    id: 's2_crouch',
    number: 2,
    name: 'Crouch-Jump & Duck',
    color: 'orange',
    technique: '+5c Knee-Tuck / Real 5c Ceilings',
    hint: 'Jump, then hold Ctrl in mid-air to tuck +1c onto orange ledges and through real 5c beams.',
    recommendedWeapon: 'Knife',
    warp: { x: 182, y: 32, z: 4, yaw: 0 },
    bounds: [162, 18, 228, 68],
    goal: { x0: 174, y0: 46, x1: 179, y1: 66, minZ: 22.5 },
  },
  {
    id: 's3_airstrafe',
    number: 3,
    name: 'Knife Boost & Air-Strafe',
    color: 'cyan',
    technique: '15c Knife LJ / 90° & 180° Wraps',
    hint: 'Hold Knife (1.10x) for 15c LJ. Release W and steer A/D with smooth mouse yaw around walls.',
    recommendedWeapon: 'Knife',
    warp: { x: 183, y: 91, z: 6, yaw: 0 },
    bounds: [162, 80, 226, 170],
    goal: { x0: 197, y0: 144, x1: 212, y1: 162, minZ: 3.5 },
  },
  {
    id: 's4_bhop',
    number: 4,
    name: 'Bhop Chain Runway',
    color: 'cyan',
    technique: '3x 15c (+1c) -> 16c Flat Trophy',
    hint: 'Hold A or D and jump within 250ms of landing to trigger CHAIN (22.5 c/s overspeed).',
    recommendedWeapon: 'Knife',
    warp: { x: 216, y: 203, z: 6, yaw: 180 },
    bounds: [82, 180, 230, 220],
    goal: { x0: 84, y0: 190, x1: 101, y1: 216, minZ: 8.5 },
  },
  {
    id: 's5_ladders',
    number: 5,
    name: 'Ladders & Safe-Fall',
    color: 'lime',
    technique: 'Ladder Catch / Launch / Water Plunge',
    hint: 'Press Space on a ladder to launch. Plunge from z=22 into the cyan basin ring for 0 damage.',
    recommendedWeapon: 'Knife',
    warp: { x: 57, y: 147, z: 14, yaw: 180 },
    bounds: [24, 112, 88, 160],
    goal: { x0: 26, y0: 114, x1: 44, y1: 134, minZ: 21.5 },
  },
  {
    id: 's6_shootjump',
    number: 6,
    name: 'Shoot-Jump / Recoil Lab',
    color: 'magenta',
    technique: '+7 Scout / +9 Sniper / +10 SG / 22c',
    hint: 'Look straight down (-89°), jump, fire UNCROUTCHED first, then hold Ctrl for max kickback.',
    recommendedWeapon: 'Shotgun / Sniper',
    warp: { x: 35, y: 82, z: 4, yaw: 0 },
    bounds: [24, 66, 162, 106],
    goal: { x0: 86, y0: 72, x1: 100, y1: 92, minZ: 29.5 },
  },
  {
    id: 's7_spire',
    number: 7,
    name: 'The Spire',
    color: 'gold',
    technique: '+4/+4 Lime -> +5/+5 Orange -> +8c',
    hint: 'Climb standing steps, crouch-jump the orange ledges, then shoot-jump up to the gold crown.',
    recommendedWeapon: 'Shotgun',
    warp: { x: 106, y: 128, z: 4, yaw: 0 },
    bounds: [104, 104, 152, 152],
    goal: { x0: 122, y0: 122, x1: 134, y1: 134, minZ: 29.5 },
  },
  {
    id: 's8_combo',
    number: 8,
    name: 'Master Combo Vault',
    color: 'gold',
    technique: '26c Flat: Bhop + Diagonal Shotgun',
    hint: 'Chain a 22.5 c/s bhop off the trophy deck, whip 180° / -35°, fire Shotgun, tuck Ctrl.',
    recommendedWeapon: 'Shotgun',
    warp: { x: 92, y: 203, z: 9, yaw: 180 },
    bounds: [32, 188, 84, 218],
    goal: { x0: 34, y0: 190, x1: 58, y1: 216, minZ: 8.5 },
  },
];

export const JUMP_STAGE_PALETTE: Record<
  JumpStageColor,
  { hex: string; bg: string; border: string }
> = {
  lime: { hex: '#4ade80', bg: 'rgba(34, 197, 94, 0.16)', border: 'rgba(74, 222, 128, 0.4)' },
  orange: { hex: '#fb923c', bg: 'rgba(249, 115, 22, 0.16)', border: 'rgba(251, 146, 60, 0.4)' },
  cyan: { hex: '#22d3ee', bg: 'rgba(6, 182, 212, 0.16)', border: 'rgba(34, 211, 238, 0.4)' },
  magenta: { hex: '#f472b6', bg: 'rgba(236, 72, 153, 0.16)', border: 'rgba(244, 114, 182, 0.4)' },
  gold: { hex: '#facc15', bg: 'rgba(234, 179, 8, 0.16)', border: 'rgba(250, 204, 21, 0.45)' },
};

/** Return the Jump Course stage enclosing `(x, y, z)`, checking narrower stages first. */
export function stageAt(x: number, y: number, _z: number): JumpStage | null {
  // Check Stage 8 (Master Combo Vault) before Stage 4 because x=82..84 touches S4's takeoff edge.
  const order = [7, 6, 0, 1, 2, 3, 4, 5];
  for (const idx of order) {
    const stage = HD_JUMP_STAGES[idx];
    const [x0, y0, x1, y1] = stage.bounds;
    if (x >= x0 && x <= x1 && y >= y0 && y <= y1) {
      return stage;
    }
  }
  return null;
}

/** Return a newly completed stage if the player is grounded on its goal pad. */
export function checkStageGoal(
  x: number,
  y: number,
  z: number,
  onGround: boolean,
  completed: ReadonlySet<string>,
): JumpStage | null {
  if (!onGround) return null;
  for (const stage of HD_JUMP_STAGES) {
    if (completed.has(stage.id)) continue;
    const g = stage.goal;
    if (x >= g.x0 && x <= g.x1 && y >= g.y0 && y <= g.y1 && z >= g.minZ) {
      return stage;
    }
  }
  return null;
}

/** Resolve a `stage <query>` console target (`"hub"`, `"0"`, `"1".."8"`, id, or name). */
export function findStageWarp(
  query: string,
): (JumpStageWarp & { label: string; stageId?: string }) | null {
  const clean = query.trim().toLowerCase();
  if (!clean || clean === 'hub' || clean === '0' || clean === 'spawn') {
    return { ...HD_JUMP_HUB_WARP };
  }
  const num = Number(clean);
  if (Number.isInteger(num) && num >= 1 && num <= HD_JUMP_STAGES.length) {
    const s = HD_JUMP_STAGES[num - 1];
    return { label: `Stage ${s.number}: ${s.name}`, stageId: s.id, ...s.warp };
  }
  const match = HD_JUMP_STAGES.find(
    (s) =>
      s.id.toLowerCase() === clean ||
      s.name.toLowerCase().includes(clean) ||
      `s${s.number}` === clean,
  );
  if (!match) return null;
  return { label: `Stage ${match.number}: ${match.name}`, stageId: match.id, ...match.warp };
}

/** Short label for the active movement technique shown beside the speedometer. */
export function activeTechniqueTag(state: {
  speed: number;
  onGround: boolean;
  crouch: number;
  chainWindow: number;
  holdingKnife: boolean;
  inWater?: boolean;
  onLadder?: boolean;
}): string | null {
  if (state.onLadder) return 'LADDER';
  if (state.inWater) return 'WATER';
  if (state.speed >= 23.0 && !state.onGround) return 'RECOIL BOOST';
  if (state.chainWindow > 0 || (state.speed >= 20.5 && !state.onGround)) return 'CHAIN 22.5';
  if (!state.onGround && state.crouch > 0.35) return 'CROUCH-TUCK';
  if (state.holdingKnife && state.speed >= 18.2) return 'KNIFE 1.1x';
  return null;
}
