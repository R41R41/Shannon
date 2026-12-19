import { describe, it, expect } from 'vitest';
import {
  textComponentToString,
  getItemCustomName,
  formatItemLabel,
  itemMatchesQuery,
} from '../../../src/services/minebot/utils/itemDisplayName.js';

const nbtStr = (value: string) => ({ type: 'string', value });

describe('textComponentToString', () => {
  it('素の文字列', () => expect(textComponentToString('銀の鍵')).toBe('銀の鍵'));
  it('JSON 文字列（引用符）', () => expect(textComponentToString('"銀の鍵"')).toBe('銀の鍵'));
  it('JSON 文字列（text）', () =>
    expect(textComponentToString('{"text":"銀の鍵","italic":false}')).toBe('銀の鍵'));
  it('{text}', () => expect(textComponentToString({ text: '銀の鍵' })).toBe('銀の鍵'));
  it('extra 付き', () =>
    expect(
      textComponentToString({ text: '', extra: [{ text: 'タイ' }, 'マー'] }),
    ).toBe('銀の鍵'));
  it('NBT 文字列', () => expect(textComponentToString(nbtStr('銀の鍵'))).toBe('銀の鍵'));
  it('NBT 複合（text + extra の list）', () =>
    expect(
      textComponentToString({
        type: 'compound',
        name: '',
        value: {
          text: nbtStr(''),
          extra: {
            type: 'list',
            value: {
              type: 'compound',
              value: [{ text: nbtStr('タイ') }, { text: nbtStr('マー') }],
            },
          },
        },
      }),
    ).toBe('銀の鍵'));
  it('無し・空は null', () => {
    expect(textComponentToString(null)).toBeNull();
    expect(textComponentToString(undefined)).toBeNull();
    expect(textComponentToString('')).toBeNull();
    expect(textComponentToString({ text: '' })).toBeNull();
  });
});

describe('getItemCustomName', () => {
  it('componentMap の custom_name', () => {
    const item = { componentMap: new Map([['custom_name', { type: 'custom_name', data: nbtStr('銀の鍵') }]]) };
    expect(getItemCustomName(item)).toBe('銀の鍵');
  });
  it('custom_name を item_name より優先', () => {
    const item = {
      componentMap: new Map([
        ['item_name', { data: nbtStr('既定') }],
        ['custom_name', { data: nbtStr('専用') }],
      ]),
    };
    expect(getItemCustomName(item)).toBe('専用');
  });
  it('item_name だけでも拾う', () => {
    const item = { componentMap: new Map([['item_name', { data: { text: '既定' } }]]) };
    expect(getItemCustomName(item)).toBe('既定');
  });
  it('components 配列だけでも拾う', () => {
    expect(getItemCustomName({ components: [{ type: 'custom_name', data: '"x"' }] })).toBe('x');
  });
  it('旧形式 customName', () => expect(getItemCustomName({ customName: '{"text":"旧"}' })).toBe('旧'));
  it('無しは null', () => {
    expect(getItemCustomName({ componentMap: new Map() })).toBeNull();
    expect(getItemCustomName(null)).toBeNull();
    expect(getItemCustomName({})).toBeNull();
  });
});

describe('formatItemLabel / itemMatchesQuery', () => {
  it('名前と ID の両方を出す', () =>
    expect(formatItemLabel('carrot_on_a_stick', '銀の鍵')).toBe('銀の鍵（中身: carrot_on_a_stick）'));
  it('名前が無ければ ID のみ', () => expect(formatItemLabel('stone')).toBe('stone'));
  const specialStick = {
    name: 'carrot_on_a_stick',
    componentMap: new Map([['custom_name', { data: nbtStr('銀の鍵') }]]),
  };
  it('カスタム名・ID 名の両方で一致', () => {
    expect(itemMatchesQuery(specialStick, '銀の鍵')).toBe(true);
    expect(itemMatchesQuery(specialStick, 'carrot_on_a_stick')).toBe(true);
    expect(itemMatchesQuery(specialStick, 'minecraft:carrot_on_a_stick')).toBe(true);
    expect(itemMatchesQuery(specialStick, 'stone')).toBe(false);
    expect(itemMatchesQuery(specialStick, '')).toBe(false);
  });
});

import { selectItemsByQuery, needsSlotPrecision } from '../../../src/services/minebot/utils/itemDisplayName.js';

describe('selectItemsByQuery / needsSlotPrecision', () => {
  const specialStick = {
    name: 'carrot_on_a_stick',
    type: 1,
    slot: 10,
    count: 1,
    componentMap: new Map([['custom_name', { data: nbtStr('銀の鍵') }]]),
  };
  const plainStick = { name: 'carrot_on_a_stick', type: 1, slot: 11, count: 1 };
  const stone = { name: 'stone', type: 2, slot: 12, count: 5 };
  const all = [specialStick, plainStick, stone];

  it('カスタム名ならその物だけ', () => expect(selectItemsByQuery(all, '銀の鍵')).toEqual([specialStick]));
  it('ID 名なら普通の物を優先', () => expect(selectItemsByQuery(all, 'carrot_on_a_stick')).toEqual([plainStick]));
  it('ID 名で普通の物が無ければ専用の物も従来どおり選ぶ', () =>
    expect(selectItemsByQuery([specialStick, stone], 'carrot_on_a_stick')).toEqual([specialStick]));
  it('無ければ空', () => expect(selectItemsByQuery(all, 'nothing')).toEqual([]));
  it('カスタム名の物はスロット指定が要る', () => expect(needsSlotPrecision([specialStick], all)).toBe(true));
  it('同じ ID に専用の物がある時は普通の物もスロット指定', () =>
    expect(needsSlotPrecision([plainStick], all)).toBe(true));
  it('専用の物が無ければ従来の種類指定でよい', () => expect(needsSlotPrecision([stone], all)).toBe(false));
});

import { getItemLoreFirstLine, describeItem } from '../../../src/services/minebot/utils/itemDisplayName.js';

describe('本の題名（written_book_content）', () => {
  const book = (data: unknown) => ({
    name: 'written_book',
    componentMap: new Map([['written_book_content', { type: 'written_book_content', data }]]),
  });
  it('rawTitle を名前として読む', () =>
    expect(getItemCustomName(book({ rawTitle: 'テスト用の本', author: 'a', pages: [] }))).toBe('テスト用の本'));
  it('rawTitle が空なら filteredTitle', () =>
    expect(getItemCustomName(book({ rawTitle: '', filteredTitle: '別の題名' }))).toBe('別の題名'));
  it('題名が無ければ null', () => expect(getItemCustomName(book({ rawTitle: '' }))).toBeNull());
  it('custom_name・item_name が題名より優先', () => {
    const item = {
      componentMap: new Map<string, { data: unknown }>([
        ['written_book_content', { data: { rawTitle: '題名' } }],
        ['item_name', { data: nbtStr('項目名') }],
      ]),
    };
    expect(getItemCustomName(item)).toBe('項目名');
  });
});

describe('lore の 1 行目', () => {
  const withLore = (lore: unknown[], extra: Array<[string, unknown]> = []) => ({
    name: 'paper',
    componentMap: new Map<string, { data: unknown }>([
      ['lore', { data: lore }],
      ...extra.map(([k, v]) => [k, { data: v }] as [string, { data: unknown }]),
    ]),
  });
  it('NBT 文字列の 1 行目', () =>
    expect(getItemLoreFirstLine(withLore([nbtStr('説明1行目'), nbtStr('2行目')]))).toBe('説明1行目'));
  it('{text} や JSON 文字列でも読む', () => {
    expect(getItemLoreFirstLine(withLore([{ text: '説明1行目' }]))).toBe('説明1行目');
    expect(getItemLoreFirstLine(withLore(['{"text":"説明1行目"}']))).toBe('説明1行目');
  });
  it('空行は飛ばして最初の文字がある行', () =>
    expect(getItemLoreFirstLine(withLore([nbtStr(''), nbtStr('説明1行目')]))).toBe('説明1行目'));
  it('lore が無い・空配列は null', () => {
    expect(getItemLoreFirstLine({ componentMap: new Map() })).toBeNull();
    expect(getItemLoreFirstLine(withLore([]))).toBeNull();
    expect(getItemLoreFirstLine(null)).toBeNull();
  });
  it('表示：名前＋説明、説明のみ、どちらも無し', () => {
    expect(formatItemLabel('written_book', '名前', '説明1行目')).toBe('名前（中身: written_book、説明: 説明1行目）');
    expect(formatItemLabel('paper', null, '説明1行目')).toBe('paper（説明: 説明1行目）');
    expect(formatItemLabel('paper')).toBe('paper');
    expect(describeItem(withLore([nbtStr('説明1行目')]))).toBe('paper（説明: 説明1行目）');
  });
  it('名前で選ぶ時は説明文では一致しない', () => {
    const item = withLore([nbtStr('説明1行目')], [['item_name', nbtStr('名前')]]);
    expect(itemMatchesQuery(item, '説明1行目')).toBe(false);
    expect(itemMatchesQuery(item, '名前')).toBe(true);
  });
});
