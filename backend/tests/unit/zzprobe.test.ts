import { it, vi } from 'vitest';
import pathfinder from 'mineflayer-pathfinder';
import { makeHandsSim, type Ground } from '../helpers/handsSim.js';
import { goWith } from '../../src/services/minebot/utils/primitives/walk.js';
const FLOOR = 64;
const flat0: Ground = (x, y, z) => Math.abs(x) > 40 || Math.abs(z) > 40 ? null : y < FLOOR ? 'stone' : 'air';
const flat: Ground = (x, y, z) => x === 1 && Math.abs(z) <= 6 && y >= FLOOR && y <= FLOOR + 3 ? 'stone' : flat0(x, y, z);
it('probe', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] });
  for (const tt of [0.011, 0.015, 0.03, 0.1]) {
    const sim = makeHandsSim(flat);
    sim.bot.pathfinder.tickTimeout = tt;
    const seen: string[] = [];
    sim.bot.on('path_update', (r: any) => seen.push(`${r.status}:${r.path.length}`));
    const ctx: any = { bot: sim.bot, stop: new AbortController().signal, deadline: Date.now() + 60000, facing: 'east', base: { x: 0, y: FLOOR, z: 0 } };
    const running = goWith(ctx, new pathfinder.goals.GoalBlock(12, FLOOR, 0), 3000, { opened: [], leaves: 0 });
    let done = false; running.then(() => { done = true; });
    for (let e = 0; e < 4000 && !done; e += 50) { sim.tick(); await vi.advanceTimersByTimeAsync(50); }
    const out = await running;
    console.log('TT', tt, seen.slice(0, 6).join(' '), 'n', seen.length, 'reached', out.reached, 'x', sim.bot.entity.position.x.toFixed(1));
  }
  vi.useRealTimers();
});
