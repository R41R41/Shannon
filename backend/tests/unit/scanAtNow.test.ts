import { describe, expect, it } from 'vitest';
import { scanAtNow, type WorldScanState } from '../../src/services/minebot/utils/worldScanState.js';

const scan = (): WorldScanState => ({
  trigger: 'login', at: '2026-11-24T15:23:00.000Z', dimension: 'overworld', center: { x: 0, y: 64, z: 0 },
  text: '読み込み済みの 473 チャンクを調べた。鉄鉱石は2候補: 近い鉄 東 7m・下 9（手: mine iron_ore -102,59,-133 count=3）／空気に面した鉄 南東 41m・下 6（手: mine iron_ore -79,62,-104 count=3）。水源は 南西 13m。',
  rows: ['鉄鉱石 ×33 最寄り (-102,59,-133) 東 7m・下 9 3個の塊・埋まり｜空気に面した最寄り (-79,62,-104) 南東 41m・下 6', '水源 ×10 最寄り (-116,61,-121) 南西 13m・下 7'],
  chunks: 473, reach: 210, ms: 100,
});
/** A world where the cells named are what the map says (null: not loaded). */
const world = (cells: Record<string, string | null>) => ({ blockAt: (p: { x: number; y: number; z: number }) => {
  const name = cells[`${p.x},${p.y},${p.z}`];
  return name === undefined || name === null ? null : { name };
} });

describe('the scan read against the world now', () => {
  it('is the same object when every named cell is as the scan said, or not loaded', () => {
    const s = scan();
    expect(scanAtNow(world({ '-102,59,-133': 'iron_ore', '-79,62,-104': 'iron_ore' }), s)).toBe(s);
    expect(scanAtNow(world({}), s)).toBe(s);
    expect(scanAtNow({}, s)).toBe(s);
  });
  it('says a mined vein was mined, in the row and in the text, and keeps the other candidate', () => {
    const s = scan();
    const out = scanAtNow(world({ '-102,59,-133': 'air', '-79,62,-104': 'iron_ore' }), s);
    expect(out).not.toBe(s);
    expect(out.rows[0]).toContain('掘り済み');
    expect(out.rows[0]).toContain('(-102,59,-133) は今は air');
    expect(out.rows[0]).toContain('｜空気に面した最寄り (-79,62,-104)');
    expect(out.rows[1]).toBe(s.rows[1]);
    expect(out.text).toContain('（ただし (-102,59,-133) は今は air＝掘り済み）');
    expect(out.text).toContain('mine iron_ore -79,62,-104');
    expect(s.rows[0]).not.toContain('掘り済み');
  });
  it('drops the hand when every cell it names is gone', () => {
    const out = scanAtNow(world({ '-102,59,-133': 'air', '-79,62,-104': 'stone' }), scan());
    expect(out.text).toContain('掘り済み。この走査の行は使えない');
    expect(out.text).not.toContain('mine iron_ore');
    expect(out.text).toContain('水源は 南西 13m');
  });
});
