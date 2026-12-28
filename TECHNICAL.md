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
  ├─> Admin 白名單指令 (狀態 / 立即出題 / 跳過今天 / 暫停恢復 / 綁定此群組 / 出題時間 / 統計匯出)
  ├─> 家人語音信箱 (1-on-1 私聊轉交長輩；群組內自然對話不回音)
  └─> 長輩互動 (dailyFlow + stateMachine + sensitiveFilter + distress red-flag)
        ├─> Gemini Flash (聊天 / 逐字稿 / 佛道經典 / 日間關心) & OpenAI (經文備援)
        ├─> Gemini TTS (Leda 24kHz PCM → WAV → R2 公開網址)
        └─> LINE Reply (免費優先) → 過期自動退回原目標 Push

Realtime Voice Call (/call, /call/ws)
  ├─> /call 客廳平板響鈴 PWA（高對比大字體、Wake Lock、16kHz PCM 錄音、24kHz 排程播放與 Barge-in）
  └─> VoiceCallRoom Durable Object (按 householdId 分房)
        ├─> 待機連線：WebSocket Hibernation API ($0 記憶體駐留)，接收排程／LINE「打電話」響鈴
        └─> 通話中：雙向橋接 Gemini Multimodal Live API (BidiGenerateContent, Leda 原生語音)
              ├─> TTFA 延遲遙測（不記原文）＋ 3 分鐘／60 秒雙重熔斷保護
              └─> 即時轉錄偵測紅旗詞私訊照護者，並寫回 D1 chat_turns 短期記憶

Cloudflare Cron (*/10 * * * *)
  └─> runScheduled (依 event.scheduledTime 換算台北時間，載入 active households)
        └─> Cloudflare Queue (sendBatch 100 筆分片，避開 50 subrequest 上限)
              ├─> 08:30 社區據點聚會提醒 / 晨間關心
              ├─> 整點輪替日間關心 (Duolingo / 古蘭經·聖經·心經 / 吃飯問候 / 樓下大廳散步與具體作息關心)
              ├─> 週日 20:00 照護者參與週摘要 (僅統計參與率，不做認知推論)
              └─> 03:10 清理超過 7 天的 chat_turns 短期記憶
```

## 核心架構決策與排除方案 (Architectural Decisions & Rejected Alternatives)

| 領域 | 採行設計與實測依據 | 排除方案與理由 |
|---|---|---|
| **對話引擎（B+C 方案）** | 以 `gemini-2.5-flash` 支援多輪自由聊天、7 天短期記憶、智慧追問與固定按鈕分流；經文解釋支援 `OPENAI_API_KEY` 切換 GPT，未設 key 則無縫退回 Gemini。 | v1 原案「完全不接 AI 自由聊天」過於僵化；改用 B+C 並以雙層測試護欄控管風險。 |
| **照護安全與隱私隔離** | `sensitiveFilter` 阻擋失智／憂鬱／「妳忘了嗎」等禁詞（聊天上限 500 字、經文 `SCRIPTURE_MAX_REPLY_LENGTH = 900`）；`detectElderDistressSignal` 偵測跌倒／胸痛等紅旗詞即時私訊照護者；告警、週摘要與長輩語音備份優先私訊 `caregiver`，絕不貼進家庭群組；`safeLog` 嚴禁記錄對話原文。 | 將所有訊息統一貼進家庭群組（造成照護告警暴露與回音洗版）；或在 log 中印出使用者語音逐字稿。 |
| **R2 語音與照片儲存** | TTS 與轉送語音一律附 `crypto.randomUUID()` 防枚舉與同毫秒覆寫；`durationMs` 夾限 `>= 1` ms 符合 LINE API；TTS 語音文字清洗自動略過 URL 與長段印尼文譯文（`MAX_SPEECH_LENGTH = 600`）。**實機注意**：`field-of-blooms-voice` 的 `expire-voice-90d` 規則目前套用全 prefix，正式匯入永久老照片前須限定該規則於 `voice/`、`tts/`、`mailbox/` 或拆分照片 bucket。 | 僅用日期與 `Date.now()` 當檔名（易遭枚舉與併發覆寫）。 |
| **排程冪等與 Fail-Loudly** | `scheduled()` 使用 `event.scheduledTime` 避免 >60s 延遲漏發；`tryClaimSlot` / `releaseClaimedSlot` 複用 `config` 表單一 SQLite UPSERT 搶佔 `last_sent_slot`；Queue 採單筆 `ack()`/`retry()` 隔離並於達上限時 `sendOpsAlert`；`sendOpsAlert` 查 D1 失敗時立刻退回 `env` 目標。 | 在 Cron 迴圈直接同步推播所有家庭（會觸發 Workers 50 併發 subrequest 上限）；或 D1 故障時連告警一起失效。 |
| **多租戶設定與隔離** | `migrations/0009_household_settings.sql`（`households.settings_json`）搭配列尚未建立／欄位 `NULL` 時的 `config` 表 `household_settings:<id>` 退回機制，`listActiveHouseholdSettings` 批次查詢避免 N+1；只有 `householdId === 1` 才允許退回 `env` 個人化預設與 `config.family_facts`，`hasCaregiver: false` 的家庭自動省略看護與印尼文假設。 | 保留已全數套用完畢之 `no such table` / `no such column` 舊例外分支（徒增維護雜訊）；或讓第 2 戶以上繼承第 1 戶個人參數。 |
| **兩層零飄移 LLM Eval** | `evals/cases.ts` 直接引用線上 `src/gemini/prompt.ts` 與 `sensitiveFilter.ts`（27 題合成案例，含跨戶防洩漏 `forbiddenSubstrings`）；Layer 1 離線決定性硬閘門 + Layer 2 跨模型 LLM-as-a-Judge（fail-closed JSON）。PR 改動 prompt 時透過 `.github/workflows/eval.yml` 自動跑實機評測、比對基準線並發送 LINE／Telegram 私訊通知。 | 重度外部 eval 框架（增加依賴與 prompt 漂移風險）；或使用 self-hosted runner 跑公開 repo PR（有任意程式碼執行風險）。 |
| **即時雙向語音通話（取代 20.4s 串行 Spike）** | 以 Cloudflare Durable Object（`VoiceCallRoom`）結合 WebSocket Hibernation 待機與 Gemini Multimodal Live API（`BidiGenerateContent`）雙向即時串流，搭配客廳平板 PWA 響鈴接聽（零境外來電 7 秒防詐警示與通話費），將原本三段串行（STT→LLM→TTS）實測 **P50=20.4s / P95=23.7s** 瓶頸重構為原生雙向低延遲通話，並設 3 分鐘硬熔斷防出站 WebSocket 長駐計費。 | 維持三段串行 HTTP 語音；或直接接 Twilio 外撥（受台灣電信境外來電 7 秒防詐語音警示干擾且無互動對話）。 |
| **Open-Source Hygiene** | `wrangler.toml` 與 `.dev.vars` 列入 `.gitignore`；個人化稱呼與據點透過 `CAREGIVER_NAME`、`GATHERING_PLACE_NAME`、`ELDER_PROFILE_HINT` 注入；公開測試與 Eval 一律使用去識別化合成資料。 | 將舊私有儲存庫直接轉公開（歷史 commit 含真實 ID 與家庭細節）。 |
| **輕量 PR 審查與合併閘門 (`reviewlatch.json`)** | 根目錄僅放無註解純政策檔 `reviewlatch.json`（鎖定 `baseBranches: ["main"]`、`releaseBranches: []`、GitHub Actions `test` `appId: 15368`、`chatgpt-codex-connector[bot]` `codex` 審查證據與 `squash` 合併），並由 `package.json` 的 `pr:status`、`pr:threads`、`pr:merge`、`agy:review-post` 直接呼叫 `$PATH` 上的共用 `reviewlatch` CLI。`eval` 因有 `paths:` 過濾不列入 `requiredChecks`，以免非 prompt PR 卡死。 | 複製整包 `vendor/reviewlatch` 原始碼進專案（違背方案 1 零冗餘瘦身原則）；或在公開 `package.json` 硬編本機個人家目錄絕對路徑。 |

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

## 2026-12-26 — 即時雙向語音通話（Durable Objects + Gemini Live API + 平板響鈴 PWA）

### English

Built an end-to-end real-time bidirectional voice call subsystem (`VoiceCallRoom` Durable Object + Gemini Multimodal Live API + Elder-Friendly Tablet Ringing PWA) to solve two real-world constraints at once: (1) elders often miss or ignore LINE text/audio bubbles, and (2) our earlier serial STT→LLM→TTS speaker spike averaged **P50=20.4s / P95=23.7s** e2e latency:

1. **Zero-Cost Standby + Stateful Live Bridge (`src/voice/voiceCallRoom.ts`, `src/voice/liveProtocol.ts`)**:
   - Standby living-room tablet WebSockets use the **Durable Object WebSocket Hibernation API** (`ctx.acceptWebSocket`), incurring zero memory duration cost while idle and waking immediately when triggered by scheduled `"walk"` check-ins or the LINE admin command `打電話`.
   - Active calls open an outbound WebSocket to Gemini Multimodal Live API (`BidiGenerateContent`, `gemini-2.5-flash-native-audio-latest`, `Leda` voice, API key strictly server-side), streaming 16kHz PCM16 mic input and 24kHz PCM16 voice output with instant **barge-in (`interrupted`)** playback flush and **TTFA latency telemetry**.
   - Hard safety circuit breakers (`VOICE_CALL_MAX_DURATION_MS = 180s`, idle `60s`) ensure outbound WebSockets can never stay pinned indefinitely.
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
   - 接聽後建立出站 WebSocket 連向 Gemini Live API（`BidiGenerateContent`、Leda 原生語音、API Key 嚴格留存雲端），支援 16kHz 收音 / 24kHz 播放、長輩插話 **Barge-in（`interrupted`）** 立即清音與 **TTFA 首字音訊延遲遙測**，並設 **3 分鐘硬熔斷＋60 秒無聲逾時** 防止出站 WebSocket 長駐計費。
2. **照護安全與多租戶隔離（`src/routes/voiceCall.ts`、`src/routes/voiceCallPage.ts`）**：
   - Fail-closed `VOICE_CALL_TOKEN` 密碼驗證（常數時間比對，第 2 戶以上強制使用各戶 HMAC 衍生密碼）；通話轉錄即時掃描 `detectElderDistressSignal` 紅旗詞私訊照護者，並寫回 D1 `chat_turns` 短期記憶（日誌嚴禁印出原文）。
   - 來電響鈴採用純 Web Audio 合成的傳統電話雙音連續鈴聲（`440+480Hz` 疊加 `880+960Hz` 泛音與 `18Hz` 振鈴調變，每 3 秒「鈴鈴鈴— 鈴鈴鈴—」循環），最長響鈴 90 秒（與 `PENDING_RING_TTL_MS` 同步）讓長輩不疾不徐走到客廳接聽，接聽或拒接時立即切斷振盪器並支援連續測試預覽切換。
3. **排除方案**：
   - 沿用三段串行 HTTP 語音管線（20.4 秒延遲無法自然對話）。
   - 直接採用海外 Twilio 外撥台灣手機（受台灣電信境外來電強制 7 秒防詐語音警示干擾且有通話費）。

### 小朋友版

以前小花田寄語音信給媽媽，如果媽媽沒打開手機就聽不到；現在我們在客廳放了一台專屬平板，像一台真的綠色電話機！平常它安靜省電地在桌邊等，時間到或家人傳「打電話」時，就會像家裡的傳統電話一樣「鈴鈴鈴— 鈴鈴鈴—」響個不停（最多會響 90 秒，讓媽媽慢慢走過來不用趕），媽媽只要按一下大大的綠色「接聽小花田」，鈴聲會馬上停下來並接通聊天，就算講到一半插話小花田也會馬上停下來聽她說；萬一聽到她說跌倒或不舒服，還會立刻偷偷私訊通知家人，而且講滿 3 分鐘會自動提醒掛斷休息喔！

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
