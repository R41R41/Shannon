import { Vec3 } from 'vec3';
import { describe, expect, it } from 'vitest';
import { eyeOf, gazeDirection, probeGaze } from '../../src/services/minebot/utils/probeTools.js';
import { runProbe, PROBE_KINDS } from '../../src/services/minebot/instantSkills/probe.js';
import type { BlockReader, MapBlock } from '../../src/services/minebot/utils/localMap.js';

// gaze: the first block on the line of a player's look. Fixed blocks, no server. mineflayer's yaw 0 faces north (-z) and grows toward the west; pitch grows upward.
const STONE: MapBlock = { name: 'stone', solid: true }, AIR: MapBlock = { name: 'air', solid: false }, PLANKS: MapBlock = { name: 'oak_planks', solid: true };
const WATER: MapBlock = { name: 'water', solid: false, level: 0 };
const world = (rule: (x: number, y: number, z: number) => MapBlock): BlockReader => (x, y, z) => Math.abs(x) > 60 || Math.abs(z) > 60 ? null : rule(x, y, z);
const flat = (y: number) => y < 64 ? STONE : AIR;
const rad = (deg: number) => deg * Math.PI / 180;
/** The look from `eye` at a point, as mineflayer's lookAt gives it. */
const lookAt = (eye: [number, number, number], to: [number, number, number]) => {
  const dx = to[0] - eye[0], dy = to[1] - eye[1], dz = to[2] - eye[2];
  return { yaw: Math.atan2(-dx, -dz), pitch: Math.atan2(dy, Math.hypot(dx, dz)) };
};

describe('probeGaze on fixed blocks', () => {
  const eye: [number, number, number] = [0.5, 65.62, 0.5];

  it('looking down at a block on the floor: its top face, the cell above it to put something in, against down', () => {
    // A plank at (3,64,0) in a stone floor top at y 64... the plank stands on the floor: cell (3,64,0), top face y=65.
    const read = world((x, y, z) => x === 3 && y === 64 && z === 0 ? PLANKS : flat(y));
    const look = lookAt(eye, [3.5, 65, 0.5]);
    const answer = probeGaze(read, { player: 'Rai', eye, ...look, bodyEye: eyeOf({ x: 0.5, y: 64, z: 2.5 }) });
    expect(answer).toMatchObject({ hit: true, block: { name: 'oak_planks', at: { x: 3, y: 64, z: 0 } }, face: 'up', placeAt: { x: 3, y: 65, z: 0 }, against: 'down', above: { x: 3, y: 65, z: 0 }, reach: true });
    expect(answer.point!.y).toBeCloseTo(65, 1);
    expect(answer.text).toContain('(3,64,0) の oak_planks の上の面');
  });

  it('looking level at a wall: the face towards the player, and the cell outside it; above is separate', () => {
    // A wall of planks at x=6, y 65..66; the player stands west of it and looks east, level.
    const read = world((x, y, z) => x === 6 && y >= 65 && y <= 66 ? PLANKS : flat(y));
    const answer = probeGaze(read, { player: 'Rai', eye, yaw: rad(-90), pitch: 0 });
    expect(answer).toMatchObject({ hit: true, block: { at: { x: 6, y: 65, z: 0 } }, face: 'west', placeAt: { x: 5, y: 65, z: 0 }, against: 'east', above: { x: 6, y: 66, z: 0 } });
    expect(answer.distance).toBeCloseTo(5.5, 1);
    expect(answer.text).toContain('真上のマスは (6,66,0)');
  });

  it('every compass way and the faces they hit (north -z, south +z, west -x, east +x)', () => {
    const wall = (at: [number, number, number]) => world((x, y, z) => x === at[0] && y === at[1] && z === at[2] ? PLANKS : flat(y));
    const cases: Array<[number, [number, number, number], string]> = [
      [0, [0, 65, -5], 'south'], [180, [0, 65, 5], 'north'], [90, [-5, 65, 0], 'east'], [-90, [5, 65, 0], 'west'],
    ];
    for (const [yawDeg, cell, face] of cases) {
      const answer = probeGaze(wall(cell), { player: 'Rai', eye, yaw: rad(yawDeg), pitch: 0 });
      expect(answer.block?.at, `yaw ${yawDeg}`).toEqual({ x: cell[0], y: cell[1], z: cell[2] });
      expect(answer.face, `yaw ${yawDeg}`).toBe(face);
    }
  });

  it('F3 numbers: yaw 0 south, 90 west, -90 east, 180 north; pitch down is positive', () => {
    const read = world((x, y) => flat(y));
    expect(probeGaze(read, { player: 'a', eye, yaw: 0, pitch: rad(-45) })).toMatchObject({ yaw: 180, pitch: 45 });
    expect(probeGaze(read, { player: 'a', eye, yaw: rad(90), pitch: 0 })).toMatchObject({ yaw: 90, pitch: 0 });
    expect(probeGaze(read, { player: 'a', eye, yaw: rad(-90), pitch: 0 }).yaw).toBe(-90);
    expect(probeGaze(read, { player: 'a', eye, yaw: rad(180), pitch: 0 }).yaw).toBe(0);
    const direction = gazeDirection(rad(90), 0);
    expect(direction[0]).toBeCloseTo(-1, 6);
  });

  it('a slab-high block (top 0.5) is hit at its real height: a line over it passes to the floor behind', () => {
    const slab: MapBlock = { name: 'oak_slab', solid: true, top: 0.5 };
    const read = world((x, y, z) => x === 3 && y === 64 && z === 0 ? slab : flat(y));
    // From eye height 65.62 down at the slab's near edge top (3.5, 64.5, 0.5): hits the top face at 64.5.
    const on = probeGaze(read, { player: 'a', eye, ...lookAt(eye, [3.5, 64.5, 0.5]) });
    expect(on.block?.name).toBe('oak_slab');
    expect(on.point!.y).toBeCloseTo(64.5, 1);
    // A level look at y 64.8 skips it: nothing to the east at that height (the floor is below).
    const over = probeGaze(read, { player: 'a', eye: [0.5, 64.8, 0.5], yaw: rad(-90), pitch: 0 });
    expect(over.hit).toBe(false);
  });

  it('water is looked through; the sky says nothing was hit and which way the look points', () => {
    const read = world((x, y, z) => y >= 62 && y <= 63 && x === 3 ? WATER : flat(y));
    const down = probeGaze(read, { player: 'a', eye: [0.5, 65.62, 0.5], ...lookAt([0.5, 65.62, 0.5], [3.5, 61.5, 0.5]) });
    expect(down.block).toMatchObject({ name: 'stone' });
    const sky = probeGaze(read, { player: 'a', eye, yaw: rad(-90), pitch: rad(40) });
    expect(sky).toMatchObject({ hit: false, reason: 'none', range: 32 });
    expect(sky.text).toContain('東へ上向き');
    expect(probeGaze(read, { player: 'a', eye, yaw: 0, pitch: rad(89) }).text).toContain('真上');
  });

  it('the range is the limit: a block 40 m off is not hit at the default 32, is hit at 48; 99 is held to 64', () => {
    const read = world((x, y, z) => x === 40 && y === 65 && z === 0 ? PLANKS : flat(y));
    const far = { player: 'a', eye, yaw: rad(-90), pitch: 0 };
    expect(probeGaze(read, far).hit).toBe(false);
    expect(probeGaze(read, { ...far, range: 48 }).hit).toBe(true);
    expect(probeGaze(read, { ...far, range: 99 }).range ?? 64).toBeLessThanOrEqual(64);
    expect(probeGaze(world((x, y) => flat(y)), { ...far, range: 99 })).toMatchObject({ hit: false, range: 64 });
  });

  it('a block behind a nearer one is not the one looked at; an unloaded cell ends the line and says so', () => {
    const read = world((x, y, z) => (x === 4 || x === 8) && y === 65 && z === 0 ? PLANKS : flat(y));
    expect(probeGaze(read, { player: 'a', eye, yaw: rad(-90), pitch: 0 }).block?.at.x).toBe(4);
    const edge = probeGaze(world((x, y) => flat(y)), { player: 'a', eye: [57.5, 65.62, 0.5], yaw: rad(-90), pitch: 0 });
    expect(edge).toMatchObject({ hit: false, reason: 'unloaded' });
    expect(edge.text).toContain('未ロード');
  });

  it('a creature on the line before the block is said, the block stays the answer', () => {
    const read = world((x, y, z) => x === 8 && y === 65 && z === 0 ? PLANKS : flat(y));
    const cow = { id: 12, name: 'cow', position: { x: 4.5, y: 65, z: 0.5 }, height: 1.4, width: 0.9 };
    const answer = probeGaze(read, { player: 'a', eye, yaw: rad(-90), pitch: 0, creatures: [cow, { ...cow, id: 13, position: { x: 4.5, y: 65, z: 5.5 } }] });
    expect(answer.block?.at.x).toBe(8);
    expect(answer.creature).toMatchObject({ id: 12, name: 'cow' });
    expect(answer.text).toContain('cow #12');
  });
});

describe('probe kind gaze on a body', () => {
  const stone = { name: 'stone', boundingBox: 'block' }, air = { name: 'air', boundingBox: 'empty' }, planks = { name: 'oak_planks', boundingBox: 'block' };
  const bot: any = {
    username: 'Shannon',
    entity: { position: new Vec3(0.5, 64, 2.5), yaw: 0 }, game: { dimension: 'overworld' },
    players: {
      Shannon: { username: 'Shannon', entity: { position: new Vec3(0.5, 64, 2.5) } },
      Rai: { username: 'Rai', entity: { position: new Vec3(0.5, 64, 0.5), yaw: 0, pitch: 0 } },
      Faraway: { username: 'Faraway' },
    },
    entities: {},
    registry: { entitiesByName: {} },
    blockAt: (p: Vec3) => {
      const x = Math.floor(p.x), y = Math.floor(p.y), z = Math.floor(p.z);
      if (Math.abs(x) > 60 || Math.abs(z) > 60) return null;
      return x === 3 && y === 64 && z === 0 ? planks : y < 64 ? stone : air;
    },
  };
  it('is a probe kind, and reads the named player (any case): the block, the face, the cell outside', async () => {
    expect(PROBE_KINDS).toContain('gaze');
    const eyeAt: [number, number, number] = [0.5, 64 + 1.62, 0.5];
    const look = lookAt(eyeAt, [3.5, 65, 0.5]);
    bot.players.Rai.entity.yaw = look.yaw; bot.players.Rai.entity.pitch = look.pitch;
    const response = await runProbe(bot, { kind: 'gaze', player: 'rai' });
    expect(response.success).toBe(true);
    const json = JSON.parse(response.result);
    expect(json).toMatchObject({ v: 1, kind: 'gaze', found: true, hit: true, player: 'Rai', block: { name: 'oak_planks', at: { x: 3, y: 64, z: 0 } }, face: 'up', placeAt: { x: 3, y: 65, z: 0 }, against: 'down' });
    expect(json.fromBody).toBeGreaterThan(0);
  });
  it('a name that matches nobody (a display name, #2, empty) is not refused: who is here and each look, nearest to the body first', async () => {
    const eyeAt: [number, number, number] = [0.5, 64 + 1.62, 0.5];
    const look = lookAt(eyeAt, [3.5, 65, 0.5]);
    bot.players.Rai.entity.yaw = look.yaw; bot.players.Rai.entity.pitch = look.pitch;
    for (const player of ['Ghost', '#2', '', undefined]) {
      const response = await runProbe(bot, { kind: 'gaze', player: player as any });
      expect(response.success, String(player)).toBe(true);
      const json = JSON.parse(response.result);
      expect(json).toMatchObject({ nameMatched: false, players: ['Rai', 'Faraway'] });
      expect(json.text).toContain('今いるのは Rai・Faraway');
      expect(json.gazes).toHaveLength(1);
      // One person who can be read: that look is also the top level.
      expect(json).toMatchObject({ player: 'Rai', hit: true, block: { name: 'oak_planks' }, placeAt: { x: 3, y: 65, z: 0 } });
    }
  });
  it('several people: at most three looks, the nearest to the body first', async () => {
    const many: any = { ...bot, players: { ...bot.players } };
    for (const [n, x] of [['B1', 9], ['B2', 4], ['B3', 6], ['B4', 12]] as const) many.players[n] = { username: n, entity: { position: new Vec3(x, 64, 2.5), yaw: 0, pitch: 0 } };
    const json = JSON.parse((await runProbe(many, { kind: 'gaze', player: 'ユウ' })).result);
    expect(json.gazes.map((g: any) => g.player)).toEqual(['Rai', 'B2', 'B3']);
    expect(json.players).toHaveLength(6);
    expect(json.player).toBeUndefined();
  });
  it('says why when it cannot read: nobody else, not loaded, herself', async () => {
    const alone: any = { ...bot, players: { Shannon: bot.players.Shannon } };
    expect(await runProbe(alone, { kind: 'gaze', player: 'Ghost' })).toMatchObject({ success: false, failureType: 'not_found' });
    const away: any = { ...bot, players: { Shannon: bot.players.Shannon, Faraway: { username: 'Faraway' } } };
    expect((await runProbe(away, { kind: 'gaze', player: 'Faraway' })).failureType).toBe('unloaded');
    expect((await runProbe(away, { kind: 'gaze', player: 'Ghost' })).failureType).toBe('unloaded');
    const herself = await runProbe(bot, { kind: 'gaze', player: 'shannon' });
    expect(herself).toMatchObject({ success: false, failureType: 'invalid_input' });
    expect(herself.result).toContain('自分');
  });
  it('near: the blocks of that name nearest the look, the one looked at first, and whether the top is free', async () => {
    const eyeAt: [number, number, number] = [0.5, 64 + 1.62, 0.5];
    // Looking at the grass beside the plank at (3,64,0): the plank is 0.5 away, the farther one (3,64,5) comes after.
    const look = lookAt(eyeAt, [4.6, 64, 2.5]);
    bot.players.Rai.entity.yaw = look.yaw; bot.players.Rai.entity.pitch = look.pitch;
    const json = JSON.parse((await runProbe(bot, { kind: 'gaze', player: 'Rai', near: 'oak_planks' })).result);
    expect(json.near.name).toBe('oak_planks');
    expect(json.near.blocks[0]).toMatchObject({ at: { x: 3, y: 64, z: 0 }, placeAt: { x: 3, y: 65, z: 0 }, free: true, looked: false });
    expect(json.near.blocks[0].distance).toBeLessThan(2);
    expect(json.text).toContain('視線の近くの oak_planks');
    expect(JSON.parse((await runProbe(bot, { kind: 'gaze', player: 'Rai' })).result).near).toBeUndefined();
  });
});

describe('probeGaze near on fixed blocks', () => {
  const eye: [number, number, number] = [0.5, 65.62, 0.5];
  const plank = (cells: Array<[number, number, number]>) => world((x, y, z) => cells.some(c => c[0] === x && c[1] === y && c[2] === z) ? PLANKS : flat(y));
  it('looking straight at one: it is first, distance 0, looked', () => {
    const read = plank([[3, 64, 0], [3, 64, 4]]);
    const answer = probeGaze(read, { player: 'a', eye, ...lookAt(eye, [3.5, 65, 0.5]), near: 'oak_planks' });
    expect(answer.near!.blocks[0]).toMatchObject({ at: { x: 3, y: 64, z: 0 }, distance: 0, looked: true, free: true });
    expect(answer.near!.blocks[1]).toMatchObject({ at: { x: 3, y: 64, z: 4 }, looked: false });
  });
  it('looking at the ground beside one: nearest first; a covered one is not free; none within range is said', () => {
    const read = plank([[3, 64, 0], [3, 65, 0], [8, 64, 0], [3, 64, 5]]);
    const answer = probeGaze(read, { player: 'a', eye, ...lookAt(eye, [6.5, 64, 0.5]), near: 'planks' });
    const blocks = answer.near!.blocks;
    expect(blocks.map(b => b.at)).toContainEqual({ x: 8, y: 64, z: 0 });
    expect(blocks[0].distance).toBeLessThanOrEqual(blocks[blocks.length - 1].distance);
    expect(blocks.find(b => b.at.x === 3 && b.at.y === 64 && b.at.z === 0)).toMatchObject({ free: false });
    expect(probeGaze(plank([[40, 64, 40]]), { player: 'a', eye, ...lookAt(eye, [6.5, 64, 0.5]), near: 'oak_planks' }).near!.blocks).toEqual([]);
  });
  it('looking at the sky: the line is the anchor', () => {
    const read = plank([[8, 69, 0]]);
    const answer = probeGaze(read, { player: 'a', eye, yaw: rad(-90), pitch: rad(20), near: 'oak_planks' });
    expect(answer.hit).toBe(false);
    expect(answer.near!.blocks[0]).toMatchObject({ at: { x: 8, y: 69, z: 0 } });
  });
});

describe('get-entity-look-direction names the compass the way mineflayer turns (yaw 0 is north)', () => {
  it.each([[0, '北'], [Math.PI / 2, '西'], [Math.PI, '南'], [-Math.PI / 2, '東'], [Math.PI / 4, '北西'], [-Math.PI / 4, '北東'], [3 * Math.PI / 4, '南西']])('yaw %s is %s, like gazeDirection', async (yaw, way) => {
    const { default: Skill } = await import('../../src/services/minebot/instantSkills/getEntityLookDirection.js');
    const bot: any = { username: 'Shannon', players: { Rai: { entity: { position: new Vec3(0, 64, 0), yaw, pitch: 0, height: 1.8 } } }, entities: {} };
    const out = await new (Skill as any)(bot).runImpl('Rai');
    expect(out.result).toContain(`${way}方向を向いています`);
    const [dx, , dz] = gazeDirection(yaw, 0);
    expect(way.includes('北') ? dz < 0 : way.includes('南') ? dz > 0 : Math.abs(dz) < 1e-9).toBe(true);
    expect(way.includes('西') ? dx < 0 : way.includes('東') ? dx > 0 : Math.abs(dx) < 1e-9).toBe(true);
  });
});

describe('gaze near: the first line says the nearest block (a long answer is kept as its first 200 characters)', () => {
  it('starts with the nearest block of the name, and its first line is short enough to be kept', () => {
    const eye: [number, number, number] = [0.5, 65.62, 0.5];
    const read = world((x, y, z) => (x === 3 && y === 64 && z === 0) || (x === 5 && y === 64 && z === 4) ? PLANKS : flat(y));
    const answer = probeGaze(read, { player: 'a', eye, ...lookAt(eye, [4.6, 64, 2.5]), near: 'oak_planks' });
    const firstLine = answer.text.split('\n')[0];
    expect(firstLine.length).toBeLessThanOrEqual(200);
    expect(firstLine).toContain('視線に一番近い oak_planks は (3,64,0)');
    expect(firstLine).toContain('置く先 (3,65,0)');
    expect(answer.brief).toBe(firstLine);
    expect(answer.text).toContain('の視線（');
  });
});

describe('the probe skill takes near as its last parameter (runImpl is positional)', () => {
  it('passes near from the declared parameters to the probe', async () => {
    const { default: Probe } = await import('../../src/services/minebot/instantSkills/probe.js');
    const stone = { name: 'stone', boundingBox: 'block' }, air = { name: 'air', boundingBox: 'empty' }, planks = { name: 'oak_planks', boundingBox: 'block' };
    const bot: any = { username: 'Shannon', entity: { position: new Vec3(0.5, 64, 2.5), yaw: 0 }, game: { dimension: 'overworld' },
      players: { Rai: { username: 'Rai', entity: { position: new Vec3(0.5, 64, 0.5), yaw: 0, pitch: 0 } } }, entities: {}, registry: { entitiesByName: {} },
      blockAt: (p: Vec3) => { const x = Math.floor(p.x), y = Math.floor(p.y), z = Math.floor(p.z); return Math.abs(x) > 60 || Math.abs(z) > 60 ? null : x === 3 && y === 64 && z === 0 ? planks : y < 64 ? stone : air; } };
    const skill: any = new (Probe as any)(bot);
    const names = skill.params.map((p: any) => p.name);
    expect(names.indexOf('near')).toBe(names.length - 1);
    const out = await skill.runImpl('gaze', null, null, null, null, null, null, null, null, null, null, null, null, 'Rai', 'oak_planks');
    expect(JSON.parse(out.result).near.blocks[0].at).toEqual({ x: 3, y: 64, z: 0 });
  });
});

describe('gaze near: a whole name is matched before a part of a name', () => {
  const eye: [number, number, number] = [0.5, 65.62, 0.5];
  const DARK: MapBlock = { name: 'dark_oak_planks', solid: true };
  const cells = (list: Array<[number, number, number, MapBlock]>) => world((x, y, z) => list.find(c => c[0] === x && c[1] === y && c[2] === z)?.[3] ?? flat(y));
  it('oak_planks is first when a dark_oak_planks is nearer the look; the answer says the name matched whole', () => {
    const read = cells([[3, 64, 5, PLANKS], [7, 64, 0, DARK]]);
    const answer = probeGaze(read, { player: 'a', eye, ...lookAt(eye, [6.5, 64, 0.5]), near: 'oak_planks' });
    expect(answer.near!.match).toBe('exact');
    expect(answer.near!.blocks.map(b => b.name)).toEqual(['oak_planks']);
    expect(answer.near!.blocks[0].at).toEqual({ x: 3, y: 64, z: 5 });
    expect(answer.brief).toContain('視線に一番近い oak_planks は (3,64,5)');
  });
  it('with no oak_planks in range the dark one is returned, and the answer says it is a part of a name', () => {
    const read = cells([[7, 64, 0, DARK]]);
    const answer = probeGaze(read, { player: 'a', eye, ...lookAt(eye, [6.5, 64, 0.5]), near: 'oak_planks' });
    expect(answer.near!.match).toBe('partial');
    expect(answer.near!.blocks[0]).toMatchObject({ name: 'dark_oak_planks', at: { x: 7, y: 64, z: 0 } });
    expect(answer.brief).toContain('oak_planks という名前のブロックは無く');
    expect(answer.brief).toContain('dark_oak_planks は (7,64,0)');
  });
  it('"planks" finds every kind of plank', () => {
    const read = cells([[3, 64, 5, PLANKS], [7, 64, 0, DARK]]);
    const answer = probeGaze(read, { player: 'a', eye, ...lookAt(eye, [6.5, 64, 0.5]), near: 'planks' });
    expect(answer.near!.match).toBe('partial');
    expect(answer.near!.blocks.map(b => b.name).sort()).toEqual(['dark_oak_planks', 'oak_planks']);
    expect(answer.near!.blocks[0].name).toBe('dark_oak_planks');
  });
});

describe('gaze with a name that matches nobody: every person is in the first line (the history keeps a long answer as its first 200 characters)', () => {
  const stone = { name: 'stone', boundingBox: 'block' }, air = { name: 'air', boundingBox: 'empty' }, planks = { name: 'oak_planks', boundingBox: 'block' };
  const mk = (): any => {
    const bot: any = {
      username: 'Shannon', entity: { position: new Vec3(0.5, 64, 2.5), yaw: 0 }, game: { dimension: 'overworld' },
      players: { Shannon: { username: 'Shannon', entity: { position: new Vec3(0.5, 64, 2.5) } } },
      entities: {}, registry: { entitiesByName: {} },
      blockAt: (p: Vec3) => {
        const x = Math.floor(p.x), y = Math.floor(p.y), z = Math.floor(p.z);
        if (Math.abs(x) > 60 || Math.abs(z) > 60) return null;
        return (x === 3 && y === 64 && z === 0) || (x === 9 && y === 64 && z === 4) ? planks : y < 64 ? stone : air;
      },
    };
    const eyeAt: [number, number, number] = [0.5, 64 + 1.62, 0.5];
    // Three people at different places, each looking a little off the plank at (3,64,0).
    for (const [n, x, z, to] of [['Yuu_Seven', 1, 0, [4.6, 64, 2.5]], ['Alexander_16chr', 2, 1, [6.5, 64, 0.5]], ['Rai', 3, 2, [3.5, 65, 0.5]]] as const) {
      const look = (() => { const e: [number, number, number] = [x + 0.5, 65.62, z + 0.5]; const dx = to[0] - e[0], dy = to[1] - e[1], dz = to[2] - e[2]; return { yaw: Math.atan2(-dx, -dz), pitch: Math.atan2(dy, Math.hypot(dx, dz)) }; })();
      bot.players[n] = { username: n, entity: { position: new Vec3(x + 0.5, 64, z + 0.5), yaw: look.yaw, pitch: look.pitch } };
    }
    void eyeAt;
    return bot;
  };
  for (const withNear of [true, false]) {
    it(`three people, near ${withNear ? 'given' : 'not given'}: the kept part has each name and the coordinates`, async () => {
      const json = JSON.parse((await runProbe(mk(), { kind: 'gaze', player: 'ユウ', ...(withNear ? { near: 'oak_planks' } : {}) })).result);
      expect(json.gazes).toHaveLength(3);
      const firstLine: string = json.text.split('\n')[0];
      expect(firstLine.length).toBeLessThanOrEqual(200);
      const kept = json.text.length > 400 ? firstLine.slice(0, 200) : json.text;
      for (const g of json.gazes) {
        expect(kept).toContain(String(g.player).slice(0, 12));
        if (g.block) expect(kept).toContain(`(${g.block.at.x},${g.block.at.y},${g.block.at.z})`);
        if (withNear && g.near?.blocks[0] && !g.near.blocks[0].looked) expect(kept).toContain(`(${g.near.blocks[0].at.x},${g.near.blocks[0].at.y},${g.near.blocks[0].at.z})`);
      }
      expect(json.text).toContain('今いるのは');
    });
  }
});
