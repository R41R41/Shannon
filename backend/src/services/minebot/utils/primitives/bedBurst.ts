import { Vec3 } from 'vec3';
import { actionSignal, hasActiveSafetyLease, nativeActionHost } from '../../execution/ActionExecution.js';
import { bedBurstOnOwnedMove, bedBurstWorld } from '../bedBurstRuntime.js';
import { LANDING_BLAST_GAP_TICKS, bedBurstDue, bedBurstProblem, bedBurstStopWords } from '../bedBurst.js';
import { bedBodyBox, bedCentre, bedDamage, bedExposureSearch, landingBedBodyFireClear, landingBedRefusalSearch } from '../dragonBedGeometry.js';
import { LANDING_FLIGHT_MIN_DAMAGE, dragonLandingTarget, landingBurstDue, landingShotWindow, landingStandContacts, predictLandingPath, type LandingPoint } from '../dragonLandingPath.js';
import { dragonHeadVanilla } from '../dragonHeadVanilla.js';
import { dragonHazards } from '../dragonDanger.js';
import { dragonPhaseOf, fountainOf, isEnd } from '../dragonState.js';
import { lifeOf } from '../life.js';
import { bedBurstFireCells, hasBedBurstDiagnosticObservers, noteBedBurstDiagnostic } from '../bedBurstDiagnostics.js';
import { StepStopped, wait, type StepContext, type StepOutcome } from './common.js';
import type { P3 } from '../dragonParts.js';

export interface BedBurstArgs { at: P3[]; target: string; count: number; seconds: number }
const distance = (a: P3, b: P3) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
/** Perched (5 flaming, 6 scanning, 7 attacking): the head sits where dragonHeadVanilla puts it (p 0, hy -1) for the body's own yaw, and holds still. */
const isSeated = (phase: number | null) => phase === 5 || phase === 6 || phase === 7;
/** A seated head 5.25 m from a pillow at full exposure still takes 25 (the flying head's 28 floor allows for forecast error; a perched head has none). */
export const SEATED_MIN_DAMAGE = 25;
const SEATED_PREFILTER_METRES = 5.8;
/** Contact margin round the perched head/neck (inflated 1.1 m like the reflex's own 1.0 + 0.1). The pose is observed, not forecast, so the 0.5 m a flying forecast carries is not added. */
const SEATED_CONTACT_MARGIN = 0.15;

const wrapAngle = (a: number) => Math.atan2(Math.sin(a), Math.cos(a));
/** The perched yaw `lead` ticks ahead: the last two packet yaws give a turning rate, but yaw packets come every third tick, so once none has come for more than that the turn has settled and the rate is 0
 * (carrying the last rate on would swing a settled head up to 9 ticks of turn away from where it is). */
export function seatedYawAhead(log: ReadonlyArray<{ tick: number; yaw: number }>, tick: number, lead: number): number {
  const a = log.at(-1)!, b = log.at(-2);
  const rate = b && a.tick > b.tick && tick - a.tick <= 4 ? wrapAngle(a.yaw - b.yaw) / (a.tick - b.tick) : 0;
  return a.yaw + rate * Math.min(9, Math.max(0, tick - a.tick) + 1 + lead);
}

/** One head-selected approach. Placement of supports, movement and retreat remain separate head-selected hands. */
export async function bedBurst(ctx: StepContext, args: BedBurstArgs): Promise<StepOutcome> {
  const problem = bedBurstProblem(args); if (problem) return { ok: false, reason: 'invalid_input', text: `bed_burst: ${problem}` };
  const bot = ctx.bot, host: any = nativeActionHost(bot), id = Number(args.target.slice(1)), dragon = host.entities?.[id];
  const startPhase = dragonPhaseOf(host, dragon);
  let changedBy: string | undefined;
  const seatedWhy: Record<string, number> = {};
  let lastHazard: string | undefined;
  let diagnostic: (stage: string, code: string, extra?: () => Record<string, unknown>) => void = () => {};
  // 11/28 (H4): a burst that could not confirm one explosion is not a success: it fails with its stop code as the reason (a use it could not see the end of keeps its goal 'unknown'), and keepsGoing lets the hands after it (the retreat) still run, as they did when this said ok.
  const result = (done: number, code: string, unknown = false): StepOutcome => { diagnostic('finish', code, () => ({ done, changedBy, refusal: lastHazard, seatedWhy: { ...seatedWhy } }));
    return { ok: done > 0, ...(unknown ? { goal: 'unknown' as const } : {}), ...(done > 0 ? {} : { reason: code, keepsGoing: true }), code,
    text: `ベッド爆破: 爆発を確かめられたのは ${done} 回（頼まれたのは最大 ${args.count} 回）。止まった理由: ${bedBurstStopWords(code)}`, at: args.at[1], progress: { unit: 'item', done, left: null } }; };
  if (!isEnd(host) || dragon?.name !== 'ender_dragon' || ![2, 3].includes(startPhase ?? -1)) return { ok: false, reason: 'not_this_landing', text: 'bed_burst: 指定した竜は今、降りてくる途中（phase 2）でも着陸の途中（phase 3）でもない。だから起爆できない' };
  if (host.version !== '1.21.11') return { ok: false, reason: 'unsupported_bed_protocol', text: 'bed_burst: 1.21.11で検証された送信形式が必要' };
  const world = bedBurstWorld(host), receipt = world.dragon(id)!;
  const epoch = world.epoch(), entity = host.entity, dimension = host.game.dimension, life = lifeOf(host)?.view();
  const approach = receipt.approach, stand = { ...entity.position }, until = Math.min(ctx.deadline, Date.now() + args.seconds * 1000);
  const [foot, head] = args.at.map(p => ({ ...p }));
  const read = (p: P3) => host.blockAt(new Vec3(p.x, p.y, p.z));
  const centre = fountainOf(host);
  const minY = host.game.minY ?? 0, maxY = minY + (host.game.height ?? 256) - 1;
  const target = centre && dragonLandingTarget(centre, minY, maxY, read);
  if (!target) return { ok: false, reason: 'landing_target_unread', text: 'bed_burst: 竜が降りる場所（エンドの中央の噴水）の中心の列が、まだ見えていない' };
  const layout = world.site(id, foot, head);
  if (!layout) return { ok: false, reason: 'landing_layout_unobserved', text: 'bed_burst: この進入のbedsiteで読んだ配置が無い（at が bedsite の options と違う、または別の進入）' };
  const away = distance(layout.stand, stand);
  if (away > 1) return { ok: false, reason: 'landing_layout_unobserved', text: `bed_burst: 立っている所が、読んだ立ち位置 (${layout.stand.x},${layout.stand.y},${layout.stand.z}) から ${(Math.round(away * 10) / 10)}m 離れている（1m 以内が要る）。その立ち位置へ go range=0.5 で寄ってからやり直す` };
  if (!layout.landingTarget || distance(layout.landingTarget, target) > 1e-6) return result(0, 'landing_target_changed');
  let traceTick = -1; const traceKeys = new Set<string>();
  let lastSelf: (NonNullable<Parameters<typeof landingBedRefusalSearch>[7]>['self'] & { tick: number; actor: P3 }) | null = null;
  diagnostic = (stage, code, extra) => noteBedBurstDiagnostic(host, () => {
    if (traceTick !== world.tick()) { traceTick = world.tick(); traceKeys.clear(); }
    const key = `${stage}:${code}`; if (traceKeys.has(key)) return null; traceKeys.add(key);
    return { stage, code, tick: world.tick(), phase: dragonPhaseOf(host, dragon), approach, uses: receipt.uses,
      actor: { ...entity.position }, health: Number(host.health), lastBlast: world.state.lastBlast,
      latestObservationTick: receipt.history.at(-1)?.tick ?? null, readyAt: world.site(id, foot, head)?.readyAt ?? null,
      bodyPoseHistorySource: 'accepted_native_body_position_packets; one_per_receipt_tick; not_native_part_truth',
      bodyPoseHistory: receipt.history.slice(-16),
      self: lastSelf, selfCheckedAtThisTick: lastSelf?.tick === world.tick(),
      fireCells: code === 'landing_fire_or_unloaded_neighbour' ? bedBurstFireCells(read, entity.position) : undefined,
      contacts: code === 'landing_stand_in_dragon' || code === 'landing_stand_under_wings' ? landingStandContacts(predictLandingPath(receipt.history, target, world.tick(), 3), bedBodyBox(entity.position), .5) : undefined,
      ...extra?.() };
  });
  const budget = world.compute;
  let entered = startPhase === 3, done = 0, seatedSeen = false;
  const lifeFence = (): string | null => {
    if (ctx.stop.aborted || actionSignal(bot)?.aborted) throw Object.assign(new StepStopped('cancelled'), { progress: { unit: 'item', done, left: null } });
    const nowLife = lifeOf(host)?.view();
    if (world.stopped() || world.epoch() !== epoch || host._client !== world.client || host.entity !== entity
      || host.game.dimension !== dimension || !isEnd(host) || !(host.health > 0) || (life && (!nowLife || life.life !== nowLife.life
        || life.deathEpoch !== nowLife.deathEpoch || life.dimensionSince !== nowLife.dimensionSince))) throw Object.assign(new StepStopped('life_or_world_changed'), { progress: { unit: 'item', done, left: null } });
    if (host.entities?.[id] !== dragon) return 'landing_target_changed';
    const d = world.dragon(id), phase = dragonPhaseOf(host, dragon);
    const currentSite = world.site(id, foot, head);
    if (currentSite?.targetChanged || (currentSite && distance(currentSite.landingTarget, target) > 1e-6)) { changedBy = currentSite.changedBy; return 'landing_target_changed'; }
    if (!d || d.approach !== approach || (entered ? phase !== 3 && !isSeated(phase) : ![2, 3].includes(phase ?? -1))) return 'landing_window_ended';
    if (phase === 3) { if (seatedSeen) return 'landing_window_ended'; entered = true; }
    if (isSeated(phase)) seatedSeen = true;
    return null;
  };
  const standRefusal = (): string | null => {
    if (hasActiveSafetyLease(host) || host.floorReflexes?.busy || host.floorReflexes?.retreat?.engaged || host.shieldBlock?.up) return 'reflex_or_shield_owns_body';
    if (distance(entity.position, stand) > 1) return 'landing_stand_changed';
    if (!landingBedBodyFireClear(read, entity.position)) return 'landing_fire_or_unloaded_neighbour';
    const hazards = dragonHazards(host, { along: [entity.position] });
    if (hazards.length) { lastHazard = hazards.map(h => `${h.kind}:${h.why}`).join(' | '); return 'landing_hazard'; }
    const feet = { x: Math.floor(entity.position.x), y: Math.floor(entity.position.y), z: Math.floor(entity.position.z) };
    if (!['bedrock', 'obsidian'].includes(read({ ...feet, y: feet.y - 1 })?.name ?? '')) return 'landing_footing_not_durable';
    const path = predictLandingPath(receipt.history, target, world.tick(), 3);
    const blocking = path.length ? landingStandContacts(path, bedBodyBox(entity.position), .5).filter(c => c.blocking) : [];
    if (blocking.length) return blocking.every(c => c.part === 'wing1' || c.part === 'wing2') ? 'landing_stand_under_wings' : 'landing_stand_in_dragon';
    return null;
  };
  const check = (): string | null => {
    const refusal = lifeFence() ?? standRefusal(); if (refusal) return refusal;
    if (!/_bed$/u.test(String(host.heldItem?.name ?? ''))) return 'bed_not_in_hand';
    const path = predictLandingPath(receipt.history, target, world.tick(), 3);
    const capture: NonNullable<Parameters<typeof landingBedRefusalSearch>[7]> | undefined = hasBedBurstDiagnosticObservers(host) ? {} : undefined;
    const search = landingBedRefusalSearch(layout, entity.position, path, read, Number(host.health), .5, entity, capture), r = budget(search);
    if (r.done && capture?.self) lastSelf = { ...capture.self, tick: world.tick(), actor: { ...entity.position } };
    if (!r.done) { search.return(null); return 'landing_computation_budget'; }
    return r.value;
  };
  const ready = (): boolean => {
    const ping = Number(host.player?.ping), lead = Number.isFinite(ping) && ping >= 0 ? 1 + Math.ceil(ping / 50) : Infinity;
    if (lead + 1 > 3 || dragonPhaseOf(host, dragon) !== 3) { diagnostic('ready', lead + 1 > 3 ? 'latency_horizon' : 'not_phase3', () => ({ ping, lead })); return false; }
    const hits = landingShotWindow(receipt.history, target, world.tick());
    if (hits.length !== 2 || hits.some(p => p.phase !== 3 || !landingBurstDue({ phase: 3, now: world.tick(), lastBlast: world.state.lastBlast,
      head: p.head, pillow: { x: head.x + .5, y: head.y + .5, z: head.z + .5 }, beds: 5, error: 0 }))) {
      diagnostic('ready', hits.length !== 2 ? 'head_history_unavailable' : 'head_window_closed', () => ({ heads: hits.map((p, i) => ({ kind: i === 0 ? 'head_model_at_latest_body_packet' : 'forecast_head_model', tick: p.tick, phase: p.phase, head: p.head,
        headBox: p.headBox, observedTick: p.observedTick, forecastTick: p.forecastTick,
        pillowDistance: distance(p.head, { x: head.x + .5, y: head.y + .5, z: head.z + .5 }) })) })); return false;
    }
    const heads: Record<string, unknown>[] | null = hasBedBurstDiagnosticObservers(host) ? [] : null;
    const search = (function* () {
      for (const hit of hits) {
        const exposure = yield* bedExposureSearch(read, { x: head.x + .5, y: head.y + .5, z: head.z + .5 }, hit.headBox, [head, foot]);
        const pillowDistance = distance(hit.head, { x: head.x + .5, y: head.y + .5, z: head.z + .5 }), damage = bedDamage(pillowDistance, exposure);
        heads?.push({ kind: hit === hits[0] ? 'head_model_at_latest_body_packet' : 'forecast_head_model', tick: hit.tick, phase: hit.phase, head: hit.head, headBox: hit.headBox, observedTick: hit.observedTick,
          forecastTick: hit.forecastTick, pillowDistance, exposure, damage });
        if (damage < LANDING_FLIGHT_MIN_DAMAGE) { diagnostic('ready', 'head_damage_below_floor', () => ({ headTick: hit.tick, exposure, damage, heads })); return false; }
      }
      return true;
    })();
    const r = budget(search); if (!r.done) { search.return(false); diagnostic('ready', 'computation_budget'); return false; }
    if (r.value) diagnostic('ready', 'ready', () => ({ heads, pillow: { x: head.x + .5, y: head.y + .5, z: head.z + .5 } })); return r.value;
  };
  // ---- seated train: after the landing the same stand fires at the remembered pillow nearest the perched head ----
  // A perched dragon turns on the spot to face the nearest player (about 15 degrees a tick at first, settling after one to three seconds), and its yaw arrives
  // in a packet every third tick. The head is therefore modelled `lead` ticks ahead of the last packet at the packet-to-packet turning rate: a burst is allowed
  // only while the head is inside the damage floor at BOTH the estimated present and the tick the explosion lands on.
  const yawLog: Array<{ tick: number; yaw: number }> = [];
  const seatedPose = (lead = 0): LandingPoint | null => {
    if (host.entities?.[id] !== dragon) return null;
    const tick = world.tick(), seen = Number(dragon.yaw);
    if (!Number.isFinite(seen)) return null;
    if (yawLog.at(-1)?.yaw !== seen) { yawLog.push({ tick, yaw: seen }); if (yawLog.length > 8) yawLog.shift(); }
    const yaw = seatedYawAhead(yawLog, tick, lead);
    const position = { x: dragon.position.x, y: dragon.position.y, z: dragon.position.z };
    const h = dragonHeadVanilla({ position, yaw, yRotA: 0, p: 0, hy: -1 }); if (!h) return null;
    return { tick, observedTick: tick, forecastTick: tick + lead, phase: dragonPhaseOf(host, dragon) ?? 6, position, yaw, velocity: { x: 0, y: 0, z: 0 }, yRotA: 0, p: 0, hy: -1, head: h.feet, headBox: h.box };
  };
  const SEATED_LEAD = 2;
  type SeatedPick = { foot: P3; head: P3; layout: ReturnType<typeof world.sitesOf>[number]; damage: number; distance: number; exposure: number; pose: LandingPoint };
  let pick: SeatedPick | null = null, pickTick = -1;
  const why = (code: string) => { seatedWhy[code] = (seatedWhy[code] ?? 0) + 1; };
  const pillowOf = (l: { head: P3 }) => bedCentre(l.head);
  function* seatedSearch(pose: LandingPoint, now: LandingPoint): Generator<void, SeatedPick | null, void> {
    const cands = world.sitesOf(id).filter(l => l.readyAt !== null && !l.targetChanged && distance(l.stand, stand) <= 1)
      .map(l => ({ l, d: distance(pose.head, pillowOf(l)), d0: distance(now.head, pillowOf(l)) })).sort((a, b) => a.d - b.d);
    if (!cands.length) why('no_prepared_pillow');
    else if (cands[0].d > SEATED_PREFILTER_METRES) why('head_beyond_5.8m');
    for (const { l, d, d0 } of cands) {
      if (d > SEATED_PREFILTER_METRES) break;
      yield;
      const refusal = yield* landingBedRefusalSearch(l, entity.position, [now, pose], read, Number(host.health), SEATED_CONTACT_MARGIN, entity, undefined, true);
      if (refusal) { why(refusal); continue; }
      const exposure = yield* bedExposureSearch(read, pillowOf(l), pose.headBox, [l.head, l.foot]), damage = bedDamage(d, exposure);
      if (!(damage >= SEATED_MIN_DAMAGE)) { why('damage_below_floor'); continue; }
      const exposure0 = yield* bedExposureSearch(read, pillowOf(l), now.headBox, [l.head, l.foot]), damage0 = bedDamage(d0, exposure0);
      if (!(damage0 >= SEATED_MIN_DAMAGE)) { why('present_damage_below_floor'); continue; }
      return { foot: l.foot, head: l.head, layout: l, damage: Math.min(damage, damage0), distance: d, exposure, pose };
    }
    return null;
  }
  const seatedChoose = (): 'ok' | 'wait' | 'none' => {
    if (pickTick === world.tick()) return pick ? 'ok' : 'none';
    const pose = seatedPose(SEATED_LEAD), now = seatedPose(0); if (!pose || !now) return 'wait';
    const search = seatedSearch(pose, now), r = budget(search);
    if (!r.done) { search.return(null); return 'wait'; }
    pick = r.value; pickTick = world.tick();
    diagnostic('seated', pick ? 'pick' : 'no_pick', () => ({ pose: { position: pose.position, yaw: pose.yaw, head: pose.head }, seatedWhy: { ...seatedWhy },
      heads: [{ kind: 'seated_head_model', tick: pose.tick, phase: pose.phase, head: pose.head, headBox: pose.headBox, pillowDistance: pick?.distance ?? null, damage: pick?.damage ?? null, exposure: pick?.exposure ?? null }],
      pick: pick ? { foot: pick.foot, head: pick.head } : null }));
    return pick ? 'ok' : 'none';
  };
  const seatedCheck = (chosen: SeatedPick): string | null => {
    const refusal = lifeFence() ?? standRefusal(); if (refusal) return refusal;
    if (!/_bed$/u.test(String(host.heldItem?.name ?? ''))) return 'bed_not_in_hand';
    const pose = seatedPose(SEATED_LEAD), now = seatedPose(0); if (!pose || !now) return 'landing_prediction_missing';
    const search = landingBedRefusalSearch(chosen.layout, entity.position, [now, pose], read, Number(host.health), SEATED_CONTACT_MARGIN, entity, undefined, true), r = budget(search);
    if (!r.done) { search.return(null); return 'landing_computation_budget'; }
    return r.value;
  };
  const seatedReady = (chosen: SeatedPick): boolean => {
    const poses = [seatedPose(0), seatedPose(SEATED_LEAD)];
    if (poses.some(p => !p || !isSeated(p.phase))) return false;
    const rows: Record<string, unknown>[] = [];
    const search = (function* () {
      for (const pose of poses as LandingPoint[]) {
        const d = distance(pose.head, pillowOf(chosen.layout)), exposure = yield* bedExposureSearch(read, pillowOf(chosen.layout), pose.headBox, [chosen.head, chosen.foot]);
        const damage = bedDamage(d, exposure);
        rows.push({ kind: 'seated_head_model', tick: pose.tick, forecastTick: pose.forecastTick, phase: pose.phase, head: pose.head, headBox: pose.headBox, pillowDistance: d, exposure, damage });
        if (!(damage >= SEATED_MIN_DAMAGE)) return false;
      }
      return true;
    })();
    const r = budget(search); if (!r.done) { search.return(false); diagnostic('ready', 'computation_budget'); return false; }
    diagnostic('ready', r.value ? 'seated_ready' : 'seated_damage_below_floor', () => ({ heads: rows }));
    return r.value;
  };
  while (Date.now() < until) {
    const end = lifeFence(); if (end) return result(done, end);
    if (receipt.uses >= 5) return result(done, 'landing_five_bed_limit');
    const unsafe = standRefusal();
    // The dragon is about to land on the stand's own side: hold fire, do not end the train. The perched train takes over when it sits.
    if (unsafe === 'landing_stand_under_wings' && dragonPhaseOf(host, dragon) === 3) { diagnostic('wait', 'hold_stand_under_wings'); await wait(ctx, 25); continue; }
    if (unsafe) return result(done, unsafe);
    if (dragonPhaseOf(host, dragon) === 2) { diagnostic('wait', 'phase2'); await wait(ctx, 25); continue; }
    const seated = isSeated(dragonPhaseOf(host, dragon));
    if (!seated && world.site(id, foot, head)?.readyAt == null) return result(done, 'landing_not_prepared_in_phase2');
    // A second burst needs an actually observed HP decrease after the last use, not an operator query or a predicted damage number.
    const previous = receipt.lastUse;
    if (previous) {
      if (!previous.confirmed || previous.blast === null) return result(done, 'landing_previous_blast_unconfirmed', true);
      const loss = receipt.health.some(h => h.source === 'packet' && h.tick >= previous.tick && h.tick - previous.tick <= 5 && h.value < previous.hp);
      if (!loss && world.tick() - previous.tick > 5) return result(done, 'landing_previous_health_unconfirmed', true);
      if (!loss) { diagnostic('wait', 'post_use_health'); await wait(ctx, 10); continue; }
    }
    if (!bedBurstDue(world.tick(), world.state.lastBlast, LANDING_BLAST_GAP_TICKS)) { diagnostic('wait', 'eleven_tick_gap'); await wait(ctx, 10); continue; }
    const bed = host.inventory?.items?.().find((item: any) => /_bed$/u.test(item.name) && item.count > 0);
    if (!bed) return result(done, 'beds_exhausted');
    if (!/_bed$/u.test(String(host.heldItem?.name ?? ''))) { await bot.equip(bed, 'hand'); lifeFence(); }
    let burstFoot = foot, burstHead = head, burstCheck = check, burstReady = ready;
    if (seated) {
      const chosen = seatedChoose();
      if (chosen === 'wait') { await wait(ctx, 5); continue; }
      if (chosen === 'none') { await wait(ctx, 25); continue; }
      const c = pick!; burstFoot = c.foot; burstHead = c.head; burstCheck = () => seatedCheck(c); burstReady = () => seatedReady(c);
    }
    const refusal = burstCheck();
    if (refusal === 'landing_prediction_missing' || refusal === 'landing_computation_budget') { diagnostic('check', refusal); await wait(ctx, 10); continue; }
    if (refusal === 'landing_stand_under_wings' && !seated && dragonPhaseOf(host, dragon) === 3) { diagnostic('wait', 'hold_stand_under_wings'); await wait(ctx, 25); continue; }
    if (refusal) { if (seated) { why(refusal); pick = null; diagnostic('seated', 'refused', () => ({ refusal })); await wait(ctx, 25); continue; } return result(done, refusal); }
    if (!burstReady()) { await wait(ctx, seated ? 5 : 10); continue; }
    const hp = receipt.health.at(-1)?.value;
    if (!Number.isFinite(hp)) return result(done, 'landing_health_unobserved');
    const evidence = await bedBurstOnOwnedMove(bot, world, { foot: burstFoot, head: burstHead, previousDetonationTick: world.state.lastBlast, until, signal: ctx.stop,
      fence: lifeFence, check: burstCheck, ready: burstReady, onUse: tick => { receipt.uses++; receipt.lastUse = { tick, hp: hp!, blast: null, confirmed: false }; } });
    if (receipt.lastUse && receipt.lastUse.tick === evidence.useTick) {
      receipt.lastUse.blast = evidence.detonationTick;
      receipt.lastUse.confirmed = evidence.detonationTick !== null && !evidence.orientationMismatch && !evidence.failure && !evidence.observationInterrupted;
    }
    lifeFence();
    // A refusal that only says "not yet" (the prediction is gone as the dragon sits, a late-landing wing over the stand, the computation budget) holds fire and keeps the train.
    if (evidence.useTick === null && ['landing_prediction_missing', 'landing_computation_budget'].includes(evidence.failure ?? '')) { await wait(ctx, 5); continue; }
    if (evidence.useTick === null && ((evidence.failure === 'landing_stand_under_wings' && dragonPhaseOf(host, dragon) === 3)
      || (evidence.failure === 'landing_stand_in_dragon' && isSeated(dragonPhaseOf(host, dragon))))) { diagnostic('wait', 'hold_stand_contact'); await wait(ctx, 25); continue; }
    if (evidence.useTick === null) return result(done, evidence.failure ?? 'landing_use_not_sent');
    if (evidence.detonationTick === null || evidence.orientationMismatch || evidence.observationInterrupted || evidence.failure) return result(done, evidence.failure ?? 'landing_burst_unconfirmed', true);
    done++; ctx.progress?.(`ベッド爆破: 爆発を確かめた回数 ${done}（最大 ${args.count} 回）`);
    if (done >= args.count) return result(done, 'landing_train_finished');
  }
  return result(done, 'landing_time_limit');
}
