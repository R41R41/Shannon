import { BaseMessage } from '@langchain/core/messages';
import {
  DiscordVoiceEnqueueInput,
  DiscordVoiceFillerInput,
  DiscordVoiceQueueEndInput,
  DiscordVoiceQueueStartInput,
  DiscordVoiceStatusInput,
  DiscordVoiceStreamTextInput,
  MinebotVoiceChatInput,
} from '@shannon/common';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonInteraction,
  ButtonStyle,
  ChatInputCommandInteraction,
  Client,
  GuildMember,
  Message,
  TextChannel,
  User,
  VoiceChannel,
} from 'discord.js';
import {
  AudioPlayer,
  AudioPlayerStatus,
  EndBehaviorType,
  VoiceConnection,
  VoiceConnectionStatus,
  createAudioPlayer,
  createAudioResource,
  entersState,
  getVoiceConnection,
  joinVoiceChannel,
} from '@discordjs/voice';
import { loadOpusCodec } from './opusCodec.js';
// Listening decodes with @discordjs/opus, or opusscript when the native addon is not built for this node / CPU.
const opusCodec = await loadOpusCodec();
if (!opusCodec) {
  console.warn('[VoiceManager] neither @discordjs/opus nor opusscript is available – voice decoding disabled');
} else if (opusCodec.backend !== '@discordjs/opus') {
  console.warn(`[VoiceManager] @discordjs/opus not available – decoding with ${opusCodec.backend}`);
} else {
  console.info('[VoiceManager] opus codec: @discordjs/opus');
}
import { Readable } from 'stream';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'node:url';
import { createLogger } from '../../../utils/logger.js';
const logger = createLogger('Discord:Voice');
import { getDiscordMemoryZone } from '../../../utils/discord.js';
import { loadFillers, generateAllFillers } from '../voiceFiller.js';
import { sendLongMessage } from '../utils.js';
import { deliverDiscordMessageToLlm, type DiscordInboundMessage } from '../../runtime/llmInboundDispatch.js';
import { dispatchMinebotVoiceChat } from '../../runtime/minebotInboundRegistry.js';
import { registerVoiceGateway, type VoiceGateway } from '../../runtime/voiceGateway.js';
import { liveTextTarget } from '../liveSpeechSink.js';
import { config } from '../../../config/env.js';
import { notifyUiModVoiceTranscript } from '../../minebot/integration/uiModVoice.js';
import { CONFIG as MINEBOT_CONFIG } from '../../minebot/config/MinebotConfig.js';
import { VoicepeakClient } from '../../voicepeak/client.js';
import { getConfiguredShannonCoreVoiceClient } from '../../integration/configuredShannonCoreVoiceClient.js';
import type { ShannonCoreVoiceClient } from '../../integration/shannonCoreVoiceClient.js';
import { VoiceReplyWarmer } from './replyWarmer.js';
import { createDcVoiceStt, type DcVoiceStt } from '../../llm/voice/dcVoiceStt.js';
import { DcVoiceGuildSession, type DcVoiceGuildDeps } from './dcVoiceGuild.js';
import { EventLoopDelayLogger } from './dcVoiceMetrics.js';
import { createDiscordLeg } from './discordSpeechPlayer.js';
import { ModVoiceHub, type ModPerson, type ModVoiceHubOptions } from './modVoiceHub.js';
import { DEFAULT_MOD_VOICE_LIMITS, ModVoiceLimits } from './modVoiceLimits.js';
import { CtrlOp, HeardReason, ON_AIR_MINUTES_PER_STEP } from './modVoiceProtocol.js';
import {
  getSpeechState, speechLabel, speechModeFromArg, speechModeFromName, speechModeToArg, speechRateFromArg, speechRateFromName, speechRateToArg,
  SPEECH_OWNER_ONLY_NOTICE, type SpeechState,
} from '../../common/speechMode.js';
import { ModVoiceRoom, canHearCall, type DiscordAttach } from './modVoiceRoom.js';
import { MOD_ID_PREFIX, VoicePeople } from './voicePeople.js';
import { getShannonLifecycle, LIFECYCLE_TEXT, type LifecycleAction, type LifecycleNotify, type ShannonLifecycle } from '../../integration/shannonLifecycle.js';
import { createGameSubtitle, postGameChatLine } from './gameSubtitle.js';
import { createSpeechRecorder } from './speechRecorder.js';
import { superviseDisconnectOnce } from './voiceReconnect.js';
import { getSpeechFillerStore, NO_FILLERS } from './speechFillerStore.js';
import { playerPlacementOf } from '../../minebot/integration/playerPlacement.js';
import { formatVoiceCastReply, getVoiceTimingStats, isVoiceCastOwner, warmCallVoice } from './voiceCast.js';
import type { TurnItem } from './turnQueue.js';
import { getVoiceMouth } from './voiceMouth.js';

/** The Minecraft name of a speaker whose Discord name is in the body's table; undefined for anybody else (no guessing from the Discord name). */
export function minecraftNameOf(displayName: string, table: Record<string, string> = MINEBOT_CONFIG.DISCORD_TO_MINECRAFT_NAMES): string | undefined {
  const name = displayName.trim();
  const own = (key: string) => (Object.prototype.hasOwnProperty.call(table, key) ? table[key] : undefined);
  return own(name) ?? own(name.toLowerCase());
}

const ON_AIR_TEXT = {
  ownerOnly: '収録中の入り切りは、持ち主だけができます。',
  unavailable: '収録中の入り切りが頭に届きませんでした。いまの状態はそのままです。',
} as const;

/** Whether a name the mod gave is the owner's Minecraft name (the table's name for the owner's Discord name, compared in lower case). */
export function isOwnerMinecraftName(name: string | undefined, ownerDiscordName = 'ライ', table: Record<string, string> = MINEBOT_CONFIG.DISCORD_TO_MINECRAFT_NAMES): boolean {
  const owner = Object.prototype.hasOwnProperty.call(table, ownerDiscordName) ? table[ownerDiscordName] : undefined;
  return owner !== undefined && name !== undefined && name.trim().toLowerCase() === owner.toLowerCase();
}

/**
 * Whether a name the mod gave is one the body already knows by its table (the owner's and the companions': every Minecraft name in
 * DISCORD_TO_MINECRAFT_NAMES), compared in lower case. Somebody else is a stranger. No list of names is kept anywhere else: the people who may
 * take her in and out of the game are the ones the table already holds, and the owner stays the only one for the rest (how she speaks, the
 * recording button, the dragon).
 */
export function isKnownMinecraftName(name: string | undefined, table: Record<string, string> = MINEBOT_CONFIG.DISCORD_TO_MINECRAFT_NAMES): boolean {
  if (name === undefined) return false;
  const wanted = name.trim().toLowerCase();
  return wanted !== '' && Object.values(table).some(known => known.toLowerCase() === wanted);
}

/** What a person the table does not hold is told when they press login or logout (the owner and the people in the table may; the slash command is the owner's alone). */
const UNKNOWN_PERSON_TEXT = '入る・出るは、名簿にある人だけです';
/** A wait this old is not taken for a wait that is still going (the lifecycle ends a request within its own deadline). */
const LIFECYCLE_WAIT_STALE_MS = 3 * 60_000;

/** Said once, on a mod person's own screen, when no voice conversation can be started for them. */
const NO_ROOM_TEXT = '声の会話は今つながっていません（この会話が頭に束ねられていません）。';

export interface VoiceManagerHelpers {
  getUserNickname: (user: User, guildId?: string) => string;
  shouldSkipGuild: (guildId: string | null) => boolean;
  getRecentMessages: (channelId: string, limit?: number) => Promise<BaseMessage[]>;
}

type TextReplyWaiter = {
  resolve: (text: string) => void;
  excludeMicPrefix: boolean;
  timer: NodeJS.Timeout;
};

export class VoiceManager implements VoiceGateway {
  private client: Client;
  private helpers: VoiceManagerHelpers;
  private textReplyWaiters = new Map<string, TextReplyWaiter[]>();

  // ── Voice state ───────────────────────────────────────────────────────
  private voiceConnections: Map<string, VoiceConnection> = new Map();
  private audioPlayers: Map<string, AudioPlayer> = new Map();
  private userAudioBuffers: Map<string, Buffer[]> = new Map();
  private userSpeakingTimers: Map<string, NodeJS.Timeout> = new Map();
  private voiceProcessingLock: Map<string, boolean> = new Map();
  private activeVoiceUsers: Map<string, string | null> = new Map(); // guildId -> userId or null
  private voiceTextChannelIds: Map<string, string> = new Map(); // guildId -> textChannelId
  private voiceQueues: Map<string, {
    buffers: Buffer[];
    done: boolean;
    notify: (() => void) | null;
    channelId: string;
    text: string;
  }> = new Map();
  private voicePttMessages: Map<string, { channelId: string; messageId: string }> = new Map(); // guildId -> PTT message
  private voiceStreamMessages: Map<string, { message: Message; accumulatedText: string }> = new Map(); // guildId -> streaming Discord message
  private voiceModeMap: Map<string, 'chat' | 'minebot'> = new Map(); // guildId -> voice mode
  // dc-voice (SHANNON_DC_VOICE=on): per-guild conversation through the head. Absent => the legacy path below.
  private dcSessions: Map<string, DcVoiceGuildSession> = new Map();
  /** Per guild: the one that asks the head to warm her first reply while a room stands (`replyWarmer.ts`). */
  private replyWarmers: Map<string, VoiceReplyWarmer> = new Map();
  private dcGeneration: Map<string, number> = new Map();
  // mod-voice: people at the UI mod speak and hear through a TCP link, with or without a Discord call. One room per guild (`dcSessions` holds its session).
  private modRooms: Map<string, ModVoiceRoom> = new Map();
  private modRoomStarting: Promise<ModVoiceRoom | null> | null = null;
  private lastTextChannels: Map<string, string> = new Map(); // guildId -> the text channel a head-served call last used
  private modPort: number | null = null;
  private readonly modHubOptions: ModVoiceHubOptions;
  private readonly modHub: ModVoiceHub;
  private readonly modLimits: ModVoiceLimits;
  private legacyReceivers = new WeakSet<object>();

  private static readonly VOICE_TEXT_CHANNELS_PATH = path.resolve(
    fileURLToPath(import.meta.url),
    '../../../../saves/voice_text_channels.json'
  );

  static readonly VOICE_STATUS_LABELS: Record<string, string> = {
    listening: '\u{1F442} 聞き取り中…',
    stt: '\u{1F4DD} 音声認識中…',
    filler_select: '\u{1F3AF} フィラー選択中…',
    llm: '\u{1F9E0} 回答生成中…',
    tts: '\u{1F50A} 音声生成中…',
    speaking: '\u{1F5E3}\uFE0F 再生中…',
    idle: '',
  };

  /** Her body's way into and out of the game (tests give their own). */
  private readonly lifecycleOverride: ShannonLifecycle | null;
  /** Whether her body is in the game now, as the watcher last said. */
  private shannonInGame = false;
  private unwatchLifecycle: (() => void) | null = null;
  /** guildId -> the text channel of the room's conversation (where a notice to the call's people goes). */
  private readonly roomTextChannels = new Map<string, string>();

  constructor(client: Client, helpers: VoiceManagerHelpers, options: { lifecycle?: ShannonLifecycle } = {}) {
    this.client = client;
    this.helpers = helpers;
    this.lifecycleOverride = options.lifecycle ?? null;
    this.modHubOptions = {
      port: config.dcVoice.modPort ?? 8093,
      token: () => process.env.MINEBOT_API_TOKEN ?? '',
      log: (line) => logger.info(line, 'cyan'),
      warn: (line) => logger.warn(line),
    };
    this.modHub = new ModVoiceHub(this.modHubOptions);
    this.modLimits = new ModVoiceLimits({
      ...DEFAULT_MOD_VOICE_LIMITS,
      maxTalkers: config.dcVoice.modMaxTalkers ?? DEFAULT_MOD_VOICE_LIMITS.maxTalkers,
      voicedMsPerMin: (config.dcVoice.modVoicedSecPerMin ?? DEFAULT_MOD_VOICE_LIMITS.voicedMsPerMin / 1000) * 1000,
    });
    this.modHub.on('hello', (person) => this.onModHello(person));
    this.modHub.on('mode', (person) => this.onModMode(person));
    this.modHub.on('ctrl', (person, op, arg) => this.onModCtrl(person, op, arg));
    // A mod server that has just linked is told how she speaks (it keeps it for the people who join afterwards).
    this.modHub.on('link', (connected) => { if (connected) this.sendSpeechTo(null); });
    registerVoiceGateway(this);
  }

  // ── Lifecycle / init ──────────────────────────────────────────────────

  /** Call once after the Discord client is ready to load fillers */
  async onReady(): Promise<void> {
    // The old path's recorded fillers are the old voice: not loaded unless SHANNON_DC_VOICE_FILLER is on (owner 2026-10-21). The head's short sounds are
    // voiced whenever the voice conversation is on: they are what is played before the reply to words said with the talk key held.
    if (config.dcVoice.filler) loadFillers().catch(err => logger.warn(`[Discord] Filler loading failed: ${err}`));
    if (config.dcVoice.enabled) {
      void getConfiguredShannonCoreVoiceClient()
        .then(client => (client ? getSpeechFillerStore().warmUp(client) : undefined))
        .catch(err => logger.warn(`[DcVoice] filler warm-up failed: ${err}`));
    }
    await this.autoRejoinVoice().catch(err =>
      logger.warn(`[Discord Voice] Auto-rejoin failed: ${err}`)
    );
    // The UI mod's voice needs no Discord call: start listening for it (nothing changes while no mod connects).
    await this.startModVoice().catch(err => logger.warn(`[ModVoice] start failed: ${err}`));
  }

  publishStatus(input: DiscordVoiceStatusInput): void {
    void this.updateVoiceStatusDisplay(input.guildId, input.status, input.detail);
  }

  postTranscript(channelId: string, _guildId: string, text: string): void {
    void this.postTranscriptMessage(channelId, text);
  }

  startQueue(input: DiscordVoiceQueueStartInput): void {
    const { guildId, channelId } = input;
    this.voiceStreamMessages.delete(guildId);
    this.voiceQueues.set(guildId, {
      buffers: [],
      done: false,
      notify: null,
      channelId,
      text: '',
    });
    void this.consumeVoiceQueue(guildId);
  }

  enqueueAudio(input: DiscordVoiceEnqueueInput): void {
    const { guildId, audioBuffer } = input;
    const queue = this.voiceQueues.get(guildId);
    if (!queue) return;
    queue.buffers.push(audioBuffer);
    if (queue.notify) {
      queue.notify();
      queue.notify = null;
    }
  }

  endQueue(input: DiscordVoiceQueueEndInput): void {
    const { guildId, channelId, text } = input;
    const queue = this.voiceQueues.get(guildId);
    if (!queue) return;
    queue.done = true;
    queue.text = text;
    queue.channelId = channelId;
    if (queue.notify) {
      queue.notify();
      queue.notify = null;
    }
  }

  streamSentence(input: DiscordVoiceStreamTextInput): void {
    void this.updateStreamText(input);
  }

  playFiller(input: DiscordVoiceFillerInput): void {
    void this.playFillerAudio(input);
  }

  routeToMinebotVoice(input: MinebotVoiceChatInput): void {
    dispatchMinebotVoiceChat(input);
  }

  waitForTextReply(channelId: string, excludeMicPrefix = true): Promise<string> {
    return new Promise((resolve) => {
      let entry: TextReplyWaiter;
      const timer = setTimeout(() => {
        this.removeTextReplyWaiter(channelId, entry);
        resolve('');
      }, 60000);
      entry = { resolve, excludeMicPrefix, timer };
      const waiters = this.textReplyWaiters.get(channelId) ?? [];
      waiters.push(entry);
      this.textReplyWaiters.set(channelId, waiters);
    });
  }

  notifyTextReply(channelId: string, text: string): void {
    const waiters = this.textReplyWaiters.get(channelId);
    if (!waiters?.length) return;
    for (const entry of [...waiters]) {
      if (entry.excludeMicPrefix && text.startsWith('🎤')) continue;
      clearTimeout(entry.timer);
      entry.resolve(text);
      this.removeTextReplyWaiter(channelId, entry);
      return;
    }
  }

  private removeTextReplyWaiter(channelId: string, entry: TextReplyWaiter): void {
    const waiters = this.textReplyWaiters.get(channelId);
    if (!waiters) return;
    const next = waiters.filter((w) => w !== entry);
    if (next.length) this.textReplyWaiters.set(channelId, next);
    else this.textReplyWaiters.delete(channelId);
  }

  private async postTranscriptMessage(channelId: string, text: string): Promise<void> {
    try {
      const textChannel = this.client.channels.cache.get(channelId);
      if (textChannel?.isTextBased() && 'send' in textChannel) {
        await sendLongMessage(textChannel as TextChannel, text);
      }
    } catch (err) {
      logger.warn(`[Discord Voice] Transcript post failed: ${err}`);
    }
  }

  private async updateStreamText(input: DiscordVoiceStreamTextInput): Promise<void> {
    const { guildId, channelId, sentence } = input;
    try {
      const textChannel = this.client.channels.cache.get(channelId);
      if (!textChannel?.isTextBased() || !('send' in textChannel)) return;

      const existing = this.voiceStreamMessages.get(guildId);
      if (existing) {
        existing.accumulatedText += sentence;
        await existing.message.edit(`🔊 シャノン: ${existing.accumulatedText}`);
      } else {
        const msg = await (textChannel as TextChannel).send(`🔊 シャノン: ${sentence}`);
        this.voiceStreamMessages.set(guildId, { message: msg, accumulatedText: sentence });
      }
    } catch (err) {
      logger.warn(`[Discord Voice] Stream text update failed: ${err}`);
    }
  }

  private async playFillerAudio(input: DiscordVoiceFillerInput): Promise<void> {
    const { guildId, audioBuffers } = input;
    try {
      for (const buf of audioBuffers) {
        await this.playAudioInVoiceChannel(guildId, buf);
      }
    } catch (error) {
      logger.error('[Discord Voice] Filler playback error:', error);
    }
  }

  /** Handle voice button interactions (call from interactionCreate handler) */
  setupVoiceInteractions(): {
    handlePtt: (interaction: ButtonInteraction) => Promise<void>;
    handleGenerateResponse: (interaction: ButtonInteraction) => Promise<void>;
  } {
    return {
      handlePtt: (interaction: ButtonInteraction) => this.handleVoicePttButton(interaction),
      handleGenerateResponse: (interaction: ButtonInteraction) => this.handleVoiceGenerateResponse(interaction),
    };
  }

  // ── Slash command handlers ────────────────────────────────────────────

  async handleVoiceJoin(interaction: ChatInputCommandInteraction): Promise<void> {
    const member = interaction.member as GuildMember;
    const voiceChannel = member.voice.channel;

    if (!voiceChannel) {
      await interaction.reply({ content: 'ボイスチャンネルに参加してから実行してください。', ephemeral: true });
      return;
    }

    if (this.voiceConnections.has(interaction.guildId!)) {
      await interaction.reply({ content: '既にボイスチャンネルに参加しています。', ephemeral: true });
      return;
    }

    await interaction.deferReply();
    const guildId = interaction.guildId!;

    try {
      const connection = joinVoiceChannel({
        channelId: voiceChannel.id,
        guildId,
        adapterCreator: voiceChannel.guild.voiceAdapterCreator,
        selfDeaf: false,
      });

      const player = createAudioPlayer();
      connection.subscribe(player);

      this.voiceConnections.set(guildId, connection);
      this.audioPlayers.set(guildId, player);
      this.activeVoiceUsers.set(guildId, null);
      this.voiceTextChannelIds.set(guildId, interaction.channelId);
      this.saveVoiceTextChannel(guildId, interaction.channelId);

      connection.on(VoiceConnectionStatus.Ready, () => {
        logger.success(`[Discord Voice] Connected to ${voiceChannel.name}`);
        this.setupVoiceReceiver(connection, guildId, interaction.channelId);
      });

      this.watchVoiceConnection(connection, guildId, '[Discord Voice]');

      const row = this.buildVoiceButtonRow({ isActive: false });

      const reply = await interaction.editReply({
        content: `🎙️ **${voiceChannel.name}** に参加しました！\n下のボタンを押すと通話が始まり、もう一度押すと終了します。`,
        components: [row],
      });
      this.voicePttMessages.set(guildId, { channelId: interaction.channelId, messageId: reply.id });
    } catch (error) {
      logger.error('[Discord Voice] Failed to join:', error);
      await interaction.editReply('ボイスチャンネルへの参加に失敗しました。');
    }
  }

  /**
   * プログラム的にボイスチャンネルに参加（HTTP API用）
   * interactionなしで直接チャンネルIDを指定して参加する
   */
  async joinChannel(channelId: string): Promise<{ ok: boolean; error?: string }> {
    try {
      const channel = this.client.channels.cache.get(channelId);
      if (!channel || !channel.isVoiceBased()) {
        return { ok: false, error: 'ボイスチャンネルが見つかりません' };
      }

      const voiceChannel = channel as import('discord.js').VoiceBasedChannel;
      const guildId = voiceChannel.guildId;

      if (this.voiceConnections.has(guildId)) {
        return { ok: true }; // already connected
      }

      const connection = joinVoiceChannel({
        channelId: voiceChannel.id,
        guildId,
        adapterCreator: voiceChannel.guild.voiceAdapterCreator,
        selfDeaf: false,
      });

      const player = createAudioPlayer();
      connection.subscribe(player);

      this.voiceConnections.set(guildId, connection);
      this.audioPlayers.set(guildId, player);
      this.activeVoiceUsers.set(guildId, null);

      const textChannelId = config.dcVoice.enabled ? this.textChannelForApiJoin(voiceChannel) : '';
      if (textChannelId) this.voiceTextChannelIds.set(guildId, textChannelId);

      connection.on(VoiceConnectionStatus.Ready, () => {
        logger.success(`[Discord Voice] Connected to ${voiceChannel.name} (via API)`);
        // dc-voice: an API join gets the same receiver (and so the same conversation and mouth) as a slash-command join.
        if (config.dcVoice.enabled) this.setupVoiceReceiver(connection, guildId, textChannelId);
      });

      this.watchVoiceConnection(connection, guildId, '[Discord Voice]');

      return { ok: true };
    } catch (error) {
      logger.error('[Discord Voice] joinChannel failed:', error);
      return { ok: false, error: String(error) };
    }
  }

  /**
   * She was asked to come into the Discord call: the call the speaker is in now, else the owner's. Nothing when she is in a call already, when the
   * person is in none, or when the guild cannot say (the person is then told nothing: she said she would come, and the log says why she did not).
   */
  private async joinCallOf(guildId: string, userId: string, room: ModVoiceRoom): Promise<void> {
    if (room.hasDiscord() || this.voiceConnections.has(guildId)) return;
    const guild = this.client.guilds.cache.get(guildId);
    if (!guild) { logger.warn(`[ModVoice] the call join: guild ${guildId} is not known`); return; }
    const ownerNames = ['ライ', ...MINEBOT_CONFIG.resolveDiscordNames(MINEBOT_CONFIG.resolveMinecraftName('ライ'))].map(name => name.toLowerCase());
    const owner = this.findGuildMemberId(guildId, ownerNames);
    const speakers = [userId, owner].filter((id): id is string => typeof id === 'string' && !id.startsWith(MOD_ID_PREFIX));
    const channelId = speakers.map(id => guild.voiceStates.cache.get(id)?.channelId).find((id): id is string => typeof id === 'string' && id.length > 0);
    if (!channelId) { logger.warn(`[ModVoice] the call join: neither the speaker nor the owner is in a voice channel of ${guildId}`); return; }
    const joined = await this.joinChannel(channelId);
    if (joined.ok) logger.info(`[ModVoice] came into the call ${channelId} as asked`, 'cyan');
    else logger.warn(`[ModVoice] the call join failed: ${joined.error ?? 'unknown'}`);
  }

  /** The text channel of an API join: the one saved for this guild, else the voice channel's own text chat, else any the bot can write in. */
  private textChannelForApiJoin(voiceChannel: import('discord.js').VoiceBasedChannel): string {
    const saved = this.loadVoiceTextChannel(voiceChannel.guildId);
    if (saved) return saved;
    // Read guild before the isTextBased() guard: after it TypeScript narrows voiceChannel to never.
    const guild = voiceChannel.guild;
    if (voiceChannel.isTextBased()) return voiceChannel.id;
    const me = guild.members.me;
    const found = guild.channels.cache.find(
      ch => ch.isTextBased() && !ch.isThread() && !ch.isVoiceBased() && (me ? ch.permissionsFor(me)?.has('SendMessages') === true : false),
    );
    return found?.id ?? '';
  }

  /**
   * プログラム的にボイスチャンネルから退出（HTTP API用）
   */
  leaveAllChannels(): void {
    for (const [guildId, connection] of this.voiceConnections) {
      connection.destroy();
      this.cleanupVoiceConnection(guildId);
    }
  }

  /** 現在接続中のVC情報を返す */
  getConnectedChannels(): { guildId: string; channelId: string }[] {
    const result: { guildId: string; channelId: string }[] = [];
    for (const [guildId, conn] of this.voiceConnections) {
      if (conn.state.status === VoiceConnectionStatus.Ready) {
        result.push({ guildId, channelId: conn.joinConfig.channelId! });
      }
    }
    return result;
  }

  async handleVoiceLeave(interaction: ChatInputCommandInteraction): Promise<void> {
    const guildId = interaction.guildId!;
    const connection = this.voiceConnections.get(guildId) || getVoiceConnection(guildId);

    if (!connection) {
      await interaction.reply({ content: 'ボイスチャンネルに参加していません。', ephemeral: true });
      return;
    }

    connection.destroy();
    this.cleanupVoiceConnection(guildId);
    await interaction.reply('👋 ボイスチャンネルから退出しました。');
  }

  async handleGenerateFillers(interaction: ChatInputCommandInteraction): Promise<void> {
    await interaction.deferReply({ flags: 64 });
    const count = await generateAllFillers();
    await interaction.editReply(`フィラー音声を ${count} 個生成しました。`);
  }

  /**
   * `/voice_cast`: with no name, the call voice and its candidates; with a name, changes it (the head keeps the choice in memory).
   * Only the owner of the bridge's binding may. After a change the fillers are taken again in the new voice at once.
   */
  async handleVoiceCast(interaction: ChatInputCommandInteraction): Promise<void> {
    if (!isVoiceCastOwner(config.shannonCoreBridge.bindingsJson, interaction.user.id)) {
      await interaction.reply({ content: '通話の声を替えられるのは、持ち主だけです。', ephemeral: true });
      return;
    }
    await interaction.deferReply({ flags: 64 });
    const client = await getConfiguredShannonCoreVoiceClient();
    if (!client) {
      await interaction.editReply('声の切り替えは、いま使えません（ボイスの接続が有効ではありません）。');
      return;
    }
    const name = interaction.options.getString('voice')?.trim() || undefined;
    const result = await client.voiceCast(name);
    if (result.status === 'unavailable') {
      await interaction.editReply(result.httpStatus === 404
        ? '頭がまだ声の切り替えに対応していません。'
        : `頭に届きませんでした（${result.reason}${result.httpStatus ? ` ${result.httpStatus}` : ''}）。声はそのままです。`);
      return;
    }
    const stats = getVoiceTimingStats();
    if (result.status === 'unknown') {
      await interaction.editReply(`その名前の声はありません。\n${formatVoiceCastReply(result, stats)}`);
      return;
    }
    const changed = name !== undefined;
    const redo = changed && config.dcVoice.enabled;
    // The old voice's fillers are dropped now; the new ones are voiced in the background.
    if (redo) void getSpeechFillerStore().restart(client).catch(() => undefined);
    // The fillers being voiced again warm the voice up already; without them one short sound does.
    else if (changed) void warmCallVoice(client);
    if (changed) logger.info(`[DcVoice] call voice changed to ${result.current} by ${interaction.user.id}`, 'cyan');
    await interaction.editReply(formatVoiceCastReply(result, stats, { changed, fillersRedone: redo }));
  }

  handleVoiceModeCommand(guildId: string, mode: 'chat' | 'minebot'): void {
    this.voiceModeMap.set(guildId, mode);
  }

  // ── Button interaction handlers ───────────────────────────────────────

  private async handleVoicePttButton(interaction: ButtonInteraction): Promise<void> {
    const guildId = interaction.guildId!;
    const userId = interaction.user.id;
    const activeUser = this.activeVoiceUsers.get(guildId);

    if (!this.voiceConnections.has(guildId)) {
      await interaction.reply({ content: 'シャノンはボイスチャンネルに参加していません。', ephemeral: true });
      return;
    }

    if (activeUser && activeUser !== userId) {
      const activeUserObj = this.client.users.cache.get(activeUser);
      const activeName = activeUserObj ? this.helpers.getUserNickname(activeUserObj, guildId) : 'Unknown';
      await interaction.reply({ content: `現在 **${activeName}** が通話中です。終了するまでお待ちください。`, ephemeral: true });
      return;
    }

    if (activeUser === userId) {
      this.activeVoiceUsers.set(guildId, null);
      logger.info(`[Discord Voice] PTT OFF: ${interaction.user.username}`, 'yellow');

      const row = this.buildVoiceButtonRow({ isActive: false });

      await interaction.update({
        content: `🎙️ ボイスチャンネルに参加中\n下のボタンを押すと通話が始まり、もう一度押すと終了します。`,
        components: [row],
      });
    } else {
      this.activeVoiceUsers.set(guildId, userId);
      const nickname = this.helpers.getUserNickname(interaction.user, guildId);
      logger.info(`[Discord Voice] PTT ON: ${interaction.user.username}`, 'cyan');

      const row = this.buildVoiceButtonRow({ isActive: true, nickname });

      await interaction.update({
        content: `🎙️ **${nickname}** が通話中です。シャノンが音声を聞いています。`,
        components: [row],
      });
    }
  }

  private async handleVoiceGenerateResponse(interaction: ButtonInteraction): Promise<void> {
    const guildId = interaction.guildId!;
    const channelId = interaction.channelId;

    if (!this.voiceConnections.has(guildId)) {
      await interaction.reply({ content: 'シャノンはボイスチャンネルに参加していません。', ephemeral: true });
      return;
    }

    await interaction.deferReply({ ephemeral: true });

    try {
      const channel = this.client.channels.cache.get(channelId);
      if (!channel?.isTextBased() || !('messages' in channel)) {
        await interaction.editReply('テキストチャンネルが見つかりません。');
        return;
      }

      const rawMessages = await (channel as TextChannel).messages.fetch({ limit: 15 });
      const sorted = rawMessages.sort((a, b) => a.createdTimestamp - b.createdTimestamp);

      let lastUserText: string | null = null;
      let lastUserName: string | null = null;
      let lastUserId: string | null = null;

      for (const msg of sorted.reverse().values()) {
        if (msg.author.bot) continue;

        lastUserText = msg.content;
        lastUserName = this.helpers.getUserNickname(msg.author, guildId);
        lastUserId = msg.author.id;
        break;
      }

      if (!lastUserText) {
        const shannonMessages = [...sorted.values()].reverse();
        for (const msg of shannonMessages) {
          if (!msg.author.bot) continue;
          const match = msg.content.match(/^🎤\s*(.+?):\s*(.+)$/);
          if (match) {
            lastUserName = match[1];
            lastUserText = match[2];
            lastUserId = interaction.user.id;
            break;
          }
        }
      }

      if (!lastUserText) {
        await interaction.editReply('直近のユーザーメッセージが見つかりませんでした。');
        return;
      }

      const guild = this.client.guilds.cache.get(guildId);
      const guildName = guild?.name ?? '';
      const channelName = 'name' in channel ? (channel as TextChannel).name : '';
      const voiceConnection = this.voiceConnections.get(guildId);
      const voiceChannelId = voiceConnection?.joinConfig.channelId ?? '';
      const memoryZone = await getDiscordMemoryZone(guildId);
      const recentMessages = await this.helpers.getRecentMessages(channelId, 10);

      deliverDiscordMessageToLlm({
        type: 'voice',
        text: lastUserText,
        audioBuffer: Buffer.alloc(0),
        guildId,
        guildName,
        channelId,
        channelName,
        voiceChannelId,
        userId: lastUserId ?? interaction.user.id,
        userName: lastUserName ?? this.helpers.getUserNickname(interaction.user, guildId),
        recentMessages,
      } as DiscordInboundMessage);

      logger.info(`[Discord Voice] Generate response from text: "${lastUserText}" by ${lastUserName}`, 'cyan');
      await interaction.editReply(`💬 「${lastUserText}」に対する音声回答を生成中…`);
    } catch (error) {
      logger.error('[Discord Voice] Generate response failed:', error);
      await interaction.editReply('音声回答の生成に失敗しました。');
    }
  }

  // ── UI helpers ────────────────────────────────────────────────────────

  buildVoiceButtonRow(options: { isActive: boolean; nickname?: string | null }): ActionRowBuilder<ButtonBuilder> {
    return new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId('voice_ptt')
        .setLabel(options.isActive ? `🔴 ${options.nickname ?? 'ユーザー'} が通話中... (押して終了)` : '🎤 話す')
        .setStyle(options.isActive ? ButtonStyle.Danger : ButtonStyle.Secondary),
      new ButtonBuilder()
        .setCustomId('voice_generate_response')
        .setLabel('💬 音声回答を生成')
        .setStyle(ButtonStyle.Primary),
    );
  }

  // ── Auto-rejoin ───────────────────────────────────────────────────────

  async autoRejoinVoice(): Promise<void> {
    for (const [, guild] of this.client.guilds.cache) {
      try {
        const me = guild.members.me;
        if (!me?.voice.channel) continue;

        const voiceChannel = me.voice.channel as VoiceChannel;
        logger.info(`[Discord Voice] Auto-rejoin: ${voiceChannel.name} (${guild.name})`, 'cyan');

        const connection = joinVoiceChannel({
          channelId: voiceChannel.id,
          guildId: guild.id,
          adapterCreator: guild.voiceAdapterCreator,
          selfDeaf: false,
        });

        const player = createAudioPlayer();
        connection.subscribe(player);

        this.voiceConnections.set(guild.id, connection);
        this.audioPlayers.set(guild.id, player);
        this.activeVoiceUsers.set(guild.id, null);

        const savedChannelId = this.loadVoiceTextChannel(guild.id);
        if (savedChannelId) {
          this.voiceTextChannelIds.set(guild.id, savedChannelId);
          logger.info(`[Discord Voice] Auto-rejoin: restored text channel from saved config`, 'cyan');
        } else {
          const textChannel = guild.channels.cache.find(
            ch => ch.isTextBased() && !ch.isThread() && ch.permissionsFor(me)?.has('SendMessages')
          );
          if (textChannel) {
            this.voiceTextChannelIds.set(guild.id, textChannel.id);
          }
        }

        connection.on(VoiceConnectionStatus.Ready, () => {
          logger.success(`[Discord Voice] Auto-rejoin connected: ${voiceChannel.name}`);
          const textChannelId = this.voiceTextChannelIds.get(guild.id) ?? '';
          this.setupVoiceReceiver(connection, guild.id, textChannelId);
        });

        this.watchVoiceConnection(connection, guild.id, '[Discord Voice] Auto-rejoin');
      } catch (err) {
        logger.error(`[Discord Voice] Auto-rejoin error (${guild.name}):`, err);
      }
    }
  }

  /**
   * A dropped connection is rejoined (voiceReconnect.ts) instead of being left dead. A leave the bot made itself (the connection is no
   * longer the registered one) or a connection that is lost for good is cleaned up, as before. Reaching Ready again runs the join's own
   * Ready listener, which rebuilds the receiver and the head-served session.
   */
  private watchVoiceConnection(connection: VoiceConnection, guildId: string, label: string): void {
    connection.on(VoiceConnectionStatus.Disconnected, () => {
      logger.info(`${label} disconnected`, 'yellow');
      void superviseDisconnectOnce({
        connection,
        entersState: entersState as never,
        isIntentional: () => this.voiceConnections.get(guildId) !== connection,
        onDown: () => this.disposeDcVoice(guildId),
        giveUp: () => {
          if (connection.state.status !== VoiceConnectionStatus.Destroyed) connection.destroy();
          if (this.voiceConnections.get(guildId) === connection) this.cleanupVoiceConnection(guildId);
        },
        log: (line) => logger.info(line, 'yellow'),
      }).catch((error) => logger.warn(`${label} reconnect failed: ${error instanceof Error ? error.message : String(error)}`));
    });
    connection.on(VoiceConnectionStatus.Destroyed, () => {
      logger.info(`${label} connection destroyed`, 'yellow');
      if (this.voiceConnections.get(guildId) === connection) this.cleanupVoiceConnection(guildId);
    });
  }

  // ── Cleanup ───────────────────────────────────────────────────────────

  cleanupVoiceConnection(guildId: string): void {
    this.disposeDcVoice(guildId);
    this.voiceConnections.delete(guildId);
    this.audioPlayers.delete(guildId);
    this.activeVoiceUsers.delete(guildId);
    this.voiceTextChannelIds.delete(guildId);
    this.deleteVoiceTextChannel(guildId);
    for (const [key, timer] of this.userSpeakingTimers) {
      if (key.startsWith(guildId)) {
        clearTimeout(timer);
        this.userSpeakingTimers.delete(key);
      }
    }
    for (const key of this.userAudioBuffers.keys()) {
      if (key.startsWith(guildId)) {
        this.userAudioBuffers.delete(key);
      }
    }
    this.voiceProcessingLock.delete(guildId);
    this.voicePttMessages.delete(guildId);
  }

  // ── Voice text channel persistence ────────────────────────────────────

  private saveVoiceTextChannel(guildId: string, channelId: string): void {
    try {
      let data: Record<string, string> = {};
      if (fs.existsSync(VoiceManager.VOICE_TEXT_CHANNELS_PATH)) {
        data = JSON.parse(fs.readFileSync(VoiceManager.VOICE_TEXT_CHANNELS_PATH, 'utf-8'));
      }
      data[guildId] = channelId;
      fs.writeFileSync(VoiceManager.VOICE_TEXT_CHANNELS_PATH, JSON.stringify(data, null, 2));
    } catch { /* best-effort */ }
  }

  private loadVoiceTextChannel(guildId: string): string | undefined {
    try {
      if (!fs.existsSync(VoiceManager.VOICE_TEXT_CHANNELS_PATH)) return undefined;
      const data = JSON.parse(fs.readFileSync(VoiceManager.VOICE_TEXT_CHANNELS_PATH, 'utf-8'));
      return data[guildId] as string | undefined;
    } catch {
      return undefined;
    }
  }

  /** Every guild's saved text channel (the file `saveVoiceTextChannel` writes). */
  private listSavedVoiceTextChannels(): Record<string, string> {
    try {
      if (!fs.existsSync(VoiceManager.VOICE_TEXT_CHANNELS_PATH)) return {};
      const data = JSON.parse(fs.readFileSync(VoiceManager.VOICE_TEXT_CHANNELS_PATH, 'utf-8')) as Record<string, unknown>;
      return Object.fromEntries(Object.entries(data).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
    } catch {
      return {};
    }
  }

  private deleteVoiceTextChannel(guildId: string): void {
    try {
      if (!fs.existsSync(VoiceManager.VOICE_TEXT_CHANNELS_PATH)) return;
      const data = JSON.parse(fs.readFileSync(VoiceManager.VOICE_TEXT_CHANNELS_PATH, 'utf-8'));
      delete data[guildId];
      fs.writeFileSync(VoiceManager.VOICE_TEXT_CHANNELS_PATH, JSON.stringify(data, null, 2));
    } catch { /* best-effort */ }
  }

  // ── Status display ────────────────────────────────────────────────────

  async updateVoiceStatusDisplay(guildId: string, status: string, detail?: string): Promise<void> {
    const pttMsg = this.voicePttMessages.get(guildId);
    if (!pttMsg) return;

    try {
      const channel = this.client.channels.cache.get(pttMsg.channelId);
      if (!channel?.isTextBased() || !('messages' in channel)) return;

      const message = await (channel as TextChannel).messages.fetch(pttMsg.messageId).catch(() => null);
      if (!message) return;

      const activeUserId = this.activeVoiceUsers.get(guildId);
      const activeUser = activeUserId ? this.client.users.cache.get(activeUserId) : null;
      const nickname = activeUser ? this.helpers.getUserNickname(activeUser, guildId) : null;

      const statusLabel = VoiceManager.VOICE_STATUS_LABELS[status] || '';
      const statusLine = statusLabel
        ? `\n${statusLabel}${detail ? ` ${detail}` : ''}`
        : '';

      const isActive = !!activeUserId;
      const row = this.buildVoiceButtonRow({ isActive, nickname });

      const baseContent = isActive
        ? `🎙️ **${nickname}** が通話中です。シャノンが音声を聞いています。`
        : '🎙️ ボイスチャンネルに参加中\n下のボタンを押すと通話が始まり、もう一度押すと終了します。';

      await message.edit({
        content: `${baseContent}${statusLine}`,
        components: [row],
      });
    } catch {
      // best-effort UI update
    }
  }

  // ── Voice receiver ────────────────────────────────────────────────────

  setupVoiceReceiver(connection: VoiceConnection, guildId: string, textChannelId: string): void {
    const receiver = connection.receiver;

    // dc-voice: when the head serves this VC, the per-person receiver (dcVoiceGuild) takes the input instead.
    void this.startDcVoice(connection, guildId, textChannelId);

    // Ready comes again after a rejoin: the listener below goes on a receiver once.
    if (this.legacyReceivers.has(receiver)) return;
    this.legacyReceivers.add(receiver);

    receiver.speaking.on('start', (userId) => {
      if (this.dcHandlesInput(guildId)) return;
      const activeUser = this.activeVoiceUsers.get(guildId);
      if (!activeUser || activeUser !== userId) return;
      if (this.voiceProcessingLock.get(guildId)) return;

      const bufferKey = `${guildId}:${userId}`;

      const existingTimer = this.userSpeakingTimers.get(bufferKey);
      if (existingTimer) {
        clearTimeout(existingTimer);
        this.userSpeakingTimers.delete(bufferKey);
      }

      if (!this.userAudioBuffers.has(bufferKey)) {
        this.userAudioBuffers.set(bufferKey, []);
      }

      const opusStream = receiver.subscribe(userId, {
        end: { behavior: EndBehaviorType.AfterSilence, duration: 1000 },
      });

      opusStream.on('error', (err) => {
        logger.warn(`[Discord Voice] AudioReceiveStream error (${userId}): ${err.message}`);
      });

      opusStream.on('data', (chunk: Buffer) => {
        if (this.activeVoiceUsers.get(guildId) !== userId) return;
        const buffers = this.userAudioBuffers.get(bufferKey);
        if (buffers) {
          buffers.push(chunk);
        }
      });

      opusStream.on('end', () => {
        const timer = setTimeout(async () => {
          this.userSpeakingTimers.delete(bufferKey);
          const audioBuffers = this.userAudioBuffers.get(bufferKey);
          this.userAudioBuffers.delete(bufferKey);

          if (!audioBuffers || audioBuffers.length === 0) return;
          if (this.activeVoiceUsers.get(guildId) !== userId) return;

          try {
            const pcmBuffer = this.decodeOpusBuffers(audioBuffers);
            if (pcmBuffer.length < 48000) return; // 0.5秒未満は無視（ノイズ防止）

            await this.processVoiceInput(pcmBuffer, userId, guildId, textChannelId);
          } catch (err) {
            logger.error('[Discord Voice] Error processing audio:', err);
          }
        }, 300);
        this.userSpeakingTimers.set(bufferKey, timer);
      });
    });
  }

  // ── dc-voice: conversation through the head (SHANNON_DC_VOICE=on) ─────

  private static readonly dcLoopMonitor = new EventLoopDelayLogger((line) => logger.info(line, 'cyan'));

  /** True while the head-served receiver (not the legacy PTT one) owns this guild's Discord voice input. */
  private dcHandlesInput(guildId: string): boolean {
    return this.dcSessions.has(guildId) && (this.modRooms.get(guildId)?.hasDiscord() ?? false) && this.getVoiceMode(guildId) !== 'minebot';
  }

  /** Who is talking in the VC right now (empty when the head-served receiver is not running). */
  getActiveSpeakers(guildId: string): string[] {
    return this.dcSessions.get(guildId)?.tracker.speakingUsers() ?? [];
  }

  /**
   * This guild's Discord call is over (or being replaced). The room goes with it, unless people at the mod are in it: then only the call is
   * let go and the conversation (and anything in progress) goes on through the mod.
   */
  private disposeDcVoice(guildId: string): void {
    this.dcGeneration.set(guildId, (this.dcGeneration.get(guildId) ?? 0) + 1);
    const room = this.modRooms.get(guildId);
    if (room?.hasModPeople()) {
      room.detachDiscord();
      return;
    }
    this.closeDcRoom(guildId);
  }

  private closeDcRoom(guildId: string): void {
    const session = this.dcSessions.get(guildId);
    const room = this.modRooms.get(guildId);
    this.dcSessions.delete(guildId);
    this.modRooms.delete(guildId);
    this.roomTextChannels.delete(guildId);
    this.replyWarmers.get(guildId)?.stop();
    this.replyWarmers.delete(guildId);
    session?.dispose();
    room?.dispose();
  }

  private resolveVoiceUser(userId: string, guildId: string): User | undefined {
    return this.client.guilds.cache.get(guildId)?.members.cache.get(userId)?.user ?? this.client.users.cache.get(userId);
  }

  /** The Discord call of a guild as the room's Discord side. */
  private discordAttachFor(connection: VoiceConnection, audioPlayer: AudioPlayer): DiscordAttach {
    const voiceChannelId = connection.joinConfig.channelId ?? '';
    const members = (): GuildMember[] => {
      const channel = this.client.channels.cache.get(voiceChannelId);
      return channel && 'members' in channel ? [...(channel.members as Map<string, GuildMember>).values()] : [];
    };
    return {
      receiver: connection.receiver as unknown as DcVoiceGuildDeps['receiver'],
      leg: createDiscordLeg(audioPlayer),
      voiceChannelId,
      humanIds: () => members().filter(member => !member.user.bot).map(member => member.id),
      hasLiveEars: (id) => { const member = members().find(candidate => candidate.id === id); return member !== undefined && canHearCall(member.voice); },
    };
  }

  /**
   * Start the head-served receiver for this guild when everything allows it: the parent switch is on, the head's
   * URL/token are configured, and this conversation (discord:<guild>:<text channel>) is bound. Otherwise nothing
   * changes and the legacy receiver below keeps the voice input. Never throws. A room that people at the mod are in already
   * (they started it) is not rebuilt: the call is attached to it.
   */
  private async startDcVoice(connection: VoiceConnection, guildId: string, textChannelId: string): Promise<void> {
    this.disposeDcVoice(guildId);
    if (!config.dcVoice.enabled) return;
    const generation = this.dcGeneration.get(guildId) ?? 0;
    try {
      if (!textChannelId) return;
      const client = await getConfiguredShannonCoreVoiceClient();
      if (!client) return;
      const conversationId = `discord:${guildId}:${textChannelId}`;
      if (!client.isBound(conversationId)) {
        logger.info(`[DcVoice] ${conversationId} is not bound to the head; legacy voice path`, 'yellow');
        return;
      }
      const audioPlayer = this.audioPlayers.get(guildId);
      if (!audioPlayer || this.voiceConnections.get(guildId) !== connection) return;
      if ((this.dcGeneration.get(guildId) ?? 0) !== generation) return; // left or re-joined meanwhile
      this.lastTextChannels.set(guildId, textChannelId);
      const discord = this.discordAttachFor(connection, audioPlayer);
      const kept = this.modRooms.get(guildId);
      if (kept) {
        kept.attachDiscord(discord);
        this.startReplyWarmer(guildId, client);
        logger.info(`[DcVoice] the call joined the room that is already running: ${kept.conversationId}`, 'cyan');
        return;
      }
      const { room, session } = this.buildDcRoom(guildId, textChannelId, client);
      try {
        room.attachDiscord(discord);
        this.dcSessions.set(guildId, session);
        session.start();
      } catch (error) {
        // A room that could not start must not stay as if it ran: the legacy path takes the call.
        this.closeDcRoom(guildId);
        throw error;
      }
      this.warmRoom(client);
      this.startReplyWarmer(guildId, client);
      logger.info(`[DcVoice] head-served voice started: ${conversationId} (openMic=${config.dcVoice.openMic}, mouth=${config.dcVoice.mouth})`, 'cyan');
    } catch (error) {
      logger.warn(`[DcVoice] could not start (legacy voice path stays): ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * The head fills the cache of her first spoken reply when a room opens and every 25 minutes while it stands (the first reply of a call took 7 s,
   * the next ones 3.5 s). Fire and forget: a head that cannot do it, or a failure, changes nothing for the call.
   */
  private startReplyWarmer(guildId: string, client: ShannonCoreVoiceClient): void {
    this.replyWarmers.get(guildId)?.stop();
    const warmer = new VoiceReplyWarmer({ client, others: () => this.peopleInCall(guildId) > 1,
      conversationId: () => this.modRooms.get(guildId)?.conversationId, log: line => logger.info(line, 'cyan') });
    this.replyWarmers.set(guildId, warmer);
    warmer.start();
  }

  /** How many people (not bots) are in this guild's Discord call; the owner at the UI mod is the same person and is not counted twice. */
  private peopleInCall(guildId: string): number {
    const channel = this.client.guilds.cache.get(guildId)?.members.me?.voice.channel;
    return channel ? [...channel.members.values()].filter(member => !member.user.bot).length : 0;
  }

  /** The fillers being voiced warm the voice up already; the head voices only four at once, so no further sound is asked then. */
  private warmRoom(client: ShannonCoreVoiceClient): void {
    const fillersLoading = getSpeechFillerStore().size === 0;
    void getSpeechFillerStore().warmUp(client).catch(() => undefined);
    // The call voice's choice is read now, so a failure of her voice before the first answer is known not to go to VOICEPEAK.
    void client.voiceCast().catch(() => undefined);
    // Joining the call: the voice's first connection is made now, not when the first person is waiting for an answer.
    if (!fillersLoading) void warmCallVoice(client);
  }

  /**
   * One guild's room: the receiver and player that serve the Discord call and the mod together, and the conversation session on them. The
   * Discord call is attached afterwards (`room.attachDiscord`), or never (a room the mod started). Registers the room; the caller registers
   * the session under `dcSessions` and starts it.
   */
  private buildDcRoom(guildId: string, textChannelId: string, client: ShannonCoreVoiceClient): { room: ModVoiceRoom; session: DcVoiceGuildSession } {
    const openMic = config.dcVoice.openMic;
    const dcStt: DcVoiceStt = createDcVoiceStt({ client }); // the head transcribes (Groq); an older head (404) falls back to Whisper in the body
    const voicepeak = VoicepeakClient.getInstance();
    const recorder = createSpeechRecorder(config.dcVoice.recordDir
      ? { dir: config.dcVoice.recordDir, maxBytes: config.dcVoice.recordMaxMb * 1024 * 1024, log: (line) => logger.warn(line) }
      : null);
    const room: ModVoiceRoom = new ModVoiceRoom({
      hub: this.modHub,
      limits: this.modLimits,
      people: new VoicePeople({
        discordNamesFor: (minecraftName) => MINEBOT_CONFIG.resolveDiscordNames(minecraftName),
        findDiscordId: (names) => this.findGuildMemberId(guildId, names),
      }),
      guildId,
      conversationId: `discord:${guildId}:${textChannelId}`,
      taps: {
        // What she says is also a line in the game (the UI mod's chat) and, when a folder is set, a file of her voice alone.
        onSegment: createGameSubtitle({ baseUrl: () => MINEBOT_CONFIG.UI_MOD_BASE_URL }),
        ...(recorder ? { onSessionEnd: (audio) => recorder.handle(audio) } : {}),
      },
      displayNameOf: (minecraftName) => MINEBOT_CONFIG.resolveDisplayName(minecraftName),
      onIdle: () => {
        if (this.modRooms.get(guildId) === room && !room.hasDiscord() && !room.hasModPeople()) {
          logger.info(`[ModVoice] room ${guildId} closed (nobody for a while)`, 'cyan');
          this.closeDcRoom(guildId);
        }
      },
      log: (line) => logger.info(line, 'cyan'),
      warn: (line) => logger.warn(line),
    });
    const session = new DcVoiceGuildSession({
      guildId,
      textChannelId,
      voiceChannelId: room.voiceChannelId(),
      currentVoiceChannelId: () => room.voiceChannelId(),
      title: () => {
        const channel = this.client.channels.cache.get(textChannelId);
        return channel && 'name' in channel && typeof channel.name === 'string' ? channel.name : undefined;
      },
      receiver: room.receiver as unknown as DcVoiceGuildDeps['receiver'],
      endBehaviorAfterSilence: EndBehaviorType.AfterSilence,
      decodeOpus: (packets) => this.decodeOpusBuffers(packets),
      isBot: (userId) => this.resolveVoiceUser(userId, guildId)?.bot === true,
      displayName: (userId) => {
        const user = this.resolveVoiceUser(userId, guildId);
        return user ? this.helpers.getUserNickname(user, guildId) : room.modDisplayName(userId) ?? 'Unknown';
      },
      humanIds: () => room.humanIds(),
      dedupEnabled: () => room.hasModPeople(),
      // The call's people are listened to whether or not her body is in the game; someone who speaks through the mod is taken from the mod alone
      // (`CompositeReceiver` leaves their Discord side out), so one voice is never heard twice.
      shouldListen: (userId) => room.isModActive(userId)
        || (room.hasDiscord() && this.getVoiceMode(guildId) !== 'minebot' && (openMic || this.activeVoiceUsers.get(guildId) === userId)),
      player: room.player,
      minecraftName: (displayName, userId) => (userId ? room.minecraftNameOf(userId) : undefined) ?? minecraftNameOf(displayName),
      isOwner: (userId) => isOwnerMinecraftName(room.minecraftNameOf(userId)),
      client,
      // The recorded sounds, and so the early one, the head's one and the backchannel, exist only with SHANNON_DC_VOICE_FILLER on (owner 2026-11-25).
      // The store is still warmed (it warms the voice up) but is not handed to the turn.
      fillers: config.dcVoice.filler ? getSpeechFillerStore() : NO_FILLERS,
      soloFillers: config.dcVoice.filler,
      speakerPosition: (minecraftName) => playerPlacementOf(minecraftName),
      inCall: () => room.hasDiscord(),
      joinCall: (userId) => this.joinCallOf(guildId, userId, room),
      stt: dcStt,
      voicepeakWav: (text) => voicepeak.synthesize(text),
      // The old path speaks into the Discord call only; with no call it has nothing to say it into.
      legacy: (item) => (room.hasDiscord() ? this.deliverLegacyVoiceText(guildId, textChannelId, room.voiceChannelId(), item) : Promise.resolve()),
      showHeard: ({ name, text }) => { void notifyUiModVoiceTranscript({ text, discordName: name, mode: this.getVoiceMode(guildId) }); },
      showUnanswered: (heard, reason) => room.unanswered(heard, reason),
      onTurnState: (userId, state) => room.turnState(userId, state),
      mouth: config.dcVoice.mouth ? getVoiceMouth() : null,
      backchannel: config.dcVoice.backchannel,
      bargeIn: config.dcVoice.bargeIn,
      stopHushMs: config.dcVoice.stopHushMs,
      speech: () => getSpeechState().get(),
      setSpeech: (change, by) => this.setSpeechByVoice(change, by),
      gameLine: (text) => postGameChatLine(MINEBOT_CONFIG.UI_MOD_BASE_URL, text),
      isDirected: (userId) => room.modReceiver.isDirected(userId),
      loopMonitor: VoiceManager.dcLoopMonitor,
      log: (line) => logger.info(line, 'cyan'),
      warn: (line) => logger.warn(line),
    });
    room.bindSession(session);
    room.setShannonInGame(this.shannonInGame);
    this.modRooms.set(guildId, room);
    this.roomTextChannels.set(guildId, textChannelId);
    return { room, session };
  }

  // ── mod-voice: people at the UI mod, with or without a Discord call ───

  /**
   * Listens for the UI mod's server side (127.0.0.1, `SHANNON_DC_VOICE_MOD_PORT`). Needs SHANNON_DC_VOICE; a port already in use is logged and
   * the Discord voice goes on as it is. Resolves with the bound port, or null. The overrides are for tests.
   */
  async startModVoice(overrides: { port?: number; token?: () => string } = {}): Promise<number | null> {
    if (!config.dcVoice.enabled) return null;
    if (overrides.port !== undefined) this.modHubOptions.port = overrides.port;
    if (overrides.token) this.modHubOptions.token = overrides.token;
    if (this.modPort !== null) return this.modPort;
    this.watchSpeech();
    this.watchLifecycle();
    try {
      this.modPort = await this.modHub.listen();
      logger.info(`[ModVoice] listening for the UI mod on 127.0.0.1:${this.modPort}`, 'cyan');
      return this.modPort;
    } catch (error) {
      logger.warn(`[ModVoice] could not listen on ${this.modHubOptions.port} (the voice from the mod is off): ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }

  /** Closes the mod link and every room. Tests and shutdown. */
  async stopModVoice(): Promise<void> {
    for (const guildId of [...this.modRooms.keys()]) this.closeDcRoom(guildId);
    this.modPort = null;
    this.unwatchSpeech?.();
    this.unwatchSpeech = null;
    this.unwatchLifecycle?.();
    this.unwatchLifecycle = null;
    await this.modHub.close();
  }

  private modOwnerOf(uuid: string): ModVoiceRoom | undefined {
    for (const room of this.modRooms.values()) if (room.owns(uuid)) return room;
    return undefined;
  }

  private onModHello(person: ModPerson): void {
    const room = this.modOwnerOf(person.uuid);
    if (room) { room.admit(person); return; } // a repeated HELLO: the name or the id may have changed
    if (person.mode !== 0) void this.admitModPerson(person);
  }

  private onModMode(person: ModPerson): void {
    if (person.mode !== 0 && !this.modOwnerOf(person.uuid)) void this.admitModPerson(person);
  }

  private unwatchSpeech: (() => void) | null = null;

  /** Every change of how she speaks (from the mod, Discord or her own voice) is told to everybody at the mod; a switch to silent also stops what sounds. */
  private watchSpeech(): void {
    this.unwatchSpeech?.();
    let before = getSpeechState().get().mode;
    this.unwatchSpeech = getSpeechState().onChange((state) => {
      const was = before;
      before = state.mode;
      this.sendSpeechTo(null, state);
      if (state.mode === 'silent' && was !== 'silent') for (const session of this.dcSessions.values()) session.silence('mode');
    });
  }

  private lifecycle(): ShannonLifecycle { return this.lifecycleOverride ?? getShannonLifecycle(); }

  /** Starts reading whether her body is in the game and follows it (see `onShannonInGame`). */
  private watchLifecycle(): void {
    this.unwatchLifecycle?.();
    const lifecycle = this.lifecycle();
    this.unwatchLifecycle = lifecycle.onInGame((inGame) => this.onShannonInGame(inGame));
    lifecycle.start();
    if (lifecycle.inGame() !== this.shannonInGame) this.onShannonInGame(lifecycle.inGame());
  }

  /**
   * Her body went into / out of the game. Every room is told (it sends what she says to people at the mod through the mod only, see `hearingIds`).
   * The call's people are listened to all the while: she stays in the Discord call, and anyone there may speak to her.
   */
  private onShannonInGame(inGame: boolean): void {
    if (this.shannonInGame === inGame) return;
    this.shannonInGame = inGame;
    for (const room of this.modRooms.values()) room.setShannonInGame(inGame);
  }

  /** The current way she speaks, to one person at the mod, or (uuid null) to everybody. */
  private sendSpeechTo(uuid: string | null, state: SpeechState = getSpeechState().get()): void {
    this.modHub.sendSpeech(uuid, speechModeToArg(state.mode), speechRateToArg(state.rate));
  }

  /**
   * A control order from a person at the mod. STOP (anybody; the person need not be in a room or have the mode on) stops her voice in their
   * room, else in every room. SPEECH_MODE / SPEECH_RATE (the owner only, decided here by the Minecraft name the mod gave) set how she speaks;
   * whoever sent one is told the value she now has (so the mod never shows a value that did not take), and a person who is not the owner
   * is also told by a notice. An op or a value this body does not know (2 is retired) is ignored.
   */
  private onModCtrl(person: ModPerson, op: number, arg: number): void {
    if (op === CtrlOp.Stop) {
      const room = this.modOwnerOf(person.uuid);
      const sessions = room ? [this.dcSessions.get(room.guildId)] : [...this.dcSessions.values()];
      for (const session of sessions) session?.silence('ctrl', person.id ?? person.uuid);
      return;
    }
    if (op === CtrlOp.Login || op === CtrlOp.Logout) {
      this.onModLifecycleCtrl(person, op === CtrlOp.Login ? 'login' : 'logout', arg);
      return;
    }
    if (op === CtrlOp.OnAirStart || op === CtrlOp.OnAirStop || op === CtrlOp.OnAirAsk) {
      void this.onModOnAirCtrl(person, op, arg);
      return;
    }
    if (op !== CtrlOp.SpeechMode && op !== CtrlOp.SpeechRate) return;
    const mode = op === CtrlOp.SpeechMode ? speechModeFromArg(arg) : null;
    const rate = op === CtrlOp.SpeechRate ? speechRateFromArg(arg) : null;
    if (!mode && !rate) return;
    const speech = getSpeechState();
    if (!isOwnerMinecraftName(person.name)) {
      this.sendSpeechTo(person.uuid);
      this.modHub.sendHeard(person.uuid, false, HeardReason.Notice, SPEECH_OWNER_ONLY_NOTICE);
      return;
    }
    const changed = speech.set({ ...(mode ? { mode } : {}), ...(rate ? { rate } : {}) }, person.id ?? person.uuid);
    if (changed) logger.info(`[ModVoice] speech ${JSON.stringify(speech.get())} set by ${person.name}`, 'cyan');
    else this.sendSpeechTo(person.uuid); // unchanged: no broadcast happened, so the sender still gets the answer
  }

  /**
   * CTRL 0x20 / 0x21 / 0x22: the owner's 「収録中」 button at the mod. Who the owner is is decided here by the Minecraft name the mod gave (as for
   * join / leave); the head keeps the state and its end, and the answer to the owner is how many minutes are left (0: off). Somebody else is
   * told by a notice and nothing is asked of the head; "ask" from somebody else is not answered, so the mod shows nothing for them. A head that
   * cannot be reached or does not know the route is told to the owner as a notice, and the button keeps showing what it showed.
   */
  private async onModOnAirCtrl(person: ModPerson, op: number, arg: number): Promise<void> {
    const isStart = op === CtrlOp.OnAirStart;
    if (isStart ? arg < 1 || arg > 72 : arg !== 0) return;
    if (!isOwnerMinecraftName(person.name)) {
      if (op !== CtrlOp.OnAirAsk) this.modHub.sendHeard(person.uuid, false, HeardReason.Notice, ON_AIR_TEXT.ownerOnly);
      return;
    }
    try {
      const client = await getConfiguredShannonCoreVoiceClient();
      if (!client) {
        this.modHub.sendHeard(person.uuid, false, HeardReason.Notice, ON_AIR_TEXT.unavailable);
        return;
      }
      const result = await client.voiceOnAir(isStart ? { minutes: arg * ON_AIR_MINUTES_PER_STEP } : op === CtrlOp.OnAirStop ? { off: true } : { read: true });
      if (result.status !== 'ok') {
        this.modHub.sendHeard(person.uuid, false, HeardReason.Notice, ON_AIR_TEXT.unavailable);
        return;
      }
      this.modHub.sendOnAir(person.uuid, result.untilMs === null ? 0 : Math.max(0, (result.untilMs - Date.now()) / 60_000));
      if (op !== CtrlOp.OnAirAsk) logger.info(`[ModVoice] on air ${result.untilMs === null ? 'off' : 'on'} by ${person.name}`, 'cyan');
    } catch (error) {
      logger.warn(`[ModVoice] on air failed: ${error instanceof Error ? error.message : String(error)}`);
      this.modHub.sendHeard(person.uuid, false, HeardReason.Notice, ON_AIR_TEXT.unavailable);
    }
  }

  /**
   * CTRL 0x10 / 0x11 (arg 0): the owner or a companion at the mod (a name the table holds, see isKnownMinecraftName) asks her body to go into / out
   * of the game. Anybody else is told so on their own screen and nothing happens. Both answers are written down with who asked and what. The head
   * decides and runs it; this person is told how it goes (HEARD 0x11 on the way, 0x12 at the end). The owner keeps everything else.
   */
  private onModLifecycleCtrl(person: ModPerson, action: LifecycleAction, arg: number): void {
    if (arg !== 0) return;
    const role = isOwnerMinecraftName(person.name) ? 'owner' : isKnownMinecraftName(person.name) ? 'companion' : null;
    if (!role) {
      logger.info(`[ShannonLifecycle] request ${action} via=mod name=${person.name} result=refused reason=unknown_person`, 'cyan');
      this.modHub.sendHeard(person.uuid, false, HeardReason.LifecycleDone, UNKNOWN_PERSON_TEXT);
      return;
    }
    // One wait for one person: pressing the same button again while the first press is still waiting adds no second wait (the lifecycle would tell this person the end twice); they are told it is under way.
    const waiting = this.lifecycleWaits.get(person.uuid);
    const live = !!waiting && Date.now() - waiting.at < LIFECYCLE_WAIT_STALE_MS;
    if (live && waiting!.action === action) {
      logger.info(`[ShannonLifecycle] request ${action} via=mod name=${person.name} role=${role} result=same_wait`, 'cyan');
      this.modHub.sendHeard(person.uuid, false, HeardReason.LifecycleProgress, LIFECYCLE_TEXT.inProgress[action]);
      return;
    }
    // The other direction while one is waiting goes to the lifecycle as before (it answers that it is not possible now) and does not take the place of the wait that is going.
    const mine = { action, at: Date.now() };
    if (!live) this.lifecycleWaits.set(person.uuid, mine);
    const release = () => { if (this.lifecycleWaits.get(person.uuid) === mine) this.lifecycleWaits.delete(person.uuid); };
    logger.info(`[ShannonLifecycle] request ${action} via=mod name=${person.name} role=${role} result=allowed`, 'cyan');
    const notify: LifecycleNotify = (done, text) => {
      if (done) release();
      this.modHub.sendHeard(person.uuid, false, done ? HeardReason.LifecycleDone : HeardReason.LifecycleProgress, text);
    };
    void this.lifecycle().request({ action, via: 'mod', actor: person.name, requestId: person.uuid, notify })
      .catch(error => {
        release();
        logger.warn(`[ShannonLifecycle] request failed: ${error instanceof Error ? error.message : String(error)}`);
      });
  }
  /** The mod people who have a login or logout waiting (by mod uuid): the direction and when it was asked. */
  private readonly lifecycleWaits = new Map<string, { action: LifecycleAction; at: number }>();

  /** `/minecraft_body`: the owner only. The answer is private to them: first the reply, then a follow-up for each later line (up to the end). */
  async handleMinecraftBody(interaction: ChatInputCommandInteraction): Promise<void> {
    if (!isVoiceCastOwner(config.shannonCoreBridge.bindingsJson, interaction.user.id)) {
      await interaction.reply({ content: LIFECYCLE_TEXT.ownerOnly, ephemeral: true });
      return;
    }
    const value = interaction.options.getString('action', true);
    if (value !== 'login' && value !== 'logout') {
      await interaction.reply({ content: LIFECYCLE_TEXT.notReady.login, ephemeral: true });
      return;
    }
    await interaction.deferReply({ ephemeral: true });
    let replied = false;
    const notify: LifecycleNotify = (_done, text) => {
      const send = replied ? interaction.followUp({ content: text, ephemeral: true }) : interaction.editReply({ content: text });
      replied = true;
      void send.catch(error => logger.warn(`[ShannonLifecycle] could not answer the command: ${error instanceof Error ? error.message : String(error)}`));
    };
    await this.lifecycle().request({ action: value, via: 'discord_slash', actor: interaction.user.id, requestId: interaction.id, notify });
  }

  /** The owner's turn asked for a change of how she speaks (a voice request through the head). The speaker was confirmed as the owner by the turn. */
  private setSpeechByVoice(change: { mode?: SpeechState['mode']; rate?: SpeechState['rate'] }, by: string): void {
    if (getSpeechState().set(change, by)) logger.info(`[DcVoice] speech ${JSON.stringify(getSpeechState().get())} set by voice (${by})`, 'cyan');
  }

  /** `/voice_stop`: anybody may stop her voice (it only makes her quiet). */
  async handleVoiceStop(interaction: ChatInputCommandInteraction): Promise<void> {
    const guildId = interaction.guildId;
    const sessions = guildId && this.dcSessions.has(guildId) ? [this.dcSessions.get(guildId)] : [...this.dcSessions.values()];
    for (const session of sessions) session?.silence('slash', interaction.user.id);
    await interaction.reply({ content: '止めました。', ephemeral: true });
  }

  /** `/voice_speech`: the owner only; with neither `mode` nor `rate` it shows the current value. */
  async handleVoiceSpeech(interaction: ChatInputCommandInteraction): Promise<void> {
    if (!isVoiceCastOwner(config.shannonCoreBridge.bindingsJson, interaction.user.id)) {
      await interaction.reply({ content: SPEECH_OWNER_ONLY_NOTICE, ephemeral: true });
      return;
    }
    const speech = getSpeechState();
    const mode = speechModeFromName(interaction.options.getString('mode'));
    const rate = speechRateFromName(interaction.options.getString('rate'));
    if (mode || rate) {
      speech.set({ ...(mode ? { mode } : {}), ...(rate ? { rate } : {}) }, interaction.user.id);
      logger.info(`[DcVoice] speech ${JSON.stringify(speech.get())} set by ${interaction.user.id}`, 'cyan');
    }
    const { mode: now, rate: pace } = speech.get();
    await interaction.reply({ content: speechLabel(now, pace), ephemeral: true });
  }

  /** Puts a person at the mod into a room (the first one starts it when no call has). Never throws. */
  private async admitModPerson(person: ModPerson): Promise<void> {
    if (!config.dcVoice.enabled) return;
    try {
      const room = this.pickModRoom() ?? await this.startModOnlyRoom();
      if (!this.modHub.person(person.uuid) || this.modOwnerOf(person.uuid)) return; // gone or taken meanwhile
      if (!room) {
        logger.warn(`[ModVoice] no voice conversation to put ${person.name} in (nothing is bound to the head)`);
        this.modHub.sendHeard(person.uuid, false, HeardReason.NoRoom, NO_ROOM_TEXT);
        return;
      }
      room.admit(person);
      logger.info(`[ModVoice] ${person.name} joined ${room.conversationId} (mode ${person.mode}, mic ${person.micOk ? 'ok' : 'none'}, id ${person.id})`, 'cyan');
    } catch (error) {
      logger.warn(`[ModVoice] could not admit ${person.name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** The room that is running and a person at the mod should join: where the others at the mod are, else a call, else any. */
  private pickModRoom(): ModVoiceRoom | undefined {
    const only = config.dcVoice.modGuild ?? '';
    const rooms = [...this.modRooms.values()].filter(room => !only || room.guildId === only);
    return rooms.find(room => room.hasModPeople()) ?? rooms.find(room => room.hasDiscord()) ?? rooms[0];
  }

  private startModOnlyRoom(): Promise<ModVoiceRoom | null> {
    this.modRoomStarting ??= this.createModOnlyRoom().finally(() => { this.modRoomStarting = null; });
    return this.modRoomStarting;
  }

  /** A room with no Discord call, on the first conversation that is bound to the head (see `modTextChannelCandidates`). */
  private async createModOnlyRoom(): Promise<ModVoiceRoom | null> {
    const client = await getConfiguredShannonCoreVoiceClient();
    if (!client) return null;
    const only = config.dcVoice.modGuild ?? '';
    for (const { guildId, textChannelId } of this.modTextChannelCandidates()) {
      if (only && guildId !== only) continue;
      const existing = this.modRooms.get(guildId);
      if (existing) return existing;
      if (!client.isBound(`discord:${guildId}:${textChannelId}`)) continue;
      const { room, session } = this.buildDcRoom(guildId, textChannelId, client);
      try {
        this.dcSessions.set(guildId, session);
        session.start();
      } catch (error) {
        this.closeDcRoom(guildId);
        throw error;
      }
      this.warmRoom(client);
      this.startReplyWarmer(guildId, client);
      logger.info(`[ModVoice] voice conversation started with no Discord call: ${room.conversationId}`, 'cyan');
      return room;
    }
    return null;
  }

  /**
   * Where a voice conversation for a guild can be held, best first: the text channel of a call now, the one used last by a call in this
   * run, the one saved for a call, and then any text channel of a guild the bot can write in (the first use after a restart).
   */
  private modTextChannelCandidates(): Array<{ guildId: string; textChannelId: string }> {
    const found = new Map<string, string>();
    const add = (guildId: string, textChannelId: string | undefined) => { if (textChannelId && !found.has(guildId)) found.set(guildId, textChannelId); };
    for (const [guildId, textChannelId] of this.voiceTextChannelIds) add(guildId, textChannelId);
    for (const [guildId, textChannelId] of this.lastTextChannels) add(guildId, textChannelId);
    for (const [guildId, textChannelId] of Object.entries(this.listSavedVoiceTextChannels())) add(guildId, textChannelId);
    // The channel the owner set for her live lines is the one conversation they use for her; after a restart, with no call yet, it is the best guess.
    const live = liveTextTarget(config.minebotLive.discordChannel);
    if (live) add(live.guildId, live.channelId);
    for (const [, guild] of this.client.guilds.cache) {
      if (found.has(guild.id) || this.helpers.shouldSkipGuild(guild.id)) continue;
      const me = guild.members.me;
      const textChannel = me && guild.channels.cache.find(
        ch => ch.isTextBased() && !ch.isThread() && !ch.isVoiceBased() && ch.permissionsFor(me)?.has('SendMessages') === true,
      );
      if (textChannel && !found.has(guild.id)) logger.warn(`[ModVoice] no saved conversation for guild ${guild.id}: taking its first writable text channel (${textChannel.id}); MINEBOT_LIVE_DISCORD_CHANNEL names the right one`);
      add(guild.id, textChannel ? textChannel.id : undefined);
    }
    return [...found].map(([guildId, textChannelId]) => ({ guildId, textChannelId }));
  }

  /** The id of the guild member (not a bot) whose display name, nickname or user name is one of these (lower case). */
  private findGuildMemberId(guildId: string, lowerCaseNames: string[]): string | undefined {
    const guild = this.client.guilds.cache.get(guildId);
    if (!guild) return undefined;
    for (const member of guild.members.cache.values()) {
      if (member.user.bot) continue;
      const names = [this.helpers.getUserNickname(member.user, guildId), member.displayName, member.user.username]
        .filter((name): name is string => typeof name === 'string' && name.length > 0)
        .map(name => name.toLowerCase());
      if (names.some(name => lowerCaseNames.includes(name))) return member.id;
    }
    return undefined;
  }

  /**
   * The legacy answer (invokeGraph -> VOICEPEAK) for text that was already transcribed. Resolves when its playback
   * is over, so the next turn (or a mouth line) does not talk over it.
   */
  private async deliverLegacyVoiceText(guildId: string, textChannelId: string, voiceChannelId: string, item: TurnItem): Promise<void> {
    const guild = this.client.guilds.cache.get(guildId);
    const textChannel = this.client.channels.cache.get(textChannelId);
    const recentMessages = await this.helpers.getRecentMessages(textChannelId, 10);
    // The Minecraft UI Mod was told what was heard when the turn took this utterance (showHeard).
    deliverDiscordMessageToLlm({
      type: 'voice',
      text: item.text,
      audioBuffer: Buffer.alloc(0),
      guildId,
      guildName: guild?.name ?? '',
      channelId: textChannelId,
      channelName: textChannel && 'name' in textChannel ? String(textChannel.name) : '',
      voiceChannelId,
      userId: item.userId,
      userName: item.name,
      recentMessages,
    } as DiscordInboundMessage);
    // The legacy queue appears after filler selection; wait for it to start (max 15 s) and then to finish (max 90 s).
    const startedAt = Date.now();
    let seen = false;
    while (Date.now() - startedAt < 90_000) {
      const active = this.voiceQueues.has(guildId);
      if (active) seen = true;
      else if (seen || Date.now() - startedAt > 15_000) break;
      await new Promise<void>(resolve => setTimeout(resolve, 100));
    }
  }

  // ── Audio encoding / decoding ─────────────────────────────────────────

  decodeOpusBuffers(opusBuffers: Buffer[]): Buffer {
    if (!opusCodec) throw new Error('no opus codec (@discordjs/opus / opusscript) is available');
    const decoder = opusCodec.decoder(48000, 2);
    const pcmChunks: Buffer[] = [];

    try {
      for (const opusPacket of opusBuffers) {
        try {
          const pcm = decoder.decode(opusPacket);
          pcmChunks.push(pcm);
        } catch {
          // skip corrupted packets
        }
      }
    } finally {
      decoder.dispose();
    }

    return Buffer.concat(pcmChunks);
  }

  createWavBuffer(pcmBuffer: Buffer, sampleRate: number = 48000, channels: number = 2, bitsPerSample: number = 16): Buffer {
    const dataSize = pcmBuffer.length;
    const header = Buffer.alloc(44);

    header.write('RIFF', 0);
    header.writeUInt32LE(36 + dataSize, 4);
    header.write('WAVE', 8);
    header.write('fmt ', 12);
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20); // PCM
    header.writeUInt16LE(channels, 22);
    header.writeUInt32LE(sampleRate, 24);
    header.writeUInt32LE(sampleRate * channels * (bitsPerSample / 8), 28);
    header.writeUInt16LE(channels * (bitsPerSample / 8), 32);
    header.writeUInt16LE(bitsPerSample, 34);
    header.write('data', 36);
    header.writeUInt32LE(dataSize, 40);

    return Buffer.concat([header, pcmBuffer]);
  }

  // ── Voice processing ──────────────────────────────────────────────────

  private async processVoiceInput(pcmBuffer: Buffer, userId: string, guildId: string, textChannelId: string): Promise<void> {
    if (this.voiceProcessingLock.get(guildId)) return;
    this.voiceProcessingLock.set(guildId, true);

    try {
      const wavBuffer = this.createWavBuffer(pcmBuffer);

      const user = this.client.users.cache.get(userId);
      const nickname = user ? this.helpers.getUserNickname(user, guildId) : 'Unknown';
      const memoryZone = await getDiscordMemoryZone(guildId);

      const guild = this.client.guilds.cache.get(guildId);
      const guildName = guild?.name ?? '';
      const textChannel = this.client.channels.cache.get(textChannelId);
      const channelName = textChannel && 'name' in textChannel ? textChannel.name : '';

      const voiceConnection = this.voiceConnections.get(guildId);
      const voiceChannelId = voiceConnection?.joinConfig.channelId ?? '';

      const recentMessages = await this.helpers.getRecentMessages(textChannelId, 10);

      deliverDiscordMessageToLlm({
        type: 'voice',
        text: '',
        audioBuffer: wavBuffer,
        guildId,
        guildName,
        channelId: textChannelId,
        channelName,
        voiceChannelId,
        userId,
        userName: nickname,
        recentMessages,
      } as DiscordInboundMessage);
    } finally {
      this.voiceProcessingLock.set(guildId, false);
    }
  }

  // ── Audio playback ────────────────────────────────────────────────────

  async playAudioInVoiceChannel(guildId: string, wavBuffer: Buffer): Promise<void> {
    const player = this.audioPlayers.get(guildId);
    if (!player) {
      logger.warn('[Discord Voice] No audio player for guild');
      return;
    }

    const connection = this.voiceConnections.get(guildId);
    if (!connection || connection.state.status !== VoiceConnectionStatus.Ready) {
      logger.warn(`[Discord Voice] Connection not ready (status=${connection?.state.status ?? 'none'}), skipping playback`);
      return;
    }

    return new Promise<void>((resolve, reject) => {
      try {
        const stream = Readable.from(wavBuffer);
        const resource = createAudioResource(stream);

        logger.debug(`[Discord Voice] Playing audio: ${Math.round(wavBuffer.length / 1024)}KB buffer`);
        player.play(resource);

        player.once(AudioPlayerStatus.Idle, () => {
          logger.debug('[Discord Voice] Audio playback finished');
          resolve();
        });
        player.once('error', (err) => {
          logger.error('[Discord Voice] Playback error:', err);
          reject(err);
        });
      } catch (err) {
        reject(err);
      }
    });
  }

  private async consumeVoiceQueue(guildId: string): Promise<void> {
    const queue = this.voiceQueues.get(guildId);
    if (!queue) return;

    try {
      let isFirstPlay = true;
      while (true) {
        if (queue.buffers.length > 0) {
          if (isFirstPlay) {
            await this.updateVoiceStatusDisplay(guildId, 'speaking');
            isFirstPlay = false;
          }
          const buf = queue.buffers.shift()!;
          await this.playAudioInVoiceChannel(guildId, buf);
          continue;
        }

        if (queue.done) break;

        await new Promise<void>((resolve) => {
          queue.notify = resolve;
        });
      }

      if (queue.text) {
        const streamMsg = this.voiceStreamMessages.get(guildId);
        if (streamMsg) {
          try {
            await streamMsg.message.edit(`🔊 シャノン: ${queue.text}`);
          } catch {
            const textChannel = this.client.channels.cache.get(queue.channelId);
            if (textChannel?.isTextBased() && 'send' in textChannel) {
              await sendLongMessage(textChannel as TextChannel, `🔊 シャノン: ${queue.text}`);
            }
          }
        } else {
          const textChannel = this.client.channels.cache.get(queue.channelId);
          if (textChannel?.isTextBased() && 'send' in textChannel) {
            await sendLongMessage(textChannel as TextChannel, `🔊 シャノン: ${queue.text}`);
          }
        }
      }
    } catch (error) {
      logger.error('[Discord Voice] Queue playback error:', error);
    } finally {
      this.voiceStreamMessages.delete(guildId);
      this.voiceQueues.delete(guildId);
      await this.updateVoiceStatusDisplay(guildId, 'idle');
    }
  }

  // ── Public API (delegated from DiscordBot) ────────────────────────────

  getVoiceMode(guildId: string): 'chat' | 'minebot' {
    return this.voiceModeMap.get(guildId) ?? 'chat';
  }

  getActiveVoiceInfo(): { guildId: string; channelId: string } | null {
    // 1. ローカルMapから検索
    for (const [guildId, connection] of this.voiceConnections.entries()) {
      if (connection.state.status === VoiceConnectionStatus.Ready) {
        const channelId = connection.joinConfig.channelId;
        if (channelId) return { guildId, channelId };
      }
      logger.debug(`[Discord Voice] getActiveVoiceInfo: guild=${guildId} status=${connection.state.status} (not Ready)`);
    }

    // 2. @discordjs/voice のグローバル状態にフォールバック
    for (const [, guild] of this.client.guilds.cache) {
      const fallback = getVoiceConnection(guild.id);
      if (fallback && fallback.state.status === VoiceConnectionStatus.Ready) {
        const channelId = fallback.joinConfig.channelId;
        if (channelId) {
          logger.info(`[Discord Voice] getActiveVoiceInfo: recovered from global state guild=${guild.id}`, 'cyan');
          this.voiceConnections.set(guild.id, fallback);
          return { guildId: guild.id, channelId };
        }
      }
    }

    if (this.voiceConnections.size === 0) {
      logger.debug('[Discord Voice] getActiveVoiceInfo: voiceConnections is empty');
    }
    return null;
  }

  /**
   * voice_mode をリモートから切り替える（Minecraft 側から呼ばれる）
   * @returns 切り替え後のモード
   */
  toggleVoiceMode(): { mode: 'chat' | 'minebot'; guildId: string } | null {
    const info = this.getActiveVoiceInfo();
    if (!info) return null;
    const current = this.getVoiceMode(info.guildId);
    const next: 'chat' | 'minebot' = current === 'chat' ? 'minebot' : 'chat';
    this.voiceModeMap.set(info.guildId, next);
    logger.info(`[Discord Voice] Mode toggled remotely: ${current} -> ${next}`, 'magenta');
    return { mode: next, guildId: info.guildId };
  }

  /**
   * PTT を明示的に ON/OFF する（Minecraft 側から呼ばれる）
   */
  remotePttSet(discordNames: string[], on: boolean): { active: boolean; userName: string; blocked?: boolean; blockedBy?: string } | null {
    const info = this.getActiveVoiceInfo();
    if (!info) return null;
    const { guildId, channelId: voiceChannelId } = info;

    // OFF 要求 — 収集済み音声を即座に処理してから activeUser をクリア
    if (!on) {
      const activeUser = this.activeVoiceUsers.get(guildId);
      if (!activeUser) return { active: false, userName: '' };

      const bufferKey = `${guildId}:${activeUser}`;
      const audioBuffers = this.userAudioBuffers.get(bufferKey);
      this.userAudioBuffers.delete(bufferKey);

      const existingTimer = this.userSpeakingTimers.get(bufferKey);
      if (existingTimer) {
        clearTimeout(existingTimer);
        this.userSpeakingTimers.delete(bufferKey);
      }

      this.activeVoiceUsers.set(guildId, null);
      const userObj = this.client.users.cache.get(activeUser);
      const name = userObj ? this.helpers.getUserNickname(userObj, guildId) : 'Unknown';
      logger.info(`[Discord Voice] Remote PTT OFF: ${name}`, 'yellow');
      this.updatePttMessage(guildId, false);

      if (audioBuffers && audioBuffers.length > 0) {
        const textChannelId = this.voiceTextChannelIds.get(guildId) ?? '';
        logger.info(`[Discord Voice] PTT release: processing ${audioBuffers.length} audio chunks immediately`, 'cyan');
        (async () => {
          try {
            const pcmBuffer = this.decodeOpusBuffers(audioBuffers);
            if (pcmBuffer.length < 48000) {
              logger.debug('[Discord Voice] PTT release: audio too short, skipping');
              return;
            }
            await this.processVoiceInput(pcmBuffer, activeUser, guildId, textChannelId);
          } catch (err) {
            logger.error('[Discord Voice] PTT release processing error:', err);
          }
        })();
      }

      return { active: false, userName: name };
    }

    // ON 要求 — 既に別のユーザーがアクティブなら blocked を返す
    const activeUser = this.activeVoiceUsers.get(guildId);
    if (activeUser) {
      const userObj = this.client.users.cache.get(activeUser);
      const activeName = userObj ? this.helpers.getUserNickname(userObj, guildId) : 'Unknown';

      // 自分自身がアクティブなら正常
      const voiceChannel = this.client.channels.cache.get(voiceChannelId) as VoiceChannel | undefined;
      if (voiceChannel) {
        const lowerNames = discordNames.map(n => n.toLowerCase());
        for (const [memberId] of voiceChannel.members) {
          if (memberId === activeUser) {
            const nick = voiceChannel.members.get(memberId)?.nickname?.toLowerCase() ?? '';
            const display = voiceChannel.members.get(memberId)?.user.displayName?.toLowerCase() ?? '';
            const username = voiceChannel.members.get(memberId)?.user.username?.toLowerCase() ?? '';
            if (lowerNames.includes(nick) || lowerNames.includes(display) || lowerNames.includes(username)) {
              return { active: true, userName: activeName, blocked: false };
            }
          }
        }
      }

      logger.info(`[Discord Voice] Remote PTT blocked: ${discordNames.join(', ')} (active: ${activeName})`, 'yellow');
      return { active: true, userName: activeName, blocked: true, blockedBy: activeName };
    }

    // Discord ボイスチャンネルのメンバーから該当ユーザーを検索
    const voiceChannel = this.client.channels.cache.get(voiceChannelId) as VoiceChannel | undefined;
    if (!voiceChannel) return null;

    const lowerNames = discordNames.map(n => n.toLowerCase());
    for (const [memberId, member] of voiceChannel.members) {
      if (member.user.bot) continue;
      const nick = member.nickname?.toLowerCase() ?? '';
      const display = member.user.displayName?.toLowerCase() ?? '';
      const username = member.user.username?.toLowerCase() ?? '';
      if (lowerNames.includes(nick) || lowerNames.includes(display) || lowerNames.includes(username)) {
        this.activeVoiceUsers.set(guildId, memberId);
        const name = this.helpers.getUserNickname(member.user, guildId);
        logger.info(`[Discord Voice] Remote PTT ON: ${name} (${memberId})`, 'cyan');
        this.updatePttMessage(guildId, true, name);
        return { active: true, userName: name, blocked: false };
      }
    }

    logger.warn(`[Discord Voice] Remote PTT: matching Discord user not found for names: ${discordNames.join(', ')}`);
    return null;
  }

  async updatePttMessage(guildId: string, isActive: boolean, nickname?: string): Promise<void> {
    const pttInfo = this.voicePttMessages.get(guildId);
    if (!pttInfo) return;
    try {
      const channel = this.client.channels.cache.get(pttInfo.channelId) as TextChannel | undefined;
      if (!channel) return;
      const msg = await channel.messages.fetch(pttInfo.messageId).catch(() => null);
      if (!msg) return;
      const row = this.buildVoiceButtonRow({ isActive, nickname });
      const content = isActive
        ? `🎙️ **${nickname}** が通話中です。シャノンが音声を聞いています。`
        : `🎙️ ボイスチャンネルに参加中\n下のボタンを押すと通話が始まり、もう一度押すと終了します。`;
      await msg.edit({ content, components: [row] });
    } catch {
      /* best-effort UI update */
    }
  }
}
