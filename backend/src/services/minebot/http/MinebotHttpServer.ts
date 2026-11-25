import express, { Application } from 'express';
import { requireMachineToken } from '../../../routes/httpSurface.js';
import { Server } from 'http';
import { createLogger } from '../../../utils/logger.js';
import { CONFIG } from '../config/MinebotConfig.js';
import { DEFAULT_HOSTILE_DETECTION } from '../eventReaction/types.js';

const log = createLogger('Minebot:HTTP');
import { EventReactionSystem } from '../eventReaction/EventReactionSystem.js';
import type { MinebotTaskRuntime } from '../runtime/MinebotTaskRuntime.js';
import { isPlayerName, parseBotCommand, type FcaUiControls, type UiControlResult } from '../integration/commonFca/uiModControls.js';
import type { QueueOp } from '../integration/CompanionBodyClient.js';
import { SkillLoader } from '../skills/SkillLoader.js';
import { CustomBot } from '../types.js';
import {
    ApiResponse,
    ConstantSkillSwitchRequest,
    HttpServerError,
    ThrowItemRequest,
} from '../types/index.js';

// 反応設定の更新リクエスト型
interface ReactionSettingUpdateRequest {
    eventType?: string;
    enabled?: boolean;
    probability?: number;
    hostileDetection?: {
        criticalDistance?: number;
        detectionDistance?: number;
        multiMobCriticalCount?: number;
    };
}

// チャットメッセージリクエスト型
interface ChatMessageRequest {
    sender: string;
    message: string;
}

export interface MinebotHttpServerOptions {
    /** The bearer token the UI mod must send. Defaults to MINEBOT_API_TOKEN, read on every request. */
    machineToken?: () => string;
    /**
     * Refuse changes to constant skills and reaction settings. They are written to the shared saves files,
     * which an isolated lab run must neither change nor be changed by in the middle of a run.
     */
    settingsLocked?: boolean;
}

const QUEUE_OPS: readonly string[] = ['add', 'delete', 'move', 'start', 'stop', 'cancel', 'hold', 'resume'];
const SETTING_PATHS = ['/constant_skill_switch', '/reaction_setting_update', '/reaction_settings_reset'];

/**
 * MinebotHttpServer
 * Express APIサーバーの管理を担当
 */
export class MinebotHttpServer {
    private app: Application;
    private server: Server | null = null;
    private bot: CustomBot;
    private skillLoader: SkillLoader;
    private sendConstantSkillsCallback: () => Promise<void>;
    private sendReactionSettingsCallback: () => Promise<void>;
    private onChatMessageCallback: ((sender: string, message: string) => Promise<void>) | null = null;
    private eventReactionSystem: EventReactionSystem | null = null;
    private taskRuntime: MinebotTaskRuntime | null = null;
    /** Set when the body is the common FCA one: the mod's buttons then go to her mind (see uiModControls.ts). */
    private fca: FcaUiControls | null = null;
    private options: MinebotHttpServerOptions;

    constructor(
        bot: CustomBot,
        sendConstantSkillsCallback: () => Promise<void>,
        sendReactionSettingsCallback?: () => Promise<void>,
        options: MinebotHttpServerOptions = {}
    ) {
        this.bot = bot;
        this.skillLoader = new SkillLoader();
        this.sendConstantSkillsCallback = sendConstantSkillsCallback;
        this.sendReactionSettingsCallback = sendReactionSettingsCallback || (async () => { });
        this.options = options;
        this.app = express();
        this.setupMiddleware();
        this.registerEndpoints();
    }

    /**
     * チャットメッセージコールバックを設定
     */
    setOnChatMessageCallback(callback: (sender: string, message: string) => Promise<void>): void {
        this.onChatMessageCallback = callback;
    }

    /**
     * EventReactionSystemを設定
     */
    setEventReactionSystem(system: EventReactionSystem): void {
        this.eventReactionSystem = system;
    }

    setTaskRuntime(taskRuntime: MinebotTaskRuntime): void {
        this.taskRuntime = taskRuntime;
    }

    /** The common FCA body has no task runtime, planner or always-on skills: the mod's controls are answered here. */
    setFcaControls(controls: FcaUiControls): void {
        this.fca = controls;
    }

    /** The old runtime's /chat_message: answers when the message has been handled. */
    private async legacyChatMessage(req: any, res: any): Promise<void> {
        try {
            const { sender, message } = req.body as ChatMessageRequest;
            log.info(`💬 Chat from ${sender}: ${message}`);

            if (this.onChatMessageCallback) {
                await this.onChatMessageCallback(sender, message);
            }

            const response: ApiResponse = {
                success: true,
                result: 'Message received'
            };
            res.status(200).json(response);
        } catch (error) {
            const httpError = new HttpServerError('/chat_message', 500, error as Error);
            log.error('/chat_message エラー', httpError);
            res.status(500).json({
                success: false,
                result: httpError.message,
            });
        }
    }

    private async fcaTaskAction(req: any, res: any, action: 'delete' | 'prioritize'): Promise<void> {
        const { taskId, sender } = req.body ?? {};
        if (typeof taskId !== 'string' || !taskId) { res.status(400).json({ success: false, result: 'taskId is required' }); return; }
        this.fcaReply(res, await this.fca!.taskAction(action, taskId, isPlayerName(sender) ? sender : undefined));
    }

    private fcaReply(res: any, result: UiControlResult): void {
        res.status(result.status ?? (result.success ? 200 : 400)).json({ success: result.success, result: result.result, ...(result.queue ? { queue: result.queue } : {}) });
    }

    /** What the FCA body cannot do at all (the settings of the old runtime): said once, so the mod does not retry. */
    private fcaRefuses(res: any, what: string): void {
        res.status(409).json({ success: false, result: `${what} is decided by her mind in the common FCA body` });
    }

    /**
     * ミドルウェアの設定
     */
    private setupMiddleware(): void {
        this.app.use(requireMachineToken(this.options.machineToken ?? (() => process.env.MINEBOT_API_TOKEN ?? '')));
        this.app.use(express.json({ limit: '64kb' }));
        if (this.options.settingsLocked) {
            this.app.use(SETTING_PATHS, (req: any, res: any) => {
                // The UI shows the state it is sent, so it is resent as it stands.
                void (req.baseUrl === '/constant_skill_switch' ? this.sendConstantSkillsCallback() : this.sendReactionSettingsCallback());
                res.status(403).json({ success: false, result: 'settings are fixed for this run' });
            });
        }
    }

    /**
     * エンドポイントの登録
     */
    private registerEndpoints(): void {
        // アイテム投げ捨てエンドポイント
        this.app.post('/throw_item', async (req: any, res: any) => {
            if (this.fca) {
                const { itemName, count = 1, sender } = (req.body ?? {}) as Partial<ThrowItemRequest> & { sender?: unknown };
                if (typeof itemName !== 'string' || !itemName.trim() || itemName.length > 80 || !Number.isFinite(Number(count))) {
                    return res.status(400).json({ success: false, result: 'itemName and count are required' });
                }
                return this.fcaReply(res, await this.fca.giveItem(itemName.trim(), Number(count), isPlayerName(sender) ? sender : undefined));
            }
            try {
                const { itemName, count = 1 } = req.body as ThrowItemRequest;
                const dropItem = this.bot.instantSkills.getSkill('drop-item');
                if (!dropItem) {
                    const response: ApiResponse = { success: false, result: 'drop-item skill not found' };
                    return res.status(404).json(response);
                }

                // minecraft:oak_log -> oak_log の形式変換
                const cleanItemName = itemName.includes(':') ? itemName.split(':')[1] : itemName;
                const result = await dropItem.run(cleanItemName, count);

                log.info(`📦 アイテムドロップ: ${cleanItemName} → ${result.result}`);
                const response: ApiResponse = { success: result.success, result: result.result };
                res.status(200).json(response);
            } catch (error) {
                const httpError = new HttpServerError('/throw_item', 500, error as Error);
                log.error('/throw_item エラー', httpError);
                const response: ApiResponse = {
                    success: false,
                    result: httpError.message,
                    error: httpError.code
                };
                res.status(500).json(response);
            }
        });

        // コンスタントスキル切り替えエンドポイント
        this.app.post('/constant_skill_switch', async (req: any, res: any) => {
            if (this.fca) {
                const { skillName, status, sender } = (req.body ?? {}) as Partial<ConstantSkillSwitchRequest> & { sender?: unknown };
                if (typeof skillName !== 'string') return res.status(400).json({ success: false, result: 'skillName is required' });
                const result = await this.fca.switchSkill(skillName, String(status) === 'true', isPlayerName(sender) ? sender : undefined);
                void this.sendConstantSkillsCallback();
                return this.fcaReply(res, result);
            }
            try {
                const { skillName, status } = req.body as ConstantSkillSwitchRequest;
                const constantSkill = this.bot.constantSkills.getSkill(skillName);
                if (!constantSkill) {
                    return res
                        .status(404)
                        .json({ success: false, result: 'constant skill not found' });
                }

                constantSkill.status = status === 'true';

                // JSONファイルを更新
                const savedSkills = this.skillLoader.loadConstantSkillsState();

                // 既存のスキルを更新または新規追加
                const existingSkillIndex = savedSkills.findIndex(
                    (s) => s.skillName === skillName
                );
                if (existingSkillIndex !== -1) {
                    savedSkills[existingSkillIndex].status = constantSkill.status;
                } else {
                    savedSkills.push({
                        skillName: skillName,
                        status: constantSkill.status,
                    });
                }

                // JSONファイルに保存
                this.skillLoader.saveConstantSkillsState(
                    savedSkills.map(s => {
                        const skill = this.bot.constantSkills.getSkill(s.skillName);
                        return skill || ({ skillName: s.skillName, status: s.status } as any);
                    })
                );

                // auto-followスキルの特別処理
                if (skillName === 'auto-follow') {
                    if (constantSkill.status) {
                        const autoFollow = this.bot.constantSkills.getSkill('auto-follow');
                        if (autoFollow) {
                            const players = Object.values(this.bot.entities).filter(
                                (entity) =>
                                    entity.name === 'player' &&
                                    entity.username !== this.bot.username
                            );
                            const nearestPlayer = players.sort(
                                (a, b) =>
                                    a.position.distanceTo(this.bot.entity.position) -
                                    b.position.distanceTo(this.bot.entity.position)
                            )[0];
                            if (nearestPlayer) {
                                autoFollow.run(nearestPlayer.username);
                            }
                        }
                    } else {
                        const autoFollow = this.bot.constantSkills.getSkill('auto-follow');
                        if (autoFollow) {
                            autoFollow.status = false;
                        }
                    }
                }

                const response: ApiResponse = { success: true, result: 'constant skill status updated' };
                res.status(200).json(response);
            } catch (error) {
                const httpError = new HttpServerError('/constant_skill_switch', 500, error as Error);
                log.error('/constant_skill_switch エラー', httpError);
                const response: ApiResponse = {
                    success: false,
                    result: httpError.message,
                    error: httpError.code
                };
                res.status(500).json(response);
            } finally {
                await this.sendConstantSkillsCallback();
            }
        });

        // 反応設定更新エンドポイント
        this.app.post('/reaction_setting_update', async (req: any, res: any) => {
            if (this.fca) return this.fcaRefuses(res, 'how she reacts');
            try {
                const { eventType, enabled, probability, hostileDetection } =
                    req.body as ReactionSettingUpdateRequest;

                if (this.eventReactionSystem) {
                    if (typeof eventType === 'string' && eventType.length > 0) {
                        this.eventReactionSystem.updateConfig(eventType as any, {
                            enabled,
                            probability,
                        });
                        log.info(
                            `📝 反応設定更新: ${eventType} → enabled=${enabled}, probability=${probability}`
                        );
                    }
                    if (hostileDetection && typeof hostileDetection === 'object') {
                        this.eventReactionSystem.updateHostileDetection(hostileDetection);
                        log.info(`📝 敵接近検知パラメータ更新: ${JSON.stringify(hostileDetection)}`);
                    }
                }

                const response: ApiResponse = {
                    success: true,
                    result: `reaction setting updated`,
                    data: { eventType, enabled, probability, hostileDetection }
                };
                res.status(200).json(response);
            } catch (error) {
                const httpError = new HttpServerError('/reaction_setting_update', 500, error as Error);
                log.error('/reaction_setting_update エラー', httpError);
                const response: ApiResponse = {
                    success: false,
                    result: httpError.message,
                    error: httpError.code
                };
                res.status(500).json(response);
            } finally {
                await this.sendReactionSettingsCallback();
            }
        });

        // 反応設定リセットエンドポイント
        this.app.post('/reaction_settings_reset', async (req: any, res: any) => {
            if (this.fca) return this.fcaRefuses(res, 'how she reacts');
            try {
                // EventReactionSystemで設定をリセット
                if (this.eventReactionSystem) {
                    this.eventReactionSystem.resetConfigs();
                    log.info('📝 反応設定をリセットしました');
                }

                const response: ApiResponse = {
                    success: true,
                    result: 'reaction settings reset'
                };
                res.status(200).json(response);
            } catch (error) {
                const httpError = new HttpServerError('/reaction_settings_reset', 500, error as Error);
                log.error('/reaction_settings_reset エラー', httpError);
                const response: ApiResponse = {
                    success: false,
                    result: httpError.message,
                    error: httpError.code
                };
                res.status(500).json(response);
            } finally {
                await this.sendReactionSettingsCallback();
            }
        });

        // 反応設定取得エンドポイント（GET）
        this.app.get('/reaction_settings', async (req: any, res: any) => {
            try {
                // EventReactionSystemから設定を取得
                if (this.eventReactionSystem) {
                    const settings = this.eventReactionSystem.getSettingsState();
                    res.status(200).json({
                        reactions: settings.reactions,
                        hostileDetection: settings.hostileDetection,
                        constantSkills: [], // 常時スキルは常時スキルタブで管理
                    });
                } else {
                    // EventReactionSystemがまだ設定されていない場合はデフォルト設定
                    const reactions = [
                        { eventType: 'player_facing', enabled: true, probability: 30, idleOnly: true, reactionType: 'task' },
                        { eventType: 'player_speak', enabled: true, probability: 100, idleOnly: false, reactionType: 'task' },
                        { eventType: 'hostile_approach', enabled: true, probability: 100, idleOnly: false, reactionType: 'task' },
                        { eventType: 'item_obtained', enabled: true, probability: 30, idleOnly: true, reactionType: 'task' },
                        { eventType: 'time_change', enabled: true, probability: 30, idleOnly: false, reactionType: 'task' },
                        { eventType: 'weather_change', enabled: true, probability: 30, idleOnly: false, reactionType: 'task' },
                        { eventType: 'biome_change', enabled: true, probability: 50, idleOnly: false, reactionType: 'task' },
                        { eventType: 'teleported', enabled: true, probability: 100, idleOnly: false, reactionType: 'task' },
                        { eventType: 'damage', enabled: true, probability: 100, idleOnly: false, reactionType: 'task' },
                        { eventType: 'suffocation', enabled: true, probability: 100, idleOnly: false, reactionType: 'emergency' },
                    ];
                    res.status(200).json({
                        reactions,
                        hostileDetection: { ...DEFAULT_HOSTILE_DETECTION },
                        constantSkills: [],
                    });
                }
            } catch (error) {
                const httpError = new HttpServerError('/reaction_settings', 500, error as Error);
                log.error('/reaction_settings エラー', httpError);
                res.status(500).json({
                    success: false,
                    result: httpError.message,
                });
            }
        });

        // チャットメッセージエンドポイント
        // Answers at once: her mind takes seconds to reply, and her words reach the mod through /bot_chat. Holding the
        // request open would stall the mod's backend thread (read timeout 10 s) and repeat the message on a timeout.
        this.app.post('/chat_message', (req: any, res: any) => {
            if (!this.fca) return this.legacyChatMessage(req, res);
            const { sender, message } = (req.body ?? {}) as Partial<ChatMessageRequest>;
            if (!isPlayerName(sender) || typeof message !== 'string' || !message.trim() || message.length > 256) {
                return res.status(400).json({ success: false, result: 'sender and message are required' });
            }
            if (!this.onChatMessageCallback) return res.status(503).json({ success: false, result: 'Chat callback not set' });
            log.info(`💬 Chat from ${sender}: ${message}`);
            res.status(202).json({ success: true, result: 'Message accepted' } satisfies ApiResponse);
            this.onChatMessageCallback(sender, message.trim()).catch((error) => {
                log.error('/chat_message processing failed', new HttpServerError('/chat_message', 500, error as Error));
            });
        });

        // The mod's quick orders (stop, follow, come, resume, cancel): fixed words to her mind. Only the FCA body has
        // this route; the old runtime answers 404, which the mod reads as "use the older endpoints".
        this.app.post('/bot_command', async (req: any, res: any) => {
            if (!this.fca) return res.status(404).json({ success: false, result: 'not supported' });
            const { command, sender } = (req.body ?? {}) as { command?: unknown; sender?: unknown };
            const parsed = parseBotCommand(command);
            if (!parsed || !isPlayerName(sender)) return res.status(400).json({ success: false, result: 'command and sender are required' });
            try {
                log.info(`🎮 Command ${parsed} from ${sender}`);
                this.fcaReply(res, await this.fca.command(parsed, sender));
            } catch (error) {
                const httpError = new HttpServerError('/bot_command', 500, error as Error);
                log.error('/bot_command エラー', httpError);
                res.status(500).json({ success: false, result: httpError.message });
            }
        });

        // タスクリスト取得エンドポイント
        this.app.get('/task_list', async (req: any, res: any) => {
            if (this.fca) return res.status(200).json(this.fca.taskList());
            try {
                if (!this.taskRuntime) {
                    return res.status(200).json({ tasks: [], emergencyTask: null, currentTaskId: null });
                }
                const taskListState = this.taskRuntime.getTaskListState();
                res.status(200).json(taskListState);
            } catch (error) {
                const httpError = new HttpServerError('/task_list', 500, error as Error);
                log.error('/task_list エラー', httpError);
                res.status(500).json({ success: false, result: httpError.message });
            }
        });

        // The request queue of her mind (the mod's queue tab): one route for every operation. Only the FCA body has it; the old runtime answers 404.
        this.app.post('/queue', async (req: any, res: any) => {
            if (!this.fca) return res.status(404).json({ success: false, result: 'not supported' });
            const { op, id, before, goal, placement, requestId, sender } = (req.body ?? {}) as Record<string, unknown>;
            if (typeof op !== 'string' || !QUEUE_OPS.includes(op as QueueOp)) return res.status(400).json({ success: false, result: 'op is required' });
            if (placement !== undefined && placement !== null && placement !== '' && placement !== 'end' && placement !== 'next' && placement !== 'now') {
                return res.status(400).json({ success: false, result: 'placement is end, next or now' });
            }
            try {
                this.fcaReply(res, await this.fca.queueAction(op as QueueOp, {
                    ...(typeof id === 'string' && id ? { id: id.slice(0, 64) } : {}),
                    ...(typeof before === 'string' ? { before: before.slice(0, 64) } : before === null ? { before: null } : {}),
                    ...(typeof goal === 'string' ? { goal } : {}),
                    ...(placement === 'end' || placement === 'next' || placement === 'now' ? { placement } : {}),
                    ...(typeof requestId === 'string' && requestId ? { requestId: requestId.slice(0, 64) } : {}),
                }, isPlayerName(sender) ? sender : undefined));
            } catch (error) {
                const httpError = new HttpServerError('/queue', 500, error as Error);
                log.error('/queue エラー', httpError);
                res.status(500).json({ success: false, result: httpError.message });
            }
        });

        // The owner's hand on one node of the plan of a request (the mod's task tab: skip, hold, put back). The head does the work; only the FCA body has this route.
        this.app.post('/plan_op', async (req: any, res: any) => {
            if (!this.fca) return res.status(404).json({ success: false, result: 'not supported' });
            const { op, node, taskId, sender } = (req.body ?? {}) as Record<string, unknown>;
            if (op !== 'skip' && op !== 'hold' && op !== 'resume') return res.status(400).json({ success: false, result: 'op is skip, hold or resume' });
            if (typeof node !== 'string' || !node.trim() || node.length > 200) return res.status(400).json({ success: false, result: 'node is required' });
            try {
                this.fcaReply(res, await this.fca.planAction(op, node, typeof taskId === 'string' && taskId ? taskId.slice(0, 64) : undefined, isPlayerName(sender) ? sender : undefined));
            } catch (error) {
                const httpError = new HttpServerError('/plan_op', 500, error as Error);
                log.error('/plan_op エラー', httpError);
                res.status(500).json({ success: false, result: httpError.message });
            }
        });

        // タスク削除エンドポイント
        this.app.post('/task_delete', async (req: any, res: any) => {
            if (this.fca) return this.fcaTaskAction(req, res, 'delete');
            try {
                const { taskId } = req.body;
                if (!taskId) {
                    return res.status(400).json({ success: false, result: 'taskId is required' });
                }

                if (!this.taskRuntime) {
                    return res.status(400).json({ success: false, result: 'Task runtime not initialized' });
                }

                const queueIds = this.taskRuntime.getTaskListState().tasks.map((t: any) => t.id);
                const emergencyId = this.taskRuntime.getTaskListState().emergencyTask?.id;
                log.info(`/task_delete taskId=${taskId}, queueIds=[${queueIds.join(',')}], emergencyId=${emergencyId ?? 'none'}`);

                const result = this.taskRuntime.removeTask(taskId);
                log.info(`/task_delete result: ${JSON.stringify(result)}`);
                res.status(200).json(result);
            } catch (error) {
                const httpError = new HttpServerError('/task_delete', 500, error as Error);
                log.error('/task_delete エラー', httpError);
                res.status(500).json({ success: false, result: httpError.message });
            }
        });

        // タスク優先実行エンドポイント
        this.app.post('/task_prioritize', async (req: any, res: any) => {
            if (this.fca) return this.fcaTaskAction(req, res, 'prioritize');
            try {
                const { taskId } = req.body;
                if (!taskId) {
                    return res.status(400).json({ success: false, result: 'taskId is required' });
                }

                if (!this.taskRuntime) {
                    return res.status(400).json({ success: false, result: 'Task runtime not initialized' });
                }

                const result = this.taskRuntime.prioritizeTask(taskId);
                res.status(200).json(result);
            } catch (error) {
                const httpError = new HttpServerError('/task_prioritize', 500, error as Error);
                log.error('/task_prioritize エラー', httpError);
                res.status(500).json({ success: false, result: httpError.message });
            }
        });

        // タスク続行エンドポイント（ShannonUI Mod の「続行」ボタンから）
        this.app.post('/task_continue', async (req: any, res: any) => {
            if (this.fca) {
                const { sender, taskId } = (req.body ?? {}) as { sender?: unknown; taskId?: unknown };
                // A request named: that one is resumed (from held or stopped). None: the list is started (the first that waits begins).
                if (typeof taskId === 'string' && taskId) {
                    const resumed = await this.fca.queueAction('resume', { id: taskId.slice(0, 64) }, isPlayerName(sender) ? sender : undefined);
                    // Her mind has no queue, could not be reached, or does not know the row (an older one's): the button means what it meant before.
                    if (resumed.status !== 501 && resumed.status !== 503 && resumed.status !== 404) return this.fcaReply(res, resumed);
                }
                // The mod sends no name here: with exactly one other player on the server it is that player.
                return this.fcaReply(res, await this.fca.command('RESUME', isPlayerName(sender) ? sender : ''));
            }
            try {
                const { taskId } = req.body;
                log.info(`▶ /task_continue: taskId=${taskId ?? '(current)'}`);

                if (!this.taskRuntime) {
                    return res.status(400).json({ success: false, result: 'Task runtime not initialized' });
                }

                if (this.onChatMessageCallback) {
                    await this.onChatMessageCallback('system', '続けて');
                } else {
                    return res.status(400).json({ success: false, result: 'Chat callback not set' });
                }

                const response: ApiResponse = { success: true, result: 'Task continuation triggered' };
                res.status(200).json(response);
            } catch (error) {
                const httpError = new HttpServerError('/task_continue', 500, error as Error);
                log.error('/task_continue エラー', httpError);
                res.status(500).json({ success: false, result: httpError.message });
            }
        });

        // voice_mode 切り替え（Minecraft側から）
        this.app.post('/voice_mode', async (_req: any, res: any) => {
            try {
                log.info('🎙️ /voice_mode リクエスト受信', 'magenta');
                const { DiscordBot } = await import('../../discord/client.js');
                const result = DiscordBot.getInstance().toggleVoiceMode();
                if (!result) {
                    log.warn('🎙️ /voice_mode: ボイスチャンネル未接続のため切り替え不可');
                    res.status(200).json({ success: false, result: 'ボイスチャンネル未接続' });
                    return;
                }
                const label = result.mode === 'minebot' ? 'Minebot' : 'Chat';
                log.info(`🎙️ Voice mode toggled to ${label} from Minecraft`, 'magenta');
                res.status(200).json({ success: true, result: label, mode: result.mode });
            } catch (error) {
                const httpError = new HttpServerError('/voice_mode', 500, error as Error);
                log.error('/voice_mode エラー', httpError);
                res.status(500).json({ success: false, result: httpError.message });
            }
        });

        // PTT（Minecraft側から、押してる間ON/離したらOFF）
        this.app.post('/voice_ptt', async (req: any, res: any) => {
            try {
                const { mcUsername, action } = req.body as { mcUsername?: string; action?: 'on' | 'off' };
                log.info(`🎙️ /voice_ptt リクエスト受信: mcUsername=${mcUsername ?? '(empty)'}, action=${action ?? '(empty)'}`, 'magenta');
                if (!mcUsername) {
                    res.status(400).json({ success: false, result: 'mcUsername required' });
                    return;
                }
                const discordNames = CONFIG.resolveDiscordNames(mcUsername);
                if (discordNames.length === 0) {
                    discordNames.push(mcUsername);
                }
                const { DiscordBot } = await import('../../discord/client.js');
                const result = DiscordBot.getInstance().remotePttSet(discordNames, action === 'on');
                if (!result) {
                    log.warn(`🎙️ /voice_ptt: ボイスチャンネル未接続 or ユーザー不明 (discordNames=[${discordNames.join(', ')}])`);
                    res.status(200).json({ success: false, result: 'ボイスチャンネル未接続 or ユーザー不明' });
                    return;
                }
                if (result.blocked) {
                    log.info(`🎙️ Remote PTT blocked: ${mcUsername} (${result.blockedBy} が通話中)`, 'yellow');
                    res.status(200).json({
                        success: false,
                        blocked: true,
                        blockedBy: result.blockedBy,
                        result: `${result.blockedBy} が通話中のため待機してください`,
                    });
                    return;
                }
                log.info(`🎙️ Remote PTT ${result.active ? 'ON' : 'OFF'}: ${result.userName}`, result.active ? 'cyan' : 'yellow');
                res.status(200).json({ success: true, active: result.active, userName: result.userName });
            } catch (error) {
                const httpError = new HttpServerError('/voice_ptt', 500, error as Error);
                log.error('/voice_ptt エラー', httpError);
                res.status(500).json({ success: false, result: httpError.message });
            }
        });

        log.success('✅ API endpoints registered');
    }

    /**
     * サーバーを起動
     */
    start(port: number = CONFIG.MINEBOT_API_PORT): void {
        if (this.server) {
            log.warn('⚠️ Server is already running');
            return;
        }

        this.server = this.app.listen(port, '127.0.0.1', () => {
            log.success(`✅ Express server listening on port ${port}`);
        });
    }

    /**
     * サーバーを停止
     */
    stop(): Promise<void> {
        return new Promise((resolve) => {
            if (!this.server) {
                resolve();
                return;
            }

            this.server.close(() => {
                log.info('Express server closed');
                this.server = null;
                resolve();
            });
        });
    }

    /**
     * サーバーインスタンスを取得
     */
    getServer(): Server | null {
        return this.server;
    }
}

