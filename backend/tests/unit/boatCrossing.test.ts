import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';
import { Vec3 } from 'vec3';
import { boatFromWood, crossByBoat, floatingBoatNear, lookDegrees, noteBoatModMissing, parseBoatLine, sampleColumn, waterRunAlong, type ColumnReader } from '../../src/services/minebot/utils/boatCrossing.js';

// Land (stone to y62) for x < 10, a sea (water to y62) from x=10 to x=99, land again from x=100. Small made-up numbers only.
const world: ColumnReader = (x, y, _z) => {
  if (x > 300) return null;
  if (x >= 10 && x < 100) return y <= 62 ? 'water' : 'air';
  return y <= 62 ? 'stone' : 'air';
};

describe('the water on a go\'s line', () => {
  it('reads a column as water, land or not loaded', () => {
    expect(sampleColumn(world, 20, 0, 63)).toEqual({ kind: 'water', y: 62 });
    expect(sampleColumn(world, 0, 0, 63)).toEqual({ kind: 'land' });
    expect(sampleColumn(world, 400, 0, 63)).toEqual({ kind: 'unknown' });
  });

  it('finds the sea between two shores, with its far end', () => {
    const run = waterRunAlong(world, { x: 0.5, y: 63, z: 0.5 }, { x: 150, z: 0.5 });
    expect(run).toMatchObject({ startM: 10, endM: 99, y: 62, open: false });
    expect(run?.end).toEqual({ x: 99, y: 62, z: 0 });
  });

  it('leaves a short pond and water that begins far away to the walk', () => {
    const pond: ColumnReader = (x, y) => (x >= 5 && x < 15 ? (y <= 62 ? 'water' : 'air') : y <= 62 ? 'stone' : 'air');
    expect(waterRunAlong(pond, { x: 0.5, y: 63, z: 0.5 }, { x: 100, z: 0.5 })).toBeNull();
    expect(waterRunAlong(world, { x: -60.5, y: 63, z: 0.5 }, { x: 150, z: 0.5 })).toBeNull();
  });

  it('marks a sea that runs on into ground not yet loaded as open', () => {
    const far: ColumnReader = (x, y) => (x > 60 ? null : x >= 10 ? (y <= 62 ? 'water' : 'air') : y <= 62 ? 'stone' : 'air');
    expect(waterRunAlong(far, { x: 0.5, y: 63, z: 0.5 }, { x: 200, z: 0.5 })).toMatchObject({ startM: 10, endM: 60, open: true });
  });
});

describe('the MOD\'s lines', () => {
  it('reads the body\'s own results and leaves another bot\'s', () => {
    expect(parseBoatLine('BOTBOAT_RESULT bot=Me status=arrived requested=1,62,2 water_end=1,62,2 remaining_distance=0.0', 'Me'))
      .toMatchObject({ kind: 'result', status: 'arrived', waterEnd: { x: 1, y: 62, z: 2 }, remaining: 0 });
    expect(parseBoatLine('BOTBOAT_RESULT bot=Me status=failed reason=stuck', 'Me')).toMatchObject({ kind: 'result', status: 'failed', reason: 'stuck' });
    expect(parseBoatLine('BOTBOAT_RESULT bot=Other status=arrived', 'Me')).toBeNull();
    expect(parseBoatLine('[BotBoat] planning: bot=Me goal=1,62,2', 'Me')).toEqual({ kind: 'planning' });
    expect(parseBoatLine('BOTBOAT_STATUS bot=Me state=IDLE', 'Me')).toMatchObject({ kind: 'status', status: 'IDLE' });
  });

  it('turns a look into the server\'s degrees (south 0, down positive)', () => {
    const down = lookDegrees({ x: 0, y: 64, z: 0 }, { x: 0, y: 62, z: 2 });
    expect(down.yaw).toBeCloseTo(0);
    expect(down.pitch).toBeCloseTo(45);
    expect(lookDegrees({ x: 0, y: 64, z: 0 }, { x: -2, y: 64, z: 0 }).yaw).toBeCloseTo(90);
  });
});

/** A body on the shore with the given pack, whose server answers commands as `server` says. */
function fakeBot(pack: Array<{ name: string; count: number }>, server: (command: string, bot: any) => void) {
  const bot: any = new EventEmitter();
  bot.username = 'Me';
  bot.game = { dimension: 'overworld' };
  bot.entity = { position: new Vec3(8.5, 63, 0.5) };
  bot.entities = {};
  bot.inventory = { items: () => pack };
  bot.blockAt = (p: Vec3) => { const name = world(p.x, p.y, p.z); return name ? { name } : null; };
  bot.chat = vi.fn((text: string) => server(text, bot));
  bot.removeListener = bot.off.bind(bot);
  return bot;
}
const ctxOf = (bot: any) => ({ bot, stop: new AbortController().signal, deadline: Date.now() + 120_000, facing: 'north' as const, base: { x: 8, y: 63, z: 0 } });
const walkNever = async () => ({ ok: false, text: 'walk not expected' });

beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] }));
afterEach(() => vi.useRealTimers());

describe('crossByBoat before the walk of a go', () => {
  it('says nothing over land (a go with no long water is as before)', async () => {
    const bot = fakeBot([{ name: 'oak_planks', count: 20 }], () => { throw new Error('no command expected'); });
    bot.entity.position = new Vec3(-100.5, 63, 0.5);
    const result = await crossByBoat(ctxOf(bot), { x: -40, y: 63, z: 0 }, walkNever);
    expect(result).toEqual({ rowed: false, said: '' });
    expect(bot.chat).not.toHaveBeenCalled();
  });

  it('says in plain words that there was no wood, and asks the server nothing', async () => {
    const bot = fakeBot([{ name: 'cobblestone', count: 20 }], () => { throw new Error('no command expected'); });
    const result = await crossByBoat(ctxOf(bot), { x: 120, y: 63, z: 0 }, walkNever);
    expect(result.rowed).toBe(false);
    expect(result.said).toMatch(/90m の水があったが、ボートを作る板.*足りず、ボートは使わなかった/u);
    expect(bot.chat).not.toHaveBeenCalled();
  });

  it('gives up within seconds on a server without the MOD, and does not ask that connection again for a while', async () => {
    const bot = fakeBot([{ name: 'oak_boat', count: 1 }], (command, b) => {
      if (command.startsWith('/botboat')) setTimeout(() => b.emit('messagestr', 'Unknown or incomplete command, see below for error', 'system'), 100);
    });
    const promise = crossByBoat(ctxOf(bot), { x: 120, y: 63, z: 0 }, walkNever);
    await vi.advanceTimersByTimeAsync(500);
    expect(await promise).toEqual({ rowed: false, said: '' });
    expect(bot.chat).toHaveBeenCalledTimes(1);
    const again = await crossByBoat(ctxOf(bot), { x: 120, y: 63, z: 0 }, walkNever);
    expect(again).toEqual({ rowed: false, said: '' });
    expect(bot.chat).toHaveBeenCalledTimes(1);
  });

  it('gives up on silence too (no answer in 3 seconds)', async () => {
    const bot = fakeBot([{ name: 'oak_boat', count: 1 }], () => {});
    const promise = crossByBoat(ctxOf(bot), { x: 120, y: 63, z: 0 }, walkNever);
    await vi.advanceTimersByTimeAsync(3500);
    expect(await promise).toEqual({ rowed: false, said: '' });
  });

  it('rows across in a boat already sat in, leg by leg, gets out at the far shore, and says how far', async () => {
    const sent: string[] = [];
    const bot = fakeBot([], (command, b) => {
      sent.push(command);
      const [, verb, , x, y, z] = command.split(' ');
      if (verb === 'status') setTimeout(() => b.emit('messagestr', 'BOTBOAT_STATUS bot=Me state=IDLE', 'system'), 50);
      if (verb === 'goto') {
        setTimeout(() => b.emit('messagestr', `[BotBoat] planning: bot=Me goal=${x},${y},${z}`, 'system'), 50);
        setTimeout(() => {
          b.vehicle.position = new Vec3(Number(x) + 0.5, 62.5, Number(z) + 0.5);
          b.entity.position = b.vehicle.position.offset(0, 0.5, 0);
          b.emit('messagestr', `BOTBOAT_RESULT bot=Me status=arrived requested=${x},${y},${z} water_end=${x},${y},${z} remaining_distance=0.0`, 'system');
        }, 2000);
      }
    });
    bot.entity.position = new Vec3(10.5, 63, 0.5);
    bot.vehicle = { id: 7, name: 'oak_boat', position: new Vec3(10.5, 62.5, 0.5) };
    bot.setControlState = vi.fn((control: string, on: boolean) => { if (control === 'sneak' && on) { bot.vehicle = null; bot.entity.position = new Vec3(100.5, 63, 0.5); } });
    bot.attack = vi.fn();
    const promise = crossByBoat(ctxOf(bot), { x: 140, y: 63, z: 0 }, walkNever);
    await vi.advanceTimersByTimeAsync(20_000);
    const result = await promise;
    expect(sent.filter(c => c.startsWith('/botboat goto Me')).length).toBe(2); // 80 m, then the rest to the shore
    expect(sent.at(-1)).toBe('/botboat goto Me 99 62 0');
    expect(result.rowed).toBe(true);
    expect(result.said).toMatch(/水を \d+m ボートで渡った$/u);
    expect(bot.vehicle).toBeNull();
  });

  it('knows the wood a boat is made of, and whether a table can be made too', () => {
    const bot = fakeBot([{ name: 'spruce_log', count: 2 }], () => {});
    expect(boatFromWood(bot)).toEqual({ boat: 'spruce_boat', enough: false });
    const more = fakeBot([{ name: 'spruce_log', count: 3 }], () => {});
    expect(boatFromWood(more)).toEqual({ boat: 'spruce_boat', enough: true });
    noteBoatModMissing(more);
  });
});

describe('a boat floating by, and the reach a long route asks for', () => {
  it('finds the nearest floating boat within reach, and no other thing', () => {
    const bot = fakeBot([], () => {});
    bot.entities = {
      1: { id: 1, name: 'oak_boat', position: new Vec3(20.5, 62.5, 0.5) },
      2: { id: 2, name: 'birch_boat', position: new Vec3(12.5, 62.5, 0.5) },
      3: { id: 3, name: 'cow', position: new Vec3(9.5, 63, 0.5) },
      4: { id: 4, name: 'spruce_boat', position: new Vec3(60.5, 62.5, 0.5) },
    };
    expect(floatingBoatNear(bot, 20)?.id).toBe(2);
    expect(floatingBoatNear(bot, 3)).toBeNull();
    bot.entities = {};
    expect(floatingBoatNear(bot, 20)).toBeNull();
  });

  it('looks for water as far ahead as the leg asks (a leg of a long route names its shore)', () => {
    expect(waterRunAlong(world, { x: -60.5, y: 63, z: 0.5 }, { x: 150, z: 0.5 })).toBeNull();
    expect(waterRunAlong(world, { x: -60.5, y: 63, z: 0.5 }, { x: 150, z: 0.5 }, { startWithin: 120 })).toMatchObject({ startM: 71, endM: 160, open: false });
    expect(waterRunAlong(world, { x: 0.5, y: 63, z: 0.5 }, { x: 150, z: 0.5 }, { minRun: 100 })).toBeNull();
  });

  it('goes on to ask the server when a boat floats by though the pack has no wood (the body was cut off it, and gets back in)', async () => {
    const bot = fakeBot([{ name: 'cobblestone', count: 20 }], () => {});
    bot.entities = { 5: { id: 5, name: 'oak_boat', position: new Vec3(14.5, 62.5, 0.5) } };
    const promise = crossByBoat(ctxOf(bot), { x: 120, y: 63, z: 0 }, walkNever);
    await vi.advanceTimersByTimeAsync(3500);
    expect(await promise).toEqual({ rowed: false, said: '' });
    expect(bot.chat).toHaveBeenCalledWith('/botboat status Me');
  });
});
