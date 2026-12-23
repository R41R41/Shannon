import dotenv from 'dotenv';

// Isolated Minebot probes provide explicit dummy env and dedicated provider
// clients. They must not implicitly import shared service credentials.
if (process.env.SHANNON_ISOLATED_MINEBOT_PROBE !== 'true') dotenv.config();

/**
 * Helper to read a required env var, throwing if missing.
 */
function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

/**
 * Helper to read an optional env var with a default.
 */
function optional(name: string, fallback: string): string {
  return process.env[name] || fallback;
}

/** `on`/`true`/`1` -> true, `off`/`false`/`0` -> false, anything else (including unset) -> the fallback. */
function dcVoiceSwitch(name: string, fallback: boolean): boolean {
  const raw = (process.env[name] ?? '').trim().toLowerCase();
  if (raw === 'on' || raw === 'true' || raw === '1') return true;
  if (raw === 'off' || raw === 'false' || raw === '0') return false;
  return fallback;
}

function minecraftCognitionMode(value: string): 'off' | 'shadow' | 'feedback' {
  const normalized = value.trim().toLowerCase();
  return normalized === 'shadow' || normalized === 'feedback' ? normalized : 'off';
}

function minecraftCognitionProvider(value: string): 'auto' | 'jev' | 'openai' | 'local' {
  const normalized = value.trim().toLowerCase();
  return normalized === 'jev' || normalized === 'openai' || normalized === 'local' ? normalized : 'auto';
}

function minecraftOpenAIReasoningEffort(value: string): 'none' | 'low' | 'medium' {
  const normalized = value.trim().toLowerCase();
  return normalized === 'low' || normalized === 'medium' ? normalized : 'none';
}

const isDev = process.argv.includes('--dev') || process.env.IS_DEV === 'True';

/**
 * Centralized application configuration.
 *
 * All environment variables are read here and exported as a typed object.
 * Services should import `config` instead of reading `process.env` directly.
 */
export const config = {
  /** Whether the app is running in dev mode */
  isDev,

  /** OpenAI API key (required, used by all LLM-related services) */
  openaiApiKey: required('OPENAI_API_KEY'),

  llm: {
    /**
     * OpenAI is the safe default for interactive Web/Discord orchestration.
     * Anthropic remains available only as an explicit operator choice.
     */
    provider: optional('SHANNON_LLM_PROVIDER', 'openai').trim().toLowerCase() === 'anthropic'
      ? 'anthropic'
      : 'openai',
  },

  /** MongoDB connection URI */
  mongodbUri: required('MONGODB_URI'),

  /** Main HTTP server port */
  port: optional('PORT', '5000'),

  webAuth: {
    firebaseProjectId: optional('FIREBASE_PROJECT_ID', ''),
    allowedOrigins: optional('WEB_ALLOWED_ORIGINS', '').split(',').map(s => s.trim()).filter(Boolean),
  },

  discord: {
    // --dev never falls back to the production bot token, even if both are in the same .env.
    token: isDev ? optional('DISCORD_TOKEN_TEST', '') : optional('DISCORD_TOKEN', ''),
    devAllowAimine: optional('SHANNON_DEV_ALLOW_AIMINE', 'false').toLowerCase() === 'true',
    /** Production also serves the test guild and registers its slash commands there (owner 2026-10-21). Default off. */
    prodAllowTestGuild: dcVoiceSwitch('SHANNON_PROD_ALLOW_TEST_GUILD', false),
    guilds: {
      toyama: {
        guildId: optional('TOYAMA_GUILD_ID', ''),
        channelId: optional('TOYAMA_CHANNEL_ID', ''),
      },
      douki: {
        guildId: optional('DOUKI_GUILD_ID', ''),
        channelId: optional('DOUKI_CHANNEL_ID', ''),
      },
      colab: {
        guildId: optional('COLAB_GUILD_ID', ''),
        channelId: optional('COLAB_CHANNEL_ID', ''),
      },
      aimine: {
        guildId: optional('AIMINE_GUILD_ID', ''),
        xChannelId: optional('AIMINE_X_CHANNEL_ID', ''),
        announceChannelId: optional('AIMINE_ANNOUNCE_CHANNEL_ID', ''),
        updateChannelId: optional('AIMINE_UPDATE_CHANNEL_ID', ''),
      },
      test: {
        guildId: optional('TEST_GUILD_ID', ''),
        xChannelId: optional('TEST_X_CHANNEL_ID', ''),
      },
    },
  },

  minecraft: {
    baseDir: optional('MINECRAFT_BASE_DIR', '/home/azureuser/minecraft'),
    serverBasePath: optional('SERVER_BASE_PATH', ''),
    botUserName: optional('MINECRAFT_BOT_USER_NAME', ''),
    botPassword: optional('MINECRAFT_BOT_PASSWORD', ''),
    uiModHost: optional('UI_MOD_HOST', 'localhost'),
  },

  /**
   * The production Minebot as Shannon's Minecraft body on one dedicated world (docs/minebot-companion-body.md).
   * Off unless URL, token file, server id and server name are set (port and version only for a server name the
   * bot does not know; shannon-home is in its table); validated in MinebotConfig.
   * The token file is read when the bot connects and its value is never logged.
   */
  minebotCompanionBody: {
    url: optional('MINEBOT_COMPANION_BODY_URL', ''),
    tokenFile: optional('MINEBOT_COMPANION_BODY_TOKEN_FILE', ''),
    serverId: optional('MINEBOT_COMPANION_SERVER_ID', ''),
    serverName: optional('MINEBOT_COMPANION_SERVER_NAME', ''),
    serverPort: optional('MINEBOT_COMPANION_SERVER_PORT', ''),
    serverVersion: optional('MINEBOT_COMPANION_SERVER_VERSION', ''),
    uiModBaseUrl: optional('MINEBOT_COMPANION_UI_MOD_BASE_URL', ''),
  },

  /**
   * Her live lines about what happens to her Minecraft body (session dc-live; the API's SHANNON_MINECRAFT_LIVE_SPEECH writes them).
   * Off unless MINEBOT_LIVE_SPEECH=on. Voice goes to the voice channel she is in; text goes to MINEBOT_LIVE_DISCORD_CHANNEL
   * (`<guild id>:<channel id>`), the one channel she may write in unasked. Without a channel, only voice.
   */
  minebotLive: {
    speech: optional('MINEBOT_LIVE_SPEECH', '') === 'on',
    discordChannel: optional('MINEBOT_LIVE_DISCORD_CHANNEL', ''),
  },

  minecraftPlanner: {
    provider: ['anthropic', 'openai'].includes(optional('MINECRAFT_PLANNER_PROVIDER', 'auto'))
      ? optional('MINECRAFT_PLANNER_PROVIDER', 'auto') : 'auto',
    openAIModel: optional('MINECRAFT_PLANNER_OPENAI_MODEL', 'gpt-5.6-luna'),
    /** Explicit fixed native model; absent preserves legacy Sonnet/Opus selection. */
    anthropicModel: optional('MINECRAFT_PLANNER_ANTHROPIC_MODEL', ''),
  },

  /** Minecraft adaptive cognition. Off by default; shadow is the first rollout stage. */
  minecraftCognition: {
    executionSupervisionMode: minecraftCognitionMode(optional('MINECRAFT_EXECUTION_SUPERVISION_MODE', 'off')),
    mode: minecraftCognitionMode(optional('MINECRAFT_COGNITION_MODE', optional('MINECRAFT_JEV_MODE', 'off'))),
    provider: minecraftCognitionProvider(optional('MINECRAFT_COGNITION_PROVIDER', 'auto')),
    jevApiKey: optional('TYPESAFE_API_KEY', ''),
    jevEndpoint: optional('SHANNON_JEV_ENDPOINT', 'https://api.typesafe.ai/v1/systemone'),
    jevModel: optional('SHANNON_JEV_MODEL', 'jev-latest'),
    jevTimeoutMs: Math.min(5_000, Math.max(50, parseInt(optional('SHANNON_JEV_TIMEOUT_MS', '900'), 10))),
    openAIApiKey: optional('OPENAI_API_KEY', ''),
    openAIEndpoint: optional('MINECRAFT_OPENAI_ENDPOINT', 'https://api.openai.com/v1/responses'),
    openAIModel: optional('MINECRAFT_OPENAI_MODEL', 'gpt-5.6-luna'),
    openAIReasoningEffort: minecraftOpenAIReasoningEffort(optional('MINECRAFT_OPENAI_REASONING_EFFORT', 'none')),
    openAITimeoutMs: Math.min(5_000, Math.max(50, parseInt(optional('MINECRAFT_OPENAI_TIMEOUT_MS', '2500'), 10))),
  },

  youtube: {
    channelId: optional('YOUTUBE_CHANNEL_ID', ''),
    authCode: optional('YOUTUBE_AUTH_CODE', ''),
    clientId: optional('YOUTUBE_CLIENT_ID', ''),
    clientSecret: optional('YOUTUBE_CLIENT_SECRET', ''),
    refreshToken: optional('YOUTUBE_REFRESH_TOKEN', ''),
    liveUrl: optional('YOUTUBE_LIVE_URL', ''),
  },

  twitter: {
    disabled: optional('TWITTER_DISABLED', 'false').toLowerCase() === 'true' || optional('TWITTER_ENABLED', 'true').toLowerCase() === 'false',
    userId: optional('TWITTER_USER_ID', ''),
    email: optional('TWITTER_EMAIL', ''),
    password: optional('TWITTER_PASSWORD', ''),
    twoFaCode: optional('TWITTER_TWO_FA_CODE', ''),
    totpSecret: optional('TWITTER_TOTP_SECRET', ''),
    loginData: optional('TWITTER_LOGIN_DATA', ''),
    authSession: optional('TWITTER_AUTH_SESSION', ''),
    apiKey: optional('TWITTER_API_KEY', ''),
    apiKeySecret: optional('TWITTER_API_KEY_SECRET', ''),
    accessToken: optional('TWITTER_ACCESS_TOKEN', ''),
    accessTokenSecret: optional('TWITTER_ACCESS_TOKEN_SECRET', ''),
    proxy1: optional('TWITTER_PROXY1', ''),
    proxy2: optional('TWITTER_PROXY2', ''),
    proxy3: optional('TWITTER_PROXY3', ''),
    twitterApiIoKey: optional('TWITTERAPI_IO_API_KEY', ''),
    /** 公開投稿の URL からの読み取り専用 */
    sorsaApiKey: optional('SORSA_API_KEY', ''),
    loginCookies: optional('TWITTER_LOGIN_COOKIES', ''),
    /** 返信確率 (0.0〜1.0) */
    replyProbability: parseFloat(optional('TWITTER_REPLY_PROBABILITY', '0.3')),
    /** ポーリング間隔 (ミリ秒) */
    monitorIntervalMs: parseInt(optional('TWITTER_MONITOR_INTERVAL_MS', '1800000'), 10),
    /** 自動投稿: 1日あたりの最小投稿数 */
    minAutoPostsPerDay: parseInt(optional('TWITTER_MIN_AUTO_POSTS_PER_DAY', '8'), 10),
    /** 自動投稿: 1日あたりの最大投稿数 */
    maxAutoPostsPerDay: parseInt(optional('TWITTER_MAX_AUTO_POSTS_PER_DAY', '12'), 10),
    /** 自動投稿: 活動開始時間 (JST, 0-23) */
    autoPostStartHour: parseInt(optional('TWITTER_AUTO_POST_START_HOUR', '6'), 10),
    /** 自動投稿: 活動終了時間 (JST, 0-24) */
    autoPostEndHour: parseInt(optional('TWITTER_AUTO_POST_END_HOUR', '24'), 10),
    /** Webhook: コールバック URL のベース (例: https://sh4nnon.com) */
    webhookBaseUrl: optional('TWITTER_WEBHOOK_BASE_URL', ''),
    /** Webhook: チェック間隔秒 (デフォルト 100) */
    webhookInterval: parseInt(optional('TWITTER_WEBHOOK_INTERVAL', '100'), 10),
    /** 1日あたりの最大返信数 (Webhook + ポーリング合計) */
    maxRepliesPerDay: parseInt(optional('TWITTER_MAX_REPLIES_PER_DAY', '20'), 10),
    /** Twitter ユーザー名 (Webhook フィルタ用) */
    userName: optional('TWITTER_USER_NAME', ''),
    usernames: {
      aiminelab: optional('TWITTER_AIMINELAB_USERNAME', ''),
      yummy: optional('TWITTER_YUMMY_USERNAME', ''),
      rai: optional('TWITTER_RAI_USERNAME', ''),
      guriko: optional('TWITTER_GURIKO_USERNAME', ''),
    },
  },

  notion: {
    apiKey: optional('NOTION_API_KEY', ''),
  },

  google: {
    apiKey: optional('GOOGLE_API_KEY', ''),
    mapsApiKey: optional('GOOGLE_MAPS_API_KEY', optional('GOOGLE_API_KEY', '')),
    geminiApiKey: optional('GEMINI_API_KEY', optional('GOOGLE_API_KEY', '')),
    searchEngineId: optional('SEARCH_ENGINE_ID', ''),
  },

  webSearch: {
    // Do not spend Anthropic credits implicitly. Operators can add
    // "anthropic" explicitly when they want it as a search fallback.
    providerOrder: optional('WEB_SEARCH_PROVIDER_ORDER', 'google,brave')
      .split(',').map((value) => value.trim().toLowerCase()).filter(Boolean),
    braveApiKey: optional('BRAVE_SEARCH_API_KEY', ''),
  },

  wolframAlpha: {
    appId: optional('WOLFRAM_ALPHA_APPID', ''),
  },

  anthropic: {
    apiKey: optional('ANTHROPIC_API_KEY', ''),
    /** Override without a code release when Anthropic rotates model IDs. */
    model: optional('SHANNON_ANTHROPIC_MODEL', 'claude-opus-4-6'),
  },

  shannonCoreBridge: {
    url: optional('SHANNON_CORE_PLATFORM_URL', ''),
    token: optional('SHANNON_CORE_PLATFORM_TOKEN', ''),
    bindingsJson: optional('SHANNON_CORE_PLATFORM_BINDINGS_JSON', ''),
    timeoutMs: Math.min(10_000, Math.max(500, parseInt(optional('SHANNON_CORE_PLATFORM_TIMEOUT_MS', '3000'), 10))),
    /** Discord text replies from the companion's /v1/platform/reply (her one mind). Default off; any failure falls back. */
    replyEnabled: optional('SHANNON_CORE_PLATFORM_REPLY', '') === 'true',
    /** Also messages of people other than the bound owner. Default off. */
    replyPeopleEnabled: optional('SHANNON_CORE_PLATFORM_REPLY_PEOPLE', '') === 'true',
    replyTimeoutMs: Math.min(60_000, Math.max(5_000, parseInt(optional('SHANNON_CORE_PLATFORM_REPLY_TIMEOUT_MS', '55000'), 10) || 55_000)),
    /**
     * One head (owner 2026-10-20): every Discord message and every voice-channel utterance goes to the head's POST /v1/converse,
     * bound or not, the owner's or anyone's; this runtime's own model (invokeGraph, VOICEPEAK) answers only when the head cannot.
     * Default off (the paths above as they are).
     */
    oneHead: dcVoiceSwitch('SHANNON_ONE_HEAD', false),
  },

  /**
   * dc-voice: Discord voice-channel conversation through the companion (the head's /v1/platform/voice/*).
   * Everything is off unless SHANNON_DC_VOICE=on; with it off the legacy VC path (PTT, Whisper, invokeGraph, VOICEPEAK)
   * behaves exactly as before. The sub-switches only matter while the parent is on.
   */
  dcVoice: {
    enabled: dcVoiceSwitch('SHANNON_DC_VOICE', false),
    /** Hear everyone in the VC (bots excluded), person by person. Off = PTT user only. Default on when the parent is on. */
    openMic: dcVoiceSwitch('SHANNON_DC_VOICE', false) && dcVoiceSwitch('SHANNON_DC_VOICE_OPEN_MIC', true),
    /** The "speaking mouth": event-driven one-liners into the VC (getVoiceMouth()). Default on when the parent is on. */
    mouth: dcVoiceSwitch('SHANNON_DC_VOICE', false) && dcVoiceSwitch('SHANNON_DC_VOICE_MOUTH', true),
    /** Short backchannel ("un") during a long utterance. Default off. */
    backchannel: dcVoiceSwitch('SHANNON_DC_VOICE', false) && dcVoiceSwitch('SHANNON_DC_VOICE_BACKCHANNEL', false),
    /**
     * The recorded fillers (the 84 VOICEPEAK clips of voiceFiller.ts, and the head's short `うん。`-style sounds): off unless
     * SHANNON_DC_VOICE_FILLER is on (owner 2026-10-21: they are the old voice, and a filler would play before a decision not to answer).
     * Does not need SHANNON_DC_VOICE: the legacy path's fillers are switched by it too.
     */
    filler: dcVoiceSwitch('SHANNON_DC_VOICE_FILLER', false),
    /**
     * A folder for Shannon's own voice only (what she says in the VC: one WAV per utterance and an index.jsonl). Empty = nothing is written.
     * The size limit is a number, not a switch: once the folder holds this many MB, no more is written.
     */
    recordDir: optional('SHANNON_DC_VOICE_RECORD_DIR', '').trim(),
    recordMaxMb: Math.max(1, parseInt(optional('SHANNON_DC_VOICE_RECORD_MAX_MB', '500'), 10) || 500),
    /**
     * Voice from the UI mod, with no Discord call needed (mod-voice). The mod's server side connects to this port on 127.0.0.1 and says who
     * speaks; she answers back through the same link. All numbers, none a switch (the mod's own mode, off / push to talk / always, is a setting
     * of each person). Only used while SHANNON_DC_VOICE is on.
     */
    modPort: Math.max(1, parseInt(optional('SHANNON_DC_VOICE_MOD_PORT', '8093'), 10) || 8093),
    /** Which guild the mod's voice joins when the call is not there to say it and several conversations are bound (a Discord guild id). Empty: the one that is bound. */
    modGuild: optional('SHANNON_DC_VOICE_MOD_GUILD', '').trim(),
    /** How long (ms) her mouth stays quiet after the voice was stopped by hand (the mod's key, `/voice_stop`, a word like "be quiet"). A number, not a switch. */
    stopHushMs: Math.max(0, parseInt(optional('SHANNON_DC_VOICE_STOP_HUSH_MS', '20000'), 10) || 20_000),
    /** Most people at the mod who may speak at once. */
    modMaxTalkers: Math.max(1, parseInt(optional('SHANNON_DC_VOICE_MOD_MAX_TALKERS', '4'), 10) || 4),
    /** Seconds of one person's voice taken in a minute; past it that person rests for a minute. */
    modVoicedSecPerMin: Math.max(5, parseInt(optional('SHANNON_DC_VOICE_MOD_VOICED_SEC_PER_MIN', '40'), 10) || 40),
    /**
     * Talking over her reply (numbers, not switches; see bargeIn.ts). A voice this long (ms, after the first 0.5 s of her speech) makes her
     * quieter, to `DUCK_PERCENT` of her loudness; a voice that goes on to `DEEP_MS` makes her as quiet as `DEEP_PERCENT`; loudness moves
     * over `RAMP_MS` (a whole range, up or down); the longest she stays quieter after the voice, waiting for the words to be transcribed
     * and the head to decide (ms). Words the head decides to answer stop her whether or not the voice was long enough.
     */
    bargeIn: {
      duckVoiceMs: Math.max(100, parseInt(optional('SHANNON_DC_VOICE_BARGE_DUCK_MS', '800'), 10) || 800),
      duckGain: Math.min(100, Math.max(0, Number.parseInt(optional('SHANNON_DC_VOICE_BARGE_DUCK_PERCENT', '30'), 10) || 30)) / 100,
      deepVoiceMs: Math.max(200, parseInt(optional('SHANNON_DC_VOICE_BARGE_DEEP_MS', '2000'), 10) || 2_000),
      deepGain: Math.min(100, Math.max(0, Number.parseInt(optional('SHANNON_DC_VOICE_BARGE_DEEP_PERCENT', '20'), 10) || 20)) / 100,
      rampMs: Math.max(50, parseInt(optional('SHANNON_DC_VOICE_BARGE_RAMP_MS', '250'), 10) || 250),
      settleMaxMs: Math.max(1_000, parseInt(optional('SHANNON_DC_VOICE_BARGE_SETTLE_MAX_MS', '8000'), 10) || 8_000),
      /** The longest a person's words (the head decided to answer) wait for the turn they cut off to tell the head what she said. */
      orderWaitMs: Math.max(0, parseInt(optional('SHANNON_DC_VOICE_BARGE_ORDER_WAIT_MS', '2000'), 10) || 2_000),
      /** The shortest utterance still sent to the transcript while she speaks (shorter ones are noise). */
      shortFloorMs: Math.max(100, parseInt(optional('SHANNON_DC_VOICE_SHORT_FLOOR_MS', '300'), 10) || 300),
    },
  },

  groq: {
    apiKey: optional('GROQ_API_KEY', ''),
  },

  langfuse: {
    secretKey: optional('LANGFUSE_SECRET_KEY', ''),
    publicKey: optional('LANGFUSE_PUBLIC_KEY', ''),
    baseUrl: optional('LANGFUSE_BASE_URL', 'https://cloud.langfuse.com'),
  },

  voicepeak: {
    serverUrl: optional('VOICEPEAK_SERVER_URL', 'http://localhost:8090'),
    narrator: optional('VOICEPEAK_NARRATOR', 'Japanese Female4'),
  },

  /** バックグラウンド自己改善（Tier 2 コード適用など） */
  selfImprove: {
    /**
     * Tier 2 が検証に通ったら対象ファイルへ即書き込み。
     * false のときは従来どおり履歴に pending_review のみ。
     */
    // Dev mode does not authorize self-modifying code. Explicit opt-in only.
    autoApplyTier2: process.env.SELF_IMPROVE_AUTO_APPLY_TIER2 === 'true',
    /** true のときのみ Tier 2 の delete を実行（危険・本番では使わない想定） */
    allowTier2Delete: process.env.SELF_IMPROVE_ALLOW_DELETE === 'true',

    /**
     * 夜間バッチ: 指定 UTC 時刻のウィンドウ内で1日1回レポート保存（既定は LLM 呼び出しなし＝課金ほぼゼロ）。
     * 高コスト処理はいずれも明示 opt-in。
     */
    nightly: {
      enabled: process.env.SELF_IMPROVE_NIGHTLY_ENABLED === 'true',
      hourUtc: Math.min(23, Math.max(0, parseInt(optional('SELF_IMPROVE_NIGHTLY_HOUR_UTC', '3'), 10))),
      minuteUtc: Math.min(59, Math.max(0, parseInt(optional('SELF_IMPROVE_NIGHTLY_MINUTE_UTC', '0'), 10))),
      windowMinutes: Math.min(120, Math.max(1, parseInt(optional('SELF_IMPROVE_NIGHTLY_WINDOW_MINUTES', '15'), 10))),
      minecraftSuites: optional('SELF_IMPROVE_NIGHTLY_MINECRAFT_SUITES', '')
        .split(',')
        .map(s => s.trim())
        .filter(Boolean),
      /** SkillPatcher 等で LLM 消費。既定オフ */
      minecraftAutoFix: process.env.SELF_IMPROVE_NIGHTLY_MINECRAFT_AUTOFIX === 'true',
      /** true のときのみ。Analyzer/Generator で OpenAI 等を複数回消費 */
      runReactiveImprovement: process.env.SELF_IMPROVE_NIGHTLY_RUN_REACTIVE === 'true',
      /** Anthropic 必須・高コスト。既定オフ */
      codeAgentEnabled: process.env.SELF_IMPROVE_NIGHTLY_CODE_AGENT === 'true',
      codeAgentMaxIter: Math.min(25, Math.max(1, parseInt(optional('SELF_IMPROVE_NIGHTLY_CODE_AGENT_MAX_ITER', '8'), 10))),
      codeAgentDescription: optional(
        'SELF_IMPROVE_NIGHTLY_CODE_AGENT_TASK',
        '夜間メンテナンス: backend の Shannon コード（cognitive/selfImprove, minebot を優先）を棚卸しする。mutableCodePolicy で許可されたパスのみ、明らかなバグ・型不整合を最小差分で修正し run_tsc で成功を確認する。不確実な大規模リファクタは禁止。finish で要約する。',
      ),
      /** Discord Incoming Webhook 等（任意） */
      morningWebhookUrl: optional('SELF_IMPROVE_MORNING_WEBHOOK_URL', ''),
    },
  },

  /** Routine (System 1) 自動生成 */
  routines: {
    autoGenerateEnabled:
      process.env.ROUTINE_AUTO_GENERATE_ENABLED === 'true' ||
      (process.env.IS_DEV === 'true' && process.env.ROUTINE_AUTO_GENERATE_ENABLED !== 'false'),
    /** パターンがルーチン候補になるための最小出現回数 */
    minOccurrences: Math.max(2, parseInt(optional('ROUTINE_MIN_OCCURRENCES', '3'), 10)),
    /** 自動生成のクールダウン (ms) */
    cooldownMs: parseInt(optional('ROUTINE_COOLDOWN_MS', String(30 * 60 * 1000)), 10),
  },

  ports: {
    http: optional('HTTP_PORT', '5000'),
    frontend: optional('FRONTEND_PORT', '5000'),
    ws: {
      openai: optional('WS_OPENAI_PORT', '5010'),
      voice: optional('WS_VOICE_PORT', '5020'),
      minecraft: optional('WS_MINECRAFT_PORT', '5030'),
      monitoring: optional('WS_MONITORING_PORT', '5011'),
      schedule: optional('WS_SCHEDULE_PORT', '5018'),
      status: optional('WS_STATUS_PORT', '5013'),
      planning: optional('WS_PLANNING_PORT', '5019'),
      skill: optional('WS_SKILL_PORT', '5016'),
      auth: optional('WS_AUTH_PORT', '5017'),
    },
  },
} as const;

export type AppConfig = typeof config;
