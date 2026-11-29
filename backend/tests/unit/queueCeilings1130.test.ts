import { describe, expect, it } from 'vitest';
import { readEnvelope } from '../../src/services/minebot/integration/commonFca/bodyQueue.js';
import { actQueueMilliseconds, FAR_GO_QUEUE_MS, HUNT_ACT } from '../../src/services/minebot/utils/obsidianContract.js';
import { fightSecondsMax } from '../../src/services/minebot/utils/primitives/fight.js';

// 11/30: the head gives an act with the pearl hunt its seconds and 15 s, and an act with a go to one place 300 s (its minecraftActTime). The body turned back whole any queued
// command over 180 s that was no obsidian: every such go and hunt would have been refused, and neither side's tests could see it. These are the head's numbers.
const made = { life: 1, dim: 'overworld' as const, dimSince: 'd', bodyBoot: 'bb', connectionId: 'c', headBoot: 'h', obsSeq: 1 };
const taken = (hands: unknown[], maxMs: number) => {
  const read = readEnvelope({ id: 'skill:q1', kind: 'skill', skill: 'act', arguments: { hands },
    queue: { item: 'q1', after: null, node: null, maxMs, startBy: new Date(Date.now() + 60_000).toISOString(), queue: 't-run:hb-1:40', madeIn: made } } as never);
  return read !== null && read !== undefined && read.maxMs === maxMs;
};

describe('how long a queued act may run: the body takes what the head sends', () => {
  it('a go to one place: 300 s, near or far, and with other hands beside it', () => {
    expect(taken([{ do: 'go', to: { x: 10, y: 64, z: 10 } }], 300_000)).toBe(true);
    expect(taken([{ do: 'go', to: { x: 900, z: 10 }, seconds: 60 }, { do: 'mine', block: 'oak_log' }], 300_000)).toBe(true);
    expect(taken([{ do: 'go', to: { front: 5 } }], 300_000)).toBe(true);
    expect(taken([{ do: 'go', goals: [{ x: 900, y: 64, z: 10 }] }], 300_000)).toBe(true);
    expect(taken([{ do: 'go', to: { x: 10, z: 10 } }], 300_001)).toBe(false);
    expect(FAR_GO_QUEUE_MS).toBe(300_000);
  });
  it('a go to several places has the ordinary 180 s', () => {
    expect(taken([{ do: 'go', goals: [{ x: 1, z: 1 }, { x: 2, z: 2 }] }], 180_000)).toBe(true);
    expect(taken([{ do: 'go', goals: [{ x: 1, z: 1 }, { x: 2, z: 2 }] }], 180_001)).toBe(false);
  });
  it('the pearl hunt: its seconds and 15 s (315 s at the most the body\'s hand takes)', () => {
    expect(taken([{ do: 'fight', target: 'enderman', pearls: 12, seconds: 300 }], 315_000)).toBe(true);
    expect(taken([{ do: 'fight', target: ' minecraft:Enderman ', seconds: 175 }], 190_000)).toBe(true);
    expect(taken([{ do: 'fight', target: 'enderman', seconds: 175 }], 190_001)).toBe(false);
    expect(HUNT_ACT.seconds).toBe(fightSecondsMax({ target: 'enderman' }));
  });
  it('every other hand, and a hunt whose seconds are no hand\'s, has the ordinary 180 s', () => {
    for (const hand of [{ do: 'fight', target: 'zombie', seconds: 60 }, { do: 'fight', target: '#100', seconds: 300 }, { do: 'fight', target: 'enderman' },
      { do: 'fight', target: 'enderman', seconds: 301 }, { do: 'fight', target: 'enderman', seconds: Number.NaN }, { do: 'mine', block: 'stone', seconds: 300 }, { do: 'go' }, null, 'go']) {
      expect(actQueueMilliseconds({ hands: [hand] })).toBe(180_000);
    }
    expect(taken([{ do: 'mine', block: 'oak_log' }], 180_000)).toBe(true);
    expect(taken([{ do: 'mine', block: 'oak_log' }], 180_001)).toBe(false);
  });
  it('the longest hand counts, not the sum, and the obsidian batch keeps its own', () => {
    expect(actQueueMilliseconds({ hands: [{ do: 'go', to: { x: 1, z: 1 } }, { do: 'go', to: { x: 2, z: 2 } }] })).toBe(300_000);
    expect(actQueueMilliseconds({ hands: [{ do: 'go', to: { x: 1, z: 1 } }, { do: 'fight', target: 'enderman', seconds: 300 }] })).toBe(315_000);
    expect(actQueueMilliseconds({ hands: [{ do: 'obsidian', at: [{ x: 1, y: 2, z: 3 }], seconds: 300 }, { do: 'go', to: { x: 1, z: 1 } }] })).toBe(320_000);
  });
});
