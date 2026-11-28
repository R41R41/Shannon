import { bodyBoxAt, boxesOverlap, partBox, shift, type Box, type P3 } from './dragonParts.js';
import { dragonPhaseOf, endDragonOf, fountainOf, isEnd } from './dragonState.js';
import type { LandingObservation } from './dragonLandingPath.js';

/**
 * Where a dragon that has come down on the perch hurts and pushes (the 21st run, 11/28: the body walked the rim of the perch at feet 66 just as the dragon landed, took a wing and then
 * the neck, was thrown to y 91 and fell). The boxes are the vanilla 1.21.11 ones (decompiled EnderDragon): the head and the neck hurt what is within a block of their boxes, and the wings push
 * what is in a box 4 out each way and 2 up and down round the wing's own box, moved 2 down (so from 2 under the dragon's feet to 4 over them).
 * Read from the 21st run: it came to rest at feet 0.78 over the landing target (y 69.78 over a target 69), 0.37 and 0.44 off its middle. Which way it faces at the end is not known
 * (it turns to the nearest player once it sits), so the head and the neck are drawn for every sixteenth of a turn, and the rest point is given a spread sideways.
 */
export const LANDING_REST_RISE = 0.78;
const REST_OFFSET = { x: 0.37, z: 0.44 };
/** How far sideways the dragon may come to rest from that point (metres, on x and z only: the height it rests at is the target's). */
export const LANDING_REST_SPREAD = 1.2;
const CONTACT = 1.0, BOX_MARGIN = 0.1, YAW_STEPS = 16;

export type LandingPart = 'wing' | 'head' | 'neck';
export interface LandingZone { rest: P3; boxes: ReadonlyArray<{ part: LandingPart; box: Box }> }

const grown = (box: Box, side: number, up: number): Box =>
  ({ minX: box.minX - side, minY: box.minY - up, minZ: box.minZ - side, maxX: box.maxX + side, maxY: box.maxY + up, maxZ: box.maxZ + side });

/** The boxes of a dragon at rest on the landing target, for every way it may face. `clearance` is the room kept round them (the body's own box is not grown). */
export function landingZone(target: P3, clearance = 0.2): LandingZone {
  const rest = { x: target.x + REST_OFFSET.x, y: target.y + LANDING_REST_RISE, z: target.z + REST_OFFSET.z };
  const boxes: Array<{ part: LandingPart; box: Box }> = [];
  const side = LANDING_REST_SPREAD + clearance + BOX_MARGIN;
  for (let step = 0; step < YAW_STEPS; step++) {
    const placed = { position: rest, yaw: step * 2 * Math.PI / YAW_STEPS };
    boxes.push({ part: 'head', box: grown(partBox(placed, 'head'), CONTACT + side, CONTACT + BOX_MARGIN + clearance) });
    boxes.push({ part: 'neck', box: grown(partBox(placed, 'neck'), CONTACT + side, CONTACT + BOX_MARGIN + clearance) });
  }
  // The wings' own boxes do not turn with the head enough to matter at this size; both are drawn at a quarter turn too.
  for (const quarter of [0, 1, 2, 3]) {
    const placed = { position: rest, yaw: quarter * Math.PI / 2 };
    for (const wing of ['wing1', 'wing2'] as const) boxes.push({ part: 'wing', box: shift(grown(partBox(placed, wing), 4 + side, 2 + BOX_MARGIN + clearance), 0, -2, 0) });
  }
  return { rest, boxes };
}

/** The part of the landed dragon that would meet a body with its feet at `feet`, or null when the body is clear of all of them. */
export function landingZoneHit(zone: LandingZone, feet: P3): LandingPart | null {
  const me = bodyBoxAt(feet);
  return zone.boxes.find(entry => boxesOverlap(entry.box, me))?.part ?? null;
}

export const PART_WORDS: Readonly<Record<LandingPart, string>> = { wing: '翼', head: '頭', neck: '首' };

/**
 * The fastest the dragon can reach the perch, in seconds, from what its position packets have shown (null when they show too little): the height it still has to come down at 5 metres
 * a second (the 21st run saw 2.5 on average and 4 at the most), or the distance along the ground at the speed it flies now (at least 8 a second), whichever takes longer. A floor on the time,
 * not a forecast: the real phase 2 lasted 17 and 21 seconds in the two the 21st run watched.
 */
export const LANDING_DESCENT_MAX = 5;
export const LANDING_FLY_FLOOR = 8;
export function landingEtaSeconds(history: ReadonlyArray<Pick<LandingObservation, 'tick' | 'position'>>, target: P3): { seconds: number; above: number; away: number } | null {
  const last = history.at(-1), first = history[Math.max(0, history.length - 12)];
  if (!last || !first || last.tick - first.tick < 2) return null;
  const seconds = (last.tick - first.tick) / 20;
  const speed = Math.hypot(last.position.x - first.position.x, last.position.z - first.position.z) / seconds;
  const above = Math.max(0, last.position.y - (target.y + LANDING_REST_RISE));
  const away = Math.hypot(last.position.x - target.x, last.position.z - target.z);
  const eta = Math.max(above / LANDING_DESCENT_MAX, Math.max(0, away - 1) / Math.max(speed, LANDING_FLY_FLOOR));
  return { seconds: Math.round(eta * 10) / 10, above: Math.round(above * 10) / 10, away: Math.round(away * 10) / 10 };
}

/** A walk, step by step: the cell the feet end each step in and the seconds that step takes (the route plan's own steps). */
export interface TimedStep { to: { x: number; y: number; z: number }; seconds: number }

/**
 * Which cells of a walk would be inside the landed dragon's boxes, and the second the walk is out of them for good. A step is seconds after the start: the body
 * is in a step's cell from the end of the step before it to the end of its own. `clearAt` is when the last such cell is left (0 when none), counted from the start.
 */
export function routeThroughZone(from: { x: number; y: number; z: number }, steps: readonly TimedStep[], zone: LandingZone):
  { cells: Array<{ x: number; y: number; z: number; part: LandingPart }>; clearAt: number } {
  const cells: Array<{ x: number; y: number; z: number; part: LandingPart }> = [];
  const startHit = landingZoneHit(zone, { x: from.x + 0.5, y: from.y, z: from.z + 0.5 });
  if (startHit) cells.push({ ...from, part: startHit });
  let lastIn = startHit ? -1 : -2;
  steps.forEach((step, index) => {
    const part = landingZoneHit(zone, { x: step.to.x + 0.5, y: step.to.y, z: step.to.z + 0.5 });
    if (part) { cells.push({ ...step.to, part }); lastIn = index; }
  });
  // The body is out of the last box it stood in when the step after that cell ends (or, when it is the walk's last cell, it ends there).
  const clearAt = lastIn === -2 ? 0 : steps.slice(0, lastIn + 2).reduce((sum, step) => sum + step.seconds, 0);
  return { cells, clearAt: Math.round(clearAt * 10) / 10 };
}

/** The room kept after a walk is out of the boxes and before the dragon is down (seconds), and how late a body may come to its place after the dragon has landed (the burst still has its window). */
export const ZONE_EXIT_MARGIN_S = 1.0;
export const LATE_ARRIVAL_OK_S = 5;

export interface WindowInput {
  /** Seconds before the dragon is down at the soonest (landingEtaSeconds), or null when it could not be read. */
  eta: number | null;
  /** The walk to the place of the burst, and the blocks to lay there (seconds). */
  walkSeconds: number; workSeconds: number;
  /** When the walk is out of the landed dragon's boxes, counted from the start; 0 when it never goes into them. */
  zoneClearAt: number;
  /** The first cell of the walk that is in a box, in words (for the refusal). */
  zoneWhere?: string;
  /** Set when the place itself, or the way there, cannot be taken at all (in words). */
  blocked?: string | null;
  /** The route digs or lays blocks (the walk is then not a walk to be timed). */
  digs?: number; lays?: number;
}
/**
 * Whether the burst is begun for this approach, and in words why not. Only what the body measures goes in: the soonest the dragon can be down, the seconds the walk takes and the second
 * the walk is out of the boxes. The walk must be out of them before the dragon is down; the place itself may be reached a few seconds late, since the burst has the whole landing
 * after it.
 */
export function windowVerdict(input: WindowInput): { go: boolean; why: string } {
  if (input.blocked) return { go: false, why: input.blocked };
  if ((input.digs ?? 0) > 0 || (input.lays ?? 0) > 0) return { go: false, why: '道が掘る・足場を置く作業を含み、間に合う歩きにならない' };
  if (input.eta === null) return { go: false, why: '竜が降りるまでの時間が、まだ読み取れない' };
  if (input.zoneClearAt > 0 && input.zoneClearAt + ZONE_EXIT_MARGIN_S > input.eta) {
    return { go: false, why: `着地した竜の${input.zoneWhere ?? '翼や首'}が届く所を通る道で、そこを抜けるのに約${input.zoneClearAt}秒かかるが、竜は早ければ約${input.eta}秒で降りる` };
  }
  const arrive = input.walkSeconds + input.workSeconds;
  if (arrive > input.eta + LATE_ARRIVAL_OK_S) return { go: false, why: `立ち位置へ着いて遮蔽を置くのに約${Math.round(arrive * 10) / 10}秒かかり、竜は早ければ約${input.eta}秒で降りる` };
  return { go: true, why: `歩き約${input.walkSeconds}秒、遮蔽の設置約${input.workSeconds}秒、竜が降りるまで早くて約${input.eta}秒` };
}

/** How near the landing must be for a walk (the route search of `go`) to keep out of the boxes: the dragon is down, or has at most this much height to come and is within `LANDING_NEAR_M` of the perch. */
const LANDING_NEAR_HEIGHT = 8, LANDING_NEAR_M = 30;
/**
 * For `go`: whether a body with its feet at a point is clear of where the dragon is about to be, or null when the dragon is not landing (or not about to). In the landing phase 3 always;
 * in the approach (phase 2) only for the last few seconds of it, since earlier the dragon is far above and a walk may still cross the place.
 */
export function landingClearance(bot: any): ((feet: P3) => boolean) | null {
  if (!isEnd(bot)) return null;
  const dragon = endDragonOf(bot), perch = fountainOf(bot);
  if (!dragon || !perch) return null;
  const phase = dragonPhaseOf(bot, dragon);
  if (phase !== 2 && phase !== 3) return null;
  if (phase === 2) {
    const above = dragon.position.y - (perch.y + LANDING_REST_RISE), away = Math.hypot(dragon.position.x - perch.x, dragon.position.z - perch.z);
    if (above > LANDING_NEAR_HEIGHT || away > LANDING_NEAR_M) return null;
  }
  const zone = landingZone(perch);
  return feet => landingZoneHit(zone, feet) === null;
}
