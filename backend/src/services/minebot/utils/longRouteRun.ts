/**
 * One long trip along a coarse route (11/30): the plan (longRoute.ts), the leg the body is on, the replans, the clock, and what is said at the end. No walking here: the caller (longRouteGo.ts)
 * walks each leg and tells the run how it went.
 *
 *  - A plan is redrawn every `replanM` m of way (after the leg that makes up that much), when the body is off the way, and when the plan only went as far as the horizon.
 *  - A leg that fails costs its cells three times as much and the way is drawn again from where the body is: three failures of one leg, or twelve in the trip, end the run with where it got to.
 *  - A reflex cutting the go is not a failure: `resume(here)` draws the way again from where the body is, and the clock and the failures of the trip go on (see `carry`).
 *  - The clock: 1.5 times the predicted seconds and 60 more.
 */
import { cellKey, planRoute, ROUTE_DEFAULTS, type RouteLeg, type RouteParams, type RoutePlan } from './longRoute.js';
import { CELL, type CoarseMap } from './coarseMap.js';

export const REPLAN_M = 64;
export const LEG_TRIES = 3;
export const TRIP_FAILS = 12;
export const BUDGET_FACTOR = 1.5;
export const BUDGET_EXTRA_SEC = 60;
/** The body this far from where the leg before it ended is off the way: the way is drawn again. */
export const OFF_WAY_M = 20;
/** A cut trip is gone on (its clock, penalties and failures kept) when asked again for the same place within this long. */
export const CARRY_MS = 10 * 60_000;
const PENALTY_STEP = 3, PENALTY_MAX = 27;

export type EndReason = 'time' | 'leg_failed' | 'too_many' | 'no_route' | 'goal_not_reached' | 'act_time' | 'safety' | 'dimension';
export type RunEnd = 'going' | 'arrived' | 'gave_up';

/** What survives a trip cut from outside, for the go that follows it. */
export interface Carry { goalCell: string; at: number; usedSec: number; budgetSec: number; fails: number; replans: number; penalty: Map<number, number>; boatOff: boolean; legFails: Map<number, number>; predictedSec: number }

export interface RunOptions {
  map: CoarseMap;
  params?: Partial<RouteParams>;
  now?: () => number;
  replanM?: number;
}

export interface RouteSummary {
  end: RunEnd;
  reason?: EndReason;
  predictedSec: number;
  actualSec: number;
  budgetSec: number;
  progressM: number;
  remainingM: number;
  kinds: { land: number; swim: number; boat: number; unseen: number };
  legs: number;
  replans: number;
  fails: number;
  boardings: number;
  resumed: boolean;
}

const goalKey = (goal: { x: number; z: number }) => `${Math.floor(goal.x / 16)},${Math.floor(goal.z / 16)}`;
/** Whether the trip kept in `carry` is the one a go to `goal` goes on with: the same place (its 16 m square), cut within CARRY_MS. */
export const carryFits = (carry: Carry | null | undefined, goal: { x: number; z: number }, now: number): carry is Carry =>
  !!carry && carry.goalCell === goalKey(goal) && now - carry.at < CARRY_MS;

export class RouteRun {
  readonly map: CoarseMap;
  private params: Partial<RouteParams>;
  private now: () => number;
  private replanM: number;
  private goal = { x: 0, z: 0, y: null as number | null };
  private plan: RoutePlan | null = null;
  private idx = 0;
  private sinceReplanM = 0;
  private penalty = new Map<number, number>();
  private legFails = new Map<number, number>();
  private fails = 0;
  private replans = 0;
  private boatOff = false;
  private startedAt = 0;
  private budgetSec = 0;
  private usedBefore = 0;
  private predictedSec = 0;
  private progressM = 0;
  private boardings = 0;
  private kinds = { land: 0, swim: 0, boat: 0, unseen: 0 };
  private legsDone = 0;
  private resumed = false;
  private ended: { end: RunEnd; reason?: EndReason } = { end: 'going' };

  constructor(options: RunOptions) {
    this.map = options.map;
    this.params = options.params ?? {};
    this.now = options.now ?? Date.now;
    this.replanM = options.replanM ?? REPLAN_M;
  }

  /** Draws the first way from `from` to `goal`. A trip cut earlier for the same place (`carry`) goes on with its clock and what it learned. */
  async begin(from: { x: number; z: number }, goal: { x: number; z: number; y?: number | null }, carry?: Carry | null): Promise<RoutePlan> {
    this.goal = { x: goal.x, z: goal.z, y: typeof goal.y === 'number' ? goal.y : null };
    this.startedAt = this.now();
    if (carryFits(carry, goal, this.startedAt)) {
      this.resumed = true;
      this.penalty = new Map(carry.penalty); this.legFails = new Map(carry.legFails); this.fails = carry.fails; this.replans = carry.replans;
      this.boatOff = carry.boatOff; this.usedBefore = carry.usedSec; this.budgetSec = carry.budgetSec; this.predictedSec = carry.predictedSec;
    }
    const plan = await this.draw(from);
    if (!this.resumed) {
      this.predictedSec = this.totalPredicted(plan, from);
      this.budgetSec = this.predictedSec * BUDGET_FACTOR + BUDGET_EXTRA_SEC;
    }
    return plan;
  }

  private totalPredicted(plan: RoutePlan, from: { x: number; z: number }): number {
    if (!plan.horizon) return plan.predictedSec;
    // The plan goes as far as the horizon; the rest is guessed at the walking pace.
    const vWalk = this.params.vWalk ?? ROUTE_DEFAULTS.vWalk;
    const total = Math.hypot(this.goal.x - from.x, this.goal.z - from.z);
    return plan.predictedSec + Math.max(0, total - (this.params.horizonM ?? ROUTE_DEFAULTS.horizonM)) / vWalk;
  }

  private async draw(from: { x: number; z: number }): Promise<RoutePlan> {
    const params: Partial<RouteParams> = { ...this.params, penalty: this.penalty };
    if (this.boatOff) params.makeSec = Infinity;
    const plan = await planRoute(this.map, from, this.goal, params);
    this.replans++;
    this.plan = plan; this.idx = 0; this.sinceReplanM = 0;
    if (!plan.ok && plan.legs.length === 0) this.ended = { end: 'gave_up', reason: 'no_route' };
    // A way that only goes part of the way and has nowhere left to go (the search is at the nearest it can get): the trip ends here, with how far it got.
    else if (plan.partial && plan.lengthM < 2 * CELL) this.ended = { end: 'gave_up', reason: 'goal_not_reached' };
    else this.ended = { end: 'going' };
    return plan;
  }

  get state(): RunEnd { return this.ended.end; }
  get currentPlan(): RoutePlan | null { return this.plan; }

  /** The leg to walk now, or null when the run is over. */
  currentLeg(): RouteLeg | null {
    if (this.ended.end !== 'going' || !this.plan) return null;
    return this.plan.legs[this.idx] ?? null;
  }

  /** Seconds the trip has taken: what was used before a cut (its wait for the reflex not counted) and the time since this go began. */
  elapsedSec(): number { return this.usedBefore + (this.now() - this.startedAt) / 1000; }

  private overBudget(): boolean { return this.elapsedSec() > this.budgetSec; }

  /** The leg was walked: on to the next, redrawing the way when it is time. */
  async legDone(here: { x: number; z: number }): Promise<void> {
    const leg = this.currentLeg();
    if (!leg || !this.plan) return;
    this.legsDone++; this.progressM += leg.lengthM; this.sinceReplanM += leg.lengthM;
    if (leg.kind === 'boat') { this.boardings++; this.kinds.boat += leg.waterM ?? 0; this.kinds.land += Math.max(0, leg.lengthM - (leg.waterM ?? 0)); }
    else { const swim = leg.swimM ?? 0, unseen = leg.unseenM ?? 0; this.kinds.swim += swim; this.kinds.unseen += unseen; this.kinds.land += Math.max(0, leg.lengthM - swim - unseen); }
    this.idx++;
    if (this.overBudget()) { this.ended = { end: 'gave_up', reason: 'time' }; return; }
    const last = this.idx >= this.plan.legs.length;
    const off = Math.hypot(here.x - leg.to.x, here.z - leg.to.z) > OFF_WAY_M;
    if (last && !this.plan.horizon && !this.plan.partial) {
      // At the last waypoint: the trip is over when the goal is within a leg's reach (the caller's own go walks the last metres).
      this.ended = { end: 'arrived' };
      return;
    }
    if (last || off || this.sinceReplanM >= this.replanM) {
      await this.draw(here);
      if (this.ended.end === 'going' && this.plan!.legs.length === 0) this.ended = { end: 'arrived' };
    }
  }

  /** The leg could not be walked: its cells cost more, the way is drawn again from `here`. Ends the run after LEG_TRIES failures of one leg or TRIP_FAILS in all. */
  async legFailed(here: { x: number; z: number }): Promise<void> {
    const leg = this.currentLeg();
    if (!leg) return;
    this.fails++;
    const key = cellKey(Math.floor(leg.to.x / CELL), Math.floor(leg.to.z / CELL));
    const n = (this.legFails.get(key) ?? 0) + 1;
    this.legFails.set(key, n);
    for (const cell of leg.cells) this.penalty.set(cell, Math.min(PENALTY_MAX, (this.penalty.get(cell) ?? 1) * PENALTY_STEP));
    if (n >= LEG_TRIES) { this.ended = { end: 'gave_up', reason: 'leg_failed' }; return; }
    if (this.fails >= TRIP_FAILS) { this.ended = { end: 'gave_up', reason: 'too_many' }; return; }
    if (this.overBudget()) { this.ended = { end: 'gave_up', reason: 'time' }; return; }
    await this.draw(here);
  }

  /** A boat could not be had or used (no MOD, no wood, no way to put it in): the rest of the trip is planned without one. */
  async boatFailed(here: { x: number; z: number }): Promise<void> {
    this.boatOff = true;
    this.fails++;
    if (this.fails >= TRIP_FAILS) { this.ended = { end: 'gave_up', reason: 'too_many' }; return; }
    await this.draw(here);
  }

  /** The trip ends here for a reason outside the way (the time the act was given is out). */
  stop(reason: EndReason): void { if (this.ended.end === 'going') this.ended = { end: 'gave_up', reason }; }

  /** A reflex cut the walk and has let go: the way is drawn again from where the body stands, and nothing is counted against the trip. */
  async resume(here: { x: number; z: number }): Promise<void> {
    if (this.ended.end === 'gave_up' && this.ended.reason !== 'no_route') return;
    await this.draw(here);
  }

  carry(): Carry {
    return { goalCell: goalKey(this.goal), at: this.now(), usedSec: this.elapsedSec(), budgetSec: this.budgetSec, fails: this.fails, replans: this.replans, penalty: new Map(this.penalty), boatOff: this.boatOff,
      legFails: new Map(this.legFails), predictedSec: this.predictedSec };
  }

  summary(here: { x: number; z: number }): RouteSummary {
    const remaining = Math.round(Math.hypot(this.goal.x - here.x, this.goal.z - here.z));
    const done = this.ended.end === 'arrived';
    return {
      end: this.ended.end, ...(this.ended.reason ? { reason: this.ended.reason } : {}),
      predictedSec: Math.round(this.predictedSec), actualSec: Math.round(this.elapsedSec()), budgetSec: Math.round(this.budgetSec),
      progressM: Math.round(this.progressM), remainingM: done ? 0 : remaining, kinds: { ...this.kinds },
      legs: this.legsDone, replans: this.replans, fails: this.fails, boardings: this.boardings, resumed: this.resumed,
    };
  }
}

const WHY: Record<EndReason, string> = {
  time: '予想の 1.5 倍に 60 秒を足した時間を超えた',
  leg_failed: '同じ区間が 3 回進めなかった',
  too_many: '引き直しが 12 回になった',
  no_route: '地図の上で行き先までの道が見つからなかった',
  goal_not_reached: 'これ以上行き先に近づく道が地図に無かった',
  act_time: 'この指示に許された時間が尽きた',
  safety: 'go が安全のために止まった（理由は go の言葉のとおり）',
  dimension: '途中で別の次元へ移った',
};

/** The sentence for the head when a trip ends (the go's own words go after it). Empty when the trip went as planned and has nothing to add. */
export function routeWords(s: RouteSummary): string {
  const boat = s.boardings > 0 ? `、ボートで水の上を ${s.kinds.boat}m` : '';
  if (s.end === 'arrived') return `遠くへの道を地図で決め、${s.progressM}m を ${s.actualSec} 秒で進んだ（予想 ${s.predictedSec} 秒、引き直し ${s.replans - 1} 回${boat}）`;
  const next = s.reason === 'act_time' ? `。同じ行き先の go をもう一度出すと、今いる場所から道を引き直して続きから進む` : '';
  return `遠くへの道は ${s.progressM}m 進んだところで止めた（残り ${s.remainingM}m、${s.actualSec} 秒かかった）。理由：${WHY[s.reason ?? 'no_route']}${next}`;
}

/** One line for the body's log, without a place in it: predicted and real seconds, what the way crossed, the redraws. */
export function routeLogLine(s: RouteSummary): string {
  const ratio = s.predictedSec > 0 ? (s.actualSec / s.predictedSec).toFixed(2) : '-';
  return `longroute end=${s.end}${s.reason ? `(${s.reason})` : ''} predicted=${s.predictedSec}s actual=${s.actualSec}s ratio=${ratio} land=${s.kinds.land}m swim=${s.kinds.swim}m boat=${s.kinds.boat}m legs=${s.legs} replans=${s.replans} fails=${s.fails} boardings=${s.boardings}${s.resumed ? ' resumed' : ''} remaining=${s.remainingM}m`;
}
