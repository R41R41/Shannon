import { Vec3 } from 'vec3';
import { bedBurstStopWords } from '../bedBurst.js';
import { nativeActionHost } from '../../execution/ActionExecution.js';
import { bedBurstWorld } from '../bedBurstRuntime.js';
import { landingEtaSeconds, landingZone, landingZoneHit, PART_WORDS, routeThroughZone, windowVerdict } from '../dragonLandingZone.js';
import { dragonPhaseOf, endDragonOf, isEnd } from '../dragonState.js';
import { feetCell } from '../localMap.js';
import { entityHealth } from '../mapMarks.js';
import { probeBedsite } from '../probeBedsite.js';
import { planFromBody } from '../routeBudget.js';
import type { P3 } from '../dragonParts.js';
import { bedBurst } from './bedBurst.js';
import { HandCut } from './fight.js';
import { go } from './go.js';
import { place } from './place.js';
import { inventoryCount, StepStopped, wait, waitUntil, type StepContext, type StepOutcome } from './common.js';
import { modEndWords, modMayBePresent, modShotWords, ModSession, noteModMissing, noteModPresent } from '../dragonBedMod.js';

/**
 * bed_reserve: the head hands the bed burst to the body (the 21st run, 11/28: the dragon's descent leaves about five seconds, the head's turn took eleven, and the body walked to the
 * burst's place just as the dragon landed). The head decides once that the bed is to be used, how many explosions it wants and for how long; the rest is the body's, through every
 * descent in that time: it watches the dragon's phase, and when the dragon starts down it reads the bedsite itself, counts whether the walk to the place is done in time and keeps out of
 * where the landed dragon's wings, neck and head reach, goes to the place, lays the shield of obsidian, fires the beds (bed_burst, with all its own checks) and walks back. A descent
 * it cannot make is let go with the reason said, and the next one is waited for. Nothing here chooses a new fight: the placing, the checks and the firing are the existing parts.
 *
 * With the server-side MOD (dragonbed, 11/29) the booking is handed to it instead (see the "mod" parts below): the MOD predicts the real head from the server's own values and lays and
 * wakes the beds as the body's own action within the body's reach, only while the dragon sits; the body walks to the stand the MOD names when the head is out of reach. The MOD is found by
 * asking (the booking command is its own proof); where it is not there, everything above works as it did.
 */
export interface BedReserveArgs { count: number; seconds: number }
const PER_APPROACH_MAX = 5;
/** A descent a reflex cut off is tried again (the dragon still coming down) at most this many times. */
const ATTEMPTS_PER_APPROACH = 3;
/** A booking with less time left than this is not started again after a reflex (a descent cannot be made in it). */
const MIN_RESUME_MS = 8000;
/** The mark the body puts on a cut booking just before it starts the act again holds this long: a mark that nobody used (the act never began) must not turn a later, new booking into a resumed one. */
const RESUME_MARK_MS = 10_000;

interface Window { n: number; result: 'fired' | 'skipped' | 'failed'; text: string }
/**
 * `suspended`: a reflex took the body from the act that held the booking (the act's lease is cut, so the act ends), and the booking is kept here with what is left of it.
 * The body (NativeCommonFcaBody) waits for the reflex to let go and starts the act again (`resumeBedReserve`), and the booking goes on with the count and the time that were left.
 */
interface Reservation {
  count: number; fired: number; windows: Window[]; cancelled: boolean; startedAt: number; until: number;
  handled: Set<string>; attempts: Map<string, number>; home: { x: number; y: number; z: number } | null;
  healthAtStart: number | null; lastHealth: number | null; suspended: boolean; resumeBy: number; resumes: number;
  /** The booking at the MOD (null: the body's own way). `modBase`: the fired count when the MOD booking began (its `n` counts from there). */
  mod: ModSession | null; modBase: number; modEnded: boolean; modWalks: number; modSkips: number;
}
const reservations = new WeakMap<object, Reservation>();
/** The stops that mean a reflex has the body (the act's own codes for it): the booking waits for it. Every other stop (the head's cancel, the time, stopIf, a hit) ends the booking. */
const isReflexStop = (why: unknown) => why === 'interrupted_by_reflex' || why === 'reflex';

/** Tells the MOD to stop (when it is still booked) and stops listening. */
function releaseMod(bot: any, state: Reservation): void {
  const mod = state.mod;
  if (!mod) return;
  if (!state.modEnded && !mod.disposed) { try { bot.chat?.('/dragonbed cancel'); } catch { /* the server may be gone */ } }
  mod.dispose();
  state.mod = null;
}

/** Books the burst at the MOD. Returns the session when the MOD said it has the booking; null (with why) when it is not there or cannot serve. */
async function bookWithMod(ctx: StepContext, host: any, count: number, seconds: number): Promise<{ session: ModSession | null; why: string }> {
  const session = new ModSession(host);
  try {
    host.chat?.(`/dragonbed reserve ${Math.max(1, Math.min(20, count))} ${Math.max(1, Math.min(900, seconds))}`);
    await waitUntil(ctx, () => session.unknown || session.has('reserved') || session.has('reserve_refused'), 2500, 50);
    if (session.has('reserved')) {
      session.take();
      noteModPresent(host);
      return { session, why: '' };
    }
    noteModMissing(host);
    const why = session.has('reserve_refused') ? `サーバー側の仕掛けが予約を断った（${String(session.refusal())}）` : 'サーバー側の仕掛けは入っていない（コマンドの返事が無かった）';
    session.dispose();
    return { session: null, why };
  } catch (error) { session.dispose(); throw error; }
}

const round1 = (value: number) => Math.round(value * 10) / 10;
const cellKey = (p: P3) => `${p.x},${p.y},${p.z}`;
const durable = (read: (p: P3) => any, p: P3) => ['obsidian', 'bedrock'].includes(read(p)?.name ?? '');
const countOf = (bot: any, pattern: RegExp) => (bot.inventory?.items?.() ?? []).filter((item: any) => pattern.test(item.name)).reduce((sum: number, item: any) => sum + (item.count ?? 0), 0);

/** Why the bedsite could not be read, in plain words. */
function bedsiteWhy(code: string, text: string): string {
  switch (code) {
    case 'packet_history_pending': return '竜の動きをまだ十分に見られなかった';
    case 'current_phase2_required': return '読もうとした時には、竜はもう降りる途中ではなかった';
    case 'landing_target_unread': return '止まり木の中央の列がまだ読み込まれていない';
    case 'no_layout_within_twelve': return `今の黒曜石の数では、ベッドを置ける配置を組めなかった（${String(text).replace(/^bedsite を読めなかった。/u, '')}）`;
    case 'materials_changed': return '読んでいる間に黒曜石の数が減り、配置が組めなくなった';
    case 'approach_changed': return '読んでいる間に竜が降りる進入が変わった';
    case 'computation_budget': return '配置の計算が時間内に終わらなかった';
    default: return `ベッドの置き場所を読めなかった（${code}）`;
  }
}

/** Why the act stopped a booking that is not kept, in plain words (a reason the sentence goes on from: "...ので終わった"). */
function stopWords(why: string): string {
  switch (why) {
    case 'damage_taken': return '被弾で体力が 4 以上減った';
    case 'stop_if_hp': return '体力が、頭の決めた止める線を下回った';
    case 'stop_if_hostile': return '頭の決めた止める条件にある敵が近づいた';
    case 'cancelled': return '命令が取り消された';
    case 'died': return '体が死んだ';
    case 'dimension_changed': return '次元が変わった';
    case 'fell': return '体が落ちた';
    case 'timeout': return '命令の時間が尽きた';
    case 'disconnected': return 'サーバーとの接続が切れた';
    case 'inventory_full': return '持ち物がいっぱいになった';
    default: return '命令にある別の止める条件が働いた';
  }
}

/** Why a cut booking will not be started again, in plain words, or null when nothing of this kind holds (the body writes it where the booking ends). */
export function bedReserveNotResumedWhy(bot: any): string | null {
  const held = reservations.get(nativeActionHost(bot) as object);
  if (!held?.suspended) return null;
  if (held.cancelled) return '取り消されたため';
  if (held.fired >= held.count) return '予約した回数を撃ち切ったため';
  if (held.until - Date.now() < MIN_RESUME_MS) return `残りが ${Math.floor(MIN_RESUME_MS / 1000)} 秒に満たず、再開しても竜の降下に間に合わないため`;
  return null;
}

/** Cancels the reservation of this body, if one is running (the hand `bed_reserve` with `on: false`): its loop ends at its next look. */
export function cancelBedReserve(bot: any): StepOutcome {
  const host = nativeActionHost(bot) as object;
  const held = reservations.get(host);
  if (!held) return { ok: true, goal: 'already', text: 'ベッド爆破の予約は動いていなかった（取り消すものは無かった）' };
  held.cancelled = true;
  // A booking a reflex had cut and that waits to start again has no loop to see the mark: it is let go here.
  if (held.suspended) { releaseMod(host, held); reservations.delete(host); }
  return { ok: true, text: `ベッド爆破の予約を取り消した（ここまでに撃った回数 ${held.fired}）` };
}

/** What is left of a booking that a reflex cut off and that is worth starting again (the body asks this after the act ends), or null. */
export function suspendedBedReserve(bot: any): { left: number; fired: number; leftSeconds: number } | null {
  const held = reservations.get(nativeActionHost(bot) as object);
  if (!held?.suspended || held.cancelled) return null;
  const leftMs = held.until - Date.now();
  if (leftMs < MIN_RESUME_MS || held.fired >= held.count) return null;
  return { left: held.count - held.fired, fired: held.fired, leftSeconds: Math.floor(leftMs / 1000) };
}

/** The body is starting the act again after the reflex: the next `bed_reserve` goes on with the booking that was cut, not a new one. */
export function resumeBedReserve(bot: any): boolean {
  const held = reservations.get(nativeActionHost(bot) as object);
  if (!held?.suspended || held.cancelled) return false;
  held.resumeBy = Date.now() + RESUME_MARK_MS; held.resumes += 1;
  return true;
}

/** The body will not start the booking again (no time, the command was cancelled): it is forgotten. */
export function dropBedReserve(bot: any): void {
  const host = nativeActionHost(bot) as object;
  const held = reservations.get(host);
  if (held?.suspended) { releaseMod(host, held); reservations.delete(host); }
}

export async function bedReserve(ctx: StepContext, args: BedReserveArgs): Promise<StepOutcome> {
  const bot = ctx.bot, host: any = nativeActionHost(bot);
  const count = Math.floor(args.count), seconds = args.seconds;
  if (!isEnd(host)) return { ok: false, reason: 'not_in_end', text: 'ベッド爆破の予約: エンドでしか使えない' };
  // A booking a reflex cut off, started again by the body once the reflex let go, goes on as it was; any other booking already there stops a new one (a stale cut one is replaced).
  const kept = reservations.get(host);
  let resumed = false;
  if (kept) {
    if (kept.suspended && Date.now() < kept.resumeBy && !kept.cancelled && Date.now() < kept.until) resumed = true;
    else if (kept.suspended) reservations.delete(host);
    else return { ok: false, reason: 'already_reserved', text: 'ベッド爆破の予約は、すでに動いている（取り消してから出し直す）' };
  }
  const beds = countOf(host, /_bed$/u);
  if (beds < 1) { reservations.delete(host); return { ok: false, reason: 'missing_item', text: 'ベッド爆破の予約: ベッドを 1 個も持っていない' }; }
  const obsidian = inventoryCount(host, 'obsidian');
  const dragonAtStart = endDragonOf(host);
  const healthNow = dragonAtStart ? entityHealth(host, dragonAtStart) : null;
  const state: Reservation = resumed ? kept! : { count, fired: 0, windows: [], cancelled: false, startedAt: Date.now(), until: Date.now() + seconds * 1000,
    handled: new Set(), attempts: new Map(), home: feetCell(host), healthAtStart: healthNow, lastHealth: healthNow, suspended: false, resumeBy: 0, resumes: 0,
    mod: null, modBase: 0, modEnded: false, modWalks: 0, modSkips: 0 };
  state.suspended = false; state.resumeBy = 0;
  reservations.set(host, state);
  const until = Math.min(ctx.deadline - 3000, state.until);
  const home = state.home;
  const handled = state.handled;
  bedBurstWorld(host); // the world that watches the dragon's packets is put in now, so that a descent that starts later has its history from the first of it
  const healthAtStart = state.healthAtStart;
  let lastHealth = state.lastHealth;
  // The MOD: a booking that is cut by a reflex keeps its place at the MOD, and goes on there; any other starts with asking.
  let modNote = '';
  if (resumed && state.mod && !state.mod.disposed) state.mod.stand = null;
  else if (typeof host.chat === 'function' && modMayBePresent(host)) {
    const booked = await bookWithMod(ctx, host, state.count - state.fired, Math.floor((until - Date.now()) / 1000)).catch(error => { reservations.delete(host); throw error; });
    if (booked.session) { state.mod = booked.session; state.modBase = state.fired; state.modEnded = false; } else modNote = booked.why;
  }
  ctx.progress?.(state.mod ? 'ベッド爆破を予約した。サーバー側の仕掛けに渡した（竜が座ったら、頭の本当の位置から計算して撃つ。届かない時は立ち位置を教えてくれるので、そこへ歩く）'
    : resumed
    ? `ベッド爆破の予約を、反射が終わったので再開した（残り ${state.count - state.fired} 回、あと約 ${Math.max(0, Math.round((until - Date.now()) / 1000))} 秒）`
    : `ベッド爆破を予約した。竜が降りて来たら体が自分で撃つ（ベッド ${beds} 個、黒曜石 ${obsidian} 個）`);

  const summary = (ending: string): string => {
    if (state.mod || state.modBase > 0 || state.windows.some(w => w.text.includes('発目'))) {
      const lines = [`ベッド爆破の予約は${ending}。撃った回数 ${state.fired}（予約は ${state.count} 回まで）。撃ったのはサーバー側の仕掛けで、竜の頭の本当の位置から計算して、私のベッドを私の手の届く範囲で置いて起こした`];
      if (state.resumes > 0) lines.push(`途中で反射が体を動かしたのは ${state.resumes} 回。予約はサーバー側で続いていた`);
      if (healthAtStart !== null && lastHealth !== null) lines.push(`竜の体力は ${healthAtStart} から ${lastHealth} になった（${round1(healthAtStart - lastHealth)} 減った）`);
      const shots = state.windows.filter(w => w.result === 'fired');
      if (shots.length) lines.push(shots.map(w => w.text).join('。'));
      else lines.push('予約の間に、頭に届いて撃てた場面は無かった');
      if (state.modWalks > 0) lines.push(`頭に届かず、教わった立ち位置へ歩いたのは ${state.modWalks} 回`);
      if (state.modSkips > 0) lines.push(`どこに立っても届かなかったと言われたのは ${state.modSkips} 回`);
      lines.push(`手持ちは今、ベッド ${countOf(host, /_bed$/u)} 個、黒曜石 ${inventoryCount(host, 'obsidian')} 個`);
      return lines.join('。');
    }
    const lines = [`ベッド爆破の予約は${ending}。撃った回数 ${state.fired}（予約は ${state.count} 回まで）`];
    if (state.resumes > 0) lines.push(`途中で反射が体を動かしたのは ${state.resumes} 回。そのたびに予約は止まり、反射が終わった後に、体がその場で見張りを再開した`);
    if (healthAtStart !== null && lastHealth !== null) lines.push(`竜の体力は ${healthAtStart} から ${lastHealth} になった（${round1(healthAtStart - lastHealth)} 減った）`);
    const fired = state.windows.filter(w => w.result === 'fired').length, skipped = state.windows.filter(w => w.result !== 'fired');
    if (fired) lines.push(`撃った降下 ${fired} 回: ${state.windows.filter(w => w.result === 'fired').map(w => w.text).join('。')}`);
    if (skipped.length) lines.push(`見送った・うまくいかなかった降下 ${skipped.length} 回: ${skipped.map(w => `${w.n} 回目は、${w.text}`).join('。')}`);
    if (!state.windows.length) lines.push('予約の間に、竜が降りて来る場面は無かった');
    lines.push(`手持ちは今、ベッド ${countOf(host, /_bed$/u)} 個、黒曜石 ${inventoryCount(host, 'obsidian')} 個`);
    return lines.join('。');
  };
  const progress = () => ({ unit: 'item' as const, done: state.fired, left: Math.max(0, state.count - state.fired) });
  const outcome = (ending: string, ok: boolean, code: string): StepOutcome => ({ ok, code, ...(ok ? {} : { reason: code }), text: summary(ending), progress: progress() });
  const record = (result: Window['result'], text: string) => { state.windows.push({ n: state.windows.length + 1, result, text }); ctx.progress?.(`ベッド爆破 ${state.windows.length} 回目の降下: ${text}`); };

  /** The MOD does the firing; the body drains its lines, walks to the stand it names, and says what came of it. */
  const runMod = async (mod: ModSession): Promise<StepOutcome> => {
    const stoppedAbove = () => { if (ctx.stop.aborted) throw new StepStopped(String(ctx.stop.reason ?? 'stopped')); };
    for (;;) {
      for (const line of mod.take()) {
        const d = line.d;
        if (line.ev === 'seated') ctx.progress?.(`竜が座った（体力 ${round1(Number(d.dragonHp))}）。サーバー側の仕掛けが撃てる場所を探している`);
        else if (line.ev === 'stand') mod.stand = { x: Math.floor(Number(d.x)), y: Math.floor(Number(d.y)), z: Math.floor(Number(d.z)) };
        else if (line.ev === 'skip') { state.modSkips += 1; mod.stand = null; ctx.progress?.('座った竜の頭に、周りのどこに立っても届かない（待つ）'); }
        else if (line.ev === 'bed') {
          state.fired = Math.max(state.fired, state.modBase + Number(d.n));
          if (Number.isFinite(Number(d.dragonHp))) lastHealth = round1(Number(d.dragonHp));
          mod.stand = null;
          record('fired', modShotWords(d));
        } else if (line.ev === 'burst_end') {
          state.modEnded = true;
          state.fired = Math.max(state.fired, state.modBase + Number(d.fired ?? 0));
          if (Number.isFinite(Number(d.dragonHp1)) && Number(d.dragonHp1) >= 0) lastHealth = round1(Number(d.dragonHp1));
          const end = modEndWords(String(d.reason ?? ''));
          return outcome(end.text, d.reason === 'timeout' ? state.fired >= state.count : end.ok, end.code);
        }
      }
      if (state.cancelled) return outcome('取り消された', true, 'reserve_cancelled');
      if (Date.now() >= until) return outcome(state.fired > 0 ? '時間が来て終わった' : '時間が来たが、一度も撃てなかった', state.fired >= state.count, 'reserve_time_limit');
      const stand = mod.stand;
      if (stand) {
        mod.stand = null;
        const feet = feetCell(host);
        if (feet && !(feet.x === stand.x && feet.y === stand.y && feet.z === stand.z)) {
          state.modWalks += 1;
          ctx.progress?.(`頭に届かない。サーバー側の仕掛けが言う立ち位置 (${stand.x},${stand.y},${stand.z}) へ歩く`);
          const walked = await go(ctx, { goals: [stand], range: 0.5, seconds: 8, sprint: 'auto' }).catch(error => { if (error instanceof StepStopped) throw error; return null; });
          stoppedAbove();
          if (!walked?.ok) ctx.progress?.(`立ち位置へ歩く途中で止まった（${walked?.text ?? '歩けなかった'}）。次に教えられた立ち位置へ行く`);
          continue;
        }
      }
      await wait(ctx, 100);
    }
  };

  try {
    if (state.mod) return await runMod(state.mod);
    if (modNote) ctx.progress?.(`ベッド爆破: ${modNote}。体が自分で撃つ（これまでと同じ）`);
    while (Date.now() < until) {
      if (state.cancelled) return outcome('取り消された', true, 'reserve_cancelled');
      if (state.fired >= state.count) return outcome('済んだ', true, 'reserve_done');
      const dragon = endDragonOf(host);
      if (!dragon) { await wait(ctx, 200); continue; }
      const phase = dragonPhaseOf(host, dragon);
      const health = entityHealth(host, dragon);
      if (health !== null) lastHealth = health;
      if (phase === 9 || (health !== null && health <= 0)) return outcome('竜が倒れたので終わった', true, 'reserve_dragon_down');
      const world = bedBurstWorld(host), receipt = world.dragon(dragon.id);
      const key = receipt ? `${dragon.id}:${receipt.approach}` : '';
      if (phase !== 2 || !receipt || handled.has(key)) { await wait(ctx, 100); continue; }
      handled.add(key);
      let window: Awaited<ReturnType<typeof oneApproach>>;
      try { window = await oneApproach(ctx, host, dragon.id, Math.min(PER_APPROACH_MAX, state.count - state.fired), until, home, state); }
      catch (error) {
        // A reflex took the body in the middle of the descent: what was fired stays counted, and the descent is tried again after the reflex while the dragon is still coming down.
        if (error instanceof StepStopped && isReflexStop(error.why)) {
          const done = Number((error as { progress?: { done?: number } }).progress?.done ?? 0);
          if (done > 0) state.fired += done;
          const tries = (state.attempts.get(key) ?? 0) + 1;
          state.attempts.set(key, tries);
          if (done === 0 && tries < ATTEMPTS_PER_APPROACH) handled.delete(key);
          record('skipped', `反射が体を動かしたため、この降下は途中で止まった${done > 0 ? `（撃てたのは ${done} 回）` : ''}`);
        }
        throw error;
      }
      record(window.result, window.text);
      state.fired += window.fired;
      if (window.fired > 0 || window.result === 'failed') { const after = endDragonOf(host); if (after) { const h = entityHealth(host, after); if (h !== null) lastHealth = h; } }
    }
    return outcome(state.fired > 0 ? '時間が来て終わった' : '時間が来たが、一度も撃てなかった', state.fired >= state.count, 'reserve_time_limit');
  } catch (error) {
    if (error instanceof StepStopped) {
      // A reflex has the body: the act ends (its lease is cut), but the booking is kept with what is left of it, and the body starts the act again when the reflex lets go.
      const reflex = isReflexStop(error.why);
      const worth = reflex && !state.cancelled && state.fired < state.count && Date.now() < state.until - MIN_RESUME_MS;
      if (worth) {
        state.suspended = true; state.lastHealth = lastHealth;
        const leftSeconds = Math.max(0, Math.floor((state.until - Date.now()) / 1000));
        throw Object.assign(new HandCut(error.why, `ベッド爆破の予約は反射のため止まった。残りは ${state.count - state.fired} 回・あと約 ${leftSeconds} 秒。この予約だけの命令なら、体は反射が終わった後にその場で見張りを再開する（再開できなかった時は、その理由をこの後に書く。この残りで予約し直せる）`), { progress: progress() });
      }
      // The booking ends here: the head is told why, in plain words, together with what was done.
      const ending = state.cancelled ? '取り消されて終わった'
        : state.fired >= state.count ? '予約した回数を撃ち切って終わった'
        : reflex ? `反射が体を動かし、残りが ${Math.floor(MIN_RESUME_MS / 1000)} 秒に満たないため、再開しても降下に間に合わないので終わった`
        : `${stopWords(String(error.why))}ので終わった`;
      throw Object.assign(new HandCut(error.why, summary(ending)), { progress: progress() });
    }
    throw error;
  } finally { if (!state.suspended) { releaseMod(host, state); reservations.delete(host); } }
}

/** One descent of the dragon: read, count, walk, lay, fire, walk back. Returns what came of it, in words. */
async function oneApproach(ctx: StepContext, host: any, id: number, want: number, until: number, home: { x: number; y: number; z: number } | null, state: Reservation):
  Promise<{ result: Window['result']; text: string; fired: number }> {
  const target = `#${id}`;
  const skip = (why: string) => ({ result: 'skipped' as const, text: why, fired: 0 });
  const world = bedBurstWorld(host);
  // 1. the bedsite, read again while the dragon's packets are still too few
  let site: any = null;
  const readUntil = Date.now() + 3000;
  for (;;) {
    if (state.cancelled) return skip('取り消された');
    if (dragonPhaseOf(host, endDragonOf(host)) !== 2) return skip('読む前に竜が降りる進入を終えた');
    site = await probeBedsite(host, target);
    if (site?.ready) break;
    if (site?.code !== 'packet_history_pending' || Date.now() >= readUntil) return skip(bedsiteWhy(String(site?.code ?? ''), String(site?.text ?? '')));
    await wait(ctx, 100);
  }
  // 2. the layout to use, the cells to lay, and the way to the stand
  const read = (p: P3) => host.blockAt(new Vec3(p.x, p.y, p.z));
  const option = site.options?.[0];
  if (!option) return skip('読んだ配置が 1 つも無かった');
  const cells: P3[] = [...new Map([...(site.footing ?? []), ...(site.screen ?? []), ...(option.supports ?? [])].map((p: P3) => [cellKey(p), p])).values()]
    .filter((p: P3) => !durable(read, p)).sort((a, b) => a.y - b.y);
  const obsidian = inventoryCount(host, 'obsidian');
  if (cells.length > obsidian) return skip(`遮蔽に黒曜石が ${cells.length} 個要るが、${obsidian} 個しか持っていない`);
  const stand = { x: Math.floor(site.stand.x), y: Math.floor(site.stand.y), z: Math.floor(site.stand.z) };
  const feet = feetCell(host);
  if (!feet) return skip('今いるマスが読めなかった');
  const dragon = host.entities?.[id], receipt = world.dragon(id);
  const landing = site.landingTarget as P3;
  const zone = landingZone(landing);
  const standPart = landingZoneHit(zone, { x: stand.x + 0.5, y: stand.y, z: stand.z + 0.5 });
  const plan = planFromBody(host, [stand]);
  const eta = receipt ? landingEtaSeconds(receipt.history, landing) : null;
  const through = plan && plan.status === 'success' ? routeThroughZone(feet, plan.steps, zone) : null;
  const first = through?.cells[0];
  const verdict = windowVerdict({
    eta: eta?.seconds ?? null, walkSeconds: plan?.totals.seconds ?? 0, workSeconds: round1(cells.length * 0.5 + 0.5), zoneClearAt: through?.clearAt ?? 0,
    zoneWhere: first ? `${PART_WORDS[first.part]}` : undefined, digs: plan?.totals.dig, lays: plan?.totals.place,
    blocked: standPart ? `立ち位置 (${stand.x},${stand.y},${stand.z}) そのものが、着地した竜の${PART_WORDS[standPart]}の届く高さにある`
      : !plan || plan.status !== 'success' ? `立ち位置 (${stand.x},${stand.y},${stand.z}) までの歩く道が組めなかった（${plan?.why ?? plan?.status ?? '計画なし'}）` : null,
  });
  if (!verdict.go) return skip(verdict.why);
  ctx.progress?.(`ベッド爆破: 立ち位置 (${stand.x},${stand.y},${stand.z}) へ行く（${verdict.why}）`);
  // 3. the walk, the shield, the burst
  const walked = await go(ctx, { goals: [stand], range: 0.5, seconds: Math.max(8, Math.min(30, Math.ceil((plan!.totals.seconds) * 2 + 4))), sprint: 'auto' });
  // A stop from above (a reflex's lease, the act's stop) is not a failure of the walk: it goes up as a stop, so that the booking can wait for the reflex.
  const stoppedAbove = () => { if (ctx.stop.aborted) throw new StepStopped(String(ctx.stop.reason ?? 'stopped')); };
  if (!walked.ok) { stoppedAbove(); return { result: 'failed', text: `立ち位置へ歩く途中で止まった（${walked.text}）`, fired: 0 }; }
  if (cells.length) {
    const laid = await place(ctx, { block: 'obsidian', at: cells });
    if (!laid.ok) { stoppedAbove(); return { result: 'failed', text: `遮蔽の黒曜石を置く途中で止まった（${laid.text}）`, fired: 0 }; }
  }
  const at = [option.foot, option.head].map((p: P3) => ({ x: p.x, y: p.y, z: p.z }));
  const bedsBefore = countOf(host, /_bed$/u);
  const burst = await bedBurst(ctx, { at, target, count: want, seconds: Math.max(1, Math.min(50, Math.floor((until - Date.now()) / 1000))) });
  const done = typeof burst.progress?.done === 'number' ? burst.progress.done : 0;
  const used = Math.max(0, bedsBefore - countOf(host, /_bed$/u));
  const health = dragon ? entityHealth(host, dragon) : null;
  const heldBy = burst.ok ? '' : `（${burst.text}）`;
  // 4. back to where the body waited, unless the dragon's own reach is there (go keeps clear of it and says so)
  let back = '';
  if (home && !ctx.stop.aborted) {
    const here = feetCell(host);
    if (here && Math.hypot(here.x - home.x, here.z - home.z) > 3) {
      const returned = await go(ctx, { goals: [home], range: 2, seconds: 25, sprint: 'auto' }).catch(() => null);
      back = returned?.ok ? '。撃ち終えて、待っていた所へ戻った' : '。撃ち終えたが、待っていた所へは戻れなかった';
    }
  }
  const why = bedBurstStopWords(String(burst.code ?? burst.reason ?? 'unknown'));
  // What the beds took from the pack is told apart from what was seen to explode: a use whose end could not be seen (goal 'unknown') may have happened.
  const usedWords = used > 0 ? `持ち物のベッドは ${used} 個減った` : '持ち物のベッドは減らなかった';
  const aftermath = `ベッド ${done} 個が爆発${health !== null ? `、竜の体力は ${health}` : ''}。撃つのを止めた理由は、${why}`;
  if (done > 0) return { result: 'fired', text: `${aftermath}。${usedWords}${used > done ? '（爆発を確かめられなかった分もあるかもしれない）' : ''}${back}`, fired: done };
  if (burst.goal === 'unknown') return { result: 'failed', text: `爆発を確かめられなかった。ベッドは使われたかもしれない（${usedWords}。その後の持ち物で分かる）${heldBy}${back}`, fired: 0 };
  return { result: 'failed', text: `ベッドは 1 個も爆発しなかった（${usedWords}）${heldBy}${back}`, fired: 0 };
}
