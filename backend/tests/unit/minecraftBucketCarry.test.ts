import { EventEmitter } from 'node:events';
import { Vec3 } from 'vec3';
import { describe, expect, it, vi } from 'vitest';
import { CARRY_GAP_MS, CARRY_QUIET_AFTER_HURT_MS, CARRY_TRIES_PER_LIFE, carryBucket, carryPlan, carryWanted, noteCarryTry, type FallBody, type FallMemory } from '../../src/services/minebot/utils/fallClutch.js';

// Independent of the dragon's readers: only the dimension is read.
vi.mock('../../src/services/minebot/utils/dragonState.js', () => ({ isEnd: (bot: FallBody) => bot.game?.dimension === 'the_end' }));

type Stack = { name: string; slot: number; count: number };
const HOTBAR_FULL: Stack[] = [
  { name: 'cooked_porkchop', slot: 36, count: 16 }, { name: 'diamond_pickaxe', slot: 37, count: 1 }, { name: 'obsidian', slot: 38, count: 8 },
  { name: 'stick', slot: 39, count: 8 }, { name: 'stone_pickaxe', slot: 40, count: 1 }, { name: 'cobblestone', slot: 41, count: 64 },
  { name: 'white_bed', slot: 42, count: 1 }, { name: 'bow', slot: 43, count: 1 }, { name: 'iron_sword', slot: 44, count: 1 },
];
const BUCKET_IN_PACK: Stack = { name: 'water_bucket', slot: 17, count: 1 };

/** A body on the ground with `stacks`; a swap click (mode 2) moves the two slots' contents, as the server does. */
function bodyWith(stacks: Stack[], extra: Record<string, unknown> = {}) {
  const held = new Map<number, Stack>(stacks.map(stack => [stack.slot, { ...stack }]));
  const bot: any = Object.assign(new EventEmitter(), {
    entity: { position: new Vec3(0.5, 65, 0.5), velocity: new Vec3(0, -0.078, 0), onGround: true, isInWater: false },
    game: { dimension: 'overworld' }, health: 20, heldItem: null, quickBarSlot: 0, currentWindow: null,
    inventory: { items: () => [...held.values()], cursor: null },
    clickWindow: vi.fn(async (slot: number, button: number, mode: number) => {
      if (mode !== 2) throw new Error('only the number-key swap is used');
      const hotbar = 36 + button, a = held.get(slot), b = held.get(hotbar);
      held.delete(slot); held.delete(hotbar);
      if (a) held.set(hotbar, { ...a, slot: hotbar });
      if (b) held.set(slot, { ...b, slot });
    }),
  }, extra);
  return { bot: bot as FallBody & typeof bot, held };
}

describe('the water bucket is carried from the pack to the hotbar in a quiet time', () => {
  it('quiet: the bucket in the pack and a stick in the hotbar swap, nothing else moves', async () => {
    const { bot, held } = bodyWith([...HOTBAR_FULL, BUCKET_IN_PACK]);
    const memory: FallMemory = {};
    const plan = carryWanted(bot, memory, 100_000);
    expect(plan).toMatchObject({ from: 17, to: 39, gives: 'stick' });
    noteCarryTry(memory, 100_000);
    // decided, not yet carried out: the next tick does not decide the same swap again
    expect(carryWanted(bot, memory, 100_001)).toBeNull();
    const done = await carryBucket(bot, bot, memory, plan!);
    expect(done.success).toBe(true);
    expect(held.get(39)?.name).toBe('water_bucket');
    expect(held.get(17)?.name).toBe('stick');
    for (const keep of ['cooked_porkchop', 'diamond_pickaxe', 'obsidian', 'stone_pickaxe', 'cobblestone', 'white_bed', 'bow', 'iron_sword']) expect([...held.values()].filter(s => s.slot >= 36).some(s => s.name === keep)).toBe(true);
    expect(bot.clickWindow).toHaveBeenCalledTimes(1);
    expect(memory.carry).toMatchObject({ tries: 1 });
    // a bucket in the hotbar needs no carry
    expect(carryWanted(bot, memory, 200_000)).toBeNull();
    // the bucket back in the pack later (a use, a shuffle): carried again after the gap, not within it; at most CARRY_TRIES_PER_LIFE swaps in a life
    for (const [slot, stack] of [...held]) if (stack.name === 'water_bucket') { held.delete(slot); held.set(17, { ...stack, slot: 17 }); }
    expect(carryWanted(bot, memory, 100_000 + CARRY_GAP_MS - 1)).toBeNull();
    expect(carryWanted(bot, memory, 100_000 + CARRY_GAP_MS)).not.toBeNull();
  });

  it('an empty hotbar slot is taken first, and a bucket already in the hotbar or the hand needs nothing', () => {
    const withGap = HOTBAR_FULL.filter(stack => stack.slot !== 44);
    expect(carryPlan(bodyWith([...withGap, BUCKET_IN_PACK]).bot)).toMatchObject({ to: 44, gives: null });
    expect(carryPlan(bodyWith([...HOTBAR_FULL.slice(0, 8), { ...BUCKET_IN_PACK, slot: 44 }, BUCKET_IN_PACK]).bot)).toBeNull();
    expect(carryPlan(bodyWith([...HOTBAR_FULL], { heldItem: { name: 'water_bucket' } }).bot)).toBeNull();
    expect(carryPlan(bodyWith([...HOTBAR_FULL]).bot)).toBeNull();
  });

  it('with no slot that may be given up, nothing is moved: food, tools, a sword, a bed, obsidian, a bow and a lone stack of blocks stay', () => {
    const noLight = HOTBAR_FULL.map(stack => stack.name === 'stick' ? { ...stack, name: 'golden_apple' } : stack);
    const { bot } = bodyWith([...noLight, BUCKET_IN_PACK]);
    expect(carryPlan(bot)).toBeNull();
    expect(carryWanted(bot, {}, 100_000)).toBeNull();
    expect(bot.clickWindow).not.toHaveBeenCalled();
  });

  it('the slot the hand is on is never the one given up', () => {
    const { bot } = bodyWith([...HOTBAR_FULL, BUCKET_IN_PACK], { quickBarSlot: 3 }); // the stick's slot (hotbar 3) is in the hand
    expect(carryPlan(bot)).toBeNull();
  });

  it('a second stack of a scaffold block that is also in the hotbar may go; a lone one may not; junk rock goes first', () => {
    const twoCobble = HOTBAR_FULL.map(stack => stack.name === 'stick' ? { ...stack, name: 'cobblestone' } : stack);
    expect(carryPlan(bodyWith([...twoCobble, BUCKET_IN_PACK]).bot)).toMatchObject({ gives: 'cobblestone' });
    const withJunk = HOTBAR_FULL.map(stack => stack.name === 'obsidian' ? { ...stack, name: 'andesite', count: 40 } : stack.name === 'stick' ? { ...stack, name: 'cobblestone' } : stack);
    expect(carryPlan(bodyWith([...withJunk, BUCKET_IN_PACK]).bot)).toMatchObject({ gives: 'andesite' });
  });

  it('not in the air, not in a fall, not in water, not just after a hit, not with a window open or a stack on the cursor', () => {
    const stacks = [...HOTBAR_FULL, BUCKET_IN_PACK];
    const base = () => bodyWith(stacks);
    expect(carryWanted(base().bot, {}, 100_000)).not.toBeNull();
    const air = base(); air.bot.entity.onGround = false; expect(carryWanted(air.bot, {}, 100_000)).toBeNull();
    const falling = base(); falling.bot.entity.velocity = new Vec3(0, -1.2, 0); expect(carryWanted(falling.bot, {}, 100_000)).toBeNull();
    const wet = base(); wet.bot.entity.isInWater = true; expect(carryWanted(wet.bot, {}, 100_000)).toBeNull();
    const hurtAt = 100_000 - CARRY_QUIET_AFTER_HURT_MS + 1;
    expect(carryWanted(base().bot, {}, 100_000, hurtAt)).toBeNull();
    expect(carryWanted(base().bot, {}, 100_000, hurtAt - 2)).not.toBeNull();
    const windowOpen = base(); windowOpen.bot.currentWindow = { id: 3 }; expect(carryWanted(windowOpen.bot, {}, 100_000)).toBeNull();
    const cursor = base(); cursor.bot.inventory.cursor = { name: 'dirt' }; expect(carryWanted(cursor.bot, {}, 100_000)).toBeNull();
    const dead = base(); dead.bot.health = 0; expect(carryWanted(dead.bot, {}, 100_000)).toBeNull();
  });

  it('a swap that did not leave the bucket in the hotbar is tried again after a gap, at most a few times in a life', async () => {
    const { bot } = bodyWith([...HOTBAR_FULL, BUCKET_IN_PACK]);
    bot.clickWindow.mockImplementation(async () => undefined); // the server did not do the swap
    const memory: FallMemory = {};
    let now = 100_000, tries = 0;
    for (let i = 0; i < 6; i++) {
      const plan = carryWanted(bot, memory, now);
      if (plan) {
        noteCarryTry(memory, now);
        const done = await carryBucket(bot, bot, memory, plan);
        expect(done.success).toBe(false);
        tries++;
        // right after a try the next is not made yet
        expect(carryWanted(bot, memory, now + CARRY_GAP_MS - 1)).toBeNull();
      }
      now += CARRY_GAP_MS;
    }
    expect(tries).toBe(CARRY_TRIES_PER_LIFE);
    expect(carryWanted(bot, memory, now + 10 * CARRY_GAP_MS)).toBeNull();
  });

  it('works the same in the End (any dimension), and a new life starts the count again', () => {
    const { bot } = bodyWith([...HOTBAR_FULL, BUCKET_IN_PACK], { game: { dimension: 'the_end' } });
    const memory: FallMemory = { carry: { tries: CARRY_TRIES_PER_LIFE } };
    // the same life: the count is used up
    expect(carryWanted(bot, memory, 100_000)).toBeNull();
    // a death and a respawn: the entity is a new one, the note of the old life is dropped
    bot.entity = { position: new Vec3(0.5, 65, 0.5), velocity: new Vec3(0, -0.078, 0), onGround: true, isInWater: false };
    expect(carryWanted(bot, memory, 200_000)).toMatchObject({ gives: 'stick' });
  });
});
