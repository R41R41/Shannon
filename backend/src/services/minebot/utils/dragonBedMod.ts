/**
 * The server-side MOD "dragonbed" (11/29): it predicts the real dragon's head from the server's own values and lays and wakes the body's beds, as the player's own action, within the
 * body's reach. The body books it with the player command `/dragonbed reserve <count> <seconds>` (cancel: `/dragonbed cancel`) and hears the answer as one system-chat line,
 * `[dragonbed] {"ev":"...","id":N,"d":{...}}`. This file only reads those lines; the order of the booking is in primitives/bedReserve.ts.
 *
 * Lines (id is the booking's number, the same in every line of one booking):
 *   reserved   the booking is accepted (d: count, seconds, reach, minDamage, maxSelf)
 *   reserve_refused  the MOD is there but cannot serve (d.reason, a sentence of the MOD's)
 *   seated     the dragon sat down (d: phase, head [x,y,z], dragonHp)
 *   stand      where to stand to reach the head (d: x,y,z, walk, expectedHead, expectedDragon, expectedSelf, head, phase)
 *   skip       nowhere within the search reaches the head (d.reason 'nowhere_reaches', phase, head)
 *   bed        a bed was fired (d: n, count, dragonDamage, playerDamage, expectedHead, dragonHp, playerHp, playerDead, phase)
 *   burst_end  the booking ended (d: reason, fired, count, ticks, dragonHp0/1, playerHp0/1, playerDead, shots[])
 *   cancel_none  a cancel when nothing was booked
 */
import { noteOwnBedBlast } from './hitRecord.js';

export interface ModLine { ev: string; id: number | null; d: Record<string, any> }

const PREFIX = '[dragonbed] ';

/** One system-chat line as a MOD line, or null when it is not one of the MOD's. */
export function parseModLine(text: unknown): ModLine | null {
  const s = String(text ?? '');
  const at = s.indexOf(PREFIX + '{');
  if (at < 0) return null;
  try {
    const json = JSON.parse(s.slice(at + PREFIX.length));
    if (!json || typeof json.ev !== 'string') return null;
    return { ev: json.ev, id: typeof json.id === 'number' ? json.id : null, d: json.d && typeof json.d === 'object' ? json.d : {} };
  } catch { return null; }
}

/** The server's answer to a command it does not have (vanilla's own text, in the languages the client may render it in). */
export const UNKNOWN_COMMAND = /unknown or incomplete command|不明または不完全なコマンド|unknown command/iu;

/** Listens to the system chat of the body for the MOD's lines. `unknown` turns true when the server says the command does not exist. */
export class ModSession {
  private readonly lines: ModLine[] = [];
  unknown = false;
  /** The booking's id, set by the first `reserved` line. Lines of any other booking are let go. */
  id: number | null = null;
  disposed = false;
  /** The latest stand the MOD named, and whether the body is done walking to it. */
  stand: { x: number; y: number; z: number } | null = null;
  readonly listener = (text: unknown, position?: unknown) => {
    // A player's chat (mineflayer's 'chat') is never the MOD's: its lines are the server's system chat. A player saying a MOD line must not fire
    // the booking's walk, nor count as the body's damage to the dragon (goal evidence, 11/29).
    const line = position === 'chat' ? null : parseModLine(text);
    if (line) {
      if (line.ev === 'reserved') { this.id = line.id ?? this.id; this.lines.push(line); return; }
      if (line.ev === 'reserve_refused') { this.lines.push(line); return; }
      if (this.id === null || line.id === this.id) {
        // At once, not at the booking's 100 ms drain: the blast's hit and the act's hurt stop read it within a moment (run 27).
        if (line.ev === 'bed') {
          noteOwnBedBlast(this.bot, Number(line.d.playerDamage));
          for (const heard of modBedHitListeners.get(this.bot) ?? []) { try { heard(Number(line.d.dragonDamage)); } catch { /* a listener's fault is its own */ } }
        }
        this.lines.push(line);
      }
      return;
    }
    if (UNKNOWN_COMMAND.test(String(text ?? ''))) this.unknown = true;
  };
  constructor(private readonly bot: any) { bot.on?.('messagestr', this.listener); }
  /** Whether a line of this kind is waiting. */
  has(ev: string): boolean { return this.lines.some(line => line.ev === ev); }
  /** The reason of a refusal that is waiting. */
  refusal(): string { return String(this.lines.find(line => line.ev === 'reserve_refused')?.d.reason ?? ''); }
  /** The lines that came since the last take, oldest first. */
  take(): ModLine[] { return this.lines.splice(0, this.lines.length); }
  dispose() { if (this.disposed) return; this.disposed = true; this.bot.removeListener?.('messagestr', this.listener); }
}

/**
 * Who hears the MOD's `bed` lines of this body's own booking, with the damage the dragon took (goal evidence: the MOD's bed is the body's own,
 * laid and woken as the player's action, but it passes neither `activateBlock` nor the bed-use watch, so run 27 killed the dragon and the body
 * never counted a blow of its own). Returns the way to stop hearing.
 */
const modBedHitListeners = new WeakMap<object, Set<(dragonDamage: number) => void>>();
export function onModBedHit(bot: object, heard: (dragonDamage: number) => void): () => void {
  let set = modBedHitListeners.get(bot);
  if (!set) { set = new Set(); modBedHitListeners.set(bot, set); }
  set.add(heard);
  return () => { modBedHitListeners.get(bot)?.delete(heard); };
}

/** When the MOD was found missing on this server connection (a later booking does not ask again until this passes). */
const missingUntil = new WeakMap<object, number>();
export const MOD_MISSING_MS = 120_000;
export const modMayBePresent = (bot: any, now = Date.now()) => now >= (missingUntil.get(bot) ?? 0);
export const noteModMissing = (bot: any, now = Date.now()) => { missingUntil.set(bot, now + MOD_MISSING_MS); };
export const noteModPresent = (bot: any) => { missingUntil.delete(bot); };

/** The MOD's reason a booking ended, in plain words ("...ので終わった" goes after it, `ok` is whether it is a normal end). */
export function modEndWords(reason: string): { text: string; ok: boolean; code: string } {
  switch (reason) {
    case 'done': return { text: '予約した回数を撃ち切って終わった', ok: true, code: 'reserve_done' };
    case 'timeout': return { text: '時間が来て終わった', ok: true, code: 'reserve_time_limit' };
    case 'dragon_gone': return { text: '竜が倒れた（いなくなった）ので終わった', ok: true, code: 'reserve_dragon_down' };
    case 'cancelled': case 'stopped': return { text: '取り消されて終わった', ok: true, code: 'reserve_cancelled' };
    case 'player_dead': return { text: '体が死んだので終わった', ok: false, code: 'reserve_died' };
    case 'player_offline': return { text: 'サーバーから体が見えなくなったので終わった', ok: false, code: 'reserve_offline' };
    case 'no_bed': return { text: '持ち物のベッドを使い切って終わった', ok: false, code: 'reserve_no_bed' };
    case 'place_failed': return { text: 'ベッドを 5 回続けて置けなかったので終わった', ok: false, code: 'reserve_place_failed' };
    default: return { text: `サーバー側の仕掛けが「${reason}」で終えた`, ok: false, code: 'reserve_mod_ended' };
  }
}

const n1 = (value: unknown) => Math.round(Number(value) * 10) / 10;

/** One fired bed as a sentence for the ledger. */
export function modShotWords(d: Record<string, any>): string {
  const seat = Number(d.phase) >= 5 && Number(d.phase) <= 7 ? '竜が座っている間に' : '竜が飛び立つ時に';
  return `${d.n} 発目（${seat}）: 竜の体力が ${n1(d.dragonDamage)} 減って ${n1(d.dragonHp)} になった。自分の傷は ${n1(d.playerDamage)}（体力 ${n1(d.playerHp)}）`;
}
