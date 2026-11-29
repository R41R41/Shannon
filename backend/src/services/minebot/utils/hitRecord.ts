import { BodyMap } from '../execution/motorHosts.js';
import { harmCause } from './harm.js';
import { lifeOf } from './life.js';

/**
 * The blows the body took, as the server named them (amendment A-4): the observation's `state.combat.recentHits`, one entry per `damage_event` aimed at the body,
 * `{ at, attackerId, attackerType, damage, life }`, the last 10 seconds, 20 at most. The head used to estimate the fight from the fall of health and counted two
 * blows in one frame as one. `damage` is the fall of health that the next health update brought, shared among the blows that were waiting for it (0 when
 * nothing fell: armour, a shield); the server's own packet carries no amount.
 */
export const HIT_WINDOW_MS = 10_000;
export const HIT_MAX = 20;
/** A blow whose health update never came is closed with 0 after this long. */
const SETTLE_MS = 1_500;

/**
 * The body's own bed blast (11/29): the dragonbed MOD lays and wakes the body's bed, and the blast names no attacker, so the hit read
 * `environment` and the body said it was hurt by something it could not see (run 27). The MOD's `bed` line comes a moment after the
 * blast's `damage_event`, so a blast relabels the unnamed hits within this window on both sides.
 */
export const OWN_BLAST_MS = 1_500;
export const OWN_BED_BLAST = 'own_bed_explosion';
export interface RecentHit { at: string; attackerId: number | null; attackerType: string; damage: number; life: number }
interface Pending { hit: RecentHit; at: number }
interface HitBot {
  entity?: { id?: number };
  entities?: Record<string, { name?: string | null; type?: string | null } | undefined>;
  health?: number;
  _client?: { on?(event: string, listener: (packet: any) => void): unknown };
  on?(event: string, listener: (...args: any[]) => void): unknown;
}
export class HitRecord {
  private hits: Array<{ hit: RecentHit; at: number }> = [];
  private pending: Pending[] = [];
  private lastHealth: number | null;
  private ownBlasts: number[] = [];
  /**
   * The body's own blast damage (bedReserve's price, not a blow), kept until the act's hurt stop takes it once. The MOD's number is a credit; where a fall of
   * health was seen within OWN_BLAST_MS of it (the MOD's line and the health update arrive in either order) the credit is paired with that fall and kept
   * longer, so a check held up by the event loop still has it. A blow that fell with the blast (a dragon, a fall) is not in the credit and stays counted.
   */
  private blastCredits: Array<{ at: number; left: number }> = [];
  private healthFalls: Array<{ at: number; left: number }> = [];
  private feltBlast: Array<{ at: number; damage: number }> = [];
  constructor(private readonly bot: HitBot, private readonly now: () => number = Date.now) {
    this.lastHealth = typeof bot.health === 'number' ? bot.health : null;
    try { bot._client?.on?.('damage_event', (packet: any) => this.onDamage(packet)); } catch { /* a body without the packet */ }
    try { bot.on?.('health', () => this.onHealth()); } catch { /* the same */ }
  }
  private onDamage(packet: { entityId?: number; sourceCauseId?: number; sourceDirectId?: number }): void {
    if (!this.bot.entity || packet?.entityId !== this.bot.entity.id) return;
    const cause = Number(packet.sourceCauseId ?? 0), direct = Number(packet.sourceDirectId ?? 0);
    const id = cause > 0 ? cause - 1 : direct > 0 ? direct - 1 : null;
    const t = this.now();
    const entity = id === null ? undefined : this.bot.entities?.[id];
    // No attacker named: what the body's own state says hurt it (hot_floor@x,y,z, on_fire, wither…), never 'unknown' (run62).
    // An id no longer in the entity table (an arrow that landed, a mob that died) is `entity_gone`; the head adds ` #id` itself.
    const attackerType = entity ? String(entity.name ?? entity.type ?? 'entity_gone')
      : id !== null ? 'entity_gone' : this.ownBlastNear(t) ? OWN_BED_BLAST : harmCause(this.bot as any);
    const hit: RecentHit = { at: new Date(t).toISOString(), attackerId: id, attackerType, damage: 0, life: lifeOf(this.bot)?.number ?? 0 };
    this.hits.push({ hit, at: t });
    this.pending.push({ hit, at: t });
    this.trim(t);
  }
  private onHealth(): void {
    const health = this.bot.health;
    if (typeof health !== 'number') return;
    const drop = this.lastHealth === null ? 0 : this.lastHealth - health;
    this.lastHealth = health;
    if (drop > 0) { this.healthFalls.push({ at: this.now(), left: drop }); this.matchOwnBlast(); }
    if (drop > 0 && this.pending.length) {
      const share = Math.round((drop / this.pending.length) * 10) / 10;
      for (const entry of this.pending) entry.hit.damage = share;
      this.pending = [];
    }
  }
  private ownBlastNear(t: number): boolean { return this.ownBlasts.some(at => Math.abs(t - at) <= OWN_BLAST_MS); }
  /** The MOD fired the body's own bed: the unnamed hits around it were that blast. `damage` is the MOD's own count of the health it took. */
  noteOwnBlast(damage: number): void {
    const t = this.now();
    this.ownBlasts = [...this.ownBlasts.filter(at => t - at <= HIT_WINDOW_MS), t];
    for (const entry of this.hits) if (entry.hit.attackerId === null && Math.abs(t - entry.at) <= OWN_BLAST_MS) entry.hit.attackerType = OWN_BED_BLAST;
    if (Number.isFinite(damage) && damage > 0) { this.blastCredits.push({ at: t, left: damage }); this.matchOwnBlast(); }
  }
  /** Pairs each blast's credit with the falls of health around it (the nearest first); what is paired is the blast's felt damage. */
  private matchOwnBlast(): void {
    const t = this.now();
    this.blastCredits = this.blastCredits.filter(entry => t - entry.at <= OWN_BLAST_MS);
    this.healthFalls = this.healthFalls.filter(entry => t - entry.at <= OWN_BLAST_MS);
    this.feltBlast = this.feltBlast.filter(entry => t - entry.at <= HIT_WINDOW_MS);
    for (const credit of this.blastCredits) {
      const near = this.healthFalls.filter(fall => fall.left > 0 && Math.abs(fall.at - credit.at) <= OWN_BLAST_MS)
        .sort((a, b) => Math.abs(a.at - credit.at) - Math.abs(b.at - credit.at));
      for (const fall of near) {
        const used = Math.min(fall.left, credit.left);
        if (used <= 1e-6) continue;
        fall.left -= used; credit.left -= used;
        this.feltBlast.push({ at: t, damage: used });
        // A credit that has been met closes the fall it met (what is left of it is a blow of someone else's, and must not be paired with the next blast's credit).
        if (credit.left <= 1e-6) { credit.left = 0; fall.left = 0; break; }
      }
    }
    this.blastCredits = this.blastCredits.filter(entry => entry.left > 0);
  }
  /**
   * The own-blast damage that was felt since the last take, taken once (the same blast is never taken off twice). Only a credit paired with a fall of
   * health counts, and it is kept for the hit window so that a late check still has it. A credit with no fall yet stays where it is until OWN_BLAST_MS is up:
   * the MOD's line may come before the health update, and a check between the two must not use the credit up while the body has not lost anything
   * (the act's high-water mark would not move, and the fall that came next would read as a blow).
   */
  takeOwnBlastDamage(): number {
    this.matchOwnBlast();
    const sum = this.feltBlast.reduce((total, entry) => total + entry.damage, 0);
    this.feltBlast = [];
    return sum;
  }
  private trim(t: number): void {
    this.hits = this.hits.filter(entry => t - entry.at <= HIT_WINDOW_MS).slice(-HIT_MAX);
    this.pending = this.pending.filter(entry => t - entry.at <= SETTLE_MS);
  }
  recent(): RecentHit[] {
    this.trim(this.now());
    return this.hits.map(entry => ({ ...entry.hit }));
  }
}
/** Keyed by the native body: the act reads it through its motor port, the MOD's line and the health events write it through the body. */
const records = new BodyMap<HitRecord>();
export function installHitRecord(bot: HitBot, now?: () => number): HitRecord {
  const existing = records.get(bot);
  if (existing) return existing;
  const made = new HitRecord(bot, now);
  records.set(bot, made);
  return made;
}
export function recentHitsOf(bot: object): RecentHit[] { return records.get(bot)?.recent() ?? []; }
/** The dragonbed MOD's `bed` line for this body's own booking (dragonBedMod.ts): mark its blast as the body's own. */
export function noteOwnBedBlast(bot: object, damage: number): void { records.get(bot)?.noteOwnBlast(damage); }
export function takeOwnBedBlastDamage(bot: object): number { return records.get(bot)?.takeOwnBlastDamage() ?? 0; }
