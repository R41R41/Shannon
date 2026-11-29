/**
 * What each of the newer hands takes, as the head keeps it (services/api contracts/minecraftActHandRules.ts, the same fields and ranges):
 * `needs` are groups of which one field is required, `may` the optional ones; any other field is refused (the common ones, `do`, `rel`,
 * `note`, `onFail`, are always allowed). The act's schema is the widest of any hand; this is where a kind's own ranges are kept. A hand not
 * in the table (the older ones) has no check here: the schema and its own part answer for it.
 */
import { BED_RESERVE_COUNT_MAX, BED_RESERVE_SECONDS, bedBurstProblem } from './bedBurst.js';
interface HandRule { needs: readonly (readonly string[])[]; may: readonly string[]; check(hand: Record<string, any>): string | null }

const BLOCK_NAME = /^[a-z][a-z0-9_]{0,39}$/u;
const COMMON = new Set(['do', 'rel', 'note', 'onFail', 'dependsOn']);
const seconds = (hand: Record<string, any>, least: number, most: number): string | null =>
  hand.seconds !== undefined && (hand.seconds < least || hand.seconds > most) ? `seconds は ${least}〜${most}` : null;
const count = (hand: Record<string, any>, most: number): string | null =>
  hand.count !== undefined && (!Number.isInteger(hand.count) || hand.count < 1 || hand.count > most) ? `count は 1〜${most} の整数` : null;
const names = (hand: Record<string, any>): string | null => ((hand.canDig ?? []) as string[]).some(name => !BLOCK_NAME.test(name))
  ? 'canDig はブロックの id（小文字の英字と _）か stone・dirt・sand・wood' : null;

/**
 * G6: furnace, chest and make may take canDig and maxDig, to dig the way to the furnace, box or table (the same shape as go's: 1〜12 block ids or the words, maxDig 0〜200).
 * The kinds themselves are read by go's digRuleOf when the way is made (a word it does not know is said in go's stop as 無視した canDig).
 */
export function approachProblem(hand: Record<string, any>): string | null {
  if (hand.maxDig !== undefined && (!Number.isInteger(hand.maxDig) || hand.maxDig < 0 || hand.maxDig > 200)) return 'maxDig は 0〜200 の整数';
  if (hand.canDig === undefined) return hand.maxDig !== undefined ? 'maxDig は canDig と一緒に書く（canDig が無ければ掘って近づかない）' : null;
  if (!Array.isArray(hand.canDig) || hand.canDig.length < 1 || hand.canDig.length > 12) return `canDig は 1〜12 個（書かなければ「しない」）。今は ${Array.isArray(hand.canDig) ? hand.canDig.length : 0} 個${Array.isArray(hand.canDig) && hand.canDig.length > 12 ? `で ${hand.canDig.length - 12} 個多い。減らして出し直す` : ''}`;
  return names(hand);
}

const VERTICAL_TOWARD = new Set(['north', 'east', 'south', 'west']);
/** What is wrong with the arguments (the head checks the same before they are sent), or null. */
export function verticalProblem(args: Record<string, any>): string | null {
  if (args.dir !== 'down' && args.dir !== 'up') return 'dir は down か up';
  if (args.shape !== 'stairs' && args.shape !== 'shaft' && args.shape !== 'pillar') return 'shape は stairs・shaft・pillar';
  if (args.shape === 'shaft' && args.dir !== 'down') return 'shaft は down だけ（真下に掘る）';
  if (args.shape === 'pillar' && args.dir !== 'up') return 'pillar は up だけ（足の下に置いて上る）';
  if (args.shape === 'stairs' && !(args.toward && VERTICAL_TOWARD.has(args.toward))) return 'stairs には toward（north・east・south・west）が要る';
  if (typeof args.toY !== 'number' || !Number.isInteger(args.toY)) return 'toY は整数';
  if (!Array.isArray(args.canDig) || args.canDig.length < 1) return 'canDig（掘ってよい物）が要る';
  if (args.liquid !== 'stop' && args.liquid !== 'seal' && args.liquid !== 'seal_water') return 'liquid は stop・seal・seal_water';
  if (args.range !== undefined && !(Number.isInteger(args.range) && args.range >= 1 && args.range <= 2)) return 'range は 1〜2';
  return null;
}

const verticalCheck = (hand: Record<string, any>): string | null => verticalProblem(hand) ?? seconds(hand, 5, 120)
  ?? names(hand) ?? (((hand.canPlace ?? []) as string[]).some(name => !BLOCK_NAME.test(name)) ? 'canPlace はブロックの id（小文字の英字と _）' : null);

export const HAND_RULES: Readonly<Record<string, HandRule>> = {
  bed_burst: { needs: [['at'], ['target'], ['count'], ['seconds']], may: [], check: bedBurstProblem },
  // 2026-11-28: the bed burst handed to the body (utils/primitives/bedReserve). The head gives how many explosions and for how long; on=false takes the booking back.
  bed_reserve: { needs: [], may: ['count', 'seconds', 'on'],
    check: hand => hand.on === false ? (hand.count !== undefined || hand.seconds !== undefined ? 'on=false（取り消し）に count・seconds は付けない' : null)
      : hand.on === true ? 'on は false（取り消し）だけ書く。予約するには on を書かない'
        : seconds(hand, BED_RESERVE_SECONDS.least, BED_RESERVE_SECONDS.most) ?? count(hand, BED_RESERVE_COUNT_MAX) },
  // 2026-11-30: the silverfish spawner of a portal room broken from a safe place (utils/primitives/breakSpawner); the body starts it by itself too. Only a spawner that reads silverfish (a blaze spawner is not broken: its rods are what the Nether run needs). at: the spawner's cell (one), or none for the nearest within 12.
  break_spawner: { needs: [], may: ['at', 'seconds'],
    // `seconds` out of 1 to 6 is no refusal: the hand itself holds the dig to that (breakSpawner), and turning the whole act back over it costs a turn of the head for nothing.
    check: hand => hand.at !== undefined && (!Array.isArray(hand.at) || hand.at.length !== 1) ? 'at はスポナーのマス 1 つ（省略すると 12 ブロック以内の一番近い銀魚のスポナー）' : null },
  mine: { needs: [['block'], ['at']], may: ['count', 'tool', 'collect', 'seconds', 'canDig', 'maxDig', 'exposeOk'],
    check: hand => seconds(hand, 5, 120) ?? count(hand, 64) ?? (hand.at.length > 4 ? 'at は鉱脈のマス 4 つまで（つながった同じ種類を体がたどる）' : null)
      ?? (BLOCK_NAME.test(hand.block) ? null : 'block はブロックの id（例 iron_ore）') ?? names(hand) },
  // 2026-11-11: the food animals around the body, until none is left in range or count have fallen (utils/primitives/hunt). target is the kind(s), never an id.
  hunt: { needs: [['target']], may: ['count', 'range', 'seconds'],
    check: hand => (typeof hand.target === 'string' && !/^#?\d+$/u.test(hand.target.trim()) ? null : 'target は食料の動物の種類（cow・pig・sheep・chicken・rabbit。カンマで複数）。id は attack')
      ?? seconds(hand, 5, 120) ?? count(hand, 64) ?? (hand.range !== undefined && (typeof hand.range !== 'number' || hand.range < 4 || hand.range > 48) ? 'range は 4〜48（m）' : null) },
  vertical: { needs: [['dir'], ['shape'], ['toY'], ['canDig'], ['liquid']], may: ['toward', 'maxDig', 'canPlace', 'maxPlace', 'range', 'seconds', 'exposeOk'], check: verticalCheck },
  make: { needs: [['item']], may: ['count', 'canDig', 'maxDig'], check: hand => count(hand, 64) ?? approachProblem(hand) },
  smelt: { needs: [['items']], may: ['fuel', 'fuelCount', 'furnaces', 'at', 'seconds'],
    check: hand => seconds(hand, 5, 60) ?? (hand.items.length < 1 || hand.items.length > 4 ? 'items は 1〜4 種類' : null)
      ?? (hand.items.some((entry: { count?: number }) => !Number.isInteger(entry.count) || (entry.count as number) < 1) ? 'items には 1 以上の整数の個数が要る' : null)
      ?? (hand.furnaces !== undefined && (!Number.isInteger(hand.furnaces) || hand.furnaces < 1 || hand.furnaces > 4) ? 'furnaces は 1〜4' : null)
      ?? (hand.at !== undefined && hand.at.length > 4 ? 'at は 4 つまで' : null) },
  // 2026-11-05: when and where she sleeps is the head's; the body sets the bed, sleeps and takes it back (utils/primitives/sleep).
  sleep: { needs: [], may: ['item', 'seconds', 'on'],
    check: hand => hand.on === false ? (hand.seconds !== undefined && (hand.seconds < 60 || hand.seconds > 300) ? 'on=false の seconds は 60〜300（寝ない秒数。省くと朝まで）' : null)
      : hand.on === true ? (hand.seconds !== undefined ? 'on=true（寝ないを解く）に seconds は付けない' : null)
        : seconds(hand, 10, 60) ?? (hand.item !== undefined && !/^[a-z_]+_bed$/u.test(hand.item) ? 'item はベッドの id（例 white_bed）' : null) },
};

/** The fields a kind takes (needed, then optional, then the common ones), for a refusal that names them. */
export function handFieldNames(kind: string): string[] {
  const rule = HAND_RULES[kind];
  return rule ? [...rule.needs.flat(), ...rule.may, 'rel', 'note', 'onFail', 'dependsOn'] : [];
}

/** What is wrong with a hand of one of these kinds beyond the schema (a field the kind does not take, a missing one, a range), or null. */
export function handProblem(hand: { do: string } & Record<string, any>): string | null {
  const rule = HAND_RULES[hand.do];
  if (!rule) return hand.do === 'furnace' || hand.do === 'chest' ? approachProblem(hand) : null;
  const given = Object.keys(hand).filter(key => hand[key] !== undefined && hand[key] !== null);
  const allowed = new Set([...COMMON, ...rule.may, ...rule.needs.flat()]);
  const extra = given.filter(key => !allowed.has(key));
  if (extra.length) return `${extra.join('・')} は使えない（${hand.do} の欄: ${handFieldNames(hand.do).join('・')}）`;
  const missing = rule.needs.find(group => !group.some(key => hand[key] !== undefined && hand[key] !== null));
  if (missing) return `${missing.join(' か ')} が要る`;
  return rule.check(hand);
}
