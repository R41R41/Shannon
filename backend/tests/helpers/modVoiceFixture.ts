/**
 * A whole voice room for the mod-voice tests: the real hub (a TCP port), receiver, fan-out player, room and conversation session, with a
 * scripted head, a fake speech-to-text (it reads the audio's tag) and, when asked, a pretend Discord call (a fake receiver and a fake audio
 * player). The mod server's side is `ModLinkSim`.
 */
import { vi } from 'vitest';
import { DcVoiceGuildSession } from '../../src/services/discord/voice/dcVoiceGuild.js';
import { ModVoiceHub, type ModPerson } from '../../src/services/discord/voice/modVoiceHub.js';
import { DEFAULT_MOD_VOICE_LIMITS, ModVoiceLimits, type ModVoiceLimitConfig } from '../../src/services/discord/voice/modVoiceLimits.js';
import { ModVoiceRoom } from '../../src/services/discord/voice/modVoiceRoom.js';
import { SpeechFillerStore } from '../../src/services/discord/voice/speechFillerStore.js';
import type { PlaybackSession } from '../../src/services/discord/voice/speechPlayer.js';
import { VoicePeople } from '../../src/services/discord/voice/voicePeople.js';
import { VoiceMouth } from '../../src/services/discord/voice/voiceMouthCore.js';
import type { TurnItem } from '../../src/services/discord/voice/turnQueue.js';
import type { VoiceTurnDecision, VoiceTurnRequest } from '../../src/services/integration/shannonCoreVoiceClient.js';
import {
  FakeAudio, FakeReceiver, audioMs, fakeDecode, fakeSpeech, fakeStt, fakeVoiceClient, scriptedTurn, wavMs,
  type ScriptedLine, type SpeechPlan,
} from './dcVoiceFakes.js';
import { ModLinkSim } from './modVoiceLinkSim.js';

export const MOD_TOKEN = 'm'.repeat(32);

export interface Scenario { decision: VoiceTurnDecision; script: ScriptedLine[] }

export const say = (index: number, text: string): ScriptedLine => ({ type: 'sentence', index, text });
export const finished = (reply: string): ScriptedLine => ({ type: 'done', reply, threadId: 't', duplicate: false });
export const respond = (script: ScriptedLine[], filler: VoiceTurnDecision['filler'] = null): Scenario => ({ decision: { respond: true, filler }, script });
export const stayQuiet = (): Scenario => ({ decision: { respond: false, filler: null }, script: [{ type: 'done', reply: '', silent: true, reason: 'table_talk' }] });

export interface ModFixtureOptions {
  scenarios?: Record<string, Scenario>;
  speech?: SpeechPlan;
  /** Texts the fake speech-to-text answers by audio tag. */
  texts?: Record<number, string>;
  /** A pretend Discord call is attached, with these people in it (ids). */
  discord?: { humans: string[]; deaf?: string[] };
  /** Minecraft name -> Discord id, for people who are on Discord too. */
  discordIds?: Record<string, string>;
  /** Minecraft name -> display name. */
  display?: Record<string, string>;
  limits?: Partial<ModVoiceLimitConfig>;
  /** Discord ids that are bots. */
  bots?: string[];
  withMouth?: boolean;
  /** The fan-out sink's own numbers (tests). */
  sink?: { leadMs?: number; prebufferMs?: number; chunkMs?: number; tickMs?: number };
  manualDiscordAudio?: boolean;
  idleCloseMs?: number;
  /** The numbers for talking over her reply (as `config.dcVoice.bargeIn` gives them); left out: the defaults of `BargeInMonitor`. */
  bargeIn?: NonNullable<ConstructorParameters<typeof DcVoiceGuildSession>[0]['bargeIn']>;
}

export async function makeModFixture(options: ModFixtureOptions = {}) {
  const hub = new ModVoiceHub({ port: 0, token: () => MOD_TOKEN, warn: line => logs.push(line) });
  const port = await hub.listen();
  const logs: string[] = [];
  const limits = new ModVoiceLimits({ ...DEFAULT_MOD_VOICE_LIMITS, ...options.limits });
  const people = new VoicePeople({
    discordNamesFor: (name) => (options.discordIds && name in options.discordIds ? [name] : []),
    findDiscordId: (names) => names.map(name => Object.entries(options.discordIds ?? {}).find(([key]) => key.toLowerCase() === name)?.[1]).find(Boolean),
  });
  const idles: number[] = [];
  const room = new ModVoiceRoom({
    hub, limits, people, guildId: 'g1', conversationId: 'discord:g1:t1',
    displayNameOf: (name) => options.display?.[name] ?? name,
    onIdle: () => { idles.push(Date.now()); },
    idleCloseMs: options.idleCloseMs,
    sink: options.sink,
    log: line => logs.push(line),
    warn: line => logs.push(line),
  });
  hub.on('hello', (person: ModPerson) => { room.admit(person); });

  const store = new SpeechFillerStore();
  store.set([{ id: 'un', text: 'うん。', pcm: audioMs(80, 5) }]);
  const mouth = options.withMouth ? new VoiceMouth({ enabled: () => true, pollWaitMs: 25_000 }) : null;
  const { speech } = fakeSpeech(options.speech ?? { ms: () => 150 });
  const requests: VoiceTurnRequest[] = [];
  const turn = vi.fn(async (request: VoiceTurnRequest) => {
    requests.push(request);
    const scenario = options.scenarios?.[request.userMessage];
    if (!scenario) return { status: 'unavailable' as const, reason: 'http' as const, httpStatus: 503 };
    return scriptedTurn(scenario.decision, scenario.script);
  });
  const client = fakeVoiceClient({ turn: turn as never, speech });
  if (mouth) {
    client.mouthPoll.mockImplementation((async (_wait: number, o?: { signal?: AbortSignal }) => new Promise((resolve) => {
      o?.signal?.addEventListener('abort', () => resolve({ status: 'unavailable', reason: 'aborted' }));
    })) as never);
  }
  const posts: string[] = [];
  const unanswered: Array<{ userId: string; text: string; reason: string }> = [];
  const legacy = vi.fn(async (_item: TurnItem) => undefined);
  const stt = fakeStt(options.texts ?? { 1: 'こんにちは', 2: 'ねえ', 3: 'ちょっと', 4: 'さっきの話だけど', 5: 'これはおなじこえ' });
  const bots = new Set(options.bots ?? []);
  const sessions: PlaybackSession[] = [];
  const open = room.player.open.bind(room.player);
  room.player.open = (kind, hooks) => { const playback = open(kind, hooks); sessions.push(playback); return playback; };

  const session = new DcVoiceGuildSession({
    guildId: 'g1',
    textChannelId: 't1',
    voiceChannelId: 'mod:g1',
    currentVoiceChannelId: () => room.voiceChannelId(),
    receiver: room.receiver as never,
    endBehaviorAfterSilence: 1,
    decodeOpus: fakeDecode,
    isBot: userId => bots.has(userId),
    displayName: (userId) => (userId.startsWith('mc:') ? room.modDisplayName(userId) ?? 'Unknown' : `name-${userId}`),
    humanIds: () => room.humanIds(),
    shouldListen: userId => room.isModActive(userId) || room.hasDiscord(),
    player: room.player,
    client: client as never,
    fillers: store,
    stt,
    voicepeakWav: async () => wavMs(80),
    legacy,
    showHeard: ({ name, text }) => { posts.push(`${name}: ${text}`); },
    showUnanswered: (heard, reason) => { unanswered.push({ userId: heard.userId, text: heard.text, reason }); room.unanswered(heard, reason); },
    onTurnState: (userId, state) => room.turnState(userId, state),
    minecraftName: (displayName, userId) => (userId ? room.minecraftNameOf(userId) : undefined),
    mouth,
    backchannel: false,
    ...(options.bargeIn ? { bargeIn: options.bargeIn } : {}),
    isDirected: (userId) => room.modReceiver.isDirected(userId),
    log: line => logs.push(line),
    warn: line => logs.push(line),
    drainMs: 200,
  });
  room.bindSession(session);
  session.start();

  let discordReceiver: FakeReceiver | null = null;
  let discordAudio: FakeAudio | null = null;
  const attachDiscord = (spec: { humans: string[]; deaf?: string[] } = { humans: [] }) => {
    const receiver = new FakeReceiver();
    const audio = new FakeAudio();
    if (!options.manualDiscordAudio) audio.auto(2);
    discordReceiver = receiver;
    discordAudio = audio;
    room.attachDiscord({
      receiver: receiver as never,
      voiceChannelId: 'v1',
      humanIds: () => spec.humans,
      hasLiveEars: (id) => spec.humans.includes(id) && !(spec.deaf ?? []).includes(id),
      leg: {
        play: (resource) => audio.port.play(resource),
        stop: (force) => audio.port.stop(force),
        onStateChange: (listener) => audio.port.onStateChange(listener),
        onError: (listener) => audio.port.onError(listener),
        createResource: (stream) => audio.createResource(stream),
      },
    });
    return { receiver, audio };
  };
  if (options.discord) attachDiscord(options.discord);

  const sims: ModLinkSim[] = [];
  const connect = async (): Promise<ModLinkSim> => {
    const sim = await ModLinkSim.connect(port, MOD_TOKEN);
    sims.push(sim);
    return sim;
  };
  const dispose = async () => {
    for (const sim of sims) sim.close();
    session.dispose();
    room.dispose();
    discordAudio?.dispose();
    await hub.close();
  };

  return {
    hub, room, session, port, connect, dispose, requests, posts, unanswered, logs, legacy, stt, turn, client, mouth, sessions, store,
    attachDiscord,
    get discordReceiver() { return discordReceiver!; },
    get discordAudio() { return discordAudio!; },
    idles,
  };
}

export type ModFixture = Awaited<ReturnType<typeof makeModFixture>>;
