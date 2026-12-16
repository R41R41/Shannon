import { afterEach, describe, expect, it } from 'vitest';
import { createGround, stepContext, type Ground } from '../helpers/practiceGround.js';
import { mine, mineStopReason, MINE_CANNOT_PLACE } from '../../src/services/minebot/utils/primitives/mine.js';

// 12/16: mine takes no canPlace, so its reply must not tell the head to add one. The go inside it says "登るには canPlace が要る"; mine says what it can do instead.
let ground: Ground | null = null;
afterEach(() => { ground?.stop(); ground = null; });

describe('mine: a stop for want of something to lay', () => {
  it('turns go\'s "canPlace is needed" into what mine can do', () => {
    const said = mineStopReason('行き先は 4 段上で、道は途中までしか無い。登るには canPlace が要る (10,64,10) 道 0 歩。canPlace に置ける物を足す');
    expect(said.cannotPlace).toBe(true);
    expect(said.reason).not.toContain('canPlace');
    expect(said.reason).toContain('4 段上');
  });
  it('turns "nothing to lay for the climb" into the same', () => {
    const said = mineStopReason('行き先は 5 段上で、登るのに置く物が無い（持っていない stone） (1,2,3) 道 0 歩。荷の netherrack×9 を canPlace に足すか、集める');
    expect(said.cannotPlace).toBe(true);
    expect(said.reason).not.toContain('canPlace');
    expect(said.reason).not.toContain('持っていない');
  });
  it('leaves a reason that is not about laying as it was', () => {
    const said = mineStopReason('行き先は 隣の立てる所 (1,2,3)。道が塞がっている');
    expect(said).toEqual({ reason: '行き先は 隣の立てる所 (1,2,3)。道が塞がっている', cannotPlace: false });
  });
  it('the reply of a mine that cannot climb says "go with canPlace, then mine" and does not advise canPlace for mine', async () => {
    const g = createGround({ pathfinder: true }); g.bot.activeFurnaces = []; g.start(); ground = g;
    g.fill([5, 62, 5], [20, 63, 20], 'stone');
    g.set(12, 69, 12, 'netherrack');
    g.give('stone_pickaxe', 1);
    const outcome = await mine(stepContext(g.bot, undefined, 100), { block: 'netherrack', at: [{ x: 12, y: 69, z: 12 }], count: 1, canDig: ['netherrack'], maxDig: 0, seconds: 30 });
    expect(outcome.ok).toBe(false);
    if (/canPlace/u.test(outcome.text)) expect(outcome.text).toContain(MINE_CANNOT_PLACE);
    expect(outcome.text).not.toMatch(/登るには canPlace が要る|canPlace に足す|canPlace を足す/u);
  }, 100_000);
});
