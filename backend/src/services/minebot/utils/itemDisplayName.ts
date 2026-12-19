/**
 * アイテムのカスタム名（custom_name / item_name）を素の文字列で取り出す共通処理。
 *
 * 理由: prismarine-item 1.17 の `customName` は旧形式の nbt.display.Name しか読まず、
 * 1.20.5 以降（今回の 1.21.11）では常に null になる。名前は `componentMap` の
 * `custom_name`（データパックの既定名は `item_name`）に入っている。
 * 値の形は版や出所で変わるので、文字列・JSON 文字列・{text}・extra 付き・
 * prismarine-nbt の型付き形式（{type, value}）のどれでも素の文字列にそろえる。
 */

/** prismarine-nbt の型付き形式（{type, value}）を素の JS 値にする。それ以外はそのまま返す。 */
function simplifyNbt(node: unknown): unknown {
  if (node == null || typeof node !== 'object') return node;
  if (Array.isArray(node)) return node.map(simplifyNbt);
  const obj = node as Record<string, unknown>;
  if (typeof obj.type === 'string' && 'value' in obj) {
    const { type, value } = obj as { type: string; value: unknown };
    if (type === 'compound') {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries((value ?? {}) as Record<string, unknown>)) {
        out[k] = simplifyNbt(v);
      }
      return out;
    }
    if (type === 'list') {
      // list の value は { type: 要素の型, value: 要素の配列 }
      const inner = value as { type?: string; value?: unknown[] } | undefined;
      const elemType = inner?.type;
      const elems = Array.isArray(inner?.value) ? inner!.value! : [];
      return elems.map((e) => simplifyNbt(elemType ? { type: elemType, value: e } : e));
    }
    return value;
  }
  // 既に素の形のオブジェクト
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) out[k] = simplifyNbt(v);
  return out;
}

/** チャット文字列コンポーネントを素の文字列へ（装飾・色は捨てる）。 */
function flattenText(value: unknown, depth = 0): string {
  if (depth > 8 || value == null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return value.map((v) => flattenText(v, depth + 1)).join('');
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    let s = '';
    if (obj.text != null) s += flattenText(obj.text, depth + 1);
    else if (obj.translate != null) s += flattenText(obj.translate, depth + 1);
    if (obj.extra != null) s += flattenText(obj.extra, depth + 1);
    // 配列を包んだ複合（mixed list）で '' キーに入る場合
    if (obj[''] != null) s += flattenText(obj[''], depth + 1);
    return s;
  }
  return '';
}

/**
 * テキストコンポーネントの様々な形を素の文字列にする。取れなければ null。
 */
export function textComponentToString(raw: unknown): string | null {
  let value = simplifyNbt(raw);
  if (typeof value === 'string') {
    const trimmed = value.trim();
    // JSON 文字列（'"銀の鍵"' / '{"text":"銀の鍵"}' / '[...]'）なら中身を読む
    if (
      trimmed.startsWith('{') ||
      trimmed.startsWith('[') ||
      (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2)
    ) {
      try {
        value = JSON.parse(trimmed);
      } catch {
        // JSON ではなかった。そのまま文字列として扱う
      }
    }
  }
  const text = flattenText(value).trim();
  return text.length > 0 ? text : null;
}

type ItemLike = {
  componentMap?: Map<string, { data?: unknown }> | null;
  components?: Array<{ type?: string; data?: unknown }> | null;
  customName?: unknown;
};

function readComponent(item: ItemLike, type: string): unknown {
  const fromMap = item.componentMap?.get?.(type);
  if (fromMap) return fromMap.data;
  const fromList = item.components?.find?.((c) => c?.type === type);
  return fromList?.data;
}

/** 本（written_book）の題名。written_book_content は {rawTitle, filteredTitle?, author, pages…} の形で、題名は素の文字列。 */
function readBookTitle(item: ItemLike): string | null {
  const data = readComponent(item, 'written_book_content') as
    | { rawTitle?: unknown; filteredTitle?: unknown }
    | undefined;
  if (!data || typeof data !== 'object') return null;
  for (const t of [data.rawTitle, data.filteredTitle]) {
    if (typeof t === 'string' && t.trim()) return t.trim();
  }
  return null;
}

/**
 * アイテムの表示名を取る。custom_name、item_name、本の題名（written_book_content）、
 * 旧形式の customName（nbt.display.Name）の順。取れなければ null。
 */
export function getItemCustomName(item: unknown): string | null {
  if (!item || typeof item !== 'object') return null;
  const it = item as ItemLike;
  try {
    for (const type of ['custom_name', 'item_name']) {
      const name = textComponentToString(readComponent(it, type));
      if (name) return name;
    }
    const title = readBookTitle(it);
    if (title) return title;
    return textComponentToString(it.customName);
  } catch {
    return null;
  }
}

/**
 * 説明文（lore）の 1 行目を素の文字列で取る。無ければ null。
 * lore の data は text component（型付き NBT など）の配列。
 */
export function getItemLoreFirstLine(item: unknown): string | null {
  if (!item || typeof item !== 'object') return null;
  try {
    const lore = readComponent(item as ItemLike, 'lore');
    if (!Array.isArray(lore)) return null;
    for (const line of lore) {
      const text = textComponentToString(line);
      if (text) return text;
    }
    return null;
  } catch {
    return null;
  }
}

/** LLM 向けの表示（名前・ID・説明 1 行目）をアイテムから作る。 */
export function describeItem(item: { name: string }): string {
  return formatItemLabel(item.name, getItemCustomName(item), getItemLoreFirstLine(item));
}

/**
 * LLM 向けの表示。名前があれば「名前（中身: ID名）」、説明があれば「、説明: 1行目」を添える。
 * どちらも無ければ ID 名のみ。
 */
export function formatItemLabel(
  idName: string,
  customName?: string | null,
  lore?: string | null,
): string {
  if (customName) return `${customName}（中身: ${idName}${lore ? `、説明: ${lore}` : ''}）`;
  return lore ? `${idName}（説明: ${lore}）` : idName;
}

/** 引数が ID 名（minecraft: 付き可）またはカスタム名に一致するか。大文字小文字は無視。 */
export function itemMatchesQuery(
  item: { name: string; displayName?: string },
  query: string,
): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return false;
  const id = item.name.toLowerCase();
  if (id === q || id === q.replace(/^minecraft:/, '')) return true;
  const custom = getItemCustomName(item);
  return custom != null && custom.toLowerCase() === q;
}

/** 引数がカスタム名に一致する（ID 名では一致しない）か。同じ ID の別の物と区別したい時用。 */
export function itemMatchesCustomName(item: unknown, query: string): boolean {
  const custom = getItemCustomName(item);
  return custom != null && custom.toLowerCase() === query.trim().toLowerCase();
}

type SelectableItem = { name: string; type?: number };

/**
 * 引数（ID 名またはカスタム名）に合うアイテムを選ぶ。
 * 1) カスタム名が一致する物  2) ID 名が一致しカスタム名の無い物  3) ID 名が一致する物すべて
 * の順に、最初に見つかった段の物を返す。
 * 理由: 「carrot_on_a_stick」と頼まれて専用の「銀の鍵」を渡してしまわないよう、
 * 普通の物を先に選ぶ。普通の物が無ければ従来どおり ID 名で動く。
 */
export function selectItemsByQuery<T extends SelectableItem>(items: T[], query: string): T[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const byCustom = items.filter((i) => itemMatchesCustomName(i, q));
  if (byCustom.length > 0) return byCustom;
  const byId = items.filter((i) => itemMatchesQuery(i, q));
  const plain = byId.filter((i) => getItemCustomName(i) == null);
  return plain.length > 0 ? plain : byId;
}

/**
 * selectItemsByQuery と同じ段の選び方を「述語」にして返す。選んだ後に中身が減っても、同じ基準で数え直すため。
 * （普通の物を先に選んだあと、それが無くなった途端に名前付きの物へ基準が移って数が狂うのを防ぐ。）
 */
export function queryPredicate(items: SelectableItem[], query: string): (item: unknown) => boolean {
  const q = query.trim().toLowerCase();
  if (!q) return () => false;
  if (items.some((i) => itemMatchesCustomName(i, q))) return (i) => itemMatchesCustomName(i, q);
  const byId = items.filter((i) => itemMatchesQuery(i, q));
  const idHit = (i: unknown) => itemMatchesQuery(i as { name: string }, q);
  if (byId.some((i) => getItemCustomName(i) == null)) return (i) => idHit(i) && getItemCustomName(i) == null;
  return idHit;
}

/**
 * 種類（type）だけで操作すると、同じ ID の別の物（カスタム名付き）を巻き込む時 true。
 * その時は bot.toss(type…) や container.withdraw(type…) でなくスロット指定で操作する。
 */
export function needsSlotPrecision<T extends SelectableItem>(selected: T[], all: T[]): boolean {
  if (selected.length === 0) return false;
  if (selected.some((i) => getItemCustomName(i) != null)) return true;
  const types = new Set(selected.map((i) => i.type));
  return all.some((i) => types.has(i.type) && !selected.includes(i) && getItemCustomName(i) != null);
}

/**
 * 指定した 1 つのスタックから count 個だけ捨てる（同じ ID の別スタックは触らない）。
 * mineflayer の bot.toss は種類で探すので、source をそのスロット 1 つに絞って使う。
 */
export async function tossFromSlot(
  bot: any,
  item: { slot: number; type: number; count: number },
  count: number,
): Promise<void> {
  const window = bot.inventory;
  await bot.transfer({
    window,
    itemType: item.type,
    count: Math.min(count, item.count),
    sourceStart: item.slot,
    sourceEnd: item.slot + 1,
    destStart: -999,
  });
}

/**
 * コンテナのウィンドウ上の 1 スロットから、反対側（コンテナ⇄インベントリ）へ count 個だけ移す。
 * item.slot は必ずそのウィンドウ（container）の番号で渡す。
 */
export async function transferFromSlot(
  bot: any,
  container: any,
  item: { slot: number; type: number; count: number },
  count: number,
  direction: 'withdraw' | 'deposit',
): Promise<void> {
  const toInventory = direction === 'withdraw';
  await bot.transfer({
    window: container,
    itemType: item.type,
    count: Math.min(count, item.count),
    sourceStart: item.slot,
    sourceEnd: item.slot + 1,
    destStart: toInventory ? container.inventoryStart : 0,
    destEnd: toInventory ? container.inventoryEnd : container.inventoryStart,
  });
}

/** コンテナのウィンドウ内にある、ボット側（インベントリ部分）のアイテム。slot はウィンドウの番号。 */
export function containerInventoryItems(container: any): any[] {
  return (container.slots as any[])
    .slice(container.inventoryStart, container.inventoryEnd)
    .filter(Boolean);
}
