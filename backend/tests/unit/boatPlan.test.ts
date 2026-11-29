import { describe, expect, it } from 'vitest';
import { BOAT_DEFAULTS, boatBreakEvenM, boatMakeSeconds, boatPaceOf, noteBoatTrip, waterWorth } from '../../src/services/minebot/utils/boatPlan.js';

describe('when a boat pays', () => {
  it('against a walk round of the same length it takes about 125 m of water at 5.2 m/s', () => {
    expect(boatBreakEvenM(0)).toBeGreaterThan(120);
    expect(boatBreakEvenM(0)).toBeLessThan(130);
    expect(waterWorth(110, 0).use).toBe(false);
    expect(waterWorth(140, 0).use).toBe(true);
    expect(waterWorth(140, 0).other).toBe('land');
  });

  it('with no way round it is the swim it is measured against: about 86 m at a swim of 3.5 m/s, 48 m at 2.8', () => {
    expect(boatBreakEvenM(null)).toBeGreaterThan(84);
    expect(boatBreakEvenM(null)).toBeLessThan(88);
    expect(boatBreakEvenM(null, { vSwim: 2.8 })).toBeGreaterThan(47);
    expect(boatBreakEvenM(null, { vSwim: 2.8 })).toBeLessThan(50);
    expect(waterWorth(70, null).use).toBe(false);
    expect(waterWorth(100, null).use).toBe(true);
    expect(waterWorth(100, null).other).toBe('swim');
  });

  it('a long way round makes a shorter water worth a boat, down to the limit the swim sets', () => {
    expect(boatBreakEvenM(200)).toBeLessThan(boatBreakEvenM(0));
    expect(boatBreakEvenM(2000)).toBeCloseTo(boatBreakEvenM(null), 5);
    expect(waterWorth(120, 300).use).toBe(true);
    expect(waterWorth(120, 0).use).toBe(false);
    expect(waterWorth(60, 300).use).toBe(false);
  });

  it('a boat that has to be made first, or a slower one, wants more water; a faster one less', () => {
    expect(boatBreakEvenM(null, { makeSec: 20 })).toBeGreaterThan(boatBreakEvenM(null) + 200);
    expect(boatBreakEvenM(null, { vBoat: 8 })).toBeLessThan(boatBreakEvenM(null));
    expect(boatBreakEvenM(null, { vBoat: 3.4 })).toBe(Infinity); // not faster than the swim
  });

  it('counts on a boat from what the body has', () => {
    expect(boatMakeSeconds({ held: true, floating: false, wood: 'none' })).toBe(0);
    expect(boatMakeSeconds({ held: false, floating: true, wood: 'none' })).toBe(1);
    expect(boatMakeSeconds({ held: false, floating: false, wood: 'enough' })).toBe(4);
    expect(boatMakeSeconds({ held: false, floating: false, wood: 'some' })).toBe(Infinity);
    expect(boatMakeSeconds({ held: false, floating: false, wood: 'none' })).toBe(Infinity);
  });
});

describe('the rowed pace is learned', () => {
  it('starts at the trial\'s 5.2 and moves toward what a body rows, a leg at a time', () => {
    const bot = {};
    expect(boatPaceOf(bot)).toBe(BOAT_DEFAULTS.vBoat);
    const after = noteBoatTrip(bot, 100, 12.5); // 8 m/s
    expect(after).toBeGreaterThan(5.2);
    expect(after).toBeLessThan(8);
    for (let i = 0; i < 40; i++) noteBoatTrip(bot, 100, 12.5);
    expect(boatPaceOf(bot)).toBeGreaterThan(7.5);
    expect(boatPaceOf({})).toBe(5.2);
  });

  it('leaves out a leg too short to say anything, one that took no time, and a boat that was stuck', () => {
    const bot = {};
    noteBoatTrip(bot, 20, 5);
    noteBoatTrip(bot, 100, 2);
    noteBoatTrip(bot, 100, 90);
    noteBoatTrip(bot, 400, 5);
    expect(boatPaceOf(bot)).toBe(5.2);
  });
});
