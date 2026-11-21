/**
 * Reading a crop's growth and a composter's fill from a block, for the line a `use` of bone meal (or of anything a composter takes) gives back.
 * The head asked for bone meal on wheat (design: 骨粉で成長を早める) and needs to see what it did: the stage before and after, and whether the
 * meal was spent at all (the game spends none on a crop that is full grown). A composter gives one bone meal per fill, so its level is read the same way.
 */

export interface Growth { age: number; max: number }

/** The block's growth stage (`age`) and the last stage of its kind, or null when the block has no stage (not a crop, a sapling's `stage` is not an age). */
export function growthOf(bot: any, block: any): Growth | null {
  if (!block) return null;
  let age: unknown;
  try { age = block.getProperties?.().age; } catch { age = undefined; }
  if (age === undefined) return null;
  const value = Number(age);
  if (!Number.isFinite(value)) return null;
  const states: any[] = bot.registry?.blocksByName?.[String(block.name)]?.states ?? [];
  const spec = states.find(state => state?.name === 'age');
  const max = Number(spec?.num_values) - 1;
  return { age: value, max: Number.isFinite(max) && max > 0 ? max : Math.max(value, 7) };
}

/** A composter's level (0 empty ... 8 full: the next click takes one bone meal out), or null when the block is not a composter. */
export function composterLevel(block: any): number | null {
  if (!block || block.name !== 'composter') return null;
  try { const level = Number(block.getProperties?.().level); return Number.isFinite(level) ? level : null; } catch { return null; }
}

/** What a crop line says: 「育ち 2/7→5/7」, 「育ち切っている 7/7」, or '' when the block has no stage. */
export function growthText(before: Growth | null, after: Growth | null): string {
  if (!before) return '';
  if (!after) return `育ち ${before.age}/${before.max}→（ブロックが変わった）`;
  if (after.age >= after.max && before.age >= before.max) return `育ち切っている ${after.age}/${after.max}（骨粉は要らない。dig で収穫）`;
  return `育ち ${before.age}/${before.max}→${after.age}/${after.max}${after.age >= after.max ? '（育ち切った。dig で収穫）' : after.age > before.age ? '' : '（育ちは変わらなかった。返事が遅れて来ることがある。もう一度 use する前に地図で育ちを確かめる）'}`;
}

/** What a composter line says, from the level before and after the click. */
export function composterText(before: number, after: number | null, gave: boolean): string {
  if (gave) return `composter が満（level 8）だったので骨粉が 1 個出た（level ${before}→${after ?? 0}。落ちた骨粉は足元に落ちている: pickup item=bone_meal で拾う）`;
  if (before === 7) return `composter は level 7 なので何も入れられなかった（物は減らない）。約 1 秒待てば level 8（満）になる。満になってから use すると骨粉 1 個が出る`;
  if (after === null) return `composter の level は読めなかった（前は ${before}）`;
  if (after > before) return `composter の level ${before}→${after}（8 で満。${after >= 7 ? '7 のあと約 1 秒で 8 になる。満の時に何かを持って use すると骨粉 1 が出る' : '入れた物が積まれた'}）`;
  return `composter の level は ${before} のまま（入れた物は 30〜85% の確率でしか積まれず、積まれなくても物は消える。level 0 の最初の 1 回だけは必ず積まれる。満の時は入れられない）`;
}
