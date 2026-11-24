/**
 * Where a player stands in the game, for the one who is speaking to her.
 *
 * The voice side (`VoiceManager`) tells the head where the speaker is with each spoken turn (the reply may need it: 「ここ」「近く」「ここに置いて」). The one who
 * knows is the body in the game, from the players it can see (mineflayer's `bot.players`: a player far away is not loaded and has no place). The body
 * registers a reader here; a reader that cannot say gives nothing, and the turn goes without a place (it is never guessed).
 */
export interface PlayerPlacement {
  x: number;
  y: number;
  z: number;
  /** The dimension's short name (`overworld`, `the_nether`, `the_end`) when the body's world says it. */
  dimension?: string;
}

type PlacementReader = (minecraftName: string) => PlayerPlacement | undefined;

let reader: PlacementReader | null = null;

export function registerPlayerPlacementReader(next: PlacementReader | null): void {
  reader = next;
}

/** The player's whole-block place, or undefined: no name, no reader, not in sight, or the reader failed. */
export function playerPlacementOf(minecraftName: string | undefined): PlayerPlacement | undefined {
  const name = minecraftName?.trim();
  if (!name || !reader) return undefined;
  try {
    return reader(name);
  } catch {
    return undefined;
  }
}

interface PlacementBot {
  username?: string;
  players?: Record<string, { username?: string; entity?: { position?: { x: number; y: number; z: number } } } | undefined>;
  game?: { dimension?: unknown };
}

/** Reads a player's place from the body's world: not the body itself, and only a player the body can see. */
export function placementFromBot(bot: PlacementBot | null | undefined, minecraftName: string): PlayerPlacement | undefined {
  if (!bot?.players) return undefined;
  const wanted = minecraftName.trim().toLowerCase();
  if (!wanted || wanted === String(bot.username ?? '').toLowerCase()) return undefined;
  const found = Object.entries(bot.players).find(([key, value]) => key.toLowerCase() === wanted || String(value?.username ?? '').toLowerCase() === wanted);
  const position = found?.[1]?.entity?.position;
  if (!position || ![position.x, position.y, position.z].every(Number.isFinite)) return undefined;
  const dimension = typeof bot.game?.dimension === 'string' ? bot.game.dimension.replace(/^minecraft:/u, '') : undefined;
  return { x: Math.floor(position.x), y: Math.floor(position.y), z: Math.floor(position.z), ...(dimension ? { dimension } : {}) };
}
