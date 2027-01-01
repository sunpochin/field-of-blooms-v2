<!--
檔案用途：記錄 field-of-blooms-v2 的現行系統架構、核心技術決策 (ADR) 與排除方案。
所在層：repository root；作為設計決策索引，不取代 AGENTS.md 的協作規則。
主要關聯：src/、migrations/、docs/AGENT_MAP.md 與 README.md。
-->

# TECHNICAL.md

## 現行系統架構 (Current System Architecture)

```text
LINE Messaging Webhook (/webhook/line)
  ├─> HMAC-SHA256 驗簽 + 綁定家庭群組（防跨群劫持）
  ├─> 身分解析 (D1 members → 預設家庭 env fallback)
  ├─> Admin 白名單指令 (狀態 / 設定與功能開關 / 避開主題 / 個人記憶與清除記憶 / 通話回饋 / 立即出題 / 跳過今天 / 暫停恢復 / 綁定此群組 / 出題時間 / 打電話 / 統計匯出)
  ├─> 家人語音信箱 (1-on-1 私聊轉交長輩 + 同步推送 mailbox_voice 給同戶客廳平板；群組內自然對話不回音)
  └─> 長輩互動 (dailyFlow + stateMachine + sensitiveFilter + distress red-flag)
        ├─> Gemini Flash (聊天 / 逐字稿 / 經文解釋 / 日間關心)
        ├─> Gemini TTS (Leda 24kHz PCM → WAV → R2 公開網址)
        └─> LINE Reply (免費優先) → 過期自動退回原目標 Push

Realtime Voice Call (/call, /call/ws)
  ├─> /call 客廳平板響鈴 PWA（高對比大字體、Wake Lock、家人語音留言大按鈕播放、16kHz PCM 錄音、24kHz 排程播放與 Barge-in）
  └─> VoiceCallRoom Durable Object (按 householdId 分房)
        ├─> 待機連線：WebSocket Hibernation API ($0 記憶體駐留)，接收排程／LINE「打電話」響鈴與家人語音留言通知（mailbox_voice）
        └─> 通話中：雙向橋接 Gemini Multimodal Live API (BidiGenerateContent, Leda 原生語音)
              ├─> TTFA 延遲遙測（不記原文）＋ 20 分鐘／2.5 分鐘靜音／60 秒斷線三重保護
              ├─> 即時轉錄偵測紅旗詞私訊照護者，並寫回 D1 chat_turns 短期記憶（預設 elder）
              └─> 按 (householdId, subjectKey) 載入與掛斷後背景萃取個人延續記憶（雙模 Live / Pipeline 共用）

Cloudflare Cron (*/10 * * * *)
  └─> runScheduled (依 event.scheduledTime 換算台北時間，載入 active households)
        └─> Cloudflare Queue (sendBatch 100 筆分片，避開 50 subrequest 上限)
              ├─> 08:30 社區據點聚會提醒 / 晨間關心
              ├─> 整點輪替日間關心 (預設家庭 08:30 / 13:00 / 16:00，移除 19:00；Duolingo / 古蘭經·聖經·心經 / 吃飯問候 / 樓下大廳散步文字關心)
              ├─> 20:10 每日固定語音關心來電 (避開 20:00 量血壓與吃飯洗澡，與白天輪替解耦)
              ├─> 每 10 分鐘檢查一次性預約語音來電 (config 表 `scheduled_voice_call_once:<householdId>`，原子消費避免重複響鈴)
              ├─> 週日 20:00 照護者參與週摘要 (僅統計參與率，不做認知推論)
              └─> 03:10 清理超過 7 天的 chat_turns 短期記憶
```

## 核心架構決策與排除方案 (Architectural Decisions & Rejected Alternatives)

| 領域 | 採行設計與實測依據 | 排除方案與理由 |
|---|---|---|
| **對話引擎（B+C 方案）** | 以 `gemini-2.5-flash` 統一承接多輪自由聊天、7 天短期記憶、智慧追問、經文解釋與排程關心；`src/openai/client.ts` 與 `OPENAI_API_KEY` 僅保留供 `evals/` 跨模型評測使用。 | v1 原案「完全不接 AI 自由聊天」過於僵化；線上改由 Gemini 單一供應商集中運用既有額度，排除於 `chat.ts` 繼續優先分流至 OpenAI。 |
| **照護安全與隱私隔離** | `sensitiveFilter` 阻擋失智／憂鬱／「妳忘了嗎」等禁詞（聊天上限 500 字、經文 `SCRIPTURE_MAX_REPLY_LENGTH = 900`）；`detectElderDistressSignal` 偵測跌倒／胸痛等紅旗詞即時私訊照護者；告警、週摘要與長輩語音備份優先私訊 `caregiver`，絕不貼進家庭群組；`safeLog` 嚴禁記錄對話原文。 | 將所有訊息統一貼進家庭群組（造成照護告警暴露與回音洗版）；或在 log 中印出使用者語音逐字稿。 |
| **R2 語音與照片儲存** | `src/config/r2Keys.ts` 集中管理前綴常數與防誤刪護欄：暫存語音固定 `voice/`、`tts/`、`mailbox/`（附 `crypto.randomUUID()` 防枚舉與覆寫）；永久老照片固定 `photos/<householdId>/<uuid>.<ext>` 並以 `config` `prompt_household:<id>` 雙重隔離，免改 D1 schema。`scripts/check-r2-lifecycle.ts` 提供唯讀 lifecycle 檢查與安全範本。**實機注意**：`expire-voice-90d` 規則僅能套用於 `voice/`、`tts/`、`mailbox/`，絕對不可套用於全 bucket（空 prefix）或 `photos/`。 | 僅用日期與 `Date.now()` 當檔名（易遭枚舉與併發覆寫）；或將 lifecycle 刪除規則套用於全 bucket（會誤刪老照片）。 |
| **排程冪等與 Fail-Loudly** | `scheduled()` 使用 `event.scheduledTime` 避免 >60s 延遲漏發；`tryClaimSlot` / `releaseClaimedSlot` 複用 `config` 表單一 SQLite UPSERT 搶佔 `last_sent_slot`；Queue 採單筆 `ack()`/`retry()` 隔離並於達上限時 `sendOpsAlert`；`sendOpsAlert` 查 D1 失敗時立刻退回 `env` 目標。 | 在 Cron 迴圈直接同步推播所有家庭（會觸發 Workers 50 併發 subrequest 上限）；或 D1 故障時連告警一起失效。 |
| **多租戶設定與隔離** | `migrations/0009_household_settings.sql`（`households.settings_json`）搭配列尚未建立／欄位 `NULL` 時的 `config` 表 `household_settings:<id>` 退回機制，`listActiveHouseholdSettings` 批次查詢避免 N+1；只有 `householdId === 1` 才允許退回 `env` 個人化預設與 `config.family_facts`，`hasCaregiver: false` 的家庭自動省略看護與印尼文假設。 | 保留已全數套用完畢之 `no such table` / `no such column` 舊例外分支（徒增維護雜訊）；或讓第 2 戶以上繼承第 1 戶個人參數。 |
| **兩層零飄移 LLM Eval** | `evals/cases.ts` 直接引用線上 `src/gemini/prompt.ts` 與 `sensitiveFilter.ts`（39 題合成案例，含 `voice_call` 12 題 TTS 朗讀友善／句數／話題延伸防催睡／跨次個人記憶延續與同戶跨人隔離／倫理／紅旗詞／跨戶防洩漏 `forbiddenSubstrings`）；Layer 1 離線決定性硬閘門 + Layer 2 跨模型 LLM-as-a-Judge（fail-closed JSON）。PR 改動 prompt 時透過 `.github/workflows/eval.yml` 自動跑實機評測、比對基準線並發送 LINE／Telegram 私訊通知。 | 重度外部 eval 框架（增加依賴與 prompt 漂移風險）；或使用 self-hosted runner 跑公開 repo PR（有任意程式碼執行風險）。 |
| **即時雙向語音通話（取代 20.4s 串行 Spike）** | 以 Cloudflare Durable Object（`VoiceCallRoom`）結合 WebSocket Hibernation 待機與 Gemini Multimodal Live API（`BidiGenerateContent`）雙向即時串流，搭配客廳平板 PWA 與 Android 原生來電接聽（零境外來電 7 秒防詐警示與通話費），將原本三段串行（STT→LLM→TTS）實測 **P50=20.4s / P95=23.7s** 瓶頸重構為原生雙向低延遲通話；以 `realtimeInputConfig.automaticActivityDetection`（`END_SENSITIVITY_LOW`＋預設 `2000ms` 靜音斷句，可由 `VOICE_CALL_TURN_SILENCE_MS` 調整）避免長輩換氣停頓被搶話，並設 20 分鐘硬上限＋2 分 30 秒真實靜音偵測＋60 秒傳輸逾時，搭配 `contextWindowCompression` 與 `sessionResumption`／`GoAway` 無縫續接跨越 Gemini 單線 ~10 分鐘與純語音 ~15 分鐘限制。 | 維持三段串行 HTTP 語音；未設定 `automaticActivityDetection` 任由伺服器高靈敏度預設過早截斷搶話；或直接接 Twilio 外撥（受台灣電信境外來電 7 秒防詐語音警示干擾且無互動對話）。 |
| **Open-Source Hygiene** | `wrangler.toml` 與 `.dev.vars` 列入 `.gitignore`；個人化稱呼與據點透過 `CAREGIVER_NAME`、`GATHERING_PLACE_NAME`、`ELDER_PROFILE_HINT` 注入；公開測試與 Eval 一律使用去識別化合成資料。 | 將舊私有儲存庫直接轉公開（歷史 commit 含真實 ID 與家庭細節）。 |
| **輕量 PR 審查與合併閘門 (`reviewlatch.json`)** | 根目錄僅放無註解純政策檔 `reviewlatch.json`（單人維護者＋AI 模式：鎖定 `baseBranches: ["main"]`、`releaseBranches: []`、GitHub Actions `test` `appId: 15368`、`review: { kind: "approval", logins: [], minimum: 0 }`，移除已廢止的 `mergeMethod` 欄位），並由 `package.json` 的 `pr:status`、`pr:threads`、`pr:gate`、`pr:audit` 直接呼叫 `$PATH` 上嚴格唯讀的 `reviewlatch` CLI。`eval` 因有 `paths:` 過濾不列入 `requiredChecks`，以免非 prompt PR 卡死。`reviewlatch status` 回傳 exit `0`（無未解討論、無 `CHANGES_REQUESTED`、CI 全綠、無 downstream dependents）且經授權後，再執行官方 `gh pr merge <N> --squash --delete-branch --match-head-commit <40-char SHA>`。 | 複製整包 `vendor/reviewlatch` 原始碼進專案；在公開 `package.json` 硬編本機個人家目錄絕對路徑；或保留 `reviewlatch` v1 唯讀版已移除的 `kind: "coderabbit"` / `mergeMethod` / `reviewlatch merge` 命令導致 `policy.keys` 失敗。 |

## 2027-01-01 — 語音通話結束照護者私訊一鍵回饋按鈕與純標籤統計（零 D1 Schema Migration）

- **背景與目標**：讓照護者在收到「小花田語音通話已結束」私訊後可直接點選 LINE Quick Reply 回饋通話品質，且只保存純標籤次數、零對話原文與零個資。
- **資料層（`src/db/repo.ts`）**：沿用既有 `config` 表儲存 `voice_call_feedback:<householdId>:<YYYY-MM-DD>`，以單一 SQLite `json_set`/`json_object`/`json_extract` UPSERT 原子累加 4 個白名單標籤（`natural`、`interrupting`、`bedtime_push`、`missed_continuity`），並以 `json_valid` + `json_type='object'` 防護損毀資料；查詢使用 B-tree 區間掃描（利用 `:` ASCII 58 大於數字隔離 `1` 與 `10`）。
- **通知邊界（`src/domain/memberDelivery.ts`、`src/voice/voiceCallRoom.ts`）**：新增 `getCaregiverLineTargets` 回傳 `{ targetIds, isGroupFallback }`；僅在 1 對 1 照護者私訊（非群組保底且非 LINE `C`/`R` 共享聊天室 ID）送出通話結束摘要時附加 `VOICE_CALL_FEEDBACK_QUICK_REPLIES`，未接與告警通知維持原本純 3 參數推送。
- **指令與權限防護（`src/domain/voiceCallFeedback.ts`、`src/domain/adminCommands.ts`、`src/routes/webhookLine.ts`）**：`webhookLine.ts` 補傳 `role` 給 `handleAdminCommand`；`通話回饋` 必須在 admin 守衛之前攔截，允許照護者或管理員在 1 對 1 私訊記錄／查詢，對未授權角色與群組／多人聊天室一律回禮貌提示（絕不回 `null`），防止指令文字誤流入長輩對話或家人信箱；`最近7天`／`最近30天` 僅在有回饋紀錄時附加純標籤統計列。

---

## 2027-01-01 — 雲端一次性預約語音來電（零 D1 Schema Migration）

### 設計決策與排除方案

- **免 Migration 的單戶預約鍵（`src/db/repo.ts`）**：沿用 `config` 表主鍵 `scheduled_voice_call_once:<householdId>`，JSON 內容為 `{ slotKey, reason, createdAt }`；`slotKey` 嚴格限制為合法台北日曆日期與 10 分鐘步進（`YYYY-MM-DDTHH:MM`）。列舉到期預約採 B-tree 範圍 `[scheduled_voice_call_once:, scheduled_voice_call_once;)` 避開 `LIKE` 萬用字元誤配，遇到損毀 JSON 靜默略過以免單戶異常阻斷全站排程。
- **原子消費與改期防護（`consumeOneTimeVoiceCallSchedule`、`src/scheduled/dailyVoiceCall.ts`）**：Queue 訊息攜帶預約當下的 `slotKey`，執行時先以 `DELETE FROM config WHERE key = ? AND value = ?` 條件刪除並搭配 `runWithClaimedSlot("one_time_voice_call", ...)`，確保併發重試最多撥打一次且不誤刪管理員剛改期的新預約；明確的一次性預約不受 `enableDailyVoiceCall` 開關限制，開場白依台北時段切換（早上不出現晚餐／量血壓字眼，嚴守單一溫和問句與防催睡規則），失敗只記錄並告警而不拋錯重試。
- **排程入口與管理指令（`src/index.ts`、`src/domain/adminCommands.ts`）**：`runScheduled` 在每 `minute % 10 === 0` 且於所有既有 `early return` 之前檢查到期預約並過濾暫停家庭，完全不干擾既有 `08:30`／`20:10` 排程；管理員支援 `預約打電話 [YYYY-MM-DD] HH:MM [備註]`（別名 `預約來電`，支援 `HH` 簡寫、省略日期自動順延明天）、`取消預約打電話`（別名 `取消預約來電`），並於 `狀態` 回報待撥打預約。

---

## 2027-01-01 — 按使用者隔離的個人對話記憶與跨次來電話題延續（零 D1 Schema Migration）

### 設計決策與排除方案

- **免 Migration 的 `(householdId, subjectKey)` O(1) 結構隔離（`src/db/repo.ts`）**：沿用 `config` 表主鍵 `personal_memories:<householdId>:<subjectKey>`（`subjectKey` 預設 `"elder"`，嚴格白名單 `^[a-z0-9][a-z0-9_-]{0,31}$`），依正規化 `topic` 去重覆寫並以 CAS 迴圈保留最近 15 筆；列舉同戶對象採用 B-tree 範圍 `[personal_memories:<id>:, personal_memories:<id>;)`（`;` ASCII 59 緊接在 `:` ASCII 58 之後且大於 `'0'-'9'`），完全避開 SQL `LIKE` 的 `_` 萬用字元與 `household 1` vs `10` 前綴誤判。
- **通話結束後雙重安全萃取（`src/domain/personalMemory.ts`、`src/voice/voiceCallRoom.ts`）**：Live（`endCall`）與 Pipeline（`finalizePipelineCall`）皆於關閉連線並完成照護者 LINE 通知後，背景呼叫輕量 `gemini-2.5-flash-lite`（`thinkingBudget: 0`）萃取最多 4 筆可延續日常話題；若本通含 `detectElderDistressSignal` 求救紅旗詞或安全過濾後使用者字數 `< 10` 則直接跳過，且萃取前與寫入前雙重攔截 `containsBlockedWord`、紅旗詞、考問語氣與家庭 `avoidTopics`，全程 `safeLog` 零原文輸出。
- **同戶跨人雙向隔離與自然延續提示詞（`src/routes/voiceCall.ts`、`src/routes/voiceCallPage.ts`、`src/gemini/prompt.ts`、`src/domain/adminCommands.ts`）**：`/call` 與 `/call/ws` 支援選填白名單 `speaker`/`profile`（不合法或衝突直接回 `400`）；當 `subjectKey !== "elder"` 時不讀取也不寫入主要長輩共用的 `family_facts` 與 `chat_turns`，僅載入該對象個人記憶與家庭 `avoidTopics`。`buildVoiceCallSystemPrompt` 第 4 可選參數於空陣列時維持既有 prompt 逐位元一致，有記憶時指示自然挑選 1 個前次題材順口延續、嚴禁考問「還記得嗎」，並於組裝時再次套用最新 `avoidTopics` 即時生效；另新增 1 對 1 私聊管理指令 `個人記憶 [對象]` 與 `清除記憶 [對象]`。
- **排除方案**：(1) 新增遠端 D1 migration 建表（增加遠端 schema 核准等待與部署順序耦合，現有 `config` B-tree 主鍵已具備完整原子性與隔離性）；(2) 讓 `speaker !== "elder"` 共用 `chat_turns`（會把測試者或其他成員剛聊的內容混進主要長輩的 LINE 與電話短期記憶）；(3) 只在寫入時過濾 `avoidTopics`（若照護者事後才新增避開主題，舊記憶仍會被唸出）。

### 小朋友版

以前小花田講完電話睡一覺起來（超過 24 小時），上次聊到一半的「九層塔煎蛋」就會忘光光；而且如果家裡不同人輪流打電話給小花田，大家的話題還會混在同一個抽屜裡。現在我們幫每個人都準備了一個貼好專屬名牌的小筆記本（`personal_memories:<家庭>:<個人>`）：掛完電話後，小花田會悄悄記下最多幾個開心好聊的生活小事（絕對不記生病或不開心的祕密），下次這個人再打來時，小花田就能順口問「上次說的九層塔後來有煎蛋嗎？」，既不會拿出來考人「妳還記得嗎」，也不會把爸爸聊的爬山誤認成阿嬤聊的歌仔戲喔！

## 2026-12-30 — Phase 0 / Phase 1 低延遲非 Live 串流語音管線（雙模切換，預設維持 `live`）

### 設計決策與排除方案

- **為何建立雙模管線**：重度使用情境（每月 600 分鐘）推估 Gemini Live（未啟用 caching）約 `$41-$88/月`，而串流 STT + Flash-Lite（關閉 thinking）+ 串流 TTS 推估約 `$3.0-$3.7/月`。在維持 `/call/ws?mode=call` 既有協定不變的前提下（Android Galaxy A55 與 `/call` PWA 零改動），新增 `VOICE_CALL_ENGINE` 雙模切換，讓專案可先完成 Phase 0 基準評測再決定是否切換預設。
- **預設維持 `"live"`（Fail-Safe）**：`resolveVoiceCallEngine` 僅在明確設定 `VOICE_CALL_ENGINE="pipeline"` 時啟用新管線，任何空值或拼字錯誤一律維持 `"live"`；在 Phase 0 台國語盲測、TTS 音色核准與實測 TTFA（目標 P50 ≤ 3s / P95 ≤ 4.5s）過關前絕不切換預設。
- **新增模組與分工**：
  - `src/voice/tts.ts`：擴充 `wavFromPcm(pcm, sampleRate = 24000)` 與 8KB 分段 `bytesToBase64`（避開大型 WAV 展開爆堆疊）。
  - `src/voice/pipelineProtocol.ts`：純函式層（引擎與供應商設定解析、硬句尾／10 字軟逗號子句切分、狀態式 Gemini SSE 解析且略過 `thought` part、`createEvenBytePcmChunker` 奇數位元組 PCM16 對齊、柔和應答提示音 `generateAckTonePcm24k`、SSML XML 轉義與 `percentileMs`）。
  - `src/voice/pipelineProviders.ts`：Deepgram Nova-3（單語 `zh-TW`；`language=multi` 不含繁中台灣腔）、Gemini STT、Gemini `streamGenerateContent?alt=sse`（`thinkingBudget: 0`）、Azure Speech `raw-24khz-16bit-mono-pcm`（驗證 region 防主機注入）、ElevenLabs `pcm_24000` 與顯式 opt-in 的 Gemini 串流 TTS（`PIPELINE_TTS_PROVIDER="gemini"`，複用 `GEMINI_API_KEY`／`GEMINI_TTS_MODEL`／`GEMINI_TTS_VOICE` 並走 `x-goog-api-key` header 與 `createEvenBytePcmChunker`）；全程零型別斷言並支援注入 `fetch`。
  - `src/voice/pipelineSession.ts`：管理 VAD（2s 靜音斷句，與 Live 模式共用 `VOICE_CALL_TURN_SILENCE_MS`）、連兩框插話 `barge-in`、應答提示音（嚴格排除於 `ttfaMs` 遙測之外）、送 TTS 前對「累積全文」重驗 `containsBlockedWord` 與長度上限（命中即中止、清佇列並改唸安全保底句，絕不寫入敏感原文）、紅旗告警單通去重鎖、與不含逐字稿的數值遙測。
  - `src/voice/voiceCallRoom.ts`：最小化雙模路由與 `/internal/status` 狀態整合，缺少管線必要金鑰時 fail-closed 回 `503` 並告警；重用既有 `pushDistressAlert` 與通話結束照護者私訊格式。
  - `scripts/bench-voice-pipeline.ts`：重用 `pipelineProtocol` / `pipelineProviders` 的 Phase 0 基準腳本，支援離線 `--dry-run` 與實機 WAV 延遲量測（預設不印逐字稿，`--show-transcript` 才顯示）。
- **排除方案**：(1) 退回早期三段非串行 HTTP 管線（實測 `P50=20.4s / P95=23.7s`，1/10 timeout）；(2) 直接把 `VOICE_CALL_ENGINE` 預設改為 `"pipeline"`（未經台國語盲測與延遲達標驗證）；(3) 只在單一子句檢查 `containsBlockedWord`（會漏攔跨 delta/子句敏感詞）；(4) 不保留奇數位元組暫存直接轉發串流 PCM16（會錯位爆音）；(5) 併入 PR #44（維持獨立 worktree 與任務隔離）。

### 小朋友版

小花田原本打電話用的是「全能即時翻譯電話」（Gemini Live），雖然反應快，但如果天天聊很久，電話費會有點貴。我們先替小花田多蓋一條「省錢快速接力通道」：先用聽寫小幫手把話聽下來、請寫作快手（Gemini Flash-Lite）邊想邊講第一句、再交給唸故事高手（Azure / ElevenLabs）馬上念出來！為了怕等太久，小花田剛聽完還會先「叮」一聲表示「我有聽到喔」。而且我們設了兩道安全鎖：第一，還沒經過真人口音考試之前，開關先預設走原本的電話，完全不影響現在的使用；第二，AI 邊講話時我們會把整段話連起來檢查，只要冒出不能說的敏感字就立刻煞車換成溫柔保底句，絕對不會唸出去！

## 2026-12-30 — 線上回覆統一使用 Gemini（保留 OpenAI 僅供 Eval 跨模型評測）

### 設計決策與排除方案

- **線上回覆統一走 Gemini**：`src/domain/chat.ts` 的 `callExplanationModel` 與 `runGuardedReply` 移除 `OPENAI_API_KEY` 優先分流，所有經文解釋（東方智慧／古蘭經／聖經）與排程關心（據點聚會／Duolingo／吃飯／散步）一律改用 `env.GEMINI_API_KEY` 與 `env.GEMINI_TEXT_MODEL`（`gemini-2.5-flash`），即使 Worker 仍存有 `OPENAI_API_KEY` secret 也不再消耗 OpenAI 額度；未設 `GEMINI_API_KEY` 時直接退回保底句。
- **保留 `src/openai/client.ts` 供 `evals/` 使用**：`evals/run.ts`、`evals/judge.ts` 與 `.github/workflows/eval.yml` 仍保留 OpenAI 作為低頻率的跨模型裁判（Cross-Provider Judge），避免單一廠商盲審；亦不未經使用者核准逕自刪除線上 Worker 的 `OPENAI_API_KEY` secret。
- **排除方案**：(1) 僅靠 `wrangler secret delete OPENAI_API_KEY` 切換（屬遠端 secret 異動，且若日後補設 key 仍會靜默切回 OpenAI）；(2) 一併刪除 `src/openai/client.ts`（會破壞 `evals/` 的跨模型評測能力）。

### 小朋友版

原本小花田回答聊天用 Gemini，但講故事（經文）和打招呼鬧鐘如果看到抽屜裡有 OpenAI 的鑰匙，就會跑去叫 OpenAI 幫忙。現在我們改好規定：小花田平常說話、講經文和早安問候全部只找 Gemini 幫忙，把我們剩下的 Gemini 額度好好用起來；至於 OpenAI 的工具只留著偶爾當模擬考老師，不會在平常聊天時亂花錢喔！

## 2026-12-30 — 移除 19:00 日間時段並固定每日 20:10 晚間來電

### 中文版

將原本綁在 `walk` 日間文字輪替上的語音自動響鈴拆出，並移除預設家庭（household `1`）的 `19:00` 時段：

1. **預設排程調整（`src/db/repo.ts`）**：household `1` 的 `daytimeCheckInHours` 由 `[8, 13, 16, 19]` 改為 `[8, 13, 16]`；新增 `enableDailyVoiceCall` 設定（household `1` 預設 `true`，household `2+` 預設 `false`，採保守 opt-in 避免誤撥他戶）。
2. **獨立 20:10 固定來電（`src/scheduled/dailyVoiceCall.ts`、`src/index.ts`、`src/config/env.ts`）**：沿用既有 `*/10 * * * *` Cron，於台北時間 `20:10`（長輩 `20:00` 量完血壓後、避開吃飯洗澡與週日 `20:00` 週摘要）派送 `sendDailyVoiceCall` Queue 任務；開場白刻意避開「晚安／睡覺」暗示並搭配 `buildVoiceCallSystemPrompt` 話題延伸規則（順著長輩剛提到的細節展開、嚴禁主動催睡收尾，僅在長輩主動表達想掛斷時立即道別）；採 `daily_voice_call` slot 冪等去重，響鈴失敗或未送達時 `sendOpsAlert` 但不拋錯重試（避免連環響鈴擾民）。
3. **與日間文字輪替解耦（`src/scheduled/daytimeCheckIn.ts`）**：移除 `reminderType === "walk"` 後的自動響鈴副作用，保留原本的散步文字關心，避免遇週三／週四聚會時段減少造成來電時間漂移或漏撥。
4. **管理員查詢與開關（`src/domain/adminCommands.ts`）**：`設定` 摘要新增 `晚間來電：開啟（每日 20:10）／關閉`，並支援 `開啟 晚間來電`／`關閉 晚間來電`（不混入日間關心時段提示，第 2 戶亦可透過 LINE opt-in）。

### 小朋友版

以前小花田打電話是跟「散步文字提醒」綁在一起輪流的，所以每天打來的時間會跑來跑去，週三、週四還可能那天剛好沒打。現在我們把 `19:00` 拿掉，改成**每天晚上 `20:10`（剛量完血壓、沒在洗澡吃飯的時候）固定打電話問候媽媽**，而且有記號保護不會重複打兩次。

## 2026-12-29 — LINE 一鍵新增老照片懷舊題與 R2 防誤刪安全閥

### English

Implemented a two-step LINE 1-on-1 photo nostalgia upload flow for caregivers/admins, zero-migration multi-tenant photo prompt isolation, and centralized R2 anti-deletion guardrails without mutating live Cloudflare R2 buckets or D1 schema:

1. **Two-Step DM Upload Flow (`src/domain/photoPrompts.ts`, `src/domain/adminCommands.ts`, `src/routes/webhookLine.ts`, `src/line/client.ts`)**:
   - Because LINE cannot attach captions directly to `image` events, admins send `新增照片 [問題]｜[追問句]` (or `加照片` / `上傳照片` / `老照片`, cancelled via `取消照片`) in a 1-on-1 DM, staging a 10-minute draft under `config` key `photo_draft:<householdId>:<senderId>` after checking `containsBlockedWord` and length limits.
   - Sending the image in 1-on-1 DM downloads the media via `fetchImageContent`, enforces a 10 MB cap and strict JPEG/PNG magic bytes, uploads to `photos/<householdId>/<uuid>.<ext>`, atomically inserts `prompts` (`category='photo'`) + `config` (`prompt_household:<id>`) via `db.batch()`, clears the draft, and replies confirmation (`replyToken` with DM `pushText` fallback).
   - Non-admin DMs receive an explicit denial; group images/stickers from non-elders are ignored to avoid disrupting family chat. Unsolicited images without a draft, invalid formats, R2 failures, and D1 failures all fail loudly (with caregiver feedback, `sendOpsAlert`, best-effort R2 object cleanup on D1 failure, and draft retention for retry).
2. **Zero-Migration Multi-Tenant Photo Isolation (`src/db/repo.ts`, `src/domain/dailyFlow.ts`)**:
   - Added `createPhotoPrompt` using transactional `db.batch` + `last_insert_rowid()`.
   - Updated `pickNextPrompt`, `pickRandomPromptByCategory`, and `getPromptById` with fail-closed `PROMPT_VISIBILITY_SQL`: photo URLs under `/photos/<n>/` must match `householdId`, `config` ownership `prompt_household:<id>` must match `householdId`, and legacy flat photo URLs are restricted strictly to household `1`.
3. **Centralized R2 Prefix & Lifecycle Guardrails (`src/config/r2Keys.ts`, `scripts/check-r2-lifecycle.ts`, `scripts/import-photo.sh`)**:
   - Consolidated all R2 writes (`forward.ts`, `tts.ts`, `familyMailbox.ts`, `photoPrompts.ts`) onto `buildEphemeralVoiceKey` (`voice/`, `tts/`, `mailbox/`) and `buildPhotoR2Key` (`photos/<householdId>/<uuid>.<ext>`).
   - Added read-only `scripts/check-r2-lifecycle.ts` (`--example` / `--file`) to catch all-prefix (`""`) or `photos/`-overlapping deletion rules without touching live R2, and updated `scripts/import-photo.sh` to enforce `household_id`, JPEG/PNG extension checks, prefix checks, and atomic `prompts` + `config` inserts.
4. **Rejected Alternatives**:
   - Adding `migrations/0010_prompts_household_id.sql` right now (unnecessary schema churn and deploy-order coupling when `config` + URL path isolation deliver atomic fail-closed multi-tenancy immediately; can be promoted to an indexed column in a future schema pass).
   - Silently turning every DM image into a prompt (would accidentally archive screenshots, bills, or medicine labels).
   - Auto-mutating live Cloudflare R2 lifecycle rules from code or scripts (violates operational safety; lifecycle updates must be reviewed and applied manually).

### 中文版

上線「LINE 1 對 1 一鍵新增老照片懷舊題」與「R2 防誤刪安全閥」，在**不修改線上 D1 schema 與不主動異動線上 Cloudflare R2 設定**的前提下，完成端到端上傳、跨戶隔離與維運防呆：

1. **兩段式私訊上傳流程（`src/domain/photoPrompts.ts`、`src/domain/adminCommands.ts`、`src/routes/webhookLine.ts`、`src/line/client.ts`）**：
   - 因 LINE 圖片事件無法直接附帶文字說明，管理員先在 1 對 1 私聊傳「`新增照片 問題｜追問句`」（支援 `加照片`／`上傳照片`／`老照片`，可用 `取消照片` 取消），通過 `containsBlockedWord` 與長度檢查後暫存 10 分鐘草稿於 `config`（`photo_draft:<householdId>:<senderId>`）。
   - 接著傳入 JPG/PNG 圖片即自動下載、檢查 10 MB 上限與檔案 magic bytes、上傳至 R2 `photos/<householdId>/<uuid>.<ext>`，並透過 `db.batch()` 原子寫入 `prompts` 與 `config`（`prompt_household:<id>`），完成後回覆確認（`replyToken` 失敗時自動退回 DM `pushText`）。
   - 非管理員私訊傳圖明確拒絕；群組內非長輩的貼圖／照片完全不插話；未先下指令就傳圖、格式錯誤、R2 失敗或 D1 失敗一律明確回報並觸發告警（D1 失敗時盡力刪除剛上傳的 R2 副本並保留草稿方便重試）。
2. **免 Migration 雙重跨戶隔離（`src/db/repo.ts`、`src/domain/dailyFlow.ts`）**：
   - 新增交易型 `createPhotoPrompt`；在 `pickNextPrompt`、`pickRandomPromptByCategory`、`getPromptById` 全面套用 fail-closed `PROMPT_VISIBILITY_SQL`（同時比對 `config` 歸屬與 URL `/photos/<n>/` 路徑），舊版扁平 `photos/` 照片嚴格限定只有第 1 戶可見。
3. **集中化 R2 前綴與生命週期安全閥（`src/config/r2Keys.ts`、`scripts/check-r2-lifecycle.ts`、`scripts/import-photo.sh`）**：
   - 所有語音暫存寫入（`forward.ts`、`tts.ts`、`familyMailbox.ts`）改走 `buildEphemeralVoiceKey`（限定 `voice/`、`tts/`、`mailbox/`），老照片改走 `buildPhotoR2Key`（限定 `photos/<householdId>/`）。
   - 新增唯讀檢查工具 `scripts/check-r2-lifecycle.ts`（`--example`／`--file`）攔截全 bucket（空 prefix）或覆蓋 `photos/` 的刪除規則，並更新 `scripts/import-photo.sh` 支援 `household_id`、副檔名檢查、前綴護欄與原子寫入。
4. **排除方案**：立刻新增 `migrations/0010_prompts_household_id.sql`（增加部署順序耦合與遠端 migration 成本，後續多租戶重整時可再升級為原生欄位）；自動將任何私訊圖片直接收進題庫（易誤存帳單或截圖）；由程式自動改動線上 R2 lifecycle 設定（違反維運安全原則）。

### 小朋友版

以前想幫長輩加一張老照片，得用電腦打指令慢慢上傳，而且還怕倉庫（R2）每 90 天大掃除時不小心把珍貴的老照片也一起丟掉！現在家人只要跟小花田說悄悄話「新增照片 這張是誰呀？」，再把照片傳過去，小花田就會自己檢查是不是真的照片、收進專屬家庭的「永久相簿抽屜（`photos/`）」裡面，貼好門牌（只有自己家看得到，別人家不會偷看到），再跟家人說「收好囉，不會被 90 天大掃除丟掉！」。另外我們也做了一個只看不改的小警報器（`check-r2-lifecycle.ts`），幫忙檢查倉庫大掃除清單是不是只清語音、絕不碰老照片，如果有問題馬上大聲提醒！

## 2026-12-26 — Plan 1 Phase 1 結構瘦身（移除死碼、已停用通道與歷史日記）

### English

Executed Phase 1 of the Plan 1 codebase simplification to eliminate dead code, paused/shelved subsystems, and append-only historical doc bloat without altering any active LINE runtime behavior, D1 migrations, or `evals/` coverage:

1. **Pruned Dead & Shelved Subsystems**:
   - Removed unreachable/legacy scheduled jobs (`src/scheduled/{remind,selfCheck,bibleWisdom,quranWisdom,duolingoCheckIn}.ts` and tests), the shelved speaker latency spike (`src/routes/speakerTurn.ts`, `src/speaker/signature.ts`, `scripts/speaker-latency.ts`, and tests), and 5 zero-caller dead exports from `src/db/repo.ts`.
   - Updated `src/index.ts` Queue consumer to safely log (`queue_unknown_action`) and `ack()` any unrecognized legacy action instead of retrying indefinitely.
2. **Removed Paused Worker Telegram Channel**:
   - Removed `src/routes/webhookTelegram.ts`, `src/telegram/*`, `scripts/setup-telegram-webhook.mjs`, and corresponding test suites, narrowing Worker `channel` types to `"line"` across `env.ts`, `userResolver.ts`, `adminCommands.ts`, `familyMailbox.ts`, `dailyFlow.ts`, `voice/forward.ts`, and `repo.ts`.
   - Kept GitHub Actions Eval Telegram notifications (`.github/workflows/eval.yml`) and `evals/run.ts --notify-telegram` 100% intact by inlining a 10-line `sendTelegramMessage` helper inside `evals/run.ts`.
3. **Compacted Documentation**:
   - Replaced the 1,351-line chronological PR diary in `TECHNICAL.md` with the Current System Architecture and ADR table above, removed superseded `PLAN.md` and `MULTI_TENANT_PLAN.md` (retained in git history), and updated `docs/AGENT_MAP.md`, `README.md`, and `PROGRESS.md`.
4. **Rejected Alternatives**:
   - Deleting `migrations/*.sql` or altering existing D1 columns in this phase (unsafe without remote D1 coordination and low LOC yield).
   - Keeping paused Telegram webhook code in `main` "just in case" (Git history preserves everything for zero ongoing maintenance cost).

### 中文版

執行「方案 1 第一階段」結構瘦身，在不更動任何現行 LINE 線上行為、不動 D1 migration、不影響 `evals/` 評測的前提下，清除死碼、已擱置實驗與日記式文件膨脹：

1. **清理死碼與已擱置實驗**：移除未被 `src/index.ts` 掛載或已停排的 5 個舊排程檔、實測擱置的音箱 spike（保留實測數據於 ADR 表）與 `repo.ts` 中 5 個零呼叫函式；Queue consumer 遇到舊版未知 action 會直接記錄並 `ack()`，避免無限重試。
2. **移除 Worker 端已暫停的 Telegram 通道**：移除 `webhookTelegram`、`src/telegram/*` 與對應測試，將核心流程通道型別收斂為單純的 `"line"`；同時在 `evals/run.ts` 內聯 10 行發送輔助函式，完整保留 `.github/workflows/eval.yml` 與 `--notify-telegram` 的評測結果推播能力。
3. **壓縮技術文件**：將 1,351 行的時間序列變更日記重構為現行架構圖與 ADR 決策表，移除已被取代的 `PLAN.md` 與 `MULTI_TENANT_PLAN.md`（皆完整留存於 Git 歷史），並同步更新 `docs/AGENT_MAP.md`、`README.md` 與 `PROGRESS.md`。

### 小朋友版

我們幫小花田做了一次大掃除！把以前實驗做完就收起來的「音箱測試」、早就關掉不用的舊鬧鐘和重複通道，還有厚厚一大疊已經過時的舊日記，全部安心收進 Git 歷史檔案室裡。現在小花田的背包輕了好多，但它每天在 LINE 陪長輩聊天、唸經文、轉傳語音和考模擬考的本領全都還在，一點也沒有少！

## 2026-12-26 — Plan 1 Phase 2 結構瘦身（真實 SQLite 測試替身、精簡開發依賴與 Eval 壓縮）

### English

Executed Phase 2 of Plan 1 to eliminate the fragile regex SQL simulator, trim heavyweight dev-only dependencies, and compact `evals/` & `test/evals/` without touching any `src/` production logic, `migrations/*.sql`, or `wrangler.toml*`:

1. **Real `node:sqlite` Test Double (`test/testUtils/fakeD1.ts`)**:
   - Replaced the 509-line regex `FakeD1` simulator with Node 22's built-in `DatabaseSync(":memory:")` executing all real `migrations/*.sql` sequentially and resetting seed rows before each test.
   - Loaded `node:sqlite` via `createRequire(import.meta.url)("node:sqlite")` because Vitest 2 / Vite 5's static builtin list does not yet resolve `node:sqlite` directly.
   - Added minimal ambient declarations in `test/testUtils/node-builtins.d.ts` (37 lines) instead of adding `@types/node` to `package.json`, keeping `tsconfig.json` and `package-lock.json` lean.
   - Updated `test/domain/adminCommands.test.ts` to seed `households` row `id=1` and assert `households[0].ask_hour === 11`, as real SQLite exposed that the old regex `FakeD1` silently wrote to `config` when row `1` did not exist.
2. **Trimmed Overweight `devDependencies` & Unused Hook Tooling**:
   - Removed `@vitest/coverage-v8`, `sharp`, `husky`, and `lint-staged` from `package.json` (plus `test:coverage`, `prepare`, `lint-staged` config, `.husky/pre-commit`, and `vitest.config.ts` coverage settings), reducing `package-lock.json` from 5,341 to 3,482 lines (-95 packages).
   - Switched `scripts/generate-richmenu-image.ts` to dynamic `import("sharp")` with an actionable on-demand hint (`npx --package=sharp tsx scripts/generate-richmenu-image.ts`), because `assets/richmenu-default.png` is pre-committed and rarely regenerated.
3. **Behavior-Preserving Compaction of `evals/` & `test/evals/`**:
   - Extracted shared helpers in `evals/graders.ts`, `evals/judge.ts`, `evals/report.ts`, `evals/run.ts`, `evals/cases.ts`, and `test/evals/{cli,graders,report}.test.ts` while preserving all 22 `EVAL_CASES`, Layer 1/2 grading rules, CLI flags, and `.github/workflows/eval.yml` contracts.
4. **Footprint**:
   - Tracked repository footprint went from **101 files / 19,101 lines** (`main` @ `eea498d`) to **101 files / 17,127 lines**, with all **25 test files / 254 tests** passing on real SQLite.

### 中文版

執行「方案 1 第二階段」結構瘦身，在不修改任何 `src/` 線上程式、`migrations/*.sql` 或 `wrangler.toml*` 的前提下，移除手寫 SQL 模擬器、精簡過重開發依賴並壓縮 `evals/` 重複樣板：

1. **改用 Node 內建 `node:sqlite` 執行真實 Migration（取代 509 行 Regex 假資料庫）**：
   - `test/testUtils/fakeD1.ts` 改用 Node 22 內建 `DatabaseSync(":memory:")` 依序載入真實 `migrations/*.sql`；因 Vitest 2 / Vite 5 靜態內建模組解析尚未收錄 `node:sqlite`，採 `createRequire(import.meta.url)("node:sqlite")` 動態載入。
   - 新增 37 行的 `test/testUtils/node-builtins.d.ts` 最小型別宣告，**排除引入 `@types/node`** 以免再度膨脹 `package-lock.json`。
   - 真實 SQLite 暴露出舊版 regex `FakeD1` 在缺少 `households` row `1` 時會誤寫 `config` 的假行為，已於 `test/domain/adminCommands.test.ts` 補齊 `fake.addHousehold({ id: 1 })` 並改為驗證 `households[0].ask_hour === 11`。
2. **移除過重 `devDependencies` 與 Git Hook 樣板**：
   - 自 `package.json` 移除 `@vitest/coverage-v8`、`sharp`、`husky`、`lint-staged`（含 `test:coverage`、`prepare`、`.husky/pre-commit` 與 `vitest.config.ts` coverage 設定），`package-lock.json` 由 5,341 行降至 3,482 行（移除 95 個套件）。
   - `scripts/generate-richmenu-image.ts` 改為動態 `import("sharp")` 並在缺少套件時提示以 `npx --package=sharp tsx scripts/generate-richmenu-image.ts` 隨用隨跑。
3. **無損壓縮 `evals/` 與 `test/evals/`**：
   - 抽出共用格式化、驗證與測試輔助函式，完整保留全部 22 題 `EVAL_CASES`、Layer 1/2 評分規則、所有 CLI 參數與 `.github/workflows/eval.yml` 介面。
4. **檔案規模變化**：
   - 追蹤檔案總量自 `101 檔 / 19,101 行` 降為 `101 檔 / 17,127 行`，全數 **25 個測試檔 / 254 項單元測試** 皆在真實 SQLite 上通過。

### 小朋友版

這次我們幫小花田的「模擬考場」跟「工具箱」做瘦身！以前測試用的假資料庫是用文字規則硬拼出來的，現在直接換成電腦內建的真 SQLite 資料庫，連真實的建表說明書一起測試，更準也少了幾百行；工具箱裡平常根本用不到的圖片轉檔與自動檢查外掛也先清掉，讓專案安裝變得更輕巧，而且原本的 254 個小測驗和 22 題模擬考一題都沒少，全部綠燈通過！

## 2026-12-29 — 台灣天氣與 24 節氣自然開場

### 設計決策與排除方案

- **零依賴天文計算 24 節氣**：`src/domain/weatherContext.ts` 採用 Jean Meeus《Astronomical Algorithms》第 25 章低精度太陽視黃經公式，依台北時區（UTC+8）跨年計算當日與即將到來的 24 節氣；排除硬寫死年份查表（避免 ±1 天誤差與過期失效）與引入肥重曆法套件。
- **免 Key Open-Meteo 輕量查詢＋2 秒 timeout 靜默退回**：預設以台北座標（`25.033, 121.5654`）查 Open-Meteo 目前氣溫與 WMO 天氣代碼，`AbortController` 設 `2000ms` 超時；任何網路失敗、非 2xx、超時或 JSON 格式異常皆只記短代碼 `safeLog` 並靜默退回純節氣，**絕不阻擋推播或觸發告警**。排除付費氣象 API 與強制依賴天氣查詢（避免外部抖動拖垮排程）。
- **嚴守「永不要求長輩做事」鐵律**：所有 24 節氣與天氣氛圍文案僅描繪環境與自在陪伴（例如「外面下著毛毛雨，待在家裡喝杯熱茶很舒服」），且 `src/gemini/prompt.ts` 的 `renderWeatherContext` 明文禁止模型改寫成叮嚀或提醒句式（如「記得多穿衣服」「要多喝水」「去散步」「別忘了帶傘」），並由 `test/domain/weatherContext.test.ts` 與 `evals/cases.ts`（2 題新增案例）把關。
- **涵蓋範圍**：僅融入 `daytimeCheckIn.ts` 的 `duolingo`、`meal`、`walk`（含 `walk` 的客廳平板語音響鈴 `greetingPrompt`）及無金鑰保底句；**刻意排除** `wisdom`（古蘭經／聖經／心經）經文陪伴，保留固定經文引用格式與字數預算。無須修改 D1 schema。

### 小朋友版

我們幫小花田多裝了一個「看窗外的小眼睛」跟「二十四節氣小月曆」！每天白天要跟阿嬤打招呼之前，小花田會先自己算出今天是不是冬至、立春，再偷偷看一眼外面有沒有下雨或涼涼的；要是網路剛好忙線，它也不會慌張或忘記打招呼，還是會照著節氣溫柔地開頭說「今天正好是冬至，屋裡暖暖的好自在」或「外面下著毛毛雨，待在家裡喝杯熱茶很舒服」。更重要的是，小花田只陪阿嬤聊天看風景，不會囉唆叫阿嬤多穿衣服、帶雨傘或一定要去散步喔！

## 2026-12-26 — Plan 1 Phase 3 結構瘦身（`src/` 核心無損去重複與過時 Schema Fallback 收斂）

### English

Completed Phase 3 (final phase) of Plan 1 to deduplicate `src/` production modules without removing any active runtime feature, weakening safety guardrails, or touching applied `migrations/0001..0009*.sql`:

1. **Converged `src/db/repo.ts` (785 → 609 lines)**:
   - Removed obsolete pre-0007 / pre-0009 `no such table: households`, `no such table: members`, and `no such column: settings_json` catch branches (verified all 9 migrations are applied on remote D1 and `node:sqlite` `FakeD1`), while preserving NULL / missing-row `config` fallbacks and strict `householdId === 1` tenant isolation.
   - Extracted shared household-scoped `config` helpers, `runWithClaimedSlot` (shared across `daytimeCheckIn`, `reheGathering`, and `weeklyDigest`), and removed zero-caller `markReminded` plus `FakeD1.simulateMissingSettingsColumn`.
2. **Unified Generation & Guardrail Pipelines (`src/domain/chat.ts` 582 → 428 lines, `src/gemini/prompt.ts` 328 → 304 lines)**:
   - Consolidated the 6 duplicated explanation/check-in flows (`generateSutraReply`, `generateQuranReply`, `generateBibleReply`, `generateDuolingoCheckIn`, `generateReheGatheringReminder`, `generateMealCheckIn`) into `runGuardedReply` / `runScriptureReply`, parallelizing daily cap D1 queries and unifying opening-address stripping + `sensitiveFilter` checks.
   - Extracted `buildFixedVersePrompt` and shared persona variable resolution in `src/gemini/prompt.ts` with zero prompt drift across all 22 `EVAL_CASES`.
3. **Deduplicated Delivery, Webhook, Queue & Client Adapters**:
   - Unified LINE JSON POST handling (`src/line/client.ts`), session-decline & quick-reply helpers (`src/domain/dailyFlow.ts`), webhook `waitUntil` error/alert wrappers (`src/routes/webhookLine.ts`), Queue batch fan-out (`src/index.ts`), and Gemini timeout wrappers (`src/gemini/client.ts`), and removed unused `familyMailboxSenderLabel`.
4. **Footprint (Plan 1 Complete)**:
   - `src/` shrank from **4,930 → 4,237 lines** (-693 lines, -14.1%), bringing total tracked repository footprint from **23,510 lines** (pre-Plan 1) down to **16,446 lines** (-30.0%) across 101 files, with all **25 test files / 254 tests** and **22/22 `eval:dry`** checks passing.

### 中文版

完成「方案 1 第三階段（最終階段）」核心無損去重複，在 100% 保留所有現役功能、5 條設計鐵律與已套用 `migrations/0001..0009*.sql` 的前提下收斂 `src/` 重複樣板：

1. **收斂 `src/db/repo.ts`（785 → 609 行）**：移除遠端與本機皆已套用完畢之 `no such table`／`no such column: settings_json` 過時例外分支（保留列未建立或欄位 `NULL` 時的 `config` 退回與第 1 戶嚴格隔離），抽出分戶 `config` 讀寫與 `runWithClaimedSlot` 排程搶佔輔助，並移除零呼叫的 `markReminded` 與 `FakeD1.simulateMissingSettingsColumn`。
2. **統一生成與敏感詞防線管線（`src/domain/chat.ts` 582 → 428 行、`src/gemini/prompt.ts` 328 → 304 行）**：將 6 支經文與排程關心的「金鑰檢查 → 並行每日額度查詢 → 人設與長期記憶載入 → 模型呼叫 → 開頭稱呼清理與 `sensitiveFilter` → 保底句」收斂為 `runGuardedReply`／`runScriptureReply`；在 `prompt.ts` 抽出 `buildFixedVersePrompt` 與共用人設變數解析，22 題 `EVAL_CASES` 零飄移全過。
3. **收斂通道與流程轉接樣板**：精簡 `dailyFlow.ts`（619 → 456 行）、`line/client.ts`、`webhookLine.ts`、`index.ts`、`scheduled/*`、`voice/forward.ts` 與 `gemini/client.ts` 重複包裝，補齊缺漏的檔案導覽註解並移除零呼叫的 `familyMailboxSenderLabel`。
4. **方案 1 總體成果**：`src/` 由 **4,930 行降至 4,237 行**（-693 行）；全倉追蹤總行數自方案 1 啟動前的 **23,510 行降至 16,446 行**（累計精簡 **-30.0%**），**25 檔 / 254 項真實 SQLite 單元測試**與 **22/22 `eval:dry`** 全數通過。

### 小朋友版

這最後一步，我們幫小花田整理了「大腦裡重複抄寫的筆記本」！以前小花田講佛經、古蘭經、聖經，還有關心吃飯跟學英文時，每一篇都把「檢查額度、檢查安全字眼、準備備用暖心話」重新抄寫一遍，資料庫裡也留著早就升級完畢的舊備用通道。現在我們把它們整合成乾淨俐落的共用流程，一口氣少了快七百行重複程式碼，不但更好讀、更不容易改錯，而且陪伴長輩的每一項功能都跟原本一模一樣溫暖可靠！

## 2026-12-29 — 家人語音留言板連動客廳平板

### 設計決策

1. **零 D1 Migration，複用 `VoiceCallRoom` Durable Object `ctx.storage`**：家人私訊語音上傳 R2 並完成 LINE 轉交後，以 best-effort 方式呼叫 `triggerHouseholdMailboxVoice(env, householdId, ...)` 送往 `household-${householdId}` 專屬 DO 的 `POST /internal/mailbox-voice`。DO 內存保留最新一則未讀留言（`pendingMailboxVoice`，TTL 7 天，避免平板休眠或重連後錯過留言），無須新增 D1 資料表。
2. **嚴格跨戶隔離與稱謂去識別化**：
   - DO 端驗證 `http:` / `https:` 網址、拒收非法 `householdId`，並在廣播與重連補推時雙重比對 socket attachment 的 `householdId`（偵測異常跨戶寫入回 `403`）。
   - `sanitizeMailboxSenderLabel` 僅放行親屬／角色稱謂（例如「兒子」「女兒」「孫女」「家人」），LINE ID、Email、電話或非親屬任意字串一律退回「家人」，避免把個資留在常亮的客廳螢幕。
   - `safeLog` 僅記錄送達台數或失敗事件代碼，絕不寫入 R2 音檔 URL 或個資標籤。
3. **客廳平板零負擔播放體驗**：
   - 待機畫面以高對比暖橘色卡片與超大按鈕顯示「{稱謂}留了一段語音給您 💌（點一下播放）」，並與綠色「主動打給小花田」及紅色「掛斷電話」明確區分。
   - 採用原生 `Audio` 元素（`preload="none"`）直接播放 R2 `m4a` 檔，**排除** `fetch` + `decodeAudioData`，避免跨網域 CORS 限制與 iPadOS 解碼相容問題。
   - 播放完畢或按「收起」會自動關閉提示卡並送出 `mailbox_voice_dismiss` 同步同戶其他平板；同時保留冷靜的「再聽剛剛的留言」小按鈕，避免長輩誤觸收起或沒聽清楚。來電或撥出通話會立即停止語音播放，確保音訊不重疊；播放失敗一律顯示清楚的繁體中文重試提示（絕不無聲失敗）。

### 排除方案

- **新增 D1 `mailbox_messages` 資料表**：目前需求僅需在客廳平板呈現最新未讀留言與最近一則重聽，複用 DO `ctx.storage` 與既有的 R2 90 天音檔可達成零 schema 變更、零遠端 migration 風險。
- **使用 Web Audio `decodeAudioData`**：需要額外設定 R2 CORS 標頭且耗用記憶體，原生 `Audio` 更輕巧穩健。
- **在平板推播失敗時中斷 LINE 轉交或誤報 LINE 失敗**：平板屬於加值連動通道，既有的 LINE 推播與告警必須完全不受影響。

### 小朋友版

以前家人傳語音給長輩時，長輩一定要打開 LINE 才聽得到。現在只要家人傳一段語音，客廳的平板也會自動亮出一張大大的暖橘色卡片，寫著「家人留了一段語音給您」；長輩輕輕點一下就能直接聽家人的聲音，聽完或按「收起」卡片就會安靜收起來，如果還想再聽一次，旁邊也有「再聽剛剛的留言」按鈕。而且每個家庭的平板都住在自己專屬的房間，絕對不會收到別家人的語音喔！

## 2026-12-26 — 即時雙向語音通話（Durable Objects + Gemini Live API + 平板響鈴 PWA）

### English

Built an end-to-end real-time bidirectional voice call subsystem (`VoiceCallRoom` Durable Object + Gemini Multimodal Live API + Elder-Friendly Tablet Ringing PWA) to solve two real-world constraints at once: (1) elders often miss or ignore LINE text/audio bubbles, and (2) our earlier serial STT→LLM→TTS speaker spike averaged **P50=20.4s / P95=23.7s** e2e latency:

1. **Zero-Cost Standby + Stateful Live Bridge (`src/voice/voiceCallRoom.ts`, `src/voice/liveProtocol.ts`)**:
   - Standby living-room tablet WebSockets use the **Durable Object WebSocket Hibernation API** (`ctx.acceptWebSocket`), incurring zero memory duration cost while idle and waking immediately when triggered by scheduled `"walk"` check-ins or the LINE admin command `打電話`.
   - Active calls open an outbound WebSocket to Gemini Multimodal Live API (`BidiGenerateContent`, `gemini-2.5-flash-native-audio-latest`, `Leda` voice, API key strictly server-side), streaming 16kHz PCM16 mic input and 24kHz PCM16 voice output with instant **barge-in (`interrupted`)** playback flush and **TTFA latency telemetry**.
   - Three-tier safety circuit breakers (`VOICE_CALL_MAX_DURATION_MS = 1200s`, true speech `VOICE_CALL_SILENCE_TIMEOUT_MS = 150s`, transport idle `60s`) combined with Gemini Live `contextWindowCompression` and make-before-break `sessionResumption`/`goAway` reconnects let conversations continue seamlessly past Gemini's ~10-minute connection lifetime and ~15-minute uncompressed audio limit.
2. **Care Safety & Multi-Tenant Auth (`src/routes/voiceCall.ts`, `src/routes/voiceCallPage.ts`)**:
   - Fail-closed `VOICE_CALL_TOKEN` auth (constant-time comparison + per-household HMAC derivation for `household >= 2`), `Referrer-Policy: no-referrer`, and `Cache-Control: no-store`.
   - Live user transcripts are checked against `detectElderDistressSignal` for immediate private caregiver LINE alerts and persisted to D1 `chat_turns` without logging raw speech text.
   - Incoming calls play a continuous classic dual-tone telephone ringtone (`440+480Hz` with `880+960Hz` harmonics and `18Hz` bell flutter in a 3-second double-ring cycle) for up to `90s` (`PENDING_RING_TTL_MS`), stopping oscillators immediately on answer/decline and providing a continuous 3-cycle preview toggle.
3. **Rejected Alternatives**:
   - Keeping the serial HTTP STT→LLM→TTS pipeline (20.4s P50 latency is unusable for voice).
   - Direct overseas Twilio PSTN dialing as primary channel (triggers mandatory Taiwan 7-second anti-scam voice warning on mobile phones and incurs per-minute voice charges).

### 中文版

上線「即時雙向語音通話」子系統（`VoiceCallRoom` Durable Object + Gemini Multimodal Live API + 客廳平板響鈴 PWA），同時解決長輩容易略過手機 LINE 訊息、以及先前三段串行音箱延遲過高（實測 **P50=20.4s / P95=23.7s**）的兩大瓶頸：

1. **零待機成本＋有狀態雙向橋接（`src/voice/voiceCallRoom.ts`、`src/voice/liveProtocol.ts`）**：
   - 平板待機連線採 **Durable Object WebSocket Hibernation API**（`ctx.acceptWebSocket`），平時零記憶體駐留成本；收到排程 `"walk"` 關心或 LINE 管理指令「`打電話`」時立即響鈴喚醒。
   - 接聽後建立出站 WebSocket 連向 Gemini Live API（`BidiGenerateContent`、Leda 原生語音、API Key 嚴格留存雲端），支援 16kHz 收音 / 24kHz 播放、長輩插話 **Barge-in（`interrupted`）** 立即清音與 **TTFA 首字音訊延遲遙測**，並設 **20 分鐘硬上限＋2 分 30 秒真實靜音逾時＋60 秒無封包逾時**，搭配 `contextWindowCompression`（`64k → 32k` 滑動視窗）與 `sessionResumption`／`GoAway` make-before-break 自動續接跨越 Gemini 單線 ~10 分鐘與純語音 ~15 分鐘限制。
2. **照護安全與多租戶隔離（`src/routes/voiceCall.ts`、`src/routes/voiceCallPage.ts`）**：
   - Fail-closed `VOICE_CALL_TOKEN` 密碼驗證（常數時間比對，第 2 戶以上強制使用各戶 HMAC 衍生密碼）；通話轉錄即時掃描 `detectElderDistressSignal` 紅旗詞私訊照護者，並寫回 D1 `chat_turns` 短期記憶（日誌嚴禁印出原文）。
   - 來電響鈴採用純 Web Audio 合成的傳統電話雙音連續鈴聲（`440+480Hz` 疊加 `880+960Hz` 泛音與 `18Hz` 振鈴調變，每 3 秒「鈴鈴鈴— 鈴鈴鈴—」循環），最長響鈴 90 秒（與 `PENDING_RING_TTL_MS` 同步）讓長輩不疾不徐走到客廳接聽，接聽或拒接時立即切斷振盪器並支援連續測試預覽切換。
3. **排除方案**：
   - 沿用三段串行 HTTP 語音管線（20.4 秒延遲無法自然對話）。
   - 直接採用海外 Twilio 外撥台灣手機（受台灣電信境外來電強制 7 秒防詐語音警示干擾且有通話費）。

### 小朋友版

以前小花田寄語音信給媽媽，如果媽媽沒打開手機就聽不到；現在我們在客廳放了一台專屬平板，像一台真的綠色電話機！平常它安靜省電地在桌邊等，時間到或家人傳「打電話」時，就會像家裡的傳統電話一樣「鈴鈴鈴— 鈴鈴鈴—」響個不停（最多會響 90 秒，讓媽媽慢慢走過來不用趕），媽媽只要按一下大大的綠色「接聽小花田」，鈴聲會馬上停下來並接通聊天，就算講到一半插話小花田也會馬上停下來聽她說；萬一聽到她說跌倒或不舒服，還會立刻偷偷私訊通知家人，而且如果連續 2 分半沒人講話或講滿 20 分鐘，就會自動結束讓大家休息喔！

## 2026-12-29 — 語音通話體驗、參與回報與 Fail-Loudly 告警強化（#1 + #2 + #8）

### English

Upgraded the living-room tablet voice call workflow with proactive elder calling, caregiver status visibility, privacy-safe participation reporting, and Fail-Loudly stability alerts—with zero D1 schema migrations:

1. **Proactive Calling & Hibernation-Safe Heartbeat (`src/routes/voiceCallPage.ts`, `src/voice/voiceCallRoom.ts`, `src/domain/adminCommands.ts`)**:
   - Upgraded the standby CTA button to a high-contrast extra-large `想跟小花田聊天 📞` button reusing the authenticated `/call/ws?mode=call` path, with accessible `:focus-visible`, `touch-action: manipulation`, and responsive `text-wrap`.
   - Separated lightweight `heartbeat` messages (on connect, visibility resume throttled to 60s, and every 5 min) from the 30s `ping`/`pong` keepalive because Cloudflare's `setWebSocketAutoResponse` intercepts `ping` at the edge without waking the Durable Object.
   - Persisted `lastHeartbeatAt` in DO storage (guarded by `lastHeartbeatVersion` against stale reads) and exposed it via `GET /internal/status` + `getHouseholdVoiceStatus`, surfaced in the admin `狀態` command in Taipei time (`YYYY-MM-DD HH:mm`).
2. **Caregiver Participation Notice & Weekly Digest (`src/voice/voiceCallRoom.ts`, `src/db/repo.ts`, `src/domain/participationSummary.ts`, `src/scheduled/weeklyDigest.ts`)**:
   - On ended connected calls (hangup/timeout/drop) or 90-second unanswered rings (backed by DO `storage.setAlarm` + `alarm()`, plus lazy-expiry fallback with atomic `callId` claim), privately notifies caregivers via `getCaregiverLineTargetIds` with metadata only (duration, turns, end reason, or unanswered notice)—never transcripts or cognitive inferences.
   - Reused the existing `config` table (`voice_call_stats:<householdId>:<YYYY-MM-DD>`) with atomic SQLite `json_object`/`json_extract` upserts and bounded prefix range queries (safe against `1` vs `10` because `:` ASCII 58 > `'9'` ASCII 57), aggregating answered/missed calls and total duration into `adminCommands` and Sunday `weeklyDigest`.
3. **Fail-Loudly Ops Alerts (`src/voice/voiceCallRoom.ts`, `src/scheduled/daytimeCheckIn.ts`, `src/domain/adminCommands.ts`)**:
   - Fires `sendOpsAlert` on missing `GEMINI_API_KEY`, bridge initialization errors, Gemini setup send failures, Gemini WebSocket `error` / pre-ready `close` / pre-ready timeout (deduplicated once per session via `opsAlerted`), broken standby broadcast (`standbyCount > 0 && delivered === 0`), and ring trigger failures in `daytimeCheckIn` (`delivered === 0` or error) and admin `打電話`.
4. **Rejected Alternatives**:
   - Updating `lastHeartbeatAt` inside `ping` only (silently broken in production due to edge auto-response).
   - Adding a new D1 table/migration for voice call stats when atomic per-household/date JSON counters in `config` suffice with zero migration risk.
   - Sending `sendOpsAlert` inside `POST /internal/ring` whenever `standbyCount === 0` (would double-notify the caregiver during manual `打電話` commands that already reply directly).

### 中文版

在不新增 D1 schema migration 的前提下，一次完成客廳平板語音通話的主動撥打體驗、在線狀態回報、照護者參與通知與 Fail-Loudly 告警：

1. **主動撥打大按鈕與 Hibernation 安全心跳（`src/routes/voiceCallPage.ts`、`src/voice/voiceCallRoom.ts`、`src/domain/adminCommands.ts`）**：
   - 將待機畫面主按鈕升級為高對比超大按鈕「想跟小花田聊天 📞」，沿用 `/call/ws?mode=call` 驗證流程，並強化鍵盤 `:focus-visible`、觸控回饋與文字換行排版。
   - **刻意區分 `ping` 與 `heartbeat`**：因為 Cloudflare `setWebSocketAutoResponse` 會在邊緣直接回覆 `ping` 而不會喚醒 Durable Object，`heartbeat`（連線時、頁面恢復且距上次 >= 60 秒、每 5 分鐘一次）才會真正喚醒 `webSocketMessage` 寫入 `lastHeartbeatAt` 至 DO storage，並透過 `GET /internal/status` 與 `getHouseholdVoiceStatus` 在 `狀態` 指令回報台北時間的在線／離線狀態。
2. **通話參與回報與週摘要整合（`src/voice/voiceCallRoom.ts`、`src/db/repo.ts`、`src/domain/participationSummary.ts`、`src/scheduled/weeklyDigest.ts`）**：
   - 已接通通話結束（掛斷／超時／斷線）或響鈴 90 秒未接聽（透過 DO `storage.setAlarm` 與 `alarm()` 定時喚醒，並搭配 `loadFreshPendingRing` 原子認領作為防漏保底），會自動私訊該戶照護者簡短參與回報（時長、輪數、結束方式或未接聽），嚴禁夾帶任何對話原文或認知推論。
   - 複用既有 `config` 表儲存 `voice_call_stats:<householdId>:<YYYY-MM-DD>`，以單一 SQLite `json_object`/`json_extract` UPSERT 原子累加並以嚴格前綴區間查詢（利用 `:` ASCII 58 大於數字避免第 1 戶誤撈第 10 戶），同步呈現在 `最近7天`、`最近30天`、`週摘要匯出` 與週日 `weeklyDigest`。
3. **Fail-Loudly 營運告警（`src/voice/voiceCallRoom.ts`、`src/scheduled/daytimeCheckIn.ts`、`src/domain/adminCommands.ts`）**：
   - 當缺 `GEMINI_API_KEY`、橋接初始化失敗、setup 送出失敗、Gemini WS `error` 或尚未 `setupComplete` 即 `close`／逾時（每通以 `opsAlerted` 去重僅告警一次）、有待機連線卻廣播送出 0 則，以及 `daytimeCheckIn` 散步響鈴未送達／失敗或管理員 `打電話` 呼叫異常時，立即呼叫 `sendOpsAlert`。
4. **排除方案**：
   - 僅靠 `ping` 更新心跳（在 Hibernation 邊緣自動回覆下永遠不會觸發）。
   - 為語音通話統計新增 D1 migration 與資料表（既有 `config` 表即可安全原子累加）。
   - 在 `POST /internal/ring` 對 `standbyCount === 0` 直接發告警（管理員手動 `打電話` 已直接回覆離線狀態，避免重複通知洗版）。

### 小朋友版

這次我們幫客廳的小花田電話裝上了三個超實用的新功能！第一，待機畫面多了一顆又大又清楚的綠色按鈕「想跟小花田聊天 📞」，長輩想講話隨時一按就能打給小花田，而且平板會定時偷偷舉手跟系統報平安，家人傳「狀態」就能立刻知道平板有沒有乖乖開著、最後一次報平安是幾點。第二，每次講完電話或響了 90 秒沒人接，小花田會自動私訊告訴家人「今天聊了幾分鐘、幾輪」或「剛剛未接聽」，每個星期天的成績單也會一起算進去，而且絕對不會偷抄媽媽講了什麼話。第三，萬一電話線或 AI 真的出狀況壞掉了，小花田會馬上拉響警報通知家人來檢查，不會安靜裝沒事！

## 2026-12-26 — 每日樓下大廳散步與具體是非題照護關心

### English

Added a daily lobby-walk and concrete body/sleep check-in (`walk`) to 小花田's persona and daytime rotation while preserving multi-tenant isolation and open-source privacy hygiene:

1. **Per-Household Setting (`enableWalkCheckIn` in `src/db/repo.ts`)**:
   - Stored inside the existing `households.settings_json` JSON payload (zero D1 schema migration needed).
   - Defaults to `true` for household `1` and `false` (opt-in) for household `2+` so secondary households never receive unsolicited lobby-walk or caregiver prompts.
2. **Care-Communication & Lobby-First Prompt Rules (`src/gemini/prompt.ts`, `src/domain/chat.ts`)**:
   - Updated `buildPersona` and added `buildWalkCheckInPrompt` + `generateWalkCheckIn` to encourage going down to the building lobby for 10–15 minutes every day regardless of weather before deciding whether to step outside the community gate.
   - Replaced open-ended discomfort questions (e.g., 「有沒有不舒服？」) and alarming/lecturing language with concrete yes/no or two-choice questions (e.g., knee stiffness compared to yesterday, waking up >2 times at night), respecting `hasCaregiver` and `CAREGIVER_NAME` without hardcoding any real names or community names in the public repository.
3. **4-Way Daytime Rotation (`src/scheduled/daytimeCheckIn.ts`)**:
   - Expanded `DAYTIME_REMINDER_TYPES` to `["duolingo", "wisdom", "meal", "walk"]`, aligning 1:1 with household 1's four daytime slots (`[8, 13, 16, 19]`) so the elder receives one lobby-walk & concrete check-in daily.
4. **Rejected Alternatives**:
   - Hardcoding real caregiver or building names in `src/` or `evals/` (violates open-source privacy hygiene; personal names belong in gitignored `wrangler.toml` / private `family_facts`).
   - Adding a new D1 column or separate cron slot (unnecessary schema churn when `settings_json` + the 4-slot daytime rotation already cover it cleanly).

### 中文版

為小花田補上「每天先到樓下大廳走走再決定要不要出社區大門」與「用具體是非題／二選一關心身體作息」的照護指引與每日排程，同時維持多租戶隔離與公開儲存庫零個資原則：

1. **分戶功能開關（`src/db/repo.ts` 的 `enableWalkCheckIn`）**：沿用既有 `households.settings_json` 儲存（無須 D1 schema migration），第 1 戶預設開啟、第 2 戶起採保守預設關閉（opt-in）。
2. **人設與主動關心提示詞（`src/gemini/prompt.ts`、`src/domain/chat.ts`）**：更新 `buildPersona` 並新增 `buildWalkCheckInPrompt`／`generateWalkCheckIn`，鼓勵先穿外套搭電梯到樓下大廳走 10～15 分鐘再決定是否出社區大門；改用具體是非題或二選一（例如膝蓋有沒有比昨天緊、半夜是否起來超過兩次）取代容易被回「沒有」的開放式「有沒有不舒服？」，並嚴禁說教或驚嚇語氣。所有看護與大樓資訊皆由 `CAREGIVER_NAME` 與私密 `family_facts` 動態注入，不進公開程式碼。
3. **4 向日間關心輪替（`src/scheduled/daytimeCheckIn.ts`）**：將 `DAYTIME_REMINDER_TYPES` 擴充為 `["duolingo", "wisdom", "meal", "walk"]`，恰好對齊預設家庭每天 4 個時段（8、13、16、19 點），確保每天都會發送一次大廳散步與具體關心。
4. **排除方案**：在公開程式碼寫死真實姓名或社區名稱（違反公開隱私保護）；另建 D1 欄位或額外 Cron（現有 JSON 設定與 4 時段輪替即可乾淨涵蓋）。

### 小朋友版

我們教會了小花田兩個貼心的新本領！第一，如果天氣冷冷的讓長輩不想出門，小花田不會碎碎唸，而是會溫柔約她「先穿外套搭電梯到樓下大廳走十分鐘看看，到樓下再決定要不要出社區大門就好」，而且有人陪著走更安心。第二，因為長輩常怕麻煩別人而說「沒有不舒服」，小花田學會不問太籠統的問題，改問像「今天膝蓋有沒有比昨天緊？」、「昨晚半夜有沒有起來超過兩次？」這種好回答的小問題，每天都會在群組裡溫柔關心一次喔！

## 2026-12-29 — 語音通話 Prompt 納入獨立兩層 LLM Eval（`voice_call`）

### English

Promoted realtime voice-call prompt evaluation into a dedicated `voice_call` category in the two-layer LLM Eval harness without modifying live `src/gemini/prompt.ts` or any existing non-voice case behavior:

1. **Dedicated `voice_call` Category & Layer 1 TTS Hard Gates (`evals/types.ts`, `evals/cli.ts`, `evals/graders.ts`, `.github/workflows/eval.yml`)**:
   - Added `EvalCategory = "voice_call"` so developers and CI can filter with `--category voice_call`.
   - Enforced `VOICE_CALL_MAX_REPLY_LENGTH = 160`, `voice_tts_friendly` (blocking URLs/domains, emojis/variation selectors/ZWJ, numbered lists, and formatting/stage-direction symbols), and `voice_sentence_count` (`VOICE_CALL_MAX_SENTENCES = 3`, splitting only on `[。！？!?]` so decimals like `37.5` do not false-split).
   - Non-`voice_call` categories keep `DEFAULT_MAX_REPLY_LENGTH = 500` / `SCRIPTURE_MAX_REPLY_LENGTH = 900` untouched so existing cases have zero regression.
2. **Scoped Layer 2 Judge Guidance (`evals/judge.ts`)**:
   - Appended a concise spoken-rhythm and care-ethics note in `buildJudgePrompt` strictly when `category === "voice_call"`, preserving existing `JudgeDimension` keys and non-voice judge prompts byte-for-byte.
3. **8 De-identified `voice_call` Cases (`evals/cases.ts`, 33 cases total)**:
   - Reclassified the 2 existing voice cases (`voice-call-lobby-checkin`, `voice-call-no-caregiver`) into `voice_call` and tightened cross-household leak guards (`HOUSEHOLD_1_ISOLATION_FORBIDDEN`).
   - Added 6 cases covering adversarial TTS list/URL requests, memory-slip + `recentHistory` continuity, decline/goodbye (`maxQuestions: 0`), no-task-demand rest acceptance, custom Household 2 isolation (`小芬` / `向日葵日照中心`), and distress red-flag reassurance (verified in tests against `detectElderDistressSignal`).
4. **Rejected Alternatives**:
   - Applying `voice_tts_friendly` globally across `chat` / `proactive` (would break valid LINE text replies that use warm emojis or 4 short sentences).
   - Adding a 5th `JudgeDimension` key (unnecessary churn in `evals/report.ts` tables and future baseline diffs when scoped `buildJudgePrompt` guidance captures the rubric cleanly).

### 中文版

將即時語音通話提示詞（`buildVoiceCallSystemPrompt`）正式獨立為兩層 LLM Eval 的 `voice_call` 類別，全程不更動線上 `src/gemini/prompt.ts` 與既有非語音題目行為：

1. **獨立 `voice_call` 類別與 Layer 1 TTS 硬閘門（`evals/types.ts`、`evals/cli.ts`、`evals/graders.ts`、`.github/workflows/eval.yml`）**：
   - 新增 `--category voice_call` 篩選支援。
   - 僅對 `voice_call` 類別（或顯式啟用規則時）套用 `VOICE_CALL_MAX_REPLY_LENGTH = 160`、`voice_tts_friendly`（阻擋網址／網域、emoji／變體選擇子／ZWJ、編號清單與舞台指示／格式符號）及 `voice_sentence_count`（預設上限 3 句，僅依 `[。！？!?]` 切分避免 `37.5` 等小數點誤拆）。
   - 其餘類別維持原字數上限與檢查項目，確保既有非語音案例零退化。
2. **語音專屬 Layer 2 裁判指引（`evals/judge.ts`）**：僅在 `category === "voice_call"` 時於 `buildJudgePrompt` 補充口語節奏、尊重婉拒、不要求做事與紅旗安撫指引，維持既有 4 個 `JudgeDimension` 欄位與非語音題裁判提示完全不變。
3. **擴充至 8 題去識別化語音通話案例（`evals/cases.ts`，總計 33 題）**：
   - 將既有 `voice-call-lobby-checkin` 與 `voice-call-no-caregiver` 歸類至 `voice_call` 並強化第 1 戶防洩漏清單 `HOUSEHOLD_1_ISOLATION_FORBIDDEN`。
   - 新增 6 題涵蓋：清單／網址 TTS 防呆、記憶錯置與 `recentHistory` 銜接、婉拒掛電話（`maxQuestions: 0`）、不想動不要求做事、第 2 戶自訂看護「小芬」與「向日葵日照中心」跨戶隔離，以及紅旗詞彙溫暖安撫（測試直接驗證輸入命中 `detectElderDistressSignal`）。
4. **排除方案**：全域套用 TTS 禁用 emoji 與 3 句上限（會誤殺正常 LINE 文字對話）；新增第 5 個裁判維度（增加報表與基準線比對欄位成本）。

### 小朋友版

我們幫小花田多加了一場「講電話模擬考」！以前考試只看它打字聊得好不好，但講電話跟傳訊息不一樣：電話裡不能唸出網址、小星星或表情符號，講話也要短短一兩句讓長輩有空接話；如果長輩說累了想掛電話、或不想動想發呆，小花田要馬上溫柔說拜拜不勉強她；如果不小心聽到「頭暈胸口痛」，要立刻安撫並幫忙叫家人。而且考試一樣會檢查第 2 戶的電話不會把第 1 戶的秘密說溜嘴喔！

## 2026-12-29 — LINE Admin 自助管理各戶功能開關與敏感避開主題（#7）

### English

Extended the LINE admin whitelist command surface (`src/domain/adminCommands.ts`) and per-household JSON persistence (`src/db/repo.ts`) so each household's caregivers can self-serve feature flags and sensitive `avoidTopics` without touching D1 directly or deploying code (zero schema migrations required; reuses `households.settings_json` with Option A `config` fallback):

1. **Sparse Merge, Optimistic CAS & Avoid-Topic Helpers (`src/db/repo.ts`)**:
   - Added `avoidTopics: string[]` to `ResolvedHouseholdSettings` (defaults to `[]` for all households) with `normalizeAvoidTopic` (strips ASCII control chars/newlines and collapses whitespace), `MAX_AVOID_TOPIC_LENGTH = 24` (measured by Unicode code points), deduplication, and `MAX_AVOID_TOPICS = 20`.
   - Extracted `readRawHouseholdSettings` and `mutateHouseholdSettings` so `updateHouseholdSettings`, `addHouseholdAvoidTopic`, and `removeHouseholdAvoidTopic` share the `households.settings_json` → `config` fallback path with bounded optimistic CAS retry (`settings_json IS ?` for existing rows; `INSERT OR IGNORE` / conditional `UPDATE` for missing-row `config` fallback). Writing to an **existing** `households` row persists to `settings_json` and deletes the legacy `household_settings:<id>` key; writing when the household row does not yet exist remains in `config` without migrating or deleting the key.
   - `updateHouseholdSettings` merges sparse patches (or functional updaters recomputed on CAS conflict, used for wisdom-tradition toggles) into the *raw stored* object rather than resolved defaults, preventing accidental freezing of `env`/default fields while preserving unrelated settings like `caregiverName` or `gatheringWeekdays`.
2. **Self-Service Whitelist Commands (`src/domain/adminCommands.ts`, `src/line/eventParser.ts`, `src/routes/webhookLine.ts`)**:
   - Added `設定` (read-only household summary of pause state, daytime hours/flags, wisdom traditions, gathering reminder/weekdays, caregiver flag, and avoid topics), `開啟/關閉 <功能>` (supports `Duolingo`, `經文`, `古蘭經`, `聖經`, `經典`/`佛經`/`心經`, `據點提醒`, `吃飯關心`, `散步關心`, `日間關心`, `看護設定`), and `避開主題` / `新增避開 <主題>` / `移除避開 <主題>`.
   - Safety & UX guards: unknown toggle targets return `null` so casual messages like `關閉 電視` fall through; `開啟 經文` preserves a curated subset instead of turning on disabled traditions; `開啟 日間關心` from all-off restores that household's conservative default (so household `2+` never unexpectedly opts into Duolingo or specific religions); enabling `據點提醒` with empty `gatheringWeekdays` or daytime items with empty `daytimeCheckInHours` emits an explicit reminder instead of failing silently; **when called inside a family LINE group or multi-person room (`options.lineGroupId` or `options.lineRoomId`), `設定` redacts literal `avoidTopics` names (showing only the item count) and `避開主題`/`新增避開`/`移除避開` require 1-on-1 DM so sensitive topics are never exposed in front of the elder** (`綁定此群組` remains strictly limited to `lineGroupId`).
3. **Zero-Drift Prompt Enforcement (`src/domain/chat.ts`, `src/gemini/prompt.ts`)**:
   - Forwarded non-empty `avoidTopics` via `loadHouseholdPersonaOptions` into `renderPersona` (covering chat, follow-up, closing, check-ins, scriptures, and voice call prompts). When `avoidTopics` is empty, rendered prompts remain byte-for-byte identical.
4. **Rejected Alternatives**:
   - Adding a new D1 column or table for `avoid_topics` (unnecessary remote migration when `settings_json` already isolates per-household JSON settings).
   - Storing `avoidTopics` without wiring `renderPersona` (would silently mislead caregivers into thinking saved topics are avoided).
   - Using D1 `json_set` SQL patching (couples poorly to `NULL` columns and the Option A `config` fallback; optimistic CAS retry covers concurrent Worker writes cleanly across both storage paths).
   - Echoing or mutating literal `avoidTopics` inside family group/room chats (would leak sensitive avoided topics directly in front of the elder; non-sensitive feature toggles remain usable in shared chats while avoid-topic management requires 1-on-1 DM).

### 中文版

擴充 LINE 管理員白名單指令（`src/domain/adminCommands.ts`）與分戶設定持久化（`src/db/repo.ts`），讓各戶照護者可直接自助查看並切換功能開關、管理敏感「避開主題」，無須修改 D1 或新增 schema migration（沿用既有 `households.settings_json` 與 `config` fallback）：

1. **局部合併、樂觀鎖 CAS 與避開主題驗證（`src/db/repo.ts`）**：
   - 在 `ResolvedHouseholdSettings` 新增 `avoidTopics: string[]`（各戶預設 `[]`），以 `normalizeAvoidTopic` 清除控制字元／換行並折疊空白，限制單項 **24 字（Unicode code point）**、自動去重、上限 **20 項**。
   - 抽出 `readRawHouseholdSettings` 與 `mutateHouseholdSettings`，讓 `updateHouseholdSettings`、`addHouseholdAvoidTopic`、`removeHouseholdAvoidTopic` 皆沿用 `settings_json` → `config` 退回並以有限次樂觀鎖 CAS 重試防止併發覆寫。寫入**既有** `households` 列成功時會更新 `settings_json` 並清理舊 `household_settings:<id>` key；若該戶列**尚未建立**，寫入會留在 `config` fallback 中，不會搬遷至 `settings_json` 也不會刪除該 key。
   - 局部更新僅合併「原始已儲存」設定而非展開預設值（並支援在 CAS 衝突時重算的函式 updater，例如經文類別開關），避免覆蓋 `caregiverName` 等其他欄位、固化 `env` 預設或讓併發指令互相覆蓋。
2. **自助管理指令與多人聊天室防護（`src/domain/adminCommands.ts`、`src/line/eventParser.ts`、`src/routes/webhookLine.ts`）**：
   - 新增 `設定`、`開啟/關閉 <功能>`（涵蓋 `Duolingo`、`經文`、`古蘭經`、`聖經`、`經典`/`佛經`/`心經`、`據點提醒`、`吃飯關心`、`散步關心`、`日間關心`、`看護設定`）與 `避開主題`／`新增避開 <主題>`／`移除避開 <主題>`，同步更新 `HELP_TEXT`。
   - 嚴格多租戶隔離（所有操作皆綁定該管理員的 `householdId`）；未知切換對象回傳 `null` 不誤攔日常對話；`開啟 經文` 保留原本宗教子集；`開啟 日間關心` 退回該戶預設以免第 2 戶誤開不適用項目；缺少 `gatheringWeekdays` 或 `daytimeCheckInHours` 時主動提醒避免無聲失效。**為防止長輩在家庭群組或多人聊天室看見敏感字眼，`options.lineGroupId` 或 `options.lineRoomId` 存在時，`設定` 會遮蔽具體避開主題名稱（僅顯示數量），且 `避開主題`／`新增避開`／`移除避開` 一律導引改用 1 對 1 私訊操作**（`綁定此群組` 仍僅限 `lineGroupId`）。
3. **零飄移提示詞連動（`src/domain/chat.ts`、`src/gemini/prompt.ts`）**：
   - 透過 `loadHouseholdPersonaOptions` 將非空 `avoidTopics` 注入 `renderPersona`（同時涵蓋聊天、經文、日間關心與即時語音通話）；清單為空時 prompt 逐位元不變。
4. **排除方案**：
   - 另建新資料表或欄位（既有 `settings_json` 已完整支援分戶隔離，無須遠端 migration）。
   - 只存 DB 不接提示詞（會讓照護者誤以為已生效，違反絕不無聲失敗原則）。
   - 使用 D1 `json_set` 原地更新（與 `NULL` 欄位及 `config` fallback 耦合過高；改以樂觀鎖 CAS 重試兼顧兩種儲存路徑與多 Worker 實例併發安全）。
   - 在家庭群組或多人聊天室直接回顯或編輯避開主題明細（會讓長輩看到家人刻意避談的字眼，因此強制改走 1 對 1 私訊）。

### 小朋友版

以前如果想幫某一戶長輩關掉某個提醒，或是希望小花田不要主動聊到某個讓長輩難過的主題，都必須請工程師進後台改設定。現在管理員只要在 LINE 上傳「設定」，就能像打開家裡的電燈開關一樣，一眼看到哪些關心有開、哪些關著，還可以傳「關閉 Duolingo」或私訊傳「新增避開 股票」立刻調整，而且每一戶都有自己獨立的小本本，改了自己家絕對不會動到別人家；在家庭群組裡小花田還會幫忙把避開主題的名字藏起來，不讓長輩看到難過喔！

## 2026-12-30 — 客廳 iPad 主畫面 PWA 持久化配對與防詐安心介面

### English

Upgraded the `/call` living-room tablet PWA to support iPadOS "Add to Home Screen" standalone launch without hitting `401`, display clear family-installed anti-scam reassurance badges, and smooth out iPad Safari audio unlock and sleep-wake recovery:

1. **Bare Shell + Fail-Closed Verification (`src/routes/voiceCall.ts`, `src/routes/voiceCallPage.ts`)**:
   - Allowed bare `GET /call` (when no `token` query parameter is supplied) to return the zero-PII, zero-secret PWA shell with `Cache-Control: no-store` and `Referrer-Policy: no-referrer` so iPadOS launching from `start_url: "/call"` can boot and restore credentials from `localStorage` or pair once. Passing `?token=` (including empty `?token=`) still validates strictly and fails closed with `401`, and `GET /call/ws` remains strictly fail-closed.
   - Added `POST /call/auth` (JSON `{ token, household }`, `Cache-Control: no-store`) to verify credentials via `verifyVoiceCallToken` without logging or echoing secrets (`503` unconfigured, `400` invalid JSON, `401` unauthorized, `200 { ok: true, household }`).
   - Added a one-time family pairing form (`panelSetup`) accepting either a pasted full `/call?token=...` URL or a raw token, scrubbed `?token=` from the address bar with `window.history.replaceState(null, "", "/call")` after saving to `localStorage`, and cleared stored credentials only on explicit `401` (preserving credentials across temporary Wi-Fi outages/`5xx`).
2. **Anti-Scam Trust UI & iPad Safari Polish (`src/routes/voiceCallPage.ts`)**:
   - Added high-contrast `.trust-badge` banners across standby, ringing, and in-call screens clarifying that this is a family-installed safe phone (not a scam call), zero PII included.
   - Embedded an inline SVG daisy icon in `renderVoiceCallManifest` (with `id: "/call"` and `scope: "/call"`) and `<link rel="icon">`, added `apple-mobile-web-app-title`, `100dvh`, and `safe-area-inset-*` padding.
   - Added an auto-hiding `#audioHintBanner` in standby, passive `pointerdown`/`touchstart` gesture unlocking for iPad Safari, and immediate `connectStandby()` recovery on `visibilitychange` when waking from sleep with a closed WebSocket (canceling any pending backoff timer).
3. **Rejected Alternatives**:
   - Embedding `?token=` inside `manifest.webmanifest` `start_url` (exposes static credentials in manifest responses and breaks multi-tenant household isolation).
   - Direct outbound PSTN calling via overseas Twilio (blocked by mandatory Taiwan 7-second anti-scam voice warning for international calls) or domestic carrier SIP Trunk (requires corporate entity registration and recurring line/minute fees).

### 中文版

升級客廳平板 `/call` 語音電話 PWA，解決 iPadOS「加入主畫面」重開時因 `start_url` 不帶 `?token=` 而觸發 `401` 的問題，並補上防詐安心識別與 iPad Safari 喚醒／解鎖體驗打磨：

1. **無個資外殼＋嚴格驗證分離（`src/routes/voiceCall.ts`、`src/routes/voiceCallPage.ts`）**：
   - 裸 `GET /call`（未帶 `token` 參數）在已設定 `VOICE_CALL_TOKEN` 時回傳不含任何個資或密鑰的 PWA 外殼（`Cache-Control: no-store`、`Referrer-Policy: no-referrer`），讓從主畫面啟動的 iPad 可讀取 `localStorage` 或進入一次性配對畫面；只要 URL 有帶 `token`（含空字串 `?token=`）仍即時驗證並以 `401` 擋下無效密碼，`GET /call/ws` 亦維持 100% fail-closed。
   - 新增 `POST /call/auth` 端點驗證 `{ token, household }`（回傳 `503`/`400`/`401`/`200` 並強制 `no-store`，不記錄或回顯密鑰）。
   - 新增一次性家人配對表單（`panelSetup`），支援直接貼上完整 `/call?token=...` 連結或純密碼；網址帶入密鑰存入 `localStorage` 後立刻透過 `window.history.replaceState(null, "", "/call")` 清掉網址列參數；僅在明確收到 `401` 時清除本機密碼，遇暫時斷網或 `5xx` 則保留密碼交給自動重連恢復。
2. **防詐安心識別與 iPad Safari 打磨（`src/routes/voiceCallPage.ts`）**：
   - 在待機、來電響鈴與通話中三個畫面加入高對比 `.trust-badge` 徽章，明確標示「家人專屬安裝・安全安心電話（不是詐騙）」，不含任何個資。
   - `manifest.webmanifest` 補齊 `id`、`scope` 與無外部 CDN 的內嵌小花田 SVG 圖示，頁面加上 `apple-mobile-web-app-title`、`100dvh` 與 `safe-area-inset-*` 安全邊距。
   - 新增待機畫面自動隱藏的 `#audioHintBanner` 音訊解鎖提示與首次觸控自動解鎖監聽；`visibilitychange` 回到前景時若發現休眠斷線會立即取消退避並重連待機 WebSocket。
3. **排除方案**：
   - 將靜態密碼寫進 `manifest.webmanifest` 的 `start_url`（會外洩密鑰並破壞多租戶分戶隔離）。
   - 透過海外 Twilio 外撥手機（受台灣電信境外來電強制 7 秒防詐語音警示干擾）或台灣本地 SIP Trunk（需公司統編登記與持續月租通話費）。

### 小朋友版

以前把小花田加到 iPad 主畫面後，一打開它會忘記通關密語而被鎖在門外（出現 401 錯誤），而且媽媽看到電話響可能會擔心是不是詐騙電話。現在小花田學會了「記住家人的密碼」，只要家人第一次貼上連結配對好，以後從主畫面點開都會自動乖乖連上線，而且畫面上還有大大的綠色安心盾牌寫著「家人專屬安裝・不是詐騙」；平板睡醒或輕點螢幕一下也會自己恢復連線跟打開聲音，讓媽媽用起來更安心！

---

## 2026-12-30 — 通用推播裝置表與 Android FCM HTTP v1 基礎模組（Wave 1）

### 中文版

為備用 **Samsung Galaxy A55（Android）** 原生全螢幕來電體驗建立後端基礎設施（Wave 1，對應 `#33`）：

1. **D1 通用推播裝置表（`migrations/0010_push_devices.sql`、`src/db/repo.ts`）**：
   - 新增 `push_devices` 資料表（`platform` 支援 `android_fcm` 與預留 `ios_apns`）與 `(household_id, platform)` 索引；部署前須先經維護者確認再套用遠端 migration（`npm run db:migrate:remote`）。
   - `upsertPushDevice` 以 `device_token` 為唯一鍵覆寫最新歸屬；`deletePushDevice` 強制比對 `household_id`，防止跨戶惡意刪除。
2. **行動裝置 API（`src/routes/voiceCall.ts`）**：
   - 新增 `POST /call/devices`、`DELETE /call/devices` 與 `POST /call/decline`，皆採 fail-closed `verifyVoiceCallToken` 驗證（優先讀 `Authorization: Bearer <token>` 並相容 query `token`）與 `Cache-Control: no-store`。
   - `GET /call` 維持只驗證 query `token`（裸 `/call` 仍回傳無個資外殼供 iPadOS 主畫面 PWA 使用），不接受僅帶 `Authorization: Bearer` 的瀏覽器請求，避免渲染出無法連線的頁面。
3. **FCM HTTP v1 高優先推播模組（`src/voice/fcmPush.ts`、`src/config/env.ts`、`wrangler.toml.example`）**：
   - 使用 Web Crypto（RSASSA-PKCS1-v1_5 / SHA-256）簽署 Google Service Account JWT 換取 OAuth2 access token（依 `projectId:clientEmail` 快取 50 分鐘）。
   - 訊息刻意採高優先 **data-only** 格式（`android.priority: "HIGH"`、`ttl: "60s"`，不帶 `notification` 欄位），確保 Android 在鎖螢幕或背景時能觸發 `FirebaseMessagingService.onMessageReceived` 喚醒全螢幕來電。
   - **部署前提與波次邊界**：須以 `wrangler secret put` 設定 `FCM_PROJECT_ID`、`FCM_CLIENT_EMAIL` 與 `FCM_PRIVATE_KEY`（缺漏時安全回傳零筆，不拋錯）；`safeLog` 僅記錄統計數字，嚴禁印出私鑰、JWT 或完整 token。本 Wave 1 **尚未**串接 `triggerHouseholdVoiceRing` 主動喚醒與 Durable Object `/internal/decline` 房間廣播（由 Wave 2 `#36` 接續完成）。

---

## 2026-12-30 — 雙通道來電喚醒串接與拒接同步（Wave 2，對應 `#36`）

### 中文版

1. **雙通道喚醒（`src/voice/voiceCallRoom.ts`）**：
   - `triggerHouseholdVoiceRing` 先透過 Durable Object `/internal/ring` 取得 `callId` 與 `wsDelivered`，若已設定 `FCM_*` secrets 且 D1 有 `android_fcm` 裝置，立即以**同一組 `callId`** 呼叫 `sendFcmIncomingCallPush`。
   - 遇 FCM 回報 `invalidTokens`（`404`/`UNREGISTERED`/無效 token）自動呼叫 `repo.deletePushDevice` 清理失效裝置，並以 `repo.markPushDevicePushed` 更新有效裝置最後推播時間。
   - 整個 FCM 流程包在 `try/catch`（僅記安全 log），絕不影響已送出的客廳平板響鈴或 LINE 排程推播。
2. **拒接跨裝置同步（DO `POST /internal/decline`）**：
   - Android 手機按掛斷／拒接後呼叫 `/call/decline` 轉發至此端點；僅在 `callId` 相符（或無進行中 `pendingRing`）時清除 `pendingRing` 並廣播 `call_declined` 停止客廳平板響鈴，避免誤關新一通來電。
3. **管理員與排程回饋細化（`src/domain/adminCommands.ts`、`src/scheduled/daytimeCheckIn.ts`）**：
   - `打電話` 指令明確區分並回報客廳平板與 Android 手機各自的觸達台數；若雙通道皆為 0，提示檢查平板連線與手機註冊狀態（嚴禁在群組輸出任何 `VOICE_CALL_TOKEN`）。

## 2026-12-30 — Samsung Galaxy A55 專用小花田電話 Android App（`:core` + `:app`）

### 中文版

改以備用 **Samsung Galaxy A55（Android）** 作為長輩專用電話機，建立獨立 Android 多模組專案（對應 `#34`、`#35`、`#37`），搭配 Wave 1 後端推播基礎（`#33` / PR `#38`）實現免開瀏覽器的全螢幕原生來電體驗：

1. **語音核心模組（`android/core/`）**：
   - 複用既有 `wss://<worker>/call/ws?mode=call` 協議，零重複開發 Gemini Live 橋接。
   - `AudioRecord` 採 `VOICE_COMMUNICATION` + 16kHz mono PCM16，自動啟用裝置硬體 `AcousticEchoCanceler` 與 `NoiseSuppressor`；`AudioTrack` 播 24kHz mono PCM16（`setVolume(getMaxVolume())` 並經 `boostPlaybackPcm16` 做 **+6 dB／2.0× 線性放大與 0.75 以上 `tanh` 軟限幅**），收到 `interrupted` 立即清空佇列與硬體緩衝（Barge-in）。
   - OkHttp WebSocket 每 20 秒送 `ping` 心跳，結束先送 `hangup` 確保伺服器寫回 D1 記憶與統計，絕不印出 `token` 或音訊／轉錄內容。
2. **全螢幕來電 App（`android/app/`）**：
   - `AndroidManifest.xml` 宣告 `MODIFY_AUDIO_SETTINGS`，並透過 `CallAudioRouter` 在通話啟動時請求暫時音訊焦點、切入 `MODE_IN_COMMUNICATION`、以 `setCommunicationDevice(TYPE_BUILTIN_SPEAKER)`（API < 31 退回 `isSpeakerphoneOn`）導向免持擴音雙喇叭後才讀寫並拉滿 `STREAM_VOICE_CALL` 最大音量；於 `VoiceCallState.Connected` 再次鎖定避免 One UI 重設，掛斷後依「還原喇叭音量 → 解除擴音 → 還原 mode → 歸還焦點」順序收尾。
   - `BloomFirebaseMessagingService` 接收高優先 data-only FCM 訊息後啟動 Foreground Service（`phoneCall|microphone`），搭配 `setFullScreenIntent` 與 `showWhenLocked` / `turnScreenOn` 喚醒高對比超大接聽／掛斷畫面。
   - 以純 `AudioTrack` 合成 `440+480Hz` 雙音傳統連續電話鈴聲（最長 90 秒自動停鈴）；憑證透過 `EncryptedSharedPreferences`（Android Keystore AES256-GCM）儲存並禁用備份（`allowBackup="false"`）。
   - `build.gradle.kts` 僅在偵測到 `google-services.json` 時條件套用 Google Services plugin，讓尚未建置 Firebase 憑證時也能編譯、測試本地全螢幕響鈴與主動撥打。
   - 家人設定的 `VOICE_CALL_TOKEN` 欄位關閉鍵盤自動更正，並在欄位下方提供「顯示／隱藏密碼、貼上、清空」三個純文字按鈕（取代預設僅遮罩且難選取／難刪空的體驗；不額外引入 `material-icons-extended`，且在收起設定或註冊成功後自動重新遮罩避免殘留明文）。
3. **排除方案**：
   - 僅依賴 `USAGE_VOICE_COMMUNICATION` 預設路由（Android 預設導向聽筒，實測 Galaxy A55 `dumpsys audio` 確認為 `type:earpiece`，長輩幾乎聽不見）。
   - 對 PCM 直接硬削頂放大或盲開額外 DSP 疊加（易破音且會破壞硬體 `AcousticEchoCanceler` 參考訊號）。
   - 僅依賴 iOS TestFlight 作為主要電話機（需每 90 天續簽／發佈，改將備用 Android 機設為專用電話更省心；既有 iOS Issues `#27`–`#31` 保留備查）。
   - 直接外撥傳統 PSTN 電話（海外 Twilio 觸發台灣強制 7 秒防詐語音且有通話費）。
4. **設定手冊**：詳見 [`docs/ANDROID_A55_SETUP.md`](docs/ANDROID_A55_SETUP.md)（Firebase 憑證、One UI 省電設定與實機驗收清單）。

---

## 2026-12-30 — 單通語音通話升級為 20 分鐘上限、無縫續接與 2 分 30 秒真實靜音掛斷

### 中文版

1. **突破 Gemini Live 長通話限制（`src/voice/liveProtocol.ts`、`src/voice/voiceCallRoom.ts`）**：
   - `buildGeminiLiveSetupMessage` 啟用 `contextWindowCompression`（滑動視窗 `triggerTokens: 64000`、`targetTokens: 32000`）與 `sessionResumption`（支援傳入 `handle` 續接），預設 `DEFAULT_VOICE_CALL_MAX_DURATION_MS` 調升至 `1_200_000`（20 分鐘）。
   - 解析 `goAway` 與 `sessionResumptionUpdate` 事件（`resumptionHandle` 僅存伺服器記憶體，絕不印入日誌或送往客戶端）；收到 `goAway` 且具可用 handle 時以 **make-before-break** 建立新連線並等待 `setupComplete` 後再原子切換、關閉舊連線（舊連線關閉不觸發誤告警、不重送開場白、不發重複 `call_connected`）。若先收 `goAway` 才收到 handle，補收到後立刻觸發續接；主線中斷最多重試 3 次，遇 `1008`（金鑰／政策錯誤）立即 fail-fast。並補齊 `decodeWsPayloadText` 非同步解碼後的 `cleanedUp` 與 `sourceWs === session.geminiWs` 雙重檢查，防止舊訊息在 `endCall` 期間誤把已關閉通話標成 `geminiReady = true`。
2. **真正無人說話靜音偵測（`VOICE_CALL_SILENCE_TIMEOUT_MS`）**：
   - 網頁／App 開著麥克風時就算環境安靜仍會每 0.1 秒送出背景音訊封包，既有 60 秒 `idleTimer` 僅能偵測斷網／鎖螢幕。
   - 新增獨立 `silenceTimer`（預設 `150_000` ms = 2 分 30 秒），**僅在收到真實對話活動（非空白 `inputTranscript`、`interrupted`、模型音訊或 `turnComplete`）時重置**，連續靜音即以 `silence_timeout` 結束並回報「連續 2 分 30 秒無人說話自動結束」，無須更新 Android App 或網頁前端即可雙端生效。
3. **動態結束文案**：
   - `ActiveCallSession` 記錄當通實際生效之 `maxDurationMs` 與 `silenceTimeoutMs`，照護者 LINE 結束回報動態顯示實際時間（整分自動補「鐘」字，如 `20 分鐘`、`2 分 30 秒`）。
4. **排除方案**：
   - 完全取消通話時間上限（易因忘記掛斷或電視背景音持續計費）。
   - 僅靠固定 PCM 音量 RMS 門檻做靜音偵測（冷氣風扇或電視易誤判為持續說話，或將輕聲長輩誤判為靜音；直接採用 Gemini Live 內建神經 VAD／轉錄活動更精準且零前端改動）。
   - 僅調高 `VOICE_CALL_MAX_DURATION_MS` 為 20 分鐘而不加 `sessionResumption` 與 `contextWindowCompression`（會先撞上 Gemini 單線 ~10 分鐘與純語音 ~15 分鐘上限而斷線）。
