import { describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { scanWeakDeclarations, weakDeclarationsOf } from '../helpers/weakKeyScan.js';

/**
 * A memory that must outlive one action cannot be a WeakMap keyed by the motor port: every skill run makes a new port (createMotorPort), so the next action finds it empty
 * (11/29: the furnaces and tables laid in one action were never taken back by the next; hitRecord, lifeOf, respawnSettle and the dragon's history had the same fault, and
 * tests that handed the code the native body could not see it). This test finds every `new WeakMap` / `new WeakSet` under services/minebot and fails for one that is not
 * in the list below.
 *
 * Adding one: key it by the body with `BodyMap` / `BodySet` (execution/motorHosts.ts). Only when it is kept apart per action, or its key is not a body, or it is a short cache,
 * add one line to ALLOWED with the file, the variable's name and the reason.
 */
const NATIVE = 'every read and write goes through nativeActionHost (bodymap review 11/30)';
const NATIVE_CALLERS = 'only native callers write and read it (client.ts, nativeBody, the reflexes) (bodymap review 11/30)';
const NOT_BODY = 'the key is not a body (a Context, entity, registry, client, state object) (bodymap review 11/30)';
const SAME_ACTION = 'lives inside one action, which passes the same port all the way; a native key would let a reflex and an action block each other (bodymap review 11/30)';
const TTL = 'a short-lived cache: a miss only means the calculation is made again (bodymap review 11/30)';
const OWN = 'the container itself: the port is the key by design, or it is the BodyMap/BodySet storage';

interface Allowed { file: string; name: string; why: string }
const ALLOWED: Allowed[] = [
  { file: 'cognition/ExecutionSupervisor.ts', name: 'budgets', why: NOT_BODY },
  { file: 'cognition/worldFrame.ts', name: 'campKept', why: TTL },
  { file: 'cognition/worldFrame.ts', name: 'biomeCache', why: TTL },
  { file: 'cognition/worldFrame.ts', name: 'tableSeen', why: TTL },
  { file: 'execution/ActionExecution.ts', name: 'executors', why: NATIVE },
  { file: 'execution/ActionExecution.ts', name: 'generations', why: NATIVE },
  { file: 'execution/ActionExecution.ts', name: 'sessionIds', why: NATIVE },
  { file: 'execution/ActionExecution.ts', name: 'active', why: NATIVE },
  { file: 'execution/ActionExecution.ts', name: 'holderSeqs', why: NATIVE },
  { file: 'execution/ActionExecution.ts', name: 'sleepGuards', why: NOT_BODY },
  { file: 'execution/ActionExecution.ts', name: 'sleepClients', why: NOT_BODY },
  { file: 'execution/ActionExecution.ts', name: 'opSinks', why: NATIVE },
  { file: 'execution/ActionExecution.ts', name: 'recentOpRings', why: NATIVE },
  { file: 'execution/ActionExecution.ts', name: 'bedUseCaptures', why: NATIVE },
  { file: 'execution/ActionExecution.ts', name: 'reservations', why: NATIVE },
  { file: 'execution/ActionExecution.ts', name: 'reservationShield', why: NOT_BODY },
  { file: 'execution/ActionExecution.ts', name: 'noteSinks', why: NATIVE },
  { file: 'execution/ActionExecution.ts', name: 'claimedFor', why: NATIVE },
  { file: 'execution/ActionExecution.ts', name: 'reservationTimers', why: NATIVE },
  { file: 'execution/ActionExecution.ts', name: 'rootSettledAt', why: NATIVE },
  { file: 'execution/dropDanger.ts', name: 'left', why: NATIVE },
  { file: 'execution/motorHosts.ts', name: 'motorHosts', why: OWN },
  { file: 'execution/motorHosts.ts', name: 'map', why: OWN },
  { file: 'execution/motorHosts.ts', name: 'set', why: OWN },
  { file: 'execution/shieldActivation.ts', name: 'activations', why: NOT_BODY },
  { file: 'instantSkills/dropItem.ts', name: 'dropsUnderWay', why: NATIVE },
  { file: 'runtime/memoryContext.ts', name: 'bindings', why: NATIVE },
  { file: 'runtime/memoryContext.ts', name: 'revoked', why: NATIVE },
  { file: 'utils/actContext.ts', name: 'contexts', why: NATIVE },
  { file: 'utils/actReport.ts', name: 'reports', why: NATIVE },
  { file: 'utils/airRoute.ts', name: 'cache', why: TTL },
  { file: 'utils/bedBurstDiagnostics.ts', name: 'observers', why: NATIVE_CALLERS },
  { file: 'utils/boatCrossing.ts', name: 'missingUntil', why: NATIVE },
  { file: 'utils/boatPlan.ts', name: 'books', why: NATIVE },
  { file: 'utils/breathingReflex.ts', name: 'trails', why: NATIVE },
  { file: 'utils/breathingReflex.ts', name: 'stalls', why: NATIVE },
  { file: 'utils/breathingReflex.ts', name: 'stallPlaces', why: NATIVE },
  { file: 'utils/combatOwner.ts', name: 'breakInCache', why: TTL },
  { file: 'utils/deathLedger.ts', name: 'ledgers', why: NATIVE },
  { file: 'utils/dragonApproach.ts', name: 'approachCache', why: TTL },
  { file: 'utils/dragonApproach.ts', name: 'awayCache', why: TTL },
  { file: 'utils/dragonBedMod.ts', name: 'modBedHitListeners', why: NATIVE_CALLERS },
  { file: 'utils/dragonBedMod.ts', name: 'missingUntil', why: NATIVE_CALLERS },
  { file: 'utils/dragonOpenings.ts', name: 'kept', why: NATIVE_CALLERS },
  { file: 'utils/dragonState.ts', name: 'fountains', why: TTL },
  { file: 'utils/dragonState.ts', name: 'spikeMemory', why: NATIVE_CALLERS },
  { file: 'utils/eventLoopWatch.ts', name: 'watches', why: NATIVE_CALLERS },
  { file: 'utils/fallClutch.ts', name: 'memoryLives', why: NOT_BODY },
  { file: 'utils/fallClutch.ts', name: 'fallScopes', why: SAME_ACTION },
  { file: 'utils/fallClutch.ts', name: 'noteLives', why: NOT_BODY },
  { file: 'utils/floorReflexes.ts', name: 'spawnerRead', why: TTL },
  { file: 'utils/floorReflexes.ts', name: 'reachingCache', why: TTL },
  { file: 'utils/floorReflexes.ts', name: 'blowClocks', why: NATIVE },
  { file: 'utils/foodPoints.ts', name: 'samples', why: NATIVE_CALLERS },
  { file: 'utils/gotoSafe.ts', name: 'stopMemory', why: NATIVE },
  { file: 'utils/groundSprint.ts', name: 'profiles', why: NOT_BODY },
  { file: 'utils/handHistory.ts', name: 'histories', why: NATIVE },
  { file: 'utils/healthTrail.ts', name: 'trails', why: NATIVE },
  { file: 'utils/holdForDig.ts', name: 'lastSwitches', why: NATIVE },
  { file: 'utils/huntEnderman.ts', name: 'roofHuntAt', why: NATIVE },
  { file: 'utils/huntEndermanCamp.ts', name: 'hiddenUnderRoof', why: NATIVE },
  { file: 'utils/huntEndermanCamp.ts', name: 'sightTrips', why: NATIVE },
  { file: 'utils/huntEndermanCamp.ts', name: 'standCache', why: TTL },
  { file: 'utils/huntEndermanCamp.ts', name: 'roofToReturn', why: NATIVE },
  { file: 'utils/huntEndermanCamp.ts', name: 'observations', why: NATIVE },
  { file: 'utils/huntEndermanCamp.ts', name: 'laidRoofs', why: NATIVE },
  { file: 'utils/huntEndermanCamp.ts', name: 'roofSitesCache', why: TTL },
  { file: 'utils/huntEndermanCamp.ts', name: 'rememberedDrops', why: NATIVE },
  { file: 'utils/huntEndermanDenFight.ts', name: 'readings', why: NATIVE },
  { file: 'utils/incidents.ts', name: 'incidents', why: NATIVE_CALLERS },
  { file: 'utils/killRecord.ts', name: 'records', why: NATIVE_CALLERS },
  { file: 'utils/linkWatch.ts', name: 'watches', why: NATIVE_CALLERS },
  { file: 'utils/localMap.ts', name: 'memories', why: NATIVE },
  { file: 'utils/localMap.ts', name: 'stateBlocks', why: NOT_BODY },
  { file: 'utils/longRouteGo.ts', name: 'carried', why: NATIVE },
  { file: 'utils/mapMarks.ts', name: 'cache', why: TTL },
  { file: 'utils/mapMarks.ts', name: 'bedsOf', why: NOT_BODY },
  { file: 'utils/mapMarks.ts', name: 'insideCache', why: TTL },
  { file: 'utils/motionRecorder.ts', name: 'corrections', why: NATIVE },
  { file: 'utils/motionRecorder.ts', name: 'traces', why: NATIVE_CALLERS },
  { file: 'utils/nearbyNeeds.ts', name: 'cache', why: NATIVE },
  { file: 'utils/nearbyNeeds.ts', name: 'logCache', why: NOT_BODY },
  { file: 'utils/nearbyResources.ts', name: 'cache', why: TTL },
  { file: 'utils/opLog.ts', name: 'logs', why: NATIVE_CALLERS },
  { file: 'utils/packEvents.ts', name: 'reflexSeq', why: NATIVE_CALLERS },
  { file: 'utils/packEvents.ts', name: 'idSources', why: NATIVE_CALLERS },
  { file: 'utils/primitives/bedReserve.ts', name: 'reservations', why: NATIVE },
  { file: 'utils/primitives/breakSpawner.ts', name: 'broken', why: NATIVE },
  { file: 'utils/primitives/builtGuard.ts', name: 'structure', why: NOT_BODY },
  { file: 'utils/primitives/fight.ts', name: 'stuckAngry', why: NATIVE },
  { file: 'utils/primitives/fight.ts', name: 'missStreaks', why: NATIVE },
  { file: 'utils/primitives/fight.ts', name: 'endermanTallies', why: NATIVE },
  { file: 'utils/primitives/fight.ts', name: 'huntSkips', why: NATIVE },
  { file: 'utils/primitives/fight.ts', name: 'huntRanges', why: NATIVE },
  { file: 'utils/primitives/footing.ts', name: 'active', why: SAME_ACTION },
  { file: 'utils/primitives/go.ts', name: 'walkedCells', why: NATIVE },
  { file: 'utils/primitives/go.ts', name: 'worldWatches', why: NATIVE },
  { file: 'utils/primitives/go.ts', name: 'sprintSwims', why: NATIVE },
  { file: 'utils/primitives/go.ts', name: 'flowFloors', why: NATIVE },
  { file: 'utils/primitives/go.ts', name: 'goTimings', why: NATIVE_CALLERS },
  { file: 'utils/primitives/ownLaid.ts', name: 'lists', why: NATIVE },
  { file: 'utils/primitives/ownLaid.ts', name: 'watching', why: NATIVE },
  { file: 'utils/primitives/stationLedger.ts', name: 'lists', why: NATIVE },
  { file: 'utils/primitives/stationLedger.ts', name: 'watched', why: NATIVE },
  { file: 'utils/primitives/stations.ts', name: 'nextTopUp', why: NATIVE },
  { file: 'utils/primitives/walk.ts', name: 'portalWalks', why: SAME_ACTION },
  { file: 'utils/primitives/waterHoleExit.ts', name: 'watches', why: NATIVE },
  { file: 'utils/primitives/waterHoleExit.ts', name: 'running', why: NATIVE },
  { file: 'utils/rockTravel.ts', name: 'walkMemory', why: 'a 4-second cache keyed by bot.pathfinder (a new Proxy on every read through a port): a miss only means the estimate is made again; a native key would give a 4-second-old answer after a dig or a place, so it is left as it is (bodymap review 12)' },
  { file: 'utils/selfDropped.ts', name: 'records', why: NATIVE },
  { file: 'utils/shootDiagnostics.ts', name: 'observers', why: NATIVE },
  { file: 'utils/spawnerBreak.ts', name: 'nearCache', why: TTL },
  { file: 'utils/stairLine.ts', name: 'trails', why: NATIVE },
  { file: 'utils/threatExposure.ts', name: 'cache', why: NOT_BODY },
  { file: 'utils/threatReach.ts', name: 'cache', why: NOT_BODY },
  { file: 'utils/toolStock.ts', name: 'recipeCache', why: NOT_BODY },
  { file: 'utils/trailRecorder.ts', name: 'installed', why: NATIVE_CALLERS },
  { file: 'utils/treeSearch.ts', name: 'cached', why: TTL },
  { file: 'utils/unreachableTargets.ts', name: 'unreachable', why: NATIVE },
  { file: 'utils/useItemRotation.ts', name: 'installed', why: NOT_BODY },
  { file: 'utils/utilitiesScan.ts', name: 'cache', why: NATIVE_CALLERS },
];

const REMEDY = '体を鍵にするなら BodyMap（execution/motorHosts.ts）を使う。動作ごとに分ける物や体でない鍵なら、理由を書いて ALLOWED の一覧に足す。';
const root = fileURLToPath(new URL('../../src/services/minebot', import.meta.url));

describe('a memory keyed by the body must outlive one action', () => {
  it('every WeakMap and WeakSet of the body\'s source is a BodyMap or is on the list', () => {
    const { found, lost } = scanWeakDeclarations(root);
    expect(lost, `the scan lost a declaration in: ${lost.join(', ')}`).toEqual([]);
    expect(found.length).toBeGreaterThan(50);
    const allowed = new Set(ALLOWED.map(entry => `${entry.file}|${entry.name}`));
    const loose = found.filter(entry => !allowed.has(`${entry.file}|${entry.name}`))
      .map(entry => `${entry.file}:${entry.line} ${entry.name} (${entry.kind})`);
    expect(loose, `WeakMap/WeakSet が許可の一覧に無い: ${loose.join(' / ')}。${REMEDY}`).toEqual([]);
  });

  it('every entry of the list is still declared in the source (a row left behind after its WeakMap became a BodyMap, or went, is cleaned out)', () => {
    const { found } = scanWeakDeclarations(root);
    const declared = new Set(found.map(entry => `${entry.file}|${entry.name}`));
    const stale = ALLOWED.filter(entry => !declared.has(`${entry.file}|${entry.name}`)).map(entry => `${entry.file} ${entry.name}`);
    expect(stale, `一覧にあるが宣言がもう無い行（消す）: ${stale.join(' / ')}`).toEqual([]);
  });

  it('no two declarations share a file and a name (a second one under an allowed name would pass the list unseen)', () => {
    const { found } = scanWeakDeclarations(root);
    const seen = new Map<string, number>();
    for (const entry of found) seen.set(`${entry.file} ${entry.name}`, (seen.get(`${entry.file} ${entry.name}`) ?? 0) + 1);
    const twice = [...seen].filter(([, count]) => count > 1).map(([name]) => name);
    expect(twice, `同じファイルに同じ名前の宣言が 2 つ: ${twice.join(' / ')}。名前を分けて一覧に足す`).toEqual([]);
  });

  it('every entry of the list has a reason, once', () => {
    for (const entry of ALLOWED) expect(entry.why.length, `${entry.file} ${entry.name}`).toBeGreaterThan(10);
    const keys = ALLOWED.map(entry => `${entry.file}|${entry.name}`);
    expect(new Set(keys).size).toBe(keys.length);
  });
});

describe('the scan finds what it must, and nothing in comments or strings', () => {
  const names = (source: string) => weakDeclarationsOf('x.ts', source).map(entry => `${entry.name}:${entry.kind}`);

  it('finds plain, typed, multi-line and class-field declarations, whatever the type arguments are', () => {
    expect(names('const a = new WeakMap<object, number>();')).toEqual(['a:WeakMap']);
    expect(names('export const b: WeakSet<object> = new WeakSet();')).toEqual(['b:WeakSet']);
    expect(names('const c = new WeakMap<\n  object,\n  Map<string, (op: Op) => void>\n>();')).toEqual(['c:WeakMap']);
    expect(names('const d: WeakMap<object, (x: number) => void> = new WeakMap();')).toEqual(['d:WeakMap']);
    expect(names('class K {\n  private readonly e = new WeakMap<object, string>();\n  f = new WeakSet();\n}')).toEqual(['e:WeakMap', 'f:WeakSet']);
    expect(names('interface Op { capability: string }\nconst g = new WeakMap<object, Op>();')).toEqual(['g:WeakMap']);
    expect(names('this.h = new   WeakMap ();')).toEqual(['h:WeakMap']);
    expect(names('foo(new WeakMap());')).toEqual(['(unnamed):WeakMap']);
  });

  it('ignores comments, strings, templates and regular expressions, and still finds one after them', () => {
    expect(names('// const a = new WeakMap();\n/* const b = new WeakSet(); */\nconst s = "new WeakMap()";\nconst t = \'new WeakSet()\';')).toEqual([]);
    expect(names('const t = `a ${x ? \'q\' : `new WeakMap()`} new WeakSet()`;\nconst real = new WeakMap();')).toEqual(['real:WeakMap']);
    expect(names('const r = /[\'"]new WeakMap/u;\nconst real = new WeakSet();')).toEqual(['real:WeakSet']);
    expect(names('const u = \'it\\\'s\'; const v = new WeakMap();')).toEqual(['v:WeakMap']);
    expect(names('/**\n * const a = new WeakMap();\n */\nconst z = new WeakSet(); // new WeakMap()')).toEqual(['z:WeakSet']);
  });
});
