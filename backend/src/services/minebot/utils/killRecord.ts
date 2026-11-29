/**
 * The deaths the body caused (11/30): `state.combat.ownKills`, one entry `{ id, name, at }` per creature that the body hit and that the server then showed
 * dying, the last 30 seconds. The head says "killed" only for what is listed here: its own reading of "a threat that was near is gone from the frame" was
 * true for a creeper that blew up, an enderman that teleported, a blaze out of sight and a piglin another player struck (11/29: 42 "killed" lines, 16 of
 * them with no kill of the body's own reported by its hands in the 45 seconds before).
 *
 * Two signals only, both the server's: who hurt a creature (`damage_event`, the packet that names a cause, as utils/hitRecord reads it for the body) and
 * that it died (`entityDead`, the server's death animation of a creature the body can see). Out of the list are by construction:
 *   - a creature gone from the entity list, far off or teleported (no death animation), and a creeper that exploded (it is removed, not killed);
 *   - a creature struck last by somebody else (a player, a mob): the last blow before the death names its causer, and only the body's own counts;
 *   - a creature the body never struck, or struck more than OWN_KILL_WINDOW_MS before it died.
 *
 * A death after a blow with no causer named (fire, a fall, lava, a burn, poison) counts as the body's when the body's last blow on it was within
 * OWN_KILL_WINDOW_MS: the game's own rule for who gets the credit (a creature hurt by a player within 100 ticks drops what a kill drops and gives the player the
 * experience), so a blaze lit by a hit or an enderman knocked into lava a moment later is a kill of the body's. The window is the game's, 5 seconds; the
 * 11/29 records (black box, the server's own log, the hands' texts) hold no creature id with a death time to measure it again (the server's log has no death of a
 * creature, and ended at 18:06:55), so it was not tuned on them.
 */
export const OWN_KILL_WINDOW_MS = 5_000;
/** How long a kill stays in the list. */
export const OWN_KILL_KEEP_MS = 30_000;
/** The most blows remembered at once (the oldest go first). */
const BLOWS_MAX = 512;

export interface OwnKill { id: number; name: string; at: number }
interface Blow { at: number; /** 'me': the body; 'other': a causer that is not the body; 'none': no causer named. */ by: 'me' | 'other' | 'none'; ownAt: number | null }
interface KillBot {
  entity?: { id?: number };
  _client?: { on?(event: string, listener: (packet: any) => void): unknown };
  on?(event: string, listener: (...args: any[]) => void): unknown;
}

export class KillRecord {
  private blows = new Map<number, Blow>();
  private kills: Array<OwnKill> = [];
  constructor(private readonly bot: KillBot, private readonly now: () => number = Date.now) {
    try { bot._client?.on?.('damage_event', (packet: any) => this.onDamage(packet)); } catch { /* a body without the packet */ }
    try { bot.on?.('entityDead', (entity: any) => this.onDead(entity)); } catch { /* the same */ }
    // Entity ids mean something only in the world they were given in: a new dimension and a new connection start empty.
    for (const event of ['respawn', 'end']) { try { bot.on?.(event, () => { this.blows.clear(); }); } catch { /* the same */ } }
  }
  private onDamage(packet: { entityId?: number; sourceCauseId?: number; sourceDirectId?: number }): void {
    const me = this.bot.entity?.id;
    const victim = Number(packet?.entityId);
    if (!Number.isSafeInteger(victim) || victim === me) return;
    const cause = Number(packet.sourceCauseId ?? 0), direct = Number(packet.sourceDirectId ?? 0);
    const causer = cause > 0 ? cause - 1 : direct > 0 ? direct - 1 : null;
    const t = this.now();
    const by: Blow['by'] = causer === null ? 'none' : causer === me ? 'me' : 'other';
    const before = this.blows.get(victim);
    // The body's last blow is kept through blows of the environment (the fire that came of it), and replaced by its next.
    const ownAt = by === 'me' ? t : before?.ownAt ?? null;
    this.blows.delete(victim);
    this.blows.set(victim, { at: t, by, ownAt });
    if (this.blows.size > BLOWS_MAX) this.blows.delete(this.blows.keys().next().value!);
  }
  private onDead(entity: any): void {
    const id = Number(entity?.id);
    if (!Number.isSafeInteger(id)) return;
    const blow = this.blows.get(id);
    this.blows.delete(id);
    if (!blow || blow.ownAt === null) return;
    const t = this.now();
    // Struck last by another causer: theirs. Struck last by the environment: the body's only while its own blow is within the window.
    if (blow.by === 'other') return;
    if (t - blow.ownAt > OWN_KILL_WINDOW_MS) return;
    this.kills.push({ id, name: String(entity?.name ?? entity?.displayName ?? entity?.type ?? 'unknown'), at: t });
    this.trim(t);
  }
  private trim(t: number): void { this.kills = this.kills.filter(kill => t - kill.at <= OWN_KILL_KEEP_MS); }
  recent(): OwnKill[] {
    this.trim(this.now());
    return this.kills.map(kill => ({ ...kill }));
  }
}
const records = new WeakMap<object, KillRecord>();
export function installKillRecord(bot: KillBot, now?: () => number): KillRecord {
  const existing = records.get(bot);
  if (existing) return existing;
  const made = new KillRecord(bot, now);
  records.set(bot, made);
  return made;
}
export function ownKillsOf(bot: object): OwnKill[] { return records.get(bot)?.recent() ?? []; }
