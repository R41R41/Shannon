import { Vec3 } from 'vec3';
import { bodyReader, feetCell, type Cell } from './localMap.js';
import { inHand, pourNow, scoopBack, type FallMemory } from './fallClutch.js';
import { FORT_MIN_RADIUS, inStrikeReach, pondRadius, safeCells, standCell, waterCells } from './waterFort.js';

/**
 * The water fort, as a hand (owner's order 11/29): attacked by an angry enderman with a bucket of water, the body pours it on flat ground that lets it spread, stands in the pond out of
 * the enderman's reach with the sword in reach of it, fights from there, and takes the water up again (the bucket is the clutch's own: a body without it cannot stop a fall).
 * Why it works (decompiled 1.21.11): an enderman's path never enters water (its penalty is -1) and water hurts and teleports it; it waits at the shore. Where the pieces live: the geometry is `utils/waterFort`;
 * the start and the order over the other reflexes are in `floorReflexes` (`fortTick`); the pour and the taking up are the clutch's (`fallClutch`: `pourNow`, `scoopBack`, with the note `fort: true`).
 */
export const FORT_MAX_MS = 50_000;
export const FORT_POND_WAIT_MS = 3_500;
export const FORT_QUIET_MS = 8_000;
export const FORT_NO_REACH_MS = 25_000;
export const FORT_WALK_MS = 3_000;
const FORT_ANGRY_RANGE = 24;
const HALF_PI = Math.PI / 2;

interface Item { name: string; slot?: number }
export interface FortEntity { id?: number; name?: string; position: Vec3; isValid?: boolean; height?: number }
export interface FortBody {
  entity?: { position: Vec3; yaw?: number; pitch?: number; onGround?: boolean };
  entities?: Record<string, FortEntity>;
  health?: number; heldItem?: Item | null; quickBarSlot?: number | null;
  inventory?: { items(): Item[] };
  setControlState(control: string, state: boolean): void;
  look?(yaw: number, pitch: number, force?: boolean): unknown;
  lookAt?(point: Vec3, force?: boolean): unknown;
  setQuickBarSlot?(slot: number): void;
  equip?(item: Item, destination: string): Promise<void>;
  attack?(entity: unknown): void;
  blockAt?(position: Vec3): { name?: string; metadata?: number; shapes?: unknown } | null;
  activateItem?(offHand?: boolean): void;
  deactivateItem?(): void;
  game?: { dimension?: string };
  _client?: { write: (...args: any[]) => unknown };
  [more: string]: any;
}
export interface FortDeps {
  delay(ms: number): Promise<void>;
  aborted(): boolean;
  /** Rethrows when the body was taken from this hand (so that the floor's own note stands). */
  taken(error: unknown): void;
  blade(items: Item[]): Item | null;
  bladeWaitMs(name: string): number;
  /** The dragon's danger on the body now (breath, a fireball line, a perch): the pond is left. */
  hazard(): boolean;
  angry(entity: FortEntity): boolean;
  /** Tells the floor the hand is alive (the order over the other reflexes lasts only as long as this is called). */
  beat(): void;
}
export interface FortResult { success: boolean; result: string; blows: number; kills: number; scooped: boolean | null }

const centre = (cell: Cell) => new Vec3(cell.x + 0.5, cell.y, cell.z + 0.5);

/** The best place to pour from the body's cell or, failing that, a cell a few steps away on the same floor: a cell where the pond will spread to FORT_MIN_RADIUS at least. */
export function chooseSite(read: ReturnType<typeof bodyReader>, feet: Cell, reach = 4): { cell: Cell; radius: number } | null {
  const here = pondRadius(read, feet);
  if (here >= FORT_MIN_RADIUS) return { cell: feet, radius: here };
  let best: { cell: Cell; radius: number; walk: number } | null = null;
  for (let dx = -reach; dx <= reach; dx++) for (let dz = -reach; dz <= reach; dz++) {
    const walk = Math.abs(dx) + Math.abs(dz);
    if (!walk || walk > reach) continue;
    const cell = { x: feet.x + dx, y: feet.y, z: feet.z + dz };
    const radius = pondRadius(read, cell);
    if (radius < FORT_MIN_RADIUS) continue;
    if (!best || radius > best.radius || (radius === best.radius && walk < best.walk)) best = { cell, radius, walk };
  }
  return best ? { cell: best.cell, radius: best.radius } : null;
}

export async function runWaterFort(bot: FortBody, port: FortBody, memory: FallMemory, deps: FortDeps): Promise<FortResult> {
  const fail = (result: string, extra: Partial<FortResult> = {}): FortResult => ({ success: false, result, blows: 0, kills: 0, scooped: null, ...extra });
  const read = bodyReader(bot as never);
  const pos = () => bot.entity!.position;
  const stop = () => deps.aborted() || (bot.health ?? 0) <= 0 || !bot.entity;
  const keysOff = () => { for (const key of ['forward', 'back', 'left', 'right', 'sprint', 'jump']) { try { port.setControlState(key, false); } catch { /* another owner holds them */ } } };
  const angryOnes = (): FortEntity[] => Object.values(bot.entities ?? {}).filter(e => e && e.name === 'enderman' && e.isValid !== false && e.position
    && deps.angry(e) && e.position.distanceTo(pos()) <= FORT_ANGRY_RANGE);
  const faceYaw = (to: Vec3) => Math.atan2(-(to.x - pos().x), -(to.z - pos().z));
  let feet = feetCell(bot as never);
  if (!feet || !bot.entity) return fail('足元のマスが読めない');

  // 1. Where: the water already poured by an earlier (cut) fort, or a place that spreads.
  let source: Cell | null = null;
  const resumed = memory.scoop?.fort ? memory.scoop : null;
  if (resumed) {
    const water = bot.blockAt?.(new Vec3(resumed.x, resumed.y, resumed.z));
    if (water?.name === 'water' && pos().distanceTo(centre(resumed)) <= 8) source = { x: resumed.x, y: resumed.y, z: resumed.z };
    else delete memory.scoop;
  }
  if (!source) {
    const site = chooseSite(read, feet);
    if (!site) return fail('水が広がる平らな地面が近くに無い');
    if (site.cell.x !== feet.x || site.cell.z !== feet.z) {
      const target = centre(site.cell), began = Date.now();
      try {
        while (!stop() && Date.now() - began < FORT_WALK_MS && Math.hypot(pos().x - target.x, pos().z - target.z) > 0.35) {
          deps.beat();
          await port.look?.(faceYaw(target), 0, true);
          port.setControlState('forward', true); port.setControlState('sprint', true);
          await deps.delay(50);
        }
      } catch (error) { keysOff(); deps.taken(error); return fail('平らな所へ歩く途中で止められた'); }
      keysOff();
      feet = feetCell(bot as never) ?? feet;
      if (feet.x !== site.cell.x || feet.z !== site.cell.z) return fail('水を置く所まで歩けなかった');
    }
    // 2. Pour at the feet (the look straight down is also off every enderman's eyes).
    const have = inHand(bot as never, 'water_bucket');
    if (!have) return fail('水バケツが手にも hotbar にも無い');
    const before = typeof bot.quickBarSlot === 'number' ? { slot: bot.quickBarSlot, name: bot.heldItem?.name } : undefined;
    const at = feet;
    memory.scoop = { x: at.x, y: at.y, z: at.z, at: Date.now(), tries: 0, fort: true,
      ...(before && before.name !== 'water_bucket' && before.name !== 'bucket' ? { hand: before.slot, handName: before.name } : {}) };
    const isWaterNow = () => bot.blockAt?.(new Vec3(at.x, at.y, at.z))?.name === 'water';
    const placed = async (): Promise<boolean> => {
      for (let waited = 0; waited < 1500 && !stop() && !isWaterNow(); waited += 50) await deps.delay(50);
      return isWaterNow();
    };
    let ok = false;
    try {
      for (let attempt = 0; attempt < 2 && !ok && !stop(); attempt++) {
        if (!have.held || bot.heldItem?.name !== 'water_bucket') port.setQuickBarSlot?.(have.slot);
        await deps.delay(60);
        const yaw = bot.entity.yaw ?? 0;
        await port.look?.(yaw, -HALF_PI, true);
        await deps.delay(60);
        pourNow(port as never, { yaw, pitch: -HALF_PI });
        ok = await placed();
      }
    } catch (error) { deps.taken(error); }
    if (!ok) { delete memory.scoop; return fail('水を置けなかった'); }
    source = { x: at.x, y: at.y, z: at.z };
  }

  // 3. Sword in hand while the pond spreads.
  try {
    const blade = deps.blade(bot.inventory?.items() ?? []);
    if (blade && bot.heldItem?.name !== blade.name) await port.equip?.(blade, 'hand');
  } catch (error) { deps.taken(error); }
  const middle = source;
  const spreadBy = Date.now() + FORT_POND_WAIT_MS;
  let safe = safeCells(waterCells(read, middle), middle);
  while (!stop() && !safe.length && Date.now() < spreadBy) { deps.beat(); await deps.delay(100); safe = safeCells(waterCells(read, middle), middle); }
  if (!safe.length) {
    const left = await finish(false);
    return fail(`池が小さく、敵の手の届かない所が無かった。${left.text}`, { scooped: left.scooped });
  }

  // 4. Fight from the safe cell that has the nearest enderman in the sword's reach.
  const began = Date.now();
  let lastAngry = Date.now(), lastSwing = 0, lastReach = Date.now(), blows = 0, kills = 0, readAt = 0, notAbout = '', moving = false;
  const dead = (entity: any) => { if (entity?.name === 'enderman') kills++; };
  (bot as any).on?.('entityDead', dead);
  try {
    while (!stop() && Date.now() - began < FORT_MAX_MS) {
      deps.beat();
      if (deps.hazard()) { notAbout = '竜の危険が来たので池を離れた'; break; }
      const now = Date.now();
      const enemies = angryOnes();
      if (enemies.length) lastAngry = now;
      else if (now - lastAngry > FORT_QUIET_MS) break;
      if (now - readAt > 400) { safe = safeCells(waterCells(read, middle), middle); readAt = now; }
      if (!safe.length) { notAbout = '池が引いて安全な所が無くなった'; break; }
      const plan = standCell(safe, enemies.map(e => e.position), middle);
      if (plan) {
        const goal = centre(plan.cell), err = Math.hypot(goal.x - pos().x, goal.z - pos().z);
        if (err > (moving ? 0.1 : 0.22)) {
          moving = true;
          await port.look?.(faceYaw(goal), 0.3, true);
          port.setControlState('forward', true); port.setControlState('sprint', false); port.setControlState('jump', false);
          if (err <= 0.45) { await deps.delay(25); port.setControlState('forward', false); }
        } else { moving = false; keysOff(); }
      }
      // The nearest enderman in the sword's reach is struck at its legs (the look stays off its eyes), at the weapon's pace.
      const eye = { x: pos().x, y: pos().y + 1.62, z: pos().z };
      const target = enemies.filter(e => inStrikeReach(eye, e.position)).sort((a, b) => a.position.distanceTo(pos()) - b.position.distanceTo(pos()))[0];
      if (target) {
        lastReach = now;
        if (now - lastSwing >= deps.bladeWaitMs(String(bot.heldItem?.name ?? '')) + 30) {
          try { await port.lookAt?.(target.position.offset(0, 0.6, 0), true); } catch (error) { deps.taken(error); }
          if (!stop()) { port.attack?.(target); blows++; lastSwing = Date.now(); }
        }
      } else if (enemies.length && now - lastReach > FORT_NO_REACH_MS) { notAbout = '敵が岸で待っていて剣が届かなかった'; break; }
      await deps.delay(50);
    }
  } catch (error) { keysOff(); (bot as any).removeListener?.('entityDead', dead); deps.taken(error); return fail('池での戦いの途中で止められた（水は残した）', { blows, kills }); }
  (bot as any).removeListener?.('entityDead', dead);
  keysOff();
  if (stop()) return fail('池での戦いを止められた（水は残した）', { blows, kills });

  // 5. The water is taken up unless an enderman that is after the body still waits at the shore (a dry pond lets it in).
  if (notAbout || angryOnes().length > 0) {
    return { success: blows > 0, result: `${notAbout || '怒った個体がまだ岸にいるので水は残した'}（打った ${blows} 回・倒した ${kills} 体）`, blows, kills, scooped: false };
  }
  const left = await finish(true);
  return { success: true, result: `エンダーマンに襲われたので、水を置いてその中で戦った（打った ${blows} 回・倒した ${kills} 体）。${left.text}`, blows, kills, scooped: left.scooped };

  /** The way back to the source and the taking up: the water goes back into the bucket. */
  async function finish(walk: boolean): Promise<{ text: string; scooped: boolean }> {
    if (!memory.scoop?.fort) return { text: '水は残っていない', scooped: false };
    try {
      if (walk) {
        const goal = centre(middle), began2 = Date.now();
        while (!stop() && Date.now() - began2 < 2500 && Math.hypot(pos().x - goal.x, pos().z - goal.z) > 0.9) {
          deps.beat();
          await port.look?.(faceYaw(goal), 0.3, true);
          port.setControlState('forward', true); port.setControlState('sprint', false);
          await deps.delay(50);
        }
        keysOff();
      }
      const done = await scoopBack(bot as never, port as never, memory);
      return { text: done.scooped ? '水は拾ってバケツに戻した' : `水を拾い戻せなかった（${done.result}）`, scooped: done.scooped };
    } catch (error) { keysOff(); deps.taken(error); return { text: '水を拾う途中で止められた（あとで拾い直す）', scooped: false }; }
  }
}
