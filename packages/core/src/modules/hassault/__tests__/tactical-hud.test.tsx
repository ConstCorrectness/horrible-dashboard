import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import type { TacticalSpec } from '../api';
import type { PlayerRow, SelfState } from '../net';
import { BuyMenu } from '../panels/BuyMenu';
import { Scoreboard } from '../panels/Scoreboard';
import { SpectatorHud } from '../panels/SpectatorHud';
import {
  HitConfirmReticle,
  TacticalTopBar,
  VitalityHud,
  WeaponDockHud,
} from '../panels/TacticalHud';

function makeRow(overrides: Partial<PlayerRow>): PlayerRow {
  return {
    id: 'p1',
    name: 'Operator',
    team: 0,
    x: 0,
    y: 0,
    z: 0,
    yaw: 0,
    pitch: 0,
    ground: true,
    stale: false,
    rtt: 20,
    hp: 100,
    alive: true,
    weapon: 2,
    kills: 0,
    assists: 0,
    deaths: 0,
    bot: false,
    crouch: 0,
    ...overrides,
  };
}

function makeSelf(overrides: Partial<SelfState> = {}): SelfState {
  return {
    hp: 86,
    armour: 94,
    helmet: true,
    alive: true,
    weapon: 2,
    ammo: 17,
    reserve: 80,
    reloading: false,
    reloadIn: 0,
    respawnIn: 0,
    protected: false,
    kills: 3,
    deaths: 1,
    hits: [],
    ...overrides,
  } as SelfState;
}

describe('CS2 Tactical HUD & Scoreboard', () => {
  it('renders TacticalTopBar with team scores, alive pips, round clock, and planted C4 urgency', () => {
    const html = renderToString(
      <TacticalTopBar
        online={true}
        mode={{ id: 'defuse', name: 'Bomb Defusal', scoreLabel: 'Rounds', teams: true }}
        state={{
          phase: 'live',
          round: 5,
          phaseIn: 32,
          bomb: { state: 'planted', site: 'B', fuseIn: 18 },
        }}
        mine={{ attacking: false }}
        scores={[3, 1]}
        peers={[
          makeRow({ id: 'p1', name: 'Alpha', team: 0, kills: 4, deaths: 1 }),
          makeRow({ id: 'p2', name: 'Bravo', team: 1, kills: 2, deaths: 3 }),
        ]}
        selfId="p2"
        myTeam={1}
        objective={null}
      />,
    );
    expect(html.replace(/<!-- -->/g, '')).toContain('C4 0:18');
    expect(html).toContain('B');
    expect(html).toContain('HALON');
    expect(html).toContain('ARC');
  });

  it('renders VitalityHud with HP, Kevlar+Helmet badge, cash, freeze pill, and emerald bhop speed pill', () => {
    const html = renderToString(
      <VitalityHud
        you={makeSelf({
          hp: 86,
          armour: 94,
          helmet: true,
          mode: { money: 4350, canBuy: true, buyIn: 14 },
        })}
        speed={22.4}
        crouch={0}
        onGround={true}
        frozen={true}
        buyKeyLabel="B"
      />,
    );
    expect(html).toContain('86');
    expect(html).toContain('94');
    expect(html).toContain('KEVLAR+HELM');
    expect(html).toContain('$4,350');
    expect(html).toContain('22.4');
    expect(html).toContain('BOOST');
    expect(html).toContain('FREEZE');
  });

  it('renders WeaponDockHud with CS slot order, SILENCED pill, magazine strip, utility slots, and C4 badge', () => {
    const weapons = [
      {
        id: 'knife',
        name: 'Combat Knife',
        damage: 55,
        headMultiplier: 1,
        rpm: 120,
        interval: 0.5,
        mag: 0,
        reserve: 0,
        reloadTime: 0,
        spread: 0,
        pellets: 1,
        range: 4.5,
        auto: false,
        kickback: 0,
        zoomLevels: [],
        hipfireSpread: 0,
      },
      {
        id: 'pistol',
        name: 'Service Pistol',
        damage: 28,
        headMultiplier: 4,
        rpm: 400,
        interval: 0.15,
        mag: 12,
        reserve: 36,
        reloadTime: 1.8,
        spread: 0.01,
        pellets: 1,
        range: 140,
        auto: false,
        kickback: 1,
        zoomLevels: [],
        hipfireSpread: 0.01,
      },
      {
        id: 'lancer_s',
        name: 'HALON Lancer-S',
        damage: 38,
        headMultiplier: 3.45,
        rpm: 600,
        interval: 0.1,
        mag: 20,
        reserve: 80,
        reloadTime: 2.2,
        spread: 0.005,
        pellets: 1,
        range: 200,
        auto: true,
        kickback: 1.5,
        zoomLevels: [],
        hipfireSpread: 0.005,
        suppressed: true,
      },
    ];
    const html = renderToString(
      <WeaponDockHud
        you={makeSelf({
          weapon: 2,
          ammo: 17,
          reserve: 80,
          slots: { primary: 2, secondary: 1, melee: 0 },
          held: [0, 1, 2],
          mode: { carrying: true, hasKit: true },
        })}
        weapon={weapons[2]}
        weapons={weapons}
        tacticals={[{ id: 'smoke', name: 'Smoke' } as unknown as TacticalSpec]}
        nadeCounts={{ smoke: 1 }}
        selectedNade={0}
        nadeEquipped={false}
        roundKillCount={3}
      />,
    );
    expect(html).toContain('HALON Lancer-S');
    expect(html).toContain('SILENCED');
    expect(html).toContain('17');
    expect(html).toContain('80');
    expect(html).toContain('C4 EXPLOSIVE');
    expect(html).toContain('DEFUSE KIT');
    expect(html).toContain('3K');
  });

  it('enforces teammate-only economy privacy on the split Scoreboard', () => {
    const html = renderToString(
      <Scoreboard
        mapName="hd_dust2"
        mode={{ id: 'defuse', name: 'Bomb Defusal', scoreLabel: 'Rounds', teams: true }}
        state={{ round: 11, phase: 'freeze', lossStreak: [2, 0] }}
        mine={{
          money: 3900,
          hasKit: true,
          teammates: {
            me: { money: 3900, armour: 100, helmet: true, hasKit: true },
            ally: { money: 2450, armour: 100, helmet: false, hasKit: false },
          },
        }}
        scores={[4, 6]}
        peers={[
          makeRow({ id: 'me', name: 'MeCT', team: 1, kills: 8, assists: 3, deaths: 2 }),
          makeRow({ id: 'ally', name: 'AllyCT', team: 1, kills: 5, assists: 2, deaths: 4 }),
          makeRow({ id: 'foe', name: 'EnemyT', team: 0, kills: 6, assists: 1, deaths: 5 }),
        ]}
        selfId="me"
      />,
    );
    // Teammates show money, assists, and gear
    expect(html).toContain('$3,900');
    expect(html).toContain('$2,450');
    expect(html).toContain('KIT');
    expect(html).toContain('H+V');
    // Enemy row renders with dash '—' for cash, never exposing opponent economy
    expect(html).toContain('EnemyT');
    expect(html).toContain('data-testid="cash-foe"');
    expect(html).toMatch(/data-testid="cash-foe"[^>]*>—<\/span>/);
  });

  it('filters Defusal Kit for attackers and displays $350 Helmet Upgrade in BuyMenu', () => {
    const catalog = [
      { id: 'vest', name: 'Kevlar Vest', slot: -1, price: 650, kind: 'armour', side: 'any' },
      { id: 'armour', name: 'Kevlar + Helmet', slot: -1, price: 1000, kind: 'armour', side: 'any' },
      { id: 'defuser', name: 'Defusal Kit', slot: 0, price: 400, kind: 'kit', side: 'any' },
    ];

    // Group index 0 is GEAR when catalog contains only gear items (`buyGroups` drops empty categories)
    const defenderHtml = renderToString(
      <BuyMenu
        mode={{ id: 'defuse', name: 'Defuse', scoreLabel: 'Rounds', teams: true, catalog }}
        mine={{
          canBuy: true,
          money: 800,
          attacking: false,
          helmetUpgrade: true,
          helmetUpgradePrice: 350,
        }}
        team={1}
        open={true}
        group={0}
        onGroup={() => {}}
        onBuy={() => {}}
      />,
    );
    expect(defenderHtml).toContain('Defusal Kit');
    expect(defenderHtml).toContain('(Helmet Upgrade)');
    expect(defenderHtml).toContain('+$350');

    // Attacker never sees Defusal Kit in Gear
    const attackerHtml = renderToString(
      <BuyMenu
        mode={{ id: 'defuse', name: 'Defuse', scoreLabel: 'Rounds', teams: true, catalog }}
        mine={{ canBuy: true, money: 800, attacking: true }}
        team={0}
        open={true}
        group={0}
        onGroup={() => {}}
        onBuy={() => {}}
      />,
    );
    expect(attackerHtml).not.toContain('Defusal Kit');
  });

  it('renders HitConfirmReticle (gold dink / crimson kill) and SpectatorHud cleanly', () => {
    const dinkReticle = renderToString(<HitConfirmReticle hit={true} dink={true} killed={false} />);
    expect(dinkReticle).toContain('data-testid="hit-confirm-reticle"');
    expect(dinkReticle).toContain('rgb(251, 191, 36)');

    const killReticle = renderToString(<HitConfirmReticle hit={true} dink={false} killed={true} />);
    expect(killReticle).toContain('rgb(248, 81, 73)');

    const spec = renderToString(
      <SpectatorHud
        target={makeRow({ id: 'ally', name: 'ClutchMate', hp: 74, kills: 6, deaths: 2, team: 1 })}
        targetWeapon={{
          id: 'lancer_s',
          name: 'HALON Lancer-S',
          damage: 38,
          headMultiplier: 3.45,
          rpm: 600,
          interval: 0.1,
          mag: 20,
          reserve: 80,
          reloadTime: 2.2,
          spread: 0.005,
          pellets: 1,
          range: 200,
          auto: true,
          kickback: 1.5,
          zoomLevels: [],
          hipfireSpread: 0.005,
        }}
        respawnIn={0}
        mode={{ id: 'defuse', name: 'Defuse', scoreLabel: 'Rounds', teams: true }}
        state={{ phase: 'live', round: 4 }}
        mine={{ money: 2900 }}
      />,
    );
    expect(spec).toContain('SPECTATING TEAMMATE');
    expect(spec).toContain('ClutchMate');
    expect(spec).toContain('HALON Lancer-S');
    expect(spec).toContain('74');
  });
});
