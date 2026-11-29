/**
 * Her body going into / out of the game, through VoiceManager: the owner's CTRL at the mod (and nobody else's) reaches the head, the person
 * is told how it goes on their own screen (HEARD 0x11 on the way, 0x12 at the end); the `/minecraft_body` command answers the owner privately;
 * and while she is in the game and people at the mod hold the conversation, the call's open microphones are not listened to (push-to-talk and
 * the mod are), the call's people are told once in text, and everything comes back when she leaves.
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
  logged: [] as string[],
  table: { 'ライ': 'Rai1241' } as Record<string, string>,
}));

vi.mock('../../src/config/env.js', () => ({ config: hoisted.config }));
vi.mock('../../src/services/minebot/integration/uiModVoice.js', () => ({ notifyUiModVoiceTranscript: hoisted.notifyUiMod }));
vi.mock('../../src/services/minebot/config/MinebotConfig.js', () => ({
  CONFIG: {
    UI_MOD_BASE_URL: '',
    DISCORD_TO_MINECRAFT_NAMES: hoisted.table,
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
  const named = { info: (line: string) => { hoisted.logged.push(String(line)); }, warn: noop, error: noop, debug: noop, success: noop };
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
  hoisted.logged.length = 0;
  delete hoisted.table['ヤミー'];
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

describe('VoiceManager: the owner at the mod asks her body to go in or out', () => {
  it('sends the owner\'s join to the head as the mod, tells them it is on its way and at the end, and tells a guest only that it is the owner\'s', async () => {
    hoisted.configuredClient.value = headFor(() => true);
    const driven = drivenLifecycle();
    const { internals, port } = await makeManager(driven.lifecycle);
    const sim = await linkTo(port);
    sim.hello(RAI, 'Rai1241', 1, true);
    sim.hello(YUMMY, 'yummy34', 1, true);
    await waitFor(() => internals.modRooms.get('111')?.owns(YUMMY) === true, 2_000, 'both to be admitted');

    sim.ctrl(YUMMY, CtrlOp.Login, 0); // a guest
    await waitFor(() => sim.heard(YUMMY).length === 1, 1_000, 'the refusal');
    expect(sim.heard(YUMMY)[0]).toMatchObject({ answered: false, reason: HeardReason.LifecycleDone, text: '入る・出るは、名簿にある人だけです' });
    expect(driven.heads).toHaveLength(0);

    sim.ctrl(RAI, CtrlOp.Login, 1); // not an arg this body knows
    await sleep(40);
    expect(driven.heads).toHaveLength(0);

    sim.ctrl(RAI, CtrlOp.Login, 0);
    await waitFor(() => sim.heard(RAI).length === 1, 1_000, 'the first line');
    expect(driven.heads).toEqual([{ action: 'login', via: 'mod', actor: 'Rai1241', requestId: RAI }]);
    expect(sim.heard(RAI)[0]).toMatchObject({ answered: false, reason: HeardReason.LifecycleProgress, text: '入ります。少し待ってください' });

    sim.ctrl(RAI, CtrlOp.Login, 0); // pressed twice: told it is on its way, nothing more is sent
    await waitFor(() => sim.heard(RAI).length === 2, 1_000, 'the second line');
    expect(sim.heard(RAI)[1]).toMatchObject({ reason: HeardReason.LifecycleProgress, text: '入っている途中です' });
    expect(driven.heads).toHaveLength(1);

    sim.ctrl(RAI, CtrlOp.Logout, 0); // the other way while she is on her way in
    await waitFor(() => sim.heard(RAI).length === 3, 1_000, 'the refusal of the leave');
    expect(sim.heard(RAI)[2]).toMatchObject({ reason: HeardReason.LifecycleDone, text: 'いまは出られません（入っている途中です）' });

    driven.set('joined');
    await waitFor(() => sim.heard(RAI).length === 4, 1_000, 'the end');
    // One wait for one person: the second press added none, so the end is told once (before, twice).
    await sleep(60);
    expect(sim.heard(RAI).slice(3).map(line => [line.reason, line.text])).toEqual([[HeardReason.LifecycleDone, '入りました']]);
  });

  it('lets a companion the table holds log her in and out, writes down who asked what, and leaves everything else to the owner', async () => {
    hoisted.table['ヤミー'] = 'yummy34';
    hoisted.configuredClient.value = headFor(() => true);
    const driven = drivenLifecycle();
    const { internals, port } = await makeManager(driven.lifecycle);
    const sim = await linkTo(port);
    sim.hello(RAI, 'Rai1241', 1, true);
    sim.hello(YUMMY, 'Yummy34', 1, true); // the table's name, in another case
    await waitFor(() => internals.modRooms.get('111')?.owns(YUMMY) === true, 2_000, 'both to be admitted');

    sim.ctrl(YUMMY, CtrlOp.Login, 0);
    await waitFor(() => sim.heard(YUMMY).length === 1, 1_000, 'the first line');
    expect(driven.heads).toEqual([{ action: 'login', via: 'mod', actor: 'Yummy34', requestId: YUMMY }]);
    expect(sim.heard(YUMMY)[0]).toMatchObject({ reason: HeardReason.LifecycleProgress, text: '入ります。少し待ってください' });
    expect(hoisted.logged.some(line => line.includes('request login via=mod name=Yummy34 role=companion result=allowed'))).toBe(true);

    // How she speaks is still the owner's: the companion is refused and the choice does not change.
    sim.ctrl(YUMMY, CtrlOp.SpeechMode, 2);
    await waitFor(() => sim.heard(YUMMY).some(line => line.reason === HeardReason.Notice && line.text === '話し方の切り替えは持ち主だけです'), 1_000, 'the speech refusal');
    expect((await import('../../src/services/common/speechMode.js')).getSpeechState().get().mode).toBe('chatty');

    driven.set('joined');
    sim.ctrl(YUMMY, CtrlOp.Logout, 0);
    await waitFor(() => driven.heads.length === 2, 1_000, 'the leave to reach the head');
    expect(driven.heads[1]).toEqual({ action: 'logout', via: 'mod', actor: 'Yummy34', requestId: YUMMY });
    expect(hoisted.logged.some(line => line.includes('request logout via=mod name=Yummy34 role=companion result=allowed'))).toBe(true);
  });

  it('writes down the refusal of a stranger with the name, and sends nothing to the head', async () => {
    hoisted.table['ヤミー'] = 'yummy34';
    hoisted.configuredClient.value = headFor(() => true);
    const driven = drivenLifecycle();
    const { internals, port } = await makeManager(driven.lifecycle);
    const sim = await linkTo(port);
    const STRANGER = '33333333-3333-4333-8333-333333333333';
    sim.hello(STRANGER, 'someone_else', 1, true);
    await waitFor(() => internals.modRooms.get('111')?.owns(STRANGER) === true, 2_000, 'admitted');
    sim.ctrl(STRANGER, CtrlOp.Logout, 0);
    await waitFor(() => sim.heard(STRANGER).length === 1, 1_000, 'the refusal');
    expect(driven.heads).toHaveLength(0);
    expect(hoisted.logged.some(line => line.includes('request logout via=mod name=someone_else result=refused'))).toBe(true);
  });

  it('a companion who presses the same button again and again has one wait: the head is asked once and the end is told once (no refusal is added)', async () => {
    hoisted.table['ヤミー'] = 'yummy34';
    hoisted.configuredClient.value = headFor(() => true);
    const driven = drivenLifecycle();
    const { internals, port } = await makeManager(driven.lifecycle);
    const sim = await linkTo(port);
    sim.hello(YUMMY, 'yummy34', 1, true);
    await waitFor(() => internals.modRooms.get('111')?.owns(YUMMY) === true, 2_000, 'admitted');
    for (let press = 0; press < 4; press++) { sim.ctrl(YUMMY, CtrlOp.Login, 0); await sleep(30); }
    await waitFor(() => sim.heard(YUMMY).length === 4, 1_000, 'a line for each press');
    expect(driven.heads).toHaveLength(1);
    // The head's answer can come after the later presses: the order is not fixed, the lines are (one "accepted", three "under way").
    expect(sim.heard(YUMMY).map(line => line.text).sort()).toEqual(['入っている途中です', '入っている途中です', '入っている途中です', '入ります。少し待ってください'].sort());
    driven.set('joined');
    await waitFor(() => sim.heard(YUMMY).length === 5, 1_000, 'the end');
    await sleep(60);
    expect(sim.heard(YUMMY).filter(line => line.reason === HeardReason.LifecycleDone)).toHaveLength(1);
    // The wait is over: the next press is a new request.
    sim.ctrl(YUMMY, CtrlOp.Logout, 0);
    await waitFor(() => driven.heads.length === 2, 1_000, 'the leave to reach the head');
  });

  it('tells the owner when the head cannot be reached or refuses', async () => {
    hoisted.configuredClient.value = headFor(() => true);
    const driven = drivenLifecycle(null);
    const { internals, port } = await makeManager(driven.lifecycle);
    const sim = await linkTo(port);
    sim.hello(RAI, 'Rai1241', 1, true);
    await waitFor(() => internals.modRooms.get('111')?.owns(RAI) === true, 2_000, 'admitted');
    sim.ctrl(RAI, CtrlOp.Logout, 0);
    await waitFor(() => sim.heard(RAI).length === 1, 1_000, 'the line');
    expect(sim.heard(RAI)[0]).toMatchObject({ reason: HeardReason.LifecycleDone, text: '頭につながりません' });
  });

  it('does not touch how she speaks or her voice (a join is not a speech or stop order)', async () => {
    hoisted.configuredClient.value = headFor(() => true);
    const driven = drivenLifecycle();
    const { internals, port } = await makeManager(driven.lifecycle);
    const sim = await linkTo(port);
    sim.hello(RAI, 'Rai1241', 1, true);
    await waitFor(() => internals.modRooms.get('111')?.owns(RAI) === true, 2_000, 'admitted');
    const speechBefore = sim.speech().length;
    sim.ctrl(RAI, CtrlOp.Login, 0);
    await waitFor(() => sim.heard(RAI).length === 1, 1_000, 'the line');
    expect(sim.speech()).toHaveLength(speechBefore);
  });
});

describe('VoiceManager: /minecraft_body', () => {
  function interaction(userId: string, action: string) {
    return {
      user: { id: userId }, id: 'i1',
      options: { getString: () => action },
      reply: vi.fn(async () => undefined),
      deferReply: vi.fn(async () => undefined),
      editReply: vi.fn(async () => undefined),
      followUp: vi.fn(async () => undefined),
    };
  }

  it('answers anybody but the owner privately and does nothing', async () => {
    const driven = drivenLifecycle();
    const { manager } = await makeManager(driven.lifecycle);
    const guest = interaction('99', 'login');
    await manager.handleMinecraftBody(guest as never);
    expect(guest.reply).toHaveBeenCalledWith({ content: '入る・出るは持ち主だけです', ephemeral: true });
    expect(guest.deferReply).not.toHaveBeenCalled();
    expect(driven.heads).toHaveLength(0);
  });

  it('answers the owner with the first line as the reply and the later lines as follow-ups, all private', async () => {
    const driven = drivenLifecycle();
    const { manager } = await makeManager(driven.lifecycle);
    const owner = interaction('7', 'login');
    await manager.handleMinecraftBody(owner as never);
    expect(owner.deferReply).toHaveBeenCalledWith({ ephemeral: true });
    expect(driven.heads).toEqual([{ action: 'login', via: 'discord_slash', actor: '7', requestId: 'i1' }]);
    expect(owner.editReply).toHaveBeenCalledWith({ content: '入ります。少し待ってください' });
    driven.set('joined');
    expect(owner.followUp).toHaveBeenCalledWith({ content: '入りました', ephemeral: true });
  });

  it('says so in the reply when the head cannot be reached', async () => {
    const driven = drivenLifecycle(null);
    const { manager } = await makeManager(driven.lifecycle);
    const owner = interaction('7', 'logout');
    await manager.handleMinecraftBody(owner as never);
    expect(owner.editReply).toHaveBeenCalledWith({ content: '頭につながりません' });
  });
});

describe('VoiceManager: the call while she is in the game', () => {
  function textChannel() {
    const send = vi.fn(async () => undefined);
    return { send, isTextBased: () => true };
  }
  function voiceChannel(ids: string[]) {
    return { isTextBased: () => false, members: new Map(ids.map(id => [id, { id, user: { bot: false }, voice: {} }])) };
  }

  async function withCall(options: { voiceOffAfterwards?: boolean; humans?: string[] } = {}) {
    hoisted.configuredClient.value = headFor(() => true);
    const driven = drivenLifecycle();
    const text = textChannel();
    const channels = new Map<string, unknown>([['201', text], ['v1', voiceChannel(options.humans ?? ['u9'])]]);
    const { manager, internals, port } = await makeManager(driven.lifecycle, { channels });
    const sim = await linkTo(port);
    sim.hello(RAI, 'Rai1241', 1, true);
    await waitFor(() => internals.modRooms.get('111')?.owns(RAI) === true, 2_000, 'the room');
    const call = connectCall(internals, manager, '111', '201');
    await waitFor(() => internals.modRooms.get('111')!.hasDiscord(), 2_000, 'the call');
    if (options.voiceOffAfterwards) {
      sim.setMode(RAI, 0, true); // still at the mod, but the voice is off
      await sleep(40);
    }
    return { driven, text, internals, call, sim, manager };
  }

  it('keeps listening to the call\'s open microphones and push-to-talk while she is in the game, and still sends her voice to people at the mod through the mod alone', async () => {
    const { driven, internals, call } = await withCall();
    call.receiver.speak('u9');
    expect(call.receiver.subscriptions.map(s => s.userId)).toEqual(['u9']); // before: heard as always
    call.receiver.quiet('u9');

    driven.set('joined');
    expect(internals.modRooms.get('111')!.shannonSuppressesOpenMic()).toBe(true); // the voice out still goes by the mod only
    call.receiver.speak('u8');
    expect(call.receiver.subscriptions.map(s => s.userId)).toEqual(['u9', 'u8']); // an open microphone: still listened to

    internals.activeVoiceUsers.set('111', 'u7'); // push-to-talk
    call.receiver.speak('u7');
    expect(call.receiver.subscriptions.map(s => s.userId)).toEqual(['u9', 'u8', 'u7']);

    driven.set('absent'); // out of the game: the flag is down at once (absentMs 0 here)
    expect(internals.modRooms.get('111')!.shannonSuppressesOpenMic()).toBe(false);
    call.receiver.speak('u6');
    expect(call.receiver.subscriptions.map(s => s.userId)).toEqual(['u9', 'u8', 'u7', 'u6']);
  });

  it('does not let go of what the call was saying, nor post a notice to the call, when she goes into the game', async () => {
    const { driven, internals, call, text } = await withCall();
    internals.activeVoiceUsers.set('111', 'u7');
    call.receiver.speak('u9');
    call.receiver.speak('u7');
    driven.set('joined');
    expect(call.receiver.stream('u9').destroyed).toBe(false);
    expect(call.receiver.stream('u7').destroyed).toBe(false);
    await sleep(20);
    expect(text.send).not.toHaveBeenCalled();
  });

  it('keeps listening to the call, and says nothing, when the person at the mod has the voice off', async () => {
    const { driven, internals, call, text } = await withCall({ voiceOffAfterwards: true });
    driven.set('joined');
    expect(internals.modRooms.get('111')!.shannonSuppressesOpenMic()).toBe(false);
    call.receiver.speak('u9');
    expect(call.receiver.subscriptions.map(s => s.userId)).toEqual(['u9']);
    await sleep(20);
    expect(text.send).not.toHaveBeenCalled();
  });

  it('does not suppress a room whose call is the only thing there (no room at the mod) when she goes in', async () => {
    hoisted.configuredClient.value = headFor(() => true);
    const driven = drivenLifecycle();
    const text = textChannel();
    const channels = new Map<string, unknown>([['201', text], ['v1', voiceChannel(['u9'])]]);
    const { manager, internals } = await makeManager(driven.lifecycle, { channels });
    const call = connectCall(internals, manager, '111', '201');
    await waitFor(() => internals.modRooms.get('111')?.hasDiscord() === true, 2_000, 'the call');
    driven.set('joined');
    call.receiver.speak('u9');
    expect(call.receiver.subscriptions.map(s => s.userId)).toEqual(['u9']);
    await sleep(20);
    expect(text.send).not.toHaveBeenCalled();
  });

  it('a room made after she went in knows she is in', async () => {
    hoisted.configuredClient.value = headFor(() => true);
    const driven = drivenLifecycle();
    driven.set('joined');
    const { internals, port } = await makeManager(driven.lifecycle);
    const sim = await linkTo(port);
    sim.hello(RAI, 'Rai1241', 1, true);
    await waitFor(() => internals.modRooms.get('111')?.owns(RAI) === true, 2_000, 'the room');
    expect(internals.modRooms.get('111')!.shannonSuppressesOpenMic()).toBe(true);
  });
});
