/**
 * Minecraft 敵モブのプロファイル
 *
 * 各モブのダメージ、速度、攻撃タイプを定義。
 * CombatController の脅威度評価とスコアリングに使用。
 */

import type { MobProfile } from './types.js';

export const MOB_PROFILES: Record<string, MobProfile> = {
    // ─── アンデッド (近接) ───
    zombie:            { damage: 3,  speed: 0.23, isRanged: false, canBurn: true },
    husk:              { damage: 3,  speed: 0.23, isRanged: false, canBurn: false },
    drowned:           { damage: 3,  speed: 0.23, isRanged: false },
    zombie_villager:   { damage: 3,  speed: 0.23, isRanged: false, canBurn: true },

    // ─── アンデッド (遠距離) ───
    skeleton:          { damage: 4,  speed: 0.25, isRanged: true, projectileSpeed: 1.6 },
    stray:             { damage: 4,  speed: 0.25, isRanged: true, projectileSpeed: 1.6 },
    wither_skeleton:   { damage: 10, speed: 0.25, isRanged: false },

    // ─── クリーパー (爆発) ───
    creeper:           { damage: 22, speed: 0.25, isRanged: false, explodeRadius: 3 },

    // ─── 節足動物 ───
    spider:            { damage: 2,  speed: 0.3,  isRanged: false, canClimb: true },
    cave_spider:       { damage: 2,  speed: 0.3,  isRanged: false, canClimb: true },

    // ─── ネザー ───
    blaze:             { damage: 5,  speed: 0.23, isRanged: true, projectileSpeed: 1.0 },
    ghast:             { damage: 6,  speed: 0.1,  isRanged: true, projectileSpeed: 1.0 },
    magma_cube:        { damage: 3,  speed: 0.2,  isRanged: false },
    hoglin:            { damage: 6,  speed: 0.3,  isRanged: false },
    zoglin:            { damage: 8,  speed: 0.3,  isRanged: false },
    piglin_brute:      { damage: 13, speed: 0.35, isRanged: false },
    piglin:            { damage: 5,  speed: 0.35, isRanged: true },
    zombified_piglin:  { damage: 5,  speed: 0.23, isRanged: false },

    // ─── エンド ───
    enderman:          { damage: 7,  speed: 0.3,  isRanged: false, teleports: true },
    endermite:         { damage: 2,  speed: 0.25, isRanged: false },
    shulker:           { damage: 4,  speed: 0,    isRanged: true, projectileSpeed: 0.5 },

    // ─── 襲撃 ───
    pillager:          { damage: 4,  speed: 0.35, isRanged: true, projectileSpeed: 1.6 },
    vindicator:        { damage: 13, speed: 0.35, isRanged: false },
    evoker:            { damage: 6,  speed: 0.5,  isRanged: true },
    vex:               { damage: 9,  speed: 0.7,  isRanged: false },
    ravager:           { damage: 12, speed: 0.3,  isRanged: false },

    // ─── その他 ───
    witch:             { damage: 0,  speed: 0.25, isRanged: true, heals: true },
    slime:             { damage: 2,  speed: 0.3,  isRanged: false },
    phantom:           { damage: 2,  speed: 0.5,  isRanged: false },
    silverfish:        { damage: 1,  speed: 0.25, isRanged: false },
    guardian:           { damage: 6,  speed: 0.5,  isRanged: true },
    elder_guardian:     { damage: 8,  speed: 0.3,  isRanged: true },

    // ─── ボス ───
    warden:            { damage: 30, speed: 0.31, isRanged: false, oneShot: true },
    wither:            { damage: 8,  speed: 0.6,  isRanged: true, projectileSpeed: 1.0 },
    ender_dragon:      { damage: 10, speed: 0.5,  isRanged: false },
};

/** Full health of the kinds a melee fight is counted for (the fight odds, combat/fightOdds). Unlisted kinds are read from the entity, or taken as 20. */
export const MOB_HEALTH: Record<string, number> = {
    zombie: 20, husk: 20, drowned: 20, zombie_villager: 20, skeleton: 20, stray: 20, wither_skeleton: 20, creeper: 20, spider: 16, cave_spider: 12,
    blaze: 20, magma_cube: 16, hoglin: 40, zoglin: 40, piglin_brute: 50, piglin: 16, zombified_piglin: 20, enderman: 40, endermite: 8, silverfish: 8,
    pillager: 24, vindicator: 24, vex: 14, ravager: 100, witch: 26, slime: 16, phantom: 20,
};

/**
 * The damage of one blow at a difficulty (the game's own rule for a mob's attack: easy takes half and one more, to at most the full damage; hard takes half as much again).
 * The table's `damage` is the normal difficulty's. The 11/29 record on easy: a hoglin's blow was 2.5 to 5 (mean 3.9) against the table's 6.
 */
export function damageAtDifficulty(damage: number, difficulty?: string | number | null): number {
    const level = typeof difficulty === 'number' ? ['peaceful', 'easy', 'normal', 'hard'][difficulty] : String(difficulty ?? 'normal').toLowerCase();
    if (level === 'peaceful') return 0;
    if (level === 'easy') return Math.min(damage / 2 + 1, damage);
    if (level === 'hard') return damage * 1.5;
    return damage;
}

export const DEFAULT_PROFILE: MobProfile = {
    damage: 3,
    speed: 0.25,
    isRanged: false,
};

export function getMobProfile(name: string, difficulty?: string | number | null): MobProfile {
    const profile = MOB_PROFILES[name.toLowerCase()] ?? DEFAULT_PROFILE;
    // Creepers and bosses do not follow the mob-attack rule (an explosion, a one-shot): left as they are.
    if (difficulty === undefined || difficulty === null || profile.explodeRadius || profile.oneShot) return profile;
    return { ...profile, damage: damageAtDifficulty(profile.damage, difficulty) };
}

/** 敵対的モブかどうか */
export function isHostileMob(name: string): boolean {
    return name.toLowerCase() in MOB_PROFILES;
}
