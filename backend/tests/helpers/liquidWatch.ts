import type { HandsSim } from './handsSim.js';

/**
 * What a scene with a liquid must never show, read on every tick of the sim (the sim has no harm of its own: a tick with the body's feet or head in a liquid of `liquids` takes 2 off
 * its health here, so that "health did not fall" is a fact of the run). `inLiquid`: ticks with the body in one. `standAgainst`: ticks with a liquid against the cell its feet or head are in.
 * `dugAgainst`: cells dug that had a liquid against them at that moment (a seal comes after a dig at the least by the place's own wait, so a dig beside lava shows here).
 * `maxZ`, `minY`: how far the body went.
 */
const FACES6: Array<[number, number, number]> = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];
export function watchLiquid(sim: HandsSim, liquids: RegExp = /^lava$/u) {
  const seen = { inLiquid: 0, standAgainst: 0, dugAgainst: [] as string[], maxZ: -Infinity, minY: Infinity, dug: 0 };
  const wet = (x: number, y: number, z: number) => liquids.test(String(sim.nameAt(x, y, z) ?? ''));
  const against = (x: number, y: number, z: number) => FACES6.some(([dx, dy, dz]) => wet(x + dx, y + dy, z + dz));
  const each = () => {
    const p = sim.bot.entity.position;
    const x = Math.floor(p.x), z = Math.floor(p.z), feet = Math.floor(p.y + 1e-3), head = Math.floor(p.y + 1.62);
    if (wet(x, feet, z) || wet(x, head, z)) { seen.inLiquid++; sim.bot.health = Math.max(0, sim.bot.health - 2); }
    if (against(x, feet, z) || against(x, head, z)) seen.standAgainst++;
    seen.maxZ = Math.max(seen.maxZ, z); seen.minY = Math.min(seen.minY, feet);
    const dugNow: string[] = sim.bot.dugBlocks;
    for (; seen.dug < dugNow.length; seen.dug++) {
      const [, where] = dugNow[seen.dug].split('@');
      const [dx, dy, dz] = where.split(',').map(Number);
      if (against(dx, dy, dz)) seen.dugAgainst.push(dugNow[seen.dug]);
    }
  };
  return { seen, each };
}
