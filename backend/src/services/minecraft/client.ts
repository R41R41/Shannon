import {
  MinecraftServerName,
  Platform,
  ServiceStatus
} from '@shannon/common';
import { exec } from 'child_process';
import dotenv from 'dotenv';
import { promisify } from 'util';
import { BaseClient } from '../common/BaseClient.js';
import { config } from '../../config/env.js';
import { registerServiceCommandHandler } from '../runtime/serviceCommandRegistry.js';
import { emitWebServiceStatus } from '../web/webNotificationHub.js';
import { logger } from '../../utils/logger.js';
import { shannonHomeProcessStatus } from './serverProcessStatus.js';
import { shannonHomeShutdown } from './shutdownWindow.js';

const SECOND_TRY_MS = 75_000;
const execAsync = promisify(exec);

// サーバー名とtmuxセッション名のマッピング
const SERVER_TMUX_SESSIONS: Record<string, string> = {
  '1.21.4-fabric-youtube': 'minecraft-youtube',
  '1.21.4-test': 'minecraft-test',
  '1.19.0-youtube': 'minecraft-youtube-old',
  '1.21.1-play': 'minecraft-play',
  '1.21.11-fabric-test': 'minecraft-test-12111',
  'shannon-home': 'shannon-home',
};

// A server whose start.sh runs tmux on its own socket (`tmux -L <socket>`): its session is looked up there.
const SERVER_TMUX_SOCKETS: Record<string, string> = {
  'shannon-home': 'shannon-home',
};

/** The tmux command that lists a server's sessions (its own socket, or the default one). */
export function tmuxListSessionsCommand(serverName: string): string {
  const socket = SERVER_TMUX_SOCKETS[serverName];
  return socket ? `tmux -L ${socket} list-sessions 2>/dev/null || true` : 'tmux list-sessions 2>/dev/null || true';
}

// start.sh に渡す追加引数のマッピング（ワールド名など）
const SERVER_START_ARGS: Record<string, string> = {
  '1.21.11-fabric-test': 'world_test',
};

export class MinecraftClient extends BaseClient {
  private static instance: MinecraftClient;
  private minecraftClients: MinecraftClient[];
  private serverStatuses: Map<string, boolean> = new Map();
  private serviceCommandsRegistered = false;
  private readonly VALID_SERVERS: MinecraftServerName[] = [
    '1.21.4-fabric-youtube',
    '1.21.4-test',
    '1.19.0-youtube',
    '1.21.1-play',
    '1.21.11-fabric-test',
    'shannon-home',
  ];
  private readonly SERVER_BASE_PATH = config.minecraft.serverBasePath;
  public isDev: boolean = false;

  public static getInstance(isDev: boolean = false) {
    if (!MinecraftClient.instance) {
      MinecraftClient.instance = new MinecraftClient('minecraft', isDev);
    }
    MinecraftClient.instance.isDev = isDev;
    return MinecraftClient.instance;
  }

  constructor(serviceName: 'minecraft', isDev: boolean) {
    super(serviceName);
    this.isDev = isDev;
    this.minecraftClients = [];
  }

  public async initialize() {
    this.setupServiceCommands();
  }

  public async startServer(
    serverName: MinecraftServerName,
    options: { deadlineAt?: number } = {},
  ): Promise<{ success: boolean; message: string; code?: string }> {
    // 現在のステータスを確認
    const currentStatus = await this.getServerStatus(serverName);
    if (currentStatus === 'running') {
      return { success: false, message: 'サーバーは既に起動しています' };
    }
    if (serverName === 'shannon-home' && currentStatus !== 'stopped') {
      return { success: false, message: 'サーバーの停止状態を確認できないため起動しません' };
    }

    const serverPath = `${this.SERVER_BASE_PATH}/${serverName}`;
    const startArgs = SERVER_START_ARGS[serverName] || '';
    // The start script answers a refusal with a code of its own (HOME_*). It is kept in the record and in the result. Only a request that expired in the
    // queue (HOME_REQUEST_EXPIRED: nobody took it in its short time) is put again, once: nothing was started, and the state is read again before it.
    for (let attempt = 0; ; attempt++) {
      try {
        logger.info(`Starting server at ${serverPath}`);
        await execAsync(`cd ${serverPath} && ./start.sh ${startArgs}`);
        this.serverStatuses.set(serverName, true);
        return { success: true, message: `${serverName}を起動しました` };
      } catch (error: any) {
        const code = /HOME_[A-Z_]+/.exec(`${error?.stderr ?? ''}\n${error?.message ?? ''}`)?.[0];
        if (code) logger.warn(`サーバー起動が断られた: ${code}（${attempt + 1} 回目）`);
        // A second try waits at most 60 s for the server to come up, and the head's command lapses at its deadline: it is put again only when that much time is left.
        const timeLeft = options.deadlineAt === undefined || Number.isNaN(options.deadlineAt) ? Infinity : options.deadlineAt - Date.now();
        if (code === 'HOME_REQUEST_EXPIRED' && attempt === 0 && serverName === 'shannon-home' && timeLeft >= SECOND_TRY_MS && await this.getServerStatus(serverName) === 'stopped') {
          logger.warn('起動の依頼が時間切れになったので、1 回だけ置き直す');
          continue;
        }
        return {
          success: false,
          message: `サーバー起動エラー${code ? `（${code}）` : ''}: ${error.message}`,
          ...(code ? { code } : {}),
        };
      }
    }
  }

  public async stopServer(
    serverName: MinecraftServerName
  ): Promise<{ success: boolean; message: string }> {
    // 現在のステータスを確認
    const currentStatus = await this.getServerStatus(serverName);
    if (currentStatus === 'stopped') {
      return { success: false, message: 'サーバーは既に停止しています' };
    }
    if (serverName === 'shannon-home' && currentStatus !== 'running') {
      return { success: false, message: 'サーバーの稼働状態を確認できないため停止しません' };
    }
    // stop.sh sends RCON `stop`; a lifecycle poll that connected while the server stops itself can hang the shutdown for good
    // (2026-10-21), so this body stays off RCON until the script has returned.
    const releaseShutdown = serverName === 'shannon-home' ? shannonHomeShutdown.begin() : undefined;
    try {
      const serverPath = `${this.SERVER_BASE_PATH}/${serverName}`;
      // stop.shがあれば使用、なければtmuxでstopコマンド送信
      try {
        await execAsync(`cd ${serverPath} && ./stop.sh`);
      } catch {
        // stop.shがない場合はtmuxでstopコマンドを送信
        const tmuxSession = SERVER_TMUX_SESSIONS[serverName];
        if (tmuxSession) {
          const socket = SERVER_TMUX_SOCKETS[serverName];
          await execAsync(`tmux${socket ? ` -L ${socket}` : ''} send-keys -t ${tmuxSession} "stop" Enter`);
          // 停止を待つ
          await new Promise(resolve => setTimeout(resolve, 5000));
        }
      }
      this.serverStatuses.set(serverName, false);
      return { success: true, message: `${serverName}を停止しました` };
    } catch (error: any) {
      return {
        success: false,
        message: `サーバー停止エラー: ${error.message}`,
      };
    } finally {
      releaseShutdown?.();
    }
  }

  public async getServerStatus(
    serverName: MinecraftServerName
  ): Promise<ServiceStatus> {
    if (serverName === 'shannon-home') {
      const observed = await shannonHomeProcessStatus();
      if (observed !== 'unknown') this.serverStatuses.set(serverName, observed === 'running');
      // Preserve the existing desktop vocabulary; an uncertain process is never advertised as stopped.
      return observed === 'unknown' ? 'connecting' : observed;
    }
    try {
      // tmuxセッションを確認
      const tmuxSession = SERVER_TMUX_SESSIONS[serverName];
      if (tmuxSession) {
        const { stdout } = await execAsync(tmuxListSessionsCommand(serverName));
        const isRunning = stdout.includes(tmuxSession);
        this.serverStatuses.set(serverName, isRunning);
        return isRunning ? 'running' : 'stopped';
      }
      // フォールバック: screenを確認
      const { stdout } = await execAsync('screen -ls');
      const isRunning = stdout.includes(serverName.split('-')[1]);
      this.serverStatuses.set(serverName, isRunning);
      return isRunning ? 'running' : 'stopped';
    } catch (error) {
      // コマンドが失敗した場合は停止中と判断
      this.serverStatuses.set(serverName, false);
      return 'stopped';
    }
  }

  public async getAllServerStatus(): Promise<
    {
      serverName: MinecraftServerName;
      status: boolean;
    }[]
  > {
    const statuses: { serverName: MinecraftServerName; status: boolean }[] = [];
    try {
      const { stdout } = await execAsync('screen -ls');
      for (const server of this.VALID_SERVERS) {
        const screenName = server.split('-')[1];
        const isRunning = stdout.includes(screenName);
        this.serverStatuses.set(server, isRunning);
        statuses.push({ serverName: server, status: isRunning });
      }
    } catch (error) {
      // screen -ls が失敗した場合は全て停止中と判断
      for (const server of this.VALID_SERVERS) {
        this.serverStatuses.set(server, false);
        statuses.push({ serverName: server, status: false });
      }
    }
    return statuses;
  }

  private setupServiceCommands() {
    if (this.serviceCommandsRegistered) return;
    this.serviceCommandsRegistered = true;

    registerServiceCommandHandler('minecraft', async (serviceCommand) => {
      if (serviceCommand === 'start') {
        await this.start();
      } else if (serviceCommand === 'stop') {
        await this.stop();
      } else if (serviceCommand === 'status') {
        emitWebServiceStatus({
          service: 'minecraft',
          status: this.status,
        });
      }
    });

    for (const server of this.VALID_SERVERS) {
      // The per-server service name 'minecraft:<server>' is not in the shared Platform union (left for a shared-type fix); the web hub routes by this string.
      const serverService = `minecraft:${server}` as Platform;
      registerServiceCommandHandler(`minecraft:${server}`, async (serviceCommand) => {
        if (this.status !== 'running') return;
        if (serviceCommand === 'start') {
          const result = await this.startServer(server);
          logger.info(`MinecraftClient: Start server result: ${JSON.stringify(result)}`);
          const status = await this.getServerStatus(server);
          emitWebServiceStatus({
            service: serverService,
            status,
          });
        } else if (serviceCommand === 'stop') {
          const result = await this.stopServer(server);
          logger.info(`MinecraftClient: Stop server result: ${JSON.stringify(result)}`);
          const status = await this.getServerStatus(server);
          emitWebServiceStatus({
            service: serverService,
            status,
          });
        } else if (serviceCommand === 'status') {
          const status = await this.getServerStatus(server);
          emitWebServiceStatus({
            service: serverService,
            status,
          });
        }
      });
    }
  }
}
