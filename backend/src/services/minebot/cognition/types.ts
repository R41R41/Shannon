export type CognitiveRuntimeMode = 'off' | 'shadow' | 'feedback';
export type CognitiveDecisionSource = 'jev' | 'openai' | 'anthropic' | 'fallback';

export type ProgressState =
  | 'ON_TRACK'
  | 'UNCERTAIN'
  | 'STALLED'
  | 'REGRESSING'
  | 'COMPLETED_UNVERIFIED';

export type FailureCause =
  | 'NONE'
  | 'BLOCKED_PATH'
  | 'MISSING_RESOURCE'
  | 'WRONG_ASSUMPTION'
  | 'REPEATED_FAILURE'
  | 'WORLD_CHANGED'
  | 'CAPABILITY_GAP'
  | 'UNSAFE'
  | 'UNKNOWN';

export type NextControl =
  | 'CONTINUE'
  | 'OBSERVE'
  | 'RETRY_ONCE'
  | 'SWITCH_SUBTASK'
  | 'REPLAN'
  | 'ABORT_UNSAFE';

export type ReflexAction =
  | 'FLEE'
  | 'EAT'
  | 'SURFACE'
  | 'STOP_MOVEMENT'
  | 'SEEK_SHELTER'
  | 'OBSERVE'
  | 'DELEGATE_SYSTEM2';

export interface ReflexDecisionInput {
  event: Record<string, unknown>;
  world: WorldObservation;
  currentTaskActive: boolean;
  availableCapabilities: string[];
}

export interface ReflexDecision {
  id: string;
  eventType: string;
  evaluatedAt: string;
  elapsedMilliseconds: number;
  source: CognitiveDecisionSource;
  shouldPreemptProbability: number;
  immediateAction: ReflexAction;
  urgency: 'LOW' | 'MEDIUM' | 'CRITICAL';
  confidence: number;
  capabilityAvailable: boolean;
  confidenceKind?: 'provider_distribution' | 'self_reported' | 'fallback';
  decisionEvidence?: DecisionEvidence<ReflexAction>;
  stale?: boolean;
}

export interface DecisionEvidence<T extends string> {
  choice: T;
  probabilities: Record<T, number>;
  providerConfidence: number;
}

export interface ObservedFact<T> {
  value: T | null;
  observedAt: string;
  source: 'native' | 'window' | 'derived' | 'cache';
  coverage: 'known' | 'partial' | 'unknown';
}

export interface ReflexPolicy {
  readonly source: CognitiveDecisionSource;
  decide(input: ReflexDecisionInput): Promise<ReflexDecision>;
}

export interface WorldVector {
  x: number;
  y: number;
  z: number;
}

export interface WorldInventoryStack {
  name: string;
  count: number;
  /** Uses left before a tool or armour piece breaks, as its durability bar shows. */
  durability?: { left: number; max: number };
  /** For a potion (or an arrow tipped with one): what it is a potion of, by the game's name (`fire_resistance`, `water`). */
  contents?: string;
  /** The custom name the stack carries (`custom_name`, else `item_name`, a book's title), beside `name`, which stays the id. Absent when it has none. */
  customName?: string;
  /** The first line of its lore. Absent when it has none. */
  lore?: string;
}

/**
 * One thing an unmet need wants, near the body (shape proposed to the API, mb-head). `canReach` false only for a block mine-block could
 * not get to lately (`why: failed_recently`). `exposed: false` (said only when false): out of sight, an animal no straight line from
 * the eyes reaches, or an ore with no face open to the air (still reached by digging).
 */
export interface NearbyNeed {
  /** The same thing for the same need from one reading to the next: `<need>:e:<entity id>`, or `<need>:b:x,y,z` for a block. */
  id: string;
  need: 'bed' | 'bed_wool' | 'food' | 'iron' | 'fuel' | 'wood';
  name: string;
  color?: string;
  /** The carried tool that gets it best (bed_wool: 'shears' for a sheep not shorn: the wool comes back, no kill). */
  tool?: string;
  position: WorldVector;
  distance: number;
  canReach: boolean;
  exposed?: false;
  why?: 'failed_recently';
}

export interface NearbyEntityObservation {
  name: string;
  kind: string;
  distance: number;
  position: WorldVector;
  /** Observed rate at which the gap is shrinking, m/s (negative: widening). Hostiles only, once measured. */
  closingSpeed?: number;
  /** Seconds until it is within reach at that rate; absent when it is not closing. */
  secondsToContact?: number;
  /**
   * Hostiles: false when it has no line of sight to the body and no open way to it (solid blocks all round); true when it sees the
   * body or has an open way. Said for every hostile within 16 m (true or false), and beyond that up to 32 m only when false.
   */
  canReachMe?: boolean;
  /** Hostiles within 16 m: whether nothing solid lies between its eyes and the body (a blow or a shot can come at once). */
  canSee?: boolean;
  /**
   * A live body, the head's frame only (not the reflex loops'), hostiles within 24 m (the nearest 8; absent beyond or with no world to read):
   *  lineOfSight  true when a line from its eyes to the body's eye or chest has no solid block (what a shot or a glance needs); false = blocked.
   *  pathToMe     absent while lineOfSight is true (not searched). Else 'yes' a way a mob of its kind could take (ground mob: steps up 1, down 3 over solid floor, room for its height, a closed wooden door is open
   *               for zombie/husk/vindicator, a wall for others; spiders (climbers) are never 'no'; swimmers 'unknown' instead of 'no'; flyer: an open way through the air), 'no' none was found, 'unknown' the search ran out of budget, the frame's 24 ms was spent, or it met a block not loaded (never read as 'no').
   *  dy           metres above (+) or below (-) the body's feet, 0.1.
   *  shooter      true for kinds that hurt from afar (skeleton, stray, bogged, blaze, ghast, pillager, witch, breeze, shulker).
   *  reach        one word from the above: 'in_sight' (lineOfSight), 'path_no_sight' (no sight, pathToMe yes), 'walled' (no sight, pathToMe no), 'unknown'.
   */
  lineOfSight?: boolean;
  pathToMe?: 'yes' | 'no' | 'unknown';
  dy?: number;
  shooter?: boolean;
  reach?: 'in_sight' | 'path_no_sight' | 'walled' | 'unknown';
  /** A live body, item entities: the kind and the stack's count (absent while the entity's data has not arrived). */
  itemName?: string;
  itemCount?: number;
  /** A live body, item entities: the stack's custom name and the first line of its lore (`itemName` stays the id). Absent when it has none. */
  customName?: string;
  lore?: string;
  /** A live body, item entities: true when drop-item threw it itself (recorded for 290 s; only the kinds the tidy may throw). Absent = not known to be ours. */
  droppedByMe?: true;
  /** Creepers only: true while its fuse is lit or swelling (entity metadata). */
  ignited?: boolean;
  /** A live body only: the entity's id (act names a creature by it). */
  id?: number;
  /** A live body, the kinds of the way to the dragon (blaze, ghast, piglin, enderman, the dragon ...): health from its data. */
  health?: number;
  /** A live body, an enderman: whether it is angry (after the body). */
  angry?: boolean;
}

export interface WorldObservation {
  observedAt: string;
  dimension: string | null;
  position: WorldVector | null;
  health: number | null;
  food: number | null;
  oxygen: number | null;
  /** Hidden hunger reserve: it drains before the food level does. */
  saturation?: number | null;
  /** Distance and jumps since the body connected, by gait; sprinting and jumping spend hunger, walking does not. */
  exertion?: { walkedMetres: number; sprintedMetres: number; swumMetres: number; jumps: number };
  /** The pace of ordinary travel chosen with set-movement-pace. */
  movementPace?: 'walk' | 'sprint';
  /**
   * What the body's reserves come to, in the terms a decision is made in. Present only on a live body.
   * `darkInSeconds`/`lightInSeconds`: time until monsters can spawn under the sky, or until they stop.
   * `regenerating`: whether health comes back by itself (it does not below 18 food).
   * `foodItems`: things to eat in the pack. `hitsLeft`: how many more hits the body can take from the
   * hardest-hitting hostile that can reach it now, by the damage that kind has been measured to do.
   */
  margin?: { darkInSeconds?: number; lightInSeconds?: number; regenerating: boolean; foodItems: number; hitsLeft?: { from: string; hits: number };
    /**
     * The night gate's kit (utils/nightGate), said in the overworld from five minutes before dark while something is missing:
     * what, and whether the gate is closed now (night, or dark within a minute). Closed, the tools refuse to go below y 16.
     */
    descentKit?: { missing: Array<'armor' | 'cooked_food' | 'bed'>; gated: boolean };
    /** The most wool of one colour carried, towards the three one bed takes; said while no bed is carried and some wool is. */
    bedWool?: { color: string; have: number; need: 3 };
    /** Said from three pieces of raw meat: where they can be cooked now, or what stands in the way (busy furnaces, none, no fuel). */
    cookRaw?: string;
    /** Said when short: the best pickaxe low with no spare (or none), no table nor what makes one (utils/toolWear toolKitNotice). */
    toolKit?: string };
  isInWater: boolean;
  /** Present (true) only while the body stands closed in: solid floor, roof and walls round its two cells. Mobs cannot reach it; opening a wall or the roof ends that. */
  sealedInShelter?: true;
  /** Said only when true: the body is on fire (bit 0 of its shared flags); the head reads it as 燃えている. */
  onFire?: true;
  weather: string | null;
  time: string | null;
  /** The tick of the day, 0-23999 (the number `time` is the decimal string of); absent when the clock is not known. */
  timeOfDay?: number;
  /** Overworld only: true while the sky is light (ticks 23000-12999), false from 13000 to 22999 (monsters spawn under the sky). */
  isDay?: boolean;
  biome: string | null;
  heldItem: string | null;
  /** What is worn and in the off hand, with wear (live body only): the inventory lists the pack's slots, not these. */
  worn?: string;
  /** The last death in one line (how long ago, where, of what, what was dropped, how long it may lie there). */
  lastDeath?: string;
  /** 1113 N1 (live body): the way back from the gate, from the stops of the gos that were done (placeMemory route_stop); the Nether, or three stops and more elsewhere. */
  routeBack?: string;
  /** The eyes of ender thrown in this world, oldest first, at most 20 (placeMemory eyeThrows; they outlive a task, like routeBack). Absent when none; dropped once a portal frame is found or the End is entered. */
  eyeThrows?: Array<{ x: number; z: number; yawDeg: number; flewM: number; broke: boolean; atMs: number; dim: 'overworld' | 'nether' }>;
  /** The newest four of eyeThrows as one line: 目の投げの記録: (x,z) 方位 N° 飛 Mm 割れ|割れず K分前 … */
  eyeThrowsLine?: string;
  /** 1113 N2 (live body, the Nether): the camp cells (at most 2) while a blaze spawner is within 24 m in sight, one line each, a roof first. */
  campSites?: string[];
  /** The deaths of the last day, newest last, as many as fit in 580 characters of JSON. */
  deaths?: Array<{ at: string; position: { x: number; y: number; z: number }; dimension: string; cause?: string; lostItems: string[] }>;
  inventory: WorldInventoryStack[];
  activeEffects: Array<{ name: string; amplifier: number }>;
  nearbyEntities: NearbyEntityObservation[];
  nearbyThreats?: NearbyEntityObservation[];
  /** Notable places within the loaded chunks (a village), with distance, direction and what gave them away. */
  landmarks?: Array<{ kind: string; distance: number; direction: string; position: WorldVector; evidence: string }>;
  /** What an unmet need wants that lies within 24 m (utils/nearbyNeeds): sheep for the bed, animals, iron ore, logs. */
  nearbyNeeds?: NearbyNeed[];
  /**
   * Places seen before and kept in mind, also when out of sight now: for each kind the nearest one, as
   * "distance direction (x,y,z) ×count". The rest is recalled on request (recall-places).
   */
  rememberedPlaces?: Record<string, string>;
  /** The biomes seen in this dimension, each by its nearest column, nearest first ("snowy_plains（ここ）・plains 東 120m"). */
  biomesSeen?: string;
  /**
   * The map in the body's memory (placeMemory.map): ores, lava pools, obsidian, caves, structures with their chests, the base, the
   * biomes and how far the land has been seen, each with count, distance, direction and coordinates; 3,000 characters at most.
   */
  mapSummary?: string;
  /** The logs within 24 m of the body and how many trees they make (the same scan as the map's wood line): the amount of wood standing near, for weighing against what is needed. Absent when nothing was scanned (not the overworld, no chunks). */
  woodNear?: { logs: number; trees: number; withinM: number };
  /**
   * What the body holds of wood and pickaxes, for the planner (utils/stockFacts): `words` is plain Japanese to show as it stands; the numbers are the same in data.
   * `spareNow`: a spare stone pickaxe can be made now (a table carried or at hand, three stone blocks, sticks or wood); `spareDue`: fewer than two stone pickaxes, or the uses left of all of them under one stone pickaxe's worth (131).
   */
  stock?: { words: string; tables: number; woodLogEquivalent: number; pickaxes: Array<{ kind: string; count: number; usesLeft: number }>; usesLeftTotal: number; spareNow: 'yes' | 'no'; spareDue: boolean };
  /**
   * What lies near, by purpose (utils/nearbyResources): wood (logs and trees within 128 m, the nearest three trees by their foot), food_animal (per kind, within 48 m), food_village (hay and fields, within 128 m), plant (sugar_cane by stand with root, height and water; wheat, carrots, potatoes, beetroots, pumpkin, melon, sweet_berry_bush; within 48 m),
   * ore (the marks' own), bed, water, lava (pools of sources within 96 m at any height, overworld; `pools` and a note per pool: sources, across, up or down, covered). Each: how many, how far the count reaches (range), the nearest places as full coordinates. The body only lists; what is enough is the planner's.
   */
  nearbyResources?: Array<{ purpose: 'wood' | 'food_animal' | 'food_village' | 'plant' | 'ore' | 'bed' | 'water' | 'lava'; kind: string; count: number; range: number; trees?: number; pools?: number; sites: Array<{ x: number; y: number; z: number; note?: string }> }>;
  /**
   * How the body came to be where it is, said for two minutes after it: reconnect (the connection dropped and the body went back in by
   * itself; it did not die: died is false and the place is where it was), respawn (it died; died is true), portal (another
   * dimension), login (the first arrival of the connection). Run 24: a reconnect in the Nether was taken for a respawn and a shelter was
   * dug over magma. A respawn is a death only when died is true.
   */
  arrival?: { kind: 'login' | 'reconnect' | 'respawn' | 'portal'; secondsAgo: number; died: boolean };
  /**
   * Said only when the task has been stopped for the same thing again and again lately: how often, for what,
   * what it cost, and what the body has measured of that kind. What to do about it is the planner's.
   */
  recentInterruptions?: string;
  /**
   * Said only when a body reflex acted lately (P8): the last few within 3 minutes, newest first, with seconds ago, and how many
   * of each kind since connecting. Reflexes act on the physics tick without the planner; this is how it learns what they did.
   */
  reflexes?: { recent: Array<{ ageSec: number; kind: string; detail: string }>; counts: Record<string, number> };
  /** Said only while a furnace is working (start-smelting): status, estimated time left, input and where; `completionVerified` is always false (an estimate is not a result). */
  jobs?: Array<{ status: string; remainingEstimateMs: number; input: unknown; count: unknown; position: WorldVector; /** Epoch ms the batch is estimated ready. */ estimatedReadyAt?: number; /** What comes out (iron_ingot×8). */ expects?: string; /** Where the furnace is from the body (東13・上5). */ from?: string; /** Seconds the furnace takes for one item (5 for a blast furnace and a smoker, else 10): the head counts what is done by it. */ smeltSecondsEach?: number; unfueledInputCount?: number; completionVerified: false }>;
  /** How many furnaces jobs leaves out to stay within its size (said only when some are). */
  jobsOmitted?: number;
  /** Said only while the body is near what it last built round itself (build-around-self): where, and how many of its blocks are missing. */
  builtAround?: string;
  /** Said only while the planner has taken a kind of mob on for a time (accept-threat): which, and the seconds left. */
  acceptedThreats?: string;
  facts?: Record<string, ObservedFact<unknown>>;
  container?: { type: string; items: WorldInventoryStack[]; fuel: number | null; progress: number | null } | null;
  /**
   * A live body only (utils/localMap): the blocks round the body as text, north up. In rock five layers of
   * 15 x 15 (feet -2..+2); under the open sky the ground of 21 x 21 from above with heights, and the three layers round the feet (the
   * head's contract, minecraftActContract.ts).
   */
  localMap?: string;
  /** A live body only (utils/primitives/footing feetWaterWords): one fact line about the feet in water (flowing or still, the push the water gave, head and feet), said only in water or just after a push. */
  feetWater?: string;
  /** A live body only (utils/mapMarks): what lies near beyond the map, one line each (記号 名前 (x,y,z) 方角距離・上下 注記, at most 12). */
  mapLandmarks?: string[];
  /** A live body only: the steps that stopped lately, newest first ((x,y,z)→(x,y,z) 理由 ×回数 N秒前, at most 5). Counted, never acted on. */
  recentStops?: string[];
  /** A live body only: the structure the body is in or beside (ネザー要塞の中, 砦の遺跡（bastion）の脇, ストロングホールドの中, 村の中, エンドシティ). */
  inside?: string;
  /** A live body only (utils/foodPoints): food carried in points (hunger + saturation), the body's store, and what it spent lately. */
  foodPoints?: { carried: number; items: string; hunger: number | null; saturation: number | null; spentLast5Min?: number };
  /**
   * A live body only (r4 contract 1, utils/worldScan): what the loaded chunks held at the last spawn (a login, a reconnect, a portal, a
   * respawn): one sentence and at most 20 rows (what, how many, the nearest, its compass way and distance, up or down). Only while the body
   * is in the dimension it was made in; nothing in it changes from one frame to the next.
   */
  scan?: { trigger: 'login' | 'reconnect' | 'respawn' | 'portal'; at: string; dimension: string; center: WorldVector; text: string; rows: string[];
    chunks: number; reach: number; ms: number; partial?: boolean; radiusChunks?: number; viewDistance?: number; waitedMs?: number };
}

export interface WorldFrame extends WorldObservation {
  runId: string;
  revision: number;
}

export interface WorldDelta {
  positionDelta: WorldVector | null;
  healthDelta: number | null;
  foodDelta: number | null;
  dimensionChanged: boolean;
  inventoryDelta: WorldInventoryStack[];
}

export type ActionKind = 'instant_skill' | 'routine' | 'agent_tool' | 'meta_tool';

export interface ActionReceipt {
  id: string;
  runId: string;
  iteration: number;
  actionKind: ActionKind;
  capability: string;
  args: Record<string, unknown>;
  intendedEffect: string;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  beforeRevision: number;
  afterRevision: number;
  success: boolean | null;
  outcome?: 'succeeded' | 'pending_external' | 'failed' | 'unknown';
  failureType: string | null;
  recoverable: boolean | null;
  resultSummary: string;
  observedDelta: WorldDelta;
  meaningfulWorldAction: boolean;
  taskNodeId?: string;
  execution?: ActionTrace;
}

export interface GoalNodeProjection {
  id: string;
  goal: string;
  status: 'pending' | 'in_progress' | 'completed' | 'error';
  progress?: string | null;
  blockedBy?: string | null;
  children?: GoalNodeProjection[] | null;
}

export interface CriticInput {
  runId: string;
  goal: string;
  evaluatedRevision: number;
  currentWorld: WorldFrame | null;
  previousWorld: WorldFrame | null;
  plan: GoalNodeProjection[];
  recentReceipts: ActionReceipt[];
  previousAssessment: CriticAssessment | null;
  activeAction?: ActionProgress | null;
}

export interface CriticAssessment {
  id: string;
  runId: string;
  evaluatedRevision: number;
  receivedAt: string;
  elapsedMilliseconds: number;
  source: CognitiveDecisionSource;
  stale: boolean;
  progressState: ProgressState;
  continueProbability: number;
  needsObservationProbability: number;
  needsReplanProbability: number;
  failureCause: FailureCause;
  nextControl: NextControl;
  confidence: number;
  confidenceKind?: 'provider_distribution' | 'self_reported' | 'fallback';
  decisionEvidence?: DecisionEvidence<NextControl>;
}

export type TaskWorkspaceEventType =
  | 'workspace_created'
  | 'world_observed'
  | 'plan_projected'
  | 'action_finished'
  | 'action_progress'
  | 'critic_assessed'
  | 'reflex_assessed';

export interface TaskWorkspaceEvent {
  sequence: number;
  runId: string;
  type: TaskWorkspaceEventType;
  occurredAt: string;
  worldRevision: number;
  payload: Record<string, unknown>;
}

export interface TaskWorkspaceSnapshot {
  schemaVersion: 1;
  runId: string;
  goal: string;
  createdAt: string;
  updatedAt: string;
  nextSequence: number;
  worldRevision: number;
  currentWorld: WorldFrame | null;
  previousWorld: WorldFrame | null;
  plan: GoalNodeProjection[];
  receipts: ActionReceipt[];
  assessments: CriticAssessment[];
  reflexDecisions: ReflexDecision[];
  events: TaskWorkspaceEvent[];
  activeAction?: ActionProgress | null;
  goalContract?: import('./GoalVerifier.js').GoalContract;
  goalBaseline?: WorldObservation;
  goalProof?: import('./GoalVerifier.js').GoalProof;
  planRevisions?: Array<{ revision: number; recordedAt: string; plan: GoalNodeProjection[] }>;
  activeSubtaskId?: string;
  usedTaskNodeIds?: string[];
}

export interface ExecutionCritic {
  readonly source: CognitiveDecisionSource;
  assess(input: CriticInput): Promise<CriticAssessment>;
}
import type { ActionProgress, ActionTrace } from '../execution/actionTypes.js';
