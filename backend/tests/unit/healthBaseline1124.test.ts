import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { BotEventHandler } from '../../src/services/minebot/events/BotEventHandler.js';
import { isQuitting } from '../../src/services/minebot/utils/reconnectPolicy.js';

// 11/24 (trial, 00:50:09): a body that logged in with 5 health was told it had lost 15 (the base was an assumed 20).

function make(health: number | undefined) {
  const bot = Object.assign(new EventEmitter(), { health, food: 20, constantSkills: { getSkill: () => null }, entity: { id: 1 }, entities: {} });
  const damage: number[] = [];
  const handler = new BotEventHandler(bot as never, { isRunning: () => false } as never, []);
  handler.setEventReactionSystem({ handleDamage: async (d: { damage: number }) => { damage.push(d.damage); }, attackerBeyondWatch: () => null } as never);
  (handler as unknown as { registerHealth(): void }).registerHealth();
  const tell = async (hp: number) => { bot.health = hp; bot.emit('health'); await new Promise(resolve => setTimeout(resolve, 5)); };
  return { bot, damage, tell };
}

describe('the first health is the base', () => {
  it('a login at 5 (no health yet when the handler was made) is no fall of 15', async () => {
    const f = make(undefined);
    await f.tell(5);
    expect(f.damage).toEqual([]);
    await f.tell(1);                  // a real fall of 4 afterwards is still seen (critical: the reaction is told)
    expect(f.damage).toEqual([4]);
  });
  it('a body made with its health known still sees a fall from it', async () => {
    const f = make(20);
    await f.tell(8);
    expect(f.damage).toEqual([12]);
  });
});
describe('the client\'s own way out', () => {
  it('is told from a failure', () => {
    expect(isQuitting('disconnect.quitting')).toBe(true);
    expect(isQuitting('socketClosed')).toBe(false);
    expect(isQuitting(undefined)).toBe(false);
  });
});
