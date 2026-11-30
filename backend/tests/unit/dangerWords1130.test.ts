import { describe, expect, it } from 'vitest';
import { closedWord, dangerReason, stoppedLine } from '../../src/services/minebot/utils/actReport.js';

// 11/30, run 8a, eighth try: a blaze's fireball and fire stopped a fight with `danger`, which read 溶岩が流れ込む, and the head read lava.
describe('the closed word of a danger stop', () => {
  it('mine keeps lava flowing in, whatever else it said', () => {
    expect(closedWord(dangerReason('mine', 'danger', 'lava が流れ込んだ'))).toBe('溶岩が流れ込む');
    expect(closedWord(dangerReason('mine', 'danger', '掘れるマスが無い: 溶岩の隣'))).toBe('溶岩が流れ込む');
    expect(closedWord(dangerReason(undefined, 'danger', undefined))).toBe('溶岩が流れ込む');
  });
  it('a fight stopped by creatures or fire the reflexes had the body for reads 反射, not lava', () => {
    const text = 'fight 止まった danger: 狩りの途中で blaze が狙っている。反射に任せて 5.0 秒待ったが収まらない（体力 12）';
    expect(closedWord(dangerReason('fight', 'danger', text))).toBe('反射');
    expect(stoppedLine(dangerReason('fight', 'danger', text), text)).not.toContain('溶岩');
  });
  it('a fight with no footing to fight on reads 足場が無い', () => {
    expect(closedWord(dangerReason('fight', 'danger', '敵から押される先の (1,2,3) が lava。戦う足場が無い（先に背後の壁・床を確保するか、場所を変える）'))).toBe('足場が無い');
  });
  it('a pickup that let go of the drops for health or enemies reads 反射; a mine that came to that through its pickup too', () => {
    expect(closedWord(dangerReason('pickup', 'danger', '拾わずに引いた。体力が低く敵が近い'))).toBe('反射');
    expect(closedWord(dangerReason('mine', 'danger', '落とし物は拾わずに引いた。敵が近い'))).toBe('反射');
  });
  it('other reasons pass through', () => {
    expect(dangerReason('fight', 'not_visible', 'x')).toBe('not_visible');
    expect(closedWord(dangerReason('go', 'limit_time', 'x'))).toBe('時間切れ');
  });
});
