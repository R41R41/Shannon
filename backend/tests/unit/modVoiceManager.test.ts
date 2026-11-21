/**
 * mod-voice, through VoiceManager: people at the UI mod start the voice conversation with no Discord call, a call that comes later joins the
 * same room (and leaves it again without ending it while people are at the mod), and without any mod person everything is as it was.
 * The Discord client and connection, the head and the speech-to-text are fakes; the link to the mod is a real TCP connection.
 */
import { EventEmitter } from 'node:events';
import net from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FakeReceiver, fakeSpeech, fakeStt, fakeVoiceClient, scriptedTurn, waitFor } from '../helpers/dcVoiceFakes.js';
import { MOD_TOKEN } from '../helpers/modVoiceFixture.js';
import { ModLinkSim, voicePcm } from '../helpers/modVoiceLinkSim.js';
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
    DISCORD_TO_MINECRAFT_NAMES: {},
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

function fakeAudioPlayer() {
  const player = new EventEmitter() as EventEmitter & { play: () => void; stop: () => boolean };
  player.play = () => undefined;
  player.stop = () => true;
  return player;
}

function connectCall(internals: Internals, manager: Manager, guildId: string, textChannelId: string) {
  const receiver = new FakeReceiver();
  const connection = { receiver, joinConfig: { channelId: 'v1' }, state: { status: 'ready' }, on: vi.fn(), destroy: vi.fn() };
  internals.voiceConnections.set(guildId, connection);
  internals.audioPlayers.set(guildId, fakeAudioPlayer());
  internals.activeVoiceUsers.set(guildId, null);
  manager.setupVoiceReceiver(connection as never, guildId, textChannelId);
  return { receiver, connection };
}

describe('VoiceManager with people at the mod', () => {
  it('starts the conversation when the first person at the mod says HELLO, with no Discord call, and answers them', async () => {
    const { client, requests } = headFor(id => id.startsWith('discord:111:'));
    hoisted.configuredClient.value = client;
    const { manager, internals, port } = await makeManager({ saved: { '111': '201' } });
    const sim = await linkTo(port);
    expect(internals.dcSessions.size).toBe(0);
    sim.hello(RAI, 'Rai1241', 1, true);
    await waitFor(() => internals.dcSessions.has('111'), 2_000, 'the room to start');
    expect(internals.modRooms.get('111')).toMatchObject({ conversationId: 'discord:111:201' });
    expect(internals.modRooms.get('111')!.hasDiscord()).toBe(false);
    expect(internals.modRooms.get('111')!.owns(RAI)).toBe(true);

    await sim.speak(RAI, voicePcm(900, 1), { directed: true, speed: 10 });
    await waitFor(() => requests.length === 1, 3_000, 'the head to be asked');
    expect(requests[0]).toMatchObject({
      conversationId: 'discord:111:201', voiceChannelId: 'mod:111', userMessage: 'こんにちは', directed: true,
      sourceUserId: `mc:${RAI}`, speakerMinecraftName: 'Rai1241', participants: [`mc:${RAI}`],
    });
    await waitFor(() => sim.playbacks().some(p => p.endedAt !== null), 4_000, 'her voice');
    expect(sim.playbacks()[0]!.listeners).toEqual([RAI]);
    expect(sim.playbacks()[0]!.audio.reduce((sum, chunk) => sum + chunk.length, 0)).toBe(200 * 48);
    expect(hoisted.notifyUiMod).toHaveBeenCalledWith({ text: 'こんにちは', discordName: 'Rai1241', mode: 'chat' });
    expect(manager.getActiveSpeakers('111')).toEqual([]);
    expect(hoisted.deliver).not.toHaveBeenCalled(); // the old path is not involved
  });

  it('waits for a mode that is on: a person whose mode is off starts nothing', async () => {
    const { client } = headFor(() => true);
    hoisted.configuredClient.value = client;
    const { internals, port } = await makeManager({ saved: { '111': '201' } });
    const sim = await linkTo(port);
    sim.hello(RAI, 'Rai1241', 0, true);
    await sim.waitFor(() => false, 150, 'nothing').catch(() => undefined);
    expect(internals.dcSessions.size).toBe(0);
    sim.setMode(RAI, 1, true);
    await waitFor(() => internals.dcSessions.has('111'), 2_000, 'the room to start');
    expect(internals.modRooms.get('111')!.owns(RAI)).toBe(true);
  });

  it('takes the conversation the owner set for her live lines when nothing is saved (the first use after a restart), not a guess', async () => {
    const { client } = headFor(() => true);
    hoisted.configuredClient.value = client;
    hoisted.config.minebotLive = { discordChannel: '111:999' };
    const { internals, port } = await makeManager({ saved: {} });
    const sim = await linkTo(port);
    sim.hello(RAI, 'Rai1241', 1, true);
    await waitFor(() => internals.dcSessions.has('111'), 2_000, 'the room to start');
    expect(internals.modRooms.get('111')).toMatchObject({ conversationId: 'discord:111:999' });
  });

  it('gives a person who joined as mc:<uuid> their Discord id once the guild can name them (one person, not two)', async () => {
    const { client: head, requests } = headFor(() => true);
    hoisted.configuredClient.value = head;
    const { internals, port, client } = await makeManager({ saved: { '111': '201' } });
    const sim = await linkTo(port);
    sim.hello(RAI, 'Rai1241', 1, true);
    await waitFor(() => internals.dcSessions.has('111'), 2_000, 'the room to start');
    await sim.speak(RAI, voicePcm(900, 1), { directed: true, speed: 10 });
    await waitFor(() => requests.length === 1, 3_000, 'the head to be asked');
    expect(requests[0]).toMatchObject({ sourceUserId: `mc:${RAI}` });
    // The guild's member list fills in later.
    const member = { id: '900', displayName: 'ライ', user: { id: '900', bot: false, username: 'rai_x' } };
    (client.guilds.cache as Map<string, unknown>).set('111', { id: '111', members: { cache: new Map([['900', member]]) } });
    await sim.speak(RAI, voicePcm(900, 4), { directed: true, speed: 10 });
    await waitFor(() => requests.length === 2, 3_000, 'the second question');
    expect(requests[1]).toMatchObject({ sourceUserId: '900', participants: ['900'] });
  });

  it('tells the person on their own screen when no conversation is bound to the head (and starts nothing)', async () => {
    const { client } = headFor(() => false);
    hoisted.configuredClient.value = client;
    const { internals, port } = await makeManager({ saved: { '111': '201' } });
    const sim = await linkTo(port);
    sim.hello(RAI, 'Rai1241');
    await waitFor(() => sim.heard(RAI).length === 1, 2_000, 'the notice');
    expect(sim.heard(RAI)[0]).toMatchObject({ answered: false, reason: 0x10 });
    expect(sim.heard(RAI)[0]!.text.length).toBeGreaterThan(0);
    expect(internals.dcSessions.size).toBe(0);
  });

  it('says the same when the head is not configured at all', async () => {
    hoisted.configuredClient.value = null;
    const { internals, port } = await makeManager({ saved: { '111': '201' } });
    const sim = await linkTo(port);
    sim.hello(RAI, 'Rai1241');
    await waitFor(() => sim.heard(RAI).length === 1, 2_000, 'the notice');
    expect(sim.heard(RAI)[0]!.reason).toBe(0x10);
    expect(internals.dcSessions.size).toBe(0);
  });

  it('puts everybody at the mod in the same room, and the guild can be chosen with a number setting', async () => {
    const { client } = headFor(() => true);
    hoisted.configuredClient.value = client;
    hoisted.config.dcVoice = { ...hoisted.config.dcVoice, modGuild: '222' };
    const { internals, port } = await makeManager({ saved: { '111': '201', '222': '301' } });
    const sim = await linkTo(port);
    sim.hello(RAI, 'Rai1241');
    sim.hello(YUMMY, 'yummy34');
    await waitFor(() => internals.modRooms.get('222')?.owns(YUMMY) === true && internals.modRooms.get('222')?.owns(RAI) === true, 2_000, 'both in room 222');
    expect([...internals.dcSessions.keys()]).toEqual(['222']);
  });

  it('a Discord call that comes later joins the running room; it leaving does not end the room while somebody is at the mod', async () => {
    const { client, requests } = headFor(id => id.startsWith('discord:111:'));
    hoisted.configuredClient.value = client;
    const { manager, internals, port } = await makeManager({ saved: { '111': '201' } });
    const sim = await linkTo(port);
    sim.hello(RAI, 'Rai1241');
    await waitFor(() => internals.dcSessions.has('111'), 2_000, 'the room to start');
    const session = internals.dcSessions.get('111');

    const call = connectCall(internals, manager, '111', '201');
    await waitFor(() => internals.modRooms.get('111')!.hasDiscord(), 2_000, 'the call to be attached');
    expect(internals.dcSessions.get('111')).toBe(session); // the room was not rebuilt
    call.receiver.speak('u9');
    expect(call.receiver.subscriptions.map(s => s.userId)).toEqual(['u9']); // the call is heard as before

    manager.cleanupVoiceConnection('111'); // the call ends
    expect(internals.dcSessions.get('111')).toBe(session); // the room goes on for the person at the mod
    expect(internals.modRooms.get('111')!.hasDiscord()).toBe(false);
    call.receiver.speak('u8');
    expect(call.receiver.subscriptions).toHaveLength(1); // the old receiver is not listened to any more
    await sim.speak(RAI, voicePcm(900, 1), { speed: 10 });
    await waitFor(() => requests.length === 1, 3_000, 'the head to be asked after the call left');
    expect(requests[0]).toMatchObject({ voiceChannelId: 'mod:111' });
  });

  it('a call with nobody at the mod is rebuilt and ended as always', async () => {
    const { client } = headFor(id => id.startsWith('discord:111:'));
    hoisted.configuredClient.value = client;
    const { manager, internals } = await makeManager();
    connectCall(internals, manager, '111', '201');
    await waitFor(() => internals.dcSessions.has('111'), 2_000, 'the session');
    const first = internals.dcSessions.get('111');
    connectCall(internals, manager, '111', '201'); // a re-created connection
    await waitFor(() => internals.dcSessions.get('111') !== first && internals.dcSessions.has('111'), 2_000, 'a new session');
    manager.cleanupVoiceConnection('111');
    expect(internals.dcSessions.has('111')).toBe(false);
    expect(internals.modRooms.has('111')).toBe(false);
  });

  it('a person at the mod who leaves (BYE) takes their place back, and a Discord-only room is not held by anyone at the mod', async () => {
    const { client } = headFor(() => true);
    hoisted.configuredClient.value = client;
    const { manager, internals, port } = await makeManager({ saved: { '111': '201' } });
    const sim = await linkTo(port);
    sim.hello(RAI, 'Rai1241');
    await waitFor(() => internals.dcSessions.has('111'), 2_000, 'the room');
    connectCall(internals, manager, '111', '201');
    await waitFor(() => internals.modRooms.get('111')!.hasDiscord(), 2_000, 'the call');
    sim.bye(RAI);
    await waitFor(() => !internals.modRooms.get('111')!.hasModPeople(), 3_000, 'the person to be gone');
    manager.cleanupVoiceConnection('111'); // no one at the mod now: this ends the room
    expect(internals.dcSessions.has('111')).toBe(false);
  });

  it('is off while the parent switch is off, and a busy port does not break anything', async () => {
    hoisted.config.dcVoice = { ...hoisted.config.dcVoice, enabled: false };
    ({ VoiceManager: VoiceManagerClass } = await import('../../src/services/discord/voice/VoiceManager.js'));
    const client = { users: { cache: new Map() }, guilds: { cache: new Map() }, channels: { cache: new Map() } };
    const off = new VoiceManagerClass(client as never, { getUserNickname: () => 'x', shouldSkipGuild: () => false, getRecentMessages: async () => [] } as never);
    expect(await off.startModVoice({ port: 0 })).toBeNull();

    hoisted.config.dcVoice = { ...hoisted.config.dcVoice, enabled: true };
    const busy = net.createServer();
    await new Promise<void>(resolve => busy.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>(resolve => busy.close(() => resolve())));
    const taken = (busy.address() as net.AddressInfo).port;
    const on = new VoiceManagerClass(client as never, { getUserNickname: () => 'x', shouldSkipGuild: () => false, getRecentMessages: async () => [] } as never);
    expect(await on.startModVoice({ port: taken })).toBeNull();
  });
});
