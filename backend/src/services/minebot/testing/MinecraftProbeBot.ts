import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import mineflayer from 'mineflayer';
import { pathfinder } from 'mineflayer-pathfinder';
import { plugin as collectBlock } from 'mineflayer-collectblock';
import { plugin as projectile } from 'mineflayer-projectile';
import { plugin as pvp } from 'mineflayer-pvp';
import { plugin as toolPlugin } from 'mineflayer-tool';
import { ConstantSkills, InstantSkills, type CustomBot } from '../types.js';
import { Utils } from '../utils/index.js';
import { installPlayerLoadedHandshake } from '../utils/playerLoadedHandshake.js';
import { installRegistryRepairs } from '../utils/registryRepairs.js';
import { installEntitySyncRepair } from '../utils/entitySyncRepair.js';
import { installAirSupplyDefault } from '../utils/airSupplyDefault.js';
import { installUseItemRotation } from '../utils/useItemRotation.js';
import { edgeGuardPlugin } from '../utils/edgeGuard.js';
import { breathingReflexPlugin } from '../utils/breathingReflex.js';
import { exertionMeterPlugin } from '../utils/exertionMeter.js';
import { threatTrackerPlugin } from '../utils/threatTracker.js';
import { toolWearPlugin } from '../utils/toolWear.js';
import { landmarkWatcherPlugin } from '../utils/landmarks.js';
import { placeMemoryPlugin } from '../utils/placeMemory.js';
import { fireballDeflectPlugin } from '../utils/fireballDeflect.js';
import { shieldBlockPlugin } from '../utils/shieldBlock.js';
import { knockBracePlugin } from '../utils/knockBrace.js';
import { floorConfig } from '../utils/floorConfig.js';
import { installFloorReflexes, type FloorBody } from '../utils/floorReflexes.js';
import { digConfirmationPlugin } from '../utils/digConfirmation.js';
import { serverRefusalPlugin } from '../utils/serverRefusals.js';
import { lavaDigGuardPlugin, lavaReflexPlugin } from '../utils/lavaSafety.js';
import { wallReflexPlugin } from '../utils/wallReflex.js';
import { gazeGuardPlugin } from '../utils/gazeGuard.js';
import { entityResetPlugin } from '../utils/entityReset.js';
import { exposureDigGuardPlugin } from '../utils/exposureGuard.js';
import { promptPlacePlugin } from '../utils/promptPlace.js';
import { installCollisionTolerance } from '../utils/collisionTolerance.js';
import { installToolChoice } from '../utils/toolChoice.js';
import { installBotLoopWatch } from '../utils/eventLoopWatch.js';

installCollisionTolerance();
import { installMotionRecorder } from '../utils/motionRecorder.js';
import { installBlackBox } from '../utils/blackbox.js';

/**
 * A real Minecraft account, for a lab server that checks logins (one people join from outside). The tokens are
 * read from `profilesFolder`, where scripts/lab/minecraft-account-login.mjs left them after the owner approved
 * the sign-in.
 */
export interface ProbeAccount { email: string; profilesFolder: string }

export async function createProbeBot(port: number, username = 'ShannonProbe', account?: ProbeAccount): Promise<CustomBot> {
  if (!account && !/^[A-Za-z0-9_]{1,16}$/.test(username)) throw new Error('ISOLATED_USERNAME_INVALID');
  if (!Number.isInteger(port) || port < 1 || port > 65535 || (port >= 25565 && port <= 25569)) {
    throw new Error('Invalid isolated probe port');
  }
  const bot = mineflayer.createBot({ host: '127.0.0.1', port, version: '1.21.11', checkTimeoutInterval: 180000,
    ...(account
      ? { username: account.email, auth: 'microsoft' as const, profilesFolder: account.profilesFolder,
        // A run never waits for the owner to approve a sign-in (it would sit there polling Microsoft).
        onMsaCode: () => { console.error('PROBE_ACCOUNT_SIGN_IN_REQUIRED'); process.exit(78); } }
      : { username, auth: 'offline' as const }) }) as CustomBot;
  installPlayerLoadedHandshake(bot);
  installRegistryRepairs(bot);
  installEntitySyncRepair(bot as never);
  installAirSupplyDefault(bot);
  // As production has it (client.ts): use_item written with the body's look, not rotation 0, 0 (end1108h8).
  installUseItemRotation(bot);
  installMotionRecorder(bot);
  // 2026-10-28: the black box, as production has it (MINEBOT_BLACKBOX_DIR says where a lab writes it).
  installBlackBox(bot);
  // A probe that hangs says where (utils/eventLoopWatch: the main thread's stack, written by a worker while it is stuck).
  if (process.env.MINECRAFT_PROBE_LOOP_WATCH !== 'off') installBotLoopWatch(bot as any);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Spawn timeout')), 30000);
    bot.once('spawn', () => { clearTimeout(timer); resolve(); });
    bot.once('error', error => { clearTimeout(timer); reject(error); });
    bot.once('kicked', reason => { clearTimeout(timer); reject(new Error(String(reason))); });
  });
  bot.loadPlugin(pathfinder);
  bot.loadPlugin(collectBlock);
  bot.loadPlugin(projectile);
  bot.loadPlugin(pvp);
  bot.loadPlugin(toolPlugin);
  installToolChoice(bot);
  bot.loadPlugin(edgeGuardPlugin);
  bot.loadPlugin(breathingReflexPlugin);
  bot.loadPlugin(exertionMeterPlugin);
  bot.loadPlugin(threatTrackerPlugin);
  bot.loadPlugin(toolWearPlugin);
  bot.loadPlugin(landmarkWatcherPlugin);
  bot.loadPlugin(placeMemoryPlugin);
  bot.loadPlugin(digConfirmationPlugin);
  bot.loadPlugin(serverRefusalPlugin);
  bot.loadPlugin(lavaDigGuardPlugin);
  bot.loadPlugin(exposureDigGuardPlugin);
  bot.loadPlugin(promptPlacePlugin);
  bot.loadPlugin(lavaReflexPlugin);
  bot.loadPlugin(wallReflexPlugin);
  bot.loadPlugin(gazeGuardPlugin);
  bot.loadPlugin(entityResetPlugin);
  bot.loadPlugin(fireballDeflectPlugin);
  bot.loadPlugin(shieldBlockPlugin);
  bot.loadPlugin(knockBracePlugin);
  // The lab probe's floor is stated, not inherited from the client's switch (P8 third review): by default it is the production floor of
  // 2026-10-16 alone (retreat, eat, armour; no flee, no budget, no pickup), the baseline the probes' results were measured against.
  // MINECRAFT_PROBE_FLOOR=default loads the floor as the client would read MINEBOT_FCA_REFLEXES / MINEBOT_FCA_REFLEX_OFF from the
  // environment (flee and budget included; the idle pickup and the combat knowledge are the client's own layer and are not loaded here);
  // MINECRAFT_PROBE_FLOOR=off loads none.
  const probeFloor = process.env.MINECRAFT_PROBE_FLOOR ?? 'floor';
  if (probeFloor !== 'off') bot.loadPlugin(target => installFloorReflexes(target as unknown as FloorBody, probeFloor === 'default' ? floorConfig() : floorConfig({ MINEBOT_FCA_REFLEXES: 'floor' })));
  Object.assign(bot, {
    isTest: true, chatMode: false, connectedServerName: 'isolated-progressive-probe',
    attackEntity: null, runFromEntity: null, goal: null, interruptExecution: false,
    executingSkill: false, activeFurnaces: [], instantSkills: new InstantSkills(),
    constantSkills: new ConstantSkills(),
    selfState: { botPosition: null, botHealth: '20/20', botFoodLevel: '20/20',
      botExperienceLevel: 0, botTotalExperience: 0, botExperienceBarProgress: 0,
      botHeldItem: '', lookingAt: null, inventory: [] },
    environmentState: { senderName: '', senderPosition: null, weather: '', time: '',
      biome: '', dimension: null, bossbar: null },
  });
  bot.utils = new Utils(bot);
  const minebot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  for (const kind of ['instant', 'constant'] as const) {
    const directory = path.join(minebot, `${kind}Skills`);
    for (const file of fs.readdirSync(directory).filter(f => f.endsWith('.ts') && !f.endsWith('.test.ts')).sort()) {
      const module = await import(pathToFileURL(path.join(directory, file)).href);
      const skill = new module.default(bot);
      if (kind === 'instant') bot.instantSkills.addSkill(skill);
      else bot.constantSkills.addSkill(skill);
    }
  }
  return bot;
}

export function closeProbeBot(bot: CustomBot): void {
  bot.interruptExecution = true;
  bot.pathfinder?.stop();
  bot.clearControlStates();
  bot.constantSkills.destroy();
  bot.end('isolated progressive trial complete');
}
