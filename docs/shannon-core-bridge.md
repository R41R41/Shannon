# アプリ版Shannon Coreへの会話ミラー

Status: Discord scope拡張はユーザー判断で暫定合格、canonical read projectionはproduction反映・スモーク確認済み

## 目的

旧Azure runtimeのDiscord固有ツールと配信を維持したまま、本人が話した
完了済みターンをアプリ版Shannonの会話・記憶正本へ寄せ始める。これは
応答モデルの切替ではなく、統合の第1段階となるshadow writeである。

## 経路

```text
Discord owner message
  → legacy FCA / tools
  → request-bound Discord send succeeds
  → non-blocking mirror adapter
  → loopback POST /v1/platform/turns
  → exact conversation + owner binding
  → canonical SQLite turn + memory refinement queue
```

本人ターンの応答前には、同じbindingで`POST /v1/platform/context`を読み、
2,400文字以内のcanonical人格・関心・記憶projectionをsystem promptへ追加する。
取得失敗、応答不正、timeout時はprojectionなしの従来応答へfallbackする。

Discord送信に失敗したターンはミラーしない。ミラー障害は、すでに成功した
Discord返信を失敗扱いにしたり自動再送したりしない。本文・token・URLを
ログへ出さず、安全なerror classだけを記録する。

## 設定

本体のGit外envにのみ置く。両方空なら無効。片方だけ、短いtoken、公開
HTTP、別path、query/fragment付きURLは拒否する。

```dotenv
SHANNON_CORE_PLATFORM_URL=http://127.0.0.1:4319/v1/platform/turns
SHANNON_CORE_PLATFORM_TOKEN=<dedicated 32+ character service token>
SHANNON_CORE_PLATFORM_BINDINGS_JSON='[{"platform":"discord","conversationIdPrefix":"discord:<guild-id>:","ownerUserId":"<owner-id>","title":"Discord・コミュニティ"}]'
SHANNON_CORE_PLATFORM_TIMEOUT_MS=3000
```

対向のアプリAPI側では同じ専用tokenに加え、canonical owner scopeと
`platform + exact conversationまたはDiscord guild prefix + ownerUserId + safe title`
のbindingを設定する。同じbinding JSONを旧runtimeでも使い、他ユーザーの返信は
Discordへ届けてもcanonical APIへは送信しない。paired-device token、Agent Host
token、Discord Bot tokenを流用しない。

## 境界

- 対象はDiscordテキストで、実際の送信が成功した応答だけ。
- voice、友人・グループ参加者の発言、未binding channel、caller指定scopeは対象外。
- 外部conversation IDとowner IDの最終認可はアプリAPIが行う。
- request IDの再送はアプリAPIのdurable receiptで重複しない。
- 旧Mongo人物記憶を移行・再分類しない。
- 友人の同意済みrelationship memoryと、応答生成のShannon Core移行は後段。

## Phase 2 production scope

- アイマイラボ！: 現行のメンション呼びかけを維持し、全チャンネル・全ユーザーへ返信する。
- とやまさば: 設定済みの「シャノンと遊ぼう！」チャンネルだけで全ユーザーへ返信する。
- canonical conversation／個人記憶へmirrorするのは、どちらもbinding済みowner IDの完了ターンだけ。
- 旧runtimeでも同じbindingを照合して非owner turnを送信せず、アプリAPIでもowner不一致を403で拒否する。

## 返事も心が書く（第5a段階、2026-10-06、dev のみ）

`SHANNON_CORE_PLATFORM_REPLY=true`（既定は無効）の時、Discord テキストの返信は Bot 自身の LLM ではなく、心（shannon-ios）の
`POST /v1/platform/reply` が書く。心の会話の中心（アプリと同じ履歴・想起・気分・道具）を通るので、本人の DM（心の側で
`owner-private` に結んだ会話）で「マイクラで木材集めといて」と言えば `minecraft.request` で体の列に積まれる。

```dotenv
SHANNON_CORE_PLATFORM_REPLY=true
# 本人以外の発言も心に答えさせる時だけ（既定は本人のみ）
SHANNON_CORE_PLATFORM_REPLY_PEOPLE=false
SHANNON_CORE_PLATFORM_REPLY_TIMEOUT_MS=55000
```

- 送るのは既存の binding に一致する会話だけ（未 binding の channel は送らない）。既定は本人の発言だけ。音声・添付/画像URLを含む本文・追加要件フォームの回答は送らない。
- 心が答えられない時（無効・拒否・タイムアウト・形式不正）は従来の経路で答える。心の返事は同じ会話の port で送り、`/v1/platform/turns` へは二重に mirror しない（心が既に記録した）。送信に失敗しても旧経路で答え直さない。
- 心の側も `SHANNON_PLATFORM_REPLY=on` が必要（既定は 503）。契約は shannon-ios の `docs/platform-people-contract.md`「Replies」。
- 実装: `backend/src/services/integration/shannonCoreBridge.ts`（`requestDiscordReply`）、`discordCompanionReply.ts`、`EventRouter.processDiscordMessage`。テスト: `tests/unit/shannonCoreBridge.test.ts`、`discordCompanionReply.test.ts`（loopback の偽の心）、`discordCompanionReplyRouting.test.ts`。

## ボイスチャンネルも心が答える（dc-voice、2026-10-20、既定は切）

`SHANNON_DC_VOICE=on` の時、VC の声を心の `POST /v1/platform/voice/turn`（NDJSON）に通し、返事は心の `POST /v1/platform/voice/speech`
（ElevenLabs の PCM）で再生する。契約は shannon-ios の `docs/discord-voice-contract.md`。心の側にも `SHANNON_DC_VOICE=on` が要る（切の間は 503）。

```dotenv
SHANNON_DC_VOICE=on
# VC にいる人（bot 以外）を人ごとに聞く。off なら PTT の人だけ（既定 on）
SHANNON_DC_VOICE_OPEN_MIC=on
# しゃべる口（getVoiceMouth().say / setSituation。既定 on）
SHANNON_DC_VOICE_MOUTH=on
# 長い発話の途中の相づち（既定 off）
SHANNON_DC_VOICE_BACKCHANNEL=off
# 録音済みのフィラー（旧い声の 84 本と、心の「うん。」など。2026-10-21 から既定 off。SHANNON_DC_VOICE が切でも旧経路のフィラーを止める）
SHANNON_DC_VOICE_FILLER=off
```

- 「話しかけられたか」（2026-10-21、心の `SHANNON_ADDRESSED=on`）: 返事をするか（名前で呼ばれた・直後の続きの言葉）は心が決める。体は発話ごとに
  「シャノンが最後に話し終えてから何 ms か」（`shannonSpokeMsAgo`、話している間は 0）を添えて送り、心の `decision` が `respond: false` なら黙る
  （フィラーも鳴らさない）。心と通信できない時の旧経路は、これまでどおり全部に答える。

- 聴き流しの文字起こし（2026-10-26）: 発話の WAV（16 kHz・モノラル・16bit、30 秒まで）は体が Groq を呼ばず、心の `POST /v1/platform/voice/transcribe`
  に送る（Groq whisper-large-v3-turbo。鍵と 1 日・1 分の上限は心にだけあり、Windows と共有。無音・ノイズ由来の定型文も心が除く）。心が `limited`・`error`・
  503 `LISTEN_NOT_CONFIGURED` と答えた発話は捨てる（別の有料の文字起こしへは切り替えない）。404（窓口を知らない古い心）の時だけ、体の Whisper に落とす。
- 🎤 の投稿（`🎤 名前: 本文`）は、彼女が返事をすると決まった発話だけ（心の `decision` が `respond: true`、または心に通じず旧の作りが答える時）。
  返事をしない発話はチャンネルに残らず、次の依頼の文脈（`heard`、90 秒・8 件）にだけ載る。投稿は `🔊` の返事より先に出る。
- 会話は `discord:<guildId>:<声の文字チャンネル>` で、`SHANNON_CORE_PLATFORM_BINDINGS_JSON` に結ばれたものだけ。束縛が無い・voiceMode が minebot・URL/token 未設定の時は旧の作り（PTT、Whisper、invokeGraph、VOICEPEAK）のまま。
- 心の最初の行（decision）が 4 秒以内に来なければ、その発話は旧の作りに任せる。decision のあとの失敗では旧に落とさない（言った分は言ってある）。
- 通話の声の記録（既定は書かない）: `SHANNON_DC_VOICE_RECORD_DIR`（VM の絶対パス。空なら何も書かない）に、シャノン自身の声だけを 1 発話ごとに 1 つの WAV（24 kHz・モノラル・16bit）と `index.jsonl` で書く。
  `SHANNON_DC_VOICE_RECORD_MAX_MB`（整数、既定 500、数字でない・0 は 500、最小 1）は、フォルダがこの大きさに達したらそれ以上書かない上限。入切ではなく数。
- 返事に人の声が重なった時（数だけで、入切ではない）: 声が `SHANNON_DC_VOICE_BARGE_DUCK_MS`（既定 800、最小 100。彼女の話し始めの 0.5 秒は数えない）続くと、彼女は止まらずに声を下げる（`SHANNON_DC_VOICE_BARGE_DUCK_PERCENT`、既定 30）。
  声がもっと続くほど深く下げる（`SHANNON_DC_VOICE_BARGE_DEEP_MS` 既定 2000 で `SHANNON_DC_VOICE_BARGE_DEEP_PERCENT` 既定 20 まで、その間は直線。頭の判断まで 2 秒前後かかる間も聞こえるように 20）。深さは人ごとに持ち、判断が出た人の分は外れる（複数人が続けて話しても、残っている人の深さまで戻る）。声の大きさの上げ下げは急にせず、全幅を `SHANNON_DC_VOICE_BARGE_RAMP_MS`（既定 250、最小 50）かけて動かす。
  止めるのは、聞き取りが言葉を返し、その言葉が彼女の話の途中に重なっていて、頭が「答える」と決めた時だけ（その判断を待つため、重なった言葉は通常の順番待ちではなく、彼女が話している最中に頭へ出す）。頭が「答えない」と決めた時、雑音・空・定型文、彼女自身の声の回り込み（言葉が彼女の話とほぼ同じ）の時は元の声に戻す。
  聞き取りが来なくても・頭の判断が来なくても、声が止んでから `SHANNON_DC_VOICE_BARGE_SETTLE_MAX_MS`（既定 8000、最小 1000）で戻す。止めた時は、前の返事の「どこまで言えたか」が頭へ届くのを `SHANNON_DC_VOICE_BARGE_ORDER_WAIT_MS`（既定 2000）まで待ってから、割り込んだ側の返事を始める。
  押して話した発話（`directed`）も同じ流れ（聞き取り→頭の判断→「答える」で止める）に乗る。声は押した瞬間から小さくなり始める（0.8 秒を待たない）が、押しただけでは止めない。
  Discord の通話でも MOD 経由でも同じ動き。MOD 側へ流す音は、体の分配する再生の部品（`fanOutPlayer.ts`）が送る PCM に gain を掛けて小さくする（約束の枠は変えない）。頭が答えない・決めない・届かない時は、声を戻す。割り込んだ返事の最中にもう一度被せると、また頭へ聞く。
  彼女が話している間（と直後の 1.5 秒）は、`SHANNON_DC_VOICE_SHORT_FLOOR_MS`（既定 300）以上の短い発話も聞き取りへ回す（「待って」「ねえ」）。それ以外の時は 0.5 秒未満の発話は捨てる。
- 通話の声の選択: 声の候補と早さは心の env（`SHANNON_CALL_VOICES` など）にあり、体には env を足していない。`/voice_cast`（持ち主だけ。`SHANNON_CORE_PLATFORM_BINDINGS_JSON` の `ownerUserId`）で候補から選ぶ・切り替える。
  選ばれた声の失敗（429・時間切れ・0 バイトなど）では VOICEPEAK で言い直さず、その文を落とす。心が古く `/v1/platform/voice/cast` が 404 の時は今までどおり VOICEPEAK。
- 発話の話者のマイクラ名（`speakerMinecraftName`）を心へ添える（体の表 `DISCORD_TO_MINECRAFT_NAMES`、コード内の定数）。心がこの欄を許さない版だと、旧形の `/v1/platform/voice/turn` は 400 になる。
- 通話の字幕は既存の UI Mod の送り先（`MINEBOT_UI_MOD_BASE_URL` など）の `/bot_chat` に出す。通話の接続が切れた時は、接続ごとに 1 本だけの見張りが入り直す。
- 戻し方は `SHANNON_DC_VOICE` を外して再起動。
- 実装: `services/discord/voice/`（`dcVoiceGuild.ts`、`utteranceCollector.ts`、`turnQueue.ts`、`bargeIn.ts`、`speechPlayer.ts`、`voiceMouth*.ts`）、`services/llm/voice/dcVoiceTurn.ts`、`services/llm/voice/dcVoiceStt.ts`、`services/integration/shannonCoreVoiceClient.ts`。テスト: `tests/unit/dcVoice*.test.ts`、`voiceMouth.test.ts`、`shannonCoreVoiceClient.test.ts`。

## Discord の通話なしで、UI Mod から声で話す（mod-voice、既定は `SHANNON_DC_VOICE` に従う）

`SHANNON_DC_VOICE=on` の時、体は 127.0.0.1 の TCP（既定 8093）で UI Mod のサーバー側の接続を待つ。マイクラの中の人が MOD のマイク（押して話す／常に聞く）で話すと、
Discord の通話に入っていなくても、通話と同じ声の会話（聞き取り・頭・声・割り込み・独り言）が動く。返事・独り言・完了の一言は、MOD の人に声と字幕で届く。
MOD が全く繋がっていない間は、上の dc-voice の動きから何も変わらない（口を開けて待つだけ）。

- 新しい env（どれも数か文字列で、入切ではない。`config/env.ts` の `dcVoice`）:
  - `SHANNON_DC_VOICE_MOD_PORT`（整数、既定 8093）: MOD のサーバー側が繋ぐ口。127.0.0.1 にだけ結ぶ。使用中なら記録を残して MOD の声だけ使えない（Discord の声はそのまま）。
  - `SHANNON_DC_VOICE_MOD_GUILD`（Discord の guild ID、既定は空）: 通話がなく、頭に束ねられた会話が複数ある時に、MOD の声が入る guild。空なら、通話のある guild、次に束ねられた最初の会話。
  - `SHANNON_DC_VOICE_MOD_MAX_TALKERS`（整数、既定 4）: 同時に話せる MOD の人数。
  - `SHANNON_DC_VOICE_MOD_VOICED_SEC_PER_MIN`（整数、既定 40、最小 5）: 1 人が 1 分に出せる声の秒数。超えたらその人は 60 秒休む。
- 認証: 最初の枠（AUTH）に、体の `MINEBOT_API_TOKEN`（MOD の `backendToken` と同じ値。32 文字以上・空白なし）を入れる。合わなければ切る。新しい接続が古い接続に代わる。
- 枠: `u32 長さ（kind 以降のバイト数）、u8 kind、本文`、数は big-endian。MOD→体は AUTH 0x01・HELLO 0x02・MODE 0x03・BYE 0x04・START 0x05・AUDIO 0x06（16 kHz モノ PCM）・END 0x07・ACK 0x08・LAT 0x09、
  体→MOD は AUTH_OK 0x81・STATE 0x82・PLAY_START 0x83・PLAY_AUDIO 0x84（24 kHz モノ PCM、50 ms ずつ実時間）・PLAY_END 0x85・PLAY_FLUSH 0x86・HEARD 0x88。実物の並びは `tests/unit/modVoiceProtocol.test.ts`、定義は `modVoiceProtocol.ts`。
- 人の同定: マイクラ名を体の表（`DISCORD_TO_MINECRAFT_NAMES`）と guild のメンバーに当てて Discord の ID を使い、見つからなければ `mc:<UUID>`。頭へ渡す `speakerMinecraftName` は MOD の名前そのまま。
- 押して話した発話は `directed: true` を付けて頭へ渡す（旧形は本文の `directed`、一頭形は `presence.directed`）。頭の側が名前なしでも答える。
- 聞き手: 通話にいて耳が生きている人には通話で、それ以外の MOD の人（通話にいない・耳を塞いでいる）には MOD で鳴らす。誰も聞く人がいない間は、独り言（mouth）を `not_in_voice` で受けない。
- 同じ人が Discord と MOD の両方で話しても、MOD で話している間は Discord の入力を取らない（二重に聞こえない）。同じ声を 2 台のマイクが拾った時は、大きい方を残す。
- 部屋は通話がなくても作る（MOD の最初の HELLO で始まる）。通話は後から付け外しし、部屋は作り直さない。MOD の人も通話もない状態が 10 分続いたら閉じる。
- 実装: `services/discord/voice/` の `modVoiceProtocol.ts`・`modVoiceHub.ts`・`modVoiceReceiver.ts`・`compositeReceiver.ts`・`fanOutPlayer.ts`・`modVoiceRoom.ts`・`voicePeople.ts`・`modVoiceLimits.ts`・`roomDedup.ts`。
  テスト: `tests/unit/modVoice*.test.ts`・`fanOutPlayer.test.ts`・`compositeReceiver.test.ts`（試験用の MOD 側は `tests/helpers/modVoiceLinkSim.ts`）。

## 頭は 1 つ（one head、2026-10-20、既定は切）

`SHANNON_ONE_HEAD=on` の時、この体は Discord の耳と口だけになる。文字のメッセージは全部（束縛の有無、持ち主かどうかに関係なく）、
VC の発話も束縛に関係なく、心の `POST /v1/converse` に 1 つの形（誰が・どこで・文字か声か・人前か）で送る。誰がその場にいるか・
何を覚えているか・何を言うかは心が決める。契約は shannon-ios の `docs/one-head-contract.md`。

```dotenv
SHANNON_ONE_HEAD=on
# 声も心に通すには dc-voice も on（VC の受け方・口・相づちは dc-voice のもの）
SHANNON_DC_VOICE=on
```

- 心の側にも `SHANNON_ONE_HEAD=on`（と `SHANNON_PLATFORM_REPLY=on`、`SHANNON_DC_VOICE=on`）が要る。心が 503・403・落ちている・時間切れの時だけ、
  その 1 通・1 発話は旧の作り（invokeGraph、VOICEPEAK）が答える（ログ `[OneHead] fallback`）。
- 心が「言うことは無い」と答えた文字（`done` の `reply` が空）は、何も投稿せず、旧の作りも答えない。
- 体のタスクの追加確認への返事（`[追加要件への回答]`）は、今まで通りこの体が受ける。添付ファイル・画像の URL は「（画像）」に置き換えて送る。
- 戻し方は `SHANNON_ONE_HEAD` を外して再起動（dc-voice・第5a段階の動きに戻る）。
- 実装: `services/integration/oneHeadConverse.ts`、`shannonCoreBridge.ts`（`requestDiscordReply`）、`shannonCoreVoiceClient.ts`（`turn`）。
  テスト: `tests/unit/oneHeadConverse.test.ts`。

## テスト用サーバーも本番で（2026-10-21、既定は切）と声の符号化

`SHANNON_PROD_ALLOW_TEST_GUILD=on` の時、本番（`--dev` でない）もテスト用サーバー（`TEST_GUILD_ID`）のメッセージ・命令・声を受け、
スラッシュコマンドをメインのサーバーとテスト用サーバーの両方に登録する。切（既定）なら今まで通り、本番はテスト用サーバーを
扱わない。dev の動きはスイッチに関係なく同じ。会話をシャノンの心に結ぶには、両側の束縛（体の `SHANNON_CORE_PLATFORM_BINDINGS_JSON`、
心の `SHANNON_PLATFORM_BRIDGE_BINDINGS_JSON`）にテスト用サーバーの `conversationIdPrefix` を足す。

VC の聞き取りは `@discordjs/opus` で復号し、その native addon がこの node / CPU 向けに無い時は `opusscript` で復号する
（`services/discord/voice/opusCodec.ts`）。起動の行は `[VoiceManager] opus codec: @discordjs/opus`（native）、
`... decoding with opusscript`（代わり）、どちらも無い時だけ `voice decoding disabled`。
実装: `services/discord/guildPolicy.ts`、`opusCodec.ts`。テスト: `tests/unit/discordGuildPolicy.test.ts`、`opusCodec.test.ts`。

## 検証

- `backend/tests/unit/shannonCoreBridge.test.ts`
- `backend/tests/unit/discordConversation.test.ts`
- `backend/tsconfig.access-integration.json`

2026-09-18にread projectionをproductionへ反映した。API側は本人200／非本人403、
旧runtime側は本人`available`／非本人`ineligible`／模擬上流障害`unavailable`を確認した。
projection本文を表示せず、長さ上限、state version、timestampを検証し、前後でcanonical
DBのreceipt、thread、message、experience件数が不変かつ`quick_check=ok`であることを確認した。

別ユーザーによるDiscord live canaryは実施していない。ユーザー判断によりscope拡張は
暫定合格として次段階へ進んだため、第三者発言が個人記憶へ入らない保証は二重gateの
自動試験と本番fail-closed probeによる証拠として扱う。


## 本人以外の発言（2026-10-02）

束縛済みの会話では、本人以外の発言もアプリ版Shannonへ写す。アプリ版はその人を
Discordアカウントで識別して「人」として覚え、その会話にいた全員を聞き手として記録する。
契約はアプリ版リポジトリの `docs/platform-people-contract.md`（v1）。

- 本人の発言は従来どおりの本文で送る。
- 本人以外は `conversationKind`（DMは `dm`、それ以外は `channel`）、`sourceDisplayName`
  （envelopeの表示名、無ければDiscordのユーザー名、80文字まで）、`sourceKind: person` を加える。
  表示名が取れない時は送らない。
- 送るのはシャノンが返信したターンだけ。添付・埋め込みは送らない。
- 本人以外のターンで 403・409・429 が返っても、Discordの返信は失敗扱いにしない
  （覚える機能の停止スイッチ、重複、流量制限）。それ以外の失敗は従来どおり安全なerror classだけを記録する。
- 文脈の読み取りは、本人以外の発言でも束縛済みの会話なら行い、`conversationKind` と
  `participants`（その発言者）を付ける。アプリ版がその場にいる人に合わせて内容を絞る。
- 束縛していない会話（友人とのDMなど）は、これまでどおり何も送らない。覚えさせるには会話ごとに束縛を追加する。
