import { describe, expect, it } from 'vitest';
import { huntSoFar, mergeResumed } from '../../src/services/minebot/integration/commonFca/goResume.js';

// 11/30 (run 8a, third try): a hunt cut by a reflex after three kills was gone on by the body, and the head was told only of the one kill after it.
const report = (lines: Array<{ i: number; status?: string; line: string }>, more: Record<string, unknown> = {}): any => ({
  startedAt: 1, of: lines.length, done: lines.filter(l => l.status === 'done').length, ok: false, events: [],
  lines: lines.map(l => ({ do: 'fight', status: 'stopped', ...l })), ...more,
});
const CUT = '反射: 近接の敵が近い時の最小の 1 手（手の途中）。狩りのここまで: 倒した 3 体・今回のパール 2 個（持ち物の合計 4 個、目標は合計 12 個）・怒らせた 5 体';

describe('the numbers of a hunt that a reflex cut and the body went on with', () => {
  it('are put in front of the line of the run that went on', () => {
    const merged = mergeResumed(report([{ i: 1, line: CUT }]), report([{ i: 1, status: 'done', line: 'fight 済 狩りの数: 倒した 1 体・今回のパール 0 個' }]), 1);
    expect(merged.lines).toHaveLength(1);
    expect(merged.lines[0].line).toBe('反射で切られる前に倒した 3 体・拾ったパール 2 個（この後の数には入っていない）。fight 済 狩りの数: 倒した 1 体・今回のパール 0 個');
  });
  it('add up when it is cut again, and stand in front of the last run only', () => {
    const once = mergeResumed(report([{ i: 1, line: CUT }]), report([{ i: 1, line: '反射: もう一度。狩りのここまで: 倒した 1 体・今回のパール 1 個（持ち物の合計 5 個）' }]), 1);
    const twice = mergeResumed(once, report([{ i: 1, status: 'done', line: 'fight 済 狩りの数: 倒した 2 体・今回のパール 1 個' }]), 1);
    expect(twice.lines[0].line.startsWith('反射で切られる前に倒した 4 体・拾ったパール 3 個')).toBe(true);
    expect(twice.lines[0].line.match(/反射で切られる前に/gu)).toHaveLength(1);
  });
  it('are not put on the hands after it, and the hands before it stay as they were', () => {
    const before = report([{ i: 1, status: 'done', line: 'go 着いた' }, { i: 2, line: CUT }]);
    const after = report([{ i: 1, status: 'done', line: 'fight 済 狩りの数: 倒した 1 体' }, { i: 2, status: 'done', line: 'pickup 済' }]);
    const merged = mergeResumed(before, after, 2);
    expect(merged.lines.map((l: any) => l.i)).toEqual([1, 2, 3]);
    expect(merged.lines[0].line).toBe('go 着いた');
    expect(merged.lines[1].line.startsWith('反射で切られる前に倒した 3 体')).toBe(true);
    expect(merged.lines[2].line).toBe('pickup 済');
  });
  it('a go (no numbers of a hunt), and a hunt cut before any kill, are told as before', () => {
    expect(huntSoFar('反射: 近接の敵（手の途中）。途中まで: 進んだ 12 m')).toBe('');
    expect(huntSoFar('反射: 近接の敵（手の途中）。狩りのここまで: 倒した 0 体・今回のパール 0 個（持ち物の合計 4 個）')).toBe('');
    const merged = mergeResumed(report([{ i: 1, line: '反射: 途中' }]), report([{ i: 1, status: 'done', line: 'go 着いた' }]), 1);
    expect(merged.lines[0].line).toBe('go 着いた');
  });
});
