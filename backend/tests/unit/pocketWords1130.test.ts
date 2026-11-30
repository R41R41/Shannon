import { describe, expect, it } from 'vitest';
import { arrivalPocketWords, countPocket, diggableAround, POCKET_HEAD_MAX, pocketHeadWords, pocketRecordWords } from '../../src/services/minebot/utils/walkPocket.js';
import { numbersFirst, pocketFirst } from '../../src/services/minebot/utils/primitives/fight.js';
import { stoppedLine } from '../../src/services/minebot/utils/actReport.js';
import type { BlockReader, Cell, MapBlock } from '../../src/services/minebot/utils/localMap.js';

// 11/30 fix 8 (C1, C2, C4): the sentence on a closed pocket and its way out, for the head of a line; and the sentence a go's arrival takes. Made-up worlds only (as walkPocket1130.test.ts).
const block = (name: string, solid = true): MapBlock => ({ name, solid });
const FLOOR = 63;
/** Ground at y 63 with a square pit of 5 by 5 cut `depth` deep at the origin; `top` names the blocks (the walls of the pit and the plain). */
const worldOf = (depth: number, names: { wall?: string; plain?: string } = {}, unloaded: (x: number, y: number, z: number) => boolean = () => false): BlockReader => (x, y, z) => {
  if (unloaded(x, y, z)) return null;
  const inPit = Math.abs(x) <= 2 && Math.abs(z) <= 2;
  if (y > FLOOR) return block('air', false);
  if (inPit && y > FLOOR - depth) return block('air', false);
  const wallish = Math.abs(x) <= 3 && Math.abs(z) <= 3;
  return block(wallish ? names.wall ?? 'stone' : names.plain ?? 'stone');
};
const BOTTOM: Cell = { x: 0, y: FLOOR - 6, z: 0 };

describe('C1: the pocket and the way out in one sentence', () => {
  it('names the size, the extent and the go to give with its arguments, in at most 120 characters, with no full stop and no coordinates', () => {
    const read = worldOf(7);
    const pocket = countPocket(read, [BOTTOM], { way: 'out' });
    expect(pocket.state).toBe('closed');
    const words = pocketHeadWords(read, BOTTOM, pocket);
    expect(words).toBe('囲いの中: 歩いて行ける床が25 マス（東西 5・南北 5）だけで歩いては出られない・出方: go に canDig ["stone"]・maxDig 50 を付けて掘る');
    expect(words.length).toBeLessThanOrEqual(POCKET_HEAD_MAX);
    expect(words).not.toContain('。');
    expect(words).not.toMatch(/\(\s*-?\d+\s*,/u);
  });

  it('the names to dig are read round the feet (at most three, no bedrock or obsidian, no air or water); none read: said in words, not guessed', () => {
    const read: BlockReader = (x, y, z) => {
      if (x === 1 && y === 64 && z === 0) return block('netherrack');
      if (x === -1 && y === 64 && z === 0) return block('bedrock');
      if (x === 0 && y === 64 && z === 1) return block('obsidian');
      if (x === 0 && y === 64 && z === -1) return block('water', false);
      if (x === 1 && y === 65 && z === 1) return block('dirt');
      if (x === 2 && y === 64 && z === 0) return block('stone');
      if (y === 63 && x === 0 && z === 0) return block('basalt');
      return block('air', false);
    };
    expect(diggableAround(read, { x: 0, y: 64, z: 0 })).toEqual(['basalt', 'netherrack', 'dirt']);
    const none = diggableAround(() => block('air', false), { x: 0, y: 64, z: 0 });
    expect(none).toEqual([]);
    const pocket = countPocket(worldOf(7), [BOTTOM], { way: 'out' });
    const words = pocketHeadWords(() => block('air', false), BOTTOM, pocket);
    expect(words).toContain('go に canDig（足元の周りの石のブロック名）・maxDig 50');
    expect(words).not.toMatch(/canDig \["/u);
  });

  it('a long list of names and a wide place still end within 120 characters', () => {
    const read = worldOf(7, { wall: 'deepslate_tiles' });
    const pocket = countPocket(read, [BOTTOM], { way: 'out' });
    const words = pocketHeadWords(read, BOTTOM, pocket);
    expect(words.length).toBeLessThanOrEqual(POCKET_HEAD_MAX);
    expect(words).toContain('canDig');
  });

  it('the words of a count for the record: closed N cells, open N cells or more, unknown with why', () => {
    expect(pocketRecordWords(countPocket(worldOf(7), [BOTTOM], { way: 'out' }))).toBe('閉 25 マス');
    expect(pocketRecordWords(countPocket(worldOf(1), [{ x: 10, y: 64, z: 10 }], { way: 'out' }))).toMatch(/^開 \d+ マス以上$/u);
    const unloaded = worldOf(7, {}, (x, y) => x === 3 && y >= FLOOR - 6);
    expect(pocketRecordWords(countPocket(unloaded, [BOTTOM], { way: 'out' }))).toMatch(/^不明 \d+ マス（隣に読み込まれていない所）$/u);
  });
});

describe('C1: where the sentence goes in the hunt\'s line', () => {
  const sentence = '囲いの中: 歩いて行ける床が約 160 マス（東西 14・南北 12）だけで歩いては出られない・出方: go に canDig ["stone","dirt"]・maxDig 50 を付けて掘る';
  const numbers = '倒した 1 体・今回のパール 0 個（持ち物の合計 0 個、目標は合計 2 個）・怒らせた 2 体・打った 40 回・場所を替えた 1 回・待った 8 秒';
  const rest = 'enderman #7 は 112 秒で倒れなかった。与えた打撃 0（振り 40）・受けた体力 0・食べた 0・屋根は既にある・怒らせた・天井9/9・仮柱撤去 0・最後は 2.7m・怒っている・体: fight（反射なし）（屋根の下で 3.0 秒見張り、#7（3.0m）の目が見えた）';

  it('the 7th run\'s shape (one kill, then the pocket): the whole sentence and the numbers are inside the first 240 characters', () => {
    const done = { ok: true, text: numbersFirst(`fight 済 ${rest}`, numbers) } as any;
    const line = pocketFirst(done, sentence).text;
    expect(line.startsWith(`fight 済 ${sentence}。狩りの数: 倒した 1 体`)).toBe(true);
    const head = line.slice(0, 240);
    expect(head).toContain(sentence);
    expect(head).toContain('狩りの数: 倒した 1 体');
  });

  it('a stopped hand: the sentence follows the stop word, and the root cause kept at 110 characters does not push it out of the 340', () => {
    const text = pocketFirst({ ok: false, text: numbersFirst(`fight 止まった limit_time: ${rest}`, numbers) } as any, sentence).text;
    const cause = 'あ'.repeat(110);
    const line = stoppedLine('limit_time', text, undefined, cause);
    expect(line.length).toBeLessThanOrEqual(340);
    expect(line).toContain(sentence);
    expect(line).toContain(`（元: ${cause}）`);
    expect(text.startsWith(`fight 止まった limit_time: ${sentence}。狩りの数: `)).toBe(true);
  });

  it('with no pocket the line is returned as it was, to the character; a text that is not a hand\'s line is left alone', () => {
    const done = { ok: true, text: numbersFirst(`fight 済 ${rest}`, numbers) } as any;
    expect(pocketFirst(done, '')).toBe(done);
    expect(pocketFirst(done, '').text).toBe(done.text);
    const other = { ok: true, text: 'go 着いた (1,64,1)' } as any;
    expect(pocketFirst(other, sentence)).toBe(other);
  });
});

describe('C2: the sentence a go\'s arrival takes', () => {
  const plainStart = () => countPocket(worldOf(1), [{ x: 10, y: 64, z: 10 }], { way: 'out' });      // open
  it('dug (or laid) its way into a closed place smaller than where it began: the sentence, with the way out', () => {
    const read = worldOf(7);
    const words = arrivalPocketWords(read, plainStart(), BOTTOM, 12);
    expect(words).toBe('着いた所は、歩いて行ける床が25 マス（東西 5・南北 5）だけで歩いては出られない・出方: go に canDig ["stone"]・maxDig 50 を付けて掘る。');
    expect(words.length).toBeLessThanOrEqual(POCKET_HEAD_MAX + 1);
  });
  it('a closed place that began closed and larger counts as smaller too; one not smaller says nothing', () => {
    const read = worldOf(7);
    const bigger = { ...countPocket(read, [BOTTOM], { way: 'out' }), cells: 160 };
    expect(arrivalPocketWords(read, bigger, BOTTOM, 3)).toContain('着いた所は');
    const same = countPocket(read, [BOTTOM], { way: 'out' });
    expect(arrivalPocketWords(read, same, BOTTOM, 3)).toBe('');
    expect(arrivalPocketWords(read, { ...same, cells: 10 }, BOTTOM, 3)).toBe('');
  });
  it('nothing dug or laid: no sentence, and not even a count', () => {
    expect(arrivalPocketWords(worldOf(7), plainStart(), BOTTOM, 0)).toBe('');
  });
  it('arrived on open ground, or where the count is not known: no sentence', () => {
    expect(arrivalPocketWords(worldOf(1), plainStart(), { x: 10, y: 64, z: 10 }, 5)).toBe('');
    const unloaded = worldOf(7, {}, (x, y) => x === 3 && y >= FLOOR - 6);
    expect(arrivalPocketWords(unloaded, plainStart(), BOTTOM, 5)).toBe('');
  });
  it('the start was not counted (a go that may neither dig nor lay): no sentence', () => {
    expect(arrivalPocketWords(worldOf(7), null, BOTTOM, 5)).toBe('');
  });
  // 11/30 run 8a, eighth try: a go that laid 14 blocks began at "不明 800 マス（時間切れ）" and came to a closed bridge of 33 cells, and said nothing. A cut count is a lower bound.
  it('the start count was cut (time): the place it came to counts as smaller when it is closed at fewer cells than the cut count had; not when it is not', () => {
    const cutStart = { ...plainStart(), state: 'unknown' as const, unknownBecause: 'time' as const, cells: 800 };
    expect(arrivalPocketWords(worldOf(7), cutStart, BOTTOM, 14)).toContain('着いた所は');
    expect(arrivalPocketWords(worldOf(7), { ...cutStart, cells: 10 }, BOTTOM, 14)).toBe('');
    expect(arrivalPocketWords(worldOf(1), cutStart, { x: 10, y: 64, z: 10 }, 14)).toBe('');
  });
});
