import { Vec3 } from 'vec3';
import { createLogger } from '../../../utils/logger.js';
import { actionLeaseStatus, actionSignal, activeActionCapabilities, cancelCapability, createMotorPort, delegateShield, executeAction, hasActiveSafetyLease, inheritedIdleShield, physicalActionBusy, physicalRoots, preemptLowerPriorityActions, reservationOf, safetyLeaseCapabilities } from '../execution/ActionExecution.js';
import { armourWorn, closeInAdvised, headFightsKind, headRunsKind, isHeadCombatActive, isHeadCombatRunning, isSkeletonKind, struckByKindLately } from './combatOwner.js';
import { creeperLit } from './creeperFuse.js';
import { dynamicFleeHealth } from './healthTrail.js';
import { blowOf, fightOdds } from '../combat/fightOdds.js';
import { BREAK_WALK_MS, breakWanted, inOverworld, otherEnemyBreaking, pushedToLava, silverfishSpawnerNear } from './spawnerBreak.js';
import { FALLBACK_FOOD_POINTS, RAW_FOOD } from '../constantSkills/autoEat.js';
import { edgeRisk, fallIsDangerous } from './edgeGuard.js';
import { escapeHeading } from './escapeHeading.js';
import { floorConfig, type FloorConfig } from './floorConfig.js';
import { CRITICAL_BY_HEALTH_MAX_FOOD, eatIsCritical, FloorBudget, type BudgetKind } from './floorBudget.js';
import { isAngry, isThreatEntity, type ThreatBody } from './hostileMobHints.js';
import { ensureReflexLedger, type ReflexKind, type ReflexOutcome } from './reflexLedger.js';
import { openSightLines, seesBodyAt, threatExposure } from './threatExposure.js';
import { holdsWater } from './waterBlocks.js';
import { bodyReader, feetCell } from './localMap.js';
import { climbRise, enterable, MAX_CLIMB, passable, standable } from './walkRules.js';
import { standableAt } from './standability.js';
import { footingAt, footingWords, rimSafeAgainst, type Footing } from './voidFooting.js';
import { isBurning, lavaReleasedBy } from './lavaSafety.js';
import { beginEngagement, engagedWithAny } from './engagement.js';
import { noteBodyStruck } from './huntPearls.js';
import { isHuntWalking } from './huntWalking.js';
import { holdShieldForDraw, noteShieldActivation, type ShieldBlockState } from './shieldBlock.js';
import { PROTECTED_UTILITY_BLOCKS } from '../constants.js';
import { canHarvest } from './toolChoice.js';
import { scanLoadedBlocks } from './loadedBlockScan.js';
import { entityHealth } from './mapMarks.js';
import { eyeOf, probeSight } from './probeTools.js';
import { boundedMeleeBarrier } from './meleeBarrier.js';
import { bodyOverlap } from './placeFacts.js';
import { cloudReaches, cloudZoneAtCell, dragonHazards, exitsFireballLine, hazardCentres, lyingCloudZones, noteDragon, type Hazard } from './dragonDanger.js';
import { perchScanNeed, SCAN_NEAR_M, type ScanNeed } from './dragonStandoff.js';
import { dragonPhaseOf, endDragonOf, isEnd } from './dragonState.js';
import { blackBoxOf } from './blackbox.js';
import { viewVector } from './gazeGuard.js';
import { chooseSite, runWaterFort } from './waterFortRun.js';
import { carryBucket, carryWanted, clutchWanted, inHand as bucketInHand, noteCarryTry, runFallClutch, scoopBack, scoopWanted, type FallMemory } from './fallClutch.js';

const log = createLogger('Minebot:FloorReflexes');

/**
 * The floor (Syzygy ADR-0010 D8, ADR-0011 §4.6, owner answer "defence only", 2026-10-14): what cannot wait for a network
 * decision, done in the body on its physics tick, with no model and no attack. The breathing, lava, shield, knock and edge
 * reflexes already run here; this adds the three that common-FCA mode had switched off with the constant skills: stepping
 * back from a lit creeper or an arrow on its way, eating when short. Each takes the
 * body through ActionExecution with a safety lease, so a model's action or a reflex session underneath gives way, and gives
 * it back by ending; the one above decides again from a fresh observation.
 */
export const FLOOR_RETREAT_PRIORITY = 350;
/** The water-bucket clutch of a fall is over the dragon's retreat and the rest of the floor: a body in the air has nothing else to do. */
export const FLOOR_CLUTCH_PRIORITY = 380;
/**
 * The one switch of the water-bucket clutch (and with it the taking-up of the water it pours, which has nothing to take up when no clutch ran): false and `clutchTick` starts nothing, in every mode. A
 * decision of the release, not of the environment: nothing reads it from the env (the switch for the second rollout, independent review 2026-11-02, round 8).
 */
export const FALL_CLUTCH_ENABLED = true;
const FALL_TIMEOUT_MS = 8000;
const FALL_DETAIL_MAX = 160;
/** The taking-up of water a clutch left behind: under every reflex (each may cut it), over the planner's own acts. */
export const FLOOR_SCOOP_PRIORITY = 100;
export const FLOOR_CARRY_PRIORITY = 100;
const SCOOP_TIMEOUT_MS = 3000;
const CARRY_TIMEOUT_MS = 3000;
/** The water fort (11/29): over the planner's acts and the taking-up of water, under the meal, the flee, the retreat, the clutch and every dragon reflex (each of them cuts it and the water is taken up later). */
export const FLOOR_FORT_PRIORITY = 150;
/** 11/30: the break of a silverfish spawner: under the fort, the flee, the retreat and the clutch (they cut it), over the meal's top-up and the carry. */
export const FLOOR_SPAWNER_PRIORITY = 140;
const SPAWNER_QUICK_MS = 500;
const SPAWNER_QUICK_CUTS = 3;
const SPAWNER_TRIES = 3;
const SPAWNER_GIVE_UP_MS = 30_000;
const SPAWNER_GIVE_UP_LONG_MS = 600_000;
const FORT_TIMEOUT_MS = 75_000;
const FORT_GAP_MS = 20_000;
const FORT_AFTER_MS = 3_000;
const FORT_NO_SITE_GAP_MS = 5_000;
const FORT_BEAT_MS = 1_500;
const FORT_NEAR_M = 10;
const FORT_FAR_M = 24;
const FORT_CLOSING_MPS = 2;
export const FLOOR_EAT_PRIORITY = 200;
/** Between the retreat (350) and the meal (200): the low-health flee (default mode, P8). */
export const FLOOR_FLEE_PRIORITY = 250;
/**
 * The low-health flee (P8, third round). At or below this health (the API's own `lowHealth`; the legacy autoRunFromHostiles ran at 5) a
 * threat (the legacy `isThreatEntity`, not a fixed list) within FLEE_RANGE that can get at the body starts a flee episode: 8 m, or 16 m for
 * a kind that shoots (the legacy radius, where being seen is the danger). An episode keeps going while one is within FLEE_KEEP_RANGE (12 m,
 * 20 m for shooters; so the body does not stop the moment it is 8.1 m away), in segments of one lease each (at most 1.2 s or 7 blocks:
 * a segment is shorter than the 3 s an API release waits for a safety lease, and a command waiting behind it ends the segment and the episode), the heading
 * chosen again every physics tick from ALL threats. An episode ends at 32 blocks from where it began (the legacy run was 32 m), after 6 s,
 * when it is not getting anywhere, or when nothing is near; it is then followed by 2 s of rest in which the API's fast judgment (shelter,
 * flee-from, a fight) has the body. At most two episodes in 20 s: the guard against a loop.
 */
// Was 6 (the API's lowHealth). Run 16 died to zombies in a cave: the flee began at 3.7 with one hit left, found no way out, and that was
// the end. At 8 the body still has two zombie hits in hand when it starts (owner's change, 2026-10-19).
export const FLEE_HEALTH = 8;
/**
 * 11/29 (the blaze room, 07:59): the flee began at 7.6 health, after 16 points were lost in the room of the spawner. Within SPAWNER_NEAR_M of a blaze spawner (a spawner block in the loaded chunks and a
 * blaze in sight of the loaded entities within SPAWNER_BLAZE_M) the body backs off from 14 health instead: the flee's own run, with the spawner among what it runs from, and over the planner's fight
 * (the planner's answer takes 4 to 20 s, a blaze volley three points a second). Above FLEE_HEALTH the last stand is not wanted by it (a stand is for a body with no way out at the flee's own health).
 */
export const SPAWNER_RETREAT_HEALTH = 14;
const SPAWNER_NEAR_M = 8;
const SPAWNER_BLAZE_M = 16;
const SPAWNER_READ_MS = 1000;
const spawnerRead = new WeakMap<object, { at: number; position: Vec3 | null }>();
/** The blaze spawner the body is within SPAWNER_NEAR_M of while its health is at or under SPAWNER_RETREAT_HEALTH (read once a second), or null. */
export function spawnerRetreatZone(bot: FloorBody, at = Date.now()): Vec3 | null {
  const health = bot.health ?? 20, feet = bot.entity?.position;
  if (!feet || !(health > 0 && health <= SPAWNER_RETREAT_HEALTH)) return null;
  let read = spawnerRead.get(bot);
  if (!read || at - read.at >= SPAWNER_READ_MS || at < read.at) {
    let position: Vec3 | null = null;
    try {
      const blazes = others(bot).some(entity => String(entity.name ?? '').toLowerCase() === 'blaze' && entity.position.distanceTo(feet) <= SPAWNER_BLAZE_M);
      const hit = blazes ? scanLoadedBlocks(bot as never, ['spawner'], { maxHits: 1, maxDistance: SPAWNER_NEAR_M }).hits[0] : undefined;
      position = hit ? hit.position.offset(0.5, 0.5, 0.5) : null;
    } catch { position = null; }
    read = { at, position }; spawnerRead.set(bot, read);
  }
  return read.position && read.position.distanceTo(feet) <= SPAWNER_NEAR_M ? read.position : null;
}
/** The health at or under which the flee runs now: FLEE_HEALTH, or SPAWNER_RETREAT_HEALTH in the room of a blaze spawner. */
/**
 * 12/16 (a through run, 61 min: a go the head had stopped at 10 m of hoglins ended, and the head's next hand came 12.6 seconds later; for those seconds the body had no hand, three hoglins struck it ten times and
 * it was pushed off a ledge over lava): after an act's stopIf stopped it for an enemy coming near (`stop_if_hostile`), the body gets away from the enemy by the flee it already has, at any health, until the head's next act
 * begins (which clears the mark: the head's word is first) or STOP_GUARD_MS has passed. The flee's own look at the ground is kept (it never runs toward an edge, lava or a drop; with no safe way it does not run).
 * No new move: only the health line the flee starts at is raised for this time.
 */
export const STOP_GUARD_MS = 15_000;
export const stopGuardActive = (bot: object, now = Date.now()): boolean => {
  const at = (bot as { stopGuardAt?: number }).stopGuardAt;
  return typeof at === 'number' && now - at >= 0 && now - at < STOP_GUARD_MS;
};
export const fleeHealthLimit = (bot: FloorBody): number => spawnerRetreatZone(bot) ? SPAWNER_RETREAT_HEALTH : stopGuardActive(bot) ? 20 : dynamicFleeHealth(bot);
const FLEE_RANGE = 8;
const FLEE_RANGE_SHOOTER = 16;
const FLEE_KEEP_RANGE = 12;
const FLEE_KEEP_RANGE_SHOOTER = 20;
const FLEE_SEGMENT_TICKS = 24;
const FLEE_SEGMENT_BLOCKS = 7;
const FLEE_YIELD_AFTER_TICKS = 4;
/** How far ahead a heading is read for lava, fire, a drop or a wall (the heading itself is chosen again at every tick). */
const FLEE_LOOKAHEAD = 5;
const FLEE_EPISODE_BLOCKS = 32;
const FLEE_EPISODE_MS = 6000;
const FLEE_REST_MS = 2000;
/** run62 #17: cover が射線を切った後、低体力の逃走を始めない間。 */
const COVER_HOLD_MS = 4000;
/** A segment that moved less than this made no headway; two in a row end the episode. */
const FLEE_MIN_HEADWAY = 1.5;
/** After a refusal (no safe way) the ground is not read again for this long. */
const FLEE_REFUSAL_CACHE_MS = 500;
const FLEE_REFUSAL_NOTE_GAP_MS = 10_000;
const FLEE_WINDOW_MS = 20_000;
const FLEE_MAX_IN_WINDOW = 2;
/** Kinds that hurt from afar: the flee starts earlier for them (what the legacy 16 m watch was for). */
const SHOOTERS = new Set(['skeleton', 'stray', 'bogged', 'pillager', 'blaze', 'ghast', 'witch', 'evoker', 'breeze']);
/**
 * end1110r1 (11/10, 1,013 s): a witch 0.6 to 2.8 m off, health 7.3; the cover had no cell, the low-health flee ran twice, and her potions
 * (harm, poison) reach about 10 m and hit a back that runs: 7.3 to 0.3 in six seconds of running. A witch this near is struck (26 health, a
 * stone axe in three or four blows), not run from, whatever the shield and the health, while a blade is carried.
 */
const WITCH_CONTACT_M = 4;
/**
 * end1108h21 (11/8): a blaze 0.8 m off struck her five times in 5 s on a bridge (13.5 → 0) while the head was deciding; a shooter was never a
 * melee enemy, so no blow came back and only the cover's seals (no cell to seal) ran. A blaze inside its own melee distance (vanilla: under
 * 2 m it closes and strikes instead of firing) is a melee enemy for the floor's melee hand, up to this distance.
 */
export const CONTACT_SHOOTERS: Readonly<Record<string, number>> = { blaze: 2.5, witch: WITCH_CONTACT_M };
/** The kinds whose shots are arrows: a fight with one of them is not cut by an arrow's step aside (a blaze fight still is). */
const ARCHERS = ['skeleton', 'stray', 'bogged', 'pillager', 'piglin'];
/**
 * Skills that are already getting the body out of danger: no floor reflex (the flee, a meal, an armour change, an arrow step-aside) cuts one of
 * these, except starvation (food 3 or less) and a lit creeper. The API's DEFENSIVE_SKILLS (`mind/action/reflex/fastJudgment.ts`) that escape
 * (flee-from, dig-shelter, build-around-self; its attack-* / retreat-attack are fights, which the API's own fast judgment cuts at health 6 or
 * less, so they stay cuttable here), and the other commands whose whole purpose is to get the body out of danger: leave-water (out of water),
 * tower-up (up out of reach), climb-down (off a ledge or out of a hole) and enter-portal (out of the dimension).
 */
export const ESCAPE_SKILLS: ReadonlySet<string> = new Set(['flee-from', 'dig-shelter', 'build-around-self', 'leave-water', 'tower-up', 'climb-down', 'enter-portal']);
/** One retreat lasts at most a second, or three blocks (ADR-0010 D8). */
const RETREAT_TICKS = 20;
const RETREAT_BLOCKS = 3;
const RETREAT_COOLDOWN_TICKS = 10;
/**
 * A lit creeper's retreat runs until the body is this far from it (a creeper's blast reaches about 7 m; run 27: the
 * step back lasted about a second and three blocks, the blast still took 16.4), or the creeper is gone or no longer lit, or
 * CREEPER_RETREAT_TICKS ticks have passed. It runs along a heading the flee's look-ahead finds safe, checked every tick; no such heading,
 * or less than CREEPER_HEADWAY blocks in CREEPER_STILL_TICKS ticks, is `cornered` (the last stand). The default mode and the arrow's
 * side-step keep RETREAT_TICKS / RETREAT_BLOCKS, straight away.
 */
const CREEPER_SAFE_METERS = 7;
const CREEPER_RETREAT_TICKS = 40;
const CREEPER_STILL_TICKS = 8;
const CREEPER_HEADWAY = 0.5;
/** A creeper starts its fuse at three blocks and blows at about three; a lit one this close is stepped away from. */
const CREEPER_REACH = 4.5;
const ARROW_REACH = 12;
const HOSTILE_NEAR = 5;
const RETRY_AFTER_MS = 3000;

type Item = { name: string; type?: number; slot?: number; count?: number };
interface FloorEntity {
  id?: number; name?: string; type?: string; position: Vec3; velocity?: Vec3; metadata?: unknown[];
  isInLava?: boolean; isInWater?: boolean; onGround?: boolean; height?: number; width?: number; health?: number; yaw?: number; pitch?: number;
}
export interface FloorBody {
  entity?: FloorEntity; entities?: Record<string, FloorEntity>;
  health?: number; food?: number; heldItem?: Item | null;
  inventory?: { items(): Item[]; slots?: (Item | null)[] };
  setControlState(control: string, state: boolean): void;
  look?(yaw: number, pitch: number, force?: boolean): unknown;
  lookAt?(point: Vec3, force?: boolean): unknown;
  equip?(item: Item, destination: string): Promise<void>;
  activateItem?(offHand?: boolean): unknown;
  deactivateItem?(): unknown;
  usingHeldItem?: boolean;
  shieldBlock?: ShieldBlockState;
  getEquipmentDestSlot?(destination: string): number;
  consume?(): Promise<void>;
  on(event: 'physicsTick', listener: () => void): unknown;
  floorReflexes?: FloorState;
  lavaReflex?: { engaged: boolean };
  breathingReflex?: { engaged: boolean };
  /** True while a command, a lease or a held body is the control loop's (set by createCommonFcaBody; absent in tests and probes). */
  fcaLeaseHeld?: () => boolean;
  /** The game's data, as far as `isThreatEntity` reads it (an entity's kind, an angry enderman's flag). */
  registry?: { entitiesByName?: Record<string, { type?: string; metadataKeys?: string[] } | undefined> } | null;
  /** Kinds the body has learned shoot at it (combat knowledge), added to the flee's shooters. */
  shootsAtBody?: (kind: string) => boolean;
  /** Where a refused flee is told to the mind (`state.world.reflexes`). */
  reflexLedger?: { note(kind: ReflexKind, detail: string, outcome?: ReflexOutcome): unknown };
  /** The body's skills: the shelter a refused flee falls back on (build-around-self, tower-up). Absent in most tests. */
  instantSkills?: { getSkill(name: string): unknown };
  /** r10: the protocol client, for the server's `damage_event` (who shot, and with what); absent in tests that send none. */
  _client?: { on?(event: string, listener: (packet: any) => void): unknown };
}
export interface RetreatState {
  engaged: boolean; kind?: 'creeper' | 'arrow'; from?: Vec3; origin?: Vec3; ticks: number; cooldown: number; engagements: number;
  release?: () => void;
  /** Set when the retreat ended before its action started, so a waiting action ends at once instead of holding the body. */
  done?: boolean;
  /** Last seen position of each arrow: one that did not move since the last tick is stuck, whatever velocity it reported. */
  arrows?: Map<number, Vec3>;
  /**
   * A lit creeper: the retreat runs to CREEPER_SAFE_METERS along a heading the flee's look-ahead finds safe (`heading`,
   * kept from tick to tick), and says `cornered` when there is none or the body makes no headway (`checkpoint`, `stillTicks`).
   */
  far?: boolean;
  heading?: number;
  checkpoint?: Vec3;
  stillTicks?: number;
}
/** One run from danger, in segments (`fleeStart`). */
export interface FleeEpisode {
  startedAt: number; origin: Vec3; segments: number;
  /** The heading of the last tick, kept from one segment to the next (`fleeHeadingPlan`: no oscillation between several threats). */
  heading?: number;
  /** Segments in a row that made no headway. */
  stalls: number;
  /** How the latest segment ended, for the ledger entry the episode leaves. */
  outcome: ReflexOutcome;
  /** Called once when the episode is over (the ledger entry). */
  end?: (outcome: ReflexOutcome) => void;
}
export interface FloorState {
  retreat: RetreatState; busy: 'eat' | 'armor' | 'flee' | null; retryAt: number; engagements: { eat: number; armor: number; flee?: number; fleeRefused?: number };
  /** When each flee episode of the last 20 s began (the flee's own allowance). */
  fleeStarts?: number[];
  /** The meal being eaten: whether it is a mending one (its danger rule, `mealDanger`) and whether the dragon's danger has cut it. */
  meal?: { mend: boolean; cut?: string };
  /** When the dragon's danger last cut a meal (one cut in MEAL_CUT_GAP_MS). */
  mealCutAt?: number;
  fleeEpisode?: FleeEpisode;
  /** No new episode before this (the rest after one) and no ground reading before this (the cache after a refusal). */
  fleeRestUntil?: number;
  fleeRefusedUntil?: number;
  fleeRefusedNotedAt?: number;
  /** Set by a refused flee: the tick makes the last stand (`lastStandChoice`); at most once in LAST_STAND_GAP_MS. */
  lastStandWanted?: boolean;
  lastStandAt?: number;
  /** r10: the clock the floor runs on (a test's), for `reflexHeld`. */
  clock?: () => number;
  /** 11/30: the body's own break of a silverfish spawner: running now, when it began, the next look, cuts within its first half second, tries at this spawner. */
  spawner?: { running: boolean; since: number; nextAt: number; checkAt: number; quickCuts: number; tries: number; giveUps?: number; yielded?: boolean };
  /** The kind of the last stand that failed: the next one tries another way. */
  lastStandFailed?: LastStand['kind'];
  /** When the floor's own digs down (the cover's and the last stand's) were begun, for ESCAPE_DIGS_MAX in ESCAPE_DIG_WINDOW_MS. */
  escapeDigs?: number[];
  /** When the retreat from a lit creeper found no way away: the creeper's last stand is wanted until CORNERED_WAIT_MS after. */
  creeperCornered?: number;
  /** Cooldowns, the allowance and the stuck latch of the arrow step-aside, the meal and the armour change (`floorBudget.ts`); absent when denied. */
  budget?: FloorBudget;
  /** r7, the cover: the episode (its digs, when its last hand ended), the next look, the last "no hand" note, and the health seen. */
  cover?: { since: number; digs: number; lastEnd: number; /** r10: the blocks put on a shooter's line in this episode. */ lines?: number; /** end1108c S9: the steps of this episode. */ steps?: number; /** A confirmed dig did not lower the body: no dig again. */ digFailed?: boolean; /** The primitive refused/failed the dig: preserve its refusal for this episode. */ digRefused?: boolean; /** end1108h26: a seal of this episode failed: not tried again in it. */ sealFailed?: boolean; /** 11/24: the cells (`x,y,z`) a line block failed to be set in during this episode: not tried again. */ lineFailed?: string[]; /** Cells a seal or corner of this episode failed to fill ("x,y,z"): not asked again. */ failedCells?: string[] };
  coverNextAt?: number;
  coverNotedAt?: number;
  healthSeen?: { last: number; fellAt: number };
  /**
   * r10, the shots that landed (run 34: a piglin's crossbow, 6 times in 14 s, no reflex): a hit the server names as a projectile with a
   * shooter behind it (`damage_event`: cause and direct entity differ), newest last; `damageAt` is when the server named any hit, `falls`
   * when health fell. A fall the server named nothing for is a shot only when a shooter that sees the body stands out of a blow's reach.
   */
  shots?: Array<{ at: number; shooter: number }>;
  damageAt?: number[];
  falls?: number[];
  /** run62 #11: 体力が減った時刻と、その 1 回の減り（1 発の重さ）。 */
  fallSizes?: Array<{ at: number; amount: number }>;
  /** run62 #17: cover が「射線が切れた」で終わった時刻（その後しばらく低体力の逃走は陰から出ない）。 */
  coverCutAt?: number;
  /** Run 8 (B2): the skeleton the cover cut the line of and gave the body back for (the planner's fight closes in): no cover hand for it until `until`. */
  coverYield?: { id: number; until: number };
  /** Run 8 (B2): when the cover last cut the line of each skeleton and waited for it behind the block (once per AMBUSH_AGAIN_MS a skeleton: then the cover as before). */
  coverAmbushed?: Map<number, number>;
  /** r8, the melee hand: the episode (hands made, when the last ended), the next look, the last "no hand" note. */
  melee?: { since: number; hands: number; lastEnd: number; /** r9: the hands that were blows (their own allowance). */ hits?: number;
    /** Continue contracts (4): the enemy of the episode's latest hand, the kind of that hand, and when the cap was told (once per episode). */
    target?: number; lastKind?: string; cappedAt?: number;
    /** When the episode's latest hand started (a blow that went on without the body being hurt is read against it). */ lastStart?: number };
  /** Continue contracts (4): the enemy the running hit hand (the melee's, the last stand's) is after: what an act for the same enemy takes the body over from. */
  handTarget?: { capability: string; target: number; at: number };
  /** Continue contracts (4): after a cap, the move the reflex had already chosen goes on for a short while, and nothing new is chosen. */
  bridge?: ReflexBridge;
  meleeNextAt?: number;
  meleeNotedAt?: number;
  /** Owner decision 11/10, the engagement rule: who struck the body lately (the server's `damage_event` cause, newest last), the next look, the last decision told. */
  hitBy?: Array<{ id: number; name: string; at: number }>;
  engageNextAt?: number;
  /** Enemies a hand could not get at (nothing struck): left alone until they come in reach or closer, or this long. */
  engageFutile?: Map<number, { at: number; distance: number }>;
  engageNotedAt?: number;
  engageNoted?: string;
  /** The End: the dragon reflex's next look, and when it last said it found no way out. */
  dragonNextAt?: number;
  dragonNotedAt?: number;
  /** The End: a walk back toward the perched dragon is under way (so that it goes on to the margin's inner line instead of stopping on the edge it started at). */
  perchReturning?: boolean;
  /** The End: when the body put a block under itself to rise out of a cloud it could not walk out of, newest last. */
  dragonRises?: number[];
  /** The End: the highest y since the body last stood, when the water-bucket clutch last began, and the water it poured and has not yet taken up (utils/fallClutch). */
  fall?: FallMemory;
  /** The water fort: running (its hand holds the body), its last sign of life, the earliest next start, and how far each angry enderman was a moment ago (to see one coming). */
  fort?: { running: boolean; beat: number; nextAt: number; checkAt: number; seen: Map<number, { d: number; at: number }> };
  /** Why endermen got angry: their flag a moment ago by id, and the body's look of the last two seconds. */
  anger?: { seen: Map<number, boolean>; looks: Array<{ at: number; yaw: number; pitch: number }> };
}

/** Continue contracts (4): what the reflex goes on with after its cap; the holder in the control view while it lasts. */
export interface ReflexBridge { after: string; hold: 'shield' | 'step_back'; target?: number; since: number; until: number }
/** How long the bridge lasts from the first notice (a first value; a later notice never extends it). */
export const BRIDGE_MS = 3000;
/** Health at or below which the bridge ends (the low-health reflexes take the body back). */
export const BRIDGE_END_HP = 5;

/**
 * The bridge now, or null. It ends when: a command began (a body-moving root that is not a reflex), the enemy is gone, health is at or below
 * BRIDGE_END_HP, or its time is up. Reading it ends it (the state is cleared) so that nothing keeps holding after.
 */
export function bridgeOf(bot: object, now = Date.now()): ReflexBridge | null {
  const b = bot as { floorReflexes?: FloorState; health?: number; entities?: Record<string, { isValid?: boolean; health?: number } | undefined> };
  const state = b.floorReflexes;
  const bridge = state?.bridge;
  if (!state || !bridge) return null;
  const ended = now >= bridge.until || (b.health ?? 20) <= BRIDGE_END_HP
    || (bridge.target !== undefined && (() => { const e = b.entities?.[bridge.target!]; return !e || e.isValid === false || (typeof e.health === 'number' && e.health <= 0); })())
    || physicalRoots(bot).some(root => !root.safetyLease);
  if (ended) { state.bridge = undefined; return null; }
  return bridge;
}
/** The melee episode as the control view shows it (4), or null. */
export function meleeEpisodeView(bot: object, now = Date.now()): { reflex: string; target?: number; hands: number; hits: number; since: number } | null {
  const state = (bot as { floorReflexes?: FloorState }).floorReflexes;
  const melee = state?.melee;
  if (!melee || !(state!.busy === 'flee' || now - melee.lastEnd <= MELEE_EPISODE_MS)) return null;
  return { reflex: 'floor-melee', ...(melee.target !== undefined ? { target: melee.target } : {}), hands: melee.hands, hits: melee.hits ?? 0, since: melee.since };
}

export { creeperLit };
/** What `floor` mode (exactly the 2026-10-16 production floor) takes for an enemy when it decides whether to eat or put on armour. */
const hostileNames = new Set(['zombie', 'husk', 'drowned', 'skeleton', 'stray', 'creeper', 'spider', 'cave_spider', 'witch',
  'pillager', 'vindicator', 'piglin_brute', 'hoglin', 'zoglin', 'blaze', 'wither_skeleton', 'slime', 'magma_cube', 'phantom']);
/** A creature whose box overlaps the cell: the place hand does not set a block in it. */
function creatureIn(bot: FloorBody, cell: { x: number; y: number; z: number }): FloorEntity | undefined {
  return others(bot).find(entity => {
    const p = entity.position; if (!p) return false;
    // As the place hand reads it (primitives/place.ts): a drop, an orb or a flying shot is not in the way of a block.
    if (entity.name === 'item' || entity.name === 'experience_orb' || (entity as { type?: string }).type === 'projectile') return false;
    const half = ((entity as { width?: number }).width ?? 0.6) / 2, height = (entity as { height?: number }).height ?? 1.8;
    return Math.abs(p.x - (cell.x + 0.5)) < 0.5 + half && Math.abs(p.z - (cell.z + 0.5)) < 0.5 + half && p.y < cell.y + 1 && p.y + height > cell.y;
  });
}
function others(bot: FloorBody): FloorEntity[] {
  return Object.values(bot.entities ?? {}).filter(entity => entity && entity !== bot.entity && entity.position);
}
/**
 * Whether an entity is a threat to the body: the legacy system's one answer (`isThreatEntity`, hostileMobHints.ts), not a list of
 * names. It counts what the game says is hostile (silverfish, vex, ravager, guardian, warden, evoker, bogged ...), a piglin while the
 * body wears no gold, a zombified piglin or enderman only once angry or after one has struck, and any kind that has hit the body
 * (`noteAttackedBy`, 5 minutes). The same predicate decides the flee, eating near an enemy and walking to a drop.
 */
export function isThreat(bot: FloorBody, entity: FloorEntity): boolean {
  const name = String(entity.name ?? '').toLowerCase();
  if (!name) return false;
  try { return isThreatEntity({ name, type: entity.type, metadata: entity.metadata }, bot.registry?.entitiesByName?.[name]?.type, Date.now(), bot as ThreatBody); }
  catch { return false; }
}
/**
 * An enemy within `reach`. `wide` (default mode) is `isThreat`; `floor` mode keeps the production floor's fixed list of names.
 * `openOnly` leaves out an enemy that can neither see nor reach the body (walled off: `threatExposure` says `sealed`), as the flee does.
 */
export function hostileWithin(bot: FloorBody, reach: number, wide = true, openOnly = false): boolean {
  const at = bot.entity?.position; if (!at) return false;
  return others(bot).some(entity => {
    if (!(wide ? isThreat(bot, entity) : hostileNames.has(String(entity.name))) || entity.position.distanceTo(at) > reach) return false;
    if (openOnly) { try { if (threatExposure(bot as any, entity as any) === 'sealed') return false; } catch { /* unknown: counts as near */ } }
    return true;
  });
}
function holdsShield(bot: FloorBody): boolean {
  return bot.inventory?.slots?.[45]?.name === 'shield' || bot.heldItem?.name === 'shield';
}
/** What to step away from now, if anything: a lit creeper close by, or an arrow flying at the body (the shield reflex takes those when one is held). */
export function retreatThreat(bot: FloorBody, arrows?: Map<number, Vec3>): { kind: 'creeper' | 'arrow'; from: Vec3 } | null {
  const body = bot.entity; if (!body) return null;
  const at = body.position;
  for (const entity of others(bot)) {
    if (entity.name === 'creeper' && creeperLit(entity) && entity.position.distanceTo(at) <= CREEPER_REACH) return { kind: 'creeper', from: entity.position };
  }
  if (holdsShield(bot)) return null;
  const seen = new Map<number, Vec3>();
  let found: { kind: 'arrow'; from: Vec3 } | null = null;
  for (const entity of others(bot)) {
    if (!['arrow', 'spectral_arrow', 'trident'].includes(String(entity.name)) || !entity.velocity) continue;
    if (entity.id !== undefined) {
      seen.set(entity.id, entity.position.clone());
      const before = arrows?.get(entity.id);
      if (arrows && (!before || before.distanceTo(entity.position) < 0.05)) continue;
    }
    const toBody = at.offset(0, 1, 0).minus(entity.position), distance = toBody.norm(), speed = entity.velocity.norm();
    if (distance > ARROW_REACH || speed < 0.05) continue;
    // Flying at the body: its course passes within a block of the chest.
    const along = toBody.dot(entity.velocity) / speed;
    if (along <= 0) continue;
    const closest = entity.position.plus(entity.velocity.scaled(along / speed)).distanceTo(at.offset(0, 1, 0));
    if (closest <= 1 && !found) found = { kind: 'arrow', from: entity.position };
  }
  if (arrows) { arrows.clear(); for (const [id, at] of seen) arrows.set(id, at); }
  return found;
}
/** Where the nearest lit creeper within `reach` of `at` is now, or null. */
function nearestLitCreeper(bot: FloorBody, at: Vec3, reach: number): Vec3 | null {
  let best: Vec3 | null = null, bestDistance = reach;
  for (const entity of others(bot)) {
    if (entity.name !== 'creeper' || !creeperLit(entity)) continue;
    const distance = entity.position.distanceTo(at);
    if (distance < bestDistance) { best = entity.position; bestDistance = distance; }
  }
  return best;
}
function releaseKeys(bot: FloorBody) { for (const key of ['forward', 'sprint', 'left', 'right', 'jump']) bot.setControlState(key, false); }
function steer(bot: FloorBody, state: RetreatState) {
  const at = bot.entity!.position, from = state.from!;
  if (state.kind === 'creeper') {
    // Straight away from it; the edge guard keeps the final say over the keys at a drop.
    bot.look?.(Math.atan2(at.x - from.x, at.z - from.z) + Math.PI, 0, true);
    bot.setControlState('forward', true); bot.setControlState('sprint', true);
  } else {
    // Sideways out of the arrow's line.
    bot.look?.(Math.atan2(at.x - from.x, at.z - from.z) + Math.PI, 0, true);
    bot.setControlState('left', true);
  }
}
/**
 * One physics tick of the retreat. Keys are set every tick while engaged, after the other movers, like the lava reflex.
 * `allow` is the budget's say on starting one (a lit creeper's retreat is never asked about it).
 */
export function floorRetreatTick(bot: FloorBody, state: RetreatState, allow?: (kind: 'creeper' | 'arrow') => boolean): 'engaged' | 'released' | 'cornered' | null {
  const body = bot.entity;
  // Lava and breath come first (400, 300): while either holds the keys, the retreat neither steers nor takes the body.
  const yielding = bot.lavaReflex?.engaged === true || bot.breathingReflex?.engaged === true;
  if (!body || (bot.health ?? 20) <= 0 || body.isInLava || yielding) {
    if (!state.engaged) return null;
    state.engaged = false; releaseKeys(bot); return 'released';
  }
  const letGo = (outcome: 'released' | 'cornered') => { state.engaged = false; state.cooldown = RETREAT_COOLDOWN_TICKS; releaseKeys(bot); return outcome; };
  if (state.engaged) {
    state.ticks++;
    const threat = retreatThreat(bot, state.arrows ??= new Map());
    if (state.kind === 'creeper' && state.far) {
      // The nearest lit creeper still inside the safe distance (it may be further than the start's CREEPER_REACH by now); none: out of
      // its reach, gone, or no longer lit.
      const lit = nearestLitCreeper(bot, body.position, CREEPER_SAFE_METERS);
      if (!lit || state.ticks >= CREEPER_RETREAT_TICKS) return letGo('released');
      state.from = lit;
      // No headway (a wall the look-ahead did not see, a mob in the way, a block at the feet): cornered.
      if (body.position.distanceTo(state.checkpoint ?? body.position) >= CREEPER_HEADWAY) { state.checkpoint = body.position.clone(); state.stillTicks = 0; }
      else if ((state.stillTicks = (state.stillTicks ?? 0) + 1) >= CREEPER_STILL_TICKS) return letGo('cornered');
      const plan = creeperHeading(bot, lit, state.heading);
      if (!plan) return letGo('cornered');
      steerAlong(bot, state, plan); return null;
    }
    if (threat) state.from = threat.from;
    if (!threat || state.ticks >= RETREAT_TICKS || body.position.distanceTo(state.origin!) >= RETREAT_BLOCKS) return letGo('released');
    steer(bot, state); return null;
  }
  const threat = retreatThreat(bot, state.arrows ??= new Map());
  if (state.cooldown > 0) { state.cooldown--; return null; }
  if (!threat) return null;
  if (allow && !allow(threat.kind)) return null;
  // A lit creeper with no safe way away is not run at (a cliff, lava, a wall): the body is cornered, and makes its last stand.
  const far = threat.kind === 'creeper';
  const plan = far ? creeperHeading(bot, threat.from) : null;
  if (far && !plan) { state.cooldown = RETREAT_COOLDOWN_TICKS; return 'cornered'; }
  Object.assign(state, { engaged: true, kind: threat.kind, from: threat.from, origin: body.position.clone(), ticks: 0, done: false,
    far, heading: undefined, checkpoint: body.position.clone(), stillTicks: 0 });
  state.engagements++;
  if (plan) steerAlong(bot, state, plan); else steer(bot, state);
  return 'engaged';
}
/** The flee's look-ahead away from a lit creeper (`fleeHeadingPlan`: straight away when safe, else the nearest safe turn), or null. */
function creeperHeading(bot: FloorBody, from: Vec3, previous?: number): { yaw: number; jump: boolean } | null {
  try { return fleeHeadingPlan(bot, from, previous); } catch { return null; }
}
function steerAlong(bot: FloorBody, state: RetreatState, plan: { yaw: number; jump: boolean }) {
  state.heading = plan.yaw;
  bot.look?.(plan.yaw, 0, true);
  bot.setControlState('forward', true); bot.setControlState('sprint', true); bot.setControlState('jump', plan.jump);
}

/** The body's own meals: starving, or nearly dead (every other meal is the planner's, act's eat). */
const SELF_EAT_FOOD = 3;
const SELF_EAT_HEALTH = 6;
const NEVER_EAT = new Set(['pufferfish', 'chorus_fruit', 'suspicious_stew', 'spider_eye', 'poisonous_potato', 'enchanted_golden_apple']);
// (Whether a meal is critical, `eatIsCritical`, is floorBudget.ts's one definition: this choice, the tick's cut rule and the budget's exemption share it.)
/**
 * The mending meal: hurt and not full, nothing about to strike. A meal at food 18 or 19 gains almost no food, but it refills the saturation (cooked beef: +12.8, kept to the
 * food level): with the bar full and saturation left the body mends one health point every half second, at 18 or 19 without saturation one every four seconds (lab: the dragon stage
 * waited at food 17 to 19 for minutes, hurt; the body ate 0.5 times a run). The 1.6 s of the meal must not be struck: no hostile within MEND_HOSTILE_NEAR, no dragon danger, no
 * dragon fireball flying within MEND_FIREBALL_NEAR, no meal in lava. Cooked food only (raw meat and rotten flesh keep their own rules).
 */
const MEND_HOSTILE_NEAR = 8;
const MEND_FIREBALL_NEAR = 40;
const TOP_UP_FOOD = 14;
/** The shortest time between two meals the dragon's danger cuts (`installFloorReflexes`). */
const MEAL_CUT_GAP_MS = 5000;
function mendingMeal(bot: FloorBody, health: number, food: number): boolean {
  // Unhurt too, once the bar is down to TOP_UP_FOOD: autoEat skips a walking body until food 6 (and sprint needs food above 6), so the walk would spend the run hungry.
  if (!((health < 20 && food < 20) || food <= TOP_UP_FOOD)) return false;
  return mealDanger(bot, true) === null;
}
/**
 * What of the dragon would strike a meal now, or null: its breath, a fireball's line or its boxes reaching the body (`dragonHazards`), and for a
 * mending meal also a dragon fireball flying within MEND_FIREBALL_NEAR. Read when a meal is chosen and again on every tick while it is eaten
 * (`installFloorReflexes`: the meal is cut and the dragon's retreat comes next).
 */
export function mealDanger(bot: FloorBody, mend: boolean): string | null {
  try {
    const hazards = dragonHazards(bot);
    if (hazards.length) return hazards.map(hazard => hazard.why).join('・');
    if (!mend) return null;
    const at = bot.entity?.position;
    for (const entity of Object.values((bot as unknown as { entities?: Record<string, any> }).entities ?? {})) {
      if (entity?.name === 'dragon_fireball' && at && entity.position?.distanceTo?.(at) <= MEND_FIREBALL_NEAR) return `竜の火の玉が${MEND_FIREBALL_NEAR}m内`;
    }
  } catch { return mend ? '竜の危険が読めない' : null; }
  return null;
}
/**
 * 11/29 (the blaze room, 07:59): with food 17 and bread and beef carried the body went from 16 to 0.5 health in 20 s and ate nothing: below 6 health the meal waited for "no enemy within 5 m",
 * and above it nothing but a mending meal (no hostile within 8 m) was offered. A meal takes 1.6 s, and the bar it fills brings the regeneration back (full bar and saturation: one point every half
 * second), so with enemies round her the body eats at UNDER_FIRE_EAT_HEALTH or less while it backs away (`eatingWalksAway`), whatever is near and whatever the planner's fight is doing. Food 18 and
 * up gains next to nothing (the same line as the critical meal: CRITICAL_BY_HEALTH_MAX_FOOD), so no meal then.
 */
export const UNDER_FIRE_EAT_HEALTH = 10;
/** Hurt enough, food to gain, and a threat that can get at the body now (the mending meal is for the quiet; this is for the room that is not). */
export function underFireMeal(bot: FloorBody, wide = true): boolean {
  const health = bot.health ?? 20, food = bot.food ?? 20;
  if (!wide || !(health > 0 && health <= UNDER_FIRE_EAT_HEALTH) || food > CRITICAL_BY_HEALTH_MAX_FOOD || bot.entity?.isInLava) return false;
  // The cheap tests first: cooked food carried (the meal under fire is cooked food only); the threats (a fresh flood fill each) are read last, and shared for REACHING_CACHE_MS.
  if (!(bot.inventory?.items() ?? []).some(item => (FALLBACK_FOOD_POINTS[item.name] ?? 0) > 0 && !NEVER_EAT.has(item.name) && !RAW_FOOD.has(item.name) && item.name !== 'rotten_flesh')) return false;
  try { return reachingNow(bot).length > 0; } catch { return false; }
}
/** The threats that reach the body, read at most once in REACHING_CACHE_MS (the meal's choice, its tick and the step back while it is eaten ask every tick or 50 ms: a fresh read costs up to 15 ms per enemy). */
const REACHING_CACHE_MS = 250;
const reachingCache = new WeakMap<object, { at: number; entities: FloorEntity[] }>();
function reachingNow(bot: FloorBody): FloorEntity[] {
  const at = Date.now(), cached = reachingCache.get(bot);
  if (cached && at >= cached.at && at - cached.at < REACHING_CACHE_MS) return cached.entities;
  const entities = reachingThreats(bot).map(entry => entry.entity);
  reachingCache.set(bot, { at, entities });
  return entities;
}
/**
 * In the End a meal under fire does not cut the booked bed blast (bed_reserve / bed_burst: the dragon's landing window is short, and the body's own blast is what takes the health down there):
 * a hand of the planner that holds the bed, or a handover reserved for it, is left to run; the meal then waits for the ordinary rule (health 6 or less).
 */
export function underFireMayCutAct(bot: FloorBody): boolean {
  try {
    if (!isEnd(bot as never)) return true;
    const hand = String((bot as { actHandNow?: string }).actHandNow ?? '');
    return !(hand === 'bed_reserve' || hand === 'bed_burst' || reservationOf(bot));
  } catch { return true; }
}
/** 燃えて射線の中でも床が食べる体力（これ以下は、食べないと次の 1 発で死ぬ）。 */
const BURNING_MEAL_HEALTH = 5;
/** 燃えていて、射手（blaze・ghast・スケルトンの類）が体を見ている。 */
export function burningInSight(bot: FloorBody): boolean {
  let burning = false;
  try { burning = isBurning(bot as never); } catch { burning = false; }
  const at = bot.entity?.position;
  if (!burning || !at) return false;
  try { return shootersSeeing(bot, shootersInReach(bot, at).slice(0, 8), at).length > 0; } catch { return false; }
}
/** A meal that cannot wait (starving, or nearly dead with hunger to fill), by the mode's own test; every other meal of the body is a mending one. */
function criticalMeal(health: number, food: number, wide: boolean): boolean {
  return (food <= SELF_EAT_FOOD || health <= SELF_EAT_HEALTH) && (wide ? eatIsCritical(health, food) : (food <= 6 || (health <= 12 && food < 18)));
}
/**
 * Food to eat now, or null; never with an enemy at arm's length (standing to eat there killed the body, L18).
 *
 * The body eats by itself starving (food 3 or less), nearly dead (health 6 or less, with hunger to fill: `eatIsCritical`), or, cooked food
 * with no enemy near, hurt and not full or down to food 14 (`mendingMeal`); every other meal is the planner's (design mb-llm-centric 2.4). `wide` is the default mode (`FloorConfig.wideThreats`): cooked before raw, raw
 * meat and rotten flesh only when nothing else is carried; "an enemy within 5 m" does not count one that is walled off (`threatExposure`,
 * as in the flee). `wide = false` is `floor` mode: the production floor's own test (food <= 6, or health <= 12 and food < 18) on top.
 */
export function floorEatChoice(bot: FloorBody, wide = true): Item | null {
  const health = bot.health ?? 20, food = bot.food ?? 20;
  // 11/29: enemies round a hurt body: the meal is eaten there (`underFireMeal`), over the planner's fight and with enemies at arm's length.
  const underFire = underFireMeal(bot, wide);
  // 戦う印がある間は cover/flee と同じく体力5より上で待つ。射線の中の食事で退きを切らず、隠れた先の食事は頭が選ぶ。
  if (!underFire && isHeadCombatActive(bot)) return null;
  // The critical meal first (nearly dead with food 18 or more gains next to nothing): it keeps its raw meat and rotten flesh, its 5 m and its
  // danger rule; only a meal that is not critical is a mending one, cooked food only (the top-up at food 14 had taken the starving body's last raw meal away).
  const critical = criticalMeal(health, food, wide);
  const mend = wide && !critical && !underFire && mendingMeal(bot, health, food);
  if (!critical && !mend && !underFire) return null;
  // 75bb25b8（S2、lab rra 11/5）: 戦う印がある間は cover/flee と同じく体力 5 より上で待つ。射線の中の食事で退きを切らず、隠れた先の食事は頭が選ぶ。
  // 印は敵対の相手との戦いの時だけ立つ（combatOwner の fightsAHostile）ので、豚や羊の狩りの間の食事は止めない。
  if (!underFire && isHeadCombatActive(bot)) return null;
  // run62 #14（03:39:28〜30）: 燃えて射手の射線の中で 1.6 秒立ち止まって食べ、4.95→2.95。燃えて見られている間は、体力 5 以下を除いて食べない（射線を切るのが先）。
  // 11/29: not under fire (a blaze room is where the body burns in a shooter's line; the meal there is what the regeneration waits for).
  if (!underFire && health > BURNING_MEAL_HEALTH && burningInSight(bot)) return null;
  if (bot.entity?.isInLava || (!underFire && hostileWithin(bot, mend ? MEND_HOSTILE_NEAR : HOSTILE_NEAR, wide, wide))) return null;
  // A mending or under-fire meal that is not critical is cooked food only: raw meat and rotten flesh are not worth 1.6 s in front of an enemy.
  const cookedOnly = !critical && (mend || underFire);
  let items = (bot.inventory?.items() ?? []).filter(item => (FALLBACK_FOOD_POINTS[item.name] ?? 0) > 0 && !NEVER_EAT.has(item.name)
    && (item.name !== 'rotten_flesh' || food <= 6) && !(cookedOnly && (RAW_FOOD.has(item.name) || item.name === 'rotten_flesh')));
  if (wide) {
    // Cooked (or anything not raw) first; raw meat only when that is all there is.
    // Rotten flesh (hunger) comes after raw meat, though it fills more: it is the last resort, not something ready to eat.
    const rank = (name: string) => name === 'rotten_flesh' ? 2 : RAW_FOOD.has(name) ? 1 : 0;
    const ready = items.filter(item => rank(item.name) === 0);
    if (ready.length) items = ready;
    items.sort((a, b) => rank(a.name) - rank(b.name) || (FALLBACK_FOOD_POINTS[b.name] ?? 0) - (FALLBACK_FOOD_POINTS[a.name] ?? 0));
    return items[0] ?? null;
  }
  items.sort((a, b) => (FALLBACK_FOOD_POINTS[b.name] ?? 0) - (FALLBACK_FOOD_POINTS[a.name] ?? 0));
  return items[0] ?? null;
}

/**
 * While an under-fire meal is eaten the body walks away from the threats that can get at it (the flee's own heading: no lava, no drop, not toward them). Using an item slows a walk to a fifth and
 * ends a sprint, so this is a step back, not a run; the flee's own run takes over when the meal is over. The edge guard keeps the final say over the keys. Returns the function that ends it.
 */
export function eatingWalksAway(bot: FloorBody, port: FloorBody, tickMs = 50): () => void {
  const memory: { heading?: number } = {};
  const step = () => {
    try {
      const threats = reachingNow(bot).map(entity => entity.position);
      const keys = threats.length ? fleeKeys(bot, threats, memory) : null;
      if (!keys) { releaseKeys(port); return; }
      Promise.resolve(port.look?.(keys.yaw, 0, true)).catch(() => undefined);
      port.setControlState('forward', true); port.setControlState('sprint', false); port.setControlState('jump', keys.jump);
    } catch { /* another owner holds the body: its keys are not touched */ }
  };
  const timer = setInterval(step, tickMs);
  return () => { clearInterval(timer); try { releaseKeys(port); } catch { /* the new owner holds the keys */ } };
}

/**
 * True while the body's own safety reflexes are controlling it: a floor retreat, meal or armour change, the lava or breathing
 * reflex, or any other action holding a safety lease. The API's fast judgment waits while this is true (`facts.floorActive`).
 */
export function floorActive(bot: object): boolean {
  const b = bot as { floorReflexes?: FloorState; lavaReflex?: { engaged?: boolean }; breathingReflex?: { engaged?: boolean } };
  return b.floorReflexes?.retreat.engaged === true || !!b.floorReflexes?.busy || b.lavaReflex?.engaged === true
    || b.breathingReflex?.engaged === true || hasActiveSafetyLease(bot);
}

/**
 * r10 (run 34, +576): the reflex that holds the body now, as its action's name (`floor-flee`, `floor-cover`, `auto-swim` ...), or null. A safety
 * lease; a floor reflex that has begun and not ended (its hands are one lease each, the flee's segments follow one another with a tick
 * between, so the lease alone lets go for a moment between two); the lava and breathing reflexes. An act that comes while this holds waits
 * for it (`NativeCommonFcaBody`), rather than take the lock in the moment between two segments and be cut by the next.
 */
/** Run 45: the melee reflex is in an episode now (a hand runs, or the last ended less than MELEE_EPISODE_MS ago). */
export function meleeEpisode(bot: object, now = Date.now()): boolean {
  const state = (bot as { floorReflexes?: FloorState }).floorReflexes;
  return !!state?.melee && (state.busy === 'flee' || now - state.melee.lastEnd <= MELEE_EPISODE_MS);
}
export function reflexHeld(bot: object): string | null {
  const caps = safetyLeaseCapabilities(bot);
  if (caps.length) return caps[0];
  const b = bot as { floorReflexes?: FloorState; lavaReflex?: { engaged?: boolean }; breathingReflex?: { engaged?: boolean } };
  const state = b.floorReflexes;
  if (state?.retreat.engaged) return 'floor-retreat';
  if (state?.fleeEpisode) return 'floor-flee';
  if (state?.busy) return state.busy === 'eat' ? 'floor-eat' : state.busy === 'armor' ? 'floor-armor' : 'floor-flee';
  // The last stand at low health repeats once in LAST_STAND_GAP_MS (run 34 +576: eleven hands in 12 s, a hand each second): the gap between two
  // hands is the same reflex, as long as the health is low. An act that began in the gap was never handed the body (the next hand came first).
  const stood = state?.lastStandAt;
  if (state && stood !== undefined && ((bot as { health?: number }).health ?? 20) <= FLEE_HEALTH
    && (state.clock ?? Date.now)() - stood < LAST_STAND_GAP_MS + LAST_STAND_HOLD_MARGIN_MS) return 'floor-last-stand';
  if (b.lavaReflex?.engaged === true) return 'lava-escape';
  if (b.breathingReflex?.engaged === true) return 'auto-swim';
  return null;
}

/**
 * What the floor's budget is holding back right now (a closed latch, or the allowance used up), or null: the observation's
 * `facts.floorSilenced`, so that a mind that sees no reflex knows why none came. Nothing to say when the floor has no budget.
 */
export function floorSilenced(bot: object): string | null {
  const held = (bot as { floorReflexes?: FloorState }).floorReflexes?.budget?.silenced() ?? [];
  return held.length ? held.join(',') : null;
}

/**
 * Cells the flee will not run into: standing in or on any of these hurts, kills, (cobweb) holds the body for the enemy, carries it off
 * to another dimension (the portals) or springs a trap (a pressure plate, a tripwire). A nether portal is avoided too: it would only
 * take a body at low health somewhere the mind knows nothing of, and 4 s later.
 */
const LETHAL_TO_STAND_IN = new Set(['lava', 'fire', 'soul_fire', 'cactus', 'sweet_berry_bush', 'wither_rose', 'powder_snow', 'cobweb', 'campfire', 'soul_campfire',
  'nether_portal', 'end_portal', 'end_gateway', 'tripwire']);
const isLethalToStandIn = (name: unknown) => LETHAL_TO_STAND_IN.has(String(name)) || String(name).endsWith('_pressure_plate');
/** A stalagmite doubles the damage of a fall onto it. */
const LETHAL_TO_STAND_ON = new Set(['lava', 'magma_block', 'fire', 'soul_fire', 'campfire', 'soul_campfire', 'pointed_dripstone']);
/** The directions the flee may take around the one it prefers, nearest first: no further round than a right angle. */
const FLEE_TURNS = [0, Math.PI / 4, -Math.PI / 4, Math.PI / 2, -Math.PI / 2];
/** The dragon's retreat may turn further (a cloud on the body has no "away"): a heading that runs toward a source is still left out. */
const FLEE_TURNS_WIDE = [...FLEE_TURNS, 3 * Math.PI / 4, -3 * Math.PI / 4, Math.PI];
/** A heading that brings the body more than this much nearer to a threat within TOWARD_RANGE than it is now runs toward it. */
const TOWARD_RANGE = 10;
const TOWARD_MARGIN = 0.75;
const TOWARD_RUN = 8;
/** The height the body steps up without a jump, and its height: a block above the one is a wall, one below the other bumps the head. */
const STEP_UP = 0.6;
const BODY_HEIGHT = 1.8;
/** A jump lifts the feet a little over a block (1.25): a whole block is climbed by jumping, with a hair to spare for a position that is not exact. */
const JUMP_UP = 1.001;
/** How high the feet get in a jump above the take-off (a jump's arc peaks 1.25 blocks up). */
const JUMP_APEX = 1.25;
/** A jump is pressed when the body's speed over the ground points within about 25 degrees of the heading (cosine), or is below this (blocks per tick). */
const JUMP_ALONG = 0.9;
const JUMP_STANDSTILL = 0.05;
/** How far below the feet the landing of a step down is looked for. */
const LANDING_SCAN = 8;
const EDGE = 1e-6;
type FleeBlock = { name?: string; boundingBox?: string; shapes?: number[][]; isWaterlogged?: boolean; getProperties?: () => Record<string, unknown> } | null;
type TerrainBody = { blockAt?(position: Vec3): FleeBlock };

/** The way a heading runs along the ground (its unit vector on the x and z axes). */
type Heading = { dx: number; dz: number };
/** A heading enters a cell through a face only when it runs across that face at more than this (sin 22.5 degrees). */
const ENTRY_AXIS = 0.38;
const FACE_EPS = 1e-6;

/**
 * How high the part of a stair that a body running along `dir` meets first is: the low step of a stair met from its front (0.5, then the
 * body climbs on to the back half), the whole block when it comes at the back or at the side of the high half (a jump). The height of the
 * shapes that touch the face(s) of the block the heading enters through (and where the lowest of them begins: an upside-down stair is an
 * overhang); null when the shapes say nothing of it.
 */
function stairEntry(shapes: number[][] | undefined, dir: Heading): { low: number; high: number } | null {
  if (!Array.isArray(shapes) || !shapes.length) return null;
  let low = Infinity, high = 0;
  const touching = (touches: (shape: number[]) => boolean) => {
    for (const shape of shapes) {
      if (!touches(shape) || !Number.isFinite(shape[1]) || !Number.isFinite(shape[4])) continue;
      low = Math.min(low, shape[1]); high = Math.max(high, shape[4]);
    }
  };
  if (dir.dx > ENTRY_AXIS) touching(shape => shape[0] <= FACE_EPS);
  else if (dir.dx < -ENTRY_AXIS) touching(shape => shape[3] >= 1 - FACE_EPS);
  if (dir.dz > ENTRY_AXIS) touching(shape => shape[2] <= FACE_EPS);
  else if (dir.dz < -ENTRY_AXIS) touching(shape => shape[5] >= 1 - FACE_EPS);
  return high > 0 && Number.isFinite(low) ? { low, high } : null;
}

/**
 * The part of a cell, bottom to top (0 to 1), that stops a body walking, or null when it does not. Read from the block's shapes when it
 * has them; a stair is judged by the part the heading `dir` meets first (a body walks up a stair from the low side, but the back of one is
 * a block to jump), and without shapes (or a heading) by its low step; without shapes a slab is half a block and a carpet a sliver, so that
 * stepping up onto either is not taken for a wall.
 */
function blockSpan(block: FleeBlock, dir?: Heading): { low: number; high: number } | null {
  if (!block || block.boundingBox !== 'block') return null;
  const name = String(block.name ?? '');
  if (name.endsWith('_stairs')) return (dir ? stairEntry(block.shapes, dir) : null) ?? { low: 0, high: 0.5 };
  if (Array.isArray(block.shapes) && block.shapes.length) {
    const low = Math.min(...block.shapes.map(shape => shape[1])), high = Math.max(...block.shapes.map(shape => shape[4]));
    if (Number.isFinite(low) && Number.isFinite(high)) return { low, high };
  }
  if (name.endsWith('_slab')) return { low: 0, high: 0.5 };
  if (name.endsWith('_carpet')) return { low: 0, high: 0.0625 };
  if (name === 'lily_pad') return { low: 0, high: 0.09375 };
  return { low: 0, high: 1 };
}

/** What a column offers a body whose feet are at `feetY` (its cells counted from `stand`, the block the feet rest on): a wall, ground at some height (by a step or a jump), or no ground. */
type Column = { kind: 'wall' } | { kind: 'open' } | { kind: 'ground'; top: number; jump: boolean };

/** Whether the cell `y` of a column holds something that would stop a body standing with its feet at `feet` (a block whose top is not above `feet` does not). */
function stopsBodyAt(terrain: TerrainBody, x: number, y: number, z: number, feet: number, dir: Heading): boolean {
  const span = blockSpan(terrain.blockAt!(new Vec3(x, y, z)), dir);
  return !!span && y + span.high > feet + EDGE && y + span.low < feet + BODY_HEIGHT - EDGE;
}

/**
 * Reads the column (cx, cz) for a body at `feetY` coming from the column (fromX, fromZ): a block that rises no more than STEP_UP is a
 * step; one whole block that rises up to a block is climbed by jumping, if the body has room to go up it (the target's two cells above
 * the new floor are free, and so is the cell above the head where it takes off: the pathfinder's own rule for a jump); anything else
 * that meets the body is a wall.
 */
function readColumn(terrain: TerrainBody, cx: number, cz: number, fromX: number, fromZ: number, stand: number, feetY: number, cells: FleeBlock[], dir: Heading): Column {
  let support: number | null = null, jump: number | null = null;
  for (const [index, block] of cells.entries()) {
    const span = blockSpan(block, dir);
    if (!span) continue;
    const low = stand + index + span.low, top = stand + index + span.high;
    if (low >= feetY + BODY_HEIGHT) continue;
    const up = top - feetY;
    // A stair is judged by its first step, but the body climbs it to the top of the block: the next cells are read from there.
    if (up <= STEP_UP) support = Math.max(support ?? -Infinity, String(block?.name ?? '').endsWith('_stairs') ? stand + index + 1 : top);
    else if (up <= JUMP_UP && span.low === 0 && span.high === 1) jump = Math.max(jump ?? -Infinity, top);
    else return { kind: 'wall' };
  }
  if (jump !== null) {
    const target = jump;
    for (let index = 0; index <= 3; index++) {
      // Room for the body on top of the block (its two cells above), and over the head where the jump begins.
      if (stopsBodyAt(terrain, cx, stand + index, cz, target, dir)) return { kind: 'wall' };
      const span = blockSpan(terrain.blockAt!(new Vec3(fromX, stand + index, fromZ)));
      if (span && stand + index + span.high > feetY + BODY_HEIGHT + EDGE && stand + index + span.low < target + BODY_HEIGHT - EDGE) return { kind: 'wall' };
    }
    return { kind: 'ground', top: target, jump: true };
  }
  return support !== null ? { kind: 'ground', top: support, jump: false } : { kind: 'open' };
}

/** Whether the body would be hurt, held or sent off by standing on this block (the floor of a cell it stands in) or in it. */
const isHazardousToStandOn = (name: unknown) => LETHAL_TO_STAND_ON.has(String(name)) || isLethalToStandIn(name);

/**
 * Where a step down through air lands: the top of the first block under the column (lethal: onto lava, magma, a campfire and the like, or
 * through fire or a web on the way, or nothing to land on within LANDING_SCAN), or null when the way down meets water or unloaded ground
 * (the frame is then left as it was, as before).
 */
function landing(terrain: TerrainBody, cx: number, cz: number, stand: number, dir: Heading): { top: number | null; lethal: boolean } {
  for (let y = stand - 1; y >= stand - LANDING_SCAN; y--) {
    const block = terrain.blockAt!(new Vec3(cx, y, cz));
    if (!block) return { top: null, lethal: false };
    if (isHazardousToStandOn(block.name)) return { top: null, lethal: true };
    if (holdsWater(block)) return { top: null, lethal: false };
    const span = blockSpan(block, dir);
    if (span) return { top: y + span.high, lethal: false };
  }
  // Eight blocks of air and no ground (water and unloaded cells returned above): a fall that costs health.
  return { top: null, lethal: true };
}

/**
 * Whether the body can stand on the ground `column.top` reads in the column (cx, cz) and move through the cells above it: the block it
 * stands on is not one that hurts or holds it (magma, a campfire, a stalagmite, fire, cactus ...), and none of the cells the body fills there
 * (and the one its head reaches after a jump) holds lava, fire, a web or another trap. A jump onto a block is judged by the block it lands
 * ON, not only by the one under the block it climbs (P8 sixth review, M1/L2).
 */
function groundIsSafe(terrain: TerrainBody, cx: number, cz: number, top: number): boolean {
  const supporting = Math.ceil(top - EDGE) - 1;
  if (isHazardousToStandOn(terrain.blockAt!(new Vec3(cx, supporting, cz))?.name)) return false;
  for (let y = supporting + 1; y < top + BODY_HEIGHT - EDGE; y++) {
    if (isLethalToStandIn(terrain.blockAt!(new Vec3(cx, y, cz))?.name)) return false;
  }
  return true;
}

/** How far to each side of the line the body reaches (half its width and a little more: a run drifts off the line it was planned on). */
const BODY_REACH = 0.4;
/** Half the body's width, less a hair: a block the box of the body overlaps there stops it (Endra 19: a body shut in at four sides took a heading through the corner between two blocks). */
const BODY_HALF = 0.29;
/** A cell this far behind the heading (cosine) is one the body is leaving, not walking into. */
const TOUCH_BEHIND = -0.35;
/**
 * Whether the body, with its feet at `level`, would be stopped by a block in the cell (bx, bz) that its width touches beside (or at a corner of) the line: any block that reaches
 * into the body's height and rises more than a step above `level` (a block a step high is stepped onto, as in `readColumn`). Read without the heading, so that a stair counts by its low step.
 */
function touchWall(terrain: TerrainBody, bx: number, bz: number, level: number): boolean {
  for (let y = Math.floor(level - 0.01); y <= Math.floor(level + BODY_HEIGHT - EDGE); y++) {
    const span = blockSpan(terrain.blockAt!(new Vec3(bx, y, bz)));
    if (span && y + span.high > level + STEP_UP + EDGE && y + span.low < level + BODY_HEIGHT - EDGE) return true;
  }
  return false;
}
/**
 * Whether the column (cx, cz) beside the path holds a hazard where the body could touch it: in the cells from the head of a body standing
 * on `stand` down to the first block that would stop a fall (or water), anything the flee will not stand on or in.
 */
function columnHasHazard(terrain: TerrainBody, cx: number, cz: number, stand: number): boolean {
  for (let y = stand + 2; y >= stand - LANDING_SCAN; y--) {
    const block = terrain.blockAt!(new Vec3(cx, y, cz));
    if (!block) return false;
    if (isHazardousToStandOn(block.name)) return true;
    if (block.boundingBox === 'block' || holdsWater(block)) return false;
  }
  return false;
}

/** How far along the heading the cells are told apart (every cell the line crosses is read, also the ones a coarser step would skip over). */
const SCAN_SAMPLE = 0.25;
/** The reach of one flight over steps: a running body comes down about this far (in blocks) beyond the edge it left (see `descentIsDangerous`). */
const FLIGHT_REACH = 2;

/**
 * The most the body may come down at a cell: a fall costs nothing up to three blocks, and the limit is the edge guard's (one point to
 * spare). A running body does not stop at each cell of a flight of steps: it comes off one ledge with the speed to clear the next, so the
 * drop at a cell is judged from the HIGHEST floor within the FLIGHT_REACH blocks of the heading before it (two cells on a straight line):
 * a slope of one block per block (or 1.5) is run, steps of two or three blocks each are not (open-loop: 2:1 fell six blocks, 3:1 fifteen;
 * P8 sixth review, M2). `apex` is the top of a jump's arc, when the body is to jump (the flight may end anywhere under it).
 */
function descentIsDangerous(passed: Array<{ d: number; y: number }>, at: number, to: number, apex = -Infinity): boolean {
  let from = apex;
  for (const cell of passed) if (cell.d >= at - FLIGHT_REACH - 0.01) from = Math.max(from, cell.y);
  return fallIsDangerous(from - to, 1);
}

/**
 * Walks a heading for the look-ahead and says whether it is safe, and whether the body must jump to follow it (a whole block to climb
 * within two blocks). Every cell the line crosses is read in order (the body would be in each).
 *
 * The body is followed from cell to cell at its own height: after a step up (by a jump or a half block) or a step down the next cell is
 * read from the new floor. So a slope of one block per block, up or down, is run; what is refused is a cell where the body would come down
 * more than three blocks from the highest floor of the two blocks before it (a single drop of four, or steps of two blocks each:
 * `descentIsDangerous`), lava, fire and the rest below, and a landing (also on top of a block it jumps onto) that hurts.
 */
function scanHeading(bot: FloorBody, at: Vec3, yaw: number): { safe: boolean; jump: boolean } {
  const walked = walkHeading(bot, at, yaw);
  if (!walked.safe || !walked.jump) return walked;
  // A sprint jump flies about four blocks and comes down at the end of the flight, not on the step it was pressed for: from the top of the arc
  // (a block and a quarter over the take-off). So every cell the flight can end in is judged as a drop from there (open-loop: a jump toward a
  // plateau that ends in a drop of five fell 5.25 blocks). The take-off is where the body is now; the jump is pressed at once.
  return { safe: walkHeading(bot, at, yaw, at.y + JUMP_APEX).safe, jump: true };
}

/** `route` asks for a complete, loaded walking trace to that distance, rejecting jumps and walls along its whole length. */
function walkHeading(bot: FloorBody, at: Vec3, yaw: number, apex?: number, route?: { distance: number; path: Vec3[] }): { safe: boolean; jump: boolean } {
  const terrain = bot as unknown as TerrainBody;
  if (typeof terrain.blockAt !== 'function') return { safe: !route, jump: false };
  const dx = -Math.sin(yaw), dz = -Math.cos(yaw), heading: Heading = { dx, dz };
  let jump = false;
  try {
    const start = Math.floor(at.y - 0.01);
    const here = terrain.blockAt(new Vec3(Math.floor(at.x), start, Math.floor(at.z)));
    const swimmingNow = holdsWater(here) || (here?.boundingBox !== 'block' && holdsWater(terrain.blockAt(new Vec3(Math.floor(at.x), start + 1, Math.floor(at.z)))));
    let reachesShallow = false, feetY = at.y, fromX = Math.floor(at.x), fromZ = Math.floor(at.z);
    let traced = 0;
    const traceTo = (until: number) => {
      if (!route) return;
      for (let d = traced + SCAN_SAMPLE; d < until - EDGE; d += SCAN_SAMPLE) route.path.push(new Vec3(at.x + dx * d, feetY, at.z + dz * d));
    };
    // The cells the line crosses, in order, how far along it each is entered, and the cells beside it that the body's width reaches there.
    type Touched = Map<string, [number, number]>;
    const cells: Array<{ cx: number; cz: number; x: number; z: number; d: number; beside: Map<string, [number, number]>; touch: Touched }> = [];
    // The cells the body's box overlaps while the line is still in the cell it starts in (the cells beside the line are only kept from the first cell entered).
    const startTouch: Touched = new Map();
    let lastX = fromX, lastZ = fromZ;
    const distance = route?.distance ?? FLEE_LOOKAHEAD;
    for (let d = SCAN_SAMPLE; d <= distance + 1e-9; d += SCAN_SAMPLE) {
      const x = at.x + dx * d, z = at.z + dz * d, cx = Math.floor(x), cz = Math.floor(z);
      if (cx !== lastX || cz !== lastZ) { cells.push({ cx, cz, x, z, d, beside: new Map(), touch: new Map() }); lastX = cx; lastZ = cz; }
      const current = cells[cells.length - 1];
      for (const ox of [-BODY_HALF, BODY_HALF]) for (const oz of [-BODY_HALF, BODY_HALF]) {
        const tx = Math.floor(x + ox), tz = Math.floor(z + oz);
        if (tx === (current?.cx ?? fromX) && tz === (current?.cz ?? fromZ)) continue;
        if ((tx + 0.5 - x) * dx + (tz + 0.5 - z) * dz < TOUCH_BEHIND) continue;
        (current ? current.touch : startTouch).set(`${tx},${tz}`, [tx, tz]);
      }
      if (!current) continue;
      for (const ox of [-BODY_REACH, BODY_REACH]) for (const oz of [-BODY_REACH, BODY_REACH]) {
        const bx = Math.floor(x + ox), bz = Math.floor(z + oz);
        if (bx !== current.cx || bz !== current.cz) current.beside.set(`${bx},${bz}`, [bx, bz]);
      }
    }
    // A block beside the first cell that the body's width touches while the line is still in it stops the body, wherever the line itself is open.
    const onLine = new Set(cells.map(cell => `${cell.cx},${cell.cz}`));
    for (const [key, [bx, bz]] of startTouch) if (!onLine.has(key) && touchWall(terrain, bx, bz, at.y)) return { safe: false, jump };
    // The height of the feet in each cell passed (the first is where the body is).
    const passed = [{ d: 0, y: at.y }];
    for (const { cx, cz, x, z, d, beside, touch } of cells) {
      traceTo(d);
      const stand = Math.floor(feetY - 0.01);
      const floor = terrain.blockAt(new Vec3(cx, stand, cz)), feet = terrain.blockAt(new Vec3(cx, stand + 1, cz)), head = terrain.blockAt(new Vec3(cx, stand + 2, cz));
      if (route && [floor, feet, head].some(block => !block)) return { safe: false, jump };
      if ([floor, feet, head].some(block => isLethalToStandIn(block?.name))) return { safe: false, jump };
      // What the feet would rest on: the floor cell, or the one under it when that is open (a step down).
      const resting = floor && floor.boundingBox === 'block' ? floor : terrain.blockAt(new Vec3(cx, stand - 1, cz));
      if (LETHAL_TO_STAND_ON.has(String(resting?.name))) return { safe: false, jump };
      // The body is 0.6 wide, and a run does not keep to the line: a trap or a lava, magma or fire cell it would brush is as bad as one under it.
      for (const [bx, bz] of beside.values()) if (columnHasHazard(terrain, bx, bz, stand)) return { safe: false, jump };
      const swim = holdsWater(floor) || (floor?.boundingBox !== 'block' && holdsWater(feet));
      if (swim && !swimmingNow) return { safe: false, jump };
      if (!swim) reachesShallow = true;
      // A wall in the first two blocks: the run would be into it. (Further on the flee has stopped by then, and the frame is left as it is.)
      const column = readColumn(terrain, cx, cz, fromX, fromZ, stand, feetY, [floor, feet, head], heading);
      if (column.kind === 'wall' && (route || d <= 2)) return { safe: false, jump };
      // The cells the body's width touches beside the line and at the corners of the cell it enters: a block there that is more than a step is a wall (a heading through the corner between two blocks is shut).
      if (route || d <= 2) {
        const level = column.kind === 'ground' ? column.top : feetY;
        for (const [key, [bx, bz]] of touch) if (!onLine.has(key) && touchWall(terrain, bx, bz, level)) return { safe: false, jump };
      }
      // Any drop that would cost health (more than three blocks, or lava below), judged as the edge guard does with one point to spare,
      // from the floor the body stands on at the cell before: a slope is a row of small drops, not one big one.
      if (!blockSpan(floor, heading) && edgeRisk(bot as any, x, feetY, z, 1) !== null) return { safe: false, jump };
      if (column.kind === 'ground') {
        if (route && column.jump) return { safe: false, jump: true };
        if (!groundIsSafe(terrain, cx, cz, column.top) || descentIsDangerous(passed, d, column.top, apex)) return { safe: false, jump };
        if (column.jump && d <= 2) jump = true;
        feetY = column.top;
      } else if (column.kind === 'open' && !swim) {
        const down = landing(terrain, cx, cz, stand, heading);
        if (down.lethal) return { safe: false, jump };
        // The drop at this cell, from the highest floor of the blocks before it (see `descentIsDangerous`).
        if (down.top !== null && descentIsDangerous(passed, d, down.top, apex)) return { safe: false, jump };
        if (down.top !== null) feetY = down.top;
      }
      passed.push({ d, y: feetY });
      route?.path.push(new Vec3(x, feetY, z));
      traced = d;
      fromX = cx; fromZ = cz;
    }
    if (swimmingNow && !reachesShallow) return { safe: false, jump };
    traceTo(distance);
    if (route) route.path.push(new Vec3(at.x + dx * distance, feetY, at.z + dz * distance));
  } catch { return { safe: !route, jump: false }; }
  return { safe: true, jump };
}

/**
 * Whether running from `at` along `yaw` for the look-ahead meets lava, fire, a drop that would cost health, a wall, or (from land) deep
 * water. The edge guard also clips a step over a ledge or into lava at the physics tick, but the flee does not rely on it alone: a heading
 * that leads there is not taken. Missing terrain data (no `blockAt`, an unloaded cell) is not a danger, as in the guard.
 *
 * The cells are read by what the feet stand on, not by the cell the position falls in: on a slab, soul sand, farmland, a path, a carpet,
 * mud, honey, a lily pad or a stair the position is inside the floor block's own cell (y 64.5 on a slab at 64), and taking that cell for
 * the feet's turned every such floor into a wall, so that the low-health flee never started there (P8 third review, H1). `stand` is the
 * block the feet rest on (the edge guard's `floorY`); the body fills the two cells above it; and a wall is any block that would stop the
 * body, judged by its real top and bottom: half a block up is a step, a whole block up is a jump (when there is room above it), more is a
 * wall. The body is followed along the heading, so a slope of one block per block, up or down, is open ground (P8 fifth review, M2).
 *
 * The drop at a cell is judged from the highest floor of the two blocks before it, so a slope of 1:1 or 1.5:1 is run and steps of two or more
 * blocks each (2:1, terraces) are not: a running body clears one step and comes down on the next (P8 sixth review, M2). A heading that needs a
 * jump is judged again for the flight, from the top of the arc. Every cell the line crosses is read, and the cells the body's width reaches
 * beside it are checked for traps and lava (a run does not keep to the line). The block a jump lands on, and the cells its head passes, are
 * read like any other (M1, L2); a stair is read on the side the heading meets (L3).
 *
 * Also refused: the portals, pressure plates and tripwires (a trap, another dimension) and a fall onto a stalagmite.
 *
 * In water the flee only runs for a shore: a heading is taken only when it reaches ground that is not deep water within the look-ahead,
 * so that being chased by a drowned does not send the body out to sea. From land it does not run into deep water.
 */
export function fleeHeadingSafe(bot: FloorBody, at: Vec3, yaw: number): boolean { return scanHeading(bot, at, yaw).safe; }

/** Whether running along `yaw` brings the body more than TOWARD_MARGIN nearer to a threat (within TOWARD_RANGE) than it stands now. */
function runsToward(at: Vec3, yaw: number, from: Vec3[]): boolean {
  const dx = -Math.sin(yaw), dz = -Math.cos(yaw);
  return from.some(point => {
    const ax = point.x - at.x, az = point.z - at.z, distance = Math.hypot(ax, az);
    if (distance > TOWARD_RANGE) return false;
    const along = Math.max(0, Math.min(TOWARD_RUN, ax * dx + az * dz));
    return Math.hypot(ax - dx * along, az - dz * along) < distance - TOWARD_MARGIN;
  });
}

/**
 * Where `from` pushes the body: the yaw straight away from the sum of the threats' pushes, each weighted by 1 / distance squared (the
 * near one counts most). Threats on two sides push against each other and what is left is noise (the legacy note, paid run L65), and a
 * push can also lead past another threat on the same line: then the legacy gap heading (`escapeHeading`, the way that stays farthest
 * from every one) is used instead.
 */
function repulsionYaw(at: Vec3, from: Vec3[]): number {
  let sx = 0, sz = 0, weights = 0;
  for (const point of from) {
    const ax = at.x - point.x, az = at.z - point.z, distance = Math.max(Math.hypot(ax, az), 0.5), weight = 1 / (distance * distance);
    sx += (ax / distance) * weight; sz += (az / distance) * weight; weights += weight;
  }
  const strength = weights > 0 ? Math.hypot(sx, sz) / weights : 0;
  const pushed = Math.hypot(sx, sz) < 1e-9 ? 0 : Math.atan2(sx, sz) + Math.PI;
  if (from.length > 1 && (strength < 0.3 || runsToward(at, pushed, from))) {
    const gap = escapeHeading({ x: at.x, z: at.z }, from.map(point => ({ x: point.x, z: point.z })), null, 12);
    return Math.atan2(-gap.x, -gap.z);
  }
  return pushed;
}

/**
 * The yaw to flee along from `from` (one threat, or all of them: the heading is the repulsion of every one, weighted by nearness): straight
 * away when that is safe, else the nearest safe turn that does not run toward another threat; null when no way out is safe. With more
 * than one threat and a `previous` heading, that one is kept while it is still safe, does not run toward a threat and is within 45 degrees
 * of the new push (hysteresis: the push shifts as the threats move, and a heading that follows it tick by tick zigzags).
 */
export function fleeHeading(bot: FloorBody, from: Vec3 | Vec3[], previous?: number): number | null {
  return fleeHeadingPlan(bot, from, previous)?.yaw ?? null;
}
/** With several threats the previous heading is kept while it is still safe and within this angle of the new push: no zigzag as the push shifts. */
const HEADING_HOLD = Math.PI / 4 + 1e-9;
const angleBetween = (a: number, b: number) => Math.abs(Math.atan2(Math.sin(a - b), Math.cos(a - b)));
/**
 * `fleeHeading`, with whether the body must jump to follow it (a whole block to climb a step or two ahead). `previous` is the last heading of the run.
 * `noJump` (the dragon's reach: a body in the air cannot step aside) takes only a heading that is walked on the level.
 */
export function fleeHeadingPlan(bot: FloorBody, from: Vec3 | Vec3[], previous?: number, options: { noJump?: boolean; wide?: boolean } = {}): { yaw: number; jump: boolean } | null {
  const at = bot.entity?.position; if (!at) return null;
  const sources = Array.isArray(from) ? from : [from];
  if (!sources.length) return null;
  const away = repulsionYaw(at, sources);
  const allowed = (scan: { safe: boolean; jump: boolean }) => scan.safe && !(options.noJump && scan.jump);
  if (previous !== undefined && sources.length > 1 && angleBetween(previous, away) <= HEADING_HOLD && !runsToward(at, previous, sources)) {
    const held = scanHeading(bot, at, previous);
    if (allowed(held)) return { yaw: previous, jump: held.jump };
  }
  for (const turn of options.wide ? FLEE_TURNS_WIDE : FLEE_TURNS) {
    const yaw = away + turn;
    if (turn !== 0 && runsToward(at, yaw, sources)) continue;
    const scan = scanHeading(bot, at, yaw);
    if (allowed(scan)) return { yaw, jump: scan.jump };
  }
  return null;
}

/** What the flee is run from: every threat in range (the nearest first in `from`, for logging and the single-threat callers), and how near the nearest is. */
export interface FleeThreat { from: Vec3; threats: Vec3[]; nearest: number }

/**
 * The threats to run from at low health: every `isThreat` entity that can get at the body (not walled off) within the flee's range, which is
 * wider for a kind that shoots, and wider once an episode is running (`keeping`: so that the body is not let go at 8.1 m). Null above FLEE_HEALTH.
 */
/**
 * Shooters that hold their place and fire only at what they see (utils/huntBlaze: a blaze goes after a body it has lost sight of for a fifth of a second and no longer; a ghast does not
 * go after one at all). S2 (2026-11-02, the c1 hideout): at eight hearts the body rested in a corridor no blaze of the spawner can see, a blaze twelve metres off "could reach" it, and the flee
 * found no way and the last stand dug the floor out from under it seven times. Out of such a shooter's sight, farther than this, it is no threat that can get at the body.
 */
const SIGHT_ONLY_SHOOTERS = new Set(['blaze', 'ghast']);
const SIGHT_ONLY_NEAR_M = 6;
/**
 * run62 #17（02:34:35）: cover が射線を切った 58ms 後、低体力の逃走が見えていないスケルトンから離れる向きへ走り、見える所へ出て 5 発目で死んだ。
 * スケルトンの類は弓で撃つだけで、見えない体には何もできない。見えていない間は、距離にかかわらず逃げる相手に数えない。
 */
const BOW_SHOOTERS = new Set(['skeleton', 'stray', 'bogged']);
const outOfSightOfAShooter = (name: string, exposure: string, distance: number): boolean => exposure !== 'seen'
  && ((SIGHT_ONLY_SHOOTERS.has(name) && distance > SIGHT_ONLY_NEAR_M) || BOW_SHOOTERS.has(name));

/**
 * 11/30 fix 8: whether the reflexes that STRIKE BACK (the melee hand, the engagement rule) leave this kind to the head's fight. (1) A hand of the head that RUNS and names the kind: left (`headRunsKind`, not the
 * grace of an ended one). (2) What the planner took on for a time (`engageFor`; the act `accept-threat`) above the flee's health: left, as before. (3) The same word put up by the fight hand as it ended
 * (`afterHand`, which keeps the body from stepping off the rim between two hands): left, unless an enemy of that kind has struck the body in the last STRUCK_LATELY_MS; then the blow back is let through
 * and the kind is added to `letThrough`, so the caller makes no step or wall for it.
 */
function strikeLeftToHead(bot: FloorBody, name: string, health: number, t: number, letThrough?: Set<string>): boolean {
  if (headRunsKind(bot, name, t)) return true;
  if (!(health > FLEE_HEALTH) || !engagedWithAny(bot, [name], { exceptAccepted: true })) return false;
  if (engagedWithAny(bot, [name], { exceptAccepted: true, exceptAfterHand: true })) return true;
  if (!struckByKindLately(bot, name, t)) return true;
  letThrough?.add(name);
  return false;
}

export function fleeThreat(bot: FloorBody, keeping = false): FleeThreat | null {
  const health = bot.health ?? 20, at = bot.entity?.position;
  const spawner = at ? spawnerRetreatZone(bot) : null;
  if (!at || !(health > 0 && health <= (spawner ? SPAWNER_RETREAT_HEALTH : stopGuardActive(bot) ? 20 : dynamicFleeHealth(bot))) || bot.entity?.isInLava) return null;
  const found: Array<{ distance: number; position: Vec3 }> = [];
  let blade: boolean | undefined;
  for (const entity of others(bot)) {
    if (!isThreat(bot, entity)) continue;
    const name = String(entity.name).toLowerCase(), shooter = SHOOTERS.has(name) || bot.shootsAtBody?.(name) === true;
    if (headFightsKind(bot, name)) continue;
    const range = shooter ? (keeping ? FLEE_KEEP_RANGE_SHOOTER : FLEE_RANGE_SHOOTER) : (keeping ? FLEE_KEEP_RANGE : FLEE_RANGE);
    const distance = entity.position.distanceTo(at);
    if (distance > range) continue;
    // end1110r1: a witch within WITCH_CONTACT_M is the melee hand's (a blow back), not a reason to run, while a blade is carried.
    if (name === 'witch' && distance <= WITCH_CONTACT_M) {
      try { blade ??= !!bestBlade(bot.inventory?.items() ?? []); } catch { blade = false; }
      if (blade) continue;
    }
    let sealed = false;
    try {
      const exposure = threatExposure(bot as any, entity as any);
      sealed = exposure === 'sealed' || outOfSightOfAShooter(name, exposure, distance);
    } catch { sealed = false; }
    if (!sealed) found.push({ distance, position: entity.position });
  }
  if (!found.length) return null;
  found.sort((a, b) => a.distance - b.distance);
  // The spawner is run from too (never toward it), without being the nearest that is reported.
  return { from: found[0].position, threats: [...found.map(item => item.position), ...(spawner ? [spawner] : [])], nearest: found[0].distance };
}

export interface FleeStart extends FleeThreat { continuing: boolean }
/** A command (the API's) is queued for the body behind this lease. */
const commandWaiting = (bot: object) => (actionLeaseStatus(bot)?.waitQueue ?? 0) > 0;
/** One of the API's own escape or shelter commands is running (it is already getting the body away: the floor does not cut it). */
const escapeRunning = (bot: object) => activeActionCapabilities(bot).some(capability => ESCAPE_SKILLS.has(capability));
/**
 * Whether the low-health flee may run a segment now, and from what. Precedence (P8): a floor retreat, meal or armour change, or any other
 * safety lease holds the body first; the API's own escape skills (flee-from, a shelter) are never cut; a command waiting for the body
 * ends the segment (`runLowHealthFlee`) and, with it, the episode. A fight or a task action under it is cut: at this health the API's fast judgment would cut it too.
 * A new episode costs one of the two in 20 seconds; the segments after the first (`continuing`) are part of it and cost nothing.
 */
export function fleeStart(bot: FloorBody, state: FloorState, now: number): FleeStart | null {
  const endEpisode = (outcome?: ReflexOutcome) => {
    const episode = state.fleeEpisode; if (!episode) return;
    state.fleeEpisode = undefined;
    try { episode.end?.(outcome ?? episode.outcome); } catch { /* a report must not change what the reflex did */ }
  };
  // An episode nobody came back to (the body was held by something else for longer than it could run) is over.
  if (state.fleeEpisode && now - state.fleeEpisode.startedAt > FLEE_EPISODE_MS + 2000) endEpisode();
  // Healthy, and nothing to end: nothing to do (this runs every physics tick).
  if (!state.fleeEpisode && !((bot.health ?? 20) > 0 && (bot.health ?? 20) <= fleeHealthLimit(bot))) return null;
  if (state.retreat.engaged || state.busy || hasActiveSafetyLease(bot)) return null;
  if (bot.lavaReflex?.engaged === true || bot.breathingReflex?.engaged === true) return null;
  if (escapeRunning(bot)) return null;
  // After a refusal the ground is not read again for half a second: a body that cannot run must not cost the tick a search every 50 ms.
  if (now < (state.fleeRefusedUntil ?? 0)) return null;
  // run62 #17: cover が射線を切った後 COVER_HOLD_MS は、近接の敵が 4m 内に来ていない限り走らない（陰から出ると撃たれる）。
  if (now - (state.coverCutAt ?? -Infinity) < COVER_HOLD_MS) {
    let melee = false;
    try { melee = meleeCandidates(bot).length > 0 && meleeThreatsNear(bot).length > 0; } catch { melee = true; }
    if (!melee) return null;
  }
  const at = bot.entity?.position;
  let episode = state.fleeEpisode;
  if (episode) {
    if (now - episode.startedAt >= FLEE_EPISODE_MS || (at && at.distanceTo(episode.origin) >= FLEE_EPISODE_BLOCKS) || episode.stalls >= 2) {
      // Two segments in a row without headway is a way out that is not there (a heading the look-ahead took, a body that does not move):
      // the last stand follows, as for a refused flee.
      if (episode.stalls >= 2 && (bot.health ?? 20) <= dynamicFleeHealth(bot)) state.lastStandWanted = true;
      endEpisode(); state.fleeRestUntil = now + FLEE_REST_MS; return null;
    }
  } else {
    if (now < (state.fleeRestUntil ?? 0)) return null;
    state.fleeStarts = (state.fleeStarts ?? []).filter(started => now - started < FLEE_WINDOW_MS);
    if (state.fleeStarts.length >= FLEE_MAX_IN_WINDOW) return null;
  }
  const threat = fleeThreat(bot, !!episode);
  if (!threat) { endEpisode(); return null; }
  // No safe way to run (a cliff or lava on every side the flee may take): it does not take the body, nor spend its allowance.
  // The API's fast judgment (a shelter, its own flee) decides what to do instead, and is told so (`state.world.reflexes`).
  if (fleeHeading(bot, threat.threats, episode?.heading) === null) {
    state.engagements.fleeRefused = (state.engagements.fleeRefused ?? 0) + 1;
    state.fleeRefusedUntil = now + FLEE_REFUSAL_CACHE_MS;
    endEpisode();
    // The body builds no shelter (the walls are the planner's); its last resort at low health is a blow, a step down or one block up
    // (`lastStandChoice`), at the flee's own health (not in the spawner room's earlier retreat).
    if ((bot.health ?? 20) <= dynamicFleeHealth(bot)) state.lastStandWanted = true;
    if (now - (state.fleeRefusedNotedAt ?? -Infinity) >= FLEE_REFUSAL_NOTE_GAP_MS) {
      state.fleeRefusedNotedAt = now;
      // The line is read by the head: "low health" is said only when the health is at or under the flee's usual line; a flee begun by a stopIf stop (`stopGuardActive`) runs at any health.
      const lowHealth = (bot.health ?? 20) <= dynamicFleeHealth(bot);
      try { bot.reflexLedger?.note('flee', lowHealth ? '低体力だが安全な逃げ道が無く走れなかった' : '敵が近いので離れようとしたが、安全な逃げ道が無く走らなかった', 'failed'); } catch { /* a report must not change what the reflex did */ }
    }
    return null;
  }
  return { ...threat, continuing: !!episode };
}

/**
 * The heading and the jump key for one tick of the run, or null when there is no safe way (`fleeHeadingPlan`, with `memory.heading` as the
 * previous heading; it is set to the heading taken). Two things the plan alone does not say:
 *  - In the air the heading is held: a jump (or a step off a ledge) has committed the body to the flight the heading was judged for
 *    (`scanHeading` reads its landing), and turning on the way only drifts it off that line, onto cells nobody read (open-loop, the body
 *    came down on magma and in lava a block to the side of the planned line).
 *  - In water the jump key is the way up and out: a body that swims is never `onGround`, so a step up to the shore that needs a jump
 *    would be a wall for ever (the physics: pressing jump at the shore gets out of the water onto a bank flush with it; without, it
 *    sticks there).
 */
export function fleeKeys(bot: FloorBody, threats: Vec3[], memory: { heading?: number }, seeing: CoverShooter[] = []): { yaw: number; jump: boolean } | null {
  const body = bot.entity;
  const swimming = body?.isInWater === true;
  if (body && body.onGround === false && !swimming && body.isInLava !== true && memory.heading !== undefined) return { yaw: memory.heading, jump: false };
  const plan = (seeing.length ? unseenHeadingPlan(bot, threats, memory.heading, seeing) : null) ?? fleeHeadingPlan(bot, threats, memory.heading);
  if (plan === null) return null;
  memory.heading = plan.yaw;
  // A jump carries the speed the body has into the air, and it is judged for a flight along the heading: it is pressed once the body runs
  // that way (a few ticks after a turn), or from a standstill (open-loop: a jump pressed right after a 40 degree turn flew 15 degrees off the
  // line it was judged for and came down on lava).
  return { yaw: plan.yaw, jump: plan.jump && (swimming || (body?.onGround !== false && runsAlong(body, plan.yaw))) };
}

/** How far along a heading the cell that must be out of the shooters' sight is read. */
const UNSEEN_AHEAD = [2, 3];
/**
 * run62 #17: 射手に見られている体の逃走は、見えないマスへ着く向きを先に取る。前の向きがそうならそれを保ち、無ければ fleeHeadingPlan と同じ安全な向き
 * （まっすぐ離れる・45/90 度の曲がり、敵へ寄らない）のうち 2〜3 マス先が誰からも見えない物。どれも見える時は null（ふだんの向き）。
 */
export function unseenHeadingPlan(bot: FloorBody, threats: Vec3[], previous: number | undefined, seeing: CoverShooter[]): { yaw: number; jump: boolean } | null {
  const at = bot.entity?.position; if (!at || !threats.length || !seeing.length) return null;
  const closed = solidReader(bot);
  const hidden = (yaw: number) => UNSEEN_AHEAD.some(ahead => {
    const x = Math.floor(at.x - Math.sin(yaw) * ahead), z = Math.floor(at.z - Math.cos(yaw) * ahead);
    const feet = new Vec3(x + 0.5, Math.floor(at.y + 1e-3), z + 0.5);
    return !seeing.some(shooter => { try { return seesBodyAt(bot as any, shooter.entity as any, feet, closed); } catch { return true; } });
  });
  const away = repulsionYaw(at, threats);
  const tries = previous !== undefined ? [previous, ...FLEE_TURNS.map(turn => away + turn)] : FLEE_TURNS.map(turn => away + turn);
  for (const yaw of tries) {
    if (yaw !== away && runsToward(at, yaw, threats)) continue;
    if (!hidden(yaw)) continue;
    const scan = scanHeading(bot, at, yaw);
    if (scan.safe) return { yaw, jump: scan.jump };
  }
  return null;
}

/** Whether the body's own speed over the ground is (nearly) along `yaw`, or too small to matter. */
function runsAlong(body: FloorEntity | undefined, yaw: number): boolean {
  const v = body?.velocity;
  if (!v) return true;
  const speed = Math.hypot(v.x, v.z);
  return speed < JUMP_STANDSTILL || (v.x * -Math.sin(yaw) + v.z * -Math.cos(yaw)) / speed >= JUMP_ALONG;
}

/**
 * One segment of the flee, run as the work of a safety-lease action. Keys go through the motor port, so an action that took the body
 * from it (a retreat, lava) makes the next write fail instead of fighting it; the keys are always let go at the end. At most
 * FLEE_SEGMENT_TICKS ticks or FLEE_SEGMENT_BLOCKS blocks; the heading is chosen again each tick from every threat in range.
 */
export async function runLowHealthFlee(bot: FloorBody, port: FloorBody, tickMs = 50, memory: { heading?: number } = {}): Promise<{ success: boolean; result: string; moved: number; ended: 'clear' | 'blocked' | 'cap' | 'yield' }> {
  const origin = bot.entity!.position.clone();
  let ticks = 0, ended: 'clear' | 'blocked' | 'cap' | 'yield' = 'cap', jumping = false;
  try {
    for (; ticks < FLEE_SEGMENT_TICKS; ticks++) {
      const threat = fleeThreat(bot, true), body = bot.entity;
      if (!threat || !body || bot.lavaReflex?.engaged === true || bot.breathingReflex?.engaged === true) { ended = 'clear'; break; }
      if (body.position.distanceTo(origin) >= FLEE_SEGMENT_BLOCKS) break;
      // A command is waiting for the body: it has it after a fifth of a second of the run (the API decides from a fresh observation).
      if (ticks >= FLEE_YIELD_AFTER_TICKS && commandWaiting(bot)) { ended = 'yield'; break; }
      // Away from all of them, or the nearest turn that does not lead to lava or a drop (and none: it stops here). The edge guard
      // still has the final say over the keys at the physics tick.
      let seeing: CoverShooter[] = [];
      try { seeing = shootersSeeing(bot, shootersInReach(bot, body.position).slice(0, 3), body.position); } catch { seeing = []; }
      const keys = fleeKeys(bot, threat.threats, memory, seeing);
      if (keys === null) { ended = 'blocked'; break; }
      port.look?.(keys.yaw, 0, true);
      port.setControlState('forward', true); port.setControlState('sprint', true);
      // A whole block to climb a step or two ahead: a sprint jump (set only on a change, so level ground costs no extra write).
      if (keys.jump !== jumping) { jumping = keys.jump; port.setControlState('jump', jumping); }
      await new Promise(resolve => setTimeout(resolve, tickMs));
    }
  } finally {
    // Through the port: when another reflex has taken the body this fails and is ignored, so its keys are not let go from under it.
    try { releaseKeys(port); } catch { /* ownership lost: the new owner holds the keys */ }
  }
  const moved = bot.entity ? bot.entity.position.distanceTo(origin) : 0;
  return { success: true, result: ticks > 0 ? '低体力のため敵から離れた' : '離れる必要がなくなった（または安全な逃げ道がない）', moved, ended };
}

// ===== The dragon's reach =====

/**
 * Out of the dragon's breath, its fireball's line and the boxes of its perch (`dragonHazards`), one run on the level. Unlike the low-health
 * flee it never jumps, never sprints and lays nothing: a body in the air cannot step aside from a fireball, a sprint ends a blow's wait, and a
 * block laid in the End takes the seconds the cloud does not give. It goes on until the body is DRAGON_CLEARANCE clear of every zone, at most
 * DRAGON_RETREAT_TICKS ticks or DRAGON_RETREAT_BLOCKS blocks; no heading that is safe and level is `blocked`.
 */
const DRAGON_RETREAT_TICKS = 60;
const DRAGON_RETREAT_BLOCKS = 14;
/** A run that has not moved DRAGON_STUCK_BLOCKS in DRAGON_STUCK_TICKS ticks (half a second) and still has a cloud on the body is held: it ends as stuck at once (the cloud takes four points a second), for the rise. */
const DRAGON_STUCK_TICKS = 10;
const DRAGON_STUCK_BLOCKS = 0.5;
/** At the end of a run, the least it must have moved to count as having got away from a cloud that is still on the body. */
const DRAGON_AWAY_BLOCKS = 1;
const DRAGON_CLEARANCE = 1.5;
const DRAGON_GAP_MS = 150;
const DRAGON_BLOCKED_GAP_MS = 1500;
/**
 * A ball in the air, or just down with its cloud not yet in the client's entities (a few ticks), decides at the next tick what is done: lab 2026-11-02 (w4), the blocked gap set at the ball's flight held the
 * rise back 1.5 s, into the cloud's first harm (it comes 20 ticks after the cloud is laid) and the knock of it.
 */
const DRAGON_COMING_GAP_MS = 60;
const DRAGON_NOTE_GAP_MS = 5000;
/**
 * A block under the feet to rise out of a cloud: a cloud a fireball lays is put on whatever stands within 4 blocks of where it fell, at that thing's height (DragonFireball.onHit), so a body that rose before
 * the ball came is under the cloud again; the rise is for a cloud that lies, or that a ball gone from sight has just laid (it is laid in the tick the ball goes, the client sees it a few ticks later, and its
 * first harm comes 20 ticks after). Another a moment later is for the cloud laid at the new height; at most DRAGON_RISE_MAX in DRAGON_RISE_WINDOW_MS.
 */
const DRAGON_RISE_GAP_MS = 1200;
const DRAGON_RISE_MAX = 6;
/** A cloud on a body at or below this health puts the retreat over the engagement's melee (a blow is not worth a cloud's four points a second). */
const DRAGON_CLOUD_OVER_MELEE_HEALTH = 15;
/** The holds that give way to the dragon's charge, landing and scan: the fight's, the flee's, the cover's and the eating (not the clutch of a fall, the lava or the wall's escape, which are no less urgent). */
const LEASE_YIELDS_TO_DRAGON: ReadonlySet<string> = new Set(['floor-melee', 'floor-flee', 'floor-cover', 'floor-eat']);
/** A place answers in 55-110 ms; the rise waits this long for it, then jumps again (a 1.5 s wait cost 1.2 s of a cloud's four points a second, run 24). */
const RISE_PLACE_TIMEOUT_MS = 350;
/** The time a step to a neighbouring cell, or the breaking of a placed roof, may take before the block is put under the feet (a cloud takes four points a second). */
const RISE_STEP_MS = 1500;
const RISE_ROOF_MS = 2500;
const DRAGON_RISE_WINDOW_MS = 20_000;
const DRAGON_DETAIL_MAX = 160;
/**
 * Only after the ordinary retreat has no heading, and only inside an existing cloud: walk to the nearest reachable horizontal edge.
 * The usual centre repulsion can veto every turn (including a turn through a wing); it is not a test of the hazards along a route.
 * Here wings may be crossed, but head/neck contact, predicted breath and any newly entered cloud or fireball line may not.
 * A fireball line already on the body may only be left, never approached.
 * The whole route is read at its ground height, without jumping, to the cloud's edge plus the usual clearance (not just the 5 m look-ahead).
 */
export function dragonCloudEscapePlan(bot: FloorBody, hazards: Hazard[], previous?: number, continuing?: readonly Hazard[]): { yaw: number; jump: false; cloudEscape: readonly Hazard[] } | null {
  const at = bot.entity?.position;
  if (!at) return null;
  const sameCloud = (a: Hazard, b: Hazard) => a.centre.x === b.centre.x && a.centre.y === b.centre.y && a.centre.z === b.centre.z;
  const clouds = hazards.filter(h => h.kind === 'breath' && !h.pending && (continuing ? continuing.some(c => sameCloud(c, h)) : cloudReaches(h.centre, h.radius, at)));
  if (!clouds.length) return null;
  const headings = clouds.flatMap(cloud => {
    const away = Math.atan2(cloud.centre.x - at.x, cloud.centre.z - at.z);
    return Array.from({ length: 16 }, (_, i) => away + i * Math.PI / 8);
  });
  if (previous !== undefined) headings.push(previous);
  const candidates = headings.map(yaw => {
    const dx = -Math.sin(yaw), dz = -Math.cos(yaw);
    const distance = Math.max(...clouds.map(cloud => {
      const x = at.x - cloud.centre.x, z = at.z - cloud.centre.z, along = x * dx + z * dz;
      return -along + Math.sqrt(along * along + (cloud.radius + DRAGON_CLEARANCE) ** 2 - x * x - z * z);
    }));
    return { yaw, distance };
  }).filter(c => c.distance <= DRAGON_RETREAT_BLOCKS)
    .sort((a, b) => a.distance - b.distance || (previous === undefined ? 0 : angleBetween(a.yaw, previous) - angleBetween(b.yaw, previous)));
  let best: { yaw: number; distance: number; wings: number } | null = null;
  for (const candidate of candidates) {
    if (best && candidate.distance > best.distance + 1e-6) break;
    const path: Vec3[] = [at.clone()];
    const distance = Math.ceil((candidate.distance + SCAN_SAMPLE) / SCAN_SAMPLE) * SCAN_SAMPLE;
    const ground = walkHeading(bot, at, candidate.yaw, undefined, { distance, path });
    if (!ground.safe || ground.jump) continue;
    const crossed = dragonHazards(bot, { along: path });
    if (crossed.some(h => {
      if (h.kind === 'wing') return false;
      if (h.kind === 'fireball') return !exitsFireballLine(h, path);
      return !(h.kind === 'breath' && !h.pending && clouds.some(c => sameCloud(c, h)));
    })) continue;
    const wings = crossed.filter(h => h.kind === 'wing').length;
    if (!best || wings < best.wings) best = { yaw: candidate.yaw, distance: candidate.distance, wings };
    if (!wings) break;
  }
  return best ? { yaw: best.yaw, jump: false, cloudEscape: clouds } : null;
}
/** The clouds that lie on the body now (out, and reaching its feet). */
function cloudsOnBody(bot: FloorBody, hazards: readonly Hazard[]): Hazard[] {
  const at = bot.entity?.position;
  return at ? hazards.filter(h => h.kind === 'breath' && !h.pending && cloudReaches(h.centre, h.radius, at)) : [];
}
/**
 * Whether the ordinary heading's walk, at the ground's height and without a jump, gets to the edge of every cloud on the body (and the usual clearance) without entering a cloud the body is not in now.
 * Run 24: the ordinary heading led away from the centre, 1.4 m on, into a dip whose rim was a step higher on every side (no jump is allowed): `blocked`, in the cloud, while 8 m of level ground lay to the east.
 * A body on a pillar that walks down into the dip of another cloud's slab is the same: that cloud is not in the hazards of the height it stands at.
 */
function ordinaryReachesCloudEdge(bot: FloorBody, hazards: Hazard[], yaw: number): boolean {
  const at = bot.entity?.position;
  if (!at) return true;
  const clouds = cloudsOnBody(bot, hazards);
  if (!clouds.length) return true;
  const dx = -Math.sin(yaw), dz = -Math.cos(yaw);
  const edge = Math.max(...clouds.map(cloud => {
    const x = at.x - cloud.centre.x, z = at.z - cloud.centre.z, along = x * dx + z * dz;
    return -along + Math.sqrt(Math.max(0, along * along + (cloud.radius + DRAGON_CLEARANCE) ** 2 - x * x - z * z));
  }));
  if (edge > DRAGON_RETREAT_BLOCKS) return false;
  const path: Vec3[] = [at.clone()];
  const ground = walkHeading(bot, at, yaw, undefined, { distance: Math.ceil((edge + SCAN_SAMPLE) / SCAN_SAMPLE) * SCAN_SAMPLE, path });
  if (!ground.safe || ground.jump) return false;
  const sameCloud = (a: Hazard, b: Hazard) => a.centre.x === b.centre.x && a.centre.y === b.centre.y && a.centre.z === b.centre.z;
  return !dragonHazards(bot, { along: path }).some(h => h.kind === 'breath' && !h.pending && !clouds.some(c => sameCloud(c, h)));
}
/**
 * Preserve a successful ordinary retreat; use the cloud escape only when it would otherwise stop.
 * With `edge` (the caller can rise out of the cloud by a block under the feet if no walk gets out), a cloud on the body needs a walk that reaches its edge: an ordinary heading that does not is
 * dropped for the cloud escape, and with none of those the plan is null (the rise is the way out, not a shuffle inside the cloud).
 */
function dragonRetreatPlan(bot: FloorBody, hazards: Hazard[], previous?: number, continuing?: readonly Hazard[], edge = false): { yaw: number; jump: boolean; cloudEscape?: readonly Hazard[] } | null {
  if (continuing) {
    const escape = dragonCloudEscapePlan(bot, hazards, previous, continuing);
    if (escape) return escape;
    // A newly blocked route must stop; do not substitute an unchecked ordinary turn while still in the cloud.
    if (hazards.some(h => h.kind === 'breath')) return null;
  }
  const ordinary = fleeHeadingPlan(bot, hazardCentres(hazards), previous, { noJump: true, wide: true });
  // A cloud that lies on the body and an ordinary heading that does not lead out of it (a pillar top shorter than the 5 m look-ahead refuses every straight-away heading, and the
  // sideways one left is a different one at each step: the body shuffled 0.2 m in three seconds, eight times, in a cloud's seven blocks): the walk to the cloud's edge is the way out.
  if (ordinary && !leadsOutOfCloud(bot, hazards, ordinary.yaw)) return dragonCloudEscapePlan(bot, hazards, previous) ?? (edge ? null : ordinary);
  if (edge && ordinary && !ordinaryReachesCloudEdge(bot, hazards, ordinary.yaw)) return dragonCloudEscapePlan(bot, hazards, previous);
  return ordinary ?? dragonCloudEscapePlan(bot, hazards, previous);
}
/** Whether a heading goes away from every cloud that lies on the body (within 60 degrees of straight away from each centre); true when no cloud lies on it. */
function leadsOutOfCloud(bot: FloorBody, hazards: Hazard[], yaw: number): boolean {
  const at = bot.entity?.position;
  if (!at) return true;
  const dx = -Math.sin(yaw), dz = -Math.cos(yaw);
  return hazards.filter(h => h.kind === 'breath' && !h.pending && cloudReaches(h.centre, h.radius, at, DRAGON_CLEARANCE)).every(cloud => {
    const ax = at.x - cloud.centre.x, az = at.z - cloud.centre.z, length = Math.hypot(ax, az);
    return length < 1e-6 || (dx * ax + dz * az) / length >= 0.5;
  });
}
export async function runDragonRetreat(bot: FloorBody, port: FloorBody, tickMs = 50, edge = false): Promise<{ success: boolean; result: string; moved: number; ended: 'clear' | 'blocked' | 'cap' | 'stuck' }> {
  const origin = bot.entity!.position.clone(), memory: { heading?: number; cloudEscape?: readonly Hazard[] } = {};
  let ticks = 0, ended: 'clear' | 'blocked' | 'cap' | 'stuck' = 'cap';
  /** A cloud (one that is out) lies on the body now. */
  const inCloud = () => { try { return dragonHazards(bot, { clearance: 0 }).some(h => h.kind === 'breath' && !h.pending); } catch { return false; } };
  try {
    for (; ticks < DRAGON_RETREAT_TICKS; ticks++) {
      const body = bot.entity;
      const hazards = body && bot.lavaReflex?.engaged !== true && bot.breathingReflex?.engaged !== true ? dragonHazards(bot, { clearance: ticks === 0 ? 0 : DRAGON_CLEARANCE, flight: true }) : [];
      if (!hazards.length) { ended = 'clear'; break; }
      if (body!.position.distanceTo(origin) >= DRAGON_RETREAT_BLOCKS) break;
      if (ticks >= DRAGON_STUCK_TICKS && body!.position.distanceTo(origin) < DRAGON_STUCK_BLOCKS && inCloud()) { ended = 'stuck'; break; }
      const plan = dragonRetreatPlan(bot, hazards, memory.heading, memory.cloudEscape, edge);
      if (!plan) { ended = 'blocked'; break; }
      memory.heading = plan.yaw;
      memory.cloudEscape = plan.cloudEscape;
      port.look?.(plan.yaw, 0, true);
      port.setControlState('forward', true); port.setControlState('sprint', false); port.setControlState('jump', false);
      await new Promise(resolve => setTimeout(resolve, tickMs));
    }
  } finally {
    try { releaseKeys(port); } catch { /* ownership lost: the new owner holds the keys */ }
  }
  const moved = bot.entity ? bot.entity.position.distanceTo(origin) : 0;
  // The cap came with the body still in the cloud and hardly moved: not away either.
  if (ended === 'cap' && moved < DRAGON_AWAY_BLOCKS && inCloud()) ended = 'stuck';
  const left = ended !== 'stuck' && ended !== 'blocked' && ticks > 0;
  return { success: true, result: ended === 'blocked' ? '竜の危険から離れる安全な道が無かった' : ended === 'stuck' ? `離れられなかった: 周りが塞がれている（${moved.toFixed(1)}m しか動けず、竜の雲の中のまま）` : left ? '竜の危険から離れた' : '離れる必要がなくなった', moved, ended };
}

// ===== Back to the perch =====

/** The seconds the walk back may take at most (the scan lasts 5 s; a longer walk is carried on by the next tick if the dragon still scans). */
const PERCH_RETURN_TICKS = 160;
/** The headings tried toward the dragon, nearest first (radians off straight). */
const PERCH_TURNS = [0, Math.PI / 8, -Math.PI / 8, Math.PI / 4, -Math.PI / 4, 3 * Math.PI / 8, -3 * Math.PI / 8, Math.PI / 2, -Math.PI / 2];
/** How far along a heading the dragon's hazards are read (a cloud or a line the walk would enter). */
const PERCH_LOOK_M = 6;
/**
 * The heading of a walk toward `goal` that is safe to walk (the flee's look-ahead: no lava, no drop, no wall) and does not enter any of the dragon's hazards (clouds, fireball lines, the perched dragon's
 * head and neck), nearest to straight first; the heading held from the last tick is kept while it is still safe and within an eighth of a turn of the best one (no shuffling between two).
 */
function perchReturnPlan(bot: FloorBody, goal: { x: number; z: number }, previous?: number): { yaw: number; jump: boolean } | null {
  const at = bot.entity?.position; if (!at) return null;
  const toward = Math.atan2(-(goal.x - at.x), -(goal.z - at.z));
  const open = (yaw: number): { yaw: number; jump: boolean } | null => {
    const scan = scanHeading(bot, at, yaw);
    if (!scan.safe) return null;
    const dx = -Math.sin(yaw), dz = -Math.cos(yaw), path: Vec3[] = [];
    for (let d = 0.5; d <= PERCH_LOOK_M + 1e-9; d += 0.5) path.push(new Vec3(at.x + dx * d, at.y, at.z + dz * d));
    const crossed = dragonHazards(bot, { along: [at.clone(), ...path] });
    if (crossed.some(h => h.kind !== 'wing' && !(h.kind === 'fireball' && exitsFireballLine(h, path)))) return null;
    return { yaw, jump: scan.jump };
  };
  let best: { yaw: number; jump: boolean } | null = null;
  for (const turn of PERCH_TURNS) { best = open(toward + turn); if (best) break; }
  if (best && previous !== undefined && angleBetween(previous, best.yaw) > 1e-6 && angleBetween(previous, toward) <= Math.PI / 4) {
    const held = open(previous);
    if (held && angleBetween(held.yaw, best.yaw) <= Math.PI / 8) return held;
  }
  return best;
}
/**
 * The dragon scans from its perch (phase 6): with no player within 20 blocks of it (and 10 up or down) it charges at the 100th tick. The body walks back at a sprint toward it, over any hand of the
 * planner's, until it is within the inner margin (`perchScanNeed`), the dragon is not scanning any more, a hazard reaches the body (the dragon's retreat takes it from there) or no safe heading is left.
 */
export async function runPerchReturn(bot: FloorBody, port: FloorBody, tickMs = 50): Promise<{ success: boolean; result: string; moved: number; from: number; to: number; ended: 'arrived' | 'phase' | 'blocked' | 'hazard' | 'cap' }> {
  const origin = bot.entity!.position.clone();
  const distance = () => { const dragon = endDragonOf(bot), at = bot.entity?.position; return dragon && at ? at.distanceTo(new Vec3(dragon.position.x, dragon.position.y, dragon.position.z)) : 0; };
  const from = distance();
  let ticks = 0, ended: 'arrived' | 'phase' | 'blocked' | 'hazard' | 'cap' = 'cap', heading: number | undefined;
  try {
    for (; ticks < PERCH_RETURN_TICKS; ticks++) {
      const dragon = endDragonOf(bot);
      if (!bot.entity || !dragon || dragonPhaseOf(bot, dragon) !== 6) { ended = 'phase'; break; }
      const need = perchScanNeed(bot, true);
      if (!need) { ended = 'arrived'; break; }
      let hazards: Hazard[] = [];
      try { hazards = dragonHazards(bot, { flight: true }); } catch { hazards = []; }
      if (hazards.length) { ended = 'hazard'; break; }
      const plan = perchReturnPlan(bot, need.goal, heading);
      if (!plan) { ended = 'blocked'; break; }
      heading = plan.yaw;
      port.look?.(plan.yaw, 0, true);
      port.setControlState('forward', true); port.setControlState('sprint', true); port.setControlState('jump', plan.jump);
      await new Promise(resolve => setTimeout(resolve, tickMs));
    }
  } finally {
    try { releaseKeys(port); } catch { /* ownership lost: the new owner holds the keys */ }
  }
  const moved = bot.entity ? bot.entity.position.distanceTo(origin) : 0;
  const to = distance();
  return { success: true, result: ended === 'blocked' ? '止まり木の竜へ近づく安全な道が無かった' : '止まり木の近くへ戻った', moved, from, to, ended };
}

/**
 * A body at the front edge of a bridge (lab 2026-11-02, w12: the go had it leaning over the cell in front of the last block it laid) stands on the block behind with its middle over a cell that has no
 * floor: the feet cell reads air under it, and no block can be laid there. It is moved onto the cell that holds it (half a block at most) before it rises. Nothing is done where the feet cell has a floor.
 */
async function settleOnFloor(bot: FloorBody, port: FloorBody): Promise<void> {
  const feet = feetCell(bot as never), body = bot.entity;
  if (!feet || !body) return;
  const read = bodyReader(bot as never);
  const solid = (x: number, y: number, z: number) => read(x, y, z)?.solid === true;
  if (solid(feet.x, feet.y - 1, feet.z)) return;
  const here = body.position;
  const aside = ([[1, 0], [-1, 0], [0, 1], [0, -1]] as const).map(([dx, dz]) => ({ x: feet.x + dx, z: feet.z + dz }))
    .filter(cell => solid(cell.x, feet.y - 1, cell.z) && !solid(cell.x, feet.y, cell.z) && !solid(cell.x, feet.y + 1, cell.z))
    .sort((a, b) => Math.hypot(a.x + 0.5 - here.x, a.z + 0.5 - here.z) - Math.hypot(b.x + 0.5 - here.x, b.z + 0.5 - here.z))[0];
  if (!aside) return;
  try {
    port.look?.(Math.atan2(-(aside.x + 0.5 - here.x), -(aside.z + 0.5 - here.z)), 0, true);
    port.setControlState('forward', true); port.setControlState('sprint', false); port.setControlState('jump', false);
    for (let tick = 0; tick < SETTLE_TICKS; tick++) {
      await new Promise(resolve => setTimeout(resolve, 50));
      const now = feetCell(bot as never);
      if (now && now.x === aside.x && now.z === aside.z) break;
    }
  } finally {
    try { releaseKeys(port); } catch { /* ownership lost: the new owner holds the keys */ }
  }
}
const SETTLE_TICKS = 8;

// ===== The last stand =====

/**
 * What the body does at low health when the flee finds no way out (run 27: with no automatic shelter, the body
 * stood for 4 s and a spider killed it). One minimal hand, chosen in this order, and told in the ledger (so the act that was running stops
 * as `reflex`): (a) a blow at a threat within LAST_STAND_RANGE that can reach the body, with the best melee weapon carried; (b) one block
 * down, when the cell under the feet can be dug and the one under that is solid; (c) one block up, when a full block is carried and the
 * two cells over the head are air. At most once in LAST_STAND_GAP_MS, and never over another safety lease.
 */
const LAST_STAND_RANGE = 3.2;
const LAST_STAND_HITS = 2;
const LAST_STAND_HIT_GAP_MS = 600;
const LAST_STAND_GAP_MS = 1500;
/**
 * S2 (2026-11-02, the c1 fortress): at low health the cover (three digs an episode) and the last stand (one a second and a half, no end) dug a shaft six deep under a bridge in ten seconds, and the
 * body fell out of it to its death. The floor's own digs down are at most this many in this long, the two kinds together.
 */
const ESCAPE_DIGS_MAX = 3, ESCAPE_DIG_WINDOW_MS = 30_000;
export const recentEscapeDigs = (state: { escapeDigs?: number[] }, at: number): number => (state.escapeDigs = (state.escapeDigs ?? []).filter(when => at - when <= ESCAPE_DIG_WINDOW_MS)).length;
/** r10: `reflexHeld` holds this long past the gap (the next hand comes on the first tick after it). */
const LAST_STAND_HOLD_MARGIN_MS = 150;
/** A creeper's fuse is a second and a half: a cornered body that cannot make its stand by then has no stand to make. */
const CORNERED_WAIT_MS = 1500;
/** The ledger keeps this much of the last stand's detail (the usual 40 cannot hold the place, the health and, r6, the threat that reaches). */
const LAST_STAND_DETAIL_MAX = 160;
const LAST_STAND_TIMEOUT_MS: Record<LastStand['kind'], number> = { hit: 3000, dig: 7000, pillar: 5000, melee: 3000 };
/** The act's hands that lay blocks (the act sets `actHandNow` on the body while a hand runs). */
export const LAYING_HANDS = new Set(['place', 'pillarUp', 'vertical-place']);
/**
 * 11/30: the hands that break a silverfish spawner (the hand `break_spawner` and the body's own start of it: `break-spawner`; a `dig` whose cell is a spawner: `dig-spawner`). The melee hands start
 * no new hand while one runs (a blow back, a block laid, a step: the 11/29 run laid a cobblestone over the spawner and cut the dig six times in 0.2 s each), for at most SPAWNER_HOLD_MS, and not
 * at or under the flee's own line (F2: `fleeHealthLimit`, which rises to 12 with a fall of health; the hold used to end at 8, below it, and the body stood and dug while the flee waited), when another kind of enemy
 * is near or has struck (the reflexes against it first), in lava or pushed beside it, in smoke or burning: then the reflexes have the body as ever.
 */
export const SPAWNER_HANDS = new Set(['break-spawner', 'dig-spawner', 'break_spawner']);
export const SPAWNER_HOLD_MS = 6000;
export const SPAWNER_HOLD_HEALTH = 8;
export function layingNow(bot: object, now = Date.now()): boolean {
  const body = bot as { actHandNow?: string; spawnerHandAt?: number; health?: number; entity?: { isInLava?: boolean; isInWater?: boolean }; floorReflexes?: FloorState; breathingReflex?: { engaged?: boolean }; lavaReflex?: { engaged?: boolean } };
  const hand = String(body.actHandNow ?? '');
  if (LAYING_HANDS.has(hand)) return true;
  if (!SPAWNER_HANDS.has(hand)) return false;
  if (Number(body.health ?? 20) < SPAWNER_HOLD_HEALTH || Number(body.health ?? 20) <= fleeHealthLimit(bot as FloorBody) || body.entity?.isInLava || body.lavaReflex?.engaged === true || body.breathingReflex?.engaged === true) return false;
  try { if (isBurning(bot as never)) return false; } catch { /* unknown: not burning */ }
  if (pushedToLava(bot as never)) return false;
  try { if (otherEnemyBreaking(bot as never, now)) return false; } catch { /* unknown: the room's own */ }
  const since = body.spawnerHandAt;
  return !(typeof since === 'number' && now - since > SPAWNER_HOLD_MS);
}
const TOOL_TIERS = ['netherite', 'diamond', 'iron', 'stone', 'golden', 'wooden'];
/** A sword before an axe before any other tool; within a kind the better material first. 0: not a melee tool. */
function meleeRank(name: string): number {
  const kind = name.endsWith('_sword') ? 300 : name.endsWith('_axe') ? 200 : /_(pickaxe|shovel|hoe)$/u.test(name) ? 100 : 0;
  if (!kind) return 0;
  const tier = TOOL_TIERS.findIndex(material => name.startsWith(`${material}_`));
  return kind + (tier < 0 ? 0 : TOOL_TIERS.length - tier);
}
/** The best melee weapon carried (sword, then axe, then another tool), or null. */
export function bestMeleeWeapon(items: Item[]): Item | null {
  let best: Item | null = null, bestRank = 0;
  for (const item of items) { const rank = meleeRank(item.name); if (rank > bestRank) { best = item; bestRank = rank; } }
  return best;
}

export type LastStand =
  | { kind: 'hit'; target: FloorEntity; weapon: Item | null; detail: string }
  | { kind: 'dig'; cell: { x: number; y: number; z: number }; detail: string }
  | { kind: 'pillar'; block: string; detail: string; /** How long one place may wait for the server (the cloud rise sets a short one). */ placeTimeoutMs?: number }
  /** r8: at the rim of a drop, where a jump is a body in the air that a blow throws: the melee hand (a step off the rim, a block between). */
  | { kind: 'melee'; hand: MeleeHand; detail: string };

/** Whole blocks a wall or a pillar can be made of (build-around-self's BUILDING_BLOCKS, without importing the skill here). */
const WALL_BLOCKS = new Set(['cobblestone', 'cobbled_deepslate', 'stone', 'deepslate', 'andesite', 'diorite', 'granite', 'blackstone',
  'tuff', 'basalt', 'nether_bricks', 'stone_bricks', 'end_stone', 'obsidian', 'dirt', 'netherrack']);
/** The End's own: the dragon flies through every other block, and cannot break these two. A body with both uses them before the rest. */
const DRAGON_PROOF_BLOCKS = ['obsidian', 'end_stone'];
/** Whole blocks a last-stand pillar is made of: those and any planks. */
const isPillarBlock = (name: string) => WALL_BLOCKS.has(name) || name.endsWith('_planks');
const isFluid = (name: unknown) => name === 'water' || name === 'lava';

/**
 * The last stand for a lit creeper with no safe way away (`floorRetreatTick` says `cornered`): another order, for a blast in about a second
 * and a half. (b) one block down first, only when the cell is dug in CREEPER_DIG_MS or less (the hole takes the blast off the lower half of
 * the body); then (a) a blow at the lit creeper itself (the knock puts it further off; no other mob is hit); then (c) one block up.
 */
const CREEPER_DIG_MS = 1000;

/**
 * The threats that can get at the body now (r6): every threat within the flee's range (wider for a kind that shoots) whose exposure, read
 * from the blocks this moment (`threatExposure` fresh, not the cached answer), is not sealed. Nearest first, with how it reaches.
 */
export function reachingThreats(bot: FloorBody): Array<{ entity: FloorEntity; distance: number; exposure: 'seen' | 'reachable' }> {
  const at = bot.entity?.position; if (!at) return [];
  const out: Array<{ entity: FloorEntity; distance: number; exposure: 'seen' | 'reachable' }> = [];
  for (const entity of others(bot)) {
    if (!isThreat(bot, entity)) continue;
    const name = String(entity.name).toLowerCase(), shooter = SHOOTERS.has(name) || bot.shootsAtBody?.(name) === true;
    // A kind the head's fight names is the head's (11/30: while another kind breaks in, the reflexes choose among the others only).
    if (headFightsKind(bot, name)) continue;
    const distance = entity.position.distanceTo(at);
    if (distance > (shooter ? FLEE_RANGE_SHOOTER : FLEE_RANGE)) continue;
    let exposure: ReturnType<typeof threatExposure>;
    try { exposure = threatExposure(bot as any, entity as any, Date.now(), { fresh: true }); } catch { exposure = 'reachable'; }
    if (exposure !== 'sealed' && !outOfSightOfAShooter(name, exposure, distance)) out.push({ entity, distance, exposure });
  }
  return out.sort((a, b) => a.distance - b.distance);
}

/**
 * One blow with the weapon the target needs, read again just before the swing (11/30: a piglin came from 2.2 m to 1.1 m in 0.55 s, and the first look at the start of a hand is old by then):
 * the axe when a calm creature is near the target (in at SWEEP_GUARD_M, out only past SWEEP_RELEASE_M, so one on the edge does not swap the weapon back and forth), the sword
 * otherwise; a sword that must be kept (no axe carried) strikes sprinting so that it does not sweep.
 */
/**
 * The game's attack ticker: it starts again from zero at a swing and at a change of the held item, and a blow is full only after the HELD weapon's own wait (a sword 0.65 s, a stone axe 1.25 s). It is kept on
 * the body that holds the weapon (`holder`: the native body, so that a port made again for the next hand reads the same clock). 11/30 (the fight review, F4): the wait used to be taken from the weapon a hand began
 * with, and a swap to the axe in the middle of it struck at once, at a fifth of the damage.
 */
const blowClocks = new WeakMap<object, { at: number; swapAt: number }>();
const clockOf = (holder: object) => { let clock = blowClocks.get(holder); if (!clock) blowClocks.set(holder, clock = { at: 0, swapAt: -Infinity }); return clock; };
/** After a swap to another weapon, the body does not swap back for this long (a creature on the edge of SWEEP_GUARD_M and a moving body must not turn the hand into swapping and waiting). */
export const SWAP_HOLD_MS = 2_500;
/** The longest wait for a weapon before a blow (the slowest axe is 1.25 s). */
export const SWING_WAIT_CAP_MS = 1_400;
export const noteBlow = (holder: object, now = Date.now()): void => { clockOf(holder).at = now; };
export const noteSwap = (holder: object, now = Date.now()): void => { const clock = clockOf(holder); clock.at = now; clock.swapAt = now; };
/** When a blow with this weapon in the hand is full: the last swing or swap, and the weapon's own wait. */
export const blowReadyAt = (holder: object, weaponName: string | null | undefined): number => clockOf(holder).at + bladeWaitMs(String(weaponName ?? ''));
/** The weapon the next blow at `live` is struck with: the sweep-free choice (an axe in the Nether, or where a calm creature stands near the target), kept for SWAP_HOLD_MS after a swap. */
export function strikeWeaponFor(bot: FloorBody, base: Item, live: FloorEntity | undefined, holder: object = bot, now = Date.now()): Item {
  const held = bot.heldItem as Item | null | undefined;
  const holdingAxe = String(held?.name ?? '').endsWith('_axe');
  const wanted = sweepFreeWeapon(bot, base, bot.inventory?.items() ?? [], live, holdingAxe ? SWEEP_RELEASE_M : SWEEP_GUARD_M) ?? base;
  if (held && wanted.name !== held.name && /_(sword|axe)$/u.test(held.name) && now - clockOf(holder).swapAt < SWAP_HOLD_MS) return held;
  return wanted;
}
/** What a blow needs of the world: the swap (`equip`), the wait (`delay`, which may end early when the hand is stopped, then `stopped` says so) and the swing itself. */
export interface StrikeIO { equip(item: Item): Promise<unknown>; delay(ms: number): Promise<void>; stopped?(): boolean; attack(): void }
/**
 * One blow with the weapon the target needs, read again just before the swing (11/30: a piglin came from 2.2 m to 1.1 m in 0.55 s, and the first look at the start of a hand is old by then). The weapon is the
 * sweep-free choice (`strikeWeaponFor`); a swap starts the ticker again, so the blow waits the new weapon's own wait; a sword that must be kept (no axe carried) strikes sprinting so that it does not sweep.
 * Returns the name of the weapon that struck, or '' when the hand was stopped in the wait.
 */
export async function strikeReady(bot: FloorBody, holder: object, base: Item | null | undefined, live: FloorEntity, io: StrikeIO): Promise<string> {
  if (!base) { io.attack(); noteBlow(holder); noteBodyStruck(bot, live); return ''; }
  const wanted = strikeWeaponFor(bot, base, live, holder);
  if (bot.heldItem?.name !== wanted.name) { await io.equip(wanted); noteSwap(holder); }
  const held = (bot.heldItem as Item | null | undefined) ?? wanted;
  const wait = Math.min(SWING_WAIT_CAP_MS, blowReadyAt(holder, held.name) - Date.now());
  if (wait > 0) { await io.delay(wait); if (io.stopped?.()) return ''; }
  const within = String(held.name).endsWith('_axe') ? SWEEP_RELEASE_M : SWEEP_GUARD_M;
  await sweepWithout(bot, sweepStillThreatens(bot, held, live, within), () => io.attack());
  noteBlow(holder);
  // 11/30 fix 8 (B3): an enderman the body struck and that dies: its pearls are remembered (huntPearls), for the hunt's next quiet moment.
  noteBodyStruck(bot, live);
  return held.name;
}
async function strikeNoSweep(bot: FloorBody, motor: any, base: Item | null | undefined, live: FloorEntity): Promise<void> {
  await strikeReady(bot, bot, base, live, {
    equip: async item => { try { await motor.equip(item, 'hand'); } catch (error) { rethrowIfTaken(error); } },
    delay: ms => abortableDelay(motor, ms), stopped: () => !!actionSignal(motor)?.aborted, attack: () => motor.attack(live),
  });
}
/** The order a blow at low health picks its target in: a blaze first (it is the one that shoots), the rest as they come (nearest first). A blow at a zombified piglin angers the pack. */
const blowRank = (entity: FloorEntity): number => String(entity.name ?? '').toLowerCase() === 'blaze' ? 0 : 1;

/**
 * A sword's sweep (on the ground, not sprinting, a full swing, standing or nearly so) hits the creatures round the target too, and one it touches that is calm
 * (any piglin, a golem, a villager, a wolf ...) is angry with the body and its kin (the 11/29 End run: the sweep of a blow at an enderman angered the piglins round it, and the body died to them).
 * The far side of that is an axe, which does not sweep. 11/30: an axe of stone or better is the base in the Nether (piglins live there), and anywhere else an axe is swapped in when
 * such a creature is within SWEEP_GUARD_M of the TARGET (not of the body: the sweep is round the target). A sword is kept only when no axe is carried
 * (a pickaxe is a far weaker blow); the blow is then struck sprinting (`sweepWithout`), which the game does not sweep. Any other weapon is returned as it is.
 */
export const SWEEP_GUARD_M = 4;
export const SWEEP_RELEASE_M = 5.5;
/** Creatures a sweep must not touch: every piglin, whether it is angry yet or not (an angry one is a threat anyway, and the axe costs little), and the neutral ones that turn on the body or call help when struck. */
const SWEEP_SPARED = new Set(['piglin', 'piglin_brute', 'zombified_piglin', 'iron_golem', 'villager', 'wolf', 'bee', 'polar_bear', 'llama', 'trader_llama', 'panda', 'dolphin', 'goat']);
/** The names of the calm creatures within `within` of the target (not the target itself). */
export function calmNear(bot: FloorBody, target: FloorEntity, within = SWEEP_GUARD_M): string[] {
  const around = target.position; if (!around) return [];
  const world = bot as unknown as { time?: { isDay?: boolean }; game?: { dimension?: string } };
  // L5: an enderman that is not angry (a look or a blow angers it) and a spider in daylight in the overworld (neutral until struck) are spared too. They are spared as BYSTANDERS: the target itself is never counted,
  // so the blow at a hunted enderman is the same blow as ever.
  const calmKind = (entity: FloorEntity): boolean => {
    const name = String(entity.name ?? '').toLowerCase();
    if (SWEEP_SPARED.has(name)) return true;
    if (name === 'enderman') return !isAngry(entity as never, bot.registry);
    return name === 'spider' && world.time?.isDay === true && String(world.game?.dimension ?? 'overworld').includes('overworld');
  };
  return others(bot).filter(entity => entity !== target && (target.id === undefined || entity.id !== target.id)
    && calmKind(entity) && entity.position.distanceTo(around) <= within).map(entity => String(entity.name));
}
export function calmPiglinNear(bot: FloorBody, target: FloorEntity, within = SWEEP_GUARD_M): boolean { return calmNear(bot, target, within).length > 0; }
const inNether = (bot: FloorBody): boolean => /nether/iu.test(String((bot as { game?: { dimension?: string } }).game?.dimension ?? ''));
export function sweepFreeWeapon<T extends Item | null>(bot: FloorBody, weapon: T, items: Item[], target: FloorEntity | undefined, within = SWEEP_GUARD_M): T | Item {
  if (!weapon || !target || !weapon.name.endsWith('_sword')) return weapon;
  try {
    const axes = items.filter(item => item.name.endsWith('_axe'));
    if (!axes.length) return weapon;
    // In the Nether an axe of stone or better is the weapon (a wooden or golden one is a weaker blow than the sword: kept for when a creature is near).
    const base = inNether(bot) ? bestMeleeWeapon(axes.filter(item => !/^(wooden|golden)_/u.test(item.name))) : null;
    if (base) return base;
    if (!calmPiglinNear(bot, target, within)) return weapon;
    // An axe only: a pickaxe or a shovel is a far weaker blow than the sword's, and is not worth the swap.
    return bestMeleeWeapon(axes) ?? weapon;
  } catch { return weapon; }
}
/** Whether a sword's blow at the target would sweep a calm creature (a sword in hand, one near the target): the blow is then struck sprinting. */
export function sweepStillThreatens(bot: FloorBody, weapon: Item | null | undefined, target: FloorEntity | undefined, within = SWEEP_GUARD_M): boolean {
  if (!weapon || !target || !weapon.name.endsWith('_sword')) return false;
  try { return calmPiglinNear(bot, target, within); } catch { return false; }
}
/**
 * One blow with no sweep. The game sweeps only a full swing struck on the ground, not sprinting, with the body hardly moving (and not a falling critical): a
 * sprinting blow is none of these. `strike` is run with the sprint on (the server hears it at once) and the sprint is let go after; with `needed` false it is just run.
 */
export async function sweepWithout(bot: FloorBody, needed: boolean, strike: () => void): Promise<void> {
  if (!needed) { strike(); return; }
  // L5: food 6 or less: the body cannot sprint (the game stops a sprint at food 6), so the blow is struck in the air instead: the sweep needs the feet on the ground as well.
  const hungry = typeof bot.food === 'number' && bot.food <= SPRINT_FOOD;
  const key = hungry ? 'jump' : 'sprint';
  try { bot.setControlState(key, true); } catch { strike(); return; }
  try {
    await new Promise<void>(resolve => setTimeout(resolve, hungry ? 140 : 60));
    strike();
    await new Promise<void>(resolve => setTimeout(resolve, 60));
  } finally { try { bot.setControlState(key, false); } catch { /* the body is gone */ } }
}
/** At this food or less the game does not let the body sprint. */
const SPRINT_FOOD = 6;

export function lastStandChoice(bot: FloorBody, skip?: LastStand['kind'], cause: 'low-health' | 'creeper' = 'low-health'): LastStand | null {
  const body = bot.entity; if (!body) return null;
  const at = body.position, health = Math.round((bot.health ?? 0) * 10) / 10;
  // r7: the cell the body stands in (on a slab or a stair's step, the cell over it: utils/localMap feetCell).
  const feet = feetCell(bot as never) ?? { x: Math.floor(at.x), y: Math.floor(at.y + 1e-3), z: Math.floor(at.z) };
  const creeper = cause === 'creeper';
  // r6 (run 29): the low-health stand only while a threat can get at the body now. Twelve steps down were made after the planner's blocks
  // had gone in over the head; once walled off (sealed, read now), there is nothing to make a stand against.
  const reaching = creeper ? [] : reachingThreats(bot);
  if (!creeper && !reaching.length) return null;
  const reach = reaching[0];
  const fact = reach ? `。届く: ${reach.entity.name} #${reach.entity.id} ${reach.distance.toFixed(1)}m ${reach.exposure === 'seen' ? '見える' : '道がある'}` : '';
  const where = `(${feet.x},${feet.y},${feet.z}) 体力${health}`;
  const lead = creeper ? '点火したクリーパーから逃げ道なし:' : '低体力で逃げ道なし:';
  const items = bot.inventory?.items() ?? [];
  const read = (dy: number) => (bot as unknown as TerrainBody).blockAt?.(new Vec3(feet.x, feet.y + dy, feet.z)) as (FleeBlock & { diggable?: boolean }) | null | undefined;
  /** (b) One block down: the cell under the feet can be dug, and the cell under that holds the body (a step, not a drop; no water or lava). */
  const stepDown = (): LastStand | null => {
    const under = read(-1), below = read(-2);
    if (!(under && below && under.boundingBox === 'block' && under.diggable !== false && !isFluid(under.name) && !isHazardousToStandOn(under.name)
      && !['bedrock', 'barrier', 'end_portal_frame', 'reinforced_deepslate'].includes(String(under.name)) && !PROTECTED_UTILITY_BLOCKS.has(String(under.name))
      && below.boundingBox === 'block' && !isHazardousToStandOn(below.name))) return null;
    // e01 S11 (11/9): never down into a lying breath cloud (the cover's own rule, the same cells `go` keeps out of).
    let zones: ReadonlyArray<{ centre: { x: number; y: number; z: number }; radius: number }> = [];
    try { zones = lyingCloudZones(bot); } catch { zones = []; }
    if (zones.length && cloudZoneAtCell(zones, feet.x, feet.y - 1, feet.z)) return null;
    // thru 11/10: the cover's rule too: no dig that lets lava run in beside the body.
    let lava: Vec3 | null = null;
    try { lava = lavaReleasedBy(bot as never, new Vec3(feet.x, feet.y - 1, feet.z)); } catch { lava = null; }
    if (lava) return null;
    // S2 (2026-11-02, S4's c1 trial: the fortress's nether bricks and no pickaxe carried): the dig hand refuses a block that nothing carried can harvest at once, and the one stand in 1.5 s was spent on it.
    if (!creeper && (under as { harvestTools?: unknown }).harvestTools && !items.some(item => canHarvest(under as never, item as never))) return null;
    if (creeper) {
      // Too slow to be a hole before the blast (stone by hand is seconds): not this way. Unknown (no digTime): taken.
      let ms: number | null = null;
      try { const time = (bot as { digTime?: (block: unknown) => number }).digTime?.(under); ms = typeof time === 'number' && Number.isFinite(time) ? time : null; } catch { ms = null; }
      if (ms !== null && ms > CREEPER_DIG_MS) return null;
    }
    return { kind: 'dig', cell: { x: feet.x, y: feet.y - 1, z: feet.z }, detail: `${lead} 足元を掘って下がった ${where}${fact}` };
  };
  if (creeper) {
    if (skip !== 'dig') { const down = stepDown(); if (down) return down; }
    if (skip !== 'hit') {
      const lit = others(bot).filter(entity => entity.name === 'creeper' && creeperLit(entity))
        .map(entity => ({ entity, distance: entity.position.distanceTo(at) })).filter(entry => entry.distance <= LAST_STAND_RANGE)
        .sort((a, b) => a.distance - b.distance)[0];
      if (lit) return { kind: 'hit', target: lit.entity, weapon: bestMeleeWeapon(items), detail: `${lead} creeper #${lit.entity.id} を打って離した ${where}` };
    }
  }
  // run62 #5: a low-health last stand must not reopen the counterattack refused by the melee hand.
  // Keep the lit-creeper knock separate: its immediate blast is answered above.
  if (!creeper) {
    const melee = meleeThreatsNear(bot);
    if (melee.length && (counterRefused(melee) || (!hasMeleeShield(bot) && melee[0].distance <= LAST_STAND_RANGE))) {
      if (skip === 'melee') return null;
      const choice = meleeChoice(bot, melee, { beingHit: true });
      // film 11/10 (16:38 "低体力だが安全な逃げ道が無く走れなかった", then struck to 0): the flee had no way, and the melee hand gave none at
      // its health (a step left is for the flee, which had just refused). The blade at the nearest in reach, a group too (not a heavy one).
      const hand = choice.hand ?? (heavyRefused(melee) ? null : lastBlow(bot, melee, items));
      return hand ? { kind: 'melee', hand,
        detail: `${lead} ${hand.detail}。足元の床: ${footingWords(choice.footing)} ${where}${fact}` } : null;
    }
  }
  // (a) A threat in arm's reach that can get at the body. A lit creeper is never hit (the blast is the danger); an unlit one may be (the knock helps).
  if (!creeper && skip !== 'hit') {
    // 11/29: a blaze in reach before the nearest (a zombified piglin struck three times woke the whole pack and it killed the body); with none in reach, the nearest as before (sort is stable).
    const near = reaching.filter(entry => !(entry.entity.name === 'creeper' && creeperLit(entry.entity)) && entry.distance <= LAST_STAND_RANGE)
      .sort((a, b) => blowRank(a.entity) - blowRank(b.entity))[0];
    if (near) {
      const target = near.entity;
      return { kind: 'hit', target, weapon: bestMeleeWeapon(items), detail: `${lead} ${target.name} #${target.id} を打ち返した ${where}` };
    }
  }
  if (!creeper && skip !== 'dig') { const down = stepDown(); if (down) return down; }
  // r8 (run 32): at the rim of a drop (a cell round the feet that falls three or more, or into lava) no jump is made: the pillar is a body in
  // the air for a third of a second, and a blow there threw it off a bridge into the lava. The melee hand instead (a step off the rim, a block
  // between the body and the enemy), when a melee enemy is near; else nothing, and the planner decides from the fact.
  let rim: Footing | null = null;
  try { rim = footingAt(bodyReader(bot as never), feet); } catch { rim = null; }
  if (rim && rim.count > 0) {
    if (!creeper && skip !== 'melee') {
      try {
        const threats = meleeThreatsNear(bot);
        const choice = threats.length ? meleeChoice(bot, threats, { hands: 0, beingHit: true }) : null;
        if (choice?.hand) return { kind: 'melee', hand: choice.hand, detail: `${lead} ${choice.hand.detail}。足元の床: ${footingWords(choice.footing)} ${where}${fact}` };
      } catch { /* no hand */ }
    }
    return null;
  }
  // (c) One block up: a full block carried, and the two cells over the head are air.
  // run62 #14（03:39:27〜37）: 上 2〜3 に浮くブレイズへ向かって柱を 4 回積み、自分から射線の高さへ上がって焼け死んだ。目より上に見えている飛ぶ射手がいる時は積まない。
  if (skip !== 'pillar' && !flyingShooterAbove(bot)) {
    const block = pillarBlockAt(bot, feet, items);
    if (block) return { kind: 'pillar', block, detail: `${lead} 1段積んで上がった ${where}${fact}` };
  }
  return null;
}

/** 飛ぶ射手（上から撃つ）と、柱を止める距離。 */
const FLYING_SHOOTERS = new Set(['blaze', 'ghast']);
const FLYING_SHOOTER_NEAR = 8;
/** run62 #14: 8m 内に、体の目より上（相手の体の真ん中で読む）にいて体を見ている飛ぶ射手。柱で上がると射線へ近づくだけになる。 */
export function flyingShooterAbove(bot: FloorBody): string | null {
  const at = bot.entity?.position; if (!at) return null;
  const eye = at.y + 1.62;
  for (const entity of others(bot)) {
    const name = String(entity.name ?? '').toLowerCase();
    if (!FLYING_SHOOTERS.has(name) || entity.position.distanceTo(at) > FLYING_SHOOTER_NEAR) continue;
    if (entity.position.y + (entity.height ?? 1.8) / 2 <= eye) continue;
    try { if (seesBodyAt(bot as any, entity as any, at, solidReader(bot))) return `${name} #${entity.id}`; } catch { /* unread: not counted */ }
  }
  return null;
}

/**
 * The block a pillar of one is made of: a full block carried, with the two cells over the head open. In the End the dragon's own two (obsidian, end stone) go first: it flies
 * through every other block and breaks it. Null: none carried, or no room.
 */
export function pillarBlockAt(bot: FloorBody, feet: { x: number; y: number; z: number }, items: Item[] = bot.inventory?.items() ?? [], options: { rise?: boolean } = {}): string | null {
  const block = pillarBlockChoice(bot, items, options.rise === true);
  const read = (dy: number) => (bot as unknown as TerrainBody).blockAt?.(new Vec3(feet.x, feet.y + dy, feet.z)) as FleeBlock | null | undefined;
  const open = (dy: number) => { const cell = read(dy); return !!cell && cell.boundingBox !== 'block' && !isFluid(cell.name) && !isHazardousToStandOn(cell.name); };
  return block && open(2) && open(3) ? block.name : null;
}
/**
 * The block carried that a pillar is made of. In the End the dragon's own two (obsidian, end stone) go first; for a rise (a block under the feet to stand on: out of a cloud, or a step for a fall) the walls' stock is
 * the one to keep: end stone and the other blocks first, obsidian last (the cover's walls and the line blocks of the dragon's fire are made of it, and it is the one block it cannot break).
 */
function pillarBlockChoice(bot: FloorBody, items: Item[], rise: boolean): { name: string; count: number } | null {
  const inEnd = isEnd(bot);
  return items.filter(item => isPillarBlock(item.name)).reduce<{ name: string; count: number; rank: number } | null>((best, item) => {
    const count = (item as { count?: number }).count ?? 1;
    const rank = rise ? (item.name === 'obsidian' ? 0 : item.name === 'end_stone' ? 2_000_000 : 1_000_000) + count
      : (inEnd && DRAGON_PROOF_BLOCKS.includes(item.name) ? 1_000_000 : 0) + count;
    return !best || rank > best.rank ? { name: item.name, count, rank } : best;
  }, null);
}

/**
 * What a rise out of a cloud (one block under the feet: the cloud lies half a block high) can be done with now. `block` null: it cannot, and `why` says which of the two it is (nothing to put, or the cells over the head
 * are not open: the planner needs the real reason, not "get blocks" when there are some in the pack). Otherwise `block` is what is put; `stepTo` is a cell beside the body with a floor and the two cells over it open
 * (the body turns and steps there first: a roof over its own cell is no reason to stay under it); `roof` is the cell or cells over the head that the body breaks first, only a placed block that is not obsidian
 * (cobblestone, end stone, planks ...: obsidian takes about nine seconds and a cloud takes four points a second).
 */
export type RiseWay = { block: string; stepTo?: { x: number; y: number; z: number }; roof?: Array<{ x: number; y: number; z: number }> } | { block: null; why: string };
export function riseWayAt(bot: FloorBody, feet: { x: number; y: number; z: number }, items: Item[] = bot.inventory?.items() ?? []): RiseWay {
  const chosen = pillarBlockChoice(bot, items, true);
  if (!chosen) return { block: null, why: '足元に積めるブロックが無い。次: 黒曜石か丸石を手に入れる' };
  const terrain = bot as unknown as TerrainBody;
  const at = (x: number, y: number, z: number) => terrain.blockAt?.(new Vec3(x, y, z)) as FleeBlock | null | undefined;
  const openAt = (x: number, y: number, z: number) => { const cell = at(x, y, z); return !!cell && cell.boundingBox !== 'block' && !isFluid(cell.name) && !isHazardousToStandOn(cell.name); };
  if (openAt(feet.x, feet.y + 2, feet.z) && openAt(feet.x, feet.y + 3, feet.z)) return { block: chosen.name };
  const count = (name: string) => items.filter(item => item.name === name).reduce((sum, item) => sum + ((item as { count?: number }).count ?? 1), 0);
  // Turn and step: a cardinal neighbour with a floor, the body's two cells open and the two over them open.
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
    const x = feet.x + dx, z = feet.z + dz, floor = at(x, feet.y - 1, z);
    if (!floor || floor.boundingBox !== 'block' || isFluid(floor.name) || isHazardousToStandOn(floor.name)) continue;
    if ([0, 1, 2, 3].every(dy => openAt(x, feet.y + dy, z))) return { block: chosen.name, stepTo: { x, y: feet.y, z } };
  }
  // Break the roof when every cell over the head that is not open is a placed block that is not obsidian.
  const shut = [2, 3].map(dy => ({ x: feet.x, y: feet.y + dy, z: feet.z, cell: at(feet.x, feet.y + dy, feet.z) })).filter(({ x, y, z }) => !openAt(x, y, z));
  if (shut.length && shut.every(({ cell }) => !!cell && cell.boundingBox === 'block' && isPillarBlock(cell.name ?? '') && cell.name !== 'obsidian')) {
    return { block: chosen.name, roof: shut.map(({ x, y, z }) => ({ x, y, z })) };
  }
  const first = shut[0], word = first?.cell ? first.cell.name : '未ロード';
  return { block: null, why: `頭の上 (${first?.x},${first?.y},${first?.z}) が ${word} で上がれない（丸石 ${count('cobblestone')}・エンドストーン ${count('end_stone')}・黒曜石 ${count('obsidian')} は持っている。隣に空きの列も、掘れる屋根も無い）。次: 掘って降りる・足場を逆にたどる・待つ` };
}

/** Runs a last stand as the work of a safety-lease action: `port` is the body's motor port, so a stronger reflex taking the body ends it. */
export async function runLastStand(bot: FloorBody, port: FloorBody, stand: LastStand): Promise<{ success: boolean; result: string }> {
  const motor = port as any;
  if (stand.kind === 'hit') {
    const weapon = sweepFreeWeapon(bot, stand.weapon, bot.inventory?.items() ?? [], stand.target);
    if (weapon && bot.heldItem?.name !== weapon.name) {
      try { await motor.equip(weapon, 'hand'); noteSwap(bot); } catch (error) { if (/Action interrupted|Motor owner expired/u.test(String((error as Error)?.message))) throw error; }
    }
    const guarded = stand.target.name !== 'creeper';
    const endGuard = guarded ? beginEngagement(bot, [String(stand.target.name ?? '')]) : () => {};
    if (guarded) delegateShield(bot, true);
    let blows = 0;
    try {
      if (guarded && (counterRefusedNow(bot, stand.target) || !await raiseMeleeShield(bot, port, stand.target))) {
        return { success: false, result: '打ち返さず、盾と間を塞ぐ手が必要' };
      }
      for (let blow = 0; blow < LAST_STAND_HITS; blow++) {
        if (guarded && (counterRefusedNow(bot, stand.target) || bot.inventory?.slots?.[shieldSlot(bot)]?.name !== 'shield' || bot.usingHeldItem === false)) break;
        const live = Object.values(bot.entities ?? {}).find(entity => entity === stand.target || (entity?.id !== undefined && entity.id === stand.target.id));
        if (!live || !bot.entity || live.position.distanceTo(bot.entity.position) > LAST_STAND_RANGE + 1) break;
        try { await motor.lookAt?.(live.position.offset(0, 1, 0), true); } catch (error) { if (/Action interrupted|Motor owner expired/u.test(String((error as Error)?.message))) throw error; }
        await strikeNoSweep(bot, motor, stand.weapon, live); blows++;
        if (blow < LAST_STAND_HITS - 1) await abortableDelay(port, LAST_STAND_HIT_GAP_MS);
        if (actionSignal(port as never)?.aborted) break;
      }
    } finally {
      if (guarded) delegateShield(bot, false);
      endGuard();
    }
    return { success: blows > 0, result: blows > 0 ? `${blows}回打った` : '打つ相手が離れた' };
  }
  if (stand.kind === 'melee') return runMelee(bot, port, stand.hand);
  const position = bot.entity!.position;
  const base = { x: Math.floor(position.x), y: Math.floor(position.y + 1e-3), z: Math.floor(position.z) };
  const ctx = { bot: port, stop: new AbortController().signal, deadline: Date.now() + LAST_STAND_TIMEOUT_MS[stand.kind], facing: 'north' as const, base };
  if (stand.kind === 'dig') {
    // thru 11/10 (the status page's hole (a), "the reflex digs the floor it stands on"): the cover's dig checks its column, centres the body,
    // refuses a dig while a neighbour cell still holds it up, and proves the drop (run 52, S2 c1); the last stand dug with none of that. A body
    // thrown off the cell, or standing across two, dug a hole beside itself and stood on in the line; the next stand 1.5 s later dug again.
    const feet = feetCell(bot as never) ?? base, cell = stand.cell;
    if (cell.x !== feet.x || cell.z !== feet.z || cell.y !== feet.y - 1) return { success: false, result: '足元を掘る前に体が別のマスへ移った（掘らない）' };
    const { centreInColumn } = await import('./tunnelWalk.js');
    const column = new Vec3(feet.x, feet.y, feet.z);
    const centred = await centreInColumn(port as never, column);
    if (centred) return { success: false, result: `足元の真ん中に立てない（${centred}。掘らない）` };
    const rim = supportCells(bot, feet.y).filter(held => held.x !== cell.x || held.z !== cell.z);
    if (rim.length) return { success: false, result: `足元の隣 ${rim.map(held => `(${held.x},${held.y},${held.z})`).join('・')} にも乗っている（掘らない）` };
    const { dig } = await import('./primitives/dig.js');
    const outcome = await dig({ ...ctx, base: feet } as never, { at: [cell], collect: false, exposeOk: true });
    if (outcome.ok) {
      const dropped = await dropIntoHole(bot, port, column);
      if (dropped) return { success: false, result: `足元を掘ったが一段下がっていない（${dropped}）` };
    }
    return { success: outcome.ok, result: outcome.text };
  }
  const { pillarUp } = await import('./primitives/pillarUp.js');
  const outcome = await pillarUp(ctx as never, { n: 1, block: stand.block, ...(stand.placeTimeoutMs ? { placeTimeoutMs: stand.placeTimeoutMs } : {}) });
  return { success: outcome.ok, result: outcome.text };
}

// ===== r7: out of a shooter's line while burning =====

/**
 * Run 31 (2026-10-22): in a fortress corridor joined to the blazes' room the body took three fireballs, burned, and went from 18 to 0 in
 * ten seconds. The flee found no way, the last stand dug one cell down, and then the body stood for three seconds, burning, still in the
 * line (the stand is made only once in 1.5 s, and only against a threat in reach). In the Nether no water puts the fire out; an eight
 * second decision does not come in time for a point a second.
 *
 * The cover: while the body burns and a shooter (blaze, ghast, a skeleton's kind) within its reach sees it (its eyes to
 * the body's eye or chest, nothing solid between), one minimal hand that cuts the line, and again after it while the body still burns or
 * keeps losing health and is still seen:
 *   (a) a step of one or two cells (walked as the walk walks) to a cell no shooter in reach sees;
 *   (b) a block over the head, when the body stands in a hole and that block is what the lines come through (a full block carried);
 *   (c) the cell under the feet dug, when the landing holds the body, a safe climb back exists, fewer sight lines remain and no lava runs in (at most three in a row);
 *   (r) S2: burning with a shooter within COVER_RUN_NEAR, or after a dig that did not lower the body, a run away along the flee's safe heading (before the dig).
 * No way round, no place chosen further than two cells. The act running stops (its lease is taken), and the ledger says what the body did
 * and whether the line is cut, with the shooters still seeing it.
 */
const COVER_SHOOTERS: Readonly<Record<string, number>> = { blaze: 48, ghast: 64, skeleton: 24, stray: 24, bogged: 24 };
/** Between two hands, and between two looks at the lines (the looks are a few hundred block reads). */
const COVER_GAP_MS = 250;
/** Health that fell within this is "still falling": the cover goes on while the body is seen, burning or not. */
const COVER_FALL_MS = 2000;
/** An episode is the hands with less than this between them; its digs are counted. */
const COVER_EPISODE_MS = 4000;
const COVER_MAX_DIGS = 3;
/** "No hand to make" is told at most this often. */
const COVER_NOTE_GAP_MS = 5000;
const COVER_TIMEOUT_MS: Record<Cover['kind'], number> = { step: 3000, seal: 3000, line: 3000, dig: 5000, run: 3500 };
/** The open-floor corner sets up to 4 blocks in one hand (about 1 s each), so it has more than the one-block seal. */
const COVER_CORNER_TIMEOUT_MS = 6000;
const coverTimeout = (cover: Cover): number => cover.kind === 'seal' && cover.cells && cover.cells.length > 1 ? COVER_CORNER_TIMEOUT_MS : COVER_TIMEOUT_MS[cover.kind];
const COVER_DETAIL_MAX = 160;
/**
 * S2 (2026-11-04, lab c1 blaze_raid): burning among three blazes 0.5 to 5 m off, the cover dug the floor; a fireball threw the body 1.3 cells off
 * the dug column, the drop was not there (did_not_drop), and the next hand dug again beside it. 12.8 to 0 in 4.6 s. Blazes that near hover over
 * a pit and look into it. Burning with a shooter within COVER_RUN_NEAR, or once a dig of the episode did not lower the body, the hand is a run
 * (the flee's safe heading, away from every shooter in reach) of COVER_RUN_BLOCKS at most, until no shooter sees the body; a dig is not made
 * again in that episode. A dig that leaves the body beside its hole steps it back in (COVER_STEP_IN_REACH at most).
 */
const COVER_RUN_NEAR = 6;
const COVER_RUN_BLOCKS = 10;
const COVER_RUN_TICKS = 60;
const COVER_STEP_IN_REACH = 1.6;
/**
 * r10 (run 34, +488 to +502): a piglin with a crossbow stood 5.9 to 7 m off, in sight of a body in a rock tunnel, and hit it six times in 14 s
 * (health 20 to 11.3). The cover moved only for a burning body, the melee hand only for an enemy within 4 m; the line was cut 29 s after the
 * first hit, by the planner's third try. The cover now also starts when the body was shot twice in SHOT_WINDOW_MS (the server's damage event
 * names a projectile and who shot it) and a shooter that sees it stands in reach: the same one minimal hand, and (only then) one more, a
 * block put on the line a cell or two from the body (`line`), counted by the sight lines it closes.
 */
// run62 #11（02:34:22〜37）: 防具 0・盾なしのスケルトンの矢は 1 発 4〜5 で、4 発で死ぬ。間は 3.1・6.1・2.9 秒で、5 秒の窓では 2 発目と 3 発目が数えられなかった。
// 窓は 8 秒。防具の点が WEAK_ARMOUR_POINTS 以下で盾が無い時、または 1 発で BIG_HIT 以上減った時は、1 発で動く。
const SHOT_WINDOW_MS = 8000;
const SHOT_HITS = 2;
const WEAK_ARMOUR_POINTS = 4;
const BIG_HIT = 4;
/** run62 #11: 防具の点が WEAK_ARMOUR_POINTS 以下で、盾を持っていない（矢 1 発が 4〜5、4 発で死ぬ体）。 */
export function weaklyArmoured(bot: FloorBody): boolean {
  return armourWorn(bot as never).points <= WEAK_ARMOUR_POINTS && !holdsShield(bot);
}
/** A hit the server named nothing for is a shot only when it lands within this of the fall in health. */
const SHOT_NAMED_WITHIN_MS = 400;
const SHOT_NAMED_WAIT_MS = 150;
/** Beside COVER_SHOOTERS: kinds that shoot from afar with a crossbow; their reach is that of a bolt in the air. */
const SHOT_EXTRA_KINDS: Readonly<Record<string, number>> = { piglin: 32, pillager: 32 };
/** A block on the line is put at most this far from the body's eye, and at most this many in an episode. */
const LINE_REACH = 2.5;
const COVER_MAX_LINES = 4;
/**
 * end1108c S9 (11/8, 20:33:59 to 20:35:20): one skeleton 7 m off, up one, hit the body every 3 s for 81 s. Each cover was a one-cell step to a
 * cell it did not see (north 1, then back; east 1, then west 1), the skeleton moved a cell and saw it again, and the next step went back: about
 * 25 steps, health 5 to 0, never a block on the line nor a run. Once an episode has made this many steps and the body is still shot, a step is
 * not the hand: a block on the line, a block over the head, a run away (whatever the distance) or a dig.
 */
const COVER_MAX_STEPS = 2;
/** 11/15 w1109n: burning at this health or under, the cover goes before the blow back at a blaze in contact (see the floor tick). */
const COVER_FIRST_HEALTH = 12;
/**
 * Whether the cover tries a block on the shooters' line: shot at, a dig that did not lower the body, or the steps spent.
 * Burning alone does not (9332755d tried it; in 11/15 c1 the body walled its own window by the blaze spawner and four or five attacks then met
 * cobblestone in between).
 */
export const coverWantsLine = (o: { shot: boolean; noDig: boolean; steps: number }): boolean => o.shot || o.noDig || o.steps >= COVER_MAX_STEPS;
const COVER_STEP_DIRS: ReadonlyArray<readonly [number, number]> = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]];

export interface CoverShooter { entity: FloorEntity; distance: number }
export type Cover =
  | { kind: 'step'; to: { x: number; y: number; z: number }; detail: string }
  /** `cells` (the open-floor corner): the side wall's blocks first, `cell` (over the head) last, all set by this one hand. */
  | { kind: 'seal'; cell: { x: number; y: number; z: number }; block: string; detail: string; cells?: Array<{ x: number; y: number; z: number }> }
  /** r10: a block in a cell on the shooters' line, a cell or two from the body (shot at from afar). */
  | { kind: 'line'; cell: { x: number; y: number; z: number }; block: string; detail: string }
  | { kind: 'dig'; cell: { x: number; y: number; z: number }; detail: string }
  /** S2 (lab c1): burning with a shooter within COVER_RUN_NEAR, or after a dig that did not lower the body: a sprint away along the flee's safe heading. */
  | { kind: 'run'; ids: number[]; detail: string };
/** Run 8 (B2): a line cut against one skeleton the body may close in on, then a short wait behind it (the skeleton walks round to a body it lost sight of, into the 4 m the engagement rule strikes in). */
export interface CoverAmbush { id: number; ms: number }

const centreOf = (cell: { x: number; y: number; z: number }) => new Vec3(cell.x + 0.5, cell.y, cell.z + 0.5);
const cellWords = (cell: { x: number; y: number; z: number }) => `(${cell.x},${cell.y},${cell.z})`;

/** The shooters within their reach of `feet` (all of them; `fought` leaves out a kind the planner fights by choice). */
export function shootersInReach(bot: FloorBody, feet: Vec3, fought?: (name: string) => boolean): CoverShooter[] {
  const out: CoverShooter[] = [];
  for (const entity of others(bot)) {
    const name = String(entity.name ?? '').toLowerCase(), reach = COVER_SHOOTERS[name];
    if (reach === undefined || (fought && fought(name))) continue;
    const distance = entity.position.distanceTo(feet);
    if (distance <= reach) out.push({ entity, distance });
  }
  return out.sort((a, b) => a.distance - b.distance);
}
/** A test of "solid" over the chunks' states (bodyReader: no Block made per cell; a cell not loaded is closed, as in threatExposure). */
function solidReader(bot: FloorBody): (x: number, y: number, z: number) => boolean {
  const read = bodyReader(bot as never);
  return (x, y, z) => { const block = read(x, y, z); return !block || block.solid === true; };
}
/** Of `shooters`, those that see a body standing at `feet`. */
export function shootersSeeing(bot: FloorBody, shooters: CoverShooter[], feet: Vec3, closed = solidReader(bot)): CoverShooter[] {
  return shooters.filter(shooter => { try { return seesBodyAt(bot as any, shooter.entity as any, feet, closed); } catch { return false; } });
}
/** "blaze #12 上5・9.1m、ghast #3 …" (the nearest three). */
export function shooterWords(feet: Vec3, shooters: CoverShooter[]): string {
  return shooters.slice(0, 3).map(({ entity, distance }) => {
    const dy = Math.round(entity.position.y - feet.y);
    return `${entity.name} #${entity.id} ${dy > 0 ? `上${dy}・` : dy < 0 ? `下${-dy}・` : ''}${distance.toFixed(1)}m`;
  }).join('、');
}

/** r10: the shooter behind a hit the server names as a projectile's (`damage_event`: the cause and the direct entity differ), or null. Ids are the server's plus one. */
export function projectileShooter(packet: { sourceCauseId?: number; sourceDirectId?: number } | null | undefined): number | null {
  const cause = Number(packet?.sourceCauseId ?? 0), direct = Number(packet?.sourceDirectId ?? 0);
  return cause > 0 && direct > 0 && direct !== cause ? cause - 1 : null;
}
/**
 * r10: the shots that landed in the last SHOT_WINDOW_MS and the shooters to cover from. A hit the server named (a projectile with a shooter)
 * counts with that shooter. A fall in health the server named nothing for (no packet, an older server) counts only when a shooter (the
 * cover's kinds, a piglin or a pillager) that sees the body stands out of a blow's reach and no melee enemy is within it.
 */
export function recentShots(bot: FloorBody, state: FloorState, feet: Vec3, t: number, fought?: (name: string) => boolean): { hits: number; shooters: CoverShooter[]; biggest: number } {
  const shots = (state.shots ?? []).filter(shot => t - shot.at <= SHOT_WINDOW_MS);
  // (A fall younger than the wait may still have its packet on the way.)
  const unnamed = (state.falls ?? []).filter(at => t - at <= SHOT_WINDOW_MS && t - at >= SHOT_NAMED_WAIT_MS && !(state.damageAt ?? []).some(named => Math.abs(named - at) <= SHOT_NAMED_WITHIN_MS));
  if (!shots.length && !unnamed.length) return { hits: 0, shooters: [], biggest: 0 };
  /** The fall in health that a hit at `at` made (the health packet comes with the damage event, the fall is read at the next physics tick). */
  const sizeAt = (at: number) => Math.max(0, ...(state.fallSizes ?? []).filter(fall => Math.abs(fall.at - at) <= SHOT_NAMED_WITHIN_MS).map(fall => fall.amount));
  const found = new Map<number, CoverShooter>();
  const keep = (entity: FloorEntity | undefined) => {
    if (!entity?.position || entity === bot.entity || entity.id === undefined) return;
    const name = String(entity.name ?? '').toLowerCase();
    if (fought && fought(name)) return;
    found.set(entity.id, { entity, distance: entity.position.distanceTo(feet) });
  };
  for (const shot of shots) keep(bot.entities?.[shot.shooter]);
  let hits = shots.length, biggest = Math.max(0, ...shots.map(shot => sizeAt(shot.at)));
  if (unnamed.length) {
    const near = others(bot).some(entity => entity.position.distanceTo(feet) <= MELEE_RANGE && isThreat(bot, entity) && COVER_SHOOTERS[String(entity.name ?? '').toLowerCase()] === undefined
      && SHOT_EXTRA_KINDS[String(entity.name ?? '').toLowerCase()] === undefined);
    const watchers: CoverShooter[] = [];
    if (!near) {
      for (const entity of others(bot)) {
        const name = String(entity.name ?? '').toLowerCase(), reach = COVER_SHOOTERS[name] ?? SHOT_EXTRA_KINDS[name];
        if (reach === undefined || (fought && fought(name))) continue;
        const distance = entity.position.distanceTo(feet);
        if (distance > MELEE_RANGE && distance <= reach) watchers.push({ entity, distance });
      }
    }
    const seeing = watchers.length ? shootersSeeing(bot, watchers, feet) : [];
    if (seeing.length) { hits += unnamed.length; biggest = Math.max(biggest, ...unnamed.map(sizeAt)); for (const { entity } of seeing) keep(entity); }
  }
  return { hits, shooters: [...found.values()].sort((a, b) => a.distance - b.distance), biggest };
}

/**
 * w1109n (11/14, blaze spawner, open floor): cover_none eleven times, nine of them "nothing round the cell over the head to set a block against";
 * she held about 97 cobblestone and put one block level with her feet six times (a blaze fires from two up), never a roof. A person builds the
 * corner: a wall beside her, two high, and a block over her head set against its top. The cells here are those of one side column that are not
 * solid (the foot one only when it is open, so the head-height block has something under it), then the cell over the head, in the order they can
 * be set. One hand (`place` takes the cells in order), 4 blocks at most; the cover's own caps (steps, digs, lines) do not count it, and a failed
 * one is not tried again in the episode (sealFailed), so it cannot spin. The side is the nearest shooter's (its long axis first), then the others.
 */
function cornerCells(bot: FloorBody, read: ReturnType<typeof bodyReader>, feet: { x: number; y: number; z: number }, over: { x: number; y: number; z: number },
  watching: CoverShooter[], have: number, avoid: ReadonlySet<string>, before: number, left: (cells: Array<{ x: number; y: number; z: number }>) => number): { cells: Array<{ x: number; y: number; z: number }> | null; why: string } {
  const pos = bot.entity?.position;
  const aim = watching[0]?.entity.position;
  const dx = aim && pos ? aim.x - pos.x : 0, dz = aim && pos ? aim.z - pos.z : 0;
  const ax: [number, number] = [Math.sign(dx) || 1, 0], az: [number, number] = [0, Math.sign(dz) || 1];
  const toward: Array<[number, number]> = Math.abs(dx) >= Math.abs(dz) ? [ax, az] : [az, ax];
  for (const dir of [[1, 0], [-1, 0], [0, 1], [0, -1]] as Array<[number, number]>) if (!toward.some(([a, b]) => a === dir[0] && b === dir[1])) toward.push(dir);
  const occupied = (cell: { x: number; y: number; z: number }) => !!creatureIn(bot, cell) || avoid.has(`${cell.x},${cell.y},${cell.z}`);
  let why = '';
  // Shooters on different sides: no one wall closes every line. The corner that leaves the fewest open is kept when it leaves fewer than now.
  let best: Array<{ x: number; y: number; z: number }> | null = null, bestLeft = before;
  for (const [ox, oz] of toward) {
    const sx = feet.x + ox, sz = feet.z + oz;
    // Not a cell the body's box (0.6 wide) fills: the place hand refuses those.
    if (pos && Math.abs(pos.x - (sx + 0.5)) < 0.8 && Math.abs(pos.z - (sz + 0.5)) < 0.8) { why ||= '横のマスに体がかかっている'; continue; }
    const placed = new Set<string>();
    const cells: Array<{ x: number; y: number; z: number }> = [];
    const solidNow = (x: number, y: number, z: number) => placed.has(`${x},${y},${z}`) || read(x, y, z)?.solid === true;
    let ok = true;
    for (const cell of [{ x: sx, y: feet.y, z: sz }, { x: sx, y: feet.y + 1, z: sz }, { x: sx, y: feet.y + 2, z: sz }, over]) {
      const here = read(cell.x, cell.y, cell.z);
      if (here?.solid === true && cell !== over) continue;
      if (!here || !enterable(here) || isFluid(here.name) || occupied(cell)) { why ||= `横 ${cellWords(cell)} が ${here?.name ?? '未ロード'}（置けない）`; ok = false; break; }
      if (![[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]].some(([a, b, c]) => solidNow(cell.x + a, cell.y + b, cell.z + c))) { why ||= `横 ${cellWords(cell)} に当てる面が無い`; ok = false; break; }
      cells.push(cell); placed.add(`${cell.x},${cell.y},${cell.z}`);
    }
    if (!ok) continue;
    if (cells.length > have) { why ||= `置くブロックが ${have} 個しかない（${cells.length} 個要る）`; continue; }
    const rest = left(cells);
    if (rest === 0) return { cells, why: '' };
    if (rest < bestLeft) { best = cells; bestLeft = rest; } else why ||= '屋根と横を塞いでも見える';
  }
  if (best) return { cells: best, why: '' };
  return { cells: null, why: why || '屋根と横の壁を組める向きが無い' };
}
/**
 * The cover's hand now (`(a)` a step, `(b)` a block over the head, `(b')` r10, when shot at: a block on the shooters' line, `(c)` a step
 * down), or null with the facts of why none: the cells round it all seen or not to be stood in, the hole not sealable, the cell under the
 * feet not to be dug. `digs` is how many the episode has made. With `options.line` (the body is being shot at from afar), a block on the
 * line that closes every open sight line is taken before the dig; one that closes some, only when no dig can be made.
 */
/** Under this health, with two shooters or more on the body, the cover lays its block over the head before it steps (the roof ends every line; a step leaves some). */
const CROSSFIRE_ROOF_HP = 8;
/** A breath cloud this far from the edge of the zone it has now is near: the cover lays no roof or wall round the body (see `coverChoice`). */
const CLOUD_NEAR_M = 3;
export function coverChoice(bot: FloorBody, shooters: CoverShooter[], digs = 0, options: { line?: boolean; lines?: number; burning?: boolean; noDig?: boolean; digRefused?: boolean; steps?: number; noSeal?: boolean; avoid?: ReadonlySet<string>; /** 11/24: cells a line block already failed in (`x,y,z`). */ lineFailed?: readonly string[];
  clouds?: ReadonlyArray<{ centre: { x: number; y: number; z: number }; radius: number }> } = {}): { cover: Cover | null; why: string } {
  const feet = feetCell(bot as never);
  if (!feet || !shooters.length) return { cover: null, why: '射手がいない' };
  // e01 S11 (11/9): shot at by the dragon 90 m off, the cover dug the body back down into the breath cloud the retreat had just lifted it
  // out of, again and again for 10 s (health 20 to 1.3). A step or a dig never ends with the feet in a lying breath cloud (as `go` reads it).
  let zones: ReadonlyArray<{ centre: { x: number; y: number; z: number }; radius: number }> = options.clouds ?? [];
  if (!options.clouds) { try { zones = lyingCloudZones(bot); } catch { zones = []; } }
  const cloudAt = (cell: { x: number; y: number; z: number }) => zones.length ? cloudZoneAtCell(zones, cell.x, cell.y, cell.z) : null;
  const stepsSpent = (options.steps ?? 0) >= COVER_MAX_STEPS;
  // A breath cloud lies on the body or within CLOUD_NEAR_M of it (the one a fireball lays grows from 3 to 7 blocks): a roof or a wall round the body stops the dragon's fire and not the cloud (it harms through
  // blocks), and takes the two cells over the head that a rise out of the cloud needs and the ways a walk out of it needs. No roof, no corner and no line block over the head then.
  const cloudNear = zones.some(zone => Math.abs(feet.y - zone.centre.y) <= 2 && Math.hypot(feet.x + 0.5 - zone.centre.x, feet.z + 0.5 - zone.centre.z) <= zone.radius + CLOUD_NEAR_M);
  // Cells a block was not set in earlier in this episode (a failed seal, line or corner): not asked again.
  const avoid = options.avoid ?? new Set<string>();
  const read = bodyReader(bot as never);
  const closed = solidReader(bot);
  // The nearest first: the line a step must leave is most likely theirs (and the test stops at the first that sees).
  const watching = shooters.slice(0, 8);
  const unseen = (cell: { x: number; y: number; z: number }, solidAt = closed) => !watching.some(shooter => {
    try { return seesBodyAt(bot as any, shooter.entity as any, centreOf(cell), solidAt); } catch { return true; }
  });
  const open = (x: number, y: number, z: number) => passable(read(x, y, z)) && passable(read(x, y + 1, z));
  // (a) A step: one or two cells across, at the same height, one up (a climb) or down (two at most); diagonal only one cell, its corners open.
  // The cells a body can be in are listed first (cheap), then looked at for the lines in order of the step's size, the first unseen taken.
  const steps: Array<{ cell: { x: number; y: number; z: number }; cost: number }> = [];
  for (const [dx, dz] of COVER_STEP_DIRS) {
    const diagonal = dx !== 0 && dz !== 0;
    if (diagonal && !(open(feet.x + dx, feet.y, feet.z) && open(feet.x, feet.y, feet.z + dz))) continue;
    for (let k = 1; k <= (diagonal ? 1 : 2); k++) {
      const x = feet.x + dx * k, z = feet.z + dz * k;
      if (k === 2 && !(standable(read, feet.x + dx, feet.y, feet.z + dz))) break;
      for (const dy of [0, 1, -1, -2]) {
        if (dy === 1 && (k !== 1 || !passable(read(feet.x, feet.y + 2, feet.z)) || climbRise(read, feet.x, feet.y, feet.z, x, z) > MAX_CLIMB + 1e-9)) continue;
        // Down: walked off the edge, so the cells over it at the feet's height are open.
        if (dy < 0 && !open(x, feet.y, z)) continue;
        const cell = { x, y: feet.y + dy, z };
        if (!standable(read, cell.x, cell.y, cell.z) || cloudAt(cell)) continue;
        steps.push({ cell, cost: k + Math.abs(dy) * 0.5 + (diagonal ? 0.4 : 0) });
      }
    }
  }
  steps.sort((a, b) => a.cost - b.cost);
  // Round 9 (blaze fight, health 20 to 2.5 in 35 s): with the health under 8 and two or more shooters seeing the body, a step leaves most of them their line and a block over the head ends it, so the
  // block (b) is tried first; a step is still taken when no block can be laid.
  let crossfire = false;
  try { crossfire = Number(bot.health) < CROSSFIRE_ROOF_HP && shootersSeeing(bot, watching, centreOf(feet)).length >= 2; } catch { crossfire = false; }
  const stepCover = (best: { cell: { x: number; y: number; z: number } }): { cover: Cover | null; why: string } => {
    const way = `${best.cell.x - feet.x > 0 ? `東${best.cell.x - feet.x}` : best.cell.x < feet.x ? `西${feet.x - best.cell.x}` : ''}${best.cell.z > feet.z ? `南${best.cell.z - feet.z}` : best.cell.z < feet.z ? `北${feet.z - best.cell.z}` : ''}`;
    return { cover: { kind: 'step', to: best.cell, detail: `${way}へ動いた ${cellWords(feet)}→${cellWords(best.cell)}` }, why: '' };
  };
  const best = stepsSpent || crossfire ? undefined : steps.find(step => unseen(step.cell));
  if (best) return stepCover(best);
  const items = bot.inventory?.items() ?? [];
  // (b) A block over the head: the body is in a hole (something solid beside the cell over its head to set the block against), and with
  // that cell solid no shooter sees it.
  const over = { x: feet.x, y: feet.y + 2, z: feet.z };
  const overBlock = read(over.x, over.y, over.z);
  const block = items.filter(item => isPillarBlock(item.name)).sort((a, b) => ((b as { count?: number }).count ?? 1) - ((a as { count?: number }).count ?? 1))[0];
  const against = [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0]].some(([dx, dy, dz]) => {
    const side = (bot as unknown as TerrainBody).blockAt?.(new Vec3(over.x + dx, over.y + dy, over.z + dz));
    return side?.boundingBox === 'block';
  });
  const overOpen = !!overBlock && !overBlock.solid && overBlock.name !== 'lava' && overBlock.name !== 'water';
  let sealWhy = '';
  let openCorner = false;
  // end1108h26 (11/8): a wither skeleton stood in the cell over the pit; the seal failed about 20 times in a row while it struck down into
  // the pit and the body died. A cell with someone in it is not sealed, and a seal that failed is not tried again in the episode.
  const inOver = creatureIn(bot, over);
  if (options.noSeal) sealWhy = 'この間に頭の上を塞げなかった（もう塞がない）';
  else if (cloudNear) sealWhy = '竜の息の雲が近い（雲は屋根と壁を通る。頭の上と周りを塞がない：雲から出る道と 1 段上がる空きを残す）';
  else if (inOver) sealWhy = `頭の上 ${cellWords(over)} に ${inOver.name ?? '何か'} がいる`;
  else if (!block) sealWhy = '置くブロックを持っていない';
  else if (!overOpen) sealWhy = `頭の上 ${cellWords(over)} が ${overBlock?.name ?? '未ロード'}`;
  else if (!against) { openCorner = true; sealWhy = `頭の上 ${cellWords(over)} の周りに当てる面が無い`; }
  else {
    const sealed = (x: number, y: number, z: number) => (x === over.x && y === over.y && z === over.z) || closed(x, y, z);
    if (unseen(feet, sealed)) return { cover: { kind: 'seal', cell: over, block: block.name, detail: `頭の上 ${cellWords(over)} を ${block.name} で塞いだ` }, why: '' };
    sealWhy = '頭の上を塞いでも横から見える';
  }
  if (crossfire && !stepsSpent) { const late = steps.find(step => unseen(step.cell)); if (late) return stepCover(late); }
  // (b') r10, shot at from afar: one block on the shooters' line, a cell or two from the body, in the cell that closes the most sight lines.
  let lineWhy = '', partial: { cell: { x: number; y: number; z: number }; before: number; left: number } | null = null;
  if (options.line) {
    if (!block) lineWhy = '置くブロックを持っていない';
    else if ((options.lines ?? 0) >= COVER_MAX_LINES) lineWhy = `線上にはもう ${options.lines} 個置いた`;
    else {
      const avoidLine = new Set(options.lineFailed ?? []);
      // Not in the two cells over the head (the rise out of a cloud needs them open) while a cloud is near.
      if (cloudNear) for (const dy of [2, 3]) avoidLine.add(`${feet.x},${feet.y + dy},${feet.z}`);
      const found = lineChoice(bot, read, closed, watching, feet, avoidLine);
      if (found && found.left === 0) {
        return { cover: { kind: 'line', cell: found.cell, block: block.name, detail: `線上の ${cellWords(found.cell)} を ${block.name} で塞いだ` }, why: '' };
      }
      partial = found;
      if (!found) lineWhy = '線上の 1 マスを塞いでも、敵から体が見える向きの数が減らない（当てる面が無いか、すでに塞がっている）';
    }
  }
  // (b'') Open floor (w1109n): nothing beside or above the cell over the head to set a block against. After the one block on the line (cheaper, and
  // taken whenever it closes every line), the corner: a wall beside and the block over the head, one hand.
  if (openCorner && block && !cloudNear) {
    const openLines = (solidAt: typeof closed) => watching.reduce((sum, { entity }) => {
      try { return sum + openSightLines(bot as any, entity as any, centreOf(feet), solidAt); } catch { return sum + 1; }
    }, 0);
    const sealedWith = (cells: Array<{ x: number; y: number; z: number }>) => {
      const solidAt = (x: number, y: number, z: number) => cells.some(c => c.x === x && c.y === y && c.z === z) || closed(x, y, z);
      return unseen(feet, solidAt) ? 0 : Math.max(1, openLines(solidAt));
    };
    const corner = cornerCells(bot, read, feet, over, watching, (block as { count?: number }).count ?? 1, avoid, openLines(closed), sealedWith);
    if (corner.cells) {
      const wall = corner.cells.filter(c => c !== over);
      return { cover: { kind: 'seal', cell: over, cells: corner.cells, block: block.name,
        detail: `開けた床で、頭の上 ${cellWords(over)} と横の壁 ${wall.map(cellWords).join('・')} を ${block.name} で塞いだ` }, why: '' };
    }
    sealWhy = `頭の上 ${cellWords(over)} の周りに当てる面が無く、横の壁も組めない（${corner.why}）`;
  }
  // (r) S2: burning with a shooter that near (it hovers over a pit and looks in), or a dig of the episode that did not lower the body: away
  // along the flee's safe heading (no lava, no drop), before any dig.
  let runWhy = '';
  const nearest = watching[0];
  if (options.burning || options.noDig || stepsSpent) {
    // end1108h24 (11/8): teleported onto a bridge one wide over a drop of 34, set on fire by a blaze 4.1 m off, the run sprinted along the
    // bridge, drifted 1.2 blocks to the side and fell 25 blocks to death at 5 s. A sprint keeps no line a cell wide: no run beside a void.
    let rim: Footing | null = null;
    try { rim = footingAt(bodyReader(bot as never), feet); } catch { rim = null; }
    if (!options.noDig && !stepsSpent && nearest.distance > COVER_RUN_NEAR) runWhy = `一番近い射手まで ${nearest.distance.toFixed(1)}m（走らない）`;
    else if (rim && rim.count > 0) runWhy = `足場が${footingWords(rim)}（縁では走らない）`;
    else {
      let plan: { yaw: number; jump: boolean } | null = null;
      try { plan = fleeHeadingPlan(bot, watching.map(({ entity }) => entity.position)); } catch { plan = null; }
      if (plan) {
        const ids = watching.map(({ entity }) => entity.id).filter((id): id is number => typeof id === 'number');
        const reason = options.noDig ? options.digRefused ? '前の足元掘りが拒否・失敗したので' : '掘っても下がれなかったので'
          : stepsSpent ? `横に ${options.steps} 回動いてもまた撃たれたので` : `燃えて射手が ${nearest.distance.toFixed(1)}m にいるので`;
        return { cover: { kind: 'run', ids, detail: `${reason}走って離れた ${cellWords(feet)}から` }, why: '' };
      }
      runWhy = '走って離れる安全な向きが無い';
    }
  }
  // (c) One step down, judged with that floor removed: a loaded, safe landing, a one-step climb back to the original height, and fewer
  // open sight lines. No lava may run in, and at most COVER_MAX_DIGS in an episode. Other escape/last-stand digs keep their own rules.
  const terrain = bot as unknown as TerrainBody;
  const under = terrain.blockAt?.(new Vec3(feet.x, feet.y - 1, feet.z)) as (FleeBlock & { diggable?: boolean }) | null | undefined;
  const below = terrain.blockAt?.(new Vec3(feet.x, feet.y - 2, feet.z));
  let digWhy = '';
  // end1108h26: dug down 1-2 m from a wither skeleton; in the pit it struck down at the body, which had no step left. A melee enemy within
  // reach (or a step or two from it) makes a pit a trap: no dig then (the melee reflex and the flee answer it).
  let closeMelee: MeleeThreat | undefined;
  try { closeMelee = meleeCandidatesInRange(bot, MELEE_BARRIER_PREP_RANGE)[0]; } catch { closeMelee = undefined; }
  if (closeMelee) digWhy = `近接の ${closeMelee.entity.name} #${closeMelee.entity.id} が ${closeMelee.distance.toFixed(1)}m（穴は罠になるので掘らない）`;
  else if (options.noDig) digWhy = options.digRefused ? '前の足元掘りが拒否・失敗した（もう掘らない）' : 'この間に掘ったが下がれなかった（もう掘らない）';
  else if (digs >= COVER_MAX_DIGS) digWhy = `足元はもう ${digs} 段掘った`;
  else if (!(under && under.boundingBox === 'block' && under.diggable !== false && !isFluid(under.name) && !isHazardousToStandOn(under.name)
    && !['bedrock', 'barrier', 'end_portal_frame', 'reinforced_deepslate'].includes(String(under.name)) && !PROTECTED_UTILITY_BLOCKS.has(String(under.name)))) {
    digWhy = `足元 ${cellWords({ ...feet, y: feet.y - 1 })} は ${under?.name ?? '未ロード'}（掘らない）`;
  } else if (!(below && below.boundingBox === 'block' && !isHazardousToStandOn(below.name))) digWhy = `足元の下 ${cellWords({ ...feet, y: feet.y - 2 })} が ${below?.name ?? '未ロード'}（立てない）`;
  else {
    let lava: Vec3 | null = null;
    try { lava = lavaReleasedBy(bot as never, new Vec3(feet.x, feet.y - 1, feet.z)); } catch { lava = null; }
    if (lava) digWhy = `足元の隣 ${cellWords(lava)} が溶岩`;
    else {
      const down = { ...feet, y: feet.y - 1 };
      const cloud = cloudAt(down);
      const after: typeof read = (x, y, z) => x === down.x && y === down.y && z === down.z ? { name: 'air', solid: false } : read(x, y, z);
      const afterClosed = (x: number, y: number, z: number) => { const b = after(x, y, z); return !b || b.solid === true; };
      const landing = standableAt(after, down);
      if (cloud) digWhy = `掘った先 ${cellWords(down)} は${cloud}の中（下りない）`;
      else if (!landing.ok || !standable(after, down.x, down.y, down.z)) digWhy = `掘った先 ${cellWords(down)} に立てない（${landing.ok ? '床の形が足場にならない' : landing.why}）`;
      else {
        // A direct cardinal climb needs head room above the pit and an actual floor at the old height; no new dig/place is assumed.
        const back = enterable(after(down.x, down.y + 2, down.z)) && COVER_STEP_DIRS.some(([dx, dz]) => {
          if (dx !== 0 && dz !== 0) return false;
          const to = { x: feet.x + dx, y: feet.y, z: feet.z + dz };
          return standableAt(after, to).ok && standable(after, to.x, to.y, to.z)
            && climbRise(after, down.x, down.y, down.z, to.x, to.z) <= MAX_CLIMB + 1e-9;
        });
        if (!back) digWhy = '掘った先から元の高さの安全な足場へ戻れない';
        else {
          const count = (at: Vec3, solidAt: typeof closed) => watching.reduce((sum, { entity }) => sum + openSightLines(bot as any, entity as any, at, solidAt), 0);
          const before = count(centreOf(feet), closed), left = count(centreOf(down), afterClosed);
          if (left >= before) digWhy = `下がっても、敵から体が見える向きの数が減らない（下がる前 ${before} か所、下がった後 ${left} か所）`;
          else {
            // Standing across two cells, the other one holds the body up after the dig: the hand centres it in the dug column first (runCover).
            const holds = supportCells(bot, feet.y, closed).length;
            const across = holds > 1 ? `・${holds} マスにまたがって立っていたので真ん中に寄ってから` : '';
            return { cover: { kind: 'dig', cell: down, detail: `足元を掘って下がった ${cellWords(feet)}（敵から体が見える向きが ${before} か所から ${left} か所に減る${across}）` }, why: '' };
          }
        }
      }
    }
  }
  if (partial && block) {
    return { cover: { kind: 'line', cell: partial.cell, block: block.name, detail: `線上の ${cellWords(partial.cell)} を ${block.name} で塞いだ（敵から体が見える向きが ${partial.before} か所から ${partial.left} か所に減る）` }, why: '' };
  }
  return { cover: null, why: `周り 2 マスに見えない立つ所が無い・${sealWhy}${lineWhy && lineWhy !== sealWhy ? `・${lineWhy}` : ''}${runWhy ? `・${runWhy}` : ''}・${digWhy}` };
}

/** The solid cells one level under `feetY` that the body's box (half-width 0.3) stands on: what holds it up when its own floor is dug. */
export function supportCells(bot: FloorBody, feetY: number, closed = solidReader(bot)): Array<{ x: number; y: number; z: number }> {
  const at = bot.entity?.position;
  if (!at) return [];
  const out: Array<{ x: number; y: number; z: number }> = [];
  for (const dx of [-0.299, 0.299]) for (const dz of [-0.299, 0.299]) {
    const x = Math.floor(at.x + dx), z = Math.floor(at.z + dz);
    if (!out.some(cell => cell.x === x && cell.z === z) && closed(x, feetY - 1, z)) out.push({ x, y: feetY - 1, z });
  }
  return out;
}

/**
 * r10: of the cells on the lines from the shooters' eyes to the body's eye and chest, within LINE_REACH of the body (air, not the body's own,
 * with a solid face to set a block against), the one that leaves the fewest sight lines open when it is a block (nearest first among equals).
 * Null when no cell closes any. The sight lines are counted (`openSightLines`): one block rarely closes both the eye's and the chest's.
 */
function lineChoice(bot: FloorBody, read: ReturnType<typeof bodyReader>, closed: (x: number, y: number, z: number) => boolean, watching: CoverShooter[],
  feet: { x: number; y: number; z: number }, failed: ReadonlySet<string> = new Set()): { cell: { x: number; y: number; z: number }; before: number; left: number } | null {
  const at = centreOf(feet);
  const origins = [at.offset(0, 1.62, 0), at.offset(0, 0.9, 0)];
  const cells = new Map<string, { cell: { x: number; y: number; z: number }; near: number }>();
  // The body's own cells, its box sampled as the place hand does (utils/primitives/place bodyCells): standing across two cells, the other one is its own too
  // (S2 lab raid2: the line tried the feet's neighbour four times, the place hand refused it each time, and the body burned).
  const pos = bot.entity?.position ?? at;
  const own = new Set<string>();
  for (const dx of [-0.3, 0.3]) for (const dz of [-0.3, 0.3]) for (const dy of [0, 0.9, 1.79]) own.add(`${Math.floor(pos.x + dx)},${Math.floor(pos.y + dy)},${Math.floor(pos.z + dz)}`);
  for (const { entity } of watching) {
    const eyes = entity.position.offset(0, (entity.height ?? 1.8) * 0.85, 0);
    for (const from of origins) {
      const span = from.distanceTo(eyes);
      if (span < 0.75) continue;
      const step = eyes.minus(from).scaled(1 / span);
      for (let s = 0.25; s <= LINE_REACH && s < span; s += 0.25) {
        const p = from.plus(step.scaled(s));
        const cell = { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) };
        const key = `${cell.x},${cell.y},${cell.z}`, old = cells.get(key);
        if (own.has(key) || (cell.x === feet.x && cell.z === feet.z && (cell.y === feet.y || cell.y === feet.y + 1))) continue;
        if (!old || s < old.near) cells.set(key, { cell, near: s });
      }
    }
  }
  const count = (solidAt: (x: number, y: number, z: number) => boolean) => watching.reduce((sum, { entity }) => {
    try { return sum + openSightLines(bot as any, entity as any, at, solidAt); } catch { return sum; }
  }, 0);
  const before = count(closed);
  if (before === 0) return null;
  const placeable = [...cells.values()].filter(({ cell }) => {
    const here = read(cell.x, cell.y, cell.z);
    if (!here || !enterable(here) || isFluid(here.name)) return false;
    // 11/24 (trial, 00:47:40): the place hand refused the cell the shooter stood in six times, about 50 ms apart. A cell with a creature in it, and a cell
    // that already failed in this episode, are not chosen (the same shape as the seal: someone in the cell, and a failure that is not tried again).
    if (failed.has(`${cell.x},${cell.y},${cell.z}`) || creatureIn(bot, cell)) return false;
    return [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]].some(([dx, dy, dz]) => read(cell.x + dx, cell.y + dy, cell.z + dz)?.solid === true);
  }).sort((a, b) => a.near - b.near).slice(0, 10);
  let best: { cell: { x: number; y: number; z: number }; before: number; left: number } | null = null;
  for (const { cell } of placeable) {
    const left = count((x, y, z) => (x === cell.x && y === cell.y && z === cell.z) || closed(x, y, z));
    if (left < before && (!best || left < best.left)) best = { cell, before, left };
    if (left === 0) break;
  }
  return best;
}

/**
 * Run 8 (11/13, E2, design-skeleton B2): one skeleton 8 to 10 m off, a body with a sword, iron and a shield (closeInAdvised): the cover ran 19 times out of the fight's 8 m and
 * the planner's fight never struck (20 to 2.2 in 85 s); running stays inside a bow's 15 m. A person cuts the line with one block and waits behind it: a skeleton that loses sight
 * of its target walks toward it and forgets it after about three seconds, so it either comes round into the 4 m the engagement rule strikes in, or goes. The block on the line
 * only (no step, no run, no dig), then the body is the planner's. Null when no one block cuts a line (the cover as before).
 */
export function ambushLine(bot: FloorBody, seeing: CoverShooter[], failed: ReadonlySet<string> = new Set()): Extract<Cover, { kind: 'line' }> | null {
  const feet = feetCell(bot as never);
  if (!feet || !seeing.length) return null;
  const block = (bot.inventory?.items() ?? []).filter(item => isPillarBlock(item.name)).sort((a, b) => ((b as { count?: number }).count ?? 1) - ((a as { count?: number }).count ?? 1))[0];
  if (!block) return null;
  const found = lineChoice(bot, bodyReader(bot as never), solidReader(bot), seeing.slice(0, 1), feet, failed);
  if (!found) return null;
  return { kind: 'line', cell: found.cell, block: block.name, detail: `線上の ${cellWords(found.cell)} を ${block.name} で塞ぎ、陰で待つ（${seeing[0].entity.name} #${seeing[0].entity.id}、詰めて斬れる体）` };
}
/** The wait behind the block (the skeleton forgets a body it has not seen for about three seconds), and how soon the same skeleton is waited for again. */
const AMBUSH_WAIT_MS = 3000;
const AMBUSH_AGAIN_MS = 30_000;
/** A skeleton this near ends the wait: the engagement rule strikes it. */
const AMBUSH_NEAR_M = 4;

/** Runs one hand of the cover as the work of a safety-lease action (`port` is the body's motor port). */
export interface CoverResult {
  success: boolean;
  result: string;
  /** Distinguish a failed descent from pre-dig centring and a primitive refusal; the latter retains its own no-repeat policy. */
  dig?: 'not_started' | 'failed' | 'did_not_drop' | 'dropped';
}

export async function runCover(bot: FloorBody, port: FloorBody, cover: Cover, timeoutMs = coverTimeout(cover), tickMs = 50, ambush?: CoverAmbush): Promise<CoverResult> {
  if (cover.kind === 'run') return runCoverRun(bot, port, cover, tickMs);
  const base = feetCell(bot as never) ?? { x: 0, y: 0, z: 0 };
  const ctx = { bot: port, stop: new AbortController().signal, deadline: Date.now() + timeoutMs, facing: 'north' as const, base };
  if (cover.kind === 'step') {
    const { walk } = await import('./primitives/walk.js');
    const outcome = await walk(ctx as never, { to: cover.to, range: 0, sprint: true });
    return { success: outcome.ok, result: outcome.text };
  }
  if (cover.kind === 'seal' || cover.kind === 'line') {
    const { place } = await import('./primitives/place.js');
    const outcome = await place(ctx as never, { block: cover.block, at: cover.kind === 'seal' && cover.cells ? cover.cells : [cover.cell] });
    if (!outcome.ok || !ambush) return { success: outcome.ok, result: outcome.text };
    // B2: behind the block, facing it (the shield's front), until the skeleton comes within AMBUSH_NEAR_M, goes, or sees the body again, at most ambush.ms.
    const ends = Date.now() + ambush.ms;
    let how = '来なかった';
    while (Date.now() < ends) {
      // Another hand took the body (the lava or the breath reflex, an abort): the wait gives way at once, as the other cover loops do.
      if (actionSignal(port as never)?.aborted || bot.lavaReflex?.engaged === true || bot.breathingReflex?.engaged === true) { how = '止められた'; break; }
      const skeleton = bot.entities?.[ambush.id] as FloorEntity | undefined;
      const at = bot.entity?.position;
      if (!skeleton?.position || (skeleton as { isValid?: boolean }).isValid === false || !at) { how = '居なくなった'; break; }
      if (skeleton.position.distanceTo(at) <= AMBUSH_NEAR_M) { how = `${skeleton.position.distanceTo(at).toFixed(1)}m に来た`; break; }
      try { if (seesBodyAt(bot as never, skeleton as never, at, solidReader(bot))) { how = '回り込んでまた見えた'; break; } } catch { /* unread: wait on */ }
      try { const dx = cover.cell.x + 0.5 - at.x, dz = cover.cell.z + 0.5 - at.z; void (port as { look?: (yaw: number, pitch: number, force?: boolean) => unknown }).look?.(Math.atan2(-dx, -dz), 0, true); } catch { /* the look is a help */ }
      await new Promise(resolve => setTimeout(resolve, tickMs));
    }
    return { success: true, result: `${outcome.text}。陰で待った: ${how}` };
  }
  const { dig } = await import('./primitives/dig.js');
  // Run 52: removing the floor while the body overlaps the neighbouring cell leaves it standing in the archer's line.
  // Keep this one descent in its chosen column, as a vertical shaft already does, and prove the body actually fell before giving it back.
  if (cover.cell.x !== base.x || cover.cell.z !== base.z || cover.cell.y !== base.y - 1) {
    return { success: false, dig: 'not_started', result: '足元を掘る前に体が別のマスへ移った（掘らない）' };
  }
  const { centreInColumn } = await import('./tunnelWalk.js');
  const feet = new Vec3(base.x, base.y, base.z);
  const centred = await centreInColumn(port as never, feet);
  if (centred) return { success: false, dig: 'not_started', result: `足元の真ん中に立てない（${centred}。掘らない）` };
  // Every cell that holds the body up: one other than the dug one leaves it standing on the rim.
  const rim = supportCells(bot, base.y).filter(cell => cell.x !== cover.cell.x || cell.z !== cover.cell.z);
  if (rim.length) return { success: false, dig: 'not_started', result: `足元の隣 ${rim.map(cellWords).join('・')} にも乗っている（掘らない）` };
  const outcome = await dig(ctx as never, { at: [cover.cell], collect: false, exposeOk: true });
  if (outcome.ok) {
    const dropped = await dropIntoHole(bot, port, feet);
    if (dropped) return { success: false, dig: 'did_not_drop', result: `足元を掘ったが一段下がっていない（${dropped}）` };
  }
  return { success: outcome.ok, dig: outcome.ok ? 'dropped' : 'failed', result: outcome.text };
}

/**
 * S2 (lab c1): waits (1.5 s at most) for the body to drop into the dug column under `feet`; a body thrown off it (a fireball's knock) but still
 * on the old level within COVER_STEP_IN_REACH walks back over it (no sneak, which would hold it on the rim). Null when it dropped, else why not.
 */
async function dropIntoHole(bot: FloorBody, port: FloorBody, feet: Vec3): Promise<string | null> {
  const centre = feet.offset(0.5, 0, 0.5);
  const deadline = Date.now() + 1500;
  let walking = false, stepped = false;
  try {
    while (Date.now() < deadline) {
      const body = bot.entity;
      if (!body || actionSignal(port as never)?.aborted) break;
      const at = body.position;
      if (Math.floor(at.y) < feet.y && body.onGround !== false) break;
      const dx = centre.x - at.x, dz = centre.z - at.z;
      const want = Math.max(Math.abs(dx), Math.abs(dz)) > 0.15 && Math.floor(at.y) === feet.y && Math.hypot(dx, dz) <= COVER_STEP_IN_REACH;
      if (want) { port.look?.(Math.atan2(-dx, -dz), 0, true); stepped = true; }
      if (want !== walking) { walking = want; port.setControlState('forward', want); }
      await abortableDelay(port, 50);
    }
  } finally {
    if (walking) { try { port.setControlState('forward', false); } catch { /* ownership lost: the new owner holds the keys */ } }
  }
  const y = bot.entity ? Math.floor(bot.entity.position.y) : feet.y;
  return y === feet.y - 1 ? null : stepped ? 'did_not_drop・穴へ戻れなかった' : 'did_not_drop';
}

/**
 * S2: the cover's run, a sprint along the flee's safe heading away from the shooters it was chosen against (their ids; those gone are left
 * out), until none of them sees the body, at most COVER_RUN_BLOCKS blocks or COVER_RUN_TICKS ticks, or no safe heading is left.
 */
async function runCoverRun(bot: FloorBody, port: FloorBody, cover: Extract<Cover, { kind: 'run' }>, tickMs: number): Promise<{ success: boolean; result: string }> {
  const origin = bot.entity?.position.clone();
  if (!origin) return { success: false, result: '体が無い' };
  const memory: { heading?: number } = {};
  let ticks = 0, jumping = false, ended = '走れる時間いっぱい';
  try {
    for (; ticks < COVER_RUN_TICKS; ticks++) {
      const body = bot.entity;
      if (!body || actionSignal(port as never)?.aborted || bot.lavaReflex?.engaged === true || bot.breathingReflex?.engaged === true) { ended = '止められた'; break; }
      if (body.position.distanceTo(origin) >= COVER_RUN_BLOCKS) { ended = `${COVER_RUN_BLOCKS} ブロック離れた`; break; }
      // end1108h24: the run ends at the rim of a drop (a sprint along it drifts off), on the ground; in the air the flight is already taken.
      if (body.onGround !== false) {
        let rim: Footing | null = null;
        try { const now = feetCell(bot as never); rim = now ? footingAt(bodyReader(bot as never), now) : null; } catch { rim = null; }
        if (rim && rim.count > 0) { ended = `縁に来た（${footingWords(rim)}）`; break; }
      }
      const from: CoverShooter[] = [];
      for (const id of cover.ids) {
        const entity = bot.entities?.[id];
        if (entity?.position && entity !== body) from.push({ entity, distance: entity.position.distanceTo(body.position) });
      }
      if (!from.length || (ticks > 0 && !shootersSeeing(bot, from, body.position).length)) { ended = '射線が切れた'; break; }
      const keys = fleeKeys(bot, from.map(({ entity }) => entity.position), memory);
      if (keys === null) { ended = '安全な向きが無くなった'; break; }
      port.look?.(keys.yaw, 0, true);
      port.setControlState('forward', true); port.setControlState('sprint', true);
      if (keys.jump !== jumping) { jumping = keys.jump; port.setControlState('jump', jumping); }
      await abortableDelay(port, tickMs);
    }
  } finally {
    try { releaseKeys(port); } catch { /* ownership lost: the new owner holds the keys */ }
  }
  const moved = bot.entity ? bot.entity.position.distanceTo(origin) : 0;
  return { success: moved >= 1.5 || ended === '射線が切れた', result: `${moved.toFixed(1)} ブロック走った（${ended}）` };
}

// ===== r8: a melee enemy near, and the rim of a drop at the feet =====

/**
 * Run 32 (2026-10-22, +321 to +330 s): on a bridge one block wide over a lava sea (24 to 30 cells of air on both sides) a wither skeleton
 * from the fortress above came to 6 m, the planner's next decision took 10.3 s, and in 2.3 s it struck three times. The flee found no way
 * (every cell round was air), the last stand struck back once and then jumped to lay a block under the feet (pillarUp); a blow in the air
 * threw the body off the bridge, and it fell 30 cells into the lava. The cover (r7) is for shooters only.
 *
 * The melee hand: one minimal hand, told as a fact, never a plan. A melee enemy (a threat that is not a shooter or a
 * creeper) within MELEE_RANGE that can get at the body (its exposure is not `sealed`, read now), and either
 *   - the body stands at the rim of a drop (a cell round the feet that is open and falls VOID_DROP cells or more, or ends in lava:
 *     utils/voidFooting): (a) one step to a cell with fewer such cells round it; else (b) a block put in the cell toward the enemy (a second
 *     one over it, in the same episode); else (c) one step that gets farther from it;
 *   - or the body is on a floor and was hurt in the last two seconds (and is above the flee's health): one step away, never to a rim.
 * At most MELEE_MAX_HANDS in an episode (hands less than MELEE_EPISODE_MS apart); then it says so and leaves the decision to the planner. The
 * act running stops (the lease is taken); the ledger says what was done, the footing and how near the enemy is now. A kind the planner fights
 * by choice is left alone above the flee's health. No pillar is ever made at a rim: a jump there is a body in the air that a blow throws.
 */
const MELEE_RANGE = 4;
/** 1105 trace: at 4 m the third barrier cell was occupied before its send. Prepare only a heavy/group barrier sooner,
 * so the existing six cells / three seconds have approach time; this is not another metre of counterattack or a chase. */
const MELEE_BARRIER_PREP_RANGE = 6;
const MELEE_GAP_MS = 250;
const MELEE_EPISODE_MS = 4000;
const MELEE_MAX_HANDS = 3;
const MELEE_NOTE_GAP_MS = 5000;
/** A step must get this much farther from the nearest melee enemy (a step that does not is no step away). */
const MELEE_STEP_GAIN = 0.6;
const MELEE_DETAIL_MAX = 160;
/** How many of the nearest enemies have their exposure read at a look. */
const MELEE_LOOKED_AT = 3;
const MELEE_TIMEOUT_MS: Record<MeleeHand['kind'], number> = { step: 3000, block: 3000, shield: 3000, hit: 3500, pillar: 5000, engage: 4500 };
const AIR_BLOCKS = new Set(['air', 'cave_air', 'void_air']);

/**
 * r9 (run 33, +992 to +999 s): on a floor (no rim) a normal piglin with a golden sword chased the body at its own speed: three "one step away"
 * hands, a flee of 8 m that did not shake it, five blows taken in 6.5 s, dead; the iron sword was in the hand. A step away from an enemy that
 * is as fast as the body is no answer, and neither is the flee. On a floor, when a melee enemy is on the body (it hurt the body in the last two
 * seconds, or it is still within MELEE_CHASED_RANGE after a hand of this episode):
 *   - a blade (sword or axe) carried and health above MELEE_HIT_HEALTH: a blow back, at the nearest enemy that is within reach of the eye
 *     (MELEE_HIT_REACH to its box) and in sight (nothing solid on the line), MELEE_BLOWS_PER_HAND blows to a hand with the weapon's own wait
 *     between; the hand says the blows swung, those that landed and what is left of the enemy. Never a chase: an enemy out of reach or out of
 *     sight is left (it comes, or it does not);
 *   - no blade, or health at or below MELEE_HIT_HEALTH: a block put in the cell between (r8's block), else two blocks up (when the three cells
 *     over the head are clear), else, above the flee's health, a step away (r8's).
 * run62 #5 supersedes the old r9 counter rule: only one ordinary enemy is countered, with the shield raised first. Groups, wither skeletons
 * and piglin brutes get a two-high barrier, a shielded step back, or a three-block pillar, in that order. No shield means no counterattack.
 * At a rim the r8 hands stand as they were: no blow, no jump. The hands of an episode: MELEE_MAX_HANDS of a block, a step or a pillar, and
 * MELEE_MAX_HITS of a blow; then it says so and the decision is the planner's.
 */
const MELEE_HIT_REACH = 3;
const MELEE_HIT_HEALTH = 6;
const MELEE_CHASED_RANGE = 3;
const MELEE_BLOWS_PER_HAND = 2;
const MELEE_MAX_HITS = 5;
const MELEE_PILLAR_N = 3;
/** A shield takes five server ticks to block, before the first counterblow or the guarded step. */
const MELEE_SHIELD_WARMUP_MS = 250;
const MELEE_NO_COUNTER = new Set(['wither_skeleton', 'piglin_brute']);
/** The wait between two blows of a weapon (the game's attack speed), as primitives/attack reads it. */
function bladeWaitMs(name: string): number {
  if (name.endsWith('_sword')) return 650;
  return name.startsWith('wooden_') || name.startsWith('stone_') ? 1270 : name.startsWith('iron_') ? 1130 : 1020;
}
/** A sword or an axe (a pickaxe, a shovel or a hoe is a tool, not a blade), the better first; null when none is carried. */
export function bestBlade(items: Item[]): Item | null {
  const blade = bestMeleeWeapon(items.filter(item => item.name.endsWith('_sword') || item.name.endsWith('_axe')));
  return blade;
}

export interface MeleeThreat { entity: FloorEntity; distance: number }
export type MeleeHand =
  | { kind: 'step'; to: { x: number; y: number; z: number }; detail: string }
  | { kind: 'block'; cell: { x: number; y: number; z: number }; upper?: { x: number; y: number; z: number };
      cells?: Array<{ x: number; y: number; z: number }>; target?: FloorEntity; block: string; detail: string }
  /** One safe step away, facing the enemy with the off-hand shield up; never a route or a chase. */
  | { kind: 'shield'; to: { x: number; y: number; z: number }; target: FloorEntity; detail: string }
  /** r9, on a floor: a blow back at an enemy on the body, with a blade carried. */
  | { kind: 'hit'; target: FloorEntity; weapon: Item; detail: string;
      /** end1109o12: the blow when no other hand is left: no shield is raised, and it goes on at or under MELEE_HIT_HEALTH. */
      bare?: boolean;
      /** film 11/10: a blow at an ordinary group (two or more walkers): only a heavy enemy stops it, not the count. */
      crowd?: boolean }
  /** r9, on a floor: `n` blocks up under the feet, out of a melee enemy's reach. */
  | { kind: 'pillar'; block: string; n: number; detail: string }
  /**
   * Owner decision 11/10 (the engagement rule): enemies that are after the body, few enough (`engageRead`), are fought before they strike: blows at
   * the nearest in reach, a short step toward one just out of reach, until it falls, goes, or the rule no longer holds. `creeper`: how the target
   * creeper is fought (the shield up for its blast, or a blow and away); `recheck` reads the rule again from the running hand.
   */
  | { kind: 'engage'; target: FloorEntity; weapon: Item; detail: string; creeper?: 'shield' | 'away'; recheck?: () => EngageRead; /** The enemy was in reach when the hand was chosen (a blow at once, not a step toward it). */ reached?: boolean;
      /** Set by the hand when it ended without a blow because the enemy could not be reached (the tick leaves that enemy alone for a while). */ unreached?: boolean };

/** run62 #5: a group or a heavy melee enemy is not answered by the floor's counterattack, at any health. */
function counterRefused(threats: MeleeThreat[]): string | null {
  const heavy = threats.find(({ entity }) => MELEE_NO_COUNTER.has(String(entity.name ?? '').toLowerCase()));
  // end1109f21: three blazes came into her hole at 0.6 m; "no blow at a group" left her standing with the sword (20→0 in 14 s, no step
  // left). A blaze is a slow flier that burns by touch, not a pack that surrounds: blazes are not counted as a group.
  const walkers = threats.filter(({ entity }) => String(entity.name ?? '').toLowerCase() !== 'blaze').length;
  return heavy ? `${heavy.entity.name} には打ち返さない` : walkers >= 2 ? `近接の敵${threats.length}体には打ち返さない` : null;
}

/** A wither skeleton or a piglin brute among the threats: never countered by the floor, at any health or count. */
function heavyRefused(threats: MeleeThreat[]): boolean {
  return threats.some(({ entity }) => MELEE_NO_COUNTER.has(String(entity.name ?? '').toLowerCase()));
}

/** Include the intended target even when its old hand outlives an entity-list update. */
function counterRefusedNow(bot: FloorBody, target: FloorEntity): string | null {
  const others = meleeCandidates(bot).filter(({ entity }) => entity !== target && (target.id === undefined || entity.id !== target.id));
  return counterRefused([{ entity: target, distance: 0 }, ...others]);
}

function shieldSlot(bot: FloorBody): number { return bot.getEquipmentDestSlot?.('off-hand') ?? 45; }
function hasMeleeShield(bot: FloorBody): boolean {
  if (bot.shieldBlock?.enabled === false || typeof bot.activateItem !== 'function') return false;
  return bot.inventory?.slots?.[shieldSlot(bot)]?.name === 'shield'
    || (typeof bot.equip === 'function' && (bot.inventory?.items() ?? []).some(item => item.name === 'shield'));
}

/** The melee enemies within MELEE_RANGE, the nearest first, without a look at whether they can get at the body (cheap: the tick's first test). */
function meleeCandidatesInRange(bot: FloorBody, range: number, fought?: (name: string) => boolean): MeleeThreat[] {
  const at = bot.entity?.position; if (!at) return [];
  const near: MeleeThreat[] = [];
  for (const entity of others(bot)) {
    const name = String(entity.name ?? '').toLowerCase();
    if (!name || name === 'creeper' || (fought && fought(name))) continue;
    const distance = entity.position.distanceTo(at);
    const contact = CONTACT_SHOOTERS[name];
    if ((SHOOTERS.has(name) || COVER_SHOOTERS[name] !== undefined || bot.shootsAtBody?.(name) === true) && !(contact !== undefined && distance <= contact)) continue;
    if (distance <= range && isThreat(bot, entity)) near.push({ entity, distance });
  }
  return near.sort((a, b) => a.distance - b.distance);
}
export function meleeCandidates(bot: FloorBody, fought?: (name: string) => boolean): MeleeThreat[] { return meleeCandidatesInRange(bot, MELEE_RANGE, fought); }
/** A blaze (CONTACT_SHOOTERS) inside its melee distance of the body. */
function contactShooterNear(bot: FloorBody): boolean {
  const at = bot.entity?.position; if (!at) return false;
  return others(bot).some(entity => { const limit = CONTACT_SHOOTERS[String(entity.name ?? '').toLowerCase()]; return limit !== undefined && entity.position.distanceTo(at) <= limit; });
}

/** The melee enemies within MELEE_RANGE that can get at the body now, the nearest first (`fought`: kinds the planner fights by choice, left out). */
export function meleeThreatsNear(bot: FloorBody, fought?: (name: string) => boolean): MeleeThreat[] {
  return unsealedMeleeThreats(bot, meleeCandidates(bot, fought));
}
function unsealedMeleeThreats(bot: FloorBody, near: MeleeThreat[]): MeleeThreat[] {
  // The exposure is a flood fill of up to 15 ms each, read fresh: for the nearest few only (a crowd is told by the nearest).
  const out: MeleeThreat[] = [];
  for (const threat of near.slice(0, MELEE_LOOKED_AT)) {
    let exposure: ReturnType<typeof threatExposure>;
    try { exposure = threatExposure(bot as any, threat.entity as any, Date.now(), { fresh: true }); } catch { exposure = 'reachable'; }
    if (exposure !== 'sealed') out.push(threat);
  }
  return out;
}

/** "wither_skeleton #12 上3・3.1m" (and "ほか 1 体"): the nearest melee enemy as the reflex's line names it. */
function meleeWho(body: Vec3, threats: MeleeThreat[]): string {
  const first = threats[0], dy = Math.round(first.entity.position.y - body.y);
  return `近接の ${first.entity.name} #${first.entity.id} ${dy > 0 ? `上${dy}・` : dy < 0 ? `下${-dy}・` : ''}${first.distance.toFixed(1)}m${threats.length > 1 ? `ほか${threats.length - 1}体` : ''}`;
}

function wayWordsOf(from: { x: number; z: number }, to: { x: number; z: number }): string {
  return `${to.x > from.x ? `東${to.x - from.x}` : to.x < from.x ? `西${from.x - to.x}` : ''}${to.z > from.z ? `南${to.z - from.z}` : to.z < from.z ? `北${from.z - to.z}` : ''}`;
}

/**
 * 11/30 (the 11/29 death at a ring of lava: six bites in 5.6 s by silverfish, each a push of about half a block, east, and the reflex at a rim chose nothing): the pushes the body took
 * toward the voids of its rim. The blocks between the body and the nearest void edge, and how many of the last throws (knockBrace's `pushes`) went toward the voids, newest first, without a
 * throw that went the other way between.
 */
export const RIM_MARGIN_STEP = 1.0;
export const RIM_PUSHES_STEP = 2;
const RIM_PUSH_WINDOW_MS = 6000;
function rimMargin(body: { x: number; z: number }, feet: { x: number; z: number }, footing: Footing): number {
  let least = Infinity;
  for (const side of footing.sides) {
    const x0 = feet.x + side.dx, z0 = feet.z + side.dz;
    const gapX = body.x < x0 ? x0 - body.x : body.x > x0 + 1 ? body.x - (x0 + 1) : 0;
    const gapZ = body.z < z0 ? z0 - body.z : body.z > z0 + 1 ? body.z - (z0 + 1) : 0;
    least = Math.min(least, Math.hypot(gapX, gapZ));
  }
  return least;
}
function outwardPushes(bot: FloorBody, body: { x: number; z: number }, feet: { x: number; z: number }, footing: Footing, now = Date.now()): number {
  const pushes = ((bot as { knockBrace?: { pushes?: Array<{ at: number; x: number; z: number }> } }).knockBrace?.pushes ?? []).filter(push => now - push.at <= RIM_PUSH_WINDOW_MS);
  if (!pushes.length || !footing.sides.length) return 0;
  let n = 0;
  for (let i = pushes.length - 1; i >= 0; i--) {
    // Toward a void: the push has a positive part along the way from the body to the centre of one of the voids.
    const toward = footing.sides.some(side => {
      const dx = feet.x + side.dx + 0.5 - body.x, dz = feet.z + side.dz + 0.5 - body.z, length = Math.hypot(dx, dz) || 1;
      return (pushes[i].x * dx + pushes[i].z * dz) / length > 0.3;
    });
    if (!toward) break;
    n++;
  }
  return n;
}
/** The weak melee kinds a blade answers at a rim (a silverfish bite is a push, two blows kill it): a rim is not a reason to stand and be bitten. */
const RIM_WEAK = new Set(['silverfish', 'endermite', 'zombie', 'husk', 'drowned', 'zombie_villager', 'cave_spider', 'spider']);

/**
 * The melee hand now, or null with the facts of why none: `quiet` is true when no rim, recent hit, chase or heavy/group threat needs a hand.
 * `hands` is how many the episode has made (the second block goes over the first); `beingHit` is a body on a floor that was hurt just now;
 * `holdingBack` is a group still on the body whose last hand was a blow back during which the body took no damage (the blows are what is working:
 * the 2 s window of `beingHit` running out is no sign that the enemies are gone).
 */
export function meleeChoice(bot: FloorBody, threats: MeleeThreat[], options: { hands?: number; beingHit?: boolean; holdingBack?: boolean; chased?: boolean } = {}): { hand: MeleeHand | null; why: string; footing: Footing; quiet: boolean } {
  const feet = feetCell(bot as never), body = bot.entity?.position;
  const nothing: Footing = { sides: [], count: 0, deepest: 0, lava: false, bridge: false, pillar: false };
  if (!feet || !body || !threats.length) return { hand: null, why: '', footing: nothing, quiet: true };
  const read = bodyReader(bot as never);
  const here = footingAt(read, feet);
  const rim = here.count > 0;
  if (!rim && !options.beingHit && !options.chased && !counterRefused(threats)) return { hand: null, why: '', footing: here, quiet: true };
  const open = (x: number, y: number, z: number) => passable(read(x, y, z)) && passable(read(x, y + 1, z));
  const apart = (x: number, y: number, z: number) => Math.min(...threats.map(({ entity }) => Math.hypot(entity.position.x - x, (entity.position.y - y) * 0.5, entity.position.z - z)));
  const now = apart(body.x, body.y, body.z);
  // One step across (or one up or down) to a cell a body can stand in, not into a creature, with the rim round the cell it comes to.
  const steps: Array<{ cell: { x: number; y: number; z: number }; footing: Footing; gain: number }> = [];
  for (const [dx, dz] of COVER_STEP_DIRS) {
    if (dx !== 0 && dz !== 0 && !(open(feet.x + dx, feet.y, feet.z) && open(feet.x, feet.y, feet.z + dz))) continue;
    const x = feet.x + dx, z = feet.z + dz;
    for (const dy of [0, 1, -1]) {
      if (dy === 1 && (!passable(read(feet.x, feet.y + 2, feet.z)) || climbRise(read, feet.x, feet.y, feet.z, x, z) > MAX_CLIMB + 1e-9)) continue;
      if (dy === -1 && !open(x, feet.y, z)) continue;
      const cell = { x, y: feet.y + dy, z };
      if (!standable(read, cell.x, cell.y, cell.z)) continue;
      if (threats.some(({ entity }) => Math.abs(entity.position.x - (cell.x + 0.5)) < 0.9 && Math.abs(entity.position.z - (cell.z + 0.5)) < 0.9 && Math.abs(entity.position.y - cell.y) < 2)) continue;
      steps.push({ cell, footing: footingAt(read, cell), gain: apart(cell.x + 0.5, cell.y, cell.z + 0.5) - now });
    }
  }
  const stepHand = (step: typeof steps[number], lead: string): MeleeHand => ({ kind: 'step', to: step.cell,
    detail: `${lead}${wayWordsOf(feet, step.cell)}へ動いた ${cellWords(feet)}→${cellWords(step.cell)}` });
  const order = (a: typeof steps[number], b: typeof steps[number]) => a.footing.count - b.footing.count || b.gain - a.gain;
  const why: string[] = [];
  const items = bot.inventory?.items() ?? [];
  /** A block in the cell toward the enemy (over the first one when it is in): the hand, or null with the why pushed. */
  const blockBetweenRaw = (sealBoth = false): MeleeHand | null => {
    const block = items.filter(item => isPillarBlock(item.name)).sort((a, b) => ((b as { count?: number }).count ?? 1) - ((a as { count?: number }).count ?? 1))[0];
    if (!block) { why.push('置くブロックを持っていない'); return null; }
    const ex = threats[0].entity.position.x - (feet.x + 0.5), ez = threats[0].entity.position.z - (feet.z + 0.5);
    if (Math.abs(ex) < 0.5 && Math.abs(ez) < 0.5) { why.push('敵が真上か真下で、間のマスが無い'); return null; }
    const sx = Math.abs(ex) >= Math.abs(ez) ? Math.sign(ex) : 0, sz = sx === 0 ? Math.sign(ez) : 0;
    const x = feet.x + sx, z = feet.z + sz;
    const own = bodyCellsOf(body);
    const placeable = (y: number, plannedBelow = false) => {
      const cell = read(x, y, z);
      if (!cell || !AIR_BLOCKS.has(cell.name) || own.some(c => c.x === x && c.y === y && c.z === z)) return false;
      if (threats.some(({ entity }) => Math.abs(entity.position.x - (x + 0.5)) < 1 && Math.abs(entity.position.z - (z + 0.5)) < 1 && Math.abs(entity.position.y - y) < 2.5)) return false;
      return plannedBelow || [[0, -1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0]].some(([ax, ay, az]) => read(x + ax, y + ay, z + az)?.solid === true);
    };
    const low = feet.y, high = feet.y + 1;
    const lowSolid = read(x, low, z)?.solid === true;
    if (sealBoth) {
      const available = items.filter(item => item.name === block.name).reduce((sum, item) => sum + ((item as { count?: number }).count ?? 1), 0);
      const across = boundedMeleeBarrier(read, feet, { x: sx, z: sz }, own, threats.map(threat => threat.entity), available);
      if (across === 'blocked') { why.push('通路の幅を2段塞ぐ空間かブロックが足りない'); return null; }
      if (across) return { kind: 'block', cell: across[0], cells: across.slice(1), target: threats[0].entity, block: block.name,
        detail: `間の壁までの幅を ${block.name} ${across.length}個で2段塞いだ` };
      const missing = [low, high].filter(y => read(x, y, z)?.solid !== true);
      if (missing.length && available >= missing.length && missing.every(y => placeable(y, y === high && missing.includes(low)))) {
        const [bottom, upper] = missing.map(y => ({ x, y, z }));
        return { kind: 'block', cell: bottom, ...(upper ? { upper } : {}), target: threats[0].entity, block: block.name,
          detail: `間 ${cellWords({ x, y: low, z })} を ${block.name} で2段塞いだ` };
      }
      why.push(!missing.length ? '敵との間は既に2段塞がっている' : '敵との間を2段塞ぐ空間かブロックが足りない');
      return null;
    }
    const target = placeable(low) ? low : ((options.hands ?? 0) > 0 && lowSolid && placeable(high)) ? high : null;
    if (target !== null) return { kind: 'block', cell: { x, y: target, z }, block: block.name, detail: `間 ${cellWords({ x, y: target, z })} に ${block.name} を置いた` };
    why.push(lowSolid ? '敵との間は既に塞がっている' : `敵との間の ${cellWords({ x, y: low, z })} に置けない`);
    return null;
  };
  // 11/30: no block in the column of a silverfish spawner, over it too (the 11/29 run: the block between was laid on the spawner and the dig then struck that block instead).
  const blockBetween = (sealBoth = false): MeleeHand | null => {
    const hand = blockBetweenRaw(sealBoth);
    if (!hand || hand.kind !== 'block') return hand;
    let spawner: ReturnType<typeof silverfishSpawnerNear> = null;
    try { spawner = inOverworld(bot as never) ? silverfishSpawnerNear(bot as never, 16) : null; } catch { spawner = null; }
    if (spawner && [hand.cell, hand.upper, ...(hand.cells ?? [])].some(cell => !!cell && cell.x === spawner!.x && cell.z === spawner!.z)) { why.push('銀魚のスポナーと同じ列（真上も）には置かない'); return null; }
    return hand;
  };
  // end1108h21: a blaze at contact flies: a step does not leave it and a block at the feet does not stop it. Two blows with the blade (it has
  // 20 health) are the hand, at a rim too, while the health holds over MELEE_HIT_HEALTH and the shield can be raised (as every counter).
  const contactShooter = threats.find(({ entity }) => CONTACT_SHOOTERS[String(entity.name ?? '').toLowerCase()] !== undefined);
  if (contactShooter) {
    const blade = bestBlade(items);
    const witch = String(contactShooter.entity.name ?? '').toLowerCase() === 'witch';
    if (blade && (witch || (hasMeleeShield(bot) && (bot.health ?? 20) > MELEE_HIT_HEALTH))) {
      let reached = false;
      try { reached = inReachOfBlow(bot, contactShooter.entity); } catch { reached = false; }
      if (reached) return { hand: { kind: 'hit', target: contactShooter.entity, weapon: blade, detail: `${blade.name} で接近した ${contactShooter.entity.name} を打ち返す` }, why: '', footing: here, quiet: false };
    }
  }
  if (rim) {
    // 11/30 (1): less than a block to the edge and pushed toward it twice in a row: back inward on the ground, one step, before anything else (a blow or a block does not undo the pushes).
    if (rimMargin(body, feet, here) < RIM_MARGIN_STEP && outwardPushes(bot, body, feet, here) >= RIM_PUSHES_STEP) {
      const inward = steps.filter(step => step.cell.y === feet.y && step.footing.count <= here.count && rimMargin({ x: step.cell.x + 0.5, z: step.cell.z + 0.5 }, step.cell, step.footing) > rimMargin(body, feet, here) + 0.4)
        .sort((a, b) => rimMargin({ x: b.cell.x + 0.5, z: b.cell.z + 0.5 }, b.cell, b.footing) - rimMargin({ x: a.cell.x + 0.5, z: a.cell.z + 0.5 }, a.cell, a.footing))[0];
      if (inward) return { hand: stepHand(inward, '縁から外へ押され続けたので内側へ戻る'), why: '', footing: here, quiet: false };
    }
    // (a) away from the drop: a cell with fewer open-over-air cells round it.
    const fewer = steps.filter(step => step.footing.count < here.count && step.gain >= -0.5).sort(order)[0];
    if (fewer) return { hand: stepHand(fewer, '空所から離れる向きへ'), why: '', footing: here, quiet: false };
    // (b) a block in the cell toward the enemy (over the first one when it is in).
    const placed = blockBetween();
    if (placed) return { hand: placed, why: '', footing: here, quiet: false };
    // 11/30 (2): no step off the rim and no block between (a silverfish at the feet leaves neither): with only weak melee enemies near (silverfish, zombies ...), a blow back with the blade, while the health holds and the blow is in reach.
    const weakOnly = threats.every(({ entity }) => RIM_WEAK.has(String(entity.name ?? '').toLowerCase()));
    const rimBlade = weakOnly ? bestBlade(items) : null;
    if (rimBlade && (bot.health ?? 20) > MELEE_HIT_HEALTH) {
      const reached = threats.find(({ entity }) => { try { return inReachOfBlow(bot, entity); } catch { return false; } });
      if (reached) return { hand: { kind: 'hit', target: reached.entity, weapon: rimBlade, detail: `縁で ${reached.entity.name} に ${rimBlade.name} で打ち返す`, ...(hasMeleeShield(bot) ? {} : { bare: true }), crowd: true }, why: '', footing: here, quiet: false };
    }
  } else {
    // run62 #5: only one ordinary melee enemy can be countered, and only behind a shield. A group or heavy enemy gets a two-high barrier,
    // then one shielded step back, then a three-block pillar; these are bounded safety hands, not a fight chosen by the body.
    const health = bot.health ?? 20;
    const blade = bestBlade(items);
    const refusal = counterRefused(threats), shield = hasMeleeShield(bot);
    if (!refusal && shield && blade && health > MELEE_HIT_HEALTH) {
      const reached = threats.find(({ entity }) => { try { return inReachOfBlow(bot, entity); } catch { return false; } });
      if (!reached) return { hand: null, why: '', footing: here, quiet: true };
      return { hand: { kind: 'hit', target: reached.entity, weapon: blade, detail: `${blade.name} で打ち返す` }, why: '', footing: here, quiet: false };
    }
    // film 11/10 (15:40, 16:24): among two or three zombies the barrier, the shielded step and the pillar each failed in turn ("1段目が積めな
    // かった", "creature_in_cell") while she was struck 18 → 0, the iron sword in the bag. Once a safety hand of the episode has been spent and
    // she is still being hit, an ordinary group gets the blade like one enemy (a heavy one still does not): standing behind a wall that did
    // not go up is struck all the same.
    if (refusal && !heavyRefused(threats) && blade && (options.beingHit || options.holdingBack) && (options.hands ?? 0) >= 1) {
      const reached = threats.find(({ entity }) => { try { return inReachOfBlow(bot, entity); } catch { return false; } });
      if (reached) return { hand: { kind: 'hit', target: reached.entity, weapon: blade, detail: `守りの手が効かず ${blade.name} で打ち返す（${threats.length}体）`, crowd: true, ...(shield ? {} : { bare: true }) }, why: '', footing: here, quiet: false };
    }
    if (refusal) why.push(refusal);
    const placed = blockBetween(!!refusal);
    if (placed) return { hand: placed, why: '', footing: here, quiet: false };
    const back = shield && steps.filter(step => step.cell.y === feet.y && step.footing.count === 0 && step.gain >= MELEE_STEP_GAIN).sort(order)[0];
    if (back) return { hand: { kind: 'shield', to: back.cell, target: threats[0].entity,
      detail: `盾を構えて${wayWordsOf(feet, back.cell)}へ下がった ${cellWords(feet)}→${cellWords(back.cell)}` }, why: '', footing: here, quiet: false };
    const flier = flyingShooterAbove(bot);
    const up = flier ? (why.push(`上に ${flier} が見えていて積まない`), null) : pillarOver(read, feet, body, items, why);
    if (up) return { hand: up, why: '', footing: here, quiet: false };
    // Nothing to put: at the flee's health the flee is the one that runs; above it a step away (r8's) is the last of the hands.
    // end1109o12: with no step away either, the flee had no way and she stood while a lone zombie struck 4 times (11.7 → 0): the blow.
    if ((bot.health ?? 20) <= FLEE_HEALTH) {
      const cornered = !steps.some(step => step.footing.count <= here.count && step.gain >= MELEE_STEP_GAIN);
      const blow = cornered && !heavyRefused(threats) ? lastBlow(bot, threats, items) : null;
      return blow ? { hand: blow, why: '', footing: here, quiet: false } : { hand: null, why: why.join('・'), footing: here, quiet: true };
    }
  }
  // (c) a step that gets away (on a floor: never to a rim; at a rim: to one no worse).
  const away = steps.filter(step => step.footing.count <= here.count && step.gain >= MELEE_STEP_GAIN).sort(order)[0];
  if (away) return { hand: stepHand(away, '敵から離れる向きへ'), why: '', footing: here, quiet: false };
  why.push('下がる所が無い');
  // end1109o12: no shield, no block between, no pillar, no step: standing still is struck all the same, so one ordinary enemy in reach gets the
  // blade (the run62 #5 rule keeps a chosen counter behind a shield; this is only the hand when there is no other).
  // film 11/10: a group too (only a heavy enemy is left alone): with no hand at all, being struck in a crowd is no safer than a blow.
  const blow = !rim && !heavyRefused(threats) ? lastBlow(bot, threats, items) : null;
  if (blow) return { hand: blow, why: '', footing: here, quiet: false };
  return { hand: null, why: why.join('・'), footing: here, quiet: false };
}

/** The blow with the best blade at an ordinary enemy in reach, when no other melee hand is left (end1109o12), or null. */
function lastBlow(bot: FloorBody, threats: MeleeThreat[], items: Item[]): MeleeHand | null {
  const blade = bestBlade(items);
  if (!blade) return null;
  const reached = [...threats].sort((a, b) => blowRank(a.entity) - blowRank(b.entity)).find(({ entity }) => { try { return inReachOfBlow(bot, entity); } catch { return false; } });
  return reached ? { kind: 'hit', target: reached.entity, weapon: blade, detail: `ほかに手が無いので ${blade.name} で打ち返す（盾なし）`, bare: true, crowd: true } : null;
}

/** An enemy within reach of a blow (the eye to its box, MELEE_HIT_REACH) and in sight (nothing solid on the line), as `attack mode=hold` reads it. */
function inReachOfBlow(bot: FloorBody, entity: FloorEntity): boolean {
  const body = bot.entity?.position; if (!body) return false;
  const answer = probeSight(bodyReader(bot as never), eyeOf(body), { creature: { id: Number(entity.id), name: String(entity.name ?? 'entity'), position: entity.position, height: entity.height, width: entity.width } });
  return answer.visible && answer.reach;
}

/** r9: MELEE_PILLAR_N blocks up under the feet, when a full block is carried (that many) and the cells over the head are clear for the jumps. */
function pillarOver(read: ReturnType<typeof bodyReader>, feet: { x: number; y: number; z: number }, position: { x: number; y: number; z: number }, items: Item[], why: string[]): MeleeHand | null {
  const totals = new Map<string, number>();
  for (const item of items) if (isPillarBlock(item.name)) totals.set(item.name, (totals.get(item.name) ?? 0) + ((item as { count?: number }).count ?? 1));
  const best = [...totals.entries()].sort((a, b) => b[1] - a[1])[0];
  if (!best) { why.push('積むブロックを持っていない'); return null; }
  if (best[1] < MELEE_PILLAR_N) { why.push(`積むブロックが${MELEE_PILLAR_N}個に足りない`); return null; }
  if (![position.x, position.y, position.z].every(Number.isFinite)) { why.push('体の位置が不明で積めない'); return null; }
  // The existing jump-height bound also applies to adjacent columns overlapped
  // by the actual 0.6-wide body. Touching a cell face alone is not overlap.
  const at = { x: position.x, y: feet.y, z: position.z };
  const footprint = bodyCellsOf(at).filter(cell => cell.y === feet.y && bodyOverlap(at, cell) > 0);
  for (let dy = 2; dy <= MELEE_PILLAR_N + 2; dy++) {
    for (const column of footprint) {
      const over = { x: column.x, y: feet.y + dy, z: column.z };
      const cell = read(over.x, over.y, over.z);
      if (!cell || !enterable(cell) || isFluid(cell.name)) { why.push(`頭の上 ${cellWords(over)} が${cell ? cell.name : '未ロード'}で積めない`); return null; }
    }
  }
  // A pillar is no height when the ground beside it is as high: on a slope or a rise the top (feet + N) ends level with what the enemies
  // stand on within two metres, and they reach it all the same (nether run, hoglins on a rise). Ground that is far over the top is no
  // walk-up for them and is left out (the roof case above).
  const topFeet = feet.y + MELEE_PILLAR_N;
  let rise: { x: number; y: number; z: number } | null = null;
  for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) {
    if (Math.hypot(dx, dz) > 2) continue;
    const x = Math.floor(position.x) + dx, z = Math.floor(position.z) + dz;
    for (let y = feet.y + 2; y <= feet.y + MELEE_PILLAR_N; y++) {
      if (!standable(read, x, y, z)) continue;
      if (topFeet - y < 2 && (!rise || y > rise.y)) rise = { x, y, z };
    }
  }
  if (rise) { why.push(`隣の地面 ${cellWords(rise)} が高く、${MELEE_PILLAR_N}段積んでも敵が立つ高さと差が2未満で届かれる`); return null; }
  return { kind: 'pillar', block: best[0], n: MELEE_PILLAR_N, detail: `${MELEE_PILLAR_N}段積んで上がった` };
}

/**
 * A stop for a pillar or a barrier that is under way: it falls when health goes down to FLEE_HEALTH from above it, so that the flee (or the last
 * blow) has the body instead of a hand that holds the lease (the same priority) up to its timeout. Started at or under that health, the hand was
 * chosen for it and goes on.
 */
function lowHealthStop(bot: FloorBody): { signal: AbortSignal; end: () => void } {
  const control = new AbortController();
  const started = bot.health ?? 20;
  const timer = started > FLEE_HEALTH ? setInterval(() => { if ((bot.health ?? 20) <= FLEE_HEALTH) control.abort(); }, 100) : null;
  return { signal: control.signal, end: () => { if (timer) clearInterval(timer); } };
}

/** The cells the body's box fills at `position` (0.6 wide, 1.8 tall; as the `place` hand counts them). */
function bodyCellsOf(position: { x: number; y: number; z: number }): Array<{ x: number; y: number; z: number }> {
  const cells: Array<{ x: number; y: number; z: number }> = [];
  for (const dx of [-0.3, 0.3]) for (const dz of [-0.3, 0.3]) for (const dy of [0, 0.9, 1.79]) {
    const cell = { x: Math.floor(position.x + dx), y: Math.floor(position.y + dy), z: Math.floor(position.z + dz) };
    if (!cells.some(other => other.x === cell.x && other.y === cell.y && other.z === cell.z)) cells.push(cell);
  }
  return cells;
}

/** Runs one melee hand as the work of a safety-lease action (`port` is the body's motor port): a step is walked, a block is placed. */
export function runMelee(bot: FloorBody, port: FloorBody, hand: MeleeHand): Promise<{ success: boolean; result: string }> {
  if (hand.kind === 'hit') return runHit(bot, port, hand);
  if (hand.kind === 'engage') return runEngage(bot, port, hand);
  if (hand.kind === 'pillar') return runPillarHand(bot, port, hand);
  if (hand.kind === 'shield') return runShieldBack(bot, port, hand);
  if (hand.kind === 'block' && (hand.upper || hand.cells?.length)) return runMeleeBarrier(bot, port, hand);
  return runCover(bot, port, hand.kind === 'step' ? { kind: 'step', to: hand.to, detail: hand.detail } : { kind: 'seal', cell: hand.cell, block: hand.block, detail: hand.detail },
    MELEE_TIMEOUT_MS[hand.kind]);
}

const rethrowIfTaken = (error: unknown) => { if (/Action interrupted|Motor owner expired/u.test(String((error as Error)?.message))) throw error; };

/** Use the current safety owner's port and the resident shield's state, without installing a new persistent reflex. */
async function raiseMeleeShield(bot: FloorBody, port: FloorBody, target: FloorEntity): Promise<boolean> {
  if (inheritedIdleShield(port as object) === 'lost') return false;
  if (!hasMeleeShield(bot)) return false;
  const slot = shieldSlot(bot);
  if (bot.inventory?.slots?.[slot]?.name !== 'shield') {
    const spare = bot.inventory?.items().find(item => item.name === 'shield');
    if (!spare) return false;
    try { await port.equip?.(spare, 'off-hand'); } catch (error) { rethrowIfTaken(error); return false; }
  }
  if (bot.inventory?.slots?.[slot]?.name !== 'shield') return false;
  try {
    await port.lookAt?.(target.position.offset(0, (target.height ?? 1.8) * 0.6, 0), true);
    const inherited = inheritedIdleShield(port as object);
    if (inherited !== null) return inherited === 'kept';
    port.activateItem?.(true);
    if (bot.shieldBlock) { if (!bot.shieldBlock.up) bot.shieldBlock.guards = (bot.shieldBlock.guards ?? 0) + 1; bot.shieldBlock.up = true; noteShieldActivation(bot as object); }
  } catch (error) { rethrowIfTaken(error); return false; }
  await abortableDelay(port, MELEE_SHIELD_WARMUP_MS);
  return !actionSignal(port)?.aborted && bot.inventory?.slots?.[slot]?.name === 'shield' && bot.usingHeldItem !== false;
}

async function runMeleeBarrier(bot: FloorBody, port: FloorBody, hand: Extract<MeleeHand, { kind: 'block' }>): Promise<{ success: boolean; result: string }> {
  if (inheritedIdleShield(port as object) === 'lost') return { success: false, result: 'shield_inheritance_lost' };
  const base = feetCell(bot as never);
  if (!base) return { success: false, result: '体が無い' };
  const endGuard = hand.target ? beginEngagement(bot, [String(hand.target.name ?? '')]) : () => {};
  if (hand.target) delegateShield(bot, true);
  const lowStop = lowHealthStop(bot);
  const ctx = { bot: port, stop: lowStop.signal, deadline: Date.now() + MELEE_TIMEOUT_MS.block, facing: 'north' as const, base };
  try {
    const { place } = await import('./primitives/place.js');
    const cells = [hand.cell, ...(hand.upper ? [hand.upper] : []), ...(hand.cells ?? [])];
    let acked = 0;
    for (const cell of cells) {
      const at = `(${cell.x},${cell.y},${cell.z})`;
      if (inheritedIdleShield(port as object) === 'lost') return { success: false, result: `shield_inheritance_lost ${at} 壁のブロックを ${cells.length} 個置こうとして、置けたと返ったのは ${acked} 個。持っていた盾を使えなくなったので止めた` };
      if (ctx.stop.aborted) return { success: false, result: `low_health ${at} 壁のブロックを ${cells.length} 個置こうとして、置けたと返ったのは ${acked} 個。体力が ${FLEE_HEALTH} 以下になったので壁を止めて逃げ・最後の一撃に譲った` };
      if (Date.now() >= ctx.deadline) return { success: false, result: `limit_time ${at} 壁のブロックを ${cells.length} 個置こうとして、置けたと返ったのは ${acked} 個。1 手に使える時間が尽きた` };
      let outcome: Awaited<ReturnType<typeof place>>;
      try { outcome = await place(ctx as never, { block: hand.block, at: [cell] }); }
      catch (error) {
        rethrowIfTaken(error);
        return { success: false, result: `place_error ${at} 壁のブロックを ${cells.length} 個置こうとして、置けたと返ったのは ${acked} 個。置く途中で失敗した: ${String((error as Error)?.message ?? error).slice(0, 120)}` };
      }
      // A multi-cell place prepends every success to its eventual refusal. Keep the failed cell and code first, before the ledger clips it.
      if (!outcome.ok) {
        const failed = outcome.at ?? cell;
        return { success: false, result: `${outcome.code ?? outcome.reason ?? 'place_failed'} (${failed.x},${failed.y},${failed.z}) 壁のブロックを ${cells.length} 個置こうとして、置けたと返ったのは ${acked} 個。${outcome.text}` };
      }
      acked++;
    }
    // The placed blocks are ACKed by place; re-read the actual exposure before reporting that a full-width barrier worked.
    if (hand.cells?.length && unsealedMeleeThreats(bot, meleeCandidatesInRange(bot, MELEE_BARRIER_PREP_RANGE)).length)
      return { success: false, result: `still_exposed 壁のブロックを ${cells.length} 個置いた（置けたと返ったのは ${acked} 個）。敵がまだ同じ側から届くため遮断は未成立` };
    return { success: true, result: `壁のブロックを ${cells.length} 個置こうとして、置けたと返ったのは ${acked} 個。${hand.detail}` };
  } finally {
    lowStop.end();
    if (hand.target) delegateShield(bot, false);
    endGuard();
  }
}

async function runShieldBack(bot: FloorBody, port: FloorBody, hand: Extract<MeleeHand, { kind: 'shield' }>): Promise<{ success: boolean; result: string }> {
  const endGuard = beginEngagement(bot, [String(hand.target.name ?? '')]);
  delegateShield(bot, true);
  const until = Date.now() + MELEE_TIMEOUT_MS.shield;
  let reached = false;
  try {
    if (!await raiseMeleeShield(bot, port, hand.target)) return { success: false, result: '盾を構えられず下がらなかった' };
    while (Date.now() < until && !actionSignal(port)?.aborted) {
      if (inheritedIdleShield(port as object) === 'lost') break;
      const at = bot.entity?.position;
      if (!at || (bot.health ?? 0) <= 0 || bot.inventory?.slots?.[shieldSlot(bot)]?.name !== 'shield' || bot.usingHeldItem === false) break;
      const dx = hand.to.x + 0.5 - at.x, dz = hand.to.z + 0.5 - at.z;
      if (Math.hypot(dx, dz) <= 0.2) { reached = true; break; }
      const read = bodyReader(bot as never), feet = feetCell(bot as never);
      if (!feet || feet.y !== hand.to.y || Math.max(Math.abs(feet.x - hand.to.x), Math.abs(feet.z - hand.to.z)) > 1
        || !standable(read, hand.to.x, hand.to.y, hand.to.z) || footingAt(read, hand.to).count > 0) break;
      const open = (x: number, z: number) => passable(read(x, feet.y, z)) && passable(read(x, feet.y + 1, z));
      if (feet.x !== hand.to.x && feet.z !== hand.to.z && (!open(feet.x, hand.to.z) || !open(hand.to.x, feet.z))) break;
      const target = hand.target.id === undefined ? hand.target : bot.entities?.[hand.target.id];
      if (!target?.position) break;
      if (Math.hypot(target.position.x - (hand.to.x + 0.5), target.position.z - (hand.to.z + 0.5))
        <= Math.hypot(target.position.x - at.x, target.position.z - at.z)) break;
      if (meleeCandidates(bot).some(({ entity }) => Math.abs(entity.position.x - (hand.to.x + 0.5)) < 0.9
        && Math.abs(entity.position.z - (hand.to.z + 0.5)) < 0.9 && Math.abs(entity.position.y - hand.to.y) < 2)) break;
      const yaw = Math.atan2(at.x - target.position.x, at.z - target.position.z);
      port.look?.(yaw, 0, true);
      const forward = -Math.sin(yaw) * dx - Math.cos(yaw) * dz;
      const right = Math.cos(yaw) * dx - Math.sin(yaw) * dz;
      port.setControlState('forward', forward > 0.2); port.setControlState('back', forward < -0.2);
      port.setControlState('right', right > 0.2); port.setControlState('left', right < -0.2);
      port.setControlState('sprint', false); port.setControlState('jump', false);
      await abortableDelay(port, 50);
    }
  } finally {
    delegateShield(bot, false);
    endGuard();
    try { port.setControlState('back', false); releaseKeys(port); } catch { /* a stronger owner now has the controls */ }
  }
  return { success: reached, result: reached ? hand.detail : '盾で下がる途中で止まった' };
}

/**
 * r9: the blows of a hit hand. The blade is put in the hand, then up to MELEE_BLOWS_PER_HAND blows at the enemy while it is within reach of the
 * eye and in sight and the health is above MELEE_HIT_HEALTH, with the weapon's own wait between. Says the blows swung, those that landed (the
 * enemy's hurt after a swing) and what is left of it; a hand that struck nothing says why.
 */
/**
 * A wait that ends at once when the action it belongs to is stopped (continue contracts, 4: a hand the act takes the body over from must let go in a few
 * milliseconds, not after the weapon's wait; the isolated lab measured 0.7 to 1.0 s from the stop to the settle with plain sleeps).
 */
function abortableDelay(port: unknown, ms: number): Promise<void> {
  return new Promise(resolve => {
    const signal = actionSignal(port as object);
    if (signal?.aborted) { resolve(); return; }
    const timer = setTimeout(done, ms);
    function done() { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(); }
    signal?.addEventListener('abort', done, { once: true });
  });
}
async function runHit(bot: FloorBody, port: FloorBody, hand: Extract<MeleeHand, { kind: 'hit' }>): Promise<{ success: boolean; result: string }> {
  const motor = port as any, raw = bot as any, target = hand.target, weapon = sweepFreeWeapon(bot, hand.weapon, bot.inventory?.items() ?? [], hand.target);
  // The weapon the next blow is struck with, and so whose wait it is (a swap starts the wait again inside the blow).
  const nextBlowWeapon = (live: FloorEntity | undefined): string => (live ? strikeWeaponFor(bot, hand.weapon, live, bot).name : String(bot.heldItem?.name ?? weapon.name));
  if (bot.heldItem?.name !== weapon.name) {
    try { await motor.equip(weapon, 'hand'); noteSwap(bot); } catch (error) { rethrowIfTaken(error); }
  }
  let swung = 0, landed = 0, dead = false, stopped = '';
  const onHurt = (entity: any) => { if (entity?.id === target.id) landed++; };
  const onDead = (entity: any) => { if (entity?.id === target.id) dead = true; };
  raw.on?.('entityHurt', onHurt); raw.on?.('entityDead', onDead);
  const find = () => Object.values(bot.entities ?? {}).find(entity => entity === target || (entity?.id !== undefined && entity.id === target.id));
  const endGuard = beginEngagement(bot, [String(target.name ?? '')]);
  delegateShield(bot, true);
  // film 11/10: a crowd blow is stopped only by a heavy enemy coming in, not by the count it was chosen against.
  const refusedNow = (): string | null => hand.crowd ? (heavyRefused(meleeCandidates(bot)) ? '重い敵が来た' : null) : counterRefusedNow(bot, target);
  try {
    const refusal = refusedNow();
    if (refusal) stopped = refusal;
    else if (!hand.bare && !await raiseMeleeShield(bot, port, target)) stopped = '盾を構えられない';
    for (let blow = 0; !stopped && blow < MELEE_BLOWS_PER_HAND && !dead; blow++) {
      // Run 45 (+929: seven blows at a zombie, every other one 0.14 to 0.2 s after the one before, the first of the next hand; a blow before the
      // weapon is ready deals a fifth of its damage): the weapon's own wait is kept from the last blow, whichever hand struck it.
      const readyUntil = Math.min(Date.now() + 1_000, blowReadyAt(bot, nextBlowWeapon(find())));
      while (Date.now() < readyUntil && !actionSignal(motor)?.aborted) {
        const refusal = refusedNow();
        if (refusal) { stopped = refusal; break; }
        if (!hand.bare && (bot.health ?? 0) <= MELEE_HIT_HEALTH) break;
        await abortableDelay(motor, Math.min(50, readyUntil - Date.now()));
      }
      if (stopped) break;
      if (actionSignal(motor)?.aborted) { stopped = '止められた'; break; }
      const live = find();
      if (!live || !bot.entity) { stopped = '相手が見えなくなった'; break; }
      const refusal = refusedNow();
      if (refusal) { stopped = refusal; break; }
      if (!hand.bare && (bot.inventory?.slots?.[shieldSlot(bot)]?.name !== 'shield' || bot.usingHeldItem === false)) { stopped = '盾を構え続けられない'; break; }
      if (!hand.bare && (bot.health ?? 0) <= MELEE_HIT_HEALTH) { stopped = `体力が${MELEE_HIT_HEALTH}以下になった`; break; }
      let reachable = false;
      try { reachable = inReachOfBlow(bot, live); } catch { reachable = false; }
      if (!reachable) { stopped = '届かない所へ離れた'; break; }
      try { await motor.lookAt?.(live.position.offset(0, (live.height ?? 1.8) * 0.6, 0), true); } catch (error) { rethrowIfTaken(error); }
      await strikeNoSweep(bot, motor, hand.weapon, live); swung++;
      // A moment for the hurt that answers it (the wait for the weapon is at the next blow).
      await abortableDelay(motor, 120);
      if (actionSignal(motor)?.aborted) { stopped = '止められた'; break; }
    }
  } finally { delegateShield(bot, false); endGuard(); raw.removeListener?.('entityHurt', onHurt); raw.removeListener?.('entityDead', onDead); }
  if (!swung) return { success: false, result: `打てなかった: ${stopped || '届かない'}` };
  const left = find();
  let health: number | null = null;
  try { health = left ? entityHealth(bot as never, left as never) : null; } catch { health = null; }
  return { success: true, result: `打ち返した ${swung} 回（${weapon.name}）・当たった ${Math.min(landed, swung)}${health !== null ? `・相手の残り体力 ${health}` : ''}${dead ? '（倒した）' : ''}${stopped ? `（${stopped}）` : ''}` };
}

/** r9: MELEE_PILLAR_N blocks up under the feet (pillarUp), through the safety lease's motor port. */
async function runPillarHand(bot: FloorBody, port: FloorBody, hand: Extract<MeleeHand, { kind: 'pillar' }>): Promise<{ success: boolean; result: string }> {
  const position = bot.entity!.position;
  const base = { x: Math.floor(position.x), y: Math.floor(position.y + 1e-3), z: Math.floor(position.z) };
  const lowStop = lowHealthStop(bot);
  const ctx = { bot: port, stop: lowStop.signal, deadline: Date.now() + MELEE_TIMEOUT_MS.pillar, facing: 'north' as const, base };
  try {
    const { pillarUp } = await import('./primitives/pillarUp.js');
    const outcome = await pillarUp(ctx as never, { n: hand.n, block: hand.block });
    if (!outcome.ok && lowStop.signal.aborted) return { success: false, result: `low_health 体力が ${FLEE_HEALTH} 以下になったので積むのを止めて逃げ・最後の一撃に譲った。${outcome.text}` };
    return { success: outcome.ok, result: outcome.text };
  } finally { lowStop.end(); }
}

// ===== Owner decision 11/10: the engagement rule =====

/**
 * The owner's rule (11/10, after run 4's death among zombies the planner "accepted"): when at most two enemies that are after the body stand
 * within ENGAGE_NEAR_M and at most four within ENGAGE_WIDE_M, the body strikes first, before it is struck, at any health, whatever the
 * planner's accept list says. Creepers are fought too, but by their own technique (a blow and away, or the shield up for the blast). A neutral
 * kind (enderman, piglin, zombified piglin, wolf, bee, iron golem, llama ...) is not an enemy until it is after the body (it struck in the last
 * HIT_BY_MS, or an enderman shows its anger flag); killing one for its drops is the planner's choice. Outside the rule everything stays as it
 * was: the low-health flee, the melee reflex's guarded hands, the last stand.
 */
export const ENGAGE_NEAR_M = 4;
export const ENGAGE_WIDE_M = 8;
export const ENGAGE_MAX_NEAR = 2;
export const ENGAGE_MAX_WIDE = 4;
/** A kind that struck the body is hostile to it for this long. */
const HIT_BY_MS = 5000;
const ENGAGE_GAP_MS = 150;
const ENGAGE_HAND_MS = 4000;
/** The longest a hand walks toward an enemy just out of reach (it never chases further). */
const ENGAGE_APPROACH_MS = 1500;
const ENGAGE_RECHECK_MS = 200;
/** After a hand that struck nothing, the next look is this late (a hand that cannot strike must not cut the act again every tick). */
const ENGAGE_IDLE_BACKOFF_MS = 1000;
/** An enemy a hand could not reach is not walked toward again for this long (unless it comes in reach or closer by ENGAGE_FUTILE_CLOSER_M). */
const ENGAGE_FUTILE_MS = 6000;
const ENGAGE_FUTILE_CLOSER_M = 0.7;
const ENGAGE_NOTE_GAP_MS = 4000;
const ENGAGE_DETAIL_MAX = 200;
/**
 * run 10 (11/14, t=2761 to 2945): seven rods in hand, the head sent `go` away from the blaze spawner five times; four were cut by this rule's
 * step toward a blaze 3.6 to 3.9 m off and two or three above (out of reach), three of those struck nothing, and she left 180 s late. While the
 * planner's act runs one of these hands, the rule strikes what is in reach and takes no step toward what is not.
 */
const ENGAGE_YIELDS_TO_WALK: ReadonlySet<string> = new Set(['go', 'walk']);
/** Neutral until they are after the body (their own anger, or a blow taken from them). */
const NEUTRAL_KINDS = new Set(['enderman', 'piglin', 'zombified_piglin', 'wolf', 'bee', 'iron_golem', 'llama', 'trader_llama', 'polar_bear', 'panda', 'goat', 'dolphin', 'fox', 'snow_golem']);
/** Not fought by the body's rule: bosses and what the floor cannot win against. One of these near means the rule does not hold. */
const NO_ENGAGE = new Set(['ender_dragon', 'wither', 'warden', 'elder_guardian', 'end_crystal']);
const NOT_A_MOB = new Set(['player', 'projectile', 'object', 'orb', 'other', 'global']);

export interface EngageRead {
  /** Enemies after the body within ENGAGE_NEAR_M that can get at it (not sealed off), nearest first. */
  near: MeleeThreat[];
  n4: number;
  n8: number;
  /** The rule holds: at least one enemy near, at most ENGAGE_MAX_NEAR near, at most ENGAGE_MAX_WIDE within ENGAGE_WIDE_M (enemies that one blow kills not counted in these two, 12/1), no boss. */
  inRule: boolean;
  /** Why it does not hold (empty when it does). */
  why: string;
  /** 11/30: set when the counts allow the fight but it cannot be won (combat/fightOdds): the rule does not hold (`why` says it), told after the rim checks. */
  losing?: string;
}

/** Whether this entity is hostile to the body now (after it): by kind, or for a neutral kind by a blow it struck or the anger it shows. */
export function engageHostile(bot: FloorBody, state: { hitBy?: Array<{ id: number; name: string; at: number }> } | undefined, entity: FloorEntity, t = Date.now()): boolean {
  const name = String(entity.name ?? '').toLowerCase();
  if (!name || NOT_A_MOB.has(String(entity.type ?? ''))) return false;
  if ((entity as { isValid?: boolean }).isValid === false || (typeof entity.health === 'number' && entity.health <= 0)) return false;
  if (entity.id !== undefined && (state?.hitBy ?? []).some(hit => hit.id === entity.id && t - hit.at <= HIT_BY_MS)) return true;
  if (NEUTRAL_KINDS.has(name)) {
    // A piglin goes for a body wearing no gold and a zombified piglin that has struck stays after it (isThreat knows both); the rest are hostile only by a blow or anger.
    if (name === 'piglin' || name === 'zombified_piglin') return isThreat(bot, entity);
    return name === 'enderman' && isAngry(entity, bot.registry);
  }
  // A spider is neutral in daylight in the overworld (until it strikes).
  const world = bot as unknown as { time?: { isDay?: boolean }; game?: { dimension?: string } };
  if (name === 'spider' && world.time?.isDay === true && String(world.game?.dimension ?? 'overworld').includes('overworld')) return false;
  return isThreat(bot, entity);
}

/** The rule's counts and verdict. Cheap: one pass over the entities, exposure read (cached) for the nearest few only. */
export function engageRead(bot: FloorBody, state: FloorState | undefined, t = Date.now()): EngageRead {
  const at = bot.entity?.position;
  if (!at) return { near: [], n4: 0, n8: 0, inRule: false, why: '体の位置が不明' };
  const within: MeleeThreat[] = [];
  let boss = '';
  for (const entity of others(bot)) {
    const distance = entity.position.distanceTo(at);
    if (distance > ENGAGE_WIDE_M || !engageHostile(bot, state, entity, t)) continue;
    const name = String(entity.name ?? '').toLowerCase();
    // The kinds the head's fight names are the head's: not counted among the enemies the rule weighs (a hunted enderman is not a reason for the body to judge the fight lost).
    // 11/30 fix 8: only while the hand RUNS (the grace of an ended hand does not hold the blow back, as in run 43).
    if (headRunsKind(bot, name, t)) continue;
    if (NO_ENGAGE.has(name)) { boss ||= name; continue; }
    within.push({ entity, distance });
  }
  within.sort((a, b) => a.distance - b.distance);
  const open: MeleeThreat[] = [];
  within.forEach((threat, index) => {
    // A walled-off enemy cannot get at the body; a bow's kind out of sight cannot shoot it: neither is counted.
    if (index < 6) {
      try {
        const exposure = threatExposure(bot as any, threat.entity as any, t);
        if (exposure === 'sealed' || outOfSightOfAShooter(String(threat.entity.name ?? '').toLowerCase(), exposure, threat.distance)) return;
      } catch { /* unknown: counts */ }
    }
    open.push(threat);
  });
  const near = open.filter(threat => threat.distance <= ENGAGE_NEAR_M);
  const n4 = near.length, n8 = open.length;
  // 12/1 (the nether death, 11.6 to 1.1 health in 5.5 s with nothing struck): the caps are for enemies that take a fight. One that a single blow kills (a small magma cube or slime, its health read from
  // the entity) is left out of the two caps and weighed by the odds below like the rest; the count shown (n4, n8) stays the whole one. Health not read: it counts.
  const oneBlow = oneBlowHealth(bot, near[0] ?? open[0]);
  const heavy = (threats: MeleeThreat[]): number => threats.filter(({ entity }) => !(oneBlow > 0 && isOneBlow(bot, entity, oneBlow))).length;
  const counted = boss || n4 === 0 || heavy(near) > ENGAGE_MAX_NEAR || heavy(open) > ENGAGE_MAX_WIDE;
  const losing = counted ? '' : losingFight(bot, near);
  const why = boss ? `${boss} が近い` : n4 === 0 ? '4m内に敵が居ない' : heavy(near) > ENGAGE_MAX_NEAR ? `4m内の敵が${n4}体（${ENGAGE_MAX_NEAR}体まで${n4 > heavy(near) ? '。一打ちで倒せる小さい敵は数えない' : ''}）` : heavy(open) > ENGAGE_MAX_WIDE ? `8m内の敵が${n8}体（${ENGAGE_MAX_WIDE}体まで）` : losing;
  return { near, n4, n8, inRule: why === '', why, ...(losing && why === losing ? { losing } : {}) };
}

/** The damage of the blow the body swings at the nearest enemy (the same weapon the odds use), or 0 when it carries none. */
function oneBlowHealth(bot: FloorBody, nearest: MeleeThreat | undefined): number {
  try {
    const items = bot.inventory?.items() ?? [];
    const best = bestMeleeWeapon(items);
    if (!best) return 0;
    const weapon = nearest ? sweepFreeWeapon(bot, best, items, nearest.entity) ?? best : best;
    return blowOf(weapon.name).damage;
  } catch { return 0; }
}
/** Whether one blow of this damage kills the enemy (its health is read: a creature whose health is not known is not taken for one). */
function isOneBlow(bot: FloorBody, entity: FloorEntity, damage: number): boolean {
  try { const health = entityHealth(bot as never, entity as never); return typeof health === 'number' && health > 0 && health <= damage; } catch { return false; }
}

/**
 * 11/30: the count rule says a fight may be taken on; this says whether it can be won (combat/fightOdds: the seconds to kill them all against the damage they deal meanwhile, from their
 * health, the weapon, the armour, the difficulty and the body's health). The words of why not, or '' when it can (or when the enemies cannot be read).
 */
export function losingFight(bot: FloorBody, enemies: MeleeThreat[], bareHandsToo = false): string {
  try {
    const items = bot.inventory?.items() ?? [];
    const best = bestMeleeWeapon(items);
    // No weapon carried: the rule's other answer (nothing to strike with) stands; the odds are for a body with a weapon (a pickup's walk asks with bare hands too).
    if (!best && !bareHandsToo) return '';
    // F4: the weapon that is really swung (an axe in the Nether, or where a calm creature stands near the nearest enemy), with its own wait, not the best sword.
    const weapon = best && enemies.length ? sweepFreeWeapon(bot, best, items, enemies[0].entity) ?? best : best;
    const odds = fightOdds({ health: bot.health ?? 20, armourPoints: armourWorn(bot as never).points, weapon: weapon?.name, difficulty: (bot as { game?: { difficulty?: string | number } }).game?.difficulty,
      enemies: enemies.map(({ entity }) => ({ name: String(entity.name ?? '').toLowerCase(), health: entityHealth(bot as never, entity as never) })) });
    if (odds.winnable) return '';
    return `勝てない見込み（全部倒すのに約${Math.round(odds.killSeconds)}秒かかり、その間に約${Math.round(odds.expectedLoss)}の体力を失う。今の体力は${Math.round(bot.health ?? 20)}）`;
  } catch { return ''; }
}

/** How a creeper is fought: with the shield up for its blast, by a blow and away (the retreat takes the body when it swells), or not at all (low health, no shield). */
function creeperStance(bot: FloorBody, entity: FloorEntity): 'shield' | 'away' | 'no' {
  if (hasMeleeShield(bot)) return 'shield';
  return (bot.health ?? 20) > FLEE_HEALTH && !creeperLit(entity) ? 'away' : 'no';
}

/** The hand the rule asks for: a blow at the nearest enemy in reach (a creeper last), or a short safe step toward one just out of reach; null with why when none. */
export function engageChoice(bot: FloorBody, read: EngageRead, recheck?: () => EngageRead): { hand: Extract<MeleeHand, { kind: 'engage' }> | null; why: string } {
  const weapon = bestMeleeWeapon(bot.inventory?.items() ?? []);
  if (!weapon) return { hand: null, why: '打つ武器（剣・斧・道具）を持っていない' };
  const isCreeper = (entity: FloorEntity) => String(entity.name ?? '').toLowerCase() === 'creeper';
  const eligible = read.near.filter(({ entity }) => !isCreeper(entity) || creeperStance(bot, entity) !== 'no')
    .sort((a, b) => Number(isCreeper(a.entity)) - Number(isCreeper(b.entity)) || a.distance - b.distance);
  if (!eligible.length) return { hand: null, why: 'クリーパーだけで、盾が無く体力も低い（打たない）' };
  let pick = eligible.find(({ entity }) => { try { return inReachOfBlow(bot, entity); } catch { return false; } });
  const reached = !!pick;
  if (!pick) {
    // A creeper is never walked up to (it swells inside its own reach, and a step toward it only brings the fuse): it is struck when it is in reach
    // and left to come otherwise (the floor steps back from it when it is lit).
    pick = eligible.find(({ entity }) => !isCreeper(entity));
    if (!pick) return { hand: null, why: 'クリーパーは届くまで近づかない（来るのを待つ）' };
    const at = bot.entity?.position;
    if (!at || !fleeHeadingSafe(bot, at, Math.atan2(at.x - pick.entity.position.x, at.z - pick.entity.position.z))) return { hand: null, why: '届かず、近づく道も安全でない' };
  }
  const creeper = isCreeper(pick.entity) ? creeperStance(bot, pick.entity) : undefined;
  return { hand: { kind: 'engage', target: pick.entity, weapon, reached, ...(creeper && creeper !== 'no' ? { creeper } : {}), ...(recheck ? { recheck } : {}),
    detail: `${weapon.name} で${reached ? '先に打つ' : '近づいて打つ'}${creeper === 'shield' ? '（盾を構えて起爆に備える）' : creeper === 'away' ? '（一打ちして離れる）' : ''}` }, why: '' };
}

/**
 * The rule's hand, run as a safety lease's work: blows at the nearest enemy in reach (the weapon's own wait between), a step toward one just out
 * of reach (never over an unsafe heading, at most ENGAGE_APPROACH_MS), the shield up first when one is carried. It ends when its enemy is gone, no
 * one is within reach, the rule no longer holds (the body's other reflexes decide then), or ENGAGE_HAND_MS is over; the next tick starts the next.
 * A creeper: with a shield, the shield stays up through its fuse (the floor's step back from a lit creeper is held off while it is); without,
 * one blow and the hand ends as soon as it swells, so that the floor's retreat runs it to a safe distance and the rule re-engages when it returns.
 */
async function runEngage(bot: FloorBody, port: FloorBody, hand: Extract<MeleeHand, { kind: 'engage' }>): Promise<{ success: boolean; result: string }> {
  const motor = port as any, raw = bot as any, weapon = sweepFreeWeapon(bot, hand.weapon, bot.inventory?.items() ?? [], hand.target);
  // The weapon the next blow is struck with, and so whose wait it is (a swap starts the wait again inside the blow).
  const nextBlowWeapon = (live: FloorEntity | undefined): string => (live ? strikeWeaponFor(bot, hand.weapon, live, bot).name : String(bot.heldItem?.name ?? weapon.name));
  if (bot.heldItem?.name !== weapon.name) {
    try { await motor.equip(weapon, 'hand'); noteSwap(bot); } catch (error) { rethrowIfTaken(error); }
  }
  let target = hand.target;
  const liveOf = (entity: FloorEntity) => Object.values(bot.entities ?? {}).find(other => other === entity || (other?.id !== undefined && other.id === entity.id));
  const nameOf = (entity: FloorEntity) => String(entity.name ?? '').toLowerCase();
  let swung = 0, landed = 0, kills = 0, stopped = '', shielded = false, approachMs = 0;
  const struck = new Set<number>();
  const onHurt = (entity: any) => { if (entity?.id !== undefined && entity.id === target.id) landed++; };
  const onDead = (entity: any) => { if (entity?.id !== undefined && struck.has(entity.id)) kills++; };
  raw.on?.('entityHurt', onHurt); raw.on?.('entityDead', onDead);
  // The hand's own engagement counts as the body's, not the planner's (`accept`): the rule's recheck must still see more of the same kind to switch to.
  const endGuard = beginEngagement(bot, [String(target.name ?? '')], { accept: true });
  delegateShield(bot, true);
  let creeperHeld = false, ownsDuel = false;
  const until = Date.now() + ENGAGE_HAND_MS;
  let lastRead = Date.now();
  try {
    // A creeper met by a blow and away has no shield up (it would only stand in the blast); anything else is met behind the shield when one is carried.
    if (!(hand.creeper === 'away') && hasMeleeShield(bot)) {
      shielded = await raiseMeleeShield(bot, port, target);
      if (hand.creeper === 'shield') {
        if (shielded) { creeperHeld = true; if (raw.creeperDuel !== true) { raw.creeperDuel = true; ownsDuel = true; } }
        else if ((bot.health ?? 20) <= FLEE_HEALTH) stopped = '盾を構えられず、体力が低いのでクリーパーは打たない';
      }
    }
    while (!stopped && Date.now() < until && !actionSignal(motor)?.aborted && (bot.health ?? 0) > 0) {
      let live = liveOf(target);
      const read = hand.recheck && Date.now() - lastRead >= ENGAGE_RECHECK_MS ? (lastRead = Date.now(), hand.recheck()) : null;
      if (read && !read.inRule) { stopped = `規則の外になった（${read.why}）`; break; }
      if (!live) {
        // The enemy fell or left: another one in reach continues the hand, else it ends (the next tick looks again).
        const next = read ?? hand.recheck?.() ?? null;
        const again = next ? engageChoice(bot, next) : null;
        if (again?.hand && again.hand.target !== target) { target = again.hand.target; live = liveOf(target); }
        if (!live) { if (!swung) stopped = '相手が見えなくなった'; break; }
      }
      const creeper = nameOf(live) === 'creeper';
      if (creeper && !creeperHeld && creeperLit(live)) { stopped = '点火したので離れる（床の反射に渡す）'; break; }
      if (creeperHeld) {
        // The shield is what the hand stands behind: when it is down (an axe disabled it, another hand lowered it, it is gone) or a second creeper is lit,
        // the floor's step back from a lit creeper takes over at once.
        if (bot.inventory?.slots?.[shieldSlot(bot)]?.name !== 'shield' || bot.usingHeldItem === false) { stopped = '盾が下りた。床の反射に渡す'; break; }
        const at = bot.entity?.position;
        if (at && others(bot).some(other => other !== live && other.id !== live!.id && nameOf(other) === 'creeper' && creeperLit(other) && other.position.distanceTo(at) <= CREEPER_REACH + 1)) { stopped = '別のクリーパーが点火した。床の反射に渡す'; break; }
      }
      let reachable = false;
      try { reachable = inReachOfBlow(bot, live); } catch { reachable = false; }
      if (!reachable) {
        const next = read ?? hand.recheck?.() ?? null;
        const again = next ? engageChoice(bot, next) : null;
        if (again?.hand && again.hand.target !== target) {
          let inReach = false;
          try { inReach = inReachOfBlow(bot, again.hand.target); } catch { inReach = false; }
          if (inReach) { target = again.hand.target; continue; }
        }
        const at = bot.entity?.position;
        if (!at || approachMs >= ENGAGE_APPROACH_MS || live.position.distanceTo(at) > ENGAGE_NEAR_M + 0.5) { stopped = '届かない'; hand.unreached = !swung; break; }
        if (!fleeHeadingSafe(bot, at, Math.atan2(at.x - live.position.x, at.z - live.position.z))) { stopped = '近づく道が安全でない'; hand.unreached = !swung; break; }
        try {
          await motor.lookAt?.(live.position.offset(0, (live.height ?? 1.8) * 0.6, 0), true);
          motor.setControlState('forward', true); motor.setControlState('sprint', false);
        } catch (error) { rethrowIfTaken(error); }
        const before = Date.now();
        await abortableDelay(motor, 100);
        approachMs += Date.now() - before;
        continue;
      }
      try { releaseKeys(motor); } catch { /* a stronger owner holds the keys */ }
      const readyUntil = Math.min(Date.now() + 1_000, blowReadyAt(bot, nextBlowWeapon(liveOf(target))));
      while (Date.now() < readyUntil && !actionSignal(motor)?.aborted) await abortableDelay(motor, Math.min(50, readyUntil - Date.now()));
      if (actionSignal(motor)?.aborted) { stopped = '止められた'; break; }
      live = liveOf(target);
      if (!live || !bot.entity) continue;
      try { reachable = inReachOfBlow(bot, live); } catch { reachable = false; }
      if (!reachable) continue;
      try { await motor.lookAt?.(live.position.offset(0, (live.height ?? 1.8) * 0.6, 0), true); } catch (error) { rethrowIfTaken(error); }
      await strikeNoSweep(bot, motor, hand.weapon, live); swung++;
      if (live.id !== undefined) struck.add(live.id);
      await abortableDelay(motor, 120);
      if (actionSignal(motor)?.aborted) { stopped = '止められた'; break; }
      // Hit and away: a creeper that swells after the blow is left to the floor's retreat (no shield means no standing in the blast).
      const after = liveOf(target);
      if (after && nameOf(after) === 'creeper' && !creeperHeld && creeperLit(after)) { stopped = '打ったら点火した。離れる（床の反射に渡す）'; break; }
    }
  } finally {
    try { releaseKeys(motor); } catch { /* a stronger owner holds the keys */ }
    if (ownsDuel) raw.creeperDuel = false;
    delegateShield(bot, false); endGuard();
    raw.removeListener?.('entityHurt', onHurt); raw.removeListener?.('entityDead', onDead);
  }
  if (!swung) return { success: false, result: `打てなかった: ${stopped || '届かない'}` };
  const left = liveOf(target);
  let health: number | null = null;
  try { health = left ? entityHealth(bot as never, left as never) : null; } catch { health = null; }
  return { success: true, result: `先に打った ${swung} 回（${weapon.name}${shielded ? '・盾' : ''}）・当たった ${Math.min(landed, swung)}${health !== null ? `・${target.name} の残り体力 ${health}` : ''}${kills ? `（${kills} 体倒した）` : ''}${stopped ? `（${stopped}）` : ''}` };
}

export function installFloorReflexes(bot: FloorBody, config: FloorConfig = floorConfig(), options: { fleeTickMs?: number; now?: () => number } = {}): void {
  if (bot.floorReflexes) return;
  const now = options.now ?? Date.now;
  const state: FloorState = bot.floorReflexes = { retreat: { engaged: false, ticks: 0, cooldown: 0, engagements: 0 }, busy: null, retryAt: 0,
    engagements: { eat: 0, armor: 0, flee: 0 }, fleeStarts: [], clock: now };
  const ledger = ensureReflexLedger(bot as any);
  /** A cloud (one that is out) lies on the body now, in the End (the dragon's breath: the cover has nothing to cut there, and the dragon reflex is the one that acts). */
  const cloudOnBody = (): boolean => {
    const feet = bot.entity?.position;
    if (!feet) return false;
    try { return lyingCloudZones(bot).some(zone => cloudReaches(zone.centre, zone.radius, feet, 0.5)); } catch { return false; }
  };
  /**
   * Endra 19: a cloud's harm is named by the server as the dragon's (cause) through the cloud (direct), which reads as a projectile with a shooter, so that the cover took the cloud for shots
   * ("撃たれた" three times in 8 s) and cut the run out of it. A hit through an area_effect_cloud, or one by the dragon while a cloud lies on the body, is the cloud's harm, not a shot.
   */
  const cloudHit = (packet: { sourceDirectId?: number }, shooter: number): boolean => {
    const direct = Number(packet?.sourceDirectId ?? 0);
    if (direct > 0 && String(bot.entities?.[direct - 1]?.name ?? '').toLowerCase() === 'area_effect_cloud') return true;
    return String(bot.entities?.[shooter]?.name ?? '').toLowerCase() === 'ender_dragon' && cloudOnBody();
  };
  // r10: what the server says hit the body. A projectile with a shooter behind it (the cause and the direct entity differ) is a shot: the
  // cover starts on the second in SHOT_WINDOW_MS. Every named hit is kept, so that a fall in health nothing named is told from these.
  try {
    bot._client?.on?.('damage_event', (packet: { entityId?: number; sourceCauseId?: number; sourceDirectId?: number }) => {
      if (!bot.entity || packet?.entityId !== bot.entity.id) return;
      const at = now(), keepFor = 2 * SHOT_WINDOW_MS;
      state.damageAt = [...(state.damageAt ?? []).filter(when => at - when <= keepFor), at];
      // Who it was, by the cause entity (the ids the server names are the game's plus one): a neutral kind that struck is hostile for HIT_BY_MS.
      const cause = Number(packet?.sourceCauseId ?? 0);
      if (cause > 0) {
        const id = cause - 1, struck = bot.entities?.[id];
        state.hitBy = [...(state.hitBy ?? []).filter(hit => at - hit.at <= HIT_BY_MS), { id, name: String(struck?.name ?? '').toLowerCase(), at }];
      }
      const shooter = projectileShooter(packet);
      if (shooter !== null && !cloudHit(packet, shooter)) state.shots = [...(state.shots ?? []).filter(shot => at - shot.at <= keepFor), { at, shooter }];
    });
  } catch { /* the packet is a help */ }
  // Said to the mind (ledger -> state.world.reflexes) when the allowance runs out or a latch closes; the facts say what is held.
  const budget = config.budget ? state.budget = new FloorBudget(now, detail => {
    log.warn(`🚦 ${detail}`);
    ledger.note('budget', detail);
  }) : null;
  type Work = () => Promise<{ success: boolean; result: string }>;
  const take = (capability: string, priority: number, timeoutMs: number, work: Work, preserveIdleMeleeShield = false) => {
    preemptLowerPriorityActions(bot, priority, capability);
    return executeAction(bot as any, capability, timeoutMs, work as any,
      { priority, safetyLease: true, waitForQuiescence: false, legacyExecutingSkill: true, ...(preserveIdleMeleeShield ? { preserveIdleMeleeShield: true } : {}) });
  };
  /** `take`, with the ledger told when it began and how it ended (done, cut off by a stronger reflex, or failed). */
  const takeNoted = (kind: ReflexKind, detail: string, capability: string, priority: number, timeoutMs: number, work: Work, metered?: BudgetKind, detailMax?: number) => {
    const handle = ledger.begin(kind, detail, detailMax), startedAt = now();
    // 11/30 fix 8: a meal that failed says why in its ledger line (4th and 7th runs: failed after ~1.1 s and the line gave no reason). A report only; nothing else changes.
    const because = (why: unknown) => { if (kind === 'eat') handle.detail = `${detail}（できなかった: ${String(why ?? '理由なし').replace(/\s+/gu, ' ').slice(0, 70)}）`.slice(0, 130); };
    return take(capability, priority, timeoutMs, work).then(result => {
      const outcome = result?.success ? 'done' : result?.failureType === 'interrupted' ? 'cut' : 'failed';
      if (outcome === 'failed') because((result as { result?: unknown; failureType?: unknown } | undefined)?.result ?? (result as { failureType?: unknown } | undefined)?.failureType);
      ledger.end(handle, outcome); if (metered) budget?.end(metered, startedAt, outcome);
      return result;
    }, error => { because((error as Error)?.message ?? error); ledger.end(handle, 'failed'); if (metered) budget?.end(metered, startedAt, 'failed'); throw error; });
  };
  /** The retry after a failed meal or armour change: the budget's backoff, or (budget denied) the fixed three seconds as before. */
  const failed = () => { if (!budget) state.retryAt = Date.now() + RETRY_AFTER_MS; };
  // The budget's say on an arrow step-aside. In the default mode it also does not cut the API's escape or shelter command (a lit creeper's
  // retreat is never asked about: that is a second from an explosion, as in production).
  // A lit creeper is stepped back from whatever runs, except flee-from's straight run away (`fleeStraightRun`, set on the body while
  // it lasts): a one-second step cut that off and handed the body back standing (run 17: interrupted, then caught at 3 m). The route
  // search after the run is still cut: stuck there, the step back is the last thing between the body and the blast.
  // An arrow's step aside does not cut a fight of the planner's choosing against archers either (engagement with a kind that shoots,
  // or with whatever is hostile: attack-*, combat, shoot-bow; not an act's mere `accept`, 11/10): the fight moves the body itself, and a step that ends
  // the command hands the body back standing in the archer's line while the next decision is made. A fight with a zombie is still
  // stepped out of for a skeleton's arrow (a kind not taken on is an emergency as before). The low-health flee and a lit creeper
  // still come first.
  const baseAllow = config.wideThreats || budget
    ? (kind: 'creeper' | 'arrow') => kind === 'creeper' ? !(config.wideThreats && (bot as { fleeStraightRun?: boolean }).fleeStraightRun === true)
      : ((!config.wideThreats || (!escapeRunning(bot) && !engagedWithAny(bot, ARCHERS, { exceptAccepted: true }))) && (!budget || budget.allow('arrow', bot.health ?? 20)))
    : undefined;
  // A creeper fought on purpose (attack-continuously creeper, in iron with a sword: utils/creeperDuel) steps back from its own fuse; the
  // floor's step back would end the fight a second after it began (run 24: the planner's order was cut three times by a creeper 13 m off).
  const retreatAllow = (kind: 'creeper' | 'arrow') => (kind === 'creeper' && (bot as { creeperDuel?: boolean }).creeperDuel === true) ? false : (baseAllow ? baseAllow(kind) : true);
  /**
   * The last stand (`lastStandChoice`): one minimal hand, told in the ledger so that the act running stops as a reflex. Once in
   * LAST_STAND_GAP_MS, never over another safety lease or one of the API's escapes. False when nothing was started.
   */
  const lastStand = (cause: 'low-health' | 'creeper'): boolean => {
    // r6 (run 29): the planner's act is laying blocks (place, pillarUp): the low-health stand does not cut it. Three hands that closed the
    // shaft over the head were cut by steps down; the facts are read again when the hand is over (the next refused flee).
    if (cause === 'low-health' && layingNow(bot)) return false;
    let stand: LastStand | null = null;
    try {
      stand = !hasActiveSafetyLease(bot) && !escapeRunning(bot) && (bot.health ?? 20) > 0 && now() - (state.lastStandAt ?? -Infinity) >= LAST_STAND_GAP_MS
        ? lastStandChoice(bot, recentEscapeDigs(state, now()) >= ESCAPE_DIGS_MAX ? 'dig' : state.lastStandFailed, cause) : null;
    } catch { stand = null; }
    if (!stand) return false;
    const chosen = stand;
    state.lastStandAt = now(); state.busy = 'flee';
    if (chosen.kind === 'dig') (state.escapeDigs ??= []).push(now());
    if (chosen.kind === 'hit' && typeof chosen.target?.id === 'number') state.handTarget = { capability: 'floor-last-stand', target: chosen.target.id, at: now() };
    log.warn(`🧱 ${cause === 'creeper' ? '点火したクリーパーから' : '低体力で'}逃げ道なし、最後の手: ${chosen.kind}`);
    void takeNoted(cause === 'creeper' ? 'retreat' : 'flee', chosen.detail, 'floor-last-stand', cause === 'creeper' ? FLOOR_RETREAT_PRIORITY : FLOOR_FLEE_PRIORITY,
      LAST_STAND_TIMEOUT_MS[chosen.kind], () => runLastStand(bot, createMotorPort(bot), chosen), undefined, LAST_STAND_DETAIL_MAX)
      .then(result => { state.lastStandFailed = result?.success ? undefined : chosen.kind; }, () => { state.lastStandFailed = chosen.kind; })
      .catch(() => undefined).finally(() => { state.busy = null; });
    return true;
  };
  /**
   * r7, the cover (`coverChoice`): while the body burns (or, in an episode, keeps losing health) and a shooter in reach sees it, one hand that
   * cuts the line, told in the ledger with whether it is cut. Never over another safety lease, an escape, or the planner's blocks going in;
   * a kind the planner fights by choice (attack, fight; an act's mere `accept` does not leave one out) is left out while health is above the flee's. True when a hand was started.
   */
  const coverTick = (): boolean => {
    if (!config.flee) return false;
    const t = now(), health = bot.health ?? 20;
    if (health <= 0) return false;
    // A cloud on the body is the dragon reflex's (the walk out, or the rise): the cover does not take the body from it.
    if (cloudOnBody()) return false;
    let burning = false;
    try { burning = isBurning(bot as never); } catch { burning = false; }
    const falling = t - (state.healthSeen?.fellAt ?? -Infinity) <= COVER_FALL_MS;
    const episode = state.cover && t - state.cover.lastEnd <= COVER_EPISODE_MS ? state.cover : undefined;
    if (!episode) state.cover = undefined;
    // r10: shot at from afar (twice in SHOT_WINDOW_MS) also starts it, whether the body burns or not.
    const mayBeShot = !!state.shots?.length || !!state.falls?.length;
    if (!burning && !(episode && falling) && !mayBeShot) return false;
    if (t < (state.coverNextAt ?? 0)) return false;
    if (hasActiveSafetyLease(bot) || escapeRunning(bot) || bot.lavaReflex?.engaged === true || bot.breathingReflex?.engaged === true) return false;
    if (layingNow(bot)) return false;
    const body = bot.entity; if (!body) return false;
    // run62 #9: 頭の戦いの間も cover は動く。外すのは、頭が戦うと選んだ種類の射手だけ（体力が逃走の境より上か、戦いの印がある間：ブレイズ狩りの退きは fight の手が持つ）。
    const fought = (name: string) => headFightsKind(bot, name) || ((health > FLEE_HEALTH || isHeadCombatActive(bot)) && engagedWithAny(bot, [name], { exceptAccepted: true }));
    let shot: { hits: number; shooters: CoverShooter[]; biggest: number } | null = null;
    if (mayBeShot) {
      try {
        const found = recentShots(bot, state, body.position, t, fought);
        // run62 #11: 1 発で動く時（防具が薄く盾が無い、または 1 発が重い）。
        const needed = found.biggest >= BIG_HIT - 1e-6 || weaklyArmoured(bot) ? 1 : SHOT_HITS;
        if (found.hits >= needed && found.shooters.length) shot = found;
      } catch { shot = null; }
    }
    if (!burning && !(episode && falling) && !shot) return false;
    state.coverNextAt = t + COVER_GAP_MS;
    let shooters: CoverShooter[] = [], seeing: CoverShooter[] = [];
    try {
      shooters = shootersInReach(bot, body.position, fought);
      if (shot) for (const extra of shot.shooters) if (!shooters.some(known => known.entity === extra.entity)) shooters.push(extra);
      shooters.sort((a, b) => a.distance - b.distance);
      seeing = shootersSeeing(bot, shooters, body.position);
    } catch { return false; }
    if (!seeing.length) return false;
    // B2 (run 8): one skeleton the body may close in on (closeInAdvised: a sword, iron or a shield, the only shooter, health 10 or more), not burning, not in water: one block on its
    // line and a short wait behind it, once, then the body is the planner's (its fight closes in); the cover takes no hand for that skeleton meanwhile. A second time, the cover as before.
    let ambush: CoverAmbush | undefined;
    let ambushCover: Cover | null = null;
    const lone = seeing.length === 1 && isSkeletonKind(seeing[0].entity.name) && typeof seeing[0].entity.id === 'number' ? seeing[0].entity : null;
    if (lone) {
      const id = lone.id as number;
      if (state.coverYield && state.coverYield.id === id && t < state.coverYield.until) return false;
      const ambushed = state.coverAmbushed?.get(id);
      let wet = false;
      try { wet = (body as { isInWater?: boolean }).isInWater === true || holdsWater((bot as unknown as TerrainBody).blockAt?.(body.position.floored()) as never); } catch { wet = false; }
      if (!burning && !wet && (ambushed === undefined || t - ambushed > AMBUSH_AGAIN_MS) && closeInAdvised(bot)) {
        let open = true;
        try { open = threatExposure(bot as any, lone as any, t) !== 'sealed'; } catch { open = true; }
        if (open) {
          try { ambushCover = ambushLine(bot, seeing, new Set(episode?.lineFailed ?? [])); } catch { ambushCover = null; }
          if (ambushCover) ambush = { id, ms: AMBUSH_WAIT_MS };
        }
      }
    }
    let choice: ReturnType<typeof coverChoice>;
    // S2: a failed descent or a primitive refusal is not repeated this episode; a pre-dig centring miss alone is retryable within the same cap.
    const digRefused = episode?.digRefused === true;
    const noDig = episode?.digFailed === true || digRefused;
    try {
      const steps = episode?.steps ?? 0;
      choice = ambushCover ? { cover: ambushCover, why: '' } : coverChoice(bot, shooters, Math.max(episode?.digs ?? 0, recentEscapeDigs(state, t)),
        { ...(coverWantsLine({ shot: !!shot, noDig, steps }) ? { line: true, lines: episode?.lines ?? 0 } : {}), burning, noDig, digRefused, steps, noSeal: episode?.sealFailed === true, lineFailed: episode?.lineFailed, avoid: new Set(episode?.failedCells ?? []) });
    } catch { return false; }
    const lead = burning ? '燃えて射手から見えている:' : shot ? `${shooterWords(body.position, seeing)} に${SHOT_WINDOW_MS / 1000}秒で${shot.hits}回撃たれた:` : '体力が減り続け射手から見えている:';
    if (!choice.cover) {
      if (t - (state.coverNotedAt ?? -Infinity) >= COVER_NOTE_GAP_MS) {
        state.coverNotedAt = t;
        try { ledger.end(Object.assign(ledger.begin('cover_none', '', COVER_DETAIL_MAX), { detail: `${lead} 動ける手が無い（${choice.why}）。見えている: ${shooterWords(body.position, seeing)}`.slice(0, COVER_DETAIL_MAX) }), 'failed'); } catch { /* a report */ }
      }
      return false;
    }
    const cover = choice.cover;
    const shotShooters: CoverShooter[] = shot ? shot.shooters : [];
    const run = state.cover = episode ?? { since: t, digs: 0, lastEnd: t };
    if (cover.kind === 'dig') { run.digs++; (state.escapeDigs ??= []).push(t); }
    if (cover.kind === 'line') run.lines = (run.lines ?? 0) + 1;
    if (cover.kind === 'step') run.steps = (run.steps ?? 0) + 1;
    state.busy = 'flee';
    log.warn(`🔥 ${lead} ${cover.kind}（${shooterWords(body.position, seeing)}）`);
    const handle = ledger.begin('cover', `${lead} ${cover.detail}`, COVER_DETAIL_MAX);
    if (ambush) (state.coverAmbushed ??= new Map()).set(ambush.id, t);
    if (state.coverAmbushed && state.coverAmbushed.size > 32) for (const [id, at] of state.coverAmbushed) if (t - at > AMBUSH_AGAIN_MS) state.coverAmbushed.delete(id);
    void take('floor-cover', FLOOR_FLEE_PRIORITY, coverTimeout(cover) + (ambush ? ambush.ms : 0) + 500,
      () => runCover(bot, createMotorPort(bot), cover, coverTimeout(cover), options.fleeTickMs, ambush))
      .then(result => {
        if ((result as CoverResult | undefined)?.dig === 'did_not_drop') run.digFailed = true;
        if ((result as CoverResult | undefined)?.dig === 'failed') run.digRefused = true;
        if (cover.kind === 'seal' && !(result as { success?: boolean } | undefined)?.success) run.sealFailed = true;
        if (cover.kind === 'line' && !(result as { success?: boolean } | undefined)?.success && (result as { failureType?: string } | undefined)?.failureType !== 'interrupted') {
          (run.lineFailed ??= []).push(`${cover.cell.x},${cover.cell.y},${cover.cell.z}`);
        }
        if (cover.kind === 'seal' && !(result as { success?: boolean } | undefined)?.success) {
          for (const cell of cover.cells ?? [cover.cell]) (run.failedCells ??= []).push(`${cell.x},${cell.y},${cell.z}`);
        }
        // What it did, and whether the line is cut now (read after the hand: the shooters move too).
        const after = bot.entity?.position;
        let still: CoverShooter[] = [];
        try {
          if (after) {
            const known = shootersInReach(bot, after, fought);
            for (const extra of shotShooters) if (extra.entity.position && !known.some(other => other.entity === extra.entity)) known.push({ entity: extra.entity, distance: extra.entity.position.distanceTo(after) });
            still = shootersSeeing(bot, known, after);
          }
        } catch { still = []; }
        const done = !!(result as { success?: boolean } | undefined)?.success;
        const failed = done ? '' : `（できなかった: ${String((result as { result?: string } | undefined)?.result ?? '').slice(0, 50)}）`;
        const waited = ambush ? /陰で待った: ([^。]+)/u.exec(String((result as { result?: string } | undefined)?.result ?? ''))?.[1] : undefined;
        handle.detail = `${lead} ${cover.detail}${failed}${waited ? `。待った: ${waited}` : ''}。${still.length ? `まだ見えている: ${shooterWords(after!, still)}` : '射線が切れた'} 体力${Math.round((bot.health ?? 0) * 10) / 10}`.slice(0, COVER_DETAIL_MAX);
        // run62 #17: 切れた射線を、低体力の逃走がすぐ開け直さない（fleeStart の COVER_HOLD_MS）。
        if (after && !still.length) state.coverCutAt = now();
        ledger.end(handle, done ? 'done' : (result as { failureType?: string } | undefined)?.failureType === 'interrupted' ? 'cut' : 'failed');
      }, () => { ledger.end(handle, 'failed'); })
      .catch(() => undefined)
      .finally(() => {
        state.busy = null;
        run.lastEnd = now();
        // B2: the body is the planner's for that skeleton for an episode's length (its fight closes in; the shield meets the draws).
        if (ambush) state.coverYield = { id: ambush.id, until: now() + COVER_EPISODE_MS };
        // Still burning or losing health and still seen: the next hand at once (no gap); else the usual look.
        state.coverNextAt = now();
      });
    return true;
  };
  /**
   * r8, the melee hand (`meleeChoice`): a melee enemy near and the body at the rim of a drop (or hurt just now on a floor): one minimal hand,
   * told in the ledger with the footing and how near the enemy is now. Never over another safety lease, an escape, or the planner's blocks going
   * in. True when a hand was started.
   */
  const meleeTick = (): boolean => {
    if (!config.flee) return false;
    const t = now(), health = bot.health ?? 20;
    if (health <= 0) return false;
    if (t < (state.meleeNextAt ?? 0)) return false;
    if (hasActiveSafetyLease(bot) || escapeRunning(bot) || bot.lavaReflex?.engaged === true || bot.breathingReflex?.engaged === true) return false;
    if (layingNow(bot)) return false;
    state.meleeNextAt = t + MELEE_GAP_MS;
    const body = bot.entity; if (!body) return false;
    // The cheap looks first: an enemy within reach of a blow, then a rim or a hurt just now on a floor (the enemies' exposure is read after).
    // On the hunt's walk to a group nothing fights the endermen: an angry one (isThreat) that comes near is the rim's, as any other enemy (huntWalking).
    // 11/30 fix 8: the blow back leaves a kind to the head only while a hand of it runs (not its 20 s grace), and past the hand's own `engageFor` when that kind has struck the body lately
    // (`strikeLeftToHead`); `letThrough` is what was let through only so, for which no step or wall is made below (end1109p02), only the blow.
    const letThrough = new Set<string>();
    const fought = (name: string) => !(name === 'enderman' && isHuntWalking(bot))
      && strikeLeftToHead(bot, name, health, t, letThrough);
    let candidates: MeleeThreat[] = [];
    try { candidates = meleeCandidatesInRange(bot, MELEE_BARRIER_PREP_RANGE, fought); } catch { return false; }
    if (!candidates.length) return false;
    // r9: hurt just now, or still near after a hand of this episode (chased): the body is on a floor with an enemy on it, whatever the health
    // (the choice says what to do at which; a hand-less low health is quiet and leaves the body to the flee).
    const beingHurt = t - (state.healthSeen?.fellAt ?? -Infinity) <= COVER_FALL_MS;
    const episode = state.melee && t - state.melee.lastEnd <= MELEE_EPISODE_MS ? state.melee : undefined;
    // A-6 (7): once the cap was told for this episode, no new reflex hand of any kind (a different kind of hand included) until the episode ends.
    if (episode && episode.cappedAt !== undefined) return false;
    const chased = !!episode && candidates[0].distance <= MELEE_CHASED_RANGE;
    // Only a heavy mob/group gets the extra barrier preparation distance. Ordinary single-enemy behavior remains within 4 m.
    const imminent = !!counterRefused(candidates);
    if (!beingHurt && !chased && !imminent) {
      try { const feetNow = feetCell(bot as never); if (!feetNow || footingAt(bodyReader(bot as never), feetNow).count === 0) return false; } catch { return false; }
    }
    let threats: MeleeThreat[] = [];
    try { threats = unsealedMeleeThreats(bot, candidates); } catch { return false; }
    if (!counterRefused(threats)) threats = threats.filter(threat => threat.distance <= MELEE_RANGE);
    if (!threats.length) return false;
    if (!episode) state.melee = undefined;
    const hands = episode?.hands ?? 0, hits = episode?.hits ?? 0;
    let choice: ReturnType<typeof meleeChoice>;
    // A blow back that went on without the body losing health since it started is still working (a raised shield gives no hurt for seconds).
    const holdingBack = !beingHurt && !!episode && episode.lastKind === 'hit' && episode.lastStart !== undefined
      && (state.healthSeen?.fellAt ?? -Infinity) < episode.lastStart;
    try { choice = meleeChoice(bot, threats, { hands, beingHit: beingHurt, holdingBack, chased }); } catch { return false; }
    if (choice.quiet) return false;
    // Outside 4 m, no fallback steps/pillar/hits and no hand-cap consumption if a two-high barrier cannot be built now.
    if (threats[0].distance > MELEE_RANGE && !(choice.hand?.kind === 'block' && choice.hand.target && (choice.hand.upper || choice.hand.cells?.length))) return false;
    const who = meleeWho(body.position, threats);
    const told = (text: string) => {
      if (t - (state.meleeNotedAt ?? -Infinity) < MELEE_NOTE_GAP_MS) return;
      state.meleeNotedAt = t;
      const footing = footingWords(choice.footing);
      try { ledger.end(Object.assign(ledger.begin('melee_none', '', MELEE_DETAIL_MAX), { detail: `${who}: ${text}${footing ? `。足元の床: ${footing}` : ''}`.slice(0, MELEE_DETAIL_MAX) }), 'failed'); } catch { /* a report */ }
    };
    const striking = choice.hand?.kind === 'hit';
    if (striking ? hits >= MELEE_MAX_HITS : hands >= MELEE_MAX_HANDS) {
      told(striking ? `この間に打ち返しを${hits}手続けたがまだ近い。これ以上は反射でしない` : `この間に${hands}手を打ったがまだ近い。これ以上は反射でしない`);
      // Continue contracts (4): told once per episode as an urgent notice, and the move already chosen (a shield up, a step back under way) goes on
      // for BRIDGE_MS from this first notice. Nothing new is chosen; a second notice does not extend it.
      if (episode && episode.cappedAt === undefined) {
        episode.cappedAt = t;
        const shieldUp = (bot as { shieldBlock?: { up?: boolean } }).shieldBlock?.up === true;
        const stepping = episode.lastKind === 'step' && state.busy === 'flee';
        const hold = shieldUp ? 'shield' as const : stepping ? 'step_back' as const : null;
        const until = hold ? t + BRIDGE_MS : null;
        if (hold) state.bridge = { after: 'floor-melee', hold, ...(episode.target !== undefined ? { target: episode.target } : {}), since: t, until: until! };
        try {
          (bot as { emit?: (event: string, data: unknown) => unknown }).emit?.('minebotReflexCapped', { reflex: 'floor-melee', limit: striking ? 'melee_hits' : 'melee_hands',
            count: striking ? hits : hands, bridge: hold === 'shield' ? 'shield' : hold === 'step_back' ? 'step_back' : 'none', until: until === null ? null : new Date(until).toISOString() });
        } catch { /* a notice never changes what the reflex did */ }
      }
      return false;
    }
    if (!choice.hand) { told(`動ける手が無い（${choice.why}）`); return false; }
    const hand = choice.hand;
    // 11/30 fix 8: an enemy let through only because it is striking the body is answered by a blow, not by a step back or a wall (end1109p02: the reflex stepped off the rim and walled the angry one out).
    if (letThrough.size && hand.kind !== 'hit' && threats.every(threat => letThrough.has(String(threat.entity.name ?? '').toLowerCase()))) return false;
    const run = state.melee = episode ?? { since: t, hands: 0, lastEnd: t };
    if (hand.kind === 'hit') run.hits = (run.hits ?? 0) + 1; else run.hands++;
    // Continue contracts (4): the enemy this hand is after (the blow's own, else the nearest one), for a handover to an act for the same enemy.
    const handEnemy = hand.kind === 'hit' ? hand.target.id : threats[0]?.entity?.id;
    if (typeof handEnemy === 'number') { run.target = handEnemy; state.handTarget = { capability: 'floor-melee', target: handEnemy, at: t }; }
    run.lastKind = hand.kind;
    run.lastStart = t;
    state.busy = 'flee';
    log.warn(`🗡️ ${who}、${choice.footing.count ? '空所の縁' : beingHurt ? '打たれている' : imminent ? '危険な近接が届く前' : 'まだ追われている'}: ${hand.kind}`);
    const handle = ledger.begin('melee', `${who}: ${hand.detail}`, MELEE_DETAIL_MAX);
    void take('floor-melee', FLOOR_FLEE_PRIORITY, MELEE_TIMEOUT_MS[hand.kind] + 500, () => runMelee(bot, createMotorPort(bot), hand),
      hand.kind === 'shield' || (hand.kind === 'block' && !!hand.target && (!!hand.upper || !!hand.cells?.length)))
      .then(result => {
        const done = !!(result as { success?: boolean } | undefined)?.success;
        // A blow's own words are what it did (the blows, those that landed, what is left of the enemy); the others say the hand and what failed.
        const said = hand.kind === 'hit' ? String((result as { result?: string } | undefined)?.result ?? hand.detail) : hand.detail;
        const failed = done || hand.kind === 'hit' ? '' : `（できなかった: ${String((result as { result?: string } | undefined)?.result ?? '').slice(0, 50)}）`;
        // What the ground and the enemy are now (read after the hand: it moves too).
        let footing = '', nearest = '';
        try {
          const feetNow = feetCell(bot as never);
          if (feetNow) footing = footingWords(footingAt(bodyReader(bot as never), feetNow));
          const still = meleeThreatsNear(bot);
          nearest = still.length ? ` 今${still[0].distance.toFixed(1)}m` : ' 4m内に居ない';
        } catch { /* the line stands without it */ }
        handle.detail = `${who}: ${said}${failed}。足元の床: ${footing || '空所なし'}${nearest} 体力${Math.round((bot.health ?? 0) * 10) / 10}`.slice(0, MELEE_DETAIL_MAX);
        ledger.end(handle, done ? 'done' : (result as { failureType?: string } | undefined)?.failureType === 'interrupted' ? 'cut' : 'failed');
      }, () => { ledger.end(handle, 'failed'); })
      .catch(() => undefined)
      .finally(() => {
        state.busy = null;
        run.lastEnd = now();
        state.meleeNextAt = now();
      });
    return true;
  };
  /**
   * Owner decision 11/10, the engagement rule (`engageRead`): at most two enemies that are after the body within 4 m and at most four within 8 m:
   * the body strikes first (`runEngage`), before it is struck, at any health, whatever an act accepts. Over the planner's act (it is cut as a reflex)
   * and any lower lease; never over lava, breath, another safety lease, the API's own escape commands, the planner's blocks going in, or a fight
   * hand of the planner that is running. Outside the rule nothing is started here and the flee, the guarded melee hands and the last stand go on
   * as before. The decision is told in the ledger with the counts (n4, n8) so that the next run can check it. True when a hand was started.
   */
  const engageTick = (): boolean => {
    if (!config.flee) return false;
    const t = now(), health = bot.health ?? 20;
    if (health <= 0 || t < (state.engageNextAt ?? 0)) return false;
    if (hasActiveSafetyLease(bot) || escapeRunning(bot) || bot.lavaReflex?.engaged === true || bot.breathingReflex?.engaged === true) return false;
    if (layingNow(bot)) return false;
    if (isHeadCombatRunning(bot)) return false;
    const body = bot.entity; if (!body) return false;
    state.engageNextAt = t + ENGAGE_GAP_MS;
    let read: EngageRead;
    try { read = engageRead(bot, state, t); } catch { return false; }
    // Nothing within 4 m that is after the body: nothing to say, nothing to do (every physics tick comes here).
    if (!read.near.length) return false;
    const counts = `n4=${read.n4} n8=${read.n8}`;
    const who = meleeWho(body.position, read.near);
    // The ledger hears of a decision only when it matters to the planner: the fights (the hand's own entry), the flee (its entry carries the counts) and a
    // rule that did not hold for its counts above the flee's health. Other skips (a rim, no weapon, nothing reachable) are in the log.
    const told = (decision: 'flee' | 'skip', why: string, ledgered: boolean) => {
      if (t - (state.engageNotedAt ?? -Infinity) < ENGAGE_NOTE_GAP_MS) return;
      state.engageNotedAt = t;
      const text = `${who}: ${counts} decision=${decision}（${why}）`.slice(0, ENGAGE_DETAIL_MAX);
      log.info(`⚔️ 交戦則 ${text}`);
      if (ledgered) { try { ledger.end(Object.assign(ledger.begin('melee_none', '', ENGAGE_DETAIL_MAX), { detail: text }), 'failed'); } catch { /* a report */ } }
    };
    // Outside the rule the old logic decides: at the flee's health it runs (the flee's own entry carries the counts), above it the guarded hands (or nothing) as before.
    // L6: the line the flee itself starts at (it rose with the fall of health), not the fixed 8: at 9 to 12 the flee runs and the ledger must not say 'skip'.
    const fleeLine = fleeHealthLimit(bot);
    const outside = (why: string, byCounts = false) => told(health <= fleeLine ? 'flee' : 'skip', why, byCounts && health > fleeLine);
    if (!read.inRule && !read.losing) { outside(read.why, true); return false; }
    // At the rim of a drop a blow's knock (or a blow taken) puts the body over it: the rim hands (a step off it, a block between) come first, as before. Run 8 (E8, design-skeleton B3):
    // two skeletons 0.8 to 1.5 m off shot the body five times on a rim and nothing struck back. On a rim (not a bridge, a pillar or beside lava) an enemy already in reach is struck
    // when the push of its blow (from it toward the body, and 45° either side) has no drop; no step toward one is made there.
    let rim: Footing | null = null;
    try { const feetNow = feetCell(bot as never); const footing = feetNow ? footingAt(bodyReader(bot as never), feetNow) : null; if (footing && footing.count > 0) rim = footing; } catch { /* unknown footing: the rule goes on */ }
    if (rim && (rim.bridge || rim.pillar || rim.lava)) { outside('空所の縁に立っている（縁の手が先）'); return false; }
    // 11/30: the counts allow it but the fight cannot be won: no strike first; the guarded hands (a block between, a step, a pillar) decide, and the ledger says why. After the rim checks, which come first as before.
    // F5: it is only 'no strike' when the body can actually run (a heading the flee would take). With no way out the enemy is struck first, as before (the 11/29 hoglins did not let the body walk away).
    if (read.losing) {
      let canRun = false;
      // A refusal the flee made a moment ago (no safe way to run) is the same answer: no new look at the ground.
      if (t >= (state.fleeRefusedUntil ?? 0)) { try { canRun = fleeHeading(bot, read.near.map(({ entity }) => entity.position)) !== null; } catch { canRun = false; } }
      if (canRun) { outside(read.losing, true); return false; }
    }
    // A kind the planner is fighting by choice (a fight skill's engagement, not an act's accept) is left to that fight above the flee's health, as the melee hand does.
    const planned = (name: string) => strikeLeftToHead(bot, name, health, t);
    // An enemy a hand just failed to get at (across a gap, in a pit, on a wall) is left alone until it comes in reach or closer: no lease, no cut of the act for it.
    const futile = state.engageFutile;
    if (futile?.size) for (const [id, seen] of futile) if (t - seen.at > ENGAGE_FUTILE_MS) futile.delete(id);
    const stuck = (threat: MeleeThreat): boolean => {
      const seen = typeof threat.entity.id === 'number' ? futile?.get(threat.entity.id) : undefined;
      if (!seen) return false;
      let reach = false;
      try { reach = inReachOfBlow(bot, threat.entity); } catch { reach = false; }
      return !reach && threat.distance >= seen.distance - ENGAGE_FUTILE_CLOSER_M;
    };
    const mine = (view: EngageRead): EngageRead => ({ ...view, near: view.near.filter(threat => !planned(String(threat.entity.name ?? '').toLowerCase()) && !stuck(threat)) });
    const recheck = () => mine(engageRead(bot, state, now()));
    const open = mine(read);
    if (!open.near.length) return false;
    let choice: ReturnType<typeof engageChoice>;
    try { choice = engageChoice(bot, open, recheck); } catch { return false; }
    if (!choice.hand) { outside(choice.why); return false; }
    const hand = choice.hand;
    if (rim && (!hand.reached || !rimSafeAgainst(rim, body.position, hand.target.position))) { outside('空所の縁に立っている（縁の手が先）'); return false; }
    // A step toward an enemy out of reach is not taken over the planner's own walk: it would cut the go the head chose and walk back toward the enemy.
    // An enemy in reach is still struck first.
    if (!hand.reached && ENGAGE_YIELDS_TO_WALK.has(String((bot as { actHandNow?: string }).actHandNow ?? ''))) { outside('頭の go が体を運んでいる（届かない敵へは寄らない）'); return false; }
    // A flee under way (its segments follow one another) ends here: the rule says fight.
    const fleeing = state.fleeEpisode;
    if (fleeing) { state.fleeEpisode = undefined; try { fleeing.end?.('cut'); } catch { /* a report must not change what the reflex did */ } }
    const episode = state.melee && t - state.melee.lastEnd <= MELEE_EPISODE_MS ? state.melee : undefined;
    const run = state.melee = episode ?? { since: t, hands: 0, lastEnd: t };
    if (typeof hand.target.id === 'number') { run.target = hand.target.id; state.handTarget = { capability: 'floor-melee', target: hand.target.id, at: t }; }
    run.lastKind = 'engage';
    state.busy = 'flee';
    log.warn(`⚔️ 交戦則 ${counts} decision=fight: ${who} ${hand.detail}`);
    // A hand that starts with a blow in reach is told at once; one that first has to step toward its enemy is told when it has struck (one that never reached it is only logged).
    let handle = hand.reached ? ledger.begin('melee', `${who}: ${counts} decision=fight ${hand.detail}`, ENGAGE_DETAIL_MAX) : null;
    void take('floor-melee', FLOOR_FLEE_PRIORITY, MELEE_TIMEOUT_MS.engage + 500, () => runEngage(bot, createMotorPort(bot), hand))
      .then(result => {
        const res = result as { success?: boolean; failureType?: string; result?: string } | undefined;
        const done = !!res?.success;
        if (!done && hand.unreached && typeof hand.target.id === 'number' && bot.entity) {
          (state.engageFutile ??= new Map()).set(hand.target.id, { at: now(), distance: hand.target.position.distanceTo(bot.entity.position) });
        }
        if (!handle) {
          if (!done && res?.failureType !== 'interrupted') { log.info(`⚔️ 交戦則 ${who}: ${counts} 打てなかった（${String(res?.result ?? '').slice(0, 60)}）`); state.engageNextAt = now() + ENGAGE_IDLE_BACKOFF_MS; return; }
          handle = ledger.begin('melee', `${who}: ${counts} decision=fight ${hand.detail}`, ENGAGE_DETAIL_MAX);
        }
        let after = '';
        try { const again = engageRead(bot, state, now()); after = ` 今 n4=${again.n4} n8=${again.n8}`; } catch { /* the line stands without it */ }
        handle.detail = `${who}: ${counts} decision=fight ${done ? String(res?.result ?? hand.detail) : `（できなかった: ${String(res?.result ?? '').slice(0, 60)}）`}${after} 体力${Math.round((bot.health ?? 0) * 10) / 10}`.slice(0, ENGAGE_DETAIL_MAX);
        ledger.end(handle, done ? 'done' : res?.failureType === 'interrupted' ? 'cut' : 'failed');
        // A hand that struck nothing waits a moment before the next, so that it does not cut the planner's act again every tick.
        if (!done && res?.failureType !== 'interrupted') state.engageNextAt = now() + ENGAGE_IDLE_BACKOFF_MS;
      }, () => { if (handle) ledger.end(handle, 'failed'); state.engageNextAt = now() + ENGAGE_IDLE_BACKOFF_MS; })
      .catch(() => undefined)
      .finally(() => {
        state.busy = null;
        run.lastEnd = now();
        state.engageNextAt = Math.max(state.engageNextAt ?? 0, now());
      });
    return true;
  };
  /** What a rise would do now (the block it puts under the feet, end stone and the other blocks before obsidian; a step to a neighbour with open room first, or the roof of a placed block broken first), or why it cannot. */
  const riseWay = (): RiseWay => {
    try { const feet = feetCell(bot as never); return feet ? riseWayAt(bot, feet) : { block: null, why: '足元のマスを読めない' }; } catch { return { block: null, why: '足元のマスを読めない' }; }
  };
  /** One block under the feet, obsidian or end stone first, not again before DRAGON_RISE_GAP_MS and at most DRAGON_RISE_MAX in DRAGON_RISE_WINDOW_MS, and never while the planner's own hand is laying blocks. True when it was started. */
  const riseBudget = (t: number) => {
    const rises = (state.dragonRises ?? []).filter(when => t - when <= DRAGON_RISE_WINDOW_MS);
    return { rises, open: !(rises.length >= DRAGON_RISE_MAX || (rises.length && t - rises[rises.length - 1] < DRAGON_RISE_GAP_MS)) };
  };
  const riseFromCloud = (said: string, t: number): boolean => {
    const { rises, open } = riseBudget(t);
    if (!open) return false;
    if (layingNow(bot)) return false;
    const way = riseWay();
    if (!way.block) return false;
    const block = way.block;
    state.dragonRises = [...rises, t]; state.busy = 'flee';
    const first = way.stepTo ? `向きを変えて ${cellWords(way.stepTo)} へ動き、` : way.roof ? `頭の上 ${way.roof.map(cellWords).join('・')} の屋根を壊し、` : '';
    log.warn(`🐉 ${said}: 歩いて離れる道が無い。${first}${block} を足元に積んで 1 段上がる`);
    const handle = ledger.begin('retreat', `竜の雲から歩いて離れる道が無く、${first}${block} を足元に積んで 1 段上がる: ${said}`, DRAGON_DETAIL_MAX);
    void take('floor-dragon', FLOOR_RETREAT_PRIORITY, LAST_STAND_TIMEOUT_MS.pillar + 1000 + (way.stepTo ? RISE_STEP_MS : 0) + (way.roof ? RISE_ROOF_MS : 0), async () => {
      const port = createMotorPort(bot);
      if (way.stepTo || way.roof) {
        const base = feetCell(bot as never) ?? { x: 0, y: 0, z: 0 };
        const ctx = { bot: port, stop: new AbortController().signal, deadline: Date.now() + (way.stepTo ? RISE_STEP_MS : RISE_ROOF_MS), facing: 'north' as const, base };
        if (way.stepTo) {
          const { walk } = await import('./primitives/walk.js');
          const walked = await walk(ctx as never, { to: way.stepTo, range: 0, sprint: false });
          if (!walked.ok) return { success: false, result: `向きを変えて動けなかった（${walked.text}）` };
        } else if (way.roof) {
          const { dig } = await import('./primitives/dig.js');
          const dug = await dig(ctx as never, { at: way.roof, collect: false, exposeOk: true });
          if (!dug.ok) return { success: false, result: `頭の上の屋根を壊せなかった（${dug.text}）` };
        }
      }
      await settleOnFloor(bot, port);
      return runLastStand(bot, port, { kind: 'pillar', block, detail: '', placeTimeoutMs: RISE_PLACE_TIMEOUT_MS });
    })
      .then(result => {
        const done = result as { success?: boolean; result?: string } | undefined;
        handle.detail = `竜の雲から歩いて離れる道が無く、${block} を足元に積んだ（${done?.result ?? ''}）: ${said}`.slice(0, DRAGON_DETAIL_MAX);
        ledger.end(handle, done?.success ? 'done' : 'failed');
      }, () => { ledger.end(handle, 'failed'); })
      .catch(() => undefined)
      .finally(() => { state.busy = null; state.dragonNextAt = Math.max(state.dragonNextAt ?? 0, now() + DRAGON_GAP_MS); });
    return true;
  };
  /**
   * The End, phase 6 (the dragon scans from its perch): the body is farther than the margin inside the 20 blocks the scan looks at, so the dragon would charge at the 100th tick (21st to 24th runs: bodies 30 to 54 m
   * off, charged at). One walk back at a sprint toward it, over the planner's hand (a go that leads away is cut as a reflex), told in the ledger in plain words. True when it was started.
   */
  const perchReturn = (scan: ScanNeed, t: number): boolean => {
    state.dragonNextAt = t + DRAGON_GAP_MS;
    state.perchReturning = true;
    state.busy = 'flee';
    const said = `竜が止まり木で見回している（${SCAN_NEAR_M}m より外の人へは体当たりに来る）ので、体当たりされないよう止まり木の近くへ戻る（竜から約${Math.round(scan.distance)}m、歩いて約${scan.walkSeconds}秒）`;
    log.warn(`🐉 ${said}`);
    const handle = ledger.begin('retreat', said, DRAGON_DETAIL_MAX);
    void take('floor-dragon', FLOOR_RETREAT_PRIORITY, PERCH_RETURN_TICKS * 50 + 1500, () => runPerchReturn(bot, createMotorPort(bot), options.fleeTickMs))
      .then(result => {
        const done = result as { success?: boolean; failureType?: string; ended?: string; from?: number; to?: number } | undefined;
        if (done?.ended === 'blocked') {
          state.perchReturning = false;
          state.dragonNextAt = now() + DRAGON_BLOCKED_GAP_MS;
          handle.detail = `止まり木の竜へ近づく安全な道が無かった（竜から約${Math.round(done.from ?? 0)}m）`.slice(0, DRAGON_DETAIL_MAX);
          ledger.end(handle, 'failed');
        } else {
          const span = `竜から約${Math.round(done?.from ?? 0)}mから約${Math.round(done?.to ?? 0)}m`;
          handle.detail = (done?.ended === 'hazard' ? `竜が止まり木で見回しているので、止まり木の近くへ戻る途中で、竜の危険が体に届いた（${span}）`
            : done?.ended === 'phase' ? `竜が止まり木で見回しているので止まり木の近くへ戻っていたが、竜が見回しをやめた（${span}）`
            : done?.ended === 'cap' ? `竜が止まり木で見回しているので、体当たりされないよう止まり木の近くへ戻る途中で時間切れになった（${span}）`
            : `竜が止まり木で見回しているので、体当たりされないよう止まり木の近くへ戻った（${span}）`).slice(0, DRAGON_DETAIL_MAX);
          ledger.end(handle, done?.success ? 'done' : done?.failureType === 'interrupted' ? 'cut' : 'failed');
        }
      }, () => { ledger.end(handle, 'failed'); })
      .catch(() => undefined)
      .finally(() => { state.busy = null; state.dragonNextAt = Math.max(state.dragonNextAt ?? 0, now() + DRAGON_GAP_MS); });
    return true;
  };
  /**
   * The End: the dragon's breath, a fireball's line or the boxes of its perch reach the body (`dragonHazards`): one run out of them
   * (`runDragonRetreat`), over the planner's act (it is cut as a reflex) and any lower lease, never over lava or breath. Told in the ledger as a
   * retreat with what reached the body. True when a run was started.
   */
  const dragonTick = (): boolean => {
    if (!config.retreat) return false;
    const t = now();
    if (t < (state.dragonNextAt ?? 0)) return false;
    if (!isEnd(bot) || (bot.health ?? 20) <= 0) return false;
    if (bot.lavaReflex?.engaged === true || bot.breathingReflex?.engaged === true) return false;
    let hazards: ReturnType<typeof dragonHazards> = [];
    try { hazards = dragonHazards(bot, { now: t, flight: true }); } catch { return false; }
    // The dragon scans from its perch and the body is out of its reach (more than 20 blocks, with a margin): back toward it before the 100th tick, or it charges. Only when nothing else reaches the body (the hazards' retreat first).
    let scan: ScanNeed | null = null;
    if (!hazards.length) { try { scan = perchScanNeed(bot, state.perchReturning === true); } catch { scan = null; } }
    if (!scan) state.perchReturning = false;
    if (!hazards.length && !scan) return false;
    // A safety lease holds the body: not cut, except the engagement's melee when a cloud lies on a body that is hurt (run 24: 13.5-20.6 s of blows in a cloud, two ticks of 4 points taken with the retreat waiting),
    // and the dragon's own charge, landing and scan (the 22nd and 24th runs: a fight's lease held the body while the dragon's charge and landing came; they are seconds that no hand of the fight is worth).
    // `take` puts the retreat over it (350 against 250).
    if (hasActiveSafetyLease(bot)) {
      const leases = safetyLeaseCapabilities(bot);
      const meleeOnly = leases.every(capability => capability === 'floor-melee');
      const cloudOverMelee = meleeOnly && (bot.health ?? 20) <= DRAGON_CLOUD_OVER_MELEE_HEALTH && cloudsOnBody(bot, hazards).length > 0;
      const dragonComing = hazards.some(hazard => hazard.kind === 'charge' || hazard.kind === 'landing') || (!hazards.length && scan !== null);
      if (!cloudOverMelee && !(dragonComing && leases.every(capability => LEASE_YIELDS_TO_DRAGON.has(capability)))) return false;
    }
    if (!hazards.length && scan) return perchReturn(scan, t);
    const said = hazards.map(hazard => hazard.why).join('・');
    // No level, safe way out: nothing is started (a run that ends where it began would cut the planner's act for nothing, every time). Told once in a while, as a fact only.
    let way: ReturnType<typeof fleeHeadingPlan> = null;
    // Only clouds and flames on the body, and a block to rise on: a walk must reach the cloud's edge, else the rise (a walk that stops in the cloud, or steps down into another's slab, costs the seconds).
    const onlyLying = hazards.every(hazard => hazard.kind === 'breath' || hazard.kind === 'flame');
    const edge = onlyLying && riseBudget(t).open && !!riseWay().block;
    try { way = dragonRetreatPlan(bot, hazards, undefined, undefined, edge); } catch { way = null; }
    if (!way && edge) {
      state.dragonNextAt = t + DRAGON_COMING_GAP_MS;
      if (riseFromCloud(said, t)) return true;
      // The rise could not start: the old walk, as it was.
      try { way = dragonRetreatPlan(bot, hazards); } catch { way = null; }
    }
    if (!way) {
      // A ball in the air, or one just down whose cloud is not yet in sight: look again at the next tick (the cloud decides, and its first harm is 20 ticks after it is laid).
      state.dragonNextAt = t + (hazards.some(hazard => hazard.kind === 'fireball' || hazard.pending) ? DRAGON_COMING_GAP_MS : DRAGON_BLOCKED_GAP_MS);
      // A cloud that lies is a slab half a block high: a body one block up is clear of it. Where no way out can be walked (the End's arrival is a 5 x 5 platform in the void), a block under
      // the feet; not for a ball still in the air (the cloud is put on the body at its height), and not where the dragon's head, neck or wings reach the body (the block takes it into their boxes).
      const lying = hazards.every(hazard => hazard.kind === 'breath' || hazard.kind === 'flame');
      if (lying && riseFromCloud(said, t)) return true;
      if (t - (state.dragonNotedAt ?? -Infinity) >= DRAGON_NOTE_GAP_MS) {
        state.dragonNotedAt = t;
        // The word the planner can act on: a cloud and no block to put under the feet is a body that was sent to the End without them.
        let next = '';
        if (lying) { const way = riseWay(); if ('why' in way) next = `（${way.why}）`; }
        try { ledger.end(Object.assign(ledger.begin('cover_none', '', DRAGON_DETAIL_MAX), { detail: `竜の危険の中にいるが、離れる安全な道が無い（足元に置くブロックが無いか置けず、跳んでも抜けられず、走って出る先も無い）${next}: ${said}`.slice(0, DRAGON_DETAIL_MAX) }), 'failed'); } catch { /* a report */ }
      }
      return false;
    }
    state.dragonNextAt = t + DRAGON_GAP_MS;
    state.busy = 'flee';
    log.warn(`🐉 ${said}: 離れる`);
    const handle = ledger.begin('retreat', `竜の危険から離れた: ${said}`, DRAGON_DETAIL_MAX);
    let stuck = false, blocked = false;
    void take('floor-dragon', FLOOR_RETREAT_PRIORITY, DRAGON_RETREAT_TICKS * 50 + 1500, () => runDragonRetreat(bot, createMotorPort(bot), options.fleeTickMs, edge))
      .then(result => {
        const done = result as { success?: boolean; failureType?: string; ended?: string; moved?: number } | undefined;
        if (done?.ended === 'stuck') {
          // Not away: the body hardly moved and the cloud is still on it. Told as what happened (not as 'moved away'), and the rise out of the cloud is tried at once (below, once the lease is let go).
          stuck = true;
          handle.detail = `離れられなかった: 周りが塞がれている（${(done.moved ?? 0).toFixed(1)}m しか動けず、竜の雲の中のまま）: ${said}`.slice(0, DRAGON_DETAIL_MAX);
          ledger.end(handle, 'failed');
        } else if (done?.ended === 'blocked') {
          blocked = true;
          state.dragonNextAt = now() + DRAGON_BLOCKED_GAP_MS;
          handle.detail = `竜の危険から離れる安全な道が無かった: ${said}`.slice(0, DRAGON_DETAIL_MAX);
          ledger.end(handle, 'failed');
        } else {
          handle.detail = `竜の危険から${(done?.moved ?? 0).toFixed(1)}m離れた: ${said}`.slice(0, DRAGON_DETAIL_MAX);
          ledger.end(handle, done?.success ? 'done' : done?.failureType === 'interrupted' ? 'cut' : 'failed');
        }
      }, () => { ledger.end(handle, 'failed'); })
      .catch(() => undefined)
      .finally(() => {
        state.busy = null; state.dragonNextAt = Math.max(state.dragonNextAt ?? 0, now() + DRAGON_GAP_MS);
        // A run that could not leave the cloud goes on to the rise (a block under the feet, over the cloud's slab), as when no way out is found.
        // 'blocked' goes on to the rise at once as well (the 1.5 s gap before it was a cloud's first harm, twice in run 24).
        if (stuck || blocked) { try { if (dragonHazards(bot, { now: now() }).every(hazard => hazard.kind === 'breath' || hazard.kind === 'flame') && !riseFromCloud(said, now())) state.dragonNextAt = now() + DRAGON_BLOCKED_GAP_MS; } catch { /* the next tick looks again */ } }
      });
    return true;
  };
  /**
   * The End: a fall that would cripple (the whole fall less three, at least CLUTCH_MIN_DAMAGE) is stopped with a bucket of water carried, poured on the ground in the tick it comes within reach
   * (utils/fallClutch). Over every other floor hand: a body in the air has nothing else to do.
   */
  const clutchTick = (): boolean => {
    if (!FALL_CLUTCH_ENABLED || !config.retreat || !isEnd(bot)) return false;
    const t = now(), memory = state.fall ??= {};
    let why: string | null = null;
    try { why = clutchWanted(bot as never, memory, t); } catch { why = null; }
    if (!why) return false;
    memory.clutchAt = t;
    state.busy = 'flee';
    log.warn(`🪣 ${why}: 水バケツで落下を止める`);
    const handle = ledger.begin('retreat', `落下を水バケツで止める: ${why}`, FALL_DETAIL_MAX);
    void take('floor-clutch', FLOOR_CLUTCH_PRIORITY, FALL_TIMEOUT_MS, () => runFallClutch(bot as never, createMotorPort(bot) as never, memory, now))
      .then(result => {
        const done = result as { success?: boolean; failureType?: string; result?: string } | undefined;
        // Taken from the clutch by a stronger reflex: the action's own word is only "interrupted"; whether the water was already poured is in the note the clutch leaves for the floor (`scoopTick`).
        const cut = done?.failureType === 'interrupted';
        handle.detail = (cut ? `落下を水バケツで止める途中で操作を取られた（${memory.scoop ? '水はあけた：あとで汲み直す' : '水はあけていない'}）: ${why}` : `落下を水バケツで止めた（${done?.result ?? ''}）: ${why}`).slice(0, FALL_DETAIL_MAX);
        ledger.end(handle, done?.success ? 'done' : cut ? 'cut' : 'failed');
      }, () => { ledger.end(handle, 'failed'); })
      .catch(() => undefined)
      .finally(() => { state.busy = null; });
    return true;
  };
  /**
   * The End: the water a clutch poured and was cut off before taking up again (a stronger reflex took the body) is taken up in a quiet moment, so that the next fall has its bucket. Nothing else runs, none of
   * the dragon's hazards reaches the body, the body stands near the water with the empty bucket in the hand or the hotbar. A new hold on the body that is held with no safety lease and no `busy` mark: every reflex
   * (the dragon's retreat, the flee, the meal, the next clutch) cuts it, and the planner's act that comes meanwhile waits no longer than its few seconds. True when it was started.
   */
  const scoopTick = (): boolean => {
    const memory = state.fall;
    if (!memory?.scoop) return false;
    if (!config.retreat || (!isEnd(bot) && !memory.scoop.fort)) { delete memory.scoop; return false; }
    const t = now();
    // The fort's water keeps an enderman that is after the body at the shore: not taken up while one is near.
    if (memory.scoop.fort && fortEnemies(t).length) return false;
    // No reflex holds the body or is between two hands (a flee, a fight with a melee enemy, the continuation of a shield or a step back), and no handover is reserved for the act that is to come.
    if (reflexHeld(bot) || bridgeOf(bot, t) || meleeEpisode(bot, t) || reservationOf(bot)) return false;
    let wanted = false;
    try { wanted = scoopWanted(bot as never, memory, t); } catch { wanted = false; }
    if (!wanted || !memory.scoop) return false;
    // Nothing holds the body and nothing waits for it (a query that runs holds nothing: it is no reason to wait).
    if (physicalActionBusy(bot) || (actionLeaseStatus(bot)?.waitQueue ?? 0) > 0) return false;
    try { if (dragonHazards(bot, { now: t }).length) return false; } catch { return false; }
    const pending = memory.scoop;
    pending.tries++; pending.lastAt = t;
    log.info(`🪣 あけた水を汲み直す（${pending.tries}回目）`);
    void executeAction(bot as any, 'floor-scoop', SCOOP_TIMEOUT_MS, (() => scoopBack(bot as never, createMotorPort(bot) as never, memory)) as never,
      { priority: FLOOR_SCOOP_PRIORITY, safetyLease: false, waitForQuiescence: false, legacyExecutingSkill: true })
      .catch(() => undefined);
    return true;
  };
  /**
   * A water bucket in the pack is carried to the hotbar in a quiet moment (`carryBucket`), so that the clutch (which uses the hand or the hotbar only) can stop a fall that comes later. In any dimension: the End is
   * where it is needed, but the dragon leaves no quiet there for long, so the quiet moments before it count. The gate is the taking-up's: no reflex holds the body or is between two hands, no melee episode, no handover
   * reserved, nothing physical runs or waits for the body, no dragon hazard; and the body has not been hurt for a while. One swap click (nothing thrown away), tried a few times at most. True when it was started.
   */
  const carryTick = (): boolean => {
    if (!config.retreat) return false;
    const t = now(), memory = state.fall ??= {};
    if (reflexHeld(bot) || bridgeOf(bot, t) || meleeEpisode(bot, t) || reservationOf(bot) || state.busy) return false;
    let plan: ReturnType<typeof carryWanted> = null;
    try { plan = carryWanted(bot as never, memory, t, state.healthSeen?.fellAt ?? -Infinity); } catch { plan = null; }
    if (!plan) return false;
    if (physicalActionBusy(bot) || (actionLeaseStatus(bot)?.waitQueue ?? 0) > 0 || isHeadCombatRunning(bot)) return false;
    if (isEnd(bot)) { try { if (dragonHazards(bot, { now: t }).length) return false; } catch { return false; } }
    noteCarryTry(memory, t);
    log.info(`🪣 水バケツを荷から hotbar へ移す（${plan.gives ?? '空き'}と入れ替え）`);
    void executeAction(bot as any, 'floor-carry', CARRY_TIMEOUT_MS, (() => carryBucket(bot as never, createMotorPort(bot) as never, memory, plan!)) as never,
      { priority: FLOOR_CARRY_PRIORITY, safetyLease: false, waitForQuiescence: false, legacyExecutingSkill: true })
      .then(result => { const done = result as { success?: boolean; result?: string } | undefined; log.info(`🪣 ${done?.result ?? '水バケツの持ち替えが終わった'}`); }, () => undefined)
      .catch(() => undefined);
    return true;
  };
  /** The angry endermen (flag, or one that just struck) within `range` of the body. */
  const fortEnemies = (t: number, range = FORT_FAR_M): FloorEntity[] => {
    const at = bot.entity?.position;
    if (!at) return [];
    return Object.values(bot.entities ?? {}).filter(e => e?.name === 'enderman' && e.position && e.position.distanceTo(at) <= range
      && (isAngry(e as never, bot.registry) || (typeof e.id === 'number' && (state.hitBy ?? []).some(hit => hit.id === e.id && t - hit.at <= HIT_BY_MS))));
  };
  // 11/30 (dig fix): the way out of a water hole (utils/primitives/waterHoleExit.ts), loaded late like breakSpawner.
  let holeExit: typeof import('./primitives/waterHoleExit.js') | null = null;
  void import('./primitives/waterHoleExit.js').then(module => { holeExit = module; }, () => undefined);
  const HOLE_CHECK_MS = 250;
  let holeCheckAt = 0;
  const fortHolds = (t: number): boolean => !!state.fort?.running && t - state.fort.beat < FORT_BEAT_MS;
  /**
   * The water fort (owner's order, 11/29): an enderman that is after the body is near or coming, a bucket of water is in the hand or the hotbar, and nothing stronger holds the body: the water is poured on
   * flat ground where it spreads, the body fights from the pond out of the enderman's reach, and the water is taken up again (utils/waterFortRun). While it lives the other near-enemy hands (the engagement
   * rule, the melee hand, the flee) do not take the body out of the water; the dragon's reflexes, the clutch, the retreat and the meal stay over it.
   */
  const fortTick = (): boolean => {
    if (!config.flee) return false;
    const fort = state.fort ??= { running: false, beat: 0, nextAt: 0, checkAt: 0, seen: new Map() };
    const t = now(), body = bot.entity;
    if (fort.running || t < fort.nextAt || t < fort.checkAt || state.busy || !body || (bot.health ?? 0) <= 0) return false;
    fort.checkAt = t + 100;
    if (!body.onGround && !body.isInWater) return false;
    if (/nether/u.test(String((bot as { game?: { dimension?: string } }).game?.dimension ?? ''))) return false;
    if (hasActiveSafetyLease(bot) || escapeRunning(bot) || bot.lavaReflex?.engaged === true || bot.breathingReflex?.engaged === true || isHeadCombatRunning(bot)) return false;
    let threatened = false;
    for (const enemy of fortEnemies(t)) {
      const id = enemy.id, d = enemy.position.distanceTo(body.position);
      if (typeof id !== 'number') continue;
      const prev = fort.seen.get(id);
      const closing = prev && t - prev.at >= 250 ? (prev.d - d) / ((t - prev.at) / 1000) : 0;
      if (!prev || t - prev.at >= 250) fort.seen.set(id, { d, at: t });
      if (d <= FORT_NEAR_M || closing >= FORT_CLOSING_MPS) threatened = true;
    }
    if (fort.seen.size > 64) fort.seen.clear();
    if (!threatened) return false;
    if (!bucketInHand(bot as never, 'water_bucket')) return false;
    try { if (isEnd(bot) && dragonHazards(bot, { now: t, flight: true }).length) return false; } catch { return false; }
    const memory = state.fall ??= {};
    // No place to pour (a cheap look, before the planner's act is cut for nothing): tried again a few seconds on.
    if (!memory.scoop?.fort) {
      let site = true;
      try { const here = feetCell(bot as never); site = !!here && !!chooseSite(bodyReader(bot as never), here); } catch { site = true; }
      if (!site) { fort.nextAt = t + FORT_NO_SITE_GAP_MS; return false; }
    }
    fort.running = true; fort.beat = t;
    const port = createMotorPort(bot);
    log.warn('🌊 怒ったエンダーマンに襲われる: 水を置いて池の中で戦う');
    const handle = ledger.begin('fort', 'エンダーマンに襲われたので、水を置いてその中で戦う', 200);
    const deps = {
      delay: (ms: number) => abortableDelay(port, ms),
      aborted: () => actionSignal(port as never)?.aborted === true,
      taken: rethrowIfTaken,
      blade: bestBlade as never,
      bladeWaitMs,
      hazard: () => { try { return isEnd(bot) && dragonHazards(bot, { now: now(), flight: true }).length > 0; } catch { return true; } },
      angry: (entity: { id?: number }) => fortEnemies(now(), 100).some(e => e === entity || (e.id !== undefined && e.id === entity.id)),
      beat: () => { fort.beat = now(); },
    };
    void take('floor-fort', FLOOR_FORT_PRIORITY, FORT_TIMEOUT_MS, async () => {
      const result = await runWaterFort(bot as never, port as never, memory, deps as never);
      return { success: result.success, result: result.result };
    }).then(result => {
      const done = result as { success?: boolean; failureType?: string; result?: string } | undefined;
      const cut = done?.failureType === 'interrupted';
      handle.detail = (cut ? `エンダーマンに襲われたので水を置いたが、途中で強い反射に取られた（${memory.scoop?.fort ? '水は残した：あとで拾う' : '水は残っていない'}）` : String(done?.result ?? '水の砦が終わった')).slice(0, 200);
      ledger.end(handle, done?.success ? 'done' : cut ? 'cut' : 'failed');
      fort.nextAt = now() + (done?.success ? FORT_AFTER_MS : FORT_GAP_MS);
    }, () => { ledger.end(handle, 'failed'); fort.nextAt = now() + FORT_GAP_MS; })
      .catch(() => undefined)
      .finally(() => { fort.running = false; });
    return true;
  };
  /**
   * 11/30: stuck in a water hole (feet on the floor, head under water, hardly moving for 7 to 8 s under a go, a walk, a vertical, a mine or a dig, or pushed by a flow with no hand running):
   * the body lays one block at the water's top or digs a foothold in natural rock (utils/primitives/waterHoleExit.ts), over the planner's act (0) and under the fort (150), the meal, the flee and the retreat.
   * Cheap conditions first; the decision itself is asked last (a start is noted as an attempt).
   */
  const holeTick = (): boolean => {
    if (!config.flee || !holeExit) return false;
    const t = now(), body = bot.entity;
    if (t < holeCheckAt || !body || (bot.health ?? 0) <= 0) return false;
    holeCheckAt = t + HOLE_CHECK_MS;
    const held = hasActiveSafetyLease(bot) || escapeRunning(bot) || isHeadCombatRunning(bot) || fortHolds(t) || reflexHeld(bot) !== null || !!(bot as { vehicle?: unknown }).vehicle;
    const module = holeExit;
    if (!module.waterHoleExitWanted(bot, t, held).start) return false;
    log.warn('🕳 水の穴にはまって動けないので、体が自分で出る');
    void takeNoted('breath', '水の穴にはまって動けないので、体が丸石を 1 個置くか壁を掘って出た', 'floor-water-hole', module.WATER_HOLE_EXIT_PRIORITY, module.HOLE_EXIT_BUDGET_MS + 4000, () => {
      const port = createMotorPort(bot);
      return module.runWaterHoleExit(bot, port, actionSignal(port as never));
    }).catch(() => undefined);
    return true;
  };
  // L3: a give-up is of one life in one world: a death, a new login or a respawn (a dimension change) clears the tries and the waits.
  try { for (const event of ['death', 'login', 'respawn']) (bot as { on?(event: string, listener: () => void): unknown }).on?.(event, () => { state.spawner = undefined; }); } catch { /* a body without events */ }
  /** 11/30: the body's break of a silverfish spawner (below) holds: it runs, within its seconds, with health and air as the hold needs (the same rule as `layingNow`). */
  const spawnerHolds = (t: number): boolean => {
    const mem = state.spawner;
    return !!mem?.running && t - mem.since <= BREAK_WALK_MS + SPAWNER_HOLD_MS + 1000 && (bot.health ?? 20) >= SPAWNER_HOLD_HEALTH && (bot.health ?? 20) > fleeHealthLimit(bot) && !bot.entity?.isInLava && !pushedToLava(bot as never) && !otherEnemyBreaking(bot as never, t);
  };
  /**
   * 11/30, the silverfish spawner of the portal room (the 11/29 End run: the head's hand never reached its block in six tries, and it was minutes after the room was entered): in the overworld, a portal frame
   * within 16 m, a silverfish spawner within 12 m, health 8 or more and the body on the ground, the body breaks the spawner itself, with no word from the head. The head's act that is running is cut as
   * by any reflex (and a go is gone on with after, `goResume`). The stand and the walk are chosen by `planStand` (never over the ring of frames, never beside lava). It ends when the spawner is gone,
   * at 6 s, at under 8 health, or when it was cut three times within the first half second (the reasons then go to the head in the ledger).
   */
  const spawnerTick = (): boolean => {
    if (!config.flee) return false;
    const mem = state.spawner ??= { running: false, since: 0, nextAt: 0, checkAt: 0, quickCuts: 0, tries: 0 };
    const t = now(), body = bot.entity;
    if (mem.running || t < mem.nextAt || t < mem.checkAt || state.busy || !body || (bot.health ?? 0) < SPAWNER_HOLD_HEALTH) return false;
    mem.checkAt = t + 400;
    if (hasActiveSafetyLease(bot) || escapeRunning(bot) || bot.lavaReflex?.engaged === true || bot.breathingReflex?.engaged === true || isHeadCombatRunning(bot)) return false;
    if (SPAWNER_HANDS.has(String((bot as { actHandNow?: string }).actHandNow ?? '')) || fortHolds(t)) return false;
    let wanted: ReturnType<typeof breakWanted> = null;
    try { wanted = breakWanted(bot as never, fleeHealthLimit(bot)); } catch { wanted = null; }
    if (!wanted) return false;
    const where = `(${wanted.spawner.x},${wanted.spawner.y},${wanted.spawner.z})`;
    mem.running = true; mem.since = t; mem.tries++;
    const port = createMotorPort(bot);
    log.warn(`🕳 ポータル部屋の銀魚のスポナー ${where} を、体が自分で壊しに入る`);
    const handle = ledger.begin('spawner', `ポータル部屋の銀魚のスポナー ${where} を、頭の返事を待たずに壊しに入った`, 200);
    const control = new AbortController();
    const signal = actionSignal(port as never);
    const relay = () => control.abort(signal?.reason);
    signal?.addEventListener('abort', relay, { once: true });
    const limitMs = BREAK_WALK_MS + SPAWNER_HOLD_MS + 500;
    // F2: the flee's line rose, the body was pushed beside lava, or another kind of enemy came: the break gives way (it is not counted as given up).
    const guard = setInterval(() => {
      if ((bot.health ?? 20) < SPAWNER_HOLD_HEALTH || (bot.health ?? 20) <= fleeHealthLimit(bot) || pushedToLava(bot as never) || otherEnemyBreaking(bot as never, now())) { mem.yielded = true; control.abort('yield'); }
      else if (now() - mem.since > limitMs) control.abort('limit');
    }, 100);
    mem.yielded = false;
    void take('floor-spawner', FLOOR_SPAWNER_PRIORITY, limitMs + 3500, async () => {
      const { breakSpawner } = await import('./primitives/breakSpawner.js');
      const here = feetCell(bot as never) ?? { x: 0, y: 0, z: 0 };
      const outcome = await breakSpawner({ bot: port, stop: control.signal, deadline: Date.now() + limitMs, facing: 'north', base: here } as never, { at: wanted!.spawner, seconds: 6 });
      return { success: outcome.ok, result: outcome.text };
    }).then(result => {
      const done = result as { success?: boolean; failureType?: string; result?: string } | undefined;
      const cut = done?.failureType === 'interrupted' || control.signal.aborted;
      const lived = now() - mem.since;
      if (done?.success) { mem.quickCuts = 0; mem.tries = 0; mem.giveUps = 0; mem.nextAt = now() + 1000; }
      else if (mem.yielded || (cut && ((bot.health ?? 20) <= fleeHealthLimit(bot) || otherEnemyBreaking(bot as never, now())))) {
        // Gave way to the flee or to another enemy: not a try that failed, not a cut by the room's own bites. It starts again when the body is calm.
        mem.tries = Math.max(0, mem.tries - 1); mem.nextAt = now() + 1500;
      } else {
        if (cut && lived <= SPAWNER_QUICK_MS) mem.quickCuts++;
        mem.nextAt = now() + (cut ? 1500 : 3000);
        if (mem.quickCuts >= SPAWNER_QUICK_CUTS || mem.tries >= SPAWNER_TRIES) {
          const why = mem.quickCuts >= SPAWNER_QUICK_CUTS
            ? `銀魚のスポナーを壊しに入ったが、始めてすぐ ${SPAWNER_QUICK_CUTS} 回止められた（近づいた銀魚への反射・体力の低下・別の反射が先に動いた）。体は自分では続けない。先に近くの銀魚を片づけるか体力を戻してから、break_spawner の手でもう一度`
            : `銀魚のスポナーを ${SPAWNER_TRIES} 回掘ろうとしたが壊れなかった（最後: ${String(done?.result ?? '').slice(0, 80)}）。体は自分では続けない。別の立ち位置か道具を頭が考える`;
          try { ledger.end(ledger.begin('spawner', why, 200), 'failed'); } catch { /* a report must not change what the reflex did */ }
          // The second give-up is the last for ten minutes: a break that cannot be made must not cut the head's acts every half minute.
          mem.giveUps = (mem.giveUps ?? 0) + 1;
          mem.quickCuts = 0; mem.tries = 0; mem.nextAt = now() + (mem.giveUps >= 2 ? SPAWNER_GIVE_UP_LONG_MS : SPAWNER_GIVE_UP_MS);
        }
      }
      handle.detail = String(done?.result ?? (cut ? 'スポナーを壊す途中で止められた' : 'スポナーを壊せなかった')).slice(0, 200);
      ledger.end(handle, done?.success ? 'done' : cut ? 'cut' : 'failed');
    }, () => { ledger.end(handle, 'failed'); mem.nextAt = now() + 3000; })
      .catch(() => undefined)
      .finally(() => { clearInterval(guard); signal?.removeEventListener('abort', relay); mem.running = false; });
    return true;
  };
  /** Why an enderman became angry, told once in the ledger (plain words) and kept in the black box: its flag turning on, and what the body had done a moment before (looked into its eyes, struck it) or nothing known. */
  const angerWatch = (): void => {
    const body = bot.entity;
    if (!body) return;
    const t = now(), watch = state.anger ??= { seen: new Map<number, boolean>(), looks: [] as Array<{ at: number; yaw: number; pitch: number }> };
    const last = watch.looks[watch.looks.length - 1];
    if (!last || t - last.at >= 100) {
      watch.looks.push({ at: t, yaw: body.yaw ?? 0, pitch: body.pitch ?? 0 });
      while (watch.looks.length > 30 || (watch.looks[0] && t - watch.looks[0].at > 2500)) watch.looks.shift();
    }
    const told: string[] = [];
    for (const e of Object.values(bot.entities ?? {})) {
      if (e?.name !== 'enderman' || typeof e.id !== 'number' || !e.position) continue;
      const angry = isAngry(e as never, bot.registry), was = watch.seen.get(e.id);
      watch.seen.set(e.id, angry);
      if (!angry || was === true) continue;
      const distance = e.position.distanceTo(body.position);
      const blow = blackBoxOf(bot)?.lastBlowAt(e.id) ?? null;
      const struck = blow !== null && t - blow <= 4000;
      const eyes = e.position.offset(0, 2.55, 0);
      let eye = false;
      for (const sample of watch.looks) {
        if (t - sample.at > 2000) continue;
        for (const height of [1.62, 1.27]) {
          const line = eyes.minus(body.position.offset(0, height, 0)), length = line.norm();
          if (length > 64 || length < 1e-6) continue;
          if (viewVector(sample.yaw, sample.pitch).dot(line) / length > 1 - 0.05 / length) eye = true;
        }
      }
      let dragonNear = false;
      try { const dragon = endDragonOf(bot as never); dragonNear = !!dragon && dragon.position.distanceTo(e.position) <= 25; } catch { dragonNear = false; }
      const cause = struck ? 'struck' : eye ? 'eye' : 'unknown';
      const words = struck ? `こちらが先に打った（${((t - blow!) / 1000).toFixed(1)}秒前）`
        : eye ? '目を合わせた疑い（視線が目の方向に入っていた）'
          : `不明（目も合わせず打ってもいない${dragonNear ? '・竜が近くにいる' : ''}${was === undefined ? '・初めて見た時には既に怒っていた' : ''}）`;
      told.push(`#${e.id}（${distance.toFixed(0)}m）${words}`);
      const guard = (bot as { gazeGuard?: { enabled?: boolean; averted?: number; unresolved?: number; attackBlocked?: number } }).gazeGuard;
      blackBoxOf(bot)?.note('anger', { id: e.id, distance: Math.round(distance * 10) / 10, cause, firstSight: was === undefined, dragonNear,
        yaw: Math.round((body.yaw ?? 0) * 1000) / 1000, pitch: Math.round((body.pitch ?? 0) * 1000) / 1000,
        gaze: guard ? { on: guard.enabled, averted: guard.averted, unresolved: guard.unresolved, attackBlocked: guard.attackBlocked } : null });
      if (told.length >= 6) break;
    }
    if (watch.seen.size > 300) watch.seen.clear();
    if (told.length) {
      const text = `エンダーマンが怒った。原因: ${told.slice(0, 3).join('、')}${told.length > 3 ? `、ほか${told.length - 3}体` : ''}`.slice(0, 200);
      log.info(`😠 ${text}`);
      try { ledger.note('anger', text); } catch { /* a report */ }
    }
  };
  /**
   * The body's meal (the end of the tick), or, with `earlyOnly`, only the meal under fire (`underFireMeal`), tried before the flee, the melee hand and the last stand. True when a meal was started.
   */
  const mealTick = (earlyOnly: boolean): boolean => {
    // The body puts on no armour by itself (equip is a step of act).
    if (!budget && Date.now() < state.retryAt) return false;
    let food: Item | null = null;
    try { food = config.eat ? floorEatChoice(bot, config.wideThreats) : null; } catch { return false; }
    // 11/29: the early call (before the flee, the melee hand and the last stand) is only for the meal under fire; every other meal waits for its place at the end of the tick.
    const underFire = !!food && underFireMeal(bot, config.wideThreats);
    if (earlyOnly && !underFire) return false;
    if (food && bot.equip && bot.consume) {
      // Never over another safety reflex (breath, lava). Over a model's action or a reflex session only when it cannot wait
      // (starving or nearly dead); otherwise between actions, so the work it would cut is not cut for a meal. (`floorEatChoice`
      // offers no meal above health 6 and food 3.)
      if (hasActiveSafetyLease(bot)) return false;
      if (physicalActionBusy(bot)) {
        // Default mode: the API's own escape and shelter commands (flee-from, dig-shelter, build-around-self) are never cut for a meal;
        // the one exception is starvation (food 3 or less), when the meal cannot wait for the escape to end.
        if (config.wideThreats && (bot.food ?? 20) > 3 && escapeRunning(bot)) return false;
        if ((bot.food ?? 20) > 3 && (bot.health ?? 20) > 6 && !(underFire && underFireMayCutAct(bot))) return false;
      }
      // Starving or at 6 health or less the meal is not metered (floorBudget.ts): only a short backoff after one that failed.
      if (budget && !budget.allow('eat', bot.health ?? 20, bot.food ?? 20)) return false;
      state.busy = 'eat'; state.engagements.eat++;
      const meal = state.meal = { mend: !criticalMeal(bot.health ?? 20, bot.food ?? 20, config.wideThreats) && !underFire } as NonNullable<FloorState['meal']>;
      log.info(`🍖 食べる: ${food.name}（体力 ${bot.health} / 満腹度 ${bot.food}）`);
      const held = bot.heldItem;
      void takeNoted('eat', `食事（${food.name}）`, 'floor-eat', FLOOR_EAT_PRIORITY, 6000, async () => {
        const countOf = () => (bot.inventory?.items() ?? []).reduce((sum, item) => sum + (item.name === food!.name ? item.count! : 0), 0);
        const before = { count: countOf(), food: bot.food ?? 20 };
        // end1108h10 S7: at health 3.4 among blazes four meals in 20 s ate nothing (food 17 stayed 17) and the body died. The shield the reflex
        // held up kept the server from starting the meal (LivingEntity.startUsingItem refuses while an item is in use), as it did for the hand's
        // eat before 5d516dc9. The shield comes down first and stays down until the meal is over, as for the hand's eat and the bow's draw.
        const shield = holdShieldForDraw(bot, 4500);
        // 11/29: under fire the body backs away from the threats while it eats (the meal itself does not wait for it).
        let stopWalking: (() => void) | null = null;
        try {
          if (underFire) stopWalking = eatingWalksAway(bot, createMotorPort(bot));
          await bot.equip!(food!, 'hand');
          if (shield.lowered) await new Promise(resolve => setTimeout(resolve, 100));
          // A cut meal lets go of the body at once (the abort lowers the food: deactivateItem), not when mineflayer's consume times out 2.5 s later.
          const signal = actionSignal(bot);
          const eating = bot.consume!();
          eating.catch(() => undefined);
          await (signal ? Promise.race([eating, new Promise<never>((_, reject) => {
            if (signal.aborted) reject(new Error('meal cut'));
            else signal.addEventListener('abort', () => reject(new Error('meal cut')), { once: true });
          })]) : eating);
          // mineflayer ends consume on any change of the held stack too: a meal is told done only when the food or the count shows it.
          const until = Date.now() + 1000;
          while (countOf() >= before.count && (bot.food ?? 20) <= before.food && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 50));
          if (countOf() >= before.count && (bot.food ?? 20) <= before.food) return { success: false, result: `${food!.name}を食べられなかった（満腹度 ${bot.food}/20）` };
        }
        finally {
          stopWalking?.();
          shield.release();
          // What was in hand before the meal goes back, also when the meal was cut off: a fight went on with mutton in hand (run 16).
          // Found again by name: the stack the body held may have moved slots while the food was in hand.
          if (held && held.name !== food!.name) {
            const again = (bot.inventory?.items() ?? []).find(item => item.name === held.name) ?? held;
            await bot.equip!(again, 'hand').catch(() => undefined);
          }
        }
        return { success: true, result: `${food!.name}を食べた` };
      }, 'eat').then(result => { if (!result?.success) failed(); })
        .catch(() => failed()).finally(() => { state.busy = null; if (state.meal === meal) state.meal = undefined; });
      return true;
    }
    return false;
  };
  bot.on('physicsTick', () => {
    try { angerWatch(); } catch { /* a report must not change what the reflex did */ }
    // The End: the dragon is noted at every tick, whatever else holds the body (the charge's target is where the body stood when it began; the landing's soonest time is read from its approach).
    if (config.retreat && isEnd(bot)) { try { noteDragon(bot, now()); } catch { /* a report must not change what the reflex did */ } }
    // r7: the health seen tick by tick (the cover goes on while it falls).
    const health = bot.health ?? 20, seen = state.healthSeen;
    if (!seen) state.healthSeen = { last: health, fellAt: -Infinity };
    else {
      if (health < seen.last - 1e-6) {
        const at = seen.fellAt = now();
        state.falls = [...(state.falls ?? []).filter(when => at - when <= 2 * SHOT_WINDOW_MS), at];
        state.fallSizes = [...(state.fallSizes ?? []).filter(fall => at - fall.at <= 2 * SHOT_WINDOW_MS), { at, amount: seen.last - health }];
      }
      seen.last = health;
    }
    if (clutchTick()) return;
    let outcome: ReturnType<typeof floorRetreatTick> = null;
    try { outcome = config.retreat ? floorRetreatTick(bot, state.retreat, retreatAllow) : null; } catch { return; }
    // A lit creeper and no way away: the retreat let go (its action ends), and the last stand is made as soon as no
    // safety lease holds the body (the retreat's own ends within a tick or two).
    if (outcome === 'cornered') { state.retreat.done = true; state.retreat.release?.(); state.creeperCornered = now(); }
    if (state.creeperCornered !== undefined) {
      if (now() - state.creeperCornered > CORNERED_WAIT_MS) state.creeperCornered = undefined;
      else if (!state.retreat.engaged && state.busy !== 'flee' && !hasActiveSafetyLease(bot)) {
        if (lastStand('creeper')) { state.creeperCornered = undefined; return; }
      }
    }
    if (outcome === 'engaged') {
      log.warn(state.retreat.kind === 'creeper' ? '💥 火の付いたクリーパー: 離れる' : '🏹 矢が向かってくる: 横へよける');
      void takeNoted('retreat', state.retreat.kind === 'creeper' ? '火の付いたクリーパーから離れた' : '飛んでくる矢をよけた', 'floor-retreat', FLOOR_RETREAT_PRIORITY, 3000,
        () => new Promise(resolve => {
          if (state.retreat.done || !state.retreat.engaged) return resolve({ success: true, result: '下がった' });
          state.retreat.release = () => resolve({ success: true, result: '下がった' });
        }), state.retreat.kind === 'arrow' ? 'arrow' : undefined)
        .catch(() => undefined).finally(() => { state.retreat.release = undefined; });
      return;
    }
    if (outcome === 'released') { state.retreat.done = true; state.retreat.release?.(); return; }
    // A meal under way gives way to the dragon: its breath, a fireball's line or its boxes come (or, for a mending meal, a fireball flies near)
    // after the meal was chosen, and the meal is cut, so the dragon's retreat runs at the next tick (Codex review of the 4th release, 4).
    // At most one cut in MEAL_CUT_GAP_MS: a starving body with no way out of the danger eats its next meal to the end (as before) instead of
    // being cut on every tick.
    if (state.busy === 'eat' && state.meal && !state.meal.cut && config.retreat && isEnd(bot) && now() - (state.mealCutAt ?? -Infinity) >= MEAL_CUT_GAP_MS) {
      const danger = mealDanger(bot, state.meal.mend);
      if (danger) {
        state.meal.cut = danger; state.mealCutAt = now();
        log.warn(`🐉 食事を止める: ${danger}`);
        cancelCapability(bot, 'floor-eat', 'floor-dragon');
      }
    }
    if (state.retreat.engaged || state.busy) return;
    // The End: out of the dragon's breath, fireball line and perch boxes, whatever the planner is doing (a fight with the dragon included).
    if (dragonTick()) return;
    // The pond is the body's: what comes below keeps to it (a hand that walks toward an enemy would take the body out of the water). After the dragon's reflex, which stays over the pond.
    if (fortHolds(now())) return;
    // 11/30: the body's break of the portal room's silverfish spawner holds the body from the hands below (until it ends, 6 s, or the health is low).
    if (spawnerHolds(now())) return;
    // 11/29: hurt among enemies, with food to gain: eat now, backing away (`underFireMeal`), before the flee, the melee hand and the last stand each get their turn.
    if (config.eat && mealTick(true)) return;
    // The planner's own fight (combat, combat-engage, attack-nearest, attack-continuously) holds the body: the floor neither runs from it
    // nor walls the body in, whatever the health (down to the yield limit of combatOwner). Run 21: three fights chosen in a cave were
    // each dropped by this flee, and for 140 s nobody attacked. A flee already under way is ended, not carried on.
    // 11/29: in the room of a blaze spawner the retreat is over the planner's fight from SPAWNER_RETREAT_HEALTH.
    const spawnerRoom = config.flee && spawnerRetreatZone(bot) !== null;
    const headFight = config.flee && isHeadCombatActive(bot) && !spawnerRoom;
    if (headFight) {
      const episode = state.fleeEpisode;
      if (episode) { state.fleeEpisode = undefined; try { episode.end?.('cut'); } catch { /* a report must not change what the reflex did */ } }
    }
    // r7: burning in a shooter's line, the cover first (before the low-health flee and the last stand, which read the threats in reach).
    // run62 #9: 頭の戦いの間も動く（豚との fight の印が cover を止め、スケルトンの矢で死んだ）。頭が戦う種類は coverTick の fought が外す。
    // end1108h21: a blaze at contact strikes by hand; the cover's seals do nothing against it. The melee hand (a blow back) goes first then.
    // 11/15 w1109n: but a burning body at COVER_FIRST_HEALTH or under dies of the fire while it trades blows (blazes 1.4 to 2.1 m off, six
    // seconds of blows and no cover, 11.3 to 3.3, burned dead). Then the cover is tried first (a run from the fire, a wall, a roof); with no
    // cover hand the blow back follows as before.
    let burningLow = false;
    try { burningLow = (bot.health ?? 20) <= COVER_FIRST_HEALTH && isBurning(bot as never); } catch { burningLow = false; }
    if (burningLow && coverTick()) return;
    if (!isHeadCombatRunning(bot) && contactShooterNear(bot) && meleeTick()) return;
    if (coverTick()) return;
    // The water fort: an angry enderman is near or coming and a bucket of water is carried (owner, 11/29).
    if (fortTick()) return;
    // 11/30: the portal room's silverfish spawner, by the body itself (no word from the head).
    if (spawnerTick()) return;
    // Owner decision 11/10: inside the engagement rule the body strikes first, at any health, before the flee and the guarded hands below.
    // 11/29: in a blaze spawner's room from SPAWNER_RETREAT_HEALTH the flee comes first (the strike follows below when the flee does not run).
    if (!spawnerRoom && engageTick()) return;
    // r8: a melee enemy near, at the rim of a drop (or hurting the body on a floor): one minimal hand, before the flee and the last stand.
    // Run 43: the melee hand waits only for a fight that runs (`isHeadCombatRunning`), not for the grace after one ended.
    // film 11/10 (15:40, 16:24): at low health the melee hand went first and spent its three hands (a pillar that would not go up, a wall
    // "creature_in_cell"); the flee came only after, at 0.3 health. At or under the flee's health the flee is tried first; when it does not
    // run (no way, its allowance spent), the melee hand follows below as before.
    const lowFirst = config.flee && !headFight && (bot.health ?? 20) > 0 && (bot.health ?? 20) <= fleeHealthLimit(bot);
    if (!lowFirst && !isHeadCombatRunning(bot) && meleeTick()) return;
    if (config.flee && !headFight) {
      let threat: ReturnType<typeof fleeStart> = null;
      try { threat = fleeStart(bot, state, now()); } catch { threat = null; }
      if (threat) {
        // A new episode is one ledger entry and one of the two in 20 s; its later segments (`continuing`) are part of it.
        if (!threat.continuing) {
          state.engagements.flee = (state.engagements.flee ?? 0) + 1; (state.fleeStarts ??= []).push(now());
          let counts = ''; try { const read = engageRead(bot, state, now()); counts = `（n4=${read.n4} n8=${read.n8} decision=flee: ${read.why || '交戦則の手が無い'}）`; } catch { /* a report */ }
          const handle = ledger.begin('flee', `低体力のため敵から離れた${counts}`, 120);
          state.fleeEpisode = { startedAt: now(), origin: bot.entity!.position.clone(), segments: 0, stalls: 0, outcome: 'done', end: outcome => { ledger.end(handle, outcome); } };
          log.warn(`🏃 低体力（${bot.health}）で敵が近い（${threat.threats.length}体、最寄り${threat.nearest.toFixed(1)}m）: 離れる`);
        }
        const episode = state.fleeEpisode!;
        episode.segments++;
        state.busy = 'flee';
        const finish = (outcome: ReflexOutcome) => { if (state.fleeEpisode === episode) { state.fleeEpisode = undefined; try { episode.end?.(outcome); } catch { /* a report */ } } };
        void take('floor-flee', FLOOR_FLEE_PRIORITY, 3000, () => runLowHealthFlee(bot, createMotorPort(bot), options.fleeTickMs, episode))
          .then(result => {
            const done = result as { success?: boolean; failureType?: string; moved?: number; ended?: string } | undefined;
            // Taken away by a stronger reflex, or failed: the episode ends now, and says how.
            if (!done?.success) { episode.outcome = done?.failureType === 'interrupted' ? 'cut' : 'failed'; finish(episode.outcome); return; }
            episode.stalls = (done.moved ?? 0) < FLEE_MIN_HEADWAY ? episode.stalls + 1 : 0;
            if (done.ended === 'clear') finish('done');
            else if (done.ended === 'yield') { finish('done'); state.fleeRestUntil = now() + FLEE_REST_MS; }
          }, () => finish('failed'))
          .catch(() => undefined).finally(() => { state.busy = null; });
        return;
      }
      // The flee found no way out: the last stand, one minimal hand (`lastStandChoice`), told in the ledger so that the
      // act running stops as a reflex. Once in LAST_STAND_GAP_MS, never over another safety lease.
      if (state.lastStandWanted) {
        state.lastStandWanted = false;
        if (lastStand('low-health')) return;
      }
    }
    if (spawnerRoom && engageTick()) return;
    if (lowFirst && !isHeadCombatRunning(bot) && meleeTick()) return;
    // 11/30: stuck in a water hole: the body's own way out (priority 120: over the planner's act, under the fort, the meal, the flee and the retreat).
    if (holeTick()) return;
    // The End: the last of the floor's hands, in a quiet moment: the water a clutch poured and was cut off before taking up again.
    if (scoopTick()) return;
    if (carryTick()) return;
    if (!budget && Date.now() < state.retryAt) return;
    mealTick(false);
  });
}

/** mineflayer plugin form, loaded after the other reflexes so its keys win a tick it is engaged in. */
export function floorReflexPlugin(bot: unknown): void { installFloorReflexes(bot as FloorBody); }
