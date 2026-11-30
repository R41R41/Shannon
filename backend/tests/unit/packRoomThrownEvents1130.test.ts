import { describe, expect, it } from 'vitest';
import { handReasons, noteBodyThrown, trackPack } from '../../src/services/minebot/utils/packEvents.js';

// 11/30 PACK1: the body threw eight spider eyes to make room while a mine hand ran, and the head was told "unexplained". The numbers here are made up.
function pack(counts: Record<string, number>) {
  return { inventory: { items: () => Object.entries(counts).filter(([, count]) => count > 0).map(([name, count]) => ({ name, count })) } };
}

describe('what the body threw to make room, inside a hand', () => {
  it('is told as thrown, and the mined ore as mined', () => {
    const bot = pack({ spider_eye: 8, cobblestone: 20 });
    const track = trackPack(bot);
    noteBodyThrown(bot, 'spider_eye', 8);
    bot.inventory.items = pack({ cobblestone: 20, raw_iron: 3 }).inventory.items;
    const events: Array<{ item: string; count: number; reason: string }> = [];
    track.finish(handReasons({ do: 'mine' }) ?? {}, event => events.push(event as never));
    expect(events).toContainEqual({ item: 'spider_eye', count: -8, reason: 'thrown' });
    expect(events).toContainEqual({ item: 'raw_iron', count: 3, reason: 'mined' });
    expect(events.some(event => event.reason === 'unexplained')).toBe(false);
  });

  it('counts only what was thrown and leaves a loss that has no reason as it was', () => {
    const bot = pack({ spider_eye: 8, rotten_flesh: 5 });
    const track = trackPack(bot);
    noteBodyThrown(bot, 'spider_eye', 3);
    bot.inventory.items = pack({ spider_eye: 5, rotten_flesh: 2 }).inventory.items;
    const events: Array<{ item: string; count: number; reason: string }> = [];
    track.finish(handReasons({ do: 'mine' }) ?? {}, event => events.push(event as never));
    expect(events).toContainEqual({ item: 'spider_eye', count: -3, reason: 'thrown' });
    expect(events).toContainEqual({ item: 'rotten_flesh', count: -3, reason: 'unexplained' });
  });

  it('is not told again by a later hand that changes nothing', () => {
    const bot = pack({ cobblestone: 5 });
    noteBodyThrown(bot, 'spider_eye', 8);
    const track = trackPack(bot);
    const events: unknown[] = [];
    track.finish({}, event => events.push(event));
    expect(events).toEqual([]);
  });
});
