import { damageAtDifficulty, getMobProfile, MOB_HEALTH } from './MobProfiles.js';

/**
 * Whether a melee fight can be won, counted before it is started (11/30; the 11/29 death by two hoglins: the engagement rule counted only the enemies, two, and the body with a
 * stone sword and 13 health struck first; 16 blows were needed, and 20 health went in about 5 s). The kill time is the sum of the blows needed for every enemy, one after the other;
 * the enemies that are alive strike together all the while, so the damage taken is what each of them deals until its own death. The fight is taken on only while that damage is under
 * ODDS_SPARE of the health (or under ODDS_MIN_LOSS, whatever the health: the owner's rule is to strike first at any health, and that stays for the ordinary enemy). The owner's count rule (at most two near, four wide: 11/10) stays; this is added to it.
 *
 * What the numbers are from (the 11/29 record): the weapon's damage and wait are the game's; the body's real blows took 1.2 to 1.8 times the nominal time (7 blows at an enderman took 4.6 to 6.8 s
 * against 3.75: ODDS_SWING_SLACK); an enemy's blow lands 0.4 times a second (2 hoglins landed 4 blows in 5 s: ODDS_HIT_RATE).
 */
export const ODDS_SWING_SLACK = 1.4;
export const ODDS_HIT_RATE = 0.4;
export const ODDS_SPARE = 0.75;
/** A fight that costs less than this much health is taken on at any health, as the owner decided on 11/10 (a lone zombie at 5 health is fought, not run from). */
export const ODDS_MIN_LOSS = 10;

const SWORD_DAMAGE: Record<string, number> = { wooden: 4, golden: 4, stone: 5, iron: 6, diamond: 7, netherite: 8 };
const AXE_DAMAGE: Record<string, number> = { wooden: 7, golden: 7, stone: 9, iron: 9, diamond: 9, netherite: 10 };
const AXE_WAIT_S: Record<string, number> = { wooden: 1.25, golden: 1.25, stone: 1.25, iron: 1.11, diamond: 1.0, netherite: 1.0 };
const SWORD_WAIT_S = 0.625;
/** The pickaxe, shovel or the bare hand: a weak blow (the damage of an iron pickaxe is 4 at 1.2 s; a hand 1 at 0.25 s). */
const OTHER: { damage: number; wait: number } = { damage: 2, wait: 0.8 };

/** Damage and wait (seconds) of one blow with the item (null: a bare hand). */
export function blowOf(weapon: string | null | undefined): { damage: number; wait: number } {
  const name = String(weapon ?? '');
  const material = name.split('_')[0];
  if (name.endsWith('_sword')) return { damage: SWORD_DAMAGE[material] ?? 4, wait: SWORD_WAIT_S };
  if (name.endsWith('_axe')) return { damage: AXE_DAMAGE[material] ?? 7, wait: AXE_WAIT_S[material] ?? 1.25 };
  return name ? OTHER : { damage: 1, wait: 0.5 };
}

/** The share of a blow the armour lets through (the game's rule: points, and the blow's own size; toughness is not counted). */
export function armourShare(points: number, damage: number): number {
  const reduced = Math.min(20, Math.max(points / 5, points - damage / 2));
  return 1 - reduced / 25;
}

export interface OddsEnemy { name: string; health?: number | null }
export interface FightOdds {
  /** The fight can be taken on. */
  winnable: boolean;
  /** Seconds to kill them all, one after the other. */
  killSeconds: number;
  /** Seconds the body lasts at the damage they deal at first. */
  surviveSeconds: number;
  /** Health lost by the time the last one is dead. */
  expectedLoss: number;
}

export function fightOdds(input: { health: number; armourPoints: number; weapon: string | null | undefined; difficulty?: string | number | null; enemies: OddsEnemy[] }): FightOdds {
  const blow = blowOf(input.weapon);
  const crowd = input.enemies.filter(enemy => enemy.name !== 'creeper').map(enemy => {
    const profile = getMobProfile(enemy.name);
    const dealt = damageAtDifficulty(profile.damage, input.difficulty) * armourShare(input.armourPoints, damageAtDifficulty(profile.damage, input.difficulty));
    const full = MOB_HEALTH[enemy.name] ?? 20;
    const hp = typeof enemy.health === 'number' && enemy.health > 0 ? Math.min(enemy.health, full) : full;
    const seconds = Math.ceil(hp / blow.damage) * blow.wait * ODDS_SWING_SLACK;
    return { dealt, seconds };
  }).sort((a, b) => a.seconds - b.seconds);
  let clock = 0, loss = 0;
  for (let i = 0; i < crowd.length; i++) {
    const alive = crowd.slice(i).reduce((sum, enemy) => sum + enemy.dealt, 0);
    loss += alive * ODDS_HIT_RATE * crowd[i].seconds;
    clock += crowd[i].seconds;
  }
  const rate = crowd.reduce((sum, enemy) => sum + enemy.dealt, 0) * ODDS_HIT_RATE;
  return { winnable: loss < ODDS_MIN_LOSS || loss < input.health * ODDS_SPARE, killSeconds: clock, surviveSeconds: rate > 0 ? input.health / rate : Infinity, expectedLoss: loss };
}
