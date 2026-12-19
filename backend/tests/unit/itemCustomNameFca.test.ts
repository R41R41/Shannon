import { EventEmitter } from 'node:events';
import { Vec3 } from 'vec3';
import { describe, expect, it, vi } from 'vitest';
import { captureWorldObservation, mergeStacks } from '../../src/services/minebot/cognition/worldFrame.js';
import { chest } from '../../src/services/minebot/utils/primitives/chest.js';
import { drop, equip } from '../../src/services/minebot/utils/primitives/body.js';
import { findItem, inventoryCount } from '../../src/services/minebot/utils/primitives/common.js';
import { primitiveCandidates, primitiveState } from '../../src/services/minebot/integration/commonFca/primitives.js';

// カスタム名（custom_name）とキャプションを、頭への観測と act の手で扱えること。名前はテスト用の一般の語。

const NAMED = 'テスト用の名前';
const LORE = '説明1行目';
const nameOf = (text: string) => ({ type: 'string', value: text });
const named = (base: Record<string, unknown>, custom: string, lore?: string) => ({
  ...base,
  componentMap: new Map<string, { data: unknown }>([
    ['custom_name', { data: nameOf(custom) }],
    ...(lore ? [['lore', { data: [nameOf(lore)] }] as [string, { data: unknown }]] : []),
  ]),
});

describe('観測の customName・lore', () => {
  const items = [
    { name: 'carrot_on_a_stick', count: 1, type: 5, slot: 10 },
    named({ name: 'carrot_on_a_stick', count: 1, type: 5, slot: 11 }, NAMED, LORE),
    named({ name: 'carrot_on_a_stick', count: 1, type: 5, slot: 12 }, NAMED, LORE),
    named({ name: 'carrot_on_a_stick', count: 1, type: 5, slot: 13 }, '別のテスト用の名前'),
    { name: 'bread', count: 3, type: 6, slot: 14 },
    { name: 'bread', count: 2, type: 6, slot: 15 },
  ];
  const bot = () => ({ blockAt: () => null, entity: { position: new Vec3(0.5, 64, 0.5) }, inventory: { items: () => items }, game: { dimension: 'overworld' } });

  it('持ち物に customName と lore が出て、name は ID のまま。無い物には欄が付かない', () => {
    const inventory = captureWorldObservation(bot()).inventory;
    expect(inventory.find(item => item.name === 'bread')).toEqual({ name: 'bread', count: 5 });
    expect(inventory.filter(item => item.name === 'carrot_on_a_stick')).toEqual([
      { name: 'carrot_on_a_stick', count: 1 },
      { name: 'carrot_on_a_stick', count: 2, customName: NAMED, lore: LORE },
      { name: 'carrot_on_a_stick', count: 1, customName: '別のテスト用の名前' },
    ]);
  });

  it('名前違いは mergeStacks で足し合わされない（同じ名前・説明は足される）', () => {
    const merged = mergeStacks([
      { name: 'stick', count: 1 }, { name: 'stick', count: 2 },
      { name: 'stick', count: 1, customName: 'a' }, { name: 'stick', count: 1, customName: 'b' }, { name: 'stick', count: 4, customName: 'a' },
      { name: 'stick', count: 1, customName: 'a', lore: 'x' },
    ]);
    expect(merged).toEqual([
      { name: 'stick', count: 3 }, { name: 'stick', count: 5, customName: 'a' }, { name: 'stick', count: 1, customName: 'b' },
      { name: 'stick', count: 1, customName: 'a', lore: 'x' },
    ]);
  });

  it('開いた窓の中身にも出る', () => {
    const slots: any[] = [named({ name: 'carrot_on_a_stick', count: 1 }, NAMED, LORE), { name: 'bread', count: 2 }, null, { name: 'stone', count: 1 }];
    const observed = captureWorldObservation({
      blockAt: () => null, entity: { position: new Vec3(0.5, 64, 0.5) }, game: { dimension: 'overworld' }, inventory: { items: () => [] },
      currentWindow: { type: 'minecraft:generic_9x3', inventoryStart: 3, inventoryEnd: 4, slots },
    } as any);
    expect(observed.container?.items).toEqual([{ name: 'carrot_on_a_stick', count: 1, customName: NAMED, lore: LORE }, { name: 'bread', count: 2 }]);
  });

  it('落ちている物に customName・lore が出て、itemName は ID のまま', () => {
    const drops = (stack: any) => ({
      blockAt: () => null, entity: { position: new Vec3(0.5, 64, 0.5) }, game: { dimension: 'overworld' }, inventory: { items: () => [] },
      entities: { 9: { id: 9, name: 'item', type: 'other', position: new Vec3(1.5, 64, 0.5), getDroppedItem: () => stack }, 10: { id: 10, name: 'item', type: 'other', position: new Vec3(2.5, 64, 0.5), getDroppedItem: () => ({ name: 'bread', count: 2 }) } },
    });
    const observed: any = captureWorldObservation(drops(named({ name: 'carrot_on_a_stick', count: 1 }, NAMED, LORE)) as any);
    const all = JSON.stringify(observed);
    expect(all).toContain(`"itemName":"carrot_on_a_stick"`);
    expect(all).toContain(`"customName":"${NAMED}"`);
    expect(all).toContain(`"lore":"${LORE}"`);
    const plain = JSON.stringify(captureWorldObservation(drops({ name: 'carrot_on_a_stick', count: 1 }) as any));
    expect(plain).not.toContain('customName');
  });
});

describe('equip 候補', () => {
  it('名前があれば label に添え、slot の事実は ID のまま', () => {
    const items = [named({ name: 'carrot_on_a_stick', count: 1, slot: 36 }, NAMED), { name: 'bread', count: 1, slot: 37 }];
    const { state, facts } = primitiveState({ inventory: { items: () => items }, entities: {} });
    expect(facts['slot:36']).toBe('carrot_on_a_stick');
    const labels = primitiveCandidates({ connected: true, facts: { alive: true, ...facts }, state: { primitives: state } } as any, 0).map(candidate => candidate.label);
    expect(labels).toContain(`carrot_on_a_stick「${NAMED}」を主手に持つ`);
    expect(labels).toContain('breadを主手に持つ');
  });
});

describe('名前で選ぶ', () => {
  const pack = () => [
    named({ name: 'carrot_on_a_stick', count: 1, type: 5, slot: 10 }, NAMED),
    { name: 'carrot_on_a_stick', count: 1, type: 5, slot: 11 },
  ];

  it('ID 指定では名前の無い普通の物を先に選び、名前指定ではその物を選ぶ（大文字小文字は無視）', () => {
    const items = pack();
    const bot: any = { inventory: { items: () => items } };
    expect(findItem(bot, 'carrot_on_a_stick').slot).toBe(11);
    expect(findItem(bot, NAMED.toUpperCase()).slot).toBe(10);
    expect(findItem(bot, NAMED.slice(0, 3))).toBeNull();
    expect(inventoryCount(bot, NAMED)).toBe(1);
    expect(inventoryCount(bot, 'carrot_on_a_stick')).toBe(1);
  });

  it('equip はカスタム名で選んだ物（Item そのもの）を持たせる', async () => {
    const items = pack();
    const bot: any = Object.assign(new EventEmitter(), {
      inventory: { items: () => items, slots: new Array(46).fill(null) }, heldItem: null,
      equip: vi.fn(async (item: any) => { bot.heldItem = item; }),
    });
    const out = await equip({ bot, stop: new AbortController().signal, deadline: Date.now() + 30_000, facing: 'north', base: { x: 0, y: 64, z: 0 } } as any, { item: NAMED });
    expect(bot.equip).toHaveBeenCalledTimes(1);
    expect(bot.equip.mock.calls[0][0]).toBe(items[0]);
    expect(out.ok).toBe(true);
  });

  it('equip は ID 指定では普通の物を持たせる', async () => {
    const items = pack();
    const bot: any = Object.assign(new EventEmitter(), {
      inventory: { items: () => items, slots: new Array(46).fill(null) }, heldItem: null,
      equip: vi.fn(async (item: any) => { bot.heldItem = item; }),
    });
    await equip({ bot, stop: new AbortController().signal, deadline: Date.now() + 30_000, facing: 'north', base: { x: 0, y: 64, z: 0 } } as any, { item: 'carrot_on_a_stick' });
    expect(bot.equip.mock.calls[0][0]).toBe(items[1]);
  });

  it('drop はカスタム名で選んだ物をスロット指定で捨て、同じ ID の普通の物は触らない', async () => {
    const items: any[] = pack();
    const transfers: any[] = [];
    const bot: any = Object.assign(new EventEmitter(), {
      entity: { position: new Vec3(0.5, 64, 0.5), yaw: 0, onGround: true }, entities: {}, game: { dimension: 'overworld' },
      health: 20, food: 20, registry: { blocksByName: {}, itemsByName: {}, items: {} },
      inventory: { items: () => items.filter(Boolean), slots: new Array(46).fill(null) },
      blockAt: (p: Vec3) => ({ name: Math.floor(p.y) < 64 ? 'stone' : 'air', boundingBox: Math.floor(p.y) < 64 ? 'block' : 'empty', position: p }),
      lookAt: async () => undefined,
      toss: vi.fn(async () => { throw new Error('toss(type) は使わない'); }),
      transfer: vi.fn(async (options: any) => {
        transfers.push(options);
        const index = items.findIndex(item => item?.slot === options.sourceStart);
        items.splice(index, 1);
      }),
      setControlState: () => undefined, clearControlStates: () => undefined,
    });
    const out = await drop({ bot, stop: new AbortController().signal, deadline: Date.now() + 30_000, facing: 'north', base: { x: 0, y: 64, z: 0 } } as any,
      { items: [{ item: NAMED, count: 1 }], toward: { x: 5, y: 64, z: 0 } });
    expect(bot.toss).not.toHaveBeenCalled();
    expect(transfers).toHaveLength(1);
    expect(transfers[0]).toMatchObject({ sourceStart: 10, sourceEnd: 11, itemType: 5, count: 1 });
    expect(items.map(item => item.slot)).toEqual([11]);
    expect(out.text).toContain('を投げた');
  });
});

describe('chest の中身と出し入れ', () => {
  function setup(contents: any[], packStacks: any[]) {
    const inside = contents.length;
    const slots: any[] = [...contents.map((item, index) => (item ? { ...item, slot: index } : null)), ...packStacks.map((item, index) => ({ ...item, slot: inside + index })), null, null];
    const window: any = {
      slots, inventoryStart: inside, inventoryEnd: slots.length, close: vi.fn(),
      containerItems: () => slots.slice(0, inside).filter(Boolean),
      items: () => slots.slice(inside).filter(Boolean),
      withdraw: vi.fn(async () => { throw new Error('withdraw(type) は使わない'); }),
      deposit: vi.fn(async () => { throw new Error('deposit(type) は使わない'); }),
    };
    const bot: any = Object.assign(new EventEmitter(), {
      entity: { position: new Vec3(0.5, 64, 0.5), yaw: 0, onGround: true }, game: { dimension: 'overworld' },
      inventory: { items: () => window.items(), slots: new Array(46).fill(null) }, currentWindow: null,
      blockAt: (p: Vec3) => ({ name: Math.floor(p.x) === 1 && Math.floor(p.y) === 64 ? 'chest' : 'air', boundingBox: 'block', position: p }),
      openContainer: vi.fn(async () => window), closeWindow: vi.fn(),
      transfer: vi.fn(async (options: any) => {
        const source = slots[options.sourceStart];
        const toPack = options.destStart === window.inventoryStart;
        const range = toPack ? [window.inventoryStart, window.inventoryEnd] : [0, window.inventoryStart];
        let target = -1;
        for (let index = range[0]; index < range[1]; index++) if (!slots[index]) { target = index; break; }
        slots[target] = { ...source, slot: target, count: options.count };
        source.count -= options.count;
        if (source.count <= 0) slots[options.sourceStart] = null;
      }),
    });
    const context = { bot, stop: new AbortController().signal, deadline: Date.now() + 30_000, facing: 'north' as const, base: { x: 0, y: 64, z: 0 } };
    return { bot, window, context };
  }
  const at = { x: 1, y: 64, z: 0 };
  const stick = (extra: Record<string, unknown>) => ({ name: 'carrot_on_a_stick', count: 1, type: 5, ...extra });

  it('中身の一覧は ID を先頭・×N を末尾に置き、名前の空白があっても 1 要素のまま', async () => {
    const { context } = setup([
      stick({}), stick({}), named(stick({}), 'テスト 用 の 名前', LORE), { name: 'bread', count: 3, type: 6 }, named(stick({}), '別の名前'),
    ], []);
    const out: any = await chest(context as any, { at });
    expect(out.ok).toBe(true);
    expect(out.data.container.items).toEqual([
      'carrot_on_a_stick×2', `carrot_on_a_stick「テスト 用 の 名前」(${LORE})×1`, 'bread×3', 'carrot_on_a_stick「別の名前」×1',
    ]);
    for (const entry of out.data.container.items) expect(entry).toMatch(/^[a-z_0-9]+.*×\d+$/u);
    expect(out.data.container.items[0]).toMatch(/^([a-z_0-9]+)×(\d+)/u);
    expect(out.text).toContain(`carrot_on_a_stick「テスト 用 の 名前」(${LORE})×1`);
  });

  it('カスタム名で取ると、そのスタックだけをスロット指定で移す（withdraw(type) は使わない）', async () => {
    const { bot, window, context } = setup([stick({}), named(stick({}), NAMED), { name: 'bread', count: 3, type: 6 }], []);
    const out: any = await chest(context as any, { at, take: [{ item: NAMED }] });
    expect(window.withdraw).not.toHaveBeenCalled();
    expect(bot.transfer).toHaveBeenCalledTimes(1);
    expect(bot.transfer.mock.calls[0][0]).toMatchObject({ sourceStart: 1, sourceEnd: 2, itemType: 5, count: 1 });
    expect(out.text).toContain(`${NAMED}×1 を取った`);
    expect(out.data.container.items).toEqual(['carrot_on_a_stick×1', 'bread×3']);
  });

  it('ID で取ると名前の無い普通の物を先に取る', async () => {
    const { bot, context } = setup([named(stick({}), NAMED), stick({})], []);
    await chest(context as any, { at, take: [{ item: 'carrot_on_a_stick' }] });
    expect(bot.transfer).toHaveBeenCalledTimes(1);
    expect(bot.transfer.mock.calls[0][0]).toMatchObject({ sourceStart: 1, count: 1 });
  });

  it('名前の無い物しか無い時は今までどおり withdraw(type)', async () => {
    const { window, context } = setup([{ name: 'bread', count: 3, type: 6 }], []);
    window.withdraw = vi.fn(async () => { window.slots[0] = null; });
    const out: any = await chest(context as any, { at, take: [{ item: 'bread' }] });
    expect(window.withdraw).toHaveBeenCalledWith(6, null, 3);
    expect(out.text).toContain('bread×3 を取った');
  });

  it('カスタム名で入れると、そのスタックだけをスロット指定で入れる（deposit(type) は使わない）', async () => {
    const { bot, window, context } = setup([{ name: 'bread', count: 1, type: 6 }, null], [stick({}), named(stick({}), NAMED)]);
    const out: any = await chest(context as any, { at, put: [{ item: NAMED }] });
    expect(window.deposit).not.toHaveBeenCalled();
    expect(bot.transfer).toHaveBeenCalledTimes(1);
    expect(bot.transfer.mock.calls[0][0]).toMatchObject({ sourceStart: 3, itemType: 5, count: 1, destStart: 0 });
    expect(out.text).toContain(`${NAMED}×1 を入れた`);
    expect(out.data.container.items).toEqual(['bread×1', `carrot_on_a_stick「${NAMED}」×1`]);
  });
});
