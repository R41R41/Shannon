/**
 * 12/16: a make or craft of the item named just "bed": there is no such item (a bed is named by the colour of its wool: white_bed ...), and the head wrote it
 * twice with the same refusal. The refusal names the beds the pack could make now, or what a bed takes.
 */
const BED_ITEM = /^(?:minecraft:)?beds?$/u;

type Stack = { name: string; count: number };

/** The sentence after "bed は物の名前ではない", or null when the name is not the bare word bed. */
export function bedNameWords(bot: any, name: string): string | null {
  if (!BED_ITEM.test(String(name).toLowerCase())) return null;
  const have = new Map<string, number>();
  for (const entry of (bot?.inventory?.items?.() ?? []) as Stack[]) have.set(entry.name, (have.get(entry.name) ?? 0) + entry.count);
  const wools = [...have].map(([item, count]) => ({ colour: /^(.+)_wool$/u.exec(item)?.[1], count })).filter(entry => entry.colour && entry.count >= 3) as Array<{ colour: string; count: number }>;
  const planks = [...have].filter(([item]) => /_planks$/u.test(item)).reduce((sum, [, count]) => sum + count, 0);
  const table = '名前は羊毛の色で決まる（white_bed など）';
  if (!wools.length) return `。ベッドは羊毛 3 と板 3 で作る。${table}。羊毛は今 3 個以上そろった色が無い（羊を倒すか、はさみで刈る）`;
  const names = wools.sort((a, b) => b.count - a.count).slice(0, 3).map(entry => `${entry.colour}_bed（${entry.colour}_wool が ${entry.count} 個）`).join('・');
  return `。ベッドの名前は羊毛の色で決まる。今の羊毛から作れるのは ${names}。板は 3 個要る（今 ${planks} 個）`;
}
