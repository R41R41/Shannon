import { describe, expect, it } from 'vitest';
import { aimPitch } from '../../src/services/minebot/utils/primitives/shoot.js';

// 11/29 (Haiku, owner watching the crystals): the old search kept the first pitch whose height at the first tick past the mark was within
// a tenth of a block; on the low arc that height jumps by up to a block and a half a tick, so it climbed to a lob of 72-81 degrees and all
// four lobs missed. The aim is now the low arc, with the height read at the mark on the tick's segment.

/** The arrow as the game moves it (move, drag, gravity), its height read where its tick's segment crosses `horizontal`. */
function heightAt(speed: number, pitch: number, horizontal: number): number | null {
  let vx = Math.cos(pitch) * speed, vy = Math.sin(pitch) * speed, x = 0, y = 0;
  for (let tick = 0; tick < 300; tick++) {
    if (x + vx >= horizontal) return y + (horizontal - x) / vx * vy;
    x += vx; y += vy; vx *= 0.99; vy = vy * 0.99 - 0.05;
  }
  return null;
}

const marks: Array<[number, number]> = [[47, 42], [40, 30], [30, 20], [45, 25], [20, 30], [35, -5], [52, 10], [60, 0], [25, 40]];

describe('aimPitch: the low arc, read at the mark', () => {
  it('sends the arrow within five centimetres of the mark at every distance and height the crystals stand at', () => {
    for (const [horizontal, rise] of marks) {
      const aim = aimPitch(3, horizontal, rise);
      expect(aim, `${horizontal}m, +${rise}`).not.toBeNull();
      expect(Math.abs(heightAt(3, aim!.pitch, horizontal)! - rise), `${horizontal}m, +${rise}`).toBeLessThan(0.05);
    }
  });

  it('keeps the low arc: never the lob over it, and only a little above the straight line', () => {
    for (const [horizontal, rise] of marks) {
      const aim = aimPitch(3, horizontal, rise)!;
      const line = Math.atan2(rise, horizontal) * 180 / Math.PI, deg = aim.pitch * 180 / Math.PI;
      expect(deg, `${horizontal}m, +${rise}`).toBeGreaterThan(line);
      expect(deg - line, `${horizontal}m, +${rise}`).toBeLessThan(20);
    }
    // A crystal on a high pillar 47 m off and 42 m up: the old search lobbed it at about 72 degrees and 74 ticks.
    const tall = aimPitch(3, 47, 42)!;
    expect(tall.pitch * 180 / Math.PI).toBeLessThan(60);
    expect(tall.ticks).toBeLessThan(40);
  });

  it('flies a little longer the farther the mark, and still gives up past the bow\'s reach', () => {
    const near = aimPitch(3, 20, 0)!, far = aimPitch(3, 50, 0)!;
    expect(far.ticks).toBeGreaterThan(near.ticks);
    expect(far.pitch).toBeGreaterThan(near.pitch);
    expect(aimPitch(3, 400, 0)).toBeNull();
  });
});
