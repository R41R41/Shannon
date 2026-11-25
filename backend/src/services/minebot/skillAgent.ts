import { supportedCompanionPrimaryModels } from './integration/companionPrimaryModel.js';
import { minecraftMemoryContext, MinecraftRecentHistory } from './runtime/memoryContext.js';
import { AIMessage, BaseMessage, HumanMessage } from '@langchain/core/messages';
import { MinebotVoiceChatInput } from '@shannon/common';
import fetch from 'node-fetch';
import { Vec3 } from 'vec3';
import { deliverMinebotVoiceResponseToLlm } from '../runtime/llmInboundDispatch.js';
import {
  registerMinebotChatHandler,
  registerMinebotVoiceChatHandler,
} from '../runtime/minebotInboundRegistry.js';
import { config } from '../../config/env.js';
import { LLMService } from '../llm/client.js';
import { minebotAdapter } from '../common/adapters/index.js';
import { CONFIG } from './config/MinebotConfig.js';
import AutoFaceSpeaker from './constantSkills/autoFaceSpeaker.js';
import { EventReactionSystem } from './eventReaction/EventReactionSystem.js';
import { BotEventHandler } from './events/BotEventHandler.js';
import { MinebotHttpServer } from './http/MinebotHttpServer.js';
import { MinebotTaskRuntime } from './runtime/MinebotTaskRuntime.js';
import { SkillLoader } from './skills/SkillLoader.js';
import { SkillRegistrar, getSkillRegistrar } from './skills/SkillRegistrar.js';
import { CustomBot } from './types.js';
import { sendGameChatLimited } from './utils/sendGameChatLimited.js';
import { mapBotInventoryItems } from './utils/inventorySnapshot.js';
import { ConstantSkillInfo, LLMError, SkillExecutionError } from './types/index.js';
import { WorldKnowledgeService } from './knowledge/WorldKnowledgeService.js';
import { createLogger } from '../../utils/logger.js';
import { CompanionBodyClient } from './integration/CompanionBodyClient.js';
import { readCompanionBodyToken } from './integration/companionBodyConfig.js';
import { isAddressedToShannon, isFaceTourCommand, listenToPlayerChat, playerUuidByName } from './integration/gameChat.js';
import { MinebotCompanionBody } from './integration/MinebotCompanionBody.js';
import { MinebotExpressionBridge } from './integration/expressionBridge.js';
import { createCommonFcaBody } from './integration/commonFca/createCommonFcaBody.js';
import { CommonFcaUiModBridge } from './integration/commonFca/uiModBridge.js';
import { UiModMind, mindView } from './integration/commonFca/uiModMind.js';
import { createFcaUiControls } from './integration/commonFca/uiModControls.js';
import { speakCompanionReply } from './integration/companionBodyParts.js';
import { placementFromBot, registerPlayerPlacementReader } from './integration/playerPlacement.js';
import type { CommonFcaControlLoop } from './integration/commonFca/controlLoop.js';
import { skillCategory } from './execution/SkillExecutor.js';
import {
  looksLikeSelfTestChatIntent,
  parseSelfTestSuiteFromUserMessage,
} from '../llm/graph/cognitive/selfImprove/selfTestIntent.js';

export { registerMinebotVoiceChatHandler } from '../runtime/minebotInboundRegistry.js';

const log = createLogger('Minebot:SkillAgent');

/** chatMode OFF でも処理する SelfTest / AgentFix 用チャット */
function isSelfTestSuiteChatMessage(message: string): boolean {
  return (
    message.startsWith('..agent-fix') ||
    message.startsWith('..test-all') ||
    message.startsWith('..test-smoke') ||
    message.startsWith('..test') ||
    looksLikeSelfTestChatIntent(message)
  );
}

/**
 * SkillAgent
 * Minecraftボットのスキル管理とイベント処理を統括するメインクラスあ
 * 
 * 責任:
 * - 各コンポーネントの初期化と調整
 * - チャットイベントの処理
 * - unified graph 実行を包む Minebot runtime との連携（緊急対応・UI同期）
 */
export class SkillAgent {
  private bot: CustomBot;

  // コンポーネント
  private skillLoader: SkillLoader;
  private skillRegistrar: SkillRegistrar;
  private eventHandler: BotEventHandler;
  private eventReactionSystem: EventReactionSystem;
  private httpServer: MinebotHttpServer;
  private taskRuntime: MinebotTaskRuntime;

  // 状態
  private recentHistory: MinecraftRecentHistory<BaseMessage>;
  private lastVoiceGuildId: string | null = null;
  private lastVoiceChannelId: string | null = null;
  /** Shannon's Minecraft body mode: only on the dedicated companion world (CONFIG.companionBodyFor), else null. */
  private companionBody: MinebotCompanionBody | null = null;
  private commonFcaBody: CommonFcaControlLoop | null = null;
  private fcaUiBridge: CommonFcaUiModBridge | null = null;
  /** How she feels, posted to the mod's `/mood` (the sign over her head and the mind window). */
  private uiModMind: UiModMind | null = null;
  /** The body's connection to her mind: the mod's queue controls go through it. */
  private companionClient: CompanionBodyClient | null = null;
  private readonly commonFca = process.env.MINEBOT_COMMON_FCA === 'on';

  constructor(bot: CustomBot) {
    this.bot = bot;
    this.recentHistory = new MinecraftRecentHistory(this.bot);

    // コンポーネント初期化
    this.skillLoader = new SkillLoader();
    this.skillRegistrar = getSkillRegistrar();
    this.taskRuntime = new MinebotTaskRuntime(this.bot);
    this.eventHandler = new BotEventHandler(this.bot, this.taskRuntime, this.recentHistory.messages);
    this.eventReactionSystem = new EventReactionSystem(this.bot, this.taskRuntime);
    this.httpServer = new MinebotHttpServer(this.bot, () => this.sendConstantSkills(), () => this.sendReactionSettings());
    if (!this.commonFca) this.httpServer.setTaskRuntime(this.taskRuntime);
  }

  /**
   * エージェントを起動
   */
  async startAgent() {
    try {
      log.info('🚀 Starting SkillAgent...', 'cyan');

      // スキル初期化
      const initSkillsResponse = await this.initSkills();
      if (!initSkillsResponse.success) {
        log.error(`❌ Skills initialization failed: ${initSkillsResponse.result}`);
        return { success: false, result: initSkillsResponse.result };
      }

      // Companion body mode (docs/minebot-companion-body.md): only on its dedicated world.
      this.companionBody = this.createCompanionBody();

      // チャットイベント登録
      await this.botOnChat();

      // ボットイベント登録
      this.eventHandler.registerAll();

      // 定期実行設定
      await this.setInterval();
      log.success('✅ setInterval done');

      this.registerInboundHandlers();
      log.success('✅ registerInboundHandlers done');

      const companionBody = this.companionBody;
      if (!this.commonFca) this.taskRuntime.setExecutor(companionBody
        // Her mind is told how a request it queued ended, from the run's own result.
        ? async (envelope, messages, options) => {
          const result = await LLMService.getInstance(config.isDev).invokeGraph(envelope, messages, options);
          companionBody.noteRun(envelope, result as any);
          return result;
        }
        : (envelope, messages, options) =>
          LLMService.getInstance(config.isDev).invokeGraph(envelope, messages, options),
      );
      log.success('✅ minebot task runtime connected to unified graph');

      // タスクリスト更新コールバックを設定
      this.taskRuntime.setTaskListUpdateCallback((taskListState) => {
        void this.sendTaskListState(taskListState);
      });

      // EventReactionSystem初期化
      if (!this.commonFca) await this.eventReactionSystem.initialize();
      log.success('✅ EventReactionSystem initialized');

      // 緊急イベントハンドラーを設定（EventReactionSystemを使用）
      if (!this.commonFca) this.eventHandler.setEventReactionSystem(this.eventReactionSystem);
      log.success('✅ Event reaction system registered');

      // HTTPサーバーにEventReactionSystemを設定
      if (!this.commonFca) this.httpServer.setEventReactionSystem(this.eventReactionSystem);

      // チャットメッセージコールバックを設定
      this.httpServer.setOnChatMessageCallback(async (sender: string, message: string) => {
        log.info(`💬 Processing chat from ${sender}: ${message}`, 'cyan');
        // The UI mod is the owner's own client on this machine (loopback, mod token): its name is looked up by UUID.
        const modSpeakerUuid = this.companionBody && sender !== 'system' ? playerUuidByName(this.bot.players as any, sender) : undefined;
        if (modSpeakerUuid && await this.companionBody!.answer({ uuid: modSpeakerUuid, name: sender }, message)) return;
        // No old planner fallback after unavailable/unidentified companion chat; but she says so rather than stay silent.
        if (this.commonFca) { this.tellMindUnavailable(); return; }
        // マイクラチャットと同様に処理（環境情報も渡す）
        await this.processMessage(
          sender,
          message,
          JSON.stringify(this.bot.environmentState),
          JSON.stringify(this.bot.selfState)
        );
      });

      // HTTPサーバー起動
      this.httpServer.start();
      this.companionBody?.start();
      this.wireFcaUiMod();
      this.commonFcaBody?.start();
      this.fcaUiBridge?.start();

      // UI Modにスキル情報を送信
      await this.sendConstantSkills();
      await this.sendReactionSettings();

      log.success('🎉 SkillAgent started successfully');
      return { success: true, result: 'agent started' };
    } catch (error) {
      log.error(`❌ SkillAgent startup failed`, error);
      return { success: false, result: error };
    }
  }

  /**
   * スキルを初期化
   */
  private async initSkills() {
    log.info('🔧 Initializing skills...', 'cyan');

    // スキル読み込み
    const instantResult = await this.skillLoader.loadInstantSkills(this.bot);
    if (!instantResult.success || !instantResult.skills) {
      return { success: false, result: instantResult.result };
    }
    this.bot.instantSkills = instantResult.skills;

    const constantResult = await this.skillLoader.loadConstantSkills(this.bot);
    if (!constantResult.success || !constantResult.skills) {
      return { success: false, result: constantResult.result };
    }
    this.bot.constantSkills = constantResult.skills;
    if (this.commonFca) {
      // Observation plus the existing local air safety reflex only; every physical owner shares ActionExecution.
      this.bot.constantSkills.skills = this.bot.constantSkills.getSkills().filter(skill =>
        skillCategory(skill.skillName) === 'query' || skill.skillName === 'auto-swim');
    }

    // スキル登録
    if (!this.commonFca) this.skillRegistrar.registerInstantSkills(this.bot.instantSkills);
    this.skillRegistrar.registerConstantSkills(this.bot, this.bot.constantSkills);
    if (this.commonFca) return { success: true, result: 'body skills initialized' };
    await LLMService.getInstance(config.isDev).registerMinebotTools(this.bot);
    await LLMService.getInstance(config.isDev).registerRoutineTools(this.bot);

    // SelfImprovementDaemon に bot 参照を注入（プロアクティブ・スキル生成用）
    try {
      const { SelfImprovementDaemon } = await import('../llm/graph/cognitive/selfImprove/index.js');
      SelfImprovementDaemon.getInstance().setBot(this.bot);
    } catch {
      // non-critical: SelfImprovementDaemon がなくてもスキルは動作する
    }

    return { success: true, result: 'skills initialized' };
  }

  /**
   * チャットイベントを登録
   */
  private async botOnChat() {
    if (this.companionBody) {
      // On the companion world, who spoke is the player chat packet's sender UUID: mineflayer's 'chat' event reads
      // names out of rendered text (system chat, disguised /say, nicknames) and is not listened to there.
      listenToPlayerChat(this.bot as any, speaker => {
        // The owner (by the packet's sender, as the player list names them) can look through every face before a take.
        if (!speaker.self && isFaceTourCommand(speaker.message) && speaker.name === CONFIG.resolveMinecraftName('ライ')) {
          void this.companionBody?.showFaces(line => { try { this.bot.chat(line); } catch { /* chat is only for the owner to read */ } });
          return;
        }
        void this.handleChat(speaker.self ? 'I_am_Shannon' : speaker.name, speaker.message, speaker.self ? undefined : speaker.uuid);
      });
      return;
    }
    this.bot.on('chat', async (username, message) => {
      await this.handleChat(username, message);
    });
  }

  /** One line of game chat. `speakerUuid`: from the player chat packet (companion world only). */
  private async handleChat(username: string, message: string, speakerUuid?: string) {
    // 自分の発言は記録のみ（chatMode に関わらず）
    if (username === 'I_am_Shannon') {
      const currentTime = new Date().toLocaleString('ja-JP', {
        timeZone: 'Asia/Tokyo',
      });
      const newMessage = `${currentTime} ${username}: ${message}`;
      this.recentHistory.add(new AIMessage(newMessage), true);
      return;
    }

    if (!this.bot.chatMode && !isSelfTestSuiteChatMessage(message)) {
      return;
    }

    log.info(`[${username}] ${message}`);
    if (!message) {
      return;
    }

    if (this.commonFca) {
      if (this.companionBody && speakerUuid && isAddressedToShannon(message)) {
        let answered = false;
        try { answered = await this.companionBody.answer({ uuid: speakerUuid, name: username }, message); } catch { /* told below */ }
        if (!answered) this.tellMindUnavailable();
      }
      return;
    }

    // 話しかけられたら向く（常時スキル）
    const autoFaceSpeaker = this.bot.constantSkills.getSkill('auto-face-speaker') as AutoFaceSpeaker | undefined;
    if (autoFaceSpeaker?.status) {
      await autoFaceSpeaker.onPlayerSpeak(username);
    }

    // コマンド処理
    if (await this.handleCommands(username, message)) {
      return;
    }

    // 「シャノン、」で始まるメッセージのみ処理（彼女の心とつながる世界では名前で始まる発言）
    if (this.companionBody ? !isAddressedToShannon(message) : !message.startsWith('シャノン、')) {
      return;
    }

    // 送信者情報を設定
    this.updateSenderInfo(username);

    // On a managed companion world only her mind can accept an owner request and pin its model.
    // An unavailable/unknown turn must not become a second, unpinned local execution.
    if (this.companionBody || CONFIG.companionBodyFor(this.bot.connectedServerName)) {
      let answered = false;
      try { answered = !!(this.companionBody && speakerUuid && await this.companionBody.answer({ uuid: speakerUuid, name: username }, message)); }
      catch { log.warn('MINEBOT_COMPANION_TURN_UNAVAILABLE'); }
      if (!answered) sendGameChatLimited(this.bot, 'いま心との通信を確認できない。頼みごとが届いたか分からないので、別の実行は始めない。');
      return;
    }

    // voice_mode がアクティブなら音声応答もセット
    if (this.lastVoiceGuildId && this.lastVoiceChannelId) {
      this.setupVoiceResponse(this.lastVoiceGuildId, this.lastVoiceChannelId);
    }

    // メッセージを処理
    await this.processMessage(
      username,
      message,
      JSON.stringify(this.bot.environmentState),
      JSON.stringify(this.bot.selfState),
      undefined,
      true,
    );
  }

  /** The companion body for this connection, or null (another server, or the mode off or misconfigured). */
  private createCompanionBody(): MinebotCompanionBody | null {
    const settings = CONFIG.companionBodyFor(this.bot.connectedServerName);
    if (!settings) {
      if (this.commonFca) throw new Error('COMMON_FCA_REQUIRES_COMPANION_WORLD');
      return null;
    }
    const token = readCompanionBodyToken(settings.tokenFile);
    if (!token) {
      if (this.commonFca) throw new Error('COMMON_FCA_REQUIRES_DEVICE_TOKEN');
      log.warn('Companion body mode is off for this connection: MINEBOT_COMPANION_BODY_TOKEN_FILE is unreadable or too short');
      return null;
    }
    if (this.commonFca) {
      // The task lives in the API: the mod's task tab, status card and log are drawn from the commands the body receives.
      this.fcaUiBridge = new CommonFcaUiModBridge({ baseUrl: () => CONFIG.UI_MOD_BASE_URL, log: line => log.info(line), source: this.bot as any });
      this.commonFcaBody = createCommonFcaBody(this.bot, settings, token, process.env.MINEBOT_COMMON_FCA_RENDERER_DIR, this.fcaUiBridge);
    }
    const client = new CompanionBodyClient({ baseUrl: settings.url, token, serverId: settings.serverId,
      supportedPrimaryModels: () => supportedCompanionPrimaryModels(config) });
    this.companionClient = client;
    log.info(`🫀 Companion body mode on ${settings.serverName} (serverId ${settings.serverId})`, 'cyan');
    return new MinebotCompanionBody(this.bot as any, this.taskRuntime, client, {
      serverId: settings.serverId, commonFca: this.commonFca, commonFcaBusy: () => this.commonFcaBody?.busy ?? false,
      // Owner 2026-10-26: her mind's face on her skin (ExpressionMod), and the owner's name for 「ライ氏がそばに来た」.
      expressionBridge: new MinebotExpressionBridge(this.bot as any, { baseUrl: settings.url, token, log: line => log.info(line) }),
      ownerName: () => CONFIG.resolveMinecraftName('ライ'),
      uiModBaseUrl: () => CONFIG.UI_MOD_BASE_URL,
      lineLimit: CONFIG.MINECRAFT_CHAT_MAX_CHARS,
      maxLines: 3,
      log: line => log.info(line),
    });
  }

  /**
   * Her mind did not answer (unreachable, or it failed): she says so in game chat and in the mod, so the player is not
   * left wondering whether the message arrived. Nothing else is done: the body never answers for her mind. At most one
   * line per 15 seconds, so a run of failing turns cannot flood chat (chat validation kicks follow floods).
   */
  private mindUnavailableAt = 0;
  private tellMindUnavailable(): void {
    const now = Date.now();
    if (now - this.mindUnavailableAt < 15_000) return;
    this.mindUnavailableAt = now;
    speakCompanionReply(this.bot as any, 'いま心と話せないみたい。届いたか分からないから、少ししてからもう一度話しかけてね。',
      { uiModBaseUrl: CONFIG.UI_MOD_BASE_URL, lineLimit: CONFIG.MINECRAFT_CHAT_MAX_CHARS, maxLines: 2 });
  }

  /** The mod's buttons, as the common FCA body answers them (see integration/commonFca/uiModControls.ts). */
  private wireFcaUiMod(): void {
    const bridge = this.fcaUiBridge;
    const body = this.companionBody;
    const client = this.companionClient;
    if (!this.commonFca || !bridge || !body) return;
    // Her mind's request queue is shown to the mod from the bridge, and the mod's queue controls are answered by it.
    if (client) bridge.attachQueue({ snapshot: since => client.queueSnapshot(since) });
    if (client && !this.uiModMind) {
      this.uiModMind = new UiModMind({ baseUrl: () => CONFIG.UI_MOD_BASE_URL, read: async () => mindView(await client.mind()), context: () => bridge.mindContext(),
        log: line => log.info(line) });
      this.uiModMind.start();
    }
    this.httpServer.setFcaControls(createFcaUiControls({
      say: (speaker, message) => body.answer(speaker, message),
      uuidOf: name => playerUuidByName(this.bot.players as any, name),
      humans: () => Object.keys(this.bot.players ?? {}).filter(name => name !== this.bot.username),
      abortActive: () => this.commonFcaBody?.abortActive() ?? 0,
      currentTaskId: () => bridge.currentTaskId(),
      taskList: () => bridge.taskList(),
      stopTask: taskId => body.stopTask(taskId),
      ...(client ? { queue: (op, args) => client.queue(op, args), queueView: () => bridge.queueView(), queueChanged: queue => bridge.queueChanged(queue),
        planOp: (op, node, task) => client.planOp(op, node, task) } : {}),
      log: line => log.info(line),
      tell: message => { speakCompanionReply(this.bot as any, message, { uiModBaseUrl: CONFIG.UI_MOD_BASE_URL, lineLimit: CONFIG.MINECRAFT_CHAT_MAX_CHARS, maxLines: 1 }); },
    }));
  }

  /** Ends the companion body mode for this connection (open requests are reported as run over). */
  async stopCompanionBody(): Promise<boolean> {
    this.fcaUiBridge?.stop();
    this.uiModMind?.stop();
    this.uiModMind = null;
    const released = !this.commonFcaBody || await this.commonFcaBody.stop();
    await this.companionBody?.stop('run_over');
    return released;
  }

  /**
   * コマンド処理（.. ... .../ ./スキル名 ../スキル名）
   */
  private async handleCommands(username: string, message: string): Promise<boolean> {
    // .. - InstantSkill一覧表示
    if (message === '..') {
      const skill = this.bot.instantSkills.getSkill('display-instant-skill-list');
      if (skill) await skill.run();
      return true;
    }

    // ... - ConstantSkill一覧表示
    if (message === '...') {
      const skill = this.bot.instantSkills.getSkill('display-constant-skill-list');
      if (skill) await skill.run();
      return true;
    }

    // .../ - インベントリ表示
    if (message === '.../') {
      const skill = this.bot.instantSkills.getSkill('display-inventory');
      if (skill) await skill.run();
      return true;
    }

    // ..agent-fix <説明> — CodeAgentLoop で自律修正
    if (message.startsWith('..agent-fix')) {
      const desc = message.slice('..agent-fix'.length).trim();
      if (!desc) {
        this.bot.chat('使い方: ..agent-fix <修正内容の説明>');
        return true;
      }
      this.bot.chat(`🤖 CodeAgentLoop 開始: ${desc.slice(0, 60)}...`);
      (async () => {
        try {
          const { SelfImprovementDaemon } = await import('../llm/graph/cognitive/selfImprove/index.js');
          const daemon = SelfImprovementDaemon.getInstance();
          const result = await daemon.runCodeAgentFix({ description: desc });
          this.bot.chat(
            `🤖 AgentLoop 完了: ${result.success ? '✅' : '❌'} ` +
            `${result.summary.slice(0, 80)} (files: ${result.filesChanged.length})`,
          );
        } catch (err: any) {
          this.bot.chat(`❌ AgentLoop エラー: ${err.message?.substring(0, 80)}`);
        }
      })();
      return true;
    }

    // ..test-all [--fix] - 全テストスイートを順番に実行（オーバーナイト用）
    if (message.startsWith('..test-all')) {
      const autoFix = message.includes('--fix');
      const ALL_SUITES = [
        'basic-skills',
        'info-skills',
        'movement-skills',
        'craft-skills',
        'craft-and-furnace',
        'furnace-skills',
        'block-skills',
        'inventory-skills',
        'combat-skills',
        'new-skills',
      ];
      this.bot.chat(`🌙 全テスト開始 (${ALL_SUITES.length}スイート)${autoFix ? ' [自動修正ON]' : ''}...`);
      (async () => {
        try {
          const { SelfImprovementDaemon } = await import('../llm/graph/cognitive/selfImprove/index.js');
          const daemon = SelfImprovementDaemon.getInstance();
          const report = await daemon.runMultipleSuites(ALL_SUITES, {
            autoFix,
            trigger: 'manual',
          });
          if (report) {
            const s = report.summary;
            this.bot.chat(
              `🌙 全テスト完了: ${s.totalTested}件 / ` +
              `✅${s.passed} 🔧${s.fixed} ❌${s.unfixable} ⏭️${s.skipped}`,
            );
          } else {
            this.bot.chat('⚠️ テスト実行できませんでした');
          }
        } catch (err: any) {
          this.bot.chat(`❌ テストエラー: ${err.message?.substring(0, 80)}`);
        }
      })();
      return true;
    }

    // ..test-smoke [--fix] - 超短いスモーク（smoke-skills.json のみ）
    if (message.startsWith('..test-smoke')) {
      const autoFix = message.includes('--fix');
      this.bot.chat(`⚡ スモークテスト開始${autoFix ? ' (自動修正ON)' : ''}...`);
      (async () => {
        try {
          const { SelfImprovementDaemon } = await import('../llm/graph/cognitive/selfImprove/index.js');
          const daemon = SelfImprovementDaemon.getInstance();
          const report = await daemon.runSelfTestFromFile('smoke-skills', {
            autoFix,
            trigger: 'manual',
          });
          if (report) {
            const s = report.summary;
            this.bot.chat(
              `⚡ スモーク完了: ${s.totalTested}件 / ` +
              `✅${s.passed} 🔧${s.fixed} ❌${s.unfixable} ⏭️${s.skipped}`,
            );
          } else {
            this.bot.chat('⚠️ スモーク実行できませんでした');
          }
        } catch (err: any) {
          this.bot.chat(`❌ スモークエラー: ${err.message?.substring(0, 80)}`);
        }
      })();
      return true;
    }

    // ..test（-all/-smoke 除く）/ 自然言語 / フルパス — self_test_cases の JSON スイートを実行
    const isSpecificTestCommand =
      message.startsWith('..test')
      && !message.startsWith('..test-all')
      && !message.startsWith('..test-smoke');
    if (isSpecificTestCommand || looksLikeSelfTestChatIntent(message)) {
      const parsed = parseSelfTestSuiteFromUserMessage(message);
      if (!parsed) {
        this.bot.chat(
          'テスト指定を解釈できませんでした。例: ..test basic-skills [--fix]、' +
            '.../self_test_cases/foo.json を含む文、「foo.jsonをテスト」',
        );
        return true;
      }
      const { suiteName, autoFix } = parsed;
      this.bot.chat(`🧪 テスト開始: ${suiteName}${autoFix ? ' (自動修正ON)' : ''}...`);
      (async () => {
        try {
          const { SelfImprovementDaemon } = await import('../llm/graph/cognitive/selfImprove/index.js');
          const daemon = SelfImprovementDaemon.getInstance();
          const report = await daemon.runSelfTestFromFile(suiteName, {
            autoFix,
            trigger: 'manual',
          });
          if (report) {
            const s = report.summary;
            this.bot.chat(
              `🧪 テスト完了: ${s.totalTested}件 / ` +
              `✅${s.passed} 🔧${s.fixed} ❌${s.unfixable} ⏭️${s.skipped}`,
            );
          } else {
            this.bot.chat('⚠️ テスト実行できませんでした');
          }
        } catch (err: any) {
          this.bot.chat(`❌ テストエラー: ${err.message?.substring(0, 80)}`);
        }
      })();
      return true;
    }

    // ./スキル名 - InstantSkill実行
    if (message.startsWith('./')) {
      const [skillName, ...args] = message.slice(2).split(' ');
      await this.executeInstantSkill(skillName);
      return true;
    }

    // ../スキル名 - ConstantSkillトグル
    if (message.startsWith('../')) {
      const skillName = message.slice(3);
      await this.toggleConstantSkill(skillName);
      return true;
    }

    return false;
  }

  /**
   * InstantSkillを実行
   */
  private async executeInstantSkill(skillName: string): Promise<void> {
    try {
      const skill = this.bot.instantSkills.getSkill(skillName);
      if (!skill) {
        this.bot.chat(`${skillName}は存在しません`);
        return;
      }

      if (skill.status) {
        this.bot.chat(`${skillName}を停止します`);
        skill.status = false;
        return;
      }

      const paramsResponse = await this.bot.utils.getParams(
        this.bot,
        skill.params as any
      );
      if (!paramsResponse.success) {
        this.bot.chat(`${skillName} error: ${paramsResponse.result}`);
        return;
      }

      skill.status = true;
      const response = await skill.run(...Object.values(paramsResponse.result));
      skill.status = false;

      if (!response.success) {
        log.error(`${skillName} failed: ${response.result}`);
      } else {
        log.success(`${skillName} completed: ${response.result}`);
      }
    } catch (error) {
      const skillError = new SkillExecutionError(skillName, error as Error);
      log.error(`${skillName} error: ${skillError.message}`, error);
      this.bot.chat(`${skillName} error: ${skillError.message}`);
    }
  }

  /**
   * ConstantSkillのオン/オフを切り替え
   */
  private async toggleConstantSkill(skillName: string): Promise<void> {
    const skill = this.bot.constantSkills.getSkill(skillName);
    if (!skill) {
      this.bot.chat(`${skillName}は存在しません`);
      return;
    }

    skill.status = !skill.status;
    this.bot.chat(
      `常時スキル${skillName}のステータスを${skill.status ? 'オン' : 'オフ'}にしました`
    );
    await this.sendConstantSkills();
  }

  /**
   * 送信者情報を更新
   */
  private updateSenderInfo(username: string): void {
    if (this.commonFca) return;
    this.bot.environmentState.senderName = username;

    // bot.players → bot.entities の順でプレイヤーエンティティを探す
    let position = this.bot.players[username]?.entity?.position ?? null;

    if (!position) {
      for (const e of Object.values(this.bot.entities)) {
        if (e === this.bot.entity) continue;
        if (e.type === 'player' && ((e as any).username === username || e.name === username)) {
          position = e.position;
          break;
        }
      }
    }

    if (position) {
      this.bot.environmentState.senderPosition = new Vec3(
        Number(position.x.toFixed(1)),
        Number(position.y.toFixed(1)),
        Number(position.z.toFixed(1))
      );
    } else {
      log.warn(`updateSenderInfo: ${username} のエンティティが見つかりません (players.entity=null, entities fallback失敗)`);
      this.bot.environmentState.senderPosition = null;
    }

    // 送信者の方を向く
    const faceToEntity = this.bot.instantSkills.getSkill('face-to-entity');
    if (faceToEntity) {
      faceToEntity.run(username);
    }
  }

  /**
   * FCA の音声応答コールバックをセットする
   */
  private setupVoiceResponse(guildId: string, channelId: string): void {
    this.lastVoiceGuildId = guildId;
    this.lastVoiceChannelId = channelId;
  }

  /**
   * メッセージを処理
   */
  private async processMessage(
    userName: string,
    message: string,
    environmentState?: string,
    selfState?: string,
    voiceResponseTarget?: { guildId: string; channelId: string },
    gameChat = false,
  ) {
    if (this.commonFca) return;
    try {
      const currentTime = new Date().toLocaleString('ja-JP', {
        timeZone: 'Asia/Tokyo',
      });
      const newMessage = `${currentTime} ${userName}: ${message}`;
      const requestMessages = this.recentHistory.add(new HumanMessage(newMessage), gameChat);

      const memoryContext = minecraftMemoryContext(this.bot);
      const envelope = minebotAdapter.toEnvelope({
        serverId: memoryContext?.serverId,
        worldId: memoryContext?.worldId,
        senderName: userName,
        senderId: userName,
        message,
        serverName: this.bot.connectedServerName || 'default',
        senderPosition: this.bot.environmentState.senderPosition
          ? {
              x: this.bot.environmentState.senderPosition.x,
              y: this.bot.environmentState.senderPosition.y,
              z: this.bot.environmentState.senderPosition.z,
            }
          : undefined,
        weather: this.bot.environmentState.weather,
        time: this.bot.environmentState.time,
        biome: this.bot.environmentState.biome,
        dimension: memoryContext?.dimension ?? undefined,
        bossbar: this.bot.environmentState.bossbar ?? undefined,
        botPosition: this.bot.selfState.botPosition
          ? {
              x: this.bot.selfState.botPosition.x,
              y: this.bot.selfState.botPosition.y,
              z: this.bot.selfState.botPosition.z,
            }
          : undefined,
        botHealth: Number(this.bot.health ?? 0),
        botFoodLevel: Number(this.bot.food ?? 0),
        botExperienceLevel: this.bot.selfState.botExperienceLevel,
        botTotalExperience: this.bot.selfState.botTotalExperience,
        botExperienceBarProgress: this.bot.selfState.botExperienceBarProgress,
        botHeldItem: this.bot.selfState.botHeldItem,
        lookingAt: this.bot.selfState.lookingAt?.name,
        inventory: this.bot.selfState.inventory,
        nearbyEntities: Object.values(this.bot.entities)
          .filter((entity: any) => entity?.position && entity !== this.bot.entity)
          .map((entity: any) => entity.username || entity.name || entity.type)
          .filter(Boolean)
          .slice(0, 12),
        activeFurnaces: this.bot.activeFurnaces?.filter(
          f => Date.now() - f.startedAt < 600_000, // 10分以上前のエントリは除外
        ),
        eventType: 'chat',
      });

      if (environmentState || selfState) {
        envelope.metadata = {
          ...(envelope.metadata ?? {}),
          environmentState,
          selfState,
        };
      }
      // Physical bot identity does not authorize persisting Mod/Discord voice content to world memory.
      if (!gameChat) envelope.metadata = { ...envelope.metadata, memoryDisabled: true };

      let immediateAckSent = false;

      const resumed = gameChat ? await this.taskRuntime.resumeAwaitingUserTask(message, {
        envelope,
        messages: requestMessages,
        environmentState: environmentState ?? null,
        selfState: selfState ?? null,
        onToolStarting: (toolName, args) => {
          if (immediateAckSent) return;
          const ack = this.buildImmediateToolAck(toolName, args);
          if (!ack) return;
          immediateAckSent = true;
          this.bot.chat(ack);
        },
      }) : null;
      if (resumed) {
        return;
      }

      const result = await this.taskRuntime.invoke({
        envelope,
        userMessage: message,
        messages: requestMessages,
        environmentState: environmentState ?? null,
        selfState: selfState ?? null,
        onToolStarting: (toolName, args) => {
          if (immediateAckSent) return;
          const ack = this.buildImmediateToolAck(toolName, args);
          if (!ack) return;
          immediateAckSent = true;
          this.bot.chat(ack);
        },
      });

      const graphResult = result?.graphResult;
      const responseText = graphResult?.actionPlan?.message ?? graphResult?.finalAnswer;
      if (voiceResponseTarget && responseText) {
        deliverMinebotVoiceResponseToLlm({
          guildId: voiceResponseTarget.guildId,
          channelId: voiceResponseTarget.channelId,
          responseText,
        });
      }
    } catch (error) {
      const llmError = new LLMError('message-processing', error as Error);
      log.error(`Message processing failed: ${llmError.message}`, error);
      this.bot.chat('エラーが発生しました。もう一度お試しください。');
    }
  }

  private buildImmediateToolAck(
    toolName: string,
    args?: Record<string, unknown>,
  ): string | null {
    const targetName =
      typeof args?.targetName === 'string' && args.targetName.trim()
        ? args.targetName.trim()
        : null;

    switch (toolName) {
      case 'follow-entity':
        return targetName
          ? `${targetName}のところに向かうね。`
          : '今そっちに向かうね。';
      // move-to は内部的に何度も呼ばれるためチャット不要
      case 'enter-portal':
        return '今そっちへ行ってみるね。';
      case 'flee-from':
        return 'いったん安全な場所に離れるね。';
      default:
        return null;
    }
  }

  /**
   * 定期実行タスクを設定
   */
  private async setInterval() {
    setInterval(() => {
      this.bot.emit('taskPer100ms');
    }, CONFIG.INTERVAL_100MS);

    setInterval(() => {
      this.bot.emit('taskPer1000ms');
    }, CONFIG.INTERVAL_1000MS);

    setInterval(() => {
      this.bot.emit('taskPer5000ms');
    }, CONFIG.INTERVAL_5000MS);

    // 60秒ごとにボット状態をスナップショット保存
    setInterval(() => {
      if (!this.bot.entity) return;
      const wk = WorldKnowledgeService.forServer(minecraftMemoryContext(this.bot)?.serverId);
      if (!wk) return;
      const pos = this.bot.entity.position;
      wk.recordSnapshot({
        position: { x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z) },
        health: this.bot.health ?? 0,
        food: this.bot.food ?? 0,
        dimension: (this.bot as any).game?.dimension || 'overworld',
        biome: '',
        inventory: mapBotInventoryItems(this.bot.inventory?.items() || []),
      }).catch(() => {});
    }, 60000);
  }

  /**
   * 外部からの Minebot インバウンド（チャット・音声）を gateway 経由で受ける
   */
  private registerInboundHandlers(): void {
    registerMinebotChatHandler(({ text }) => {
      if (text) {
        sendGameChatLimited(this.bot, text);
      }
    });
    // Where a person who speaks to her stands, read from the players this body can see when the voice side asks.
    registerPlayerPlacementReader(name => placementFromBot(this.bot as never, name));

    registerMinebotVoiceChatHandler(async ({ userName, message, guildId, channelId }: MinebotVoiceChatInput) => {
      const mcName = CONFIG.resolveMinecraftName(userName);
      log.info(`🎙️ Voice chat from ${userName} (MC: ${mcName}): ${message}`, 'cyan');

      this.lastVoiceGuildId = guildId;
      this.lastVoiceChannelId = channelId;

      this.updateSenderInfo(mcName);
      this.setupVoiceResponse(guildId, channelId);

      await this.processMessage(
        mcName,
        message,
        JSON.stringify(this.bot.environmentState),
        JSON.stringify(this.bot.selfState),
        { guildId, channelId },
      );
    });
  }

  /**
   * ConstantSkillsの状態をUI Modに送信
   */
  async sendConstantSkills() {
    try {
      const skills: ConstantSkillInfo[] = this.bot.constantSkills.getSkills().map((skill) => ({
        skillName: skill.skillName,
        description: skill.description,
        status: skill.status,
      }));

      await fetch(`${CONFIG.UI_MOD_BASE_URL}/constant_skills`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=UTF-8' },
        body: JSON.stringify(skills),
      });

      log.debug('📤 Constant skills sent to UI Mod');
    } catch (error) {
      log.error('❌ Failed to send constant skills', error);
    }
  }

  /**
   * 反応設定をUI Modに送信
   */
  async sendReactionSettings() {
    try {
      const settings = this.eventReactionSystem.getSettingsState();

      await fetch(`${CONFIG.UI_MOD_BASE_URL}/reaction_settings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=UTF-8' },
        body: JSON.stringify(settings),
      });

      log.debug('📤 Reaction settings sent to UI Mod');
    } catch (error) {
      log.error('❌ Failed to send reaction settings', error);
    }
  }

  /**
   * EventReactionSystemを取得
   */
  getEventReactionSystem(): EventReactionSystem {
    return this.eventReactionSystem;
  }

  /**
   * HTTPサーバーを取得
   */
  getHttpServer(): MinebotHttpServer {
    return this.httpServer;
  }

  getTaskRuntime() {
    return this.taskRuntime;
  }

  /**
   * タスクリスト状態をUI Modに送信
   */
  async sendTaskListState(taskListState: any) {
    try {
      await fetch(`${CONFIG.UI_MOD_BASE_URL}/task_list`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=UTF-8' },
        body: JSON.stringify(taskListState),
      });
      log.debug(`📤 Task list sent: tasks=${taskListState.tasks?.length || 0}, emergency=${taskListState.emergencyTask ? 'yes' : 'no'}`);
    } catch {
      // UI Mod not available — silently skip
    }
  }
}
