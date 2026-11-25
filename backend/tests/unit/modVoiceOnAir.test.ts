/**
 * The owner's 「収録中」 button at the mod, through VoiceManager: the owner's CTRL 0x20 / 0x21 / 0x22 reaches the head (`voiceOnAir`) and the owner
 * alone is answered with the minutes left (ON_AIR 0x8A); a guest is told by a notice and nothing is asked, and "ask" from a guest is not answered.
 */
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FakeReceiver, fakeSpeech, fakeStt, fakeVoiceClient, scriptedTurn, sleep, waitFor } from '../helpers/dcVoiceFakes.js';
import { MOD_TOKEN } from '../helpers/modVoiceFixture.js';
import { ModLinkSim } from '../helpers/modVoiceLinkSim.js';
import { CtrlOp, HeardReason } from '../../src/services/discord/voice/modVoiceProtocol.js';
import { ShannonLifecycle, type LifecycleHeadBody, type LifecycleHeadReply, type LifecyclePhase } from '../../src/services/integration/shannonLifecycle.js';
import type { VoiceTurnRequest } from '../../src/services/integration/shannonCoreVoiceClient.js';

const hoisted = vi.hoisted(() => ({
  notifyUiMod: vi.fn(),
  config: {
    dcVoice: { enabled: true, openMic: true, mouth: false, backchannel: false, modPort: 8093, modGuild: '', modMaxTalkers: 4, modVoicedSecPerMin: 40 } as Record<string, unknown>,
    shannonCoreBridge: { bindingsJson: JSON.stringify([{ platform: 'discord', conversationIdPrefix: 'discord:111:', ownerUserId: '7' }]) } as Record<string, unknown>,
    groq: {},
    minebotLive: { discordChannel: '' } as Record<string, unknown>,
  },
  deliver: vi.fn(),
  configuredClient: { value: null as unknown },
}));

vi.mock('../../src/config/env.js', () => ({ config: hoisted.config }));
vi.mock('../../src/services/minebot/integration/uiModVoice.js', () => ({ notifyUiModVoiceTranscript: hoisted.notifyUiMod }));
vi.mock('../../src/services/minebot/config/MinebotConfig.js', () => ({
  CONFIG: {
    UI_MOD_BASE_URL: '',
    DISCORD_TO_MINECRAFT_NAMES: { 'ライ': 'Rai1241' },
    resolveDiscordNames: (name: string) => (name === 'Rai1241' ? ['ライ'] : []),
    resolveDisplayName: (name: string) => (name === 'yummy34' ? 'ヤミー' : name),
  },
}));
vi.mock('@discordjs/voice', async importOriginal => ({
  ...(await importOriginal<typeof import('@discordjs/voice')>()),
  joinVoiceChannel: () => undefined,
  createAudioPlayer: () => ({ play: () => undefined, stop: () => true, on: () => undefined, off: () => undefined, once: () => undefined }),
}));
vi.mock('../../src/utils/logger.js', () => {
  const noop = () => undefined;
  const named = { info: noop, warn: noop, error: noop, debug: noop, success: noop };
  return { createLogger: () => named, logger: named };
});
vi.mock('../../src/services/runtime/voiceGateway.js', () => ({ registerVoiceGateway: () => undefined }));
vi.mock('../../src/utils/discord.js', () => ({ getDiscordMemoryZone: async () => 'zone' }));
vi.mock('../../src/services/discord/utils.js', () => ({ sendLongMessage: async () => undefined }));
vi.mock('../../src/services/discord/voiceFiller.js', () => ({ loadFillers: async () => false, generateAllFillers: async () => 0 }));
vi.mock('../../src/services/runtime/llmInboundDispatch.js', () => ({ deliverDiscordMessageToLlm: hoisted.deliver }));
vi.mock('../../src/services/runtime/minebotInboundRegistry.js', () => ({ dispatchMinebotVoiceChat: () => undefined }));
vi.mock('../../src/services/voicepeak/client.js', () => ({ VoicepeakClient: { getInstance: () => ({ synthesize: async () => Buffer.alloc(0) }) } }));
vi.mock('../../src/services/llm/voice/dcVoiceStt.js', () => ({ createDcVoiceStt: () => fakeSttForManager }));
vi.mock('../../src/services/integration/configuredShannonCoreVoiceClient.js', () => ({
  getConfiguredShannonCoreVoiceClient: async () => hoisted.configuredClient.value,
}));

const fakeSttForManager = fakeStt({ 1: 'こんにちは', 4: 'さっきの話だけど' });
const RAI = '11111111-1111-4111-8111-111111111111';
const YUMMY = '22222222-2222-4222-8222-222222222222';

type Manager = import('../../src/services/discord/voice/VoiceManager.js').VoiceManager;
let VoiceManagerClass: typeof import('../../src/services/discord/voice/VoiceManager.js').VoiceManager;

interface RoomLike { hasDiscord(): boolean; owns(uuid: string): boolean; shannonSuppressesOpenMic(): boolean; hearingIds(): string[] }
interface Internals {
  dcSessions: Map<string, unknown>;
  modRooms: Map<string, RoomLike>;
  voiceConnections: Map<string, unknown>;
  audioPlayers: Map<string, unknown>;
  activeVoiceUsers: Map<string, string | null>;
  listSavedVoiceTextChannels: () => Record<string, string>;
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  hoisted.config.dcVoice = { enabled: true, openMic: true, mouth: false, backchannel: false, modPort: 8093, modGuild: '', modMaxTalkers: 4, modVoicedSecPerMin: 40 };
  hoisted.configuredClient.value = null;
  hoisted.notifyUiMod.mockClear();
  hoisted.deliver.mockClear();
});

function headFor(bound: (conversationId: string) => boolean) {
  const head = fakeVoiceClient({
    turn: (async (_request: VoiceTurnRequest) => scriptedTurn({ respond: true, filler: null }, [{ type: 'sentence', index: 0, text: 'やあ。' }, { type: 'done', reply: 'やあ。', threadId: 't', duplicate: false }])) as never,
    speech: fakeSpeech({ ms: () => 200 }).speech,
  });
  return { ...head, isBound: bound };
}

/** A lifecycle whose answers and phase the test drives. */
function drivenLifecycle(reply: LifecycleHeadReply | null = { ok: true, lifecycleId: 'op', state: 'accepted' }) {
  let phase: LifecyclePhase = 'absent';
  const heads: LifecycleHeadBody[] = [];
  const lifecycle = new ShannonLifecycle({
    phase: () => phase,
    head: async (body) => { heads.push(body); return reply; },
    log: () => undefined,
    pollMs: 3_600_000,
    absentMs: 0,
  });
  return { lifecycle, heads, set(value: LifecyclePhase) { phase = value; lifecycle.tick(); } };
}

async function makeManager(lifecycle: ShannonLifecycle, options: { channels?: Map<string, unknown> } = {}) {
  ({ VoiceManager: VoiceManagerClass } = await import('../../src/services/discord/voice/VoiceManager.js'));
  const client = { users: { cache: new Map() }, guilds: { cache: new Map() }, channels: { cache: options.channels ?? new Map() } };
  const manager: Manager = new VoiceManagerClass(client as never, {
    getUserNickname: (user: { id: string }) => `nick-${user.id}`,
    shouldSkipGuild: () => false,
    getRecentMessages: async () => [],
  } as never, { lifecycle });
  const internals = manager as unknown as Internals;
  internals.listSavedVoiceTextChannels = () => ({ '111': '201' });
  vi.spyOn(manager, 'decodeOpusBuffers').mockImplementation((packets: Buffer[]) => Buffer.alloc(packets.length * 3_840, 0));
  const port = await manager.startModVoice({ port: 0, token: () => MOD_TOKEN });
  cleanups.push(() => manager.stopModVoice());
  return { manager, internals, port: port! };
}

async function linkTo(port: number) {
  const sim = await ModLinkSim.connect(port, MOD_TOKEN);
  cleanups.push(() => sim.close());
  return sim;
}

function connectCall(internals: Internals, manager: Manager, guildId: string, textChannelId: string) {
  const receiver = new FakeReceiver();
  const player = new EventEmitter() as EventEmitter & { play: () => void; stop: () => boolean };
  player.play = () => undefined;
  player.stop = () => true;
  const connection = { receiver, joinConfig: { channelId: 'v1' }, state: { status: 'ready' }, on: vi.fn(), destroy: vi.fn() };
  internals.voiceConnections.set(guildId, connection);
  internals.audioPlayers.set(guildId, player);
  internals.activeVoiceUsers.set(guildId, null);
  manager.setupVoiceReceiver(connection as never, guildId, textChannelId);
  return { receiver };
}


function onAirHead(answers: Array<{ status: 'ok'; untilMs: number | null } | { status: 'unavailable'; reason: 'http'; httpStatus: number }>) {
  const asked: Array<unknown> = [];
  const voiceOnAir = vi.fn(async (request: unknown) => { asked.push(request); return answers.shift() ?? { status: 'ok' as const, untilMs: null }; });
  return { head: { ...headFor(() => true), voiceOnAir }, asked };
}

describe("VoiceManager: the owner's on-air button at the mod", () => {
  async function owned() {
    const driven = drivenLifecycle();
    const made = await makeManager(driven.lifecycle);
    const sim = await linkTo(made.port);
    sim.hello(RAI, 'Rai1241', 1, true);
    sim.hello(YUMMY, 'yummy34', 1, true);
    await waitFor(() => made.internals.modRooms.get('111')?.owns(YUMMY) === true, 2_000, 'both to be admitted');
    return { sim };
  }

  it('turns it on for the steps asked, answers the owner with the minutes left, and turns it off', async () => {
    const { head, asked } = onAirHead([{ status: 'ok', untilMs: Date.now() + 180 * 60_000 }, { status: 'ok', untilMs: null }]);
    hoisted.configuredClient.value = head;
    const { sim } = await owned();
    sim.ctrl(RAI, CtrlOp.OnAirStart, 18);
    await waitFor(() => sim.onAir().length === 1, 1_000, 'the answer');
    expect(asked).toEqual([{ minutes: 180 }]);
    expect(sim.onAir()[0]!.uuid).toBe(RAI);
    expect(sim.onAir()[0]!.minutes).toBeGreaterThanOrEqual(179);
    expect(sim.onAir()[0]!.minutes).toBeLessThanOrEqual(180);
    sim.ctrl(RAI, CtrlOp.OnAirStop, 0);
    await waitFor(() => sim.onAir().length === 2, 1_000, 'the answer to off');
    expect(asked[1]).toEqual({ off: true });
    expect(sim.onAir()[1]).toEqual({ uuid: RAI, minutes: 0 });
  });

  it('asks the head to read it, and ignores a step or an argument out of range', async () => {
    const { head, asked } = onAirHead([{ status: 'ok', untilMs: null }]);
    hoisted.configuredClient.value = head;
    const { sim } = await owned();
    sim.ctrl(RAI, CtrlOp.OnAirStart, 0);
    sim.ctrl(RAI, CtrlOp.OnAirStart, 73);
    sim.ctrl(RAI, CtrlOp.OnAirStop, 1);
    sim.ctrl(RAI, CtrlOp.OnAirAsk, 2);
    await sleep(60);
    expect(asked).toEqual([]);
    sim.ctrl(RAI, CtrlOp.OnAirAsk, 0);
    await waitFor(() => sim.onAir().length === 1, 1_000, 'the answer');
    expect(asked).toEqual([{ read: true }]);
  });

  it("tells a guest it is the owner's, asks nothing of the head, and answers a guest's ask with nothing at all", async () => {
    const { head, asked } = onAirHead([]);
    hoisted.configuredClient.value = head;
    const { sim } = await owned();
    sim.ctrl(YUMMY, CtrlOp.OnAirStart, 18);
    await waitFor(() => sim.heard(YUMMY).length === 1, 1_000, 'the refusal');
    expect(sim.heard(YUMMY)[0]).toMatchObject({ answered: false, reason: HeardReason.Notice, text: '収録中の入り切りは、持ち主だけができます。' });
    sim.ctrl(YUMMY, CtrlOp.OnAirAsk, 0);
    sim.ctrl(YUMMY, CtrlOp.OnAirStop, 0);
    await waitFor(() => sim.heard(YUMMY).length === 2, 1_000, 'the second refusal');
    await sleep(60);
    expect(sim.heard(YUMMY)).toHaveLength(2);
    expect(asked).toEqual([]);
    expect(sim.onAir()).toEqual([]);
  });

  it('tells the owner a notice when the head cannot be reached, and answers nothing else', async () => {
    const { head } = onAirHead([{ status: 'unavailable', reason: 'http', httpStatus: 404 }]);
    hoisted.configuredClient.value = head;
    const { sim } = await owned();
    sim.ctrl(RAI, CtrlOp.OnAirStart, 18);
    await waitFor(() => sim.heard(RAI).length === 1, 1_000, 'the notice');
    expect(sim.heard(RAI)[0]).toMatchObject({ reason: HeardReason.Notice, text: '収録中の入り切りが頭に届きませんでした。いまの状態はそのままです。' });
    expect(sim.onAir()).toEqual([]);
  });
});
