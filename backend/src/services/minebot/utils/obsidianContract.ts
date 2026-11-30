/** Pure public obsidian bounds shared by its primitive, act deadline and queue envelope. */
export const OBSIDIAN_DEFAULTS = { seconds: 90, maxPlace: 6 } as const;
export const OBSIDIAN_LIMITS = { sources: 24, seconds: 300 } as const;
/** Allow an in-flight dig (9.4 s), its drop and the bucket to finish after the hand's own deadline. */
export const OBSIDIAN_RECOVERY_MS = 20_000;
export const OBSIDIAN_ACT_MAX_MS = OBSIDIAN_LIMITS.seconds * 1000 + OBSIDIAN_RECOVERY_MS;

/** The fields every hand takes (act.ts). 11/30: without `dependsOn` a hand that named it was refused, and over 160 s the whole act was turned back (its time was not counted, below). */
const COMMON_FIELDS = ['do', 'rel', 'note', 'onFail', 'dependsOn'];
const BLOCK_NAME = /^[a-z][a-z0-9_]{0,39}$/u;
/**
 * What is wrong with an obsidian hand beyond the schema, in the head's own ranges (minecraftActHandRules.ts: needs `at`; may `count`, `seconds`,
 * `canPlace`, `maxPlace`; `at` 1 to 24, `seconds` 5 to 300, `count` 1 to 64, defaulting to the distinct named cells): a field the kind does not take, a missing `at`, a range. Null when it is well formed.
 */
export function obsidianProblem(hand: Record<string, unknown>, cellOk: (spec: unknown) => boolean): string | null {
  const allowed = new Set([...COMMON_FIELDS, 'at', 'count', 'seconds', 'canPlace', 'maxPlace', 'canDig', 'maxDig']);
  const extra = Object.keys(hand).filter(key => hand[key] !== undefined && !allowed.has(key));
  if (extra.length) return `${extra.join('・')} は使えない（obsidian の欄: at・count・seconds・canPlace・maxPlace）`;
  const at = hand.at;
  if (!Array.isArray(at) || !at.length) return 'at（溶岩の源のマス）が要る';
  if (at.length > OBSIDIAN_LIMITS.sources) return 'at は溶岩の源のマス 24 つまで';
  if (!at.every(cellOk)) return 'at のマスが読めない';
  const maxDig = hand.maxDig as number | undefined;
  if (maxDig !== undefined && (!Number.isInteger(maxDig) || maxDig < 1 || maxDig > 100)) return 'maxDig は 1〜100 の整数';
  const seconds = hand.seconds as number | undefined, count = hand.count as number | undefined;
  if (seconds !== undefined && (!Number.isFinite(seconds) || seconds < 5 || seconds > OBSIDIAN_LIMITS.seconds)) return 'seconds は 5〜300';
  if (count !== undefined && (!Number.isInteger(count) || count < 1 || count > 64)) return 'count は 1〜64 の整数';
  if (Array.isArray(hand.canPlace) && (hand.canPlace as string[]).some(name => !BLOCK_NAME.test(name))) return 'canPlace はブロックの id（小文字の英字と _）';
  return null;
}

const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const POSITION_FIELDS = new Set(['x', 'y', 'z', 'front', 'right', 'up']);
const cellShape = (value: unknown): boolean => object(value) && Object.entries(value).every(([key, field]) =>
  POSITION_FIELDS.has(key) && (field === undefined || typeof field === 'number' && Number.isFinite(field)));
const namesShape = (value: unknown, max: number): boolean => value === undefined || Array.isArray(value) && value.length >= 1 && value.length <= max
  && value.every(name => typeof name === 'string' && name.length <= 40);

/**
 * The other hands an act may run past 180 s for (11/30): the pearl hunt (fight at the kind enderman by name: its seconds, then the last pickup and the count line,
 * act.ts FIGHT_RECOVERY_MS) and a go to one place (a far one walks the long route for up to 300 s, longRouteGo FAR_ACT_MS; where the body will stand when the item starts
 * is not known here, so near ones have it too: a near go ends at its own seconds).
 * These must never be less than what the head sends (shannon-ios minecraftActTime LONG_HAND_MAX_MS: HUNT_RECOVERY_MS and FAR_GO_ACT_MS). A queued command over this ceiling is
 * turned back whole (readEnvelope), so a head that gives a go 300 s and a body that takes 180 s would not walk at all; each side's own tests pass.
 */
export const HUNT_ACT = { minSeconds: 5, seconds: 300, recoveryMs: 15_000 } as const;
export const FAR_GO_QUEUE_MS = 300_000;
function longHandMs(hand: Record<string, unknown>): number {
  if (hand.do === 'go') return (hand.to !== undefined && hand.to !== null) || (Array.isArray(hand.goals) && hand.goals.length === 1) ? FAR_GO_QUEUE_MS : 0;
  if (hand.do !== 'fight' || typeof hand.target !== 'string' || !/^(minecraft:)?enderman$/iu.test(hand.target.trim())) return 0;
  const { seconds } = hand;
  return typeof seconds === 'number' && seconds >= HUNT_ACT.minSeconds && seconds <= HUNT_ACT.seconds ? seconds * 1000 + HUNT_ACT.recoveryMs : 0;
}

/**
 * How long a queued act may run at most: 180 s, or the longest of its hands that may run longer: a well-formed obsidian hand (its seconds and recovery), the pearl hunt and a go
 * to one place (above). Never sum hands or multiply repeat.
 */
export function actQueueMilliseconds(input: unknown): number {
  const hands = object(input) && Array.isArray(input.hands) ? input.hands : [];
  const limits = hands.filter((hand): hand is Record<string, unknown> => object(hand) && hand.do === 'obsidian'
    && namesShape(hand.canPlace, 6) && namesShape(hand.canDig, 12)
    && (hand.maxPlace === undefined || typeof hand.maxPlace === 'number' && Number.isInteger(hand.maxPlace) && hand.maxPlace >= 0 && hand.maxPlace <= 100)
    && (hand.rel === undefined || typeof hand.rel === 'boolean')
    && (hand.note === undefined || typeof hand.note === 'string')
    && (hand.onFail === undefined || hand.onFail === 'continue' || hand.onFail === 'stop')
    && obsidianProblem(hand, cellShape) === null)
    .map(hand => ((hand.seconds as number | undefined) ?? OBSIDIAN_DEFAULTS.seconds) * 1000 + OBSIDIAN_RECOVERY_MS);
  const long = hands.filter((hand): hand is Record<string, unknown> => object(hand)).map(longHandMs);
  return [...limits, ...long].reduce((maximum, limit) => Math.max(maximum, limit), 180_000);
}
