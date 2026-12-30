import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  HD_JUMP_STAGES,
  activeTechniqueTag,
  checkStageGoal,
  findStageWarp,
  stageAt,
} from '../jump-course';

describe('hd_jump course catalog and helpers', () => {
  it('matches backend/modules/hassault/maps/hd_jump.json jumpStages exactly', () => {
    const mapPath = resolve(
      __dirname,
      '../../../../../../backend/modules/hassault/maps/hd_jump.json',
    );
    const json = JSON.parse(readFileSync(mapPath, 'utf-8'));
    expect(HD_JUMP_STAGES).toEqual(json.jumpStages);
  });

  it('detects stages by position and prefers Stage 8 over Stage 4 overlap', () => {
    expect(stageAt(33, 41, 4)?.id).toBe('s1_fundamentals');
    expect(stageAt(190, 56, 19)?.id).toBe('s2_crouch');
    expect(stageAt(190, 125, 5)?.id).toBe('s3_airstrafe');
    expect(stageAt(210, 203, 6)?.id).toBe('s4_bhop');
    expect(stageAt(83, 203, 9)?.id).toBe('s8_combo');
    expect(stageAt(128, 128, 30)?.id).toBe('s7_spire');
  });

  it('marks stage goals complete only when grounded at target height', () => {
    const cleared = new Set<string>();
    expect(checkStageGoal(164, 41, 14, false, cleared)).toBeNull();
    const s1 = checkStageGoal(164, 41, 14, true, cleared);
    expect(s1?.id).toBe('s1_fundamentals');
    cleared.add(s1!.id);
    expect(checkStageGoal(164, 41, 14, true, cleared)).toBeNull();
  });

  it('resolves stage warps by number, hub, id, and name', () => {
    expect(findStageWarp('hub')?.x).toBe(112);
    expect(findStageWarp('1')?.stageId).toBe('s1_fundamentals');
    expect(findStageWarp('8')?.stageId).toBe('s8_combo');
    expect(findStageWarp('spire')?.stageId).toBe('s7_spire');
    expect(findStageWarp('nonexistent')).toBeNull();
  });

  it('tags active movement techniques cleanly', () => {
    expect(
      activeTechniqueTag({
        speed: 26,
        onGround: false,
        crouch: 0,
        chainWindow: 0,
        holdingKnife: false,
      }),
    ).toBe('RECOIL BOOST');
    expect(
      activeTechniqueTag({
        speed: 19,
        onGround: true,
        crouch: 0,
        chainWindow: 0.15,
        holdingKnife: true,
      }),
    ).toBe('CHAIN 22.5');
    expect(
      activeTechniqueTag({
        speed: 19,
        onGround: false,
        crouch: 1,
        chainWindow: 0,
        holdingKnife: false,
      }),
    ).toBe('CROUCH-TUCK');
    expect(
      activeTechniqueTag({
        speed: 19.5,
        onGround: true,
        crouch: 0,
        chainWindow: 0,
        holdingKnife: true,
      }),
    ).toBe('KNIFE 1.1x');
  });
});
