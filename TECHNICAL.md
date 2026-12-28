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
| **R2 語音與照片儲存** | `src/config/r2Keys.ts` 集中管理前綴常數與防誤刪護欄：暫存語音固定 `voice/`、`tts/`、`mailbox/`（附 `crypto.randomUUID()` 防枚舉與覆寫）；永久老照片固定 `photos/<householdId>/<uuid>.<ext>` 並以 `config` `prompt_household:<id>` 雙重隔離，免改 D1 schema。`scripts/check-r2-lifecycle.ts` 提供唯讀 lifecycle 檢查與安全範本。**實機注意**：`expire-voice-90d` 規則僅能套用於 `voice/`、`tts/`、`mailbox/`，絕對不可套用於全 bucket（空 prefix）或 `photos/`。 | 僅用日期與 `Date.now()` 當檔名（易遭枚舉與併發覆寫）；或將 lifecycle 刪除規則套用於全 bucket（會誤刪老照片）。 |
| **排程冪等與 Fail-Loudly** | `scheduled()` 使用 `event.scheduledTime` 避免 >60s 延遲漏發；`tryClaimSlot` / `releaseClaimedSlot` 複用 `config` 表單一 SQLite UPSERT 搶佔 `last_sent_slot`；Queue 採單筆 `ack()`/`retry()` 隔離並於達上限時 `sendOpsAlert`；`sendOpsAlert` 查 D1 失敗時立刻退回 `env` 目標。 | 在 Cron 迴圈直接同步推播所有家庭（會觸發 Workers 50 併發 subrequest 上限）；或 D1 故障時連告警一起失效。 |
| **多租戶設定與隔離** | `migrations/0009_household_settings.sql`（`households.settings_json`）搭配列尚未建立／欄位 `NULL` 時的 `config` 表 `household_settings:<id>` 退回機制，`listActiveHouseholdSettings` 批次查詢避免 N+1；只有 `householdId === 1` 才允許退回 `env` 個人化預設與 `config.family_facts`，`hasCaregiver: false` 的家庭自動省略看護與印尼文假設。 | 保留已全數套用完畢之 `no such table` / `no such column` 舊例外分支（徒增維護雜訊）；或讓第 2 戶以上繼承第 1 戶個人參數。 |
| **兩層零飄移 LLM Eval** | `evals/cases.ts` 直接引用線上 `src/gemini/prompt.ts` 與 `sensitiveFilter.ts`（27 題合成案例，含跨戶防洩漏 `forbiddenSubstrings`）；Layer 1 離線決定性硬閘門 + Layer 2 跨模型 LLM-as-a-Judge（fail-closed JSON）。PR 改動 prompt 時透過 `.github/workflows/eval.yml` 自動跑實機評測、比對基準線並發送 LINE／Telegram 私訊通知。 | 重度外部 eval 框架（增加依賴與 prompt 漂移風險）；或使用 self-hosted runner 跑公開 repo PR（有任意程式碼執行風險）。 |
| **即時雙向語音通話（取代 20.4s 串行 Spike）** | 以 Cloudflare Durable Object（`VoiceCallRoom`）結合 WebSocket Hibernation 待機與 Gemini Multimodal Live API（`BidiGenerateContent`）雙向即時串流，搭配客廳平板 PWA 響鈴接聽（零境外來電 7 秒防詐警示與通話費），將原本三段串行（STT→LLM→TTS）實測 **P50=20.4s / P95=23.7s** 瓶頸重構為原生雙向低延遲通話，並設 3 分鐘硬熔斷防出站 WebSocket 長駐計費。 | 維持三段串行 HTTP 語音；或直接接 Twilio 外撥（受台灣電信境外來電 7 秒防詐語音警示干擾且無互動對話）。 |
| **Open-Source Hygiene** | `wrangler.toml` 與 `.dev.vars` 列入 `.gitignore`；個人化稱呼與據點透過 `CAREGIVER_NAME`、`GATHERING_PLACE_NAME`、`ELDER_PROFILE_HINT` 注入；公開測試與 Eval 一律使用去識別化合成資料。 | 將舊私有儲存庫直接轉公開（歷史 commit 含真實 ID 與家庭細節）。 |
| **輕量 PR 審查與合併閘門 (`reviewlatch.json`)** | 根目錄僅放無註解純政策檔 `reviewlatch.json`（鎖定 `baseBranches: ["main"]`、`releaseBranches: []`、GitHub Actions `test` `appId: 15368`、`chatgpt-codex-connector[bot]` `codex` 審查證據與 `squash` 合併），並由 `package.json` 的 `pr:status`、`pr:threads`、`pr:merge`、`agy:review-post` 直接呼叫 `$PATH` 上的共用 `reviewlatch` CLI。`eval` 因有 `paths:` 過濾不列入 `requiredChecks`，以免非 prompt PR 卡死。 | 複製整包 `vendor/reviewlatch` 原始碼進專案（違背方案 1 零冗餘瘦身原則）；或在公開 `package.json` 硬編本機個人家目錄絕對路徑。 |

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
