/**
 * The scan kept for the observation's `world.scan` (r4 contract 1; made by utils/worldScan at a spawn). Apart from the scan itself so the
 * observation reads it without the scan's imports.
 */
import { Vec3 } from 'vec3';
import { compassDirection } from './landmarks.js';

/** "北東 60m・下 3": the compass way and distance across from `from` to a cell's centre, then up or down from the feet's cell. */
export function wayWords(from: { x: number; y: number; z: number }, to: { x: number; y: number; z: number }): string {
  const across = Math.hypot(to.x + 0.5 - from.x, to.z + 0.5 - from.z);
  const dy = Math.round(to.y - Math.floor(from.y + 1e-3));
  const way = across < 0.75 ? 'ここ' : `${compassDirection(from, { x: to.x + 0.5, z: to.z + 0.5 })} ${Math.round(across)}m`;
  return `${way}・${dy > 0 ? `上 ${dy}` : dy < 0 ? `下 ${-dy}` : '同じ高さ'}`;
}

export type ScanTrigger = 'login' | 'reconnect' | 'respawn' | 'portal';
export interface WorldScanState {
  trigger: ScanTrigger;
  /** When the scan ended (ISO). */
  at: string;
  dimension: string;
  center: { x: number; y: number; z: number };
  text: string;
  rows: string[];
  chunks: number;
  reach: number;
  ms: number;
  partial?: boolean;
  /** A first actual, bounded view before the spawn's normal loading wait; unread range remains. */
  preliminary?: boolean;
  /** S8's loaded share; a preliminary scan instead reports its actual read share (unknown when the view distance is unknown). */
  coverage?: number;
  /** Start of this scan; `at` is its completion/publication time. */
  startedAt?: string;
  /** r5: the furthest ring of loaded chunks from the body's own (chunks, square), the view distance the server sends (when known), and how long the scan waited after the spawn. */
  radiusChunks?: number;
  viewDistance?: number;
  waitedMs?: number;
}

/** The observation's `world.scan`: the last scan, while the body is in the dimension it was made in. */
export function worldScanView(bot: unknown): WorldScanState | null {
  const body = bot as { worldScan?: WorldScanState; game?: { dimension?: unknown } } | undefined;
  const scan = body?.worldScan;
  if (!scan || scan.dimension !== String(body?.game?.dimension ?? '')) return null;
  return scan;
}

const MINE_HAND = /mine (\w+) (-?\d+),(-?\d+),(-?\d+)/gu;
const IRON_ROW = /^鉄鉱石[^]*?最寄り \((-?\d+),(-?\d+),(-?\d+)\)/u;

/**
 * The scan is taken once at a spawn and its ore rows were said as they were then: a vein the body had since mined out stayed a row of "鉄鉱石 ×N 最寄り (x,y,z)" and
 * a hand to mine it (she walked about 2 minutes to an iron she had dug out, and lost 3 of the pickaxe's uses). The observation's copy of the scan is read against the
 * world as it is now: where a named ore's cell is loaded and no longer that block, the row says it was mined (the cell and what stands there) and the hand to it is not offered.
 * A cell that is not loaded is left as the scan said it. The scan object itself is not changed.
 */
export function scanAtNow(bot: unknown, scan: WorldScanState): WorldScanState {
  const body = bot as { blockAt?: (position: unknown, extra?: boolean) => { name?: unknown } | null } | undefined;
  if (typeof body?.blockAt !== 'function') return scan;
  const standing = (x: number, y: number, z: number): string | null => {
    try { const block = body.blockAt!(new Vec3(x, y, z), false); return block ? String(block.name) : null; } catch { return null; }
  };
  const rows = scan.rows.map(row => {
    const match = IRON_ROW.exec(row);
    if (!match) return row;
    const there = standing(Number(match[1]), Number(match[2]), Number(match[3]));
    if (there === null || /iron_ore$/u.test(there)) return row;
    // The row may carry a second candidate (「｜空気に面した最寄り (x,y,z) …」): keep it when its cell still holds iron.
    const second = /｜空気に面した最寄り \((-?\d+),(-?\d+),(-?\d+)\)[^]*$/u.exec(row);
    const secondThere = second ? standing(Number(second[1]), Number(second[2]), Number(second[3])) : null;
    const kept = second && (secondThere === null || /iron_ore$/u.test(secondThere)) ? second[0] : '';
    return `鉄鉱石: 走査の最寄り (${match[1]},${match[2]},${match[3]}) は今は ${there}（掘り済み）。この最寄りの行はもう使えない。残りの鉄は地図・目印か mc_probe kind=scan で確かめる${kept}`;
  });
  const sentences = scan.text.split('。').map(sentence => {
    const hands = [...sentence.matchAll(MINE_HAND)];
    if (!hands.length) return sentence;
    const gone = hands.map(hand => ({ hand, there: standing(Number(hand[2]), Number(hand[3]), Number(hand[4])) }))
      .filter(entry => entry.there !== null && entry.there !== entry.hand[1]);
    if (!gone.length) return sentence;
    const cells = gone.map(entry => `(${entry.hand[2]},${entry.hand[3]},${entry.hand[4]}) は今は ${entry.there}`).join('・');
    return gone.length === hands.length
      ? `走査の ${hands[0]![1]} の座標 ${cells}（掘り済み。この走査の行は使えない）`
      : `${sentence}（ただし ${cells}＝掘り済み）`;
  });
  const text = sentences.join('。');
  return text === scan.text && rows.every((row, index) => row === scan.rows[index]) ? scan : { ...scan, text, rows };
}
