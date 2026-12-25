/**
 * The weapon a skin is painted on, drawn flat.
 *
 * This is the armoury's product shot: the card in the inventory, the catalogue
 * tile, and the inspect viewport all render the same component at three sizes.
 * It is the only place a player sees a skin *before* deciding to equip it, so
 * the three numbers the economy is built on have to be visible here or they are
 * not visible anywhere:
 *
 * - **`floatValue`** is wear, and wear is scratches and scuffs — not a slightly
 *   lower opacity. A float nobody can see is a number the whole trade-up
 *   contract is arithmetic over and no player can check.
 * - **`patternSeed`** is what makes two copies of one skin different items. It
 *   seeds the finish's angle, the pattern's phase, and where the scratches fall,
 *   so seed #4 and seed #822 are visibly not the same gun. Previously it only
 *   went into an element id, which changed nothing on screen.
 * - **`patternType`** picks the overlay — the pattern `<defs>` that already
 *   existed here was never referenced by any shape, so a Camo, a Fade and a
 *   Solid all drew identically.
 *
 * Procedural like the rest of the module: no bitmaps, no borrowed art. The parts
 * are paths, the finish is a gradient, and the pattern is an SVG `<pattern>`.
 */
import type { CSSProperties } from 'react';

/**
 * Weapon furniture — the parts a skin does *not* paint.
 *
 * Deliberately fixed rather than themed: polymer grips and blued barrels are
 * this weapon's materials, and a stock that turned white under the light theme
 * would read as a different gun rather than as a themed panel. The painted
 * surfaces all take the skin instead.
 */
const POLYMER = '#18181b';
const STEEL = '#3f3f46';
const BORE = '#09090b';

export interface WeaponRenderProps {
  weaponId: string;
  baseColor: string;
  accentColor: string;
  patternType: string;
  patternSeed?: number;
  floatValue?: number;
  isInspecting?: boolean;
  style?: CSSProperties;
  className?: string;
}

/**
 * A small deterministic generator, seeded by the pattern seed.
 *
 * Deterministic is the whole requirement: an item's scuffs must be *that item's*
 * scuffs on every render, or the inventory would reshuffle its own wear every
 * time React re-rendered the grid.
 */
function rng(seed: number): () => number {
  let state = (seed || 1) * 1103515245 + 12345;
  return () => {
    state = (state * 1103515245 + 12345) & 0x7fffffff;
    return state / 0x7fffffff;
  };
}

/**
 * The scuffs and scratches for a float value.
 *
 * Factory New (< 0.07) gets nothing at all — that is what Factory New *means* —
 * and a Battle-Scarred gun gets a couple of dozen, concentrated toward the edges
 * of the painted area where a real one wears first.
 */
function Wear({ seed, floatValue }: { seed: number; floatValue: number }) {
  if (floatValue < 0.07) return null;
  const next = rng(seed);
  const count = Math.round(Math.min(1, floatValue) * 26);
  const marks = [];
  for (let i = 0; i < count; i += 1) {
    const x = 20 + next() * 200;
    const y = 30 + next() * 40;
    const len = 3 + next() * 11;
    const drop = (next() - 0.5) * 4;
    marks.push(
      <line
        key={i}
        x1={x}
        y1={y}
        x2={x + len}
        y2={y + drop}
        stroke={next() > 0.5 ? '#000000' : '#ffffff'}
        strokeWidth={0.6 + next() * 0.8}
        opacity={0.1 + Math.min(0.45, floatValue * 0.5)}
        strokeLinecap="round"
      />,
    );
  }
  return <g style={{ mixBlendMode: 'overlay' }}>{marks}</g>;
}

export function WeaponSilhouette({
  weaponId,
  baseColor,
  accentColor,
  patternType,
  patternSeed = 100,
  floatValue = 0.05,
  isInspecting = false,
  style,
  className,
}: WeaponRenderProps) {
  const uid = `${weaponId}-${baseColor.replace('#', '')}-${accentColor.replace('#', '')}-${patternSeed}`;
  const finishId = `wep-finish-${uid}`;
  const patternId = `wep-pattern-${uid}`;
  const glossId = `wep-gloss-${uid}`;

  // The seed rotates the finish and phases the pattern, which is what makes one
  // instance of a skin distinguishable from another at a glance.
  const angle = (patternSeed % 360) - 180;
  const phase = patternSeed % 20;

  // Wear dulls the paint as well as scratching it. Floored well above zero: a
  // Battle-Scarred skin should look tired, not absent.
  const wearOpacity = Math.max(0.45, 1 - floatValue * 0.55);

  const inspectTransform = isInspecting
    ? 'rotate(-12deg) scale(1.08) translateY(-6px)'
    : 'rotate(0deg) scale(1) translateY(0px)';

  /** Every painted surface takes this: the finish, then the pattern over it. */
  const paint = `url(#${finishId})`;

  return (
    <div
      className={className}
      style={{
        width: '100%',
        height: '100%',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        // Ease-out-quint, not an overshoot: the inspect pose turns a weapon over,
        // and a spring at the end of it reads as a UI animation rather than as
        // an object being handled.
        transition: 'transform 0.4s cubic-bezier(0.22, 1, 0.36, 1)',
        transform: inspectTransform,
        filter: 'drop-shadow(0 8px 16px rgba(0,0,0,0.6))',
        ...style,
      }}
    >
      <svg
        viewBox="0 0 240 100"
        style={{ width: '100%', height: '100%', maxHeight: 120, overflow: 'visible' }}
      >
        <defs>
          <linearGradient id={finishId} gradientTransform={`rotate(${angle} 0.5 0.5)`}>
            {patternType === 'fade' ? (
              // A fade is a fade *across the weapon*, so the two colours meet
              // once rather than repeating.
              <>
                <stop offset="0%" stopColor={baseColor} stopOpacity={wearOpacity} />
                <stop offset="55%" stopColor={accentColor} stopOpacity={wearOpacity} />
                <stop offset="100%" stopColor={baseColor} stopOpacity={wearOpacity * 0.75} />
              </>
            ) : (
              <>
                <stop offset="0%" stopColor={baseColor} stopOpacity={wearOpacity} />
                <stop offset="48%" stopColor={baseColor} stopOpacity={wearOpacity} />
                <stop offset="52%" stopColor={accentColor} stopOpacity={wearOpacity * 0.9} />
                <stop offset="100%" stopColor={baseColor} stopOpacity={wearOpacity * 0.85} />
              </>
            )}
          </linearGradient>

          {/* A single soft highlight along the top of every part, so a flat fill
              reads as a rounded surface rather than as a sticker. */}
          <linearGradient id={glossId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#ffffff" stopOpacity="0.28" />
            <stop offset="45%" stopColor="#ffffff" stopOpacity="0.04" />
            <stop offset="100%" stopColor="#000000" stopOpacity="0.35" />
          </linearGradient>

          {/* The pattern overlay. This existed before and was never referenced by
              a single shape, so every pattern type drew the same gun. */}
          <pattern
            id={patternId}
            width="20"
            height="20"
            patternUnits="userSpaceOnUse"
            patternTransform={`translate(${phase} ${phase / 2}) rotate(${patternType === 'camo' ? 0 : 12})`}
          >
            {patternType === 'camo' ? (
              <>
                <path d="M0,0 L11,6 L6,16 L0,12 Z" fill={accentColor} opacity="0.35" />
                <path d="M13,9 L20,4 L20,17 L14,18 Z" fill={accentColor} opacity="0.22" />
              </>
            ) : patternType === 'patina' ? (
              <>
                <circle cx="6" cy="6" r="5.5" fill={accentColor} opacity="0.3" />
                <circle cx="15" cy="15" r="3.5" fill={accentColor} opacity="0.2" />
              </>
            ) : patternType === 'custom_art' ? (
              <>
                <path
                  d="M0,10 Q5,2 10,10 T20,10"
                  fill="none"
                  stroke={accentColor}
                  strokeWidth="1.6"
                  opacity="0.45"
                />
                <circle cx="10" cy="17" r="1.6" fill={accentColor} opacity="0.5" />
              </>
            ) : patternType === 'anodized' ? (
              <line
                x1="0"
                y1="0"
                x2="0"
                y2="20"
                stroke={accentColor}
                strokeWidth="2.5"
                opacity="0.22"
              />
            ) : patternType === 'fade' ? (
              // A fade is carried by the gradient; a repeating overlay on top of
              // it would be a second pattern nobody asked for.
              <g />
            ) : (
              <line
                x1="0"
                y1="20"
                x2="20"
                y2="0"
                stroke={accentColor}
                strokeWidth="1.2"
                opacity="0.18"
              />
            )}
          </pattern>
        </defs>

        {/* KNIFE */}
        {weaponId === 'knife' && (
          <g>
            {/* Blade, with a ground bevel and a swage line along the spine. */}
            <path
              d="M 62,50 Q 140,24 212,34 Q 214,40 206,44 Q 160,64 108,61 L 62,61 Z"
              fill={paint}
              stroke="rgba(255,255,255,0.35)"
              strokeWidth="1.2"
            />
            <path
              d="M 62,50 Q 140,24 212,34 Q 214,40 206,44 Q 160,64 108,61 L 62,61 Z"
              fill={`url(#${patternId})`}
            />
            <path
              d="M 62,50 Q 140,24 212,34 Q 214,40 206,44 Q 160,64 108,61 L 62,61 Z"
              fill={`url(#${glossId})`}
            />
            <path
              d="M 74,53 Q 138,33 198,40"
              stroke="rgba(255,255,255,0.65)"
              strokeWidth="1.1"
              fill="none"
            />
            {/* Serrations on the spine, near the guard. */}
            <path
              d="M 78,44 l 5,-3 l 1,4 l 5,-3 l 1,4 l 5,-3"
              fill="none"
              stroke={STEEL}
              strokeWidth="1.2"
            />
            {/* Guard, handle scales and pommel — furniture, not painted. */}
            <path d="M 56,42 L 62,42 L 62,66 L 56,66 Z" fill={STEEL} />
            <path
              d="M 20,47 L 56,47 L 55,63 L 19,63 Z"
              fill={POLYMER}
              stroke={STEEL}
              strokeWidth="1"
            />
            <path d="M 24,50 L 52,50 L 51,54 L 23,54 Z" fill="rgba(255,255,255,0.06)" />
            <circle cx="26" cy="57" r="2.4" fill={STEEL} />
            <circle cx="42" cy="57" r="2.4" fill={STEEL} />
            <path d="M 14,46 L 20,46 L 20,64 L 14,63 Z" fill={STEEL} />
            <circle cx="17" cy="55" r="1.8" fill={BORE} />
          </g>
        )}

        {/* PISTOL */}
        {weaponId === 'pistol' && (
          <g>
            {/* Slide, painted, with the ejection port cut into it. */}
            <path
              d="M 48,30 L 184,30 L 186,42 L 186,54 L 48,56 Z"
              fill={paint}
              stroke={STEEL}
              strokeWidth="1"
            />
            <path d="M 48,30 L 184,30 L 186,42 L 186,54 L 48,56 Z" fill={`url(#${patternId})`} />
            <path d="M 48,30 L 184,30 L 186,42 L 186,54 L 48,56 Z" fill={`url(#${glossId})`} />
            <rect x="118" y="34" width="34" height="11" rx="2" fill={BORE} opacity="0.85" />
            {/* Rear serrations. */}
            {[54, 60, 66, 72].map((x) => (
              <line
                key={x}
                x1={x}
                y1="33"
                x2={x}
                y2="53"
                stroke="rgba(0,0,0,0.55)"
                strokeWidth="2.4"
              />
            ))}
            {/* Sights and bore. */}
            <path d="M 56,30 L 68,30 L 68,25 L 56,25 Z" fill={STEEL} />
            <rect x="55" y="25" width="4" height="5" fill={BORE} />
            <rect x="170" y="24" width="5" height="6" fill={STEEL} />
            <rect x="184" y="36" width="8" height="12" rx="1" fill={STEEL} />
            <circle cx="188" cy="42" r="3" fill={BORE} />
            {/* Frame, grip and magazine baseplate. */}
            <path
              d="M 62,56 L 96,56 L 86,92 L 58,89 Z"
              fill={POLYMER}
              stroke={STEEL}
              strokeWidth="1.2"
            />
            <path d="M 66,62 L 90,62 L 84,84 L 62,82 Z" fill="rgba(255,255,255,0.05)" />
            {[0, 1, 2, 3].map((i) => (
              <line
                key={i}
                x1={64 + i * 1.5}
                y1={64 + i * 5}
                x2={90 - i}
                y2={62 + i * 5}
                stroke="rgba(0,0,0,0.4)"
                strokeWidth="1.4"
              />
            ))}
            <path d="M 57,88 L 87,91 L 86,96 L 56,93 Z" fill={STEEL} />
            {/* Trigger guard and trigger. */}
            <path
              d="M 96,56 Q 116,66 112,78 L 96,78"
              fill="none"
              stroke={POLYMER}
              strokeWidth="4"
            />
            <path d="M 98,60 Q 102,68 97,73" fill="none" stroke={accentColor} strokeWidth="2.4" />
            {/* Accessory rail under the dust cover. */}
            <path d="M 120,56 L 168,56 L 168,62 L 120,62 Z" fill={POLYMER} />
            {[126, 136, 146, 156].map((x) => (
              <line key={x} x1={x} y1="57" x2={x} y2="61" stroke={STEEL} strokeWidth="1.4" />
            ))}
          </g>
        )}

        {/* ASSAULT RIFLE */}
        {weaponId === 'assault' && (
          <g>
            {/* Buffer-tube stock with a cheek weld, then the painted receiver. */}
            <path d="M 8,44 L 20,44 L 20,64 L 8,62 Z" fill={STEEL} />
            <path
              d="M 20,42 L 52,40 L 52,60 L 20,63 Z"
              fill={POLYMER}
              stroke={STEEL}
              strokeWidth="1"
            />
            <path d="M 24,44 L 50,42 L 50,49 L 24,50 Z" fill="rgba(255,255,255,0.06)" />
            <path
              d="M 52,38 L 148,37 L 148,59 L 52,60 Z"
              fill={paint}
              stroke="rgba(255,255,255,0.22)"
              strokeWidth="1"
            />
            <path d="M 52,38 L 148,37 L 148,59 L 52,60 Z" fill={`url(#${patternId})`} />
            <path d="M 52,38 L 148,37 L 148,59 L 52,60 Z" fill={`url(#${glossId})`} />
            {/* Ejection port and forward assist. */}
            <rect x="96" y="41" width="26" height="9" rx="1.5" fill={BORE} opacity="0.8" />
            <circle cx="128" cy="46" r="3" fill={STEEL} />
            {/* Top rail, ribbed, with a rear aperture sight. */}
            <path d="M 52,33 L 178,33 L 178,38 L 52,38 Z" fill={POLYMER} />
            {[58, 66, 74, 82, 90, 98, 106, 114, 122, 130, 138, 146, 154, 162, 170].map((x) => (
              <line key={x} x1={x} y1="34" x2={x} y2="37" stroke={STEEL} strokeWidth="1.2" />
            ))}
            <path d="M 60,33 L 72,33 L 72,26 L 60,26 Z" fill={STEEL} />
            <circle cx="66" cy="29" r="2.2" fill={BORE} />
            {/* Slotted handguard, painted with the receiver. */}
            <path
              d="M 148,40 L 200,40 L 200,56 L 148,57 Z"
              fill={paint}
              stroke="rgba(255,255,255,0.18)"
            />
            <path d="M 148,40 L 200,40 L 200,56 L 148,57 Z" fill={`url(#${patternId})`} />
            <path d="M 148,40 L 200,40 L 200,56 L 148,57 Z" fill={`url(#${glossId})`} />
            {[154, 168, 182].map((x) => (
              <rect
                key={x}
                x={x}
                y="44"
                width="10"
                height="6"
                rx="1.5"
                fill={BORE}
                opacity="0.75"
              />
            ))}
            {/* Gas block, front sight post, barrel, birdcage. */}
            <path d="M 196,34 L 203,34 L 203,46 L 196,46 Z" fill={STEEL} />
            <path d="M 198,34 L 201,34 L 201,27 L 198,27 Z" fill={STEEL} />
            <rect x="200" y="45" width="26" height="6" fill={BORE} />
            <path d="M 226,42 L 236,42 L 236,54 L 226,54 Z" fill={STEEL} />
            {[45, 49].map((y) => (
              <line key={y} x1="227" y1={y} x2="235" y2={y} stroke={BORE} strokeWidth="1.6" />
            ))}
            {/* Curved magazine, in two segments so the curve is drawn. */}
            <path
              d="M 112,59 Q 122,74 116,86 L 100,83 Q 108,71 100,59 Z"
              fill={POLYMER}
              stroke={STEEL}
              strokeWidth="1"
            />
            <path d="M 116,86 L 100,83 L 99,90 L 115,93 Z" fill={STEEL} />
            <path
              d="M 105,63 Q 112,73 108,82"
              fill="none"
              stroke="rgba(255,255,255,0.12)"
              strokeWidth="2"
            />
            {/* Pistol grip and trigger. */}
            <path
              d="M 66,60 L 82,60 L 74,84 L 58,81 Z"
              fill={POLYMER}
              stroke={STEEL}
              strokeWidth="1"
            />
            <path
              d="M 82,60 Q 96,68 92,78 L 80,78"
              fill="none"
              stroke={POLYMER}
              strokeWidth="3.5"
            />
            <path d="M 84,63 Q 87,70 83,74" fill="none" stroke={accentColor} strokeWidth="2.2" />
          </g>
        )}

        {/* SHOTGUN */}
        {weaponId === 'shotgun' && (
          <g>
            {/* Stock: wrist, comb and recoil pad. */}
            <path d="M 6,44 L 14,44 L 14,68 L 6,66 Z" fill={STEEL} />
            <path
              d="M 14,42 L 50,38 L 50,58 L 14,66 Z"
              fill={POLYMER}
              stroke={STEEL}
              strokeWidth="1"
            />
            <path d="M 18,45 L 47,41 L 47,48 L 18,52 Z" fill="rgba(255,255,255,0.05)" />
            {/* Heavy receiver, painted, with an ejection port and a loading gate. */}
            <path
              d="M 50,36 L 132,36 L 132,62 L 50,60 Z"
              fill={paint}
              stroke="rgba(255,255,255,0.22)"
            />
            <path d="M 50,36 L 132,36 L 132,62 L 50,60 Z" fill={`url(#${patternId})`} />
            <path d="M 50,36 L 132,36 L 132,62 L 50,60 Z" fill={`url(#${glossId})`} />
            <rect x="86" y="40" width="30" height="10" rx="2" fill={BORE} opacity="0.8" />
            <rect x="76" y="56" width="34" height="5" rx="2" fill={accentColor} opacity="0.65" />
            {/* Over-and-under barrels with a rib between them. */}
            <rect x="132" y="38" width="98" height="9" fill={BORE} />
            <rect x="132" y="47" width="98" height="4" fill={STEEL} opacity="0.8" />
            <rect x="132" y="51" width="98" height="9" fill={BORE} />
            <rect x="132" y="38" width="98" height="3" fill="rgba(255,255,255,0.14)" />
            {/* Muzzle rings and bead sight. */}
            <rect x="228" y="36" width="7" height="26" rx="2" fill={STEEL} />
            <circle cx="231" cy="42" r="2.6" fill={BORE} />
            <circle cx="231" cy="56" r="2.6" fill={BORE} />
            <circle cx="222" cy="35" r="2.2" fill={accentColor} />
            {/* Ribbed pump, painted, riding under the barrels. */}
            <path d="M 148,49 L 190,49 L 190,64 L 148,64 Z" fill={paint} stroke={STEEL} />
            <path d="M 148,49 L 190,49 L 190,64 L 148,64 Z" fill={`url(#${patternId})`} />
            <path d="M 148,49 L 190,49 L 190,64 L 148,64 Z" fill={`url(#${glossId})`} />
            {[154, 162, 170, 178, 186].map((x) => (
              <line
                key={x}
                x1={x}
                y1="51"
                x2={x}
                y2="62"
                stroke="rgba(0,0,0,0.45)"
                strokeWidth="2.2"
              />
            ))}
            {/* Action bar back to the receiver. */}
            <rect x="128" y="59" width="24" height="3.5" fill={STEEL} />
            {/* Grip and trigger. */}
            <path
              d="M 58,60 L 74,60 L 66,84 L 50,81 Z"
              fill={POLYMER}
              stroke={STEEL}
              strokeWidth="1"
            />
            <path
              d="M 74,60 Q 88,68 84,78 L 72,78"
              fill="none"
              stroke={POLYMER}
              strokeWidth="3.5"
            />
            <path d="M 76,63 Q 79,70 75,74" fill="none" stroke={accentColor} strokeWidth="2.2" />
          </g>
        )}

        {/* SNIPER RIFLE */}
        {weaponId === 'sniper' && (
          <g>
            {/* Skeletonised stock: two rails with a gap, a cheek riser, a pad. */}
            <path d="M 6,44 L 13,44 L 13,66 L 6,64 Z" fill={STEEL} />
            <path d="M 13,42 L 50,40 L 50,47 L 13,49 Z" fill={POLYMER} />
            <path d="M 13,59 L 50,56 L 50,63 L 13,66 Z" fill={POLYMER} />
            <path
              d="M 20,34 L 46,33 L 46,42 L 20,43 Z"
              fill={POLYMER}
              stroke={STEEL}
              strokeWidth="1"
            />
            {/* Chassis, painted. */}
            <path
              d="M 50,40 L 140,38 L 140,58 L 50,60 Z"
              fill={paint}
              stroke="rgba(255,255,255,0.28)"
              strokeWidth="1"
            />
            <path d="M 50,40 L 140,38 L 140,58 L 50,60 Z" fill={`url(#${patternId})`} />
            <path d="M 50,40 L 140,38 L 140,58 L 50,60 Z" fill={`url(#${glossId})`} />
            {/* Bolt: body along the receiver, handle turned down. */}
            <rect x="58" y="42" width="34" height="6" rx="3" fill={STEEL} />
            <path d="M 88,45 L 100,38 L 105,42 L 93,49 Z" fill={STEEL} />
            <circle cx="102" cy="40" r="3.4" fill={accentColor} />
            {/* Heavy barrel stepping down, then a ported brake. */}
            <rect x="140" y="42" width="34" height="10" fill={BORE} />
            <rect x="174" y="44" width="52" height="6" fill={BORE} />
            <rect x="140" y="42" width="34" height="2.5" fill="rgba(255,255,255,0.12)" />
            <path d="M 226,40 L 238,40 L 238,54 L 226,54 Z" fill={STEEL} />
            {[43, 47, 51].map((y) => (
              <line key={y} x1="227" y1={y} x2="237" y2={y} stroke={BORE} strokeWidth="1.6" />
            ))}
            {/* Scope: body, both bells, turrets, mounts. */}
            <rect x="78" y="22" width="52" height="11" rx="2.5" fill={POLYMER} stroke={STEEL} />
            <path d="M 70,19 L 78,22 L 78,33 L 70,36 Z" fill={POLYMER} stroke={STEEL} />
            <path d="M 130,21 L 140,18 L 140,37 L 130,34 Z" fill={POLYMER} stroke={STEEL} />
            <rect x="138" y="18" width="3" height="19" fill={accentColor} opacity="0.7" />
            <rect x="98" y="16" width="10" height="7" rx="1.5" fill={STEEL} />
            <rect x="94" y="26" width="7" height="9" rx="1.5" fill={STEEL} />
            <rect x="84" y="33" width="6" height="7" fill={STEEL} />
            <rect x="118" y="33" width="6" height="7" fill={STEEL} />
            {/* Straight box magazine, the shape that tells it from the rifle. */}
            <rect x="96" y="58" width="19" height="20" rx="1.5" fill={POLYMER} stroke={STEEL} />
            <rect x="95" y="76" width="21" height="4" rx="1" fill={STEEL} />
            {/* Grip, trigger, and a bipod folded down under the handguard. */}
            <path
              d="M 64,60 L 80,60 L 73,82 L 57,79 Z"
              fill={POLYMER}
              stroke={STEEL}
              strokeWidth="1"
            />
            <path
              d="M 80,60 Q 93,68 89,77 L 78,77"
              fill="none"
              stroke={POLYMER}
              strokeWidth="3.5"
            />
            <path d="M 82,63 Q 85,69 81,73" fill="none" stroke={accentColor} strokeWidth="2.2" />
            <line x1="186" y1="50" x2="176" y2="80" stroke={STEEL} strokeWidth="2.6" />
            <line x1="186" y1="50" x2="196" y2="80" stroke={STEEL} strokeWidth="2.6" />
            <line x1="172" y1="80" x2="180" y2="80" stroke={STEEL} strokeWidth="2.6" />
            <line x1="192" y1="80" x2="200" y2="80" stroke={STEEL} strokeWidth="2.6" />
          </g>
        )}

        {/* HAND CANNON */}
        {weaponId === 'hand_cannon' && (
          <g>
            {/* Long heavy slab slide/ribbed barrel + muzzle brake */}
            <path
              d="M 42,27 L 204,27 L 208,39 L 204,49 L 42,52 Z"
              fill={paint}
              stroke={STEEL}
              strokeWidth="1.1"
            />
            <path d="M 42,27 L 204,27 L 208,39 L 204,49 L 42,52 Z" fill={`url(#${patternId})`} />
            <path d="M 42,27 L 204,27 L 208,39 L 204,49 L 42,52 Z" fill={`url(#${glossId})`} />
            <rect x="44" y="24" width="146" height="3.5" fill={STEEL} />
            <rect x="194" y="21" width="6" height="6" fill={accentColor} />
            <rect x="108" y="31" width="38" height="10" rx="1.5" fill={BORE} opacity="0.85" />
            {[178, 186, 194].map((x) => (
              <rect key={x} x={x} y="30" width="4" height="7" rx="1" fill={BORE} opacity="0.8" />
            ))}
            <path
              d="M 54,52 L 94,52 L 82,92 L 50,89 Z"
              fill={POLYMER}
              stroke={STEEL}
              strokeWidth="1.2"
            />
            <path d="M 94,52 Q 118,62 114,76 L 94,76" fill="none" stroke={POLYMER} strokeWidth="4.2" />
            <path d="M 96,57 Q 100,66 95,72" fill="none" stroke={accentColor} strokeWidth="2.4" />
            <path d="M 118,49 L 194,49 L 192,58 L 118,58 Z" fill={STEEL} />
          </g>
        )}

        {/* ARC VIPER SMG */}
        {weaponId === 'smg' && (
          <g>
            {/* Compact PDW receiver + folding stock + straight stick mag */}
            <path d="M 18,40 L 56,40 L 56,46 L 18,46 Z" fill={STEEL} />
            <path d="M 14,38 L 22,38 L 22,64 L 14,62 Z" fill={POLYMER} stroke={STEEL} strokeWidth="1" />
            <path d="M 22,55 L 56,48 L 56,53 L 22,61 Z" fill={STEEL} />
            <path
              d="M 56,36 L 166,36 L 166,57 L 56,58 Z"
              fill={paint}
              stroke="rgba(255,255,255,0.22)"
              strokeWidth="1"
            />
            <path d="M 56,36 L 166,36 L 166,57 L 56,58 Z" fill={`url(#${patternId})`} />
            <path d="M 56,36 L 166,36 L 166,57 L 56,58 Z" fill={`url(#${glossId})`} />
            <rect x="70" y="31" width="84" height="5" fill={POLYMER} />
            <rect x="92" y="25" width="24" height="6" rx="1.5" fill={STEEL} />
            <rect x="98" y="27" width="8" height="3" fill={accentColor} opacity="0.85" />
            <rect x="166" y="40" width="44" height="12" rx="2" fill={STEEL} />
            <rect x="210" y="43" width="14" height="6" fill={BORE} />
            {/* Straight angled SMG magazine */}
            <path d="M 122,57 L 138,57 L 130,90 L 115,88 Z" fill={POLYMER} stroke={STEEL} strokeWidth="1" />
            <path d="M 68,58 L 84,58 L 76,84 L 60,81 Z" fill={POLYMER} stroke={STEEL} strokeWidth="1" />
            <path d="M 84,58 Q 98,66 94,76 L 82,76" fill="none" stroke={POLYMER} strokeWidth="3.5" />
            <path d="M 86,61 Q 89,68 85,72" fill="none" stroke={accentColor} strokeWidth="2.2" />
          </g>
        )}

        {/* ARC RAIDER (T RIFLE) */}
        {weaponId === 'raider' && (
          <g>
            {/* Slanted wood/amber buttstock + stamped steel receiver + curved 7.62 mag */}
            <path
              d="M 10,47 L 54,40 L 54,60 L 10,69 Z"
              fill={POLYMER}
              stroke={STEEL}
              strokeWidth="1.1"
            />
            <path d="M 10,47 L 16,46 L 16,68 L 10,69 Z" fill={STEEL} />
            <path
              d="M 54,39 L 146,39 L 146,59 L 54,60 Z"
              fill={paint}
              stroke="rgba(255,255,255,0.22)"
              strokeWidth="1"
            />
            <path d="M 54,39 L 146,39 L 146,59 L 54,60 Z" fill={`url(#${patternId})`} />
            <path d="M 54,39 L 146,39 L 146,59 L 54,60 Z" fill={`url(#${glossId})`} />
            <rect x="86" y="42" width="32" height="7" rx="1.5" fill={BORE} opacity="0.82" />
            <path
              d="M 146,41 L 194,41 L 190,56 L 146,57 Z"
              fill={accentColor}
              opacity="0.88"
              stroke={STEEL}
            />
            <path d="M 148,37 L 190,37 L 195,41 L 148,41 Z" fill={STEEL} />
            <rect x="190" y="44" width="34" height="5.5" fill={BORE} />
            <path d="M 210,33 L 214,33 L 214,45 L 210,45 Z" fill={STEEL} />
            <path d="M 224,42 L 234,40 L 234,51 L 224,50 Z" fill={STEEL} />
            <path
              d="M 110,59 Q 128,74 128,90 L 111,92 Q 110,75 98,59 Z"
              fill={POLYMER}
              stroke={STEEL}
              strokeWidth="1"
            />
            <path d="M 62,60 L 78,60 L 68,85 L 54,82 Z" fill={POLYMER} stroke={STEEL} strokeWidth="1" />
            <path d="M 78,60 Q 92,67 88,77 L 76,77" fill="none" stroke={POLYMER} strokeWidth="3.2" />
            <path d="M 80,62 Q 83,68 79,73" fill="none" stroke={accentColor} strokeWidth="2.2" />
          </g>
        )}

        {/* HALON LANCER (CT RIFLE) */}
        {weaponId === 'lancer' && (
          <g>
            {/* Tactical CT crane stock, monolithic quad-rail & holo optic, straight STANAG mag */}
            <path d="M 10,43 L 20,43 L 20,63 L 10,61 Z" fill={STEEL} />
            <path d="M 20,40 L 52,39 L 52,58 L 20,62 Z" fill={POLYMER} stroke={STEEL} />
            <path
              d="M 52,36 L 198,36 L 198,57 L 52,59 Z"
              fill={paint}
              stroke="rgba(255,255,255,0.22)"
              strokeWidth="1"
            />
            <path d="M 52,36 L 198,36 L 198,57 L 52,59 Z" fill={`url(#${patternId})`} />
            <path d="M 52,36 L 198,36 L 198,57 L 52,59 Z" fill={`url(#${glossId})`} />
            <rect x="64" y="31" width="124" height="5" fill={POLYMER} />
            <rect x="92" y="23" width="28" height="8" rx="1.5" fill={STEEL} />
            <rect x="102" y="25" width="8" height="4" fill={accentColor} opacity="0.9" />
            <rect x="198" y="43" width="26" height="5.5" fill={BORE} />
            <path d="M 224,40 L 235,40 L 235,51 L 224,51 Z" fill={STEEL} />
            {/* Straight STANAG mag */}
            <path d="M 106,58 L 124,58 L 121,88 L 103,87 Z" fill={STEEL} stroke={BORE} strokeWidth="0.9" />
            <path d="M 66,59 L 82,59 L 74,84 L 58,81 Z" fill={POLYMER} stroke={STEEL} strokeWidth="1" />
            <path d="M 82,59 Q 96,67 92,77 L 80,77" fill="none" stroke={POLYMER} strokeWidth="3.5" />
            <path d="M 84,62 Q 87,68 83,73" fill="none" stroke={accentColor} strokeWidth="2.2" />
          </g>
        )}

        {/* HALON LANCER-S (SUPPRESSED CT RIFLE) */}
        {weaponId === 'lancer_s' && (
          <g>
            {/* Suppressed carbine with sleek integrated cylinder suppressor */}
            <path d="M 8,43 L 18,43 L 18,62 L 8,60 Z" fill={STEEL} />
            <path d="M 18,41 L 50,39 L 50,58 L 18,61 Z" fill={POLYMER} stroke={STEEL} />
            <path
              d="M 50,37 L 170,37 L 170,57 L 50,58 Z"
              fill={paint}
              stroke="rgba(255,255,255,0.22)"
              strokeWidth="1"
            />
            <path d="M 50,37 L 170,37 L 170,57 L 50,58 Z" fill={`url(#${patternId})`} />
            <path d="M 50,37 L 170,37 L 170,57 L 50,58 Z" fill={`url(#${glossId})`} />
            <rect x="64" y="32" width="96" height="5" fill={POLYMER} />
            <rect x="92" y="25" width="22" height="7" rx="1.5" fill={STEEL} />
            {/* Sound suppressor */}
            <rect x="170" y="40" width="64" height="12" rx="3" fill={POLYMER} stroke={STEEL} strokeWidth="1" />
            <rect x="174" y="43" width="56" height="3" fill="rgba(255,255,255,0.14)" />
            <line x1="186" y1="40" x2="186" y2="52" stroke={accentColor} strokeWidth="1.4" opacity="0.8" />
            <path d="M 104,58 L 122,58 L 120,86 L 102,85 Z" fill={STEEL} stroke={BORE} strokeWidth="0.9" />
            <path d="M 64,58 L 80,58 L 72,83 L 56,80 Z" fill={POLYMER} stroke={STEEL} strokeWidth="1" />
            <path d="M 80,58 Q 94,66 90,76 L 78,76" fill="none" stroke={POLYMER} strokeWidth="3.5" />
            <path d="M 82,61 Q 85,68 81,72" fill="none" stroke={accentColor} strokeWidth="2.2" />
          </g>
        )}

        {/* SCOUT (LIGHT SNIPER) */}
        {weaponId === 'scout' && (
          <g>
            {/* Slim free-floating barrel & streamlined polymer rifle stock */}
            <path
              d="M 8,45 L 54,40 L 142,40 L 142,56 L 58,59 L 18,65 L 8,63 Z"
              fill={paint}
              stroke="rgba(255,255,255,0.22)"
              strokeWidth="1"
            />
            <path
              d="M 8,45 L 54,40 L 142,40 L 142,56 L 58,59 L 18,65 L 8,63 Z"
              fill={`url(#${patternId})`}
            />
            <path
              d="M 8,45 L 54,40 L 142,40 L 142,56 L 58,59 L 18,65 L 8,63 Z"
              fill={`url(#${glossId})`}
            />
            <rect x="64" y="42" width="28" height="5" rx="2.5" fill={STEEL} />
            <rect x="142" y="42" width="88" height="5" fill={BORE} />
            <rect x="226" y="41" width="8" height="7" rx="1" fill={STEEL} />
            <rect x="74" y="25" width="46" height="9" rx="2" fill={POLYMER} stroke={STEEL} />
            <path d="M 120,25 L 130,22 L 130,37 L 120,34 Z" fill={POLYMER} stroke={STEEL} />
            <rect x="82" y="34" width="5" height="6" fill={STEEL} />
            <rect x="108" y="34" width="5" height="6" fill={STEEL} />
            <rect x="92" y="57" width="16" height="12" rx="1" fill={POLYMER} stroke={STEEL} />
            <path d="M 56,59 L 71,59 L 64,80 L 49,77 Z" fill={POLYMER} stroke={STEEL} />
            <path d="M 71,59 Q 84,66 80,74 L 70,74" fill="none" stroke={POLYMER} strokeWidth="3.2" />
          </g>
        )}

        {/* BREACHER (HEAVY AUTO-CANNON / LMG) */}
        {weaponId === 'breacher' && (
          <g>
            {/* Heavy shroud, feed tray, box magazine, top handle */}
            <path d="M 6,42 L 48,38 L 48,64 L 6,66 Z" fill={POLYMER} stroke={STEEL} strokeWidth="1.2" />
            <path
              d="M 48,34 L 182,34 L 182,60 L 48,62 Z"
              fill={paint}
              stroke="rgba(255,255,255,0.24)"
              strokeWidth="1"
            />
            <path d="M 48,34 L 182,34 L 182,60 L 48,62 Z" fill={`url(#${patternId})`} />
            <path d="M 48,34 L 182,34 L 182,60 L 48,62 Z" fill={`url(#${glossId})`} />
            {/* Barrel vents along forend shroud */}
            {[132, 144, 156, 168].map((x) => (
              <rect key={x} x={x} y="41" width="7" height="10" rx="1.5" fill={BORE} opacity="0.85" />
            ))}
            <path d="M 96,24 L 146,24 L 150,34 L 92,34 Z" fill="none" stroke={STEEL} strokeWidth="3" />
            <rect x="182" y="42" width="42" height="7" fill={BORE} />
            <rect x="224" y="39" width="10" height="13" rx="1" fill={STEEL} />
            {/* Large box/drum mag */}
            <rect x="98" y="61" width="42" height="28" rx="3" fill={POLYMER} stroke={STEEL} strokeWidth="1.2" />
            <rect x="104" y="66" width="30" height="5" fill={accentColor} opacity="0.65" />
            <path d="M 62,62 L 78,62 L 70,86 L 54,83 Z" fill={POLYMER} stroke={STEEL} strokeWidth="1" />
            <path d="M 78,62 Q 92,70 88,80 L 76,80" fill="none" stroke={POLYMER} strokeWidth="3.5" />
          </g>
        )}

        {/* AK-47 (classic wooden stock + curved banana mag) */}
        {weaponId === 'ak47' && (
          <g>
            <path d="M 6,46 L 56,40 L 56,60 L 6,68 Z" fill="#7c4724" stroke={STEEL} strokeWidth="1" />
            <path d="M 56,36 L 146,36 L 146,56 L 56,58 Z" fill={paint} stroke="rgba(255,255,255,0.22)" />
            <path d="M 56,36 L 146,36 L 146,56 L 56,58 Z" fill={`url(#${patternId})`} />
            <rect x="146" y="39" width="38" height="14" rx="2" fill="#7c4724" stroke={STEEL} strokeWidth="0.8" />
            <rect x="184" y="42" width="44" height="5" fill={BORE} />
            <path d="M 110,56 Q 114,76 130,90 L 116,92 Q 100,76 96,56 Z" fill={POLYMER} stroke={STEEL} />
            <path d="M 66,58 L 80,58 L 72,82 L 58,79 Z" fill="#7c4724" stroke={STEEL} />
            <path d="M 218,34 L 224,34 L 224,44 L 218,44 Z" fill={STEEL} />
          </g>
        )}

        {/* P90 (bullpup PDW with horizontal top mag) */}
        {weaponId === 'p90' && (
          <g>
            <path d="M 30,36 L 188,36 L 194,68 L 128,74 L 108,66 L 30,72 Z" fill={paint} stroke="rgba(255,255,255,0.22)" />
            <path d="M 30,36 L 188,36 L 194,68 L 128,74 L 108,66 L 30,72 Z" fill={`url(#${patternId})`} />
            <rect x="52" y="29" width="96" height="8" rx="2" fill="#475569" stroke={STEEL} />
            <rect x="142" y="21" width="36" height="16" rx="2" fill={POLYMER} stroke={STEEL} />
            <rect x="194" y="44" width="18" height="8" fill={BORE} />
            <rect x="66" y="48" width="26" height="16" rx="4" fill={BORE} opacity="0.65" />
          </g>
        )}

        {/* FAMAS F1 (bullpup + tall carry handle) */}
        {weaponId === 'famas' && (
          <g>
            <path d="M 24,38 L 166,38 L 166,58 L 24,64 Z" fill={paint} stroke="rgba(255,255,255,0.22)" />
            <path d="M 24,38 L 166,38 L 166,58 L 24,64 Z" fill={`url(#${patternId})`} />
            <path d="M 48,20 L 146,20 L 154,38 L 40,38 Z" fill="none" stroke={POLYMER} strokeWidth="6" />
            <rect x="166" y="42" width="58" height="5" fill={BORE} />
            <rect x="44" y="60" width="18" height="28" rx="1" fill={POLYMER} stroke={STEEL} />
            <path d="M 94,58 L 108,58 L 102,82 L 88,80 Z" fill={POLYMER} stroke={STEEL} />
          </g>
        )}

        {/* Galil AR (skeleton stock + long steel mag) */}
        {weaponId === 'galil' && (
          <g>
            <path d="M 10,42 L 54,40 L 54,58 L 10,60 Z" fill="none" stroke={STEEL} strokeWidth="4" />
            <path d="M 54,36 L 148,36 L 148,56 L 54,58 Z" fill={paint} stroke="rgba(255,255,255,0.22)" />
            <path d="M 54,36 L 148,36 L 148,56 L 54,58 Z" fill={`url(#${patternId})`} />
            <rect x="148" y="38" width="40" height="15" rx="2" fill="#3f4a3c" stroke={STEEL} />
            <rect x="188" y="42" width="42" height="5" fill={BORE} />
            <path d="M 106,56 L 122,92 L 108,94 L 94,56 Z" fill={POLYMER} stroke={STEEL} />
            <path d="M 62,58 L 76,58 L 68,82 L 54,80 Z" fill={POLYMER} stroke={STEEL} />
          </g>
        )}

        {/* USP-S (suppressed sidearm) */}
        {weaponId === 'usp_s' && (
          <g>
            <rect x="50" y="34" width="90" height="16" rx="2" fill={paint} stroke="rgba(255,255,255,0.22)" />
            <rect x="50" y="34" width="90" height="16" rx="2" fill={`url(#${patternId})`} />
            <rect x="140" y="36" width="66" height="12" rx="3" fill="#27272a" stroke={STEEL} />
            <rect x="52" y="50" width="82" height="8" rx="1" fill={POLYMER} />
            <path d="M 56,56 L 78,56 L 68,88 L 46,84 Z" fill={POLYMER} stroke={STEEL} />
          </g>
        )}

        {/* M249 SAW (heavy LMG + box drum) */}
        {weaponId === 'm249' && (
          <g>
            <path d="M 6,40 L 50,36 L 50,60 L 6,64 Z" fill={POLYMER} stroke={STEEL} />
            <path d="M 50,32 L 182,32 L 182,58 L 50,60 Z" fill={paint} stroke="rgba(255,255,255,0.24)" />
            <path d="M 50,32 L 182,32 L 182,58 L 50,60 Z" fill={`url(#${patternId})`} />
            <rect x="102" y="58" width="46" height="32" rx="3" fill="#3f4a3c" stroke={STEEL} />
            <rect x="182" y="40" width="48" height="7" fill={BORE} />
            <rect x="226" y="37" width="10" height="13" rx="1" fill={STEEL} />
            <path d="M 64,60 L 80,60 L 72,86 L 56,82 Z" fill={POLYMER} stroke={STEEL} />
          </g>
        )}

        {/* Wear last, so the scratches sit on top of everything they mark. */}
        <Wear seed={patternSeed} floatValue={floatValue} />
      </svg>
    </div>
  );
}
