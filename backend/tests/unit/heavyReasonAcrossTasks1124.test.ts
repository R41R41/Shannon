import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { heavyReason, Incidents } from '../../src/services/minebot/utils/incidents.js';

// 11/24 trial: the first stop of a kind (its scene is saved) and the stop the body explains (the second at the same place is held) were counted for each task id, so a new task id
// (the head draws its plan again) made the same hand stopping the same way a first again. They are the hand, the code and the place.
const lines = (line: string, d = 'mine') => ({ ok: false, lines: [{ i: 1, do: d, status: 'stopped' as const, line }] });
const mineStop = '無い: mine 止まった unreachable: まだ 1 個ほしいが、1 マスに届かない: (2,65,-96)（自分から下7）';
const timeout = 'go 止まった search_timeout: 道探しが 5 秒で終わらない（道の有無は不明。2,719 マス調べた、(14,71,-14) まで・あと 86m） (14,71,-12) 道 15 歩・掘 0・置 6・引き直し 3 回。同じ方角の 20〜40m 先の立てる所を中継点にして go を出し直すか、dig と walk の階段・縦穴で（1 マスずつ手で掘ると 1 分に数 m しか進まない）';

describe('the first stop of a kind, across task ids', () => {
  it('is first once for the same hand and code, whatever the task', () => {
    const seen = new Set<string>();
    expect(heavyReason(lines(mineStop) as never, 3000, 18, false, seen, 'task-a')).toBe('first:mine/unreachable');
    expect(heavyReason(lines(mineStop) as never, 3000, 18, false, seen, 'task-b')).toBeNull();
    expect(heavyReason(lines(mineStop) as never, 3000, 18, false, seen, 'task-a')).toBeNull();
  });
  it('is first again for another hand or another code', () => {
    const seen = new Set<string>();
    expect(heavyReason(lines(mineStop) as never, 3000, 18, false, seen, 'task-a')).toBe('first:mine/unreachable');
    expect(heavyReason(lines('無い: dig 止まった unreachable: …', 'dig') as never, 3000, 18, false, seen, 'task-b')).toBe('first:dig/unreachable');
    expect(heavyReason(lines('無い: mine 止まった no_block: …') as never, 3000, 18, false, seen, 'task-b')).toBe('first:mine/no_block');
  });
  it('a stop the body explains is the second at the same place in another task too', () => {
    const seen = new Set<string>();
    expect(heavyReason(lines(timeout, 'go') as never, 9000, 18, false, seen, 'task-a')).toBeNull();
    expect(heavyReason(lines(timeout, 'go') as never, 9000, 18, false, seen, 'task-b')).toBe('explained:go/search_timeout');
  });
});

describe('the kinds seen, across a new login', () => {
  it('a second Incidents given the same set does not see the same hand stopping the same way as a first', async () => {
    const seen = new Set<string>();
    const holdFile = path.join(os.tmpdir(), `incident-hold-${process.pid}-${Date.now()}.json`);
    const report = lines(mineStop) as never;
    const first = new Incidents({ health: 20, on: () => undefined }, { holdFile, scene: null, seen });
    await first.afterAct({ id: 'c1', context: { taskId: 'task-a' } }, report, 3000);
    expect([...seen]).toEqual(['mine|unreachable']);
    const again = new Incidents({ health: 20, on: () => undefined }, { holdFile, scene: null, seen });
    expect(heavyReason(report, 3000, 18, false, (again as unknown as { seen: Set<string> }).seen, 'task-a')).toBeNull();
    // Without one, each Incidents counts for itself.
    const alone = new Incidents({ health: 20, on: () => undefined }, { holdFile, scene: null });
    expect(heavyReason(report, 3000, 18, false, (alone as unknown as { seen: Set<string> }).seen, 'task-a')).toBe('first:mine/unreachable');
  });
});
