/**
 * mod-voice, through VoiceManager: people at the UI mod start the voice conversation with no Discord call, a call that comes later joins the
 * same room (and leaves it again without ending it while people are at the mod), and without any mod person everything is as it was.
 * The Discord client and connection, the head and the speech-to-text are fakes; the link to the mod is a real TCP connection.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FakeReceiver, fakeSpeech, sleep, fakeStt, fakeVoiceClient, scriptedTurn, waitFor } from '../helpers/dcVoiceFakes.js';
import { MOD_TOKEN } from '../helpers/modVoiceFixture.js';
import { ModLinkSim, voicePcm } from '../helpers/modVoiceLinkSim.js';
import { CtrlOp, HeardReason } from '../../src/services/discord/voice/modVoiceProtocol.js';
import { getLiveMonologue, resetLiveMonologueForTests } from '../../src/services/common/liveMonologue.js';
import type { VoiceTurnRequest } from '../../src/services/integration/shannonCoreVoiceClient.js';

const hoisted = vi.hoisted(() => ({
  notifyUiMod: vi.fn(),
  config: {
    dcVoice: { enabled: true, openMic: true, mouth: false, backchannel: false, modPort: 8093, modGuild: '', modMaxTalkers: 4, modVoicedSecPerMin: 40 } as Record<string, unknown>,
    shannonCoreBridge: {},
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

interface Internals {
  dcSessions: Map<string, unknown>;
  modRooms: Map<string, { hasDiscord(): boolean; hasModPeople(): boolean; owns(uuid: string): boolean; conversationId: string }>;
  voiceConnections: Map<string, unknown>;
  audioPlayers: Map<string, unknown>;
  activeVoiceUsers: Map<string, string | null>;
  listSavedVoiceTextChannels: () => Record<string, string>;
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  hoisted.config.dcVoice = { enabled: true, openMic: true, mouth: false, backchannel: false, modPort: 8093, modGuild: '', modMaxTalkers: 4, modVoicedSecPerMin: 40 };
  hoisted.config.minebotLive = { discordChannel: '' };
  hoisted.configuredClient.value = null;
  resetLiveMonologueForTests();
  hoisted.notifyUiMod.mockClear();
  hoisted.deliver.mockClear();
});

/** A head that answers every utterance with one sentence; `bound` says which conversations it serves. */
function headFor(bound: (conversationId: string) => boolean, requests: VoiceTurnRequest[] = []) {
  const head = fakeVoiceClient({
    turn: (async (request: VoiceTurnRequest) => {
      requests.push(request);
      return scriptedTurn({ respond: true, filler: null }, [{ type: 'sentence', index: 0, text: 'やあ。' }, { type: 'done', reply: 'やあ。', threadId: 't', duplicate: false }]);
    }) as never,
    speech: fakeSpeech({ ms: () => 200 }).speech,
  });
  return { client: { ...head, isBound: bound }, requests };
}

async function makeManager(options: { saved?: Record<string, string> } = {}) {
  ({ VoiceManager: VoiceManagerClass } = await import('../../src/services/discord/voice/VoiceManager.js'));
  const client = { users: { cache: new Map() }, guilds: { cache: new Map() }, channels: { cache: new Map() } };
  const manager: Manager = new VoiceManagerClass(client as never, {
    getUserNickname: (user: { id: string }) => `nick-${user.id}`,
    shouldSkipGuild: () => false,
    getRecentMessages: async () => [],
  } as never);
  const internals = manager as unknown as Internals;
  internals.listSavedVoiceTextChannels = () => options.saved ?? {};
  vi.spyOn(manager, 'decodeOpusBuffers').mockImplementation((packets: Buffer[]) => Buffer.alloc(packets.length * 3_840, 0));
  const port = await manager.startModVoice({ port: 0, token: () => MOD_TOKEN });
  cleanups.push(() => manager.stopModVoice());
  return { manager, internals, port: port!, client };
}

async function linkTo(port: number) {
  const sim = await ModLinkSim.connect(port, MOD_TOKEN);
  cleanups.push(() => sim.close());
  return sim;
}



describe('VoiceManager: CTRL from the mod', () => {
  it('lets the owner set the monologue (told once, by a notice), refuses a guest, and says nothing for an unchanged value', async () => {
    const { client } = headFor(() => true);
    hoisted.configuredClient.value = client;
    const { internals, port } = await makeManager({ saved: { '111': '201' } });
    const sim = await linkTo(port);
    sim.hello(RAI, 'Rai1241', 1, true);
    sim.hello(YUMMY, 'yummy34', 1, true);
    await waitFor(() => internals.modRooms.get('111')?.owns(YUMMY) === true, 2_000, 'both to be admitted');

    sim.ctrl(YUMMY, CtrlOp.Monologue, 2);
    await waitFor(() => sim.heard(YUMMY).length === 1, 1_000, 'the refusal');
    expect(sim.heard(YUMMY)[0]).toMatchObject({ answered: false, reason: HeardReason.Notice, text: '独り言の切り替えは持ち主だけです' });
    expect(getLiveMonologue().get()).toBe('voice');

    sim.ctrl(RAI, CtrlOp.Monologue, 0); // the same as now (a mod sends its setting at every connect)
    sim.ctrl(RAI, CtrlOp.Monologue, 2);
    await waitFor(() => sim.heard(RAI).length === 1, 1_000, 'the notice');
    expect(sim.heard(RAI)[0]).toMatchObject({ reason: HeardReason.Notice, text: '独り言：なし（できた時の一言だけ言う）' });
    expect(getLiveMonologue().get()).toBe('off');

    sim.ctrl(YUMMY, CtrlOp.Monologue, 0); // a guest cannot undo it
    sim.ctrl(RAI, CtrlOp.Monologue, 1);
    await waitFor(() => getLiveMonologue().get() === 'text', 1_000, 'the owner');
    expect(sim.heard(RAI).map(h => h.text)).toEqual(['独り言：なし（できた時の一言だけ言う）', '独り言：文字だけ']);
    expect(sim.heard(YUMMY)).toHaveLength(2);
    sim.ctrl(RAI, CtrlOp.Monologue, 9); // not a value
    sim.ctrl(RAI, 77, 0); // not an op
    await sleep(50);
    expect(getLiveMonologue().get()).toBe('text');
  });

  it('STOP from anybody, even a guest, cuts what she is saying (the link is told to flush)', async () => {
    const { client } = headFor(() => true);
    hoisted.configuredClient.value = client;
    const { internals, port } = await makeManager({ saved: { '111': '201' } });
    const sim = await linkTo(port);
    sim.hello(RAI, 'Rai1241', 1, true);
    sim.hello(YUMMY, 'yummy34', 1, true);
    await waitFor(() => internals.modRooms.get('111')?.owns(YUMMY) === true, 2_000, 'both to be admitted');
    await sim.speak(RAI, voicePcm(900, 1), { directed: true, speed: 10 });
    await waitFor(() => (sim.playbacks()[0]?.audio.length ?? 0) > 0, 3_000, 'her voice');
    sim.ctrl(YUMMY, CtrlOp.Stop, 0);
    await waitFor(() => sim.playbacks()[0]!.flushedAt !== null || sim.playbacks()[0]!.endedAt !== null, 2_000, 'the cut');
  });
});
