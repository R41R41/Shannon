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
import { config } from '../../../config/env.js';
import { notifyUiModVoiceTranscript } from '../../minebot/integration/uiModVoice.js';
import { CONFIG as MINEBOT_CONFIG } from '../../minebot/config/MinebotConfig.js';
import { VoicepeakClient } from '../../voicepeak/client.js';
import { getConfiguredShannonCoreVoiceClient } from '../../integration/configuredShannonCoreVoiceClient.js';
import { createDcVoiceStt, type DcVoiceStt } from '../../llm/voice/dcVoiceStt.js';
import { DcVoiceGuildSession, type DcVoiceGuildDeps } from './dcVoiceGuild.js';
import { EventLoopDelayLogger } from './dcVoiceMetrics.js';
import { createDiscordSpeechPlayer } from './discordSpeechPlayer.js';
import { createGameSubtitle } from './gameSubtitle.js';
import { createSpeechRecorder } from './speechRecorder.js';
import { superviseDisconnectOnce } from './voiceReconnect.js';
import { getSpeechFillerStore, NO_FILLERS } from './speechFillerStore.js';
import { formatVoiceCastReply, getVoiceTimingStats, isVoiceCastOwner, warmCallVoice } from './voiceCast.js';
import type { TurnItem } from './turnQueue.js';
import { getVoiceMouth } from './voiceMouth.js';

/** The Minecraft name of a speaker whose Discord name is in the body's table; undefined for anybody else (no guessing from the Discord name). */
export function minecraftNameOf(displayName: string, table: Record<string, string> = MINEBOT_CONFIG.DISCORD_TO_MINECRAFT_NAMES): string | undefined {
  const name = displayName.trim();
  const own = (key: string) => (Object.prototype.hasOwnProperty.call(table, key) ? table[key] : undefined);
  return own(name) ?? own(name.toLowerCase());
}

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
  private dcGeneration: Map<string, number> = new Map();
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

  constructor(client: Client, helpers: VoiceManagerHelpers) {
    this.client = client;
    this.helpers = helpers;
    registerVoiceGateway(this);
  }

  // ── Lifecycle / init ──────────────────────────────────────────────────

  /** Call once after the Discord client is ready to load fillers */
  async onReady(): Promise<void> {
    // The recorded fillers are the old voice: neither loaded nor voiced unless SHANNON_DC_VOICE_FILLER is on (owner 2026-10-21).
    if (config.dcVoice.filler) loadFillers().catch(err => logger.warn(`[Discord] Filler loading failed: ${err}`));
    if (config.dcVoice.enabled && config.dcVoice.filler) {
      void getConfiguredShannonCoreVoiceClient()
        .then(client => (client ? getSpeechFillerStore().warmUp(client) : undefined))
        .catch(err => logger.warn(`[DcVoice] filler warm-up failed: ${err}`));
    }
    await this.autoRejoinVoice().catch(err =>
      logger.warn(`[Discord Voice] Auto-rejoin failed: ${err}`)
    );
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
    const redo = changed && config.dcVoice.filler;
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

  /** True while the head-served receiver (not the legacy PTT one) owns this guild's voice input. */
  private dcHandlesInput(guildId: string): boolean {
    return this.dcSessions.has(guildId) && this.getVoiceMode(guildId) !== 'minebot';
  }

  /** Who is talking in the VC right now (empty when the head-served receiver is not running). */
  getActiveSpeakers(guildId: string): string[] {
    return this.dcSessions.get(guildId)?.tracker.speakingUsers() ?? [];
  }

  private disposeDcVoice(guildId: string): void {
    this.dcGeneration.set(guildId, (this.dcGeneration.get(guildId) ?? 0) + 1);
    const session = this.dcSessions.get(guildId);
    if (!session) return;
    this.dcSessions.delete(guildId);
    session.dispose();
  }

  private resolveVoiceUser(userId: string, guildId: string): User | undefined {
    return this.client.guilds.cache.get(guildId)?.members.cache.get(userId)?.user ?? this.client.users.cache.get(userId);
  }

  /**
   * Start the head-served receiver for this guild when everything allows it: the parent switch is on, the head's
   * URL/token are configured, and this conversation (discord:<guild>:<text channel>) is bound. Otherwise nothing
   * changes and the legacy receiver below keeps the voice input. Never throws.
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
      const voiceChannelId = connection.joinConfig.channelId ?? '';
      const openMic = config.dcVoice.openMic;
      const dcStt: DcVoiceStt = createDcVoiceStt({ client }); // the head transcribes (Groq); an older head (404) falls back to Whisper in the body
      const voicepeak = VoicepeakClient.getInstance();
      const recorder = createSpeechRecorder(config.dcVoice.recordDir
        ? { dir: config.dcVoice.recordDir, maxBytes: config.dcVoice.recordMaxMb * 1024 * 1024, log: (line) => logger.warn(line) }
        : null);
      const session = new DcVoiceGuildSession({
        guildId,
        textChannelId,
        voiceChannelId,
        title: () => {
          const channel = this.client.channels.cache.get(textChannelId);
          return channel && 'name' in channel && typeof channel.name === 'string' ? channel.name : undefined;
        },
        receiver: connection.receiver as unknown as DcVoiceGuildDeps['receiver'],
        endBehaviorAfterSilence: EndBehaviorType.AfterSilence,
        decodeOpus: (packets) => this.decodeOpusBuffers(packets),
        isBot: (userId) => this.resolveVoiceUser(userId, guildId)?.bot === true,
        displayName: (userId) => {
          const user = this.resolveVoiceUser(userId, guildId);
          return user ? this.helpers.getUserNickname(user, guildId) : 'Unknown';
        },
        humanIds: () => {
          const channel = this.client.channels.cache.get(voiceChannelId);
          if (!channel || !('members' in channel)) return [];
          return [...(channel.members as Map<string, GuildMember>).values()]
            .filter(member => !member.user.bot)
            .map(member => member.id);
        },
        shouldListen: (userId) => this.getVoiceMode(guildId) !== 'minebot'
          && (openMic || this.activeVoiceUsers.get(guildId) === userId),
        player: createDiscordSpeechPlayer(audioPlayer, {
          // What she says is also a line in the game (the UI mod's chat) and, when a folder is set, a file of her voice alone.
          onSegment: createGameSubtitle({ baseUrl: () => MINEBOT_CONFIG.UI_MOD_BASE_URL }),
          ...(recorder ? { onSessionEnd: (audio) => recorder.handle(audio) } : {}),
        }),
        minecraftName: (displayName) => minecraftNameOf(displayName),
        client,
        fillers: config.dcVoice.filler ? getSpeechFillerStore() : NO_FILLERS,
        stt: dcStt,
        voicepeakWav: (text) => voicepeak.synthesize(text),
        legacy: (item) => this.deliverLegacyVoiceText(guildId, textChannelId, voiceChannelId, item),
        postText: (text) => { void this.postTranscriptMessage(textChannelId, text); },
        mouth: config.dcVoice.mouth ? getVoiceMouth() : null,
        backchannel: config.dcVoice.backchannel,
        bargeIn: config.dcVoice.bargeIn,
        loopMonitor: VoiceManager.dcLoopMonitor,
        log: (line) => logger.info(line, 'cyan'),
        warn: (line) => logger.warn(line),
      });
      this.dcSessions.set(guildId, session);
      session.start();
      // The fillers being voiced warm the voice up already; the head voices only four at once, so no further sound is asked then.
      const fillersLoading = config.dcVoice.filler && getSpeechFillerStore().size === 0;
      if (config.dcVoice.filler) void getSpeechFillerStore().warmUp(client).catch(() => undefined);
      // The call voice's choice is read now, so a failure of her voice before the first answer is known not to go to VOICEPEAK.
      void client.voiceCast().catch(() => undefined);
      // Joining the call: the voice's first connection is made now, not when the first person is waiting for an answer.
      if (!fillersLoading) void warmCallVoice(client);
      logger.info(`[DcVoice] head-served voice started: ${conversationId} (openMic=${openMic}, mouth=${config.dcVoice.mouth})`, 'cyan');
    } catch (error) {
      logger.warn(`[DcVoice] could not start (legacy voice path stays): ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * The legacy answer (invokeGraph -> VOICEPEAK) for text that was already transcribed. Resolves when its playback
   * is over, so the next turn (or a mouth line) does not talk over it.
   */
  private async deliverLegacyVoiceText(guildId: string, textChannelId: string, voiceChannelId: string, item: TurnItem): Promise<void> {
    const guild = this.client.guilds.cache.get(guildId);
    const textChannel = this.client.channels.cache.get(textChannelId);
    const recentMessages = await this.helpers.getRecentMessages(textChannelId, 10);
    // The old path hands over text it did not hear itself, so the Minecraft UI Mod is told here, as the old Whisper step would have.
    void notifyUiModVoiceTranscript({ text: item.text, discordName: item.name, mode: this.getVoiceMode(guildId) });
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
