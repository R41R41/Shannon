/**
 * vertical's words and small rules that do not need the hand's state: the line of a stop (the reason, what is needed next, and what the body did by itself come first; the line is 240
 * characters at most, 11/30: 56 stopped lines of the 11/29 shoot lost their way out at the old 160), the limit the body stretches by itself, the planks and cobblestone of a built place,
 * and the pace of a stair told in plain words.
 */
export const VERTICAL_LINE_MAX = 240;

/**
 * A few blocks of what people built (a village's floor of planks, a wall of cobblestone, or one the body laid itself) are in the way of a stair and are dug without being told, up to
 * STRUCTURE_LIGHT_MAX in one run: a way through a house's floor, never the house (11/29: cannot_dig on oak_planks, cobblestone).
 */
export const STRUCTURE_LIGHT = /^(?:cobblestone|cobbled_deepslate|(?:oak|spruce|birch|jungle|acacia|dark_oak|mangrove|cherry|bamboo|crimson|warped)_planks)$/u;
export const STRUCTURE_LIGHT_MAX = 6;

/** The limit after the body stretches it: `used + need` when that is at most twice what was asked, else null (the stop stands, with the number that is needed). */
export function extendedLimit(asked: number, used: number, need: number): number | null {
  if (!(asked > 0)) return null;   // a limit of 0 is "none": not stretched
  const total = used + Math.max(1, need);
  return total <= Math.max(2 * asked, asked + 1) ? total : null;
}

/** The share of the elapsed time spent waiting at which a slow stair is told as waiting (and not as a weak tool). */
export const WAIT_SHARE = 0.3;
const PICKAXES = ['netherite_pickaxe', 'diamond_pickaxe', 'iron_pickaxe', 'stone_pickaxe', 'golden_pickaxe', 'wooden_pickaxe'] as const;
/** The best pickaxe in the pack, or null (bare hands). */
export function bestPickaxeName(bot: any): string | null {
  const held = new Set<string>((bot?.inventory?.items?.() ?? []).map((item: any) => String(item.name)));
  return PICKAXES.find(name => held.has(name)) ?? null;
}

/**
 * The pace of the stair so far in plain words (from the second level on): how long a level takes, what the whole way would take at that pace, and, when a level takes long,
 * what holds it back (no pickaxe, a weak one) so that the planner can decide to make a better tool early. `null` before there is a pace.
 */
export function paceWords(input: { levels: number; elapsedMs: number; left: number; pickaxe: string | null; /** How long of it was spent waiting for falling blocks or water to settle. */ waitedMs?: number }): string | null {
  if (input.levels < 2 || input.left <= 0) return null;
  const each = input.elapsedMs / input.levels / 1000;
  const total = Math.ceil(each * input.left);
  const tool = input.pickaxe ? (/^(?:wooden|stone|golden)_/u.test(input.pickaxe) ? `${input.pickaxe}（弱い）` : null) : '素手（ツルハシが無い）';
  // A stair that mostly waits (gravel, sand and water coming down) is not slow for its tool: a better pickaxe would not make it faster, so it is not asked for then.
  const waited = Math.max(0, input.waitedMs ?? 0);
  const waiting = each >= 10 && input.elapsedMs > 0 && waited / input.elapsedMs >= WAIT_SHARE;
  const slow = waiting ? `。落ちる物や水が収まるのを待つ時間が長い（ここまでで ${Math.round(waited / 1000)} 秒）のが遅い理由で、道具のせいではない`
    : each >= 10 && tool ? `。${tool}のため 1 段が遅い。強いツルハシを作ってから続けるほうが早い` : '';
  return `ここまで 1 段 ${each.toFixed(1)} 秒、残り ${input.left} 段で全部あと約 ${total} 秒${slow}`;
}

export interface LineParts {
  /** `vertical 止まった no_floor: ` */
  prefix: string;
  /** Why it stopped. */
  why: string;
  /** What is needed next (a value, a way). */
  hint?: string;
  /** What the body did by itself: the turn it made, the limit it stretched. */
  notes?: string[];
  /** The four sides, the water's height (no_place). */
  sides?: string;
  /** The place and the counts. */
  tail?: string;
  /** The way ahead that canDig does not name. */
  ahead?: string;
}

const trimStop = (text: string) => text.replace(/[。\s]+$/u, '');
/**
 * The line in the order: reason, what is needed next, what the body did, the sides, the place and counts, the way ahead. Too long: the way ahead goes first, then the sides, the
 * counts, the notes; then the reason itself is cut (its end), the hint and the notes that remain are kept.
 */
export function composeVerticalLine(parts: LineParts, max = VERTICAL_LINE_MAX): string {
  const notes = (parts.notes ?? []).map(trimStop).filter(Boolean);
  const build = (why: string, keep: { notes: number; sides: boolean; tail: boolean; ahead: boolean }) => {
    const out = [`${parts.prefix}${why}`];
    if (parts.hint) out.push(`。${trimStop(parts.hint)}`);
    for (const note of notes.slice(0, keep.notes)) out.push(`。${note}`);
    if (keep.sides && parts.sides) out.push(`。${trimStop(parts.sides)}`);
    if (keep.ahead && parts.ahead) out.push(`。${trimStop(parts.ahead)}`);
    if (keep.tail && parts.tail) out.push(` ${parts.tail}`);
    return out.join('');
  };
  const keep = { notes: notes.length, sides: true, tail: true, ahead: true };
  let line = build(parts.why, keep);
  for (const drop of ['ahead', 'sides', 'tail'] as const) {
    if (line.length <= max) return line;
    keep[drop] = false;
    line = build(parts.why, keep);
  }
  while (line.length > max && keep.notes > 0) { keep.notes--; line = build(parts.why, keep); }
  if (line.length <= max) return line;
  const over = line.length - max;
  const room = Math.max(16, parts.why.length - over - 1);
  return build(`${parts.why.slice(0, room)}…`, keep);
}
