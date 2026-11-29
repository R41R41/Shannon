import { Vec3 } from 'vec3';
import { describe, expect, it, vi } from 'vitest';

// 11/29 (Haiku, owner watching): the frames report named the twelve frames and no spawner, so the head never knew where the room's
// silverfish spawner was and set eyes while silverfish kept coming. The spawner near the frames is said first, with the dig to break it.

const frames = [new Vec3(10, 30, 20), new Vec3(11, 30, 20), new Vec3(12, 30, 20)];
let spawners: Vec3[] = [];
vi.mock('../../src/services/minebot/utils/loadedBlockScan.js', () => ({
  scanLoadedBlocks: vi.fn((bot: any, names: Iterable<string>, options: { maxDistance?: number; maxHits?: number } = {}) => {
    const wanted = [...names];
    const origin = bot.entity.position;
    const pick = wanted.includes('end_portal_frame') ? frames.map(position => ({ name: 'end_portal_frame', position }))
      : wanted.includes('spawner') ? spawners.map(position => ({ name: 'spawner', position })) : [];
    const hits = pick.map(hit => ({ ...hit, distance: hit.position.distanceTo(origin) }))
      .filter(hit => hit.distance <= (options.maxDistance ?? Infinity))
      .sort((a, b) => a.distance - b.distance).slice(0, options.maxHits ?? Infinity);
    return { hits, columns: 100, reachMetres: 96, sectionsScanned: 1 };
  }),
}));

import { strongholdFramesReport } from '../../src/services/minebot/utils/huntStructures.js';

const bot = () => ({ entity: { position: new Vec3(5, 40, 15) }, blockAt: () => null, placeMemory: { remember: () => undefined } });

describe('the portal room spawner in the frames report', () => {
  it('says the spawner next to the frames first, with the dig that breaks it', () => {
    spawners = [new Vec3(11, 31, 26)];
    const report = strongholdFramesReport(bot(), { radius: 64 });
    expect(report.text.startsWith('先に: 部屋にシルバーフィッシュのスポナー (11, 31, 26)')).toBe(true);
    expect(report.text).toContain('まず dig at=(11, 31, 26) で壊す');
    expect(report.text).toContain('エンドポータルの枠を発見: 3個');
    expect(report.found).toHaveLength(3);
  });

  it('says nothing of a spawner far from the frames (another room of the stronghold)', () => {
    spawners = [new Vec3(60, 30, 80)];
    const report = strongholdFramesReport(bot(), { radius: 64 });
    expect(report.text.startsWith('エンドポータルの枠を発見: 3個')).toBe(true);
    expect(report.text).not.toContain('スポナー');
  });

  it('says nothing when the spawner is already broken', () => {
    spawners = [];
    const report = strongholdFramesReport(bot(), { radius: 64 });
    expect(report.text.startsWith('エンドポータルの枠を発見: 3個')).toBe(true);
  });
});
