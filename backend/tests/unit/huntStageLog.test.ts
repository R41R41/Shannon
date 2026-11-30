import { describe, expect, it } from 'vitest';
import { huntStage, resetHuntStage } from '../../src/services/minebot/utils/huntStageLog.js';

describe('huntStage: one line each time the stage changes', () => {
  it('tells a new stage, keeps quiet for the same one, and says how long the last one took', () => {
    const bot = {}, lines: string[] = [];
    const sink = (l: string) => lines.push(l);
    expect(huntStage(bot, '屋根を建てる', '対象 #5', sink, 1_000)).toContain('屋根を建てる');
    expect(huntStage(bot, '屋根を建てる', '対象 #5', sink, 2_000)).toBeNull();
    const next = huntStage(bot, '屋根の下で睨む', '', sink, 13_500);
    expect(next).toContain('前の「屋根を建てる」は 12.5 秒');
    expect(lines).toHaveLength(2);
  });
  it('a hand\'s start tells the first stage again, and bodies are kept apart', () => {
    const a = {}, b = {}, lines: string[] = [];
    const sink = (l: string) => lines.push(l);
    huntStage(a, '見張る', '', sink, 0);
    expect(huntStage(b, '見張る', '', sink, 0)).not.toBeNull();
    resetHuntStage(a);
    expect(huntStage(a, '見張る', '', sink, 5)).not.toBeNull();
    expect(lines).toHaveLength(3);
  });
});
