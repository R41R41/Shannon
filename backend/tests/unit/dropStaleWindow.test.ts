import { afterEach, describe, expect, it } from 'vitest';
import { Vec3 } from 'vec3';
import { createGround, stepContext, type Ground } from '../helpers/practiceGround.js';
import { drop } from '../../src/services/minebot/utils/primitives/body.js';
import { tidy } from '../../src/services/minebot/utils/primitives/tidy.js';

// A furnace window left open sends every pack click in the furnace's numbering (the pack's slot s is the furnace's s-6). A tidy asked for leaf litter, roots, nylium, a fungus and dirt
// threw the pork, a bed, the eyes of ender and an axe instead, each 6 slots on. The window is closed before a click; a stack thrown by mistake is taken up and said.
let ground: Ground | null = null;
afterEach(() => { ground?.stop(); ground = null; });
const open = () => { ground?.stop(); ground = createGround({ pathfinder: true }); ground.start(); return ground; };

/** A clickWindow like the library's: it goes to the open window, in its numbering. A furnace window starts the pack at its slot 3, so the click lands on the pack's slot + 6. */
function withWindowClicks(g: Ground, stuckOpen = false) {
  const bot: any = g.bot;
  const opened = { type: 'minecraft:furnace', id: 3 };
  bot.currentWindow = opened;
  bot.closeWindow = (window: unknown) => { if (!stuckOpen && bot.currentWindow === window) bot.currentWindow = null; };
  bot.clickWindow = async (slot: number, button: number, mode: number) => {
    const real = bot.currentWindow ? slot + 6 : slot;
    const held = g.slots[real];
    if (!held || mode !== 4) return;
    const count = button === 1 ? held.count : 1;
    const name = String(held.name);
    g.take(name, count);
    const feet = g.bot.entity.position.floored();
    let at = new Vec3(feet.x + 1, feet.y, feet.z);
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) if (g.nameAt(feet.x + dx, feet.y - 2, feet.z + dz) === 'air') { at = new Vec3(feet.x + dx, feet.y - 2, feet.z + dz); break; }
    g.drop(name, count, at);
  };
}

/** The pack of the check: the asked kinds at slots s, and the stacks 6 slots on (pork, bed, eyes, axe) that must stay. */
function pack(g: Ground) {
  g.give('crimson_roots', 6);       // 9
  g.give('crimson_nylium', 2);      // 10
  g.give('dirt', 19);               // 11
  g.give('warped_fungus', 1);       // 12
  g.give('cooked_porkchop', 19);    // 13
  g.give('yellow_bed', 1);          // 14 (a different kind from the next so it is its own stack)
  g.give('ender_eye', 10);          // 15
  g.give('stone_axe', 1);           // 16
  g.give('cobblestone', 8);
  g.give('stone_pickaxe', 1);
}

describe('a window left open is closed before the throw', () => {
  it('drop throws what was asked for, not the stacks 6 slots on, and the pack keeps the eyes, pork, bed and axe', async () => {
    const g = open();
    withWindowClicks(g);
    pack(g);
    const out = await drop(stepContext(g.bot), { items: [{ item: 'crimson_roots' }, { item: 'crimson_nylium' }, { item: 'dirt', count: 19 }, { item: 'warped_fungus' }] });
    expect(out.ok, out.text).toBe(true);
    expect(g.countOf('crimson_roots')).toBe(0);
    expect(g.countOf('dirt')).toBeLessThanOrEqual(1);
    for (const [name, n] of [['cooked_porkchop', 19], ['yellow_bed', 1], ['ender_eye', 10], ['stone_axe', 1]] as const) expect(g.countOf(name), name).toBe(n);
    expect((g.bot as any).currentWindow).toBeNull();
  }, 40_000);

  it('tidy does the same: it throws only what the head named, and the line is true about it', async () => {
    const g = open();
    withWindowClicks(g);
    pack(g);
    const out = await tidy(stepContext(g.bot), { items: [{ item: 'crimson_roots' }, { item: 'crimson_nylium' }, { item: 'dirt', count: 19 }, { item: 'warped_fungus' }], keep: [{ item: 'yellow_bed', count: 1 }], room: 2 });
    expect(out.ok, out.text).toBe(true);
    expect(out.text).toContain('捨てた');
    expect(out.text).not.toContain('頼んでいない');
    for (const [name, n] of [['cooked_porkchop', 19], ['yellow_bed', 1], ['ender_eye', 10], ['stone_axe', 1]] as const) expect(g.countOf(name), name).toBe(n);
  }, 40_000);

  it('when the window cannot be closed and a stack not asked for is thrown, it is taken up again and the line says so', async () => {
    const g = open();
    withWindowClicks(g, true);
    pack(g);
    const out = await drop(stepContext(g.bot), { items: [{ item: 'crimson_roots' }, { item: 'warped_fungus' }] });
    expect(out.text).toContain('頼んでいない');
    expect(out.text).toContain('ender_eye×10');
    expect(g.countOf('ender_eye')).toBe(10);       // taken up again
    expect(out.ok).toBe(false);
    expect(out.reason).toBe('wrong_items_thrown');
    expect(g.countOf('crimson_roots')).toBe(6);       // the throw stopped at the first stray: the rest was not thrown
  }, 40_000);

  it('tidy never calls a throw of other things "nothing done": the line says what left the pack', async () => {
    const g = open();
    withWindowClicks(g, true);
    pack(g);
    const out = await tidy(stepContext(g.bot), { items: [{ item: 'crimson_roots' }, { item: 'warped_fungus' }], room: 2 });
    expect(out.ok).toBe(false);
    expect(out.reason).toBe('wrong_items_thrown');
    expect(out.text).toContain('頼んでいない');
  }, 40_000);
});
