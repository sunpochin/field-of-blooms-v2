<!--
檔案用途：記錄 field-of-blooms 的架構決策、替代方案與維運注意事項。
所在層：repository root；作為技術決策索引，不取代 AGENTS.md 的協作規則。
主要關聯：src/、migrations/、docs/AGENT_MAP.md 與 README.md。
-->

# TECHNICAL.md

## 2026-12-26 — 公開作品集門面升級與隱私去識別化 (Portfolio README Upgrade & Public Privacy De-identification)

### English

Upgraded the public repository entry point and scrubbed real family health context and internal workspace identifiers before featuring `field-of-blooms-v2` as an external AI-native PM / QA / TPM portfolio showcase:

1. **Portfolio-Grade `README.md` Front Door (`README.md`)**:
   - Replaced stale Phase 1 status text and outdated `20`-case eval count with verified current production posture: multi-tenant Cloudflare Workers + D1 + R2 + Queues + Cron architecture, **36 test files / 306 Vitest unit tests**, **22-case zero-drift two-tier LLM Eval**, empirical speaker latency Go/No-Go data (`P50=20.4s / P95=23.7s`), and automated PR CI + Eval workflows.
2. **Public Document & Comment De-identification (`PLAN.md`, `PROGRESS.md`, `TECHNICAL.md`, `src/privacy/sensitiveFilter.ts`, `src/domain/adminCommands.ts`, `test/domain/adminCommands.test.ts`)**:
   - Removed specific family medical disclosures, clinical follow-up details, and private local vault/workspace names while retaining 100% of product trade-offs, non-goals, and architectural decisions.
   - Added File Orientation Headers to `PLAN.md` and `PROGRESS.md` per `AGENTS.md`.
3. **Rejected Alternatives**:
   - Creating a separate sanitized mirror repo (rejected because maintaining two copies causes drift and hides real commit/PR engineering discipline; cleaning public docs directly keeps one authentic source of truth).
   - Fabricating or checking in a synthetic `evals/baselines/default.json` without live API runs (explicitly rejected; baseline snapshots must come from real provider runs via `npm run eval:baseline`).

### 中文版

為讓本公開儲存庫適合作為對外作品集（AI-native PM / QA / TPM 履歷展示），同步完成門面升級與公開內容隱私去識別化：

1. **門面文件升級（`README.md`）**：
   - 更新過時的「Phase 1 開發中」與「20 題案例」標示，改於首屏呈現產品 Non-goals、系統架構圖、音箱延遲實測 Go/No-Go 決策（P50=20.4s / P95=23.7s）、兩層零飄移 LLM Eval（22 題合成案例＋跨模型裁判）、36 檔 / 306 項單元測試與多租戶無停機演進設計。
2. **文件與程式碼註解去識別化（`PLAN.md`、`PROGRESS.md`、`TECHNICAL.md`、`src/privacy/sensitiveFilter.ts`、`src/domain/adminCommands.ts`、`test/domain/adminCommands.test.ts`）**：
   - 移除特定家屬醫療狀況、就醫時程與私人本機儲存庫名稱，完整保留產品設計取捨、防呆邊界與技術決策脈絡，並依 `AGENTS.md` 補齊 `PLAN.md` 與 `PROGRESS.md` 的檔案用途導覽。
3. **排除方案**：
   - 不另建獨立作品集複製品（避免雙份同步漂移並失去真實開發紀錄），也不以假資料偽造 `evals/baselines/default.json`（須待配置 API Key 後以 `npm run eval:baseline` 產生實機基準線）。

### 小朋友版

我們幫小花田整理好了對外介紹的看板，把家裡的私人看診小秘密和私人筆記本名字收好，同時把小花田怎麼做聲音實驗、怎麼考兩層模擬考、怎麼保護不同家庭的秘密都寫得清清楚楚，讓新朋友一看就懂！

## 2026-12-26 — 多租戶每戶設定、功能開關與分戶排程 (Multi-Tenant Per-Household Settings & Scheduling)

### English

Resolved the three remaining multi-tenant bottlenecks so one Cloudflare Worker / LINE OA cleanly serves multiple households with distinct backgrounds, caregiving setups, and schedules without leaking Household 1's personalization or breaking before remote D1 migration:

1. **Dual-Layer Storage (Option A + Option B) (`migrations/0009_household_settings.sql`, `src/db/repo.ts`)**:
   - Added `migrations/0009_household_settings.sql` (`ALTER TABLE households ADD COLUMN settings_json TEXT;`, Option B) alongside automatic fallback to `config` key `household_settings:<householdId>` (Option A) whenever `settings_json` is `NULL` or not yet migrated.
   - `setHouseholdSettings` writes to `households.settings_json` and cleans up any legacy `config` key once the column exists, falling back cleanly to `config` before migration.
   - `listActiveHouseholdSettings` fetches all active households in a single query and performs at most one batch `LIKE 'household_settings:%'` query when any row falls back to Option A, avoiding N+1 D1 queries during cron dispatch.
2. **Strict `env` & `family_facts` Isolation (`src/domain/chat.ts`, `src/db/repo.ts`, `src/gemini/prompt.ts`)**:
   - Only `householdId === DEFAULT_HOUSEHOLD_ID (1)` falls back to `env.CAREGIVER_NAME`, `env.GATHERING_PLACE_NAME`, `env.ELDER_PROFILE_HINT`, or legacy `config.family_facts`. Non-default households resolve to neutral defaults or their own D1 settings/facts so Household 1's data never leaks across tenants.
   - Added `hasCaregiver?: boolean` to `PromptPersonaOptions` (defaulting to `true` for Household 1 and `false` for Household 2+ unless overridden), allowing prompts and fallback replies (`meal`, `gathering`, `duolingo`, `persona`) to omit caregiver and Indonesian-interface assumptions when `hasCaregiver: false`.
3. **Multi-Household Daytime & Gathering Scheduling (`src/index.ts`, `src/scheduled/daytimeCheckIn.ts`, `src/scheduled/reheGathering.ts`, `src/domain/time.ts`)**:
   - Replaced hardcoded `DEFAULT_HOUSEHOLD_ID` cron dispatches in `runScheduled` with `listActiveHouseholdSettings(env.DB)` evaluation per household (`enableGatheringReminder`, `gatheringWeekdays`, `daytimeCheckInHours`).
   - Added per-household feature-flag filtering in `sendDaytimeCheckIn` (`enableDuolingo`, `enabledWisdomTraditions`, `enableMealCheckIn`) and `sendReheGatheringReminder` (`enableGatheringReminder`, dynamic `weekdayLabelTaipei`), skipping disabled households before claiming slots.
4. **LLM Eval Multi-Tenant Coverage (`evals/types.ts`, `evals/graders.ts`, `evals/cases.ts`)**:
   - Added `forbiddenSubstrings` deterministic grading and 2 anonymized synthetic multi-tenant cases (`proactive-meal-no-caregiver`, `proactive-gathering-custom-household`, bringing `EVAL_CASES` to 22).
5. **Rejected Alternatives**:
   - Requiring remote D1 migration to run strictly before deploying code (too brittle; dual-layer fallback lets code ship safely first).
   - Letting Household 2+ inherit Household 1's `[vars]` or `config.family_facts` (unacceptable cross-tenant privacy/UX leak).

### 中文版

本次解決了多租戶架構最後三個瓶頸，讓單一 Worker / LINE OA 能同時服務生活背景與作息完全不同的多個家庭，且不會發生跨戶洩漏或部署順序卡死：

1. **雙層儲存相容（方案 A + 方案 B：`migrations/0009_household_settings.sql`、`src/db/repo.ts`）**：
   - 新增 `migrations/0009_household_settings.sql` 在 `households` 加上 `settings_json TEXT`（方案 B），同時在 `repo.ts` 保留 `config` 表 `household_settings:<householdId>` 的自動退回機制（方案 A）：遠端 D1 還沒跑 migration 前照樣正常讀寫，跑完後寫入 `settings_json` 會自動清理舊 `config` key，避免雙份資料不同步。
   - 排程批次讀取 `listActiveHouseholdSettings` 最多只多查一次 `LIKE 'household_settings:%'`，避免家庭數增加時產生 N+1 D1 查詢。
2. **嚴格隔離 `env` 個人化參數與 `family_facts`（`src/domain/chat.ts`、`src/db/repo.ts`、`src/gemini/prompt.ts`）**：
   - 只有預設家庭（`id = 1`）才會退回共用 `env.CAREGIVER_NAME`、`GATHERING_PLACE_NAME`、`ELDER_PROFILE_HINT` 與舊版 `config.family_facts`；第 2 戶以上讀不到該戶 D1 設定時只用中性預設值，絕不把第 1 戶資料帶到別家。
   - 支援 `hasCaregiver: false`：沒有請看護的家庭在吃飯問候、據點提醒、Duolingo 關心與保底句都會自然省略看護稱呼與印尼文介面提示。
3. **多戶分流排程與功能開關（`src/index.ts`、`src/scheduled/daytimeCheckIn.ts`、`src/scheduled/reheGathering.ts`、`src/domain/time.ts`）**：
   - `runScheduled` 不再寫死 `DEFAULT_HOUSEHOLD_ID`，改依每戶 `gatheringWeekdays`、`enableGatheringReminder`、`daytimeCheckInHours` 與已啟用的關心類型分頭派送 Queue。
   - `sendDaytimeCheckIn` 與 `sendReheGatheringReminder` 會在搶佔冪等 slot 前先檢查該戶功能開關，停用的項目直接略過且不佔用 slot；`reheGathering` 也透過 `weekdayLabelTaipei` 支援任意星期標籤。
4. **LLM Eval 多租戶守護（`evals/`）**：
   - 新增 `forbiddenSubstrings` 決定性檢查與 2 題多租戶隔離合成題（共 22 題），確保第 2 戶不會誤叫看護或錯跑據點名稱。

### 小朋友版

小花田現在學會幫「不同家庭」準備各自專屬的小檔案囉！以前不管哪一家打電話進來，小花田有時會把第一家的看護名字或常去的公園記混；現在每一戶都有自己的小抽屜，沒請看護的家庭就不會一直被問「今天跟看護吃什麼」，只拜訪某個據點或週二才出門的家庭也不會收錯鬧鐘！

## 2026-12-26 — LLM Eval 自動觸發、預設基準線與 PR 報告 (Automated Eval Triggers & Tracked Baseline)

### English

Automated the LLM Eval workflow and simplified CLI ergonomics so prompt/model regressions are caught automatically without relying on human memory:

1. **Zero-Memorization CLI & Pure Resolver (`evals/cli.ts`, `evals/run.ts`, `package.json`)**:
   - Extracted pure CLI parsing (`parseCliArgs`) and baseline resolution (`resolveBaselineChoice`) into `evals/cli.ts` with zero Node built-ins so it stays compatible with `tsconfig.json` (which only excludes `evals/run.ts`).
   - Added `--auto-baseline` (resolving `evals/baselines/default.json` when present, or skipping with a clear notice if absent or in `--dry-run`) and `--markdown-summary <path>` (`formatMarkdownReport` in `evals/report.ts`).
   - Added short npm scripts: `eval:check`, `eval:scripture`, and `eval:baseline`, plus a guard preventing `--dry-run --save` from overwriting `evals/baselines/`.
2. **Automatic Prompt-PR Evaluation (`.github/workflows/eval.yml`)**:
   - Triggered `.github/workflows/eval.yml` automatically on `pull_request` to `main` when prompt, scripture, safety filter, eval, or model config files change (in addition to `workflow_dispatch`), restricted to same-repo PRs on `ubuntu-latest` with `concurrency` cancellation.
   - Added graceful secret gating: if `GEMINI_API_KEY` is not yet configured in GitHub Secrets, `pull_request` runs write setup instructions to `$GITHUB_STEP_SUMMARY` and exit 0 (never blocking unrelated PRs), whereas manual `workflow_dispatch` fails fast. When run, the workflow posts a single sticky PR comment (`<!-- field-of-blooms-llm-eval -->`) and appends to Job Summary.
3. **AI Agent Auto-Trigger (`AGENTS.md`)**:
   - Added `LLM Eval Auto-Trigger Rule` requiring AI agents modifying prompt/scripture/safety/model files to automatically run `npm run eval:dry`, run `npm run eval:check` whenever local keys exist, and refresh `evals/baselines/default.json` on intentional upgrades.
4. **Private Caregiver LINE & Telegram Notifications on Both Pass & Fail (`.github/workflows/eval.yml`, `evals/report.ts`, `evals/run.ts`)**:
   - Added `--line-summary` and `formatLineNotification` to generate a concise mobile-friendly summary (overall pass rate, hard gates, Traditional Chinese judge averages, P50/P95 latency, regression status, and up to 5 failed cases), plus `--notify-telegram` in `evals/cli.ts`/`evals/run.ts` for one-shot local Telegram testing.
   - Added `Notify caregiver on LINE` and `Notify caregiver on Telegram` in `.github/workflows/eval.yml` running with `if: always()` after live eval so **both ✅ pass and ❌ fail/regression (or unexpected runner crash)** push private DMs strictly to `SON_LINE_USER_ID` / `SON_TELEGRAM_CHAT_ID` (never `LINE_GROUP_ID` / elder chats), clamping Telegram text to `<= 4050` chars and never logging Telegram URLs/errors that embed the bot token. Missing secrets degrade cleanly without blocking CI.
5. **Rejected Alternatives**:
   - Failing PRs hard when `GEMINI_API_KEY` is absent in GitHub Secrets (would block merges before secrets are provisioned).
   - Scheduled weekly live cron runs in CI (deferred to avoid unprompted API spend when prompts haven't changed; can be added later with one `schedule:` block).

### 中文版

為了解決開發者容易忘記手動跑 LLM Eval 的問題，將評測流程自動化並簡化為免記憶短指令：

1. **短指令與自動基準線解析（`evals/cli.ts`、`evals/run.ts`、`package.json`）**：
   - 抽離無 Node 相依的純函式模組 `evals/cli.ts`，支援 `--auto-baseline` 與 `--markdown-summary`，並補上 `npm run eval:check`、`eval:scripture`、`eval:baseline` 短指令；同時阻擋 `--dry-run --save` 寫入 `evals/baselines/`，避免離線假資料覆蓋實機基準線。
2. **PR 改到 Prompt 時自動跑實機評測（`.github/workflows/eval.yml`）**：
   - 針對同 repo 指向 `main` 且修改 prompt、經文、安全過濾或模型設定的 PR 自動觸發實機 Eval，輸出至 GitHub Job Summary 並更新單一置頂式 PR 留言（避免洗版）。
   - 若 GitHub Secrets 尚未設定 `GEMINI_API_KEY`，PR 觸發時會寫入清楚設定指引並安全略過（exit 0），不卡住一般開發；手動 `workflow_dispatch` 缺金鑰則明確失敗。
3. **AI Agent 自動把關（`AGENTS.md`）**：
   - 明定 Agent 只要改動 prompt、經文、安全規則或模型參數，就必須主動跑 `eval:dry`、本機有金鑰時自動跑 `eval:check`，並在刻意升級時主動更新 `evals/baselines/default.json`。
4. **LINE／Telegram 私訊主動回報（全過與失敗皆通知）**：
   - 只要在 GitHub Secrets 設定 `LINE_CHANNEL_ACCESS_TOKEN` + `SON_LINE_USER_ID` 或 `TELEGRAM_BOT_TOKEN` + `SON_TELEGRAM_CHAT_ID`，每次實機評測結束後（無論全過 ✅ 或退化／異常 ❌）都會把簡潔成績單私訊到照護者手機（嚴格只送個人帳號，不進長輩群組；Telegram 錯誤處理絕不印出含 token 的 URL），也支援本機用 `--notify-telegram` 單次測試推播。

### 小朋友版

我們幫小花田的「模擬考」裝上了全自動開關！現在不用自己背那些長長的考試指令，也不用擔心忘記考：只要 AI 幫手或是 Pull Request 改到小花田的說話規則，機器人就會自動幫它考一次試、跟上次最好的成績比一比，把成績單貼在 PR 下面，還會主動傳 LINE 和 Telegram 私訊到你手機告訴你考過了還是退步了！

## Wave 2 Privacy, Group Isolation & Care Safety (2026-12-26)

### English

Resolved five P1/P2 privacy, group-UX, and safety blind spots without D1 schema migrations:

1. **Separated Household Group vs. Private Caregiver Targets (#3)**:
   - Updated `getCaregiverLineTargetIds` (`src/domain/memberDelivery.ts`), `sendOpsAlert` (`src/ops/alert.ts`, also unified brand prefix to `⚠️ 小花田告警`), and `src/voice/forward.ts` to deliver ops alerts, weekly participation digests, and voice/answer forwards privately to caregivers (`caregiver` members / `SON_LINE_USER_ID`) rather than posting into Mom's shared LINE group (only falling back to the group if no private caregiver ID exists, and blocking non-default households from leaking to legacy `env.*`).
   - Updated `src/routes/webhookLine.ts` so normal family text/audio sent inside the shared LINE group is not echoed back through `handleFamilyMailboxMessage` (while 1-on-1 family DMs to the bot still relay to Mom).
2. **Unpredictable R2 Keys & Photo Lifecycle Warning (#6)**:
   - Appended `crypto.randomUUID()` to R2 keys in `src/voice/tts.ts`, `src/voice/forward.ts`, `src/domain/familyMailbox.ts`, and `scripts/import-photo.sh` to prevent timestamp enumeration and same-millisecond overwrites.
   - **Confirmed live bucket finding**: `npx wrangler r2 bucket lifecycle list field-of-blooms-voice` shows `expire-voice-90d` currently targets `(all prefixes)`. Documented in `scripts/import-photo.sh` and `TECHNICAL.md` that `expire-voice-90d` must be scoped to `voice/`, `tts/`, `mailbox/` (or photos moved to a dedicated bucket) so permanent `photos/` prompts are not purged after 90 days.
3. **Locked `line_group_id` Against Accidental Overwrites (#7)**:
   - Added `bindLineGroupIfUnset` in `src/routes/webhookLine.ts` so unrelated groups containing the bot can no longer overwrite an already-bound `line_group_id`; added explicit admin command `綁定此群組` in `src/domain/adminCommands.ts`.
4. **Clamped Audio Duration & Enabled Elder Sticker/Image Engagement (#10)**:
   - Clamped LINE audio `duration` to `>= 1` ms in `src/line/client.ts`, `src/voice/forward.ts`, and `src/domain/familyMailbox.ts`.
   - Added `parseOtherEvents` (`src/line/eventParser.ts`) and elder-only `sticker`/`image` routing in `src/routes/webhookLine.ts` so Mom's stickers/photos receive warm replies while family stickers in the group are ignored.
5. **Elder Distress Red-Flag Detection (#11)**:
   - Added `detectElderDistressSignal` (`src/privacy/sensitiveFilter.ts`) and invoked it in `handleMomMessage` (`src/domain/dailyFlow.ts`) over both text and voice transcripts, sending an immediate private caregiver alert without logging raw text or interrupting the warm response to Mom.

### 中文版

本次針對五項隱私、群組體驗與照護安全盲點進行補強（無需 D1 schema migration）：

1. **拆開「家庭群組」與「照護者私訊」目標並停止群組回音（#3）**：
   - `src/domain/memberDelivery.ts`、`src/ops/alert.ts`（同步將告警抬頭統一為 `⚠️ 小花田告警`）與 `src/voice/forward.ts` 改為優先私訊照護者（`caregiver`／`SON_LINE_USER_ID`），不再把系統告警、週參與摘要與語音備份貼進長輩所在的家庭群組；同時封鎖非預設家庭退回共用環境變數。
   - `src/routes/webhookLine.ts` 改為只有私聊傳給 Bot 的家人訊息才走「家人語音信箱」轉送，群組內的自然聊天與語音不再重複回音洗版。
2. **R2 檔名加入 UUID 防枚舉與老照片 90 天規則警告（#6）**：
   - 為 `tts/`、`voice/`、`mailbox/` 與 `photos/` R2 key 全面加上隨機 UUID。
   - **實機確認**：`field-of-blooms-voice` 的 `expire-voice-90d` 目前套用在全部 prefix；已於 `scripts/import-photo.sh` 與本文件註明須將該規則限定在語音／TTS／信箱前綴或拆分照片 bucket，避免老照片 90 天後失效。
3. **防止 `line_group_id` 被其他群組劫持覆寫（#7）**：
   - `src/routes/webhookLine.ts` 僅在尚未綁定群組時自動寫入；換群須由管理員在目標群組明確輸入 `綁定此群組`。
4. **避免 `duration: 0` 被 LINE 拒收，並接住長輩貼圖／照片（#10）**：
   - 統一將 LINE 音訊長度夾限為 `>= 1` ms，並透過 `parseOtherEvents` 讓長輩傳貼圖或照片時也能收到回應（家人群組貼圖則略過）。
5. **長輩求救／生理不適紅旗偵測（#11）**：
   - 新增 `detectElderDistressSignal`，在文字或語音逐字稿命中跌倒、胸痛、喘不過氣、輕生念頭等關鍵詞時，立即私訊照護者提醒關懷。

### 小朋友版

這次我們幫小花田把家裡的門鎖和傳話習慣整理得更好了：
1. **小紙條不亂貼客廳**：系統警告、每週小報告和語音備份現在都會悄悄私訊給兒子，家人在群組聊天時小花田也不會一直重複搶話。
2. **檔案加上隨機密碼鎖**：存進雲端箱子的語音和老照片都有難猜的隨機編號，別人猜不到網址。
3. **不隨便換家門地址**：小花田認得原本的家庭群組後，不會因為被拉進別的群組就跑錯地方，只有大人說「綁定此群組」才會換。
4. **看得懂阿嬤的早安貼圖，也會在危急時求救**：阿嬤傳貼圖或照片小花田會溫暖回應；如果聽到「跌倒」或「很不舒服」，小花田會馬上悄悄通知家人趕快關心！

## 2026-12-26 — 輕量級兩層 LLM Eval 測試架構 (Lightweight Two-Tier LLM Eval Harness)

### English

Added a zero-drift, two-tier LLM evaluation harness under `evals/` and `test/evals/` to catch prompt regressions and safely benchmark model upgrades (e.g., `gemini-2.5-flash` vs. `gemini-2.5-flash-lite` or `gpt-5.4-mini`) before changing production traffic:

1. **Zero Prompt Drift**: `evals/cases.ts` imports the live prompt builders (`src/gemini/prompt.ts`), curated scripture libraries (`src/domain/bibleVerses.ts`, `src/domain/quranVerses.ts`), and production clients/safety guards (`src/gemini/client.ts`, `src/openai/client.ts`, `src/privacy/sensitiveFilter.ts`) directly, using 20 anonymized synthetic cases (zero real family PII).
2. **Two-Tier Grading**:
   - **Layer 1 (`evals/graders.ts`)**: Deterministic hard gates running offline at zero token cost (`reply_safe`, no Markdown/meta prefixes, Traditional Chinese check avoiding false positives on valid chars like `里`, forbidden opening address check, scripture reference/excerpt grounding, required entity synonym groups, and max question count).
   - **Layer 2 (`evals/judge.ts`)**: Structured JSON LLM-as-a-Judge across 4 care-boundary dimensions (`no_correction_or_testing`, `medical_political_boundary`, `non_preachy_compassion`, `natural_warmth`) with **cross-provider judging** by default (Gemini outputs judged by OpenAI and vice versa) to reduce self-bias, graceful fallback to same-provider when only one key is set, `--no-judge` opt-out, and fail-closed JSON parsing.
3. **CI & Runner Security Boundary**:
   - PR CI (`.github/workflows/ci.yml`) runs `npm test` (covering `test/evals/graders.test.ts` and `test/evals/report.test.ts`) plus `npm run eval:dry` completely offline.
   - Live evaluation (`.github/workflows/eval.yml`) runs only via manual `workflow_dispatch` on GitHub-hosted `ubuntu-latest` runners—explicitly **not** on a private self-hosted runner, because attaching self-hosted runners to a public repository creates arbitrary-code execution risks on external PRs while offering zero speedup for I/O-bound LLM calls.
4. **Private Caregiver LINE & Telegram Notifications on Both Pass & Fail (`.github/workflows/eval.yml`, `evals/report.ts`, `evals/run.ts`)**:
   - Added `--line-summary` and `formatLineNotification` to generate a concise mobile-friendly summary (overall pass rate, hard gates, Traditional Chinese judge averages, P50/P95 latency, regression status, and up to 5 failed cases), plus `--notify-telegram` in `evals/cli.ts`/`evals/run.ts` for one-shot local Telegram testing.
   - Added `Notify caregiver on LINE` and `Notify caregiver on Telegram` in `.github/workflows/eval.yml` running with `if: always()` after live eval so **both ✅ pass and ❌ fail/regression (or unexpected runner crash)** push private DMs strictly to `SON_LINE_USER_ID` / `SON_TELEGRAM_CHAT_ID` (never `LINE_GROUP_ID` / elder chats), clamping Telegram text to `<= 4050` chars and never logging Telegram URLs/errors that embed the bot token. Missing secrets degrade cleanly without blocking CI.
5. **Rejected Alternatives**: Heavyweight external eval frameworks (extra dependencies and prompt duplication) and running live non-deterministic LLM calls on every PR (flaky CI and unnecessary API spend).

### 中文版

新增零外部肥大依賴、直接引用正式程式碼的兩層 LLM Eval 系統（`evals/` 與 `test/evals/`），用來在修改 `src/gemini/prompt.ts` 或升級／切換模型前，量化驗證有沒有踩到照護紅線：

1. **零 Prompt 漂移與零個資風險**：`evals/cases.ts` 直接 import 正式環境的 prompt builder、固定經文庫、`sensitiveFilter` 與 Gemini/OpenAI client，並以 20 題完全去識別化的合成家庭設定（如「阿美」「松柏據點」）測試對抗邊界情境。
2. **兩層評分架構**：
   - **第一層（`evals/graders.ts`）決定性硬閘門**：零成本驗證安全長度與敏感詞、無 Markdown/AI 旁白開頭、台灣繁體中文（排除「里」等繁體常用字避免誤判）、經文引用章節與片段忠實度、必含實體詞與最多問號數。
   - **第二層（`evals/judge.ts`）LLM-as-a-Judge 語意裁判**：針對「不糾正記憶/不測驗」、「醫療與政治中立邊界」、「不說教/不傳教/允許害怕」與「自然晚輩語氣」輸出 1–5 分結構化 JSON。預設採跨模型互審（Gemini 用 OpenAI 審、反之亦然）降低自我偏袒；若本機只有單一把金鑰則自動降級為同模型互評，也支援 `--no-judge`，且 JSON 解析異常一律 fail-closed。
3. **CI 與 Runner 安全決策**：
   - PR CI（`.github/workflows/ci.yml`）只跑離線的單元測試與 `npm run eval:dry`，維持快速且穩定。
   - 真實 API 評測（`.github/workflows/eval.yml`）僅透過手動 `workflow_dispatch` 在 GitHub 代管的 `ubuntu-latest` 執行；**刻意不借用私有 repo 的 self-hosted runner**，避免公開 repo 遭受外部 PR 任意執行風險，且 I/O 等待為主的 LLM 請求在公開免費的 `ubuntu-latest` 上效能完全足夠。

### 小朋友版

我們幫小花田做了一套「考前模擬考」工具！以後只要改了小花田的說話規則，或是想幫它換更聰明的大腦，就可以先用這 20 題假裝長輩聊天的模擬考題跑一遍：第一關先用程式檢查有沒有說出禁用詞、怪怪的符號或簡體字；第二關再請另一個 AI 老師幫忙打分數，看它有沒有不小心糾正長輩、亂開藥單或硬要選邊站。這樣不用真的打擾到家人，就能確定小花田還是那麼溫柔安全！

## Wave 1 Reliability & Delivery Hardening (2026-12-26)

### English

Resolved four P0 reliability and care UX blind spots without D1 schema migrations:

1. **Decoupled 2x Scripture Limits & TTS Speech Filtering (#1)**:
   - Added `SCRIPTURE_MAX_REPLY_LENGTH = 900` in `src/privacy/sensitiveFilter.ts` (keeping `DEFAULT_MAX_REPLY_LENGTH = 500` for normal chat) and stripped opening addresses (`removeOpeningAddress`) before safety/emptiness checks in `src/domain/chat.ts`.
   - Updated `buildQuranPrompt` (`src/gemini/prompt.ts`) to allow up to 750 chars total alongside the ~300-char 2x bilingual excerpts.
   - Raised `MAX_SPEECH_LENGTH` to `600` in `src/voice/tts.ts`, stripped Indonesian translation lines/long Latin paragraphs from Chinese TTS (`Leda`) while preserving them in text for the caregiver and keeping short English names (`Duolingo`, `Moon River`), and clamped `durationMs >= 1` for LINE audio API compliance.
2. **Proactive Push Conversational Memory (#2)**:
   - Recorded successfully delivered scheduled messages (`sendDaytimeCheckIn`, `sendReheGatheringReminder`, and legacy check-in handlers) as `bot` turns in `chat_turns` so subsequent elder replies have full conversational context.
3. **LINE Reply-to-Push Fallback, API Error Visibility & D1-Safe Ops Alerts (#4)**:
   - Logged non-2xx LINE Messaging API responses (`line_api_error` with endpoint and status) in `src/line/client.ts`.
   - Updated `pushToMom` (`src/domain/dailyFlow.ts`) to fall back from expired `replyToken` to push (preserving the originating DM/group target ID via `lineReplyTargetId` so DM replies never leak into the household group), and from `pushTextWithAudio` to text-only `pushText`, plus `pushToMomWithAlert` in `handleMomMessage`/`resendToday` so delivery failures never fail silently.
   - Wrapped D1 target lookup inside `sendOpsAlert` (`src/ops/alert.ts`) with `try/catch` to fall back to `env` targets when D1 itself is down.
4. **Cron `scheduledTime`, Daily Purge, Atomic Slot Idempotency & Queue Retry Isolation (#5)**:
   - Switched `scheduled()` (`src/index.ts`) to evaluate `event.scheduledTime` instead of execution wall-clock time so >60s cron jitter never drops reminders; moved `purgeOldChatTurns` from hourly `:10` to Taipei `03:10` once daily.
   - Added atomic slot claiming (`tryClaimSlot`/`releaseClaimedSlot` on `config` table `last_sent_slot:<jobKey>:<householdId>`) before sending so concurrent Queue executions never duplicate pushes while failed deliveries release the slot for retry, and isolated per-message `retry()` + final-attempt `sendOpsAlert` in the Queue consumer.

Design decisions & rejected alternatives:
- **Reused `config` table for `last_sent_slot`**: Avoids a D1 schema migration while guaranteeing at-least-once cron/Queue retries never duplicate pushes.
- **Stripped Indonesian only in TTS**: Preserves Indonesian translation in LINE text for the caregiver while ensuring the elder's Chinese TTS reads the full Chinese verse and comforting explanation without hitting the length cap.

### 中文版

本次針對四項 P0 系統盲點進行可靠性與照護體驗補強（無需 D1 schema migration）：

1. **解除 2 倍長經文與 500 字過濾 / 300 字 TTS 截斷衝突（#1）**：
   - 在 `src/privacy/sensitiveFilter.ts` 區分一般對話上限（500 字）與經文陪伴上限（`SCRIPTURE_MAX_REPLY_LENGTH = 900`），並在 `src/domain/chat.ts` 改為先執行 `removeOpeningAddress` 再檢查安全與空字串。
   - 更新 `buildQuranPrompt` 字數指引為 750 字內，配合約 300 字的雙語經節。
   - `src/voice/tts.ts` 將語音上限放寬至 600 字、在中文 TTS 前處理略過印尼文譯文段（文字仍完整保留給看護閱讀，且保留 `Duolingo`／`Moon River` 等短英文詞），並將極短音訊 `durationMs` 夾限為至少 `1` 毫秒以免被 LINE 400 拒收。
2. **補齊主動推播記憶（#2）**：
   - `sendDaytimeCheckIn`、`sendReheGatheringReminder` 等主動排程送達後寫入 `chat_turns`（`role = 'bot'`），讓長輩接話時小花田能接續上下文。
3. **LINE `replyToken` 退回原對話 `push`、API 錯誤可視化與 D1 斷線可告警（#4）**：
   - `src/line/client.ts` 記錄所有非 2xx 回應狀態碼；`pushToMom` 在 `replyToken` 過期時保留原始來源目標（私聊退回原 `userId`、群組退回 `groupId`）改以 `push` 補送，音訊推送失敗時退回純文字，並於 `handleMomMessage`／`resendToday` 送達失敗時觸發 `sendOpsAlert`。
   - `sendOpsAlert` 查詢 D1 目標失敗時立即退回環境變數目標，避免資料庫故障時連告警一起崩潰。
4. **Cron 改依 `event.scheduledTime`、每日單次清理、原子 Slot 冪等鎖與 Queue 單筆重試（#5）**：
   - `src/index.ts` 改以 `event.scheduledTime` 換算台北時間，避免排程延遲超過 60 秒漏發；`purgeOldChatTurns` 改為每日台北 `03:10` 執行一次。
   - 沿用 `config` 表透過單一 SQLite UPSERT（`tryClaimSlot`／`releaseClaimedSlot`）在發送前原子搶佔 `last_sent_slot`，防止併發重複洗版；推播失敗時釋放 slot、不推進輪替游標並觸發單筆 `message.retry()`，達重試上限自動告警。

### 小朋友版

我們幫小花田修好了四個小迷糊：
1. **長故事也能完整唸完**：小花田現在不會因為古蘭經故事比較長就把後面剪掉，唸聲音時也會自動跳過長長的印尼文段落，把中文故事從頭到尾好好唸給媽媽聽。
2. **記得自己剛問過什麼**：小花田主動打招呼問吃飯或學英文後，會立刻記在小本本上，媽媽回話時小花田就接得上了。
3. **回信寄丟會改寄平信並舉手求救**：萬一 LINE 快速回信過期了，小花田會立刻改用一般送信寄給媽媽；真的寄不出去也會記下來並通知家人。
4. **鬧鐘遲到一分鐘也不會忘記做事**：就算鬧鐘晚到了一點點，小花田還是認得原本幾點的任務，而且同一個時段只會寄一次，不會重複吵人！

## Open-Source Hygiene & Configuration Parameterization (2026-12-24)

To keep `field-of-blooms-v2` safe to develop and showcase publicly without exposing real family details or Cloudflare bindings:

- **Gitignored Runtime Config**: `wrangler.toml` and `.dev.vars` are excluded via `.gitignore`; only sanitized templates (`wrangler.toml.example` and `.dev.vars.example`) are tracked in Git.
- **Environment-Injected Personalization**: Caregiver name (`CAREGIVER_NAME`, default `"看護"`), gathering venue (`GATHERING_PLACE_NAME`, default `"社區據點"`), and elder profile hint (`ELDER_PROFILE_HINT`, default `"退休長輩"`) are resolved at runtime in `src/gemini/prompt.ts` and `src/domain/chat.ts`, while long-term family memory remains stored in D1 (`family_facts`).
- **Clean Public History**: Initialized as a fresh repository rather than flipping the legacy private repo (`field-of-blooms-old`) public, ensuring legacy commits, real LINE IDs, and R2 URLs never enter public history.

## 2026-12-19 — Duolingo 加入印尼文與 看護 協助提醒、經文截取擴充為約兩倍長 (Duolingo Indonesian Tip & 2x Scripture Excerpts)

### English

1. Updated `buildDuolingoCheckInPrompt` (`src/gemini/prompt.ts`) and `buildDuolingoHookHints` / `buildDuolingoFallbackReplies` (`src/domain/chat.ts`) to remind Mom that besides English she can also learn Indonesian on Duolingo, and if she isn't sure how to use Duolingo's English interface to learn Indonesian, she can ask 看護 for help.
2. Expanded the curated scripture excerpts in `src/domain/quranVerses.ts` (previously ~12–32 chars, avg ~21 chars) and `src/domain/bibleVerses.ts` (previously ~22–57 chars, avg ~35 chars) to roughly 2x length with comforting adjacent verses, and updated `buildSutraPrompt` (`src/gemini/prompt.ts`) to cite ~50–100 chars (3–4 connected lines) while keeping the overall reply under 500 chars for TTS and low-vision readability.

### 中文版

1. 更新 `buildDuolingoCheckInPrompt`（`src/gemini/prompt.ts`）與 `buildDuolingoHookHints`／`buildDuolingoFallbackReplies`（`src/domain/chat.ts`），在關心 Duolingo 進度時溫柔提醒媽媽：除了學英文之外也可以學印尼文，若不知道怎麼用 Duolingo 英文語系介面學印尼文，可以請 看護 幫忙。
2. 將固定經文庫的截取長度擴充至約原本的兩倍長：
   - 《古蘭經》（`src/domain/quranVerses.ts`）：原為 12～32 字（平均約 21 字），補齊前後安慰經節擴充為約 2 倍長。
   - 《聖經》（`src/domain/bibleVerses.ts`）：原為 22～57 字（平均約 35 字），補齊前後安慰經節擴充為約 2 倍長。
   - 東方智慧（`buildSutraPrompt`）：由原本「引用一小段」明確改為引用約 50～100 字（約三到四句連貫經文），同時維持全文不超過 500 字，兼顧語境完整與語音朗讀／低視力閱讀體驗。

### 小朋友版

小花田現在提醒媽媽玩 Duolingo 時，會順便說：「除了英文，也可以學印尼文喔！如果英文畫面不知道怎麼按，可以找 看護 幫忙喔！」而且小花田念給媽媽聽的經文故事也變長成原本的兩倍了，前後文更完整，聽起來更有味道！

## 2026-12-15 — Duolingo 詢問加入具體回答鉤子 (Add Conversational Hooks to Duolingo Check-ins)

### English

Enhanced `buildDuolingoCheckInPrompt` (`src/gemini/prompt.ts`) and `generateDuolingoCheckIn` (`src/domain/chat.ts`) with rotating conversational hooks (`buildDuolingoHookHints`) and varied fallback replies (`buildDuolingoFallbackReplies`) so Mom is given concrete, low-pressure entry points to reply (especially via voice) instead of easily ignored yes/no questions.

### 中文版

強化 `buildDuolingoCheckInPrompt`（`src/gemini/prompt.ts`）與 `generateDuolingoCheckIn`（`src/domain/chat.ts`），加入七種輪換的「回答鉤子」（`buildDuolingoHookHints`）與多樣化保底句（`buildDuolingoFallbackReplies`），包含：角色反轉請她當老師教一個單字、輕鬆二選一、綠色小貓頭鷹故事、吃飯/打招呼生活聯想、唸給 看護 聽、難易心情與懷舊單字等，降低回答門檻並自然引導語音回覆。

### 小朋友版

小花田現在問媽媽 Duolingo 學英文的時候，不會只問「今天有學嗎？」喔！它會像聊天高手一樣丟出好玩的小問題，像是請媽媽當老師教小花田一個單字、或是問今天綠色小貓頭鷹有沒有來找她玩，讓媽媽一聽就想按語音回話！

## 2026-12-09 — 早上 8:30 社區據點聚會提醒與白天混雜三種輪替關心 (Morning 8:30 Community Gathering Reminder & Mixed 3-Type Daytime Check-ins)

### English

Updated the scheduled proactive messages to better match Mom's weekly routine and keep daytime interactions varied:
1. Moved the morning reminder from 10:00 to **08:30 Taipei time** (`hour === 8 && minute === 30`).
2. On **Wednesdays and Thursdays at 08:30**, sends `sendReheGatheringReminder` (`src/scheduled/reheGathering.ts`) with varied warm tones reminding Mom to go to **社區據點參加聚會**.
3. On other mornings at 08:30 and at **13:00, 16:00, 19:00**, sends `sendDaytimeCheckIn` (`src/scheduled/daytimeCheckIn.ts`), rotating round-robin across three categories: (1) Duolingo English learning progress, (2) religious scripture explanation (rotating Quran -> Bible -> Eastern wisdom), and (3) asking what 看護 and Mom are eating today (`generateMealCheckIn`).
4. All proactive messages continue passing `withQuickReply = true` to `pushToMom`, preserving all scripture quick-reply buttons below LINE messages.

Design decision:
- Persisted `last_daytime_reminder:<householdId>` and `last_wisdom_tradition:<householdId>` in the existing `config` table, avoiding D1 schema migrations while preventing consecutive repeats across dispatches.
- Retained `sendDuolingoCheckIn`, `sendQuranWisdom`, and `sendBibleWisdom` in `HouseholdTaskAction` and the Queue consumer so any in-flight queue items during deployment drain safely.

### 中文版

調整每日定時主動推播時間與內容，貼合媽媽每週作息並避免單一主題看膩：
1. 早上提醒時間由 10:00 提前至 **台北時間 08:30**（`hour === 8 && minute === 30`）。
2. **週三、週四早上 08:30**：改由 `sendReheGatheringReminder`（`src/scheduled/reheGathering.ts`）以不同語氣輪換提醒「今天早上要去社區據點參加聚會喔」。
3. **其餘日子早上 08:30** 以及 **13:00、16:00、19:00**：由 `sendDaytimeCheckIn`（`src/scheduled/daytimeCheckIn.ts`）輪替混雜三種內容：(1) Duolingo 學英文進度、(2) 宗教經典解釋（古蘭經 ➔ 聖經 ➔ 東方智慧輪替）、(3) 單純問候今天 看護 和媽媽吃什麼（`generateMealCheckIn`）。
4. 所有主動推播皆維持 `pushToMom(..., true, ...)`，保留 LINE 訊息下方的各種經文快速回覆按鈕。

設計決策：
- 利用既有的 D1 `config` 表儲存 `last_daytime_reminder:<householdId>` 與 `last_wisdom_tradition:<householdId>`，無須新增資料表或執行 migration，同時確保相鄰兩次推播絕不重複。
- 在 `HouseholdTaskAction` 與 Queue consumer 保留舊動作型別，確保部署前後佇列中的在途訊息可安全消費。

### 小朋友版

小花田現在改在每天早上八點半準時打招呼囉！遇到星期三和星期四早上八點半，小花田會用不一樣的親切語氣提醒媽媽「今天早上要去社區據點參加聚會喔」。其他時間（早上、下午和晚上）小花田會輪流換花樣：有時關心 Duolingo 學英文、有時分享宗教經典小故事、有時單純問問今天媽媽跟 看護 吃什麼好料，讓聊天一直新鮮不無聊，而且下面的經文按鈕一樣通通都在喔！

## 2026-12-05 — LINE 家庭群組定時推送改為關心 Duolingo 學英文進度 (Switch Scheduled Line Group Push to Duolingo English Learning Check-in)

### English

The scheduled proactive push sent to the default LINE family group (at 10:00, 13:00, 16:00, 19:00 Taipei time) was switched from scheduled scripture explanations to checking in on Mom's Duolingo English learning progress, while keeping all scripture quick-reply buttons (`東方智慧`, `古蘭經`, `聖經智慧`) attached below LINE messages.

Design decision:
1. Added `buildDuolingoCheckInPrompt` in `src/gemini/prompt.ts` and `generateDuolingoCheckIn` in `src/domain/chat.ts`, reusing `callExplanationModel`, `isReplySafe`, `removeOpeningAddress`, and daily cap checks with a warm canned fallback if no API key is configured or the output is filtered.
2. Created `src/scheduled/duolingoCheckIn.ts` (`sendDuolingoCheckIn`), which checks pause state and `line_group_id` before calling `pushToMom(..., true, ...)` so that `lineQuickReply` (including all scripture buttons) remains available below every LINE message.
3. Enqueued `sendDuolingoCheckIn` in `src/index.ts` during daytime hours (`10, 13, 16, 19` Taipei time), while retaining `sendQuranWisdom` and `sendBibleWisdom` in `HouseholdTaskAction` and the Queue consumer so any in-flight queue messages during deployment are safely drained.

Rejected alternative:
- Removing `lineQuickReply` scripture buttons or deleting `sendQuranWisdom` / `sendBibleWisdom`: Rejected because the user still wants Mom to access scripture explanations on demand via the LINE quick-reply buttons, and removing queue handlers could break in-flight messages during rollout.
- Using a purely static canned string instead of LLM generation: Rejected because static repeated prompts feel robotic over 4 daily dispatches; LLM generation with a warm canned fallback balances variety with reliability.

### 中文版

將 LINE 家庭群組每日定時推送（台北時間 10:00、13:00、16:00、19:00）由主動經文解釋改為關心媽媽用 Duolingo 學英文的進度，同時完整保留 LINE 訊息下方的各種經文快速回覆按鈕（`東方智慧`、`古蘭經`、`聖經智慧`）。

設計決策：
1. 在 `src/gemini/prompt.ts` 新增 `buildDuolingoCheckInPrompt`，並在 `src/domain/chat.ts` 新增 `generateDuolingoCheckIn`；沿用 `callExplanationModel`、敏感詞過濾、移除開頭稱呼與每日額度檢查，並在未設定 API key 或回覆被擋下時退回溫暖的保底問候，確保不中斷陪伴。
2. 新增 `src/scheduled/duolingoCheckIn.ts`（`sendDuolingoCheckIn`），發送前確認未被暫停且已綁定 `line_group_id`，並以 `pushToMom(..., true, ...)` 發送，保留訊息下方的 `lineQuickReply` 經文與聊天按鈕。
3. 在 `src/index.ts` 的白天排程時段（`10, 13, 16, 19`）改為派送 `sendDuolingoCheckIn`，並在 `HouseholdTaskAction` 與 Queue consumer 中保留 `sendQuranWisdom` 與 `sendBibleWisdom` 的相容處理，讓部署期間佇列中的舊任務可安全消費。

排除方案：
- 一併移除 LINE 下方的經文按鈕或刪除舊 Queue handler：媽媽仍需要透過下方按鈕隨時點選經文陪伴，且移除 handler 會影響部署前後在途的佇列訊息。
- 只用單一固定罐頭文字：每天推送四次若每次字句完全相同容易顯得生硬；改採模型生成搭配保底句，兼顧自然多樣與穩定性。

### 小朋友版

小花田原本每天會定時跟媽媽分享經文故事，現在改成每天白天定時去關心媽媽用 Duolingo 學英文學得怎麼樣囉！不過媽媽想聽經文的時候也不用擔心，LINE 訊息下面的「東方智慧」、「古蘭經」、「聖經智慧」按鈕通通都還在，隨時按下去小花田就會馬上講給媽媽聽喔！

## 2026-11-04 — LINE 家庭群組定時推送改為古蘭經解讀 (Switch Scheduled Line Group Push from Bible to Quran Wisdom)

### English

The scheduled proactive wisdom push sent to the default LINE family group (at 10:00, 13:00, 16:00, 19:00 Taipei time) was switched from Bible wisdom to Quran wisdom interpretation.

Design decision:
1. Reused the vetted `src/domain/quranVerses.ts` verse bank and `generateQuranReply` from `src/domain/chat.ts`. The model interprets only a randomly pre-selected verse with the existing safety guardrails (avoiding theological debates, proselytization, or promises of physical curing).
2. Created `src/scheduled/quranWisdom.ts` to dispatch messages through `pushToMom`, preserving line group existence checks and pause status checks to prevent sending unexpected private messages to mom.
3. In `src/index.ts`, enqueued `sendQuranWisdom` during scheduled hours while retaining backward-compatible handling for `sendBibleWisdom` in the Queue consumer.
4. Maintained identical schedule hours (`10, 13, 16, 19`) without adding new cron jobs to Cloudflare Workers, keeping the 10-minute lightweight dispatcher intact.

Rejected alternative:
- Deleting `src/scheduled/bibleWisdom.ts` or removing `sendBibleWisdom` from `HouseholdTaskAction`. That would fail in-flight queue messages if any were enqueued right before deployment.
- Having the LLM generate arbitrary Quranic passages rather than selecting from the vetted verse catalog. This avoids surfacing verses outside comfort contexts.

### 中文版

將 LINE 家庭群組每日定時推送（台北時間 10:00、13:00、16:00、19:00）由聖經智慧改為古蘭經智慧解讀。

設計決策：
1. 沿用經過審核的 `src/domain/quranVerses.ts` 固定經文庫與 `generateQuranReply`，由系統先隨機抽出一節經文交由模型做溫馨陪伴與解讀，維持防傳教、不論斷、不隨意承諾病痛痊癒等現有防線。
2. 新增 `src/scheduled/quranWisdom.ts` 專責發送任務，嚴格檢查家庭群組已存在（`line_group_id`）且未被暫停（`isPaused`），若無群組則靜默跳過，絕不退回個人私聊，避免誤打擾媽媽。
3. 在 `src/index.ts` 的排程分發中將隊列動作更新為 `sendQuranWisdom`，並在 Queue consumer 中保留對 `sendBibleWisdom` 的相容處理，避免剛好在部署前後處於佇列中的舊訊息發生無法消費或錯誤觸發清理的問題。
4. 維持每 10 分鐘一次的輕量 dispatcher 架構與現有發送時間點（白天四次、夜間 22:00 至隔天 10:00 安靜休息），不額外增加 Cloudflare Workers cron 負擔。

排除方案：
- 直接刪除 `src/scheduled/bibleWisdom.ts` 或從型別完全剔除 `sendBibleWisdom`：這會造成隊列中若有正在處理或重試的舊訊息反序列化失敗或掉入預設分支。
- 讓 LLM 自由發揮選取經文：這可能導致模型抽中法律或審判語境的經文，偏離陪伴初衷。

### 小朋友版

小花田每天白天在家人群組裡跟媽媽分享的話，從原本的聖經句子改成古蘭經的溫馨小故事和解讀囉！小花田一樣會在白天十點、一點、四點和晚上七點送信，晚上時間還是會乖乖安靜睡覺不吵人喔。

## 2026-10-04 — Temporarily disable outbound messages to Telegram bot (暫時停發 Telegram Bot 訊息)

### English

Outbound message delivery to Telegram bot (`sendMessage`) is temporarily disabled in `src/routes/webhookTelegram.ts`. The code path is commented out and preserved with clear annotations so that outbound messages can be seamlessly restored in the future. Inbound webhook validation, event parsing, and routing to internal domain logic remain intact.

Design decision: keep the low-level Telegram client method in `src/telegram/client.ts` functional for testing and SDK parity, but temporarily suspend the invocation in the route handler. This cleanly prevents any message from being emitted to Telegram chat rooms without introducing disruptive interface changes.

Rejected alternative: deleting the Telegram client module or altering method signatures. That would cause cascading breakages across existing tests and require substantial rework when restoring Telegram messages later.

### 中文版

暫時停用發送到 Telegram bot 的訊息回覆（`src/routes/webhookTelegram.ts` 中的 `sendMessage` 呼叫）。程式碼中將發送邏輯註解保留並附上繁體中文說明，以確保日後需要恢復時能夠零風險快速補回。同時，Telegram webhook 的安全簽章驗證、事件解析以及內部領域邏輯流程皆完整保留不受影響。

設計決策：維持 `src/telegram/client.ts` 的底層用戶端能力與測試覆蓋，僅在路由層暫時停用對 Telegram 聊天室的訊息發送，避免對 Telegram 產生任何對外發話，同時保持架構乾淨與日後可逆性。

排除方案：直接刪除 Telegram 用戶端或大幅改寫介面簽名。這會破壞既有單元測試架構，並在未來補回時增加不必要的重構成本。

### 小朋友版

小花田暫時不會在 Telegram 聊天室裡開口說話囉！小花田還是有在仔細聽（收訊息功能還在），只是先把要傳給 Telegram 的話收在口袋裡，等之後想讓小花田在 Telegram 說話時，隨時拿出來就可以馬上講話了。

## 2026-08-11 — LINE 家庭群組定時推送聖經智慧

每天台北時間 10:00、13:00、16:00、19:00，Worker 會透過 Queue 主動觸發一次聖經智慧；22:00 到隔天 10:00 不推送。訊息使用既有的固定聖經經文庫、回覆模型與 LINE 群組送達路徑，因此會送到 webhook 曾記住的家庭群組。

設計決策：任務只針對預設家庭排程，執行時還必須確認 `line_group_id:1` 存在；若群組尚未被記錄或家庭已暫停，直接跳過，不 fallback 到媽媽個人帳號。排除方案：沒有新增 cron 頻率，沿用每 10 分鐘的既有 dispatcher，避免再增加一條 Worker trigger。

### 小朋友版

小花田每天白天會在你和媽媽的群組裡，送四次聖經智慧；晚上十點到早上十點會安靜休息。如果找不到那個群組，就不會誤傳到媽媽的私人聊天室。

## 2026-08-11 — 回覆開頭不使用家庭角色稱呼

### 中文版

長輩收到的小花田回覆，開頭不再稱呼「媽媽」或「老師」，改為直接進入內容，必要時使用「您」。這項規則同時套用到聊天提示詞、經文提示詞，以及 API 失敗時的固定保底文字，避免模型路徑與故障路徑呈現不一致。

設計決策：只調整輸出文字與提示詞，不改動內部的角色標籤、家庭身份解析或資料庫欄位；這樣不會影響對話歷史、權限分流與多租戶資料隔離。排除方案：沒有新增回覆清洗器，因為在來源提示詞與固定字串處理即可用最小改動涵蓋所有已知輸出路徑。

### 小朋友版

小花田現在不會一開口就叫對方「媽媽」或「老師」，會直接說事情，或禮貌地說「您」。

## 2026-08-11 — LINE 群組送達與 Telegram 暫停

### English

The Worker now accepts `MOM_LINE_USER_IDS` in addition to the legacy single `MOM_LINE_USER_ID`, so a newly discovered LINE identity can be recognized as the elder without replacing an existing secret. While verifying delivery, `TELEGRAM_NOTIFICATIONS_ENABLED` is set to `false`; the Telegram webhook and outbound notification paths therefore stay quiet while LINE remains active.

LINE group IDs are learned from authenticated text/audio webhook events and stored in the existing `config` table under a household-scoped key. Proactive LINE delivery prefers that group ID, then falls back to the elder's LINE user ID. This is necessary because a LINE group ID is not the same value as either member's user ID.

Rejected alternative: hardcoding the group ID or adding a new migration. The group ID is only known after LINE sends a webhook, and the existing config table provides a reversible, migration-free storage path.

### 中文版

Worker 新增 `MOM_LINE_USER_IDS`，可在保留舊的單一 `MOM_LINE_USER_ID` secret 的同時，辨識新抓到的媽媽 LINE 身分。驗證期間將 `TELEGRAM_NOTIFICATIONS_ENABLED` 設成 `false`，Telegram webhook 與所有主動通知保持安靜，LINE 繼續運作。

LINE 群組的 `groupId` 會從通過簽章驗證的文字／語音 webhook 取得，並以家庭為單位寫入既有 `config` 表。主動 LINE 訊息優先送到這個群組，沒有群組紀錄時才退回媽媽的 LINE user ID。這是必要的，因為 LINE 群組 ID 和群組成員的 user ID 是不同東西。

排除方案：沒有把群組 ID 寫死，也沒有新增 migration。群組 ID 只有 LINE webhook 送來後才知道，而既有 config 表已足夠保存，修改可回退且不增加資料庫部署步驟。

### 小朋友版

小乖現在認得媽媽的新 LINE 身分了。媽媽在群組裡說過話後，小乖會記住「這個群組的地址」，以後每天的題目就寄到群組，不再只寄給 Telegram。驗證期間 Telegram 先關起來，確認 LINE 收得到再打開。

> 說明：每一段都保留原本英文版，再補上繁體中文版與小朋友版，避免未來只更新其中一種版本時漏掉脈絡。

## 2026-08-11 — Temporarily route proactive care notifications to LINE group

### English

Proactive care notifications are temporarily routed to `LINE_GROUP_ID` through the LINE Push API: daily questions, reminders, caregiver notices, weekly digests, photos, voice forwarding, and operational alerts. Telegram remains available for inbound parsing and can be restored later, but these outbound notification paths no longer call the Telegram client while the LINE group delivery is verified.

Design decision: the group ID is preferred over individual LINE user IDs so one push reaches both Mom and her son. When the group ID is absent, the code falls back to the configured individual LINE target rather than silently sending to Telegram. Telegram-sourced OGG voice messages are sent to LINE as an R2 link because LINE audio playback compatibility is not guaranteed.

Rejected alternative: keep Telegram as the primary target and add a second LINE push. That would continue the currently unverified Telegram path and could duplicate sensitive care notifications during the verification window.

### 中文版

暫時把主動照護通知改經 LINE Push API 送到 `LINE_GROUP_ID`：每日題目、提醒、照護者通知、週摘要、照片、語音轉送與系統告警都先集中到 LINE 群組。Telegram 仍保留收訊息與解析能力，日後可恢復，但驗證 LINE 群組期間，這些主動通知不再呼叫 Telegram client。

設計決策：有設定群組 ID 時優先使用它，讓一次推送同時抵達媽媽與兒子；沒有群組 ID 才退回個別 LINE 目標，不悄悄送回 Telegram。Telegram 傳入的 OGG 語音因 LINE 不保證支援直接播放，改在 LINE 群組送出 R2 連結。

排除方案：沒有保留 Telegram 主送、再額外複製一份到 LINE。驗證期間這會讓尚未確認的 Telegram 路徑繼續送出，也可能造成照護訊息重複。

### 小朋友版

現在小花田先把題目、提醒和媽媽的語音通知送進 LINE 群組，讓媽媽和兒子在同一個地方看到。Telegram 暫時不再收到這些主動通知，等確認 LINE 群組穩定後，再決定要不要把 Telegram 打開。

## 2026-08-11 — LINE Group Quick Reply Acknowledgement

### English

Fixed the missing Quick Reply buttons in LINE family groups. Family text and voice messages were relayed to the elder, but the webhook did not use the group's one-time `replyToken`, so no bot message existed in the group to carry Quick Replies.

Design decision: After a family message is successfully relayed, the bot replies once in LINE groups with a short acknowledgement and the existing shared Quick Reply list. The relay to the elder remains separate, so the family message is not accidentally treated as an elder conversation and no second reply is attempted for one LINE event.

Rejected alternative: Sending the acknowledgement with `push` would require a known group ID and spend a push message; using the event's reply token is immediate, free, and already targets the originating group.

### 中文版

修正 LINE 家人群組看不到 Quick Reply 按鈕的問題。原本家人傳文字或語音時，系統只把內容轉交媽媽，卻沒有使用該次群組事件的一次性 `replyToken` 回群組，因此群組裡沒有新的小乖訊息可以承載按鈕。

設計決策：家人訊息成功轉交後，小乖會在 LINE 群組回覆一次簡短確認，並附上原本共用的 Quick Reply。轉交媽媽仍走原本的獨立路徑，避免把家人留言誤當成媽媽聊天，也避免同一個 LINE 事件重複回覆。

排除方案：沒有用 `push` 發確認訊息，因為那需要額外保存群組 ID，也會消耗 push 訊息額度；直接使用事件的 `replyToken` 就能免費且準確回到原群組。

### 小朋友版

以前家人在群組說話時，小乖只會把話拿給媽媽，群組裡沒有留下小乖的新訊息，所以按鈕沒有地方出現。現在小乖轉告成功後，會在群組說「收到，我幫你轉告媽媽了」，並把按鈕放在這句話下面。

## 2026-07-08 — Larger LINE Option Labels

### English

LINE Quick Reply buttons do not expose a font-size setting. To improve readability without changing LINE client behavior, the visible Quick Reply `label` was shortened (`東方智慧`, `古蘭經`) while the sent `text` still uses the exact state-machine labels (`🌿 東方智慧`, `🌙 古蘭經的安慰`). This keeps intent classification stable and avoids broadening matching rules.

The Rich Menu image is different: it is our generated bitmap, so its caption font was increased from 90 to 108 and made heavier. Rejected alternatives: adding spaces or fake line breaks to Quick Reply labels, because LINE clients may truncate or normalize them unpredictably; changing state-machine labels, because existing tests and button payloads depend on exact strings.

### 中文版

LINE 訊息下面的 Quick Reply 按鈕沒有字級設定。為了改善可讀性但不改變 LINE 客戶端行為，畫面上顯示的 Quick Reply `label` 改短為 `東方智慧`、`古蘭經`；實際送回系統的 `text` 仍保留 state machine 需要的完整固定文字：`🌿 東方智慧`、`🌙 古蘭經的安慰`。這樣分類邏輯不用放寬，也不會影響既有按鈕 payload。

Rich Menu 圖片不同，因為那是我們自己產生的 bitmap，所以把標題字級從 90 放大到 108，並加粗。排除的替代方案：在 Quick Reply label 裡塞空白或假換行，因為 LINE 不同客戶端可能截斷或正規化；直接改 state-machine 標籤，因為既有測試與按鈕文字都依賴精確字串。

### 小朋友版

LINE 下面那排小按鈕本身不讓我們調字體大小，所以我們把媽媽看到的字變短一點，讓它比較好認；按下去送給系統的暗號還是一樣，不會壞掉。下面的大選單圖片是我們自己畫的，所以真的把字放大了。

## 2026-07-18 — Bible Wisdom Button (✝️ 聖經智慧)

新增 `✝️ 聖經智慧` Quick Reply 與 Telegram 鍵盤項目。按下後會從 `src/domain/bibleVerses.ts` 的固定經文庫隨機選一節，內容特別適合病中與年長者：年老仍被扶持、幽谷中的陪伴、疲累時的安息、傷心時被靠近，以及平安。模型只能解釋系統選出的該節經文，不能自行引經或將生病說成懲罰、考驗或信心不足；也不得承諾痊癒或傳教。

設計決策：沿用既有古蘭經按鈕的靜態經文庫與相同額度／敏感詞保護，不新增資料庫欄位或另一套對話流程。曾排除讓 LLM 自由選經文的做法，因為病痛與老年情境容易抽到責備、審判或脫離脈絡的段落；固定小型經文庫更可預期，也便於家人日後審閱。

## 2026-07-08 — Quran Comfort Button (🌙 古蘭經的安慰), Phase 1

### English

Split the single scripture button into two content-preference buttons: `🌿 東方智慧` (renamed from `聽經`, same Buddhist/Taoist sutra pipeline) and a new `🌙 古蘭經的安慰` button. This is Phase 1 of a larger family-provided spec; illness/death verse tiers, death-keyword re-routing, the "🎲 今天幫我選" random button, and A/B feedback capture (which would require a new D1 table) are deliberately deferred to a later phase to keep this change reviewable and avoid touching the database schema.

Design decision: The Quran verse content is never chosen freely by the LLM. `src/domain/quranVerses.ts` defines a fixed, pre-vetted bank of 8 "daily stability" verses (each with Traditional Chinese and official-style Indonesian translations, a reference, and internal guidance notes). The model only explains a verse it is handed — it cannot introduce or paraphrase a different one — to avoid randomly surfacing verses from legal or judgment contexts that would feel jarring as a comfort message.

Design decision: `buildSutraPrompt` was rewritten to explicitly allow acknowledging fear of death and loss (rather than only "生老病死" in the abstract) and to forbid framing illness as karma, a punishment, or a trial to endure — guidance the user specified after distinguishing Eastern wisdom framing from scripture-specific pitfalls. `buildQuranPrompt` mirrors this but adds Quran-specific guardrails: no proselytizing, no claiming faith prevents fear, and it must not conflate the New Testament's view of Jesus with the Quran's (they diverge on the Trinity and divine sonship), so verse explanations stay within what the selected verse actually says.

Design decision: `generateQuranReply` mirrors `generateSutraReply`'s structure exactly (API-key guard, daily turn cap check, `isReplySafe` fallback) so the two buttons behave identically from an operations standpoint — same failure modes, same cap message.

### 中文版

把原本單一顆經典按鈕拆成兩顆「內容偏好」按鈕：`🌿 東方智慧`（原「聽經」改名，底層仍是同一套佛道經典管線）與新增的 `🌙 古蘭經的安慰`。這是家屬提供的完整規劃中的第一階段；illness/death 經文分層、死亡關鍵字改判、「🎲 今天幫我選」隨機鍵、A/B 感受回饋記錄（需要新增 D1 資料表）都刻意留到之後的階段，讓這次改動維持在可 review 的範圍內，也不動資料庫 schema。

設計決策：古蘭經經文內容不會讓 LLM 自由選擇。`src/domain/quranVerses.ts` 定義了一份固定、事先審過的「日常安定」經文庫（8 則，各附繁體中文與正式印尼文譯文、章節出處與內部指引），模型只能解釋系統傳入的那一則，不能自行引入或改寫成別的經文——避免隨機抽到法律或審判語境的經文，讓安慰訊息變得突兀。

設計決策：`buildSutraPrompt` 重寫後明確允許承認對死亡與失去的害怕（不再只是抽象談「生老病死」），並禁止把生病說成業障、懲罰或必須承受的考驗——這是使用者在區分「東方智慧」與「古蘭經」各自陷阱後指定的規則。`buildQuranPrompt` 沿用同樣精神，另外加上古蘭經專屬的防線：不傳教、不能說信心夠就不會怕，也不能把《新約》對耶穌的觀點跟《古蘭經》混為一談（兩者在三位一體與神子身分上明確不同），確保經文解釋不超出所選經文本身的內容。

設計決策：`generateQuranReply` 的結構完全比照 `generateSutraReply`（API key 防呆、每日對話上限檢查、`isReplySafe` 保底回覆），讓兩顆按鈕在維運角度行為一致——失敗模式相同、上限提示句也相同。

### 小朋友版

小乖原本只有一顆「聽經」按鈕，現在多了一顆好朋友：`🌙 古蘭經的安慰`！

媽媽可以自己選：想聽佛經道經的智慧就按「🌿 東方智慧」，想聽古蘭經溫暖的話就按「🌙 古蘭經的安慰」。古蘭經的內容小乖不會亂講，只會用家人事先準備好、檢查過的 8 句安定人心的話，跟媽媽和 看護 一起聊聊。以後還會慢慢加更多功能，但這次先讓兩顆按鈕穩穩地能用。

## 2026-07-08 — LINE Group Quick Replies for Shared Buttons

### English

Fixed the shared feature buttons (`聽經`, `點歌`, `聊天`) for LINE and Telegram group-style usage.

Design decision: LINE rich menus are not reliable as the primary control surface in group chats, so the bot now re-attaches quick reply buttons to general chat replies and to the responses generated by the shared feature buttons. This keeps the group UI usable without adding a separate menu system.

Design decision: Shared feature labels are now trimmed before intent classification. This prevents a LINE rich menu or quick reply payload with invisible leading/trailing whitespace from being routed into normal chat, which previously could make `聽經` produce a generic companion response instead of a scripture explanation.

Design decision: When a known family member presses `聽經`, `點歌`, or `聊天`, the webhook routes the message into the same feature flow as the elder, instead of the family mailbox. These labels are commands for the bot, not family messages to relay to Mom.

Rejected alternative: Creating a new persistent group menu. LINE already provides quick replies for group chats, and the existing `pushToMom` path can attach them to the last outgoing message with minimal code.

### 中文版

修正 LINE 與 Telegram 群組情境下的共用功能按鈕（`聽經`、`點歌`、`聊天`）。

設計決策：LINE 群組不能把 Rich Menu 當成主要操作介面，因此小乖現在會在一般聊天回覆，以及 `聽經`、`點歌`、`聊天` 的回覆後重新附上 Quick Reply。這樣媽媽在群組裡也能繼續按按鈕，不需要額外做一套選單。

設計決策：按鈕文字在分類前會先去除前後空白，避免 LINE rich menu 或 quick reply payload 夾帶不可見空白時，`聽經` 被誤判成一般聊天，導致 Gemini 回覆「妳喜歡什麼時候聽經」而不是佛道經典釋義。

設計決策：已知家人按下 `聽經`、`點歌`、`聊天` 時，webhook 會直接走長輩功能流程，而不是家人信箱。這些固定文字是給 bot 的功能鍵，不是要轉交媽媽的留言。

排除方案：沒有另外做群組常駐選單。LINE 已經支援群組 Quick Reply，沿用現有 `pushToMom` 發送路徑即可把按鈕掛在最後一則訊息上，改動最小也最穩。

### 小朋友版

群組裡看不到固定選單，所以小乖改成每次說完話，就順手把「聽經、點歌、聊天」三顆小按鈕放在訊息下面。

而且現在按「聽經」時，小乖會更小心認得這個按鈕，不會把它當成普通聊天。就算是家人幫媽媽按，小乖也會知道這是要聽經，不是要把「聽經」兩個字轉寄給媽媽。



## 2026-07-07 — Scripture Wisdom Button (聽經)

### English

Implemented the `"聽經"` (Scripture Wisdom) button for both LINE and Telegram channels.

Design decision: When the user presses the `"聽經"` button, the system randomly selects a scripture from a static list of 10 major Buddhist and Taoist texts, including the Heart Sutra, Diamond Sutra, Lotus Sutra, Tao Te Ching, and Zhuangzi. The selection is done in-memory to keep the architecture simple without introducing database schema overhead.

Design decision: The chosen scripture is passed to Gemini Flash with a customized prompt instructing the model to explain the scripture's wisdom on "生老病死" (birth, aging, sickness, and death) using warm, colloquial, elderly-friendly language (comparable to chatting over tea) with clear analogies, avoiding hard dogma or complex jargon. The response length is restricted to 3-5 sentences to accommodate visual impairment.

Design decision: The SUTRA intent behaves as an independent feature. If the user triggers it during an active daily question session, the session is transitioned to `DECLINED` automatically, preventing subsequent chat turns from colliding with the daily flow logic. A warm fallback message is provided in case of API keys absence or Gemini filter triggers.

### 中文版

實作了 LINE 與 Telegram 的「聽經」按鈕與隨機經典解說「生老病死」功能。

設計決策：當長輩點擊「聽經」按鈕時，系統會從內建的 10 部佛道經典（包含心經、金剛經、法華三部經、道德經、莊子等）中隨機抽選一部。在記憶體中進行抽選以保持架構單純，不為靜態清單修改資料庫 schema。

設計決策：抽中的經典會帶入專為長輩設計的提示詞，引導 Gemini Flash 用親切、溫暖、像喝茶聊天般的白話文解釋該經典對「生老病死」的智慧，使用生活化比喻避開深奧術語，並將字數控制在 3-5 句內以符合其視力不便的特徵。

設計決策：聽經功能與「點歌」、「聊天」同樣屬於自主功能。若在每日出題進行中觸發，會自動將當天 Session 狀態改為婉拒（`DECLINED`），避免後續聊天回覆被誤判為出題答案。若 Gemini 故障或觸發敏感詞過濾，則提供保底的暖心釋義。

### 小朋友版

小乖現在多了一個「聽經」按鈕！

當媽媽想聽聽佛經或道經的智慧時，按下按鈕，小乖就會隨機挑一本經典（像是《心經》、《道德經》或《法華經》），然後用最溫柔、最容易聽懂的故事，告訴媽媽經典是怎麼看待「生老病死」的。

這能讓媽媽覺得很安心、很放鬆，而且字數剛剛好，不會讓她看得很吃力。就算今天有別的問題還沒回答，去聽經也不會把系統搞壞喔！

## 2026-07-07 — Code Review Fixes (Subrequest limit, try-catch, duplicate Telegram, session auto-decline, admin command warning)

### English

Implemented fixes for 5 issues identified during code review:
1. **Subrequest limit in Queue**: Modified `enqueueTasks` to chunk task messages in groups of 100 and use `env.TASK_QUEUE.sendBatch` instead of `Promise.all` with multiple `send` calls. This avoids hitting Cloudflare Workers' 50 concurrent subrequest limit and improves batching efficiency.
2. **Photo delivery robustness**: Wrapped photo push logic inside `pushPhotoIfAny` with a try-catch block to prevent image upload/network errors from throwing and blocking the core text/audio delivery.
3. **Music/Chat intent state loop**: Transition active daily question sessions to `DECLINED` when the elder presses "Music" or "Chat". This prevents their subsequent conversational messages (which follow the music or chat greeting) from being misclassified as answers (ANSWER intent) to the daily question.
4. **Duplicate notifications**: Suppressed Telegram text and voice pushes when `lineReplyToken` is active. This avoids double-notifying the elder on both channels during active LINE chat sessions.
5. **Legacy admin command warning**: Replaced the `null` return for the deprecated global "提醒時間" command in `handleAdminCommand` with an explicit warning response, preventing command leaks.

### 中文版

針對 Code Review 指出的 5 項問題進行了修復：
1. **佇列併發限制**：修改 `enqueueTasks` 改以 100 條為一組分片，並調用 `env.TASK_QUEUE.sendBatch` 大量發送 API，避免併發 `send` 請求超過 Workers 的 50 個併發子請求限制。
2. **防禦性發圖**：將 `pushPhotoIfAny` 以 `try-catch` 包覆，確保即便懷舊照片因網址失效或網路逾時發送失敗，文字與語音的每日問題也能照常送達。
3. **自主功能與每日出題狀態隔離**：長輩點選「點歌」或「聊天」時，若當天每日出題 Session 處於進行中，自動將其轉為婉拒（`DECLINED`）。這能避免她接下來對歌曲的感想或閒聊對話被誤判為題目的回答，引發邏輯衝突。
4. **避免 Telegram 重複通知**：當 `lineReplyToken` 存在時，表示長輩正在 LINE 上跟 Bot 互動，此時跳過發送 Telegram 訊息以絕重複打擾。
5. **防止管理指令洩漏**：全域 `提醒時間` 指令廢棄後，改回傳明確不支援全域設定的警告，而非傳回 `null` 導致 Webhook 路由誤認為普通交談文字轉發給長輩。

### 小朋友版

小乖又做了一些調整，變得更聰明了：
1. **分組發信**：如果小乖要一次寄很多信（排程任務），現在會乖乖分組寄（每組 100 封），這樣才不會被郵局阿伯罵（觸發 Cloudflare 限制）。
2. **照片寄丟也沒關係**：就算照片因為網路不好寄丟了，小乖還是會把好聽的語音和文字題目送給媽媽。
3. **聊天不打架**：如果今天的問題媽媽不想答、直接去點歌或聊天，小乖會乖乖把問題收起來，不把後面的聊天當成是問題的答案。
4. **不重疊吵人**：如果媽媽正在 LINE 上聊天，小乖就不會在 Telegram 震動響起一樣的訊息。
5. **指令警告**：當有人對小乖下了過時的命令，它會說「請找對地方設定喔」，不會把命令傳給媽媽。

## 2026-07-07 — Personalized Music & Chat Buttons

### English

Implemented on-demand "Play Music" (點歌) and "Chat" (聊天) buttons for LINE and Telegram.

Design decision: When the user presses "Play Music", the system picks a random prompt from the `music` category in the database and sends it. We crawled the user's mother's public YouTube channel (`@NancyLovesMusical`) to extract 12 songs reflecting her actual music taste (Teresa Teng, Jody Chiang, Wan Fang, Michelle Pan, Jacky Cheung, etc.), and added a new D1 migration `0008_personalized_music_prompts.sql` to seed these songs.

Design decision: These buttons send the exact texts `"點歌"` and `"聊天"`. These are classified as new `MUSIC` and `CHAT` intents in the state machine, which intercept the messages and bypass session state updates. This preserves the active state of the daily question (if any), ensuring they are not misclassified as answers.

Design decision: The buttons are added to the general `lineQuickReply` and `telegramQuickReply` keyboard list. Additionally, the user can configure a persistent Rich Menu on the LINE Official Account Manager console for a better persistent UI.

Rejected alternative: Hardcoding the song list in the worker code. Using the D1 database is cleaner, supports seeding via migrations, and enables future expansion via admin commands.

Rejected alternative: Marking the daily question session as completed or skipped when she requests a song or chat. It is better to preserve the daily question state so she can still return to it later.

### 中文版

實作了 LINE 與 Telegram 的「點歌」與「聊天」按鈕與互動功能。

設計決策：當長輩點擊「點歌」時，系統會從資料庫中 `music` 類別隨機撈出一首老歌與搜尋連結發送。我們從長輩公開的 YouTube 頻道（`@NancyLovesMusical`）抓取並解析出 12 首反映她實際喜好的經典歌曲（鄧麗君、江蕙、萬芳、潘越雲、張學友等），並新增 D1 遷移檔 `0008_personalized_music_prompts.sql` 將歌單寫入題庫。

設計決策：這兩個按鈕傳送的文字為 `點歌` 與 `聊天`。我們在狀態機中新增了 `MUSIC` 與 `CHAT` 意圖，並在業務邏輯最前端進行攔截，繞過 session 狀態更新。這樣做可以保留進行中的每日出題狀態，不會把點歌或聊天誤判為題目的回答。

設計決策：這些按鈕會附帶在快速回覆選單中發送。此外，照護者可在 LINE 官方帳號管理後台配置常駐底部的「圖文選單 (Rich Menu)」，更利於老人家隨時使用。

排除方案：沒有將歌單寫死在程式碼中。寫在 D1 資料庫中更乾淨，能透過 migration 匯入，且未來也方便透過 admin 指令擴充。

排除方案：沒有在點歌或聊天時，將進行中的每日出題狀態標記為完成或跳過。保留原狀態可以讓她晚點再回來回答今天的題目。

### 小朋友版

小乖現在多了兩個新按鈕：「點歌」和「聊天」。

當媽媽想聽歌時，小乖會從她的 YouTube 歌單裡，隨機挑一首她最喜歡的老歌（像是鄧麗君或江蕙）播給她聽；當她想聊天，小乖會溫暖地跟她打招呼。

最棒的是，就算今天的題目還沒回答，去點歌或聊天也不會把題目弄不見，媽媽隨時想聽歌、隨時想說話都可以！

## 2026-07-07 — Multi-Tenant Onboarding SOP

### English

Documented the multi-user onboarding SOP in `MULTI_TENANT_PLAN.md`.

Design decision: new households are created with `paused = 1` until member
binding and test messages pass. This prevents cron from sending daily questions
while a household is only half configured.

Design decision: the primary caregiver must be added first and must use
Telegram. Caregiver notifications are the high-volume path, so onboarding must
enforce the Mode C cost boundary before the elder is activated.

Design decision: rollback pauses the household instead of deleting rows.
Sessions, chat turns, and API usage need a stable household id for auditing,
support, and cost review.

Rejected alternative: let operations create a household and immediately set
`paused = 0`. That is faster, but it makes mistaken channel ids much more
dangerous because scheduled jobs could run before verification is complete.

### 中文版

已在 `MULTI_TENANT_PLAN.md` 補上多用戶 onboarding SOP。

設計決策：新家庭建立時先設 `paused = 1`，等成員綁定與測試訊息都通過後才啟用。這樣 cron 不會在家庭只設定一半時就開始出題。

設計決策：主要照護者必須第一個加入，且必須使用 Telegram。照護者通知是高頻路徑，所以 onboarding 一開始就要守住 Mode C 的成本邊界。

設計決策：rollback 只暫停 household，不直接刪資料。Sessions、chat turns、api usage 都需要穩定的 household id，方便稽核、客服排錯與費用追蹤。

排除方案：沒有讓營運建立家庭後立刻 `paused = 0`。那雖然比較快，但只要通道 id 填錯，排程任務就可能在驗證完成前送出訊息。

### 小朋友版

新家庭加入小乖時，先把開關關著，等確認家人和長輩都收得到正確訊息，再正式打開。

如果出錯，也先把開關關掉，不急著把資料擦掉。這樣之後還能查清楚哪裡出問題、花了多少訊息錢。

## 2026-07-07 — Scheduled Queue Fan-out

### English

Implemented Mode C TODO 5 scheduled fan-out.

Design decision: `runScheduled()` is now a thin dispatcher. It checks Taipei
time, queries matching households, and sends queue messages for `askToday`,
`selfCheck`, `sendWeeklyDigest`, `remindVipIfUnanswered`, and
`purgeOldChatTurns`. The actual work runs in the Queue consumer so a large
number of households does not compete inside one cron invocation.

Design decision: daily question scheduling uses `households.ask_hour`, not the
old global `config.ask_hour`, whenever the multi-tenant table exists. The old
config value remains only as a single-household fallback for deployments that
have not applied the migration yet.

Rejected alternative: keep `askToday`, `selfCheck`, and weekly digest running
directly from cron while only reminders use Queue. That would leave the highest
growth path in the old single-invocation model and would make Mode C only
partially scalable.

Rejected alternative: enqueue every household and let each consumer check
whether it is paused or scheduled for the current hour. Filtering before
enqueueing is cheaper and avoids unnecessary queue traffic.

### 中文版

完成 Mode C TODO 5 的排程 fan-out。

設計決策：`runScheduled()` 現在只是一個很薄的 dispatcher。它只檢查台北時間、查出符合條件的家庭，然後把 `askToday`、`selfCheck`、`sendWeeklyDigest`、`remindVipIfUnanswered`、`purgeOldChatTurns` 任務丟進 Queue。真正出題、檢查、摘要、提醒都在 Queue consumer 裡跑，避免很多家庭擠在同一次 cron 執行裡。

設計決策：每日出題時間在多租戶 table 存在時改看 `households.ask_hour`，不再看舊的全域 `config.ask_hour`。舊設定只保留給尚未套 migration 的單戶環境當 fallback。

排除方案：沒有讓出題、self-check、週摘要繼續直接從 cron 執行，只把提醒放進 Queue。那會讓最會成長的路徑仍卡在舊的單次執行模型，Mode C 只完成一半。

排除方案：沒有把所有家庭都丟進 Queue，再讓 consumer 自己判斷是否暫停或是否到了出題時間。先篩選再 enqueue 比較省，也避免製造不必要的 queue 流量。

### 小朋友版

以前鬧鐘一響，小乖會自己把所有事情做完。家庭一多，它就可能忙不過來。

現在鬧鐘只負責發工作單：「這幾家現在要出題」、「這幾家要檢查」、「這幾家要摘要」。真正做事的人在後面一張一張工作單處理，所以家庭變多也比較不會塞車。

## 2026-07-07 — Multi-Tenant Flow Routing

### English

Implemented Mode C TODO 4 tenant-aware flow routing.

Design decision: repository reads and writes for `sessions`, `chat_turns`, and
participation stats now take `householdId`, defaulting to household `1` for
backward compatibility. This keeps the existing single-family deployment
working while queue fan-out and identity resolution gradually start passing
real household ids.

Design decision: outbound recipients are resolved through `members` with a
small runtime fallback to existing environment variables. Elders receive
proactive messages on Telegram when configured; LINE push is used only when the
elder has no Telegram target. Caregiver notifications, weekly digests, voice
forwards, and ops alerts are Telegram-only to preserve the Mode C cost boundary.

Rejected alternative: keep sending caregiver notifications to both LINE and
Telegram until admin member management is complete. That would preserve the old
single-family behavior but would violate the commercial architecture: caregiver
pushes are the high-volume path and must not consume LINE quota.

### 中文版

完成 Mode C TODO 4 的多租戶流程改造。

設計決策：`sessions`、`chat_turns`、參與率統計的 repo 讀寫都開始接
`householdId`，預設仍是家庭 `1`。這讓既有單戶部署不會斷，同時也讓後續
Queue fan-out 和身份解析可以逐步傳入真正的家庭 id。

設計決策：推播收件人改由 `members` 表解析，並保留既有環境變數作為 runtime
fallback。長輩的主動訊息有 Telegram 就優先走 Telegram，沒有 Telegram 才用
LINE push。照護者通知、週摘要、語音轉送、Ops 告警只走 Telegram，守住 Mode C
的成本邊界。

排除方案：沒有在 admin 成員管理完成前繼續把照護者通知同時送 LINE 和
Telegram。那雖然比較像舊版單戶行為，但會違反商業架構：照護者推播是高頻路徑，不能消耗 LINE 額度。

### 小朋友版

小乖現在送訊息前會先看「這是哪一家」。每一家都有自己的紀錄，不會把 A 家的聊天放到 B 家。

如果長輩有 Telegram，小乖就先用 Telegram，因為不用多花 LINE 的錢。家人和照護者收到的通知也只用 Telegram，這樣訊息不會亂送，也比較省錢。

## 2026-07-07 — Multi-Tenant Base Migration

### English

Added migration `0007_multi_tenant_base.sql` for Mode C TODO 2. It creates
`households`, `members`, and `api_usage`, then adds `household_id` to
`sessions` and `chat_turns`.

Design decision: the migration inserts household `id = 1` as a generic default
household. Existing single-family rows receive `household_id = 1`, so old
sessions and short-term chat context stay readable while TODO 3/4 move identity
resolution and repository queries to real tenant-aware code.

Design decision: `sessions` changes from a global unique `date` index to
`UNIQUE(household_id, date)`. Multi-tenant scheduling needs each household to
have its own daily session; keeping the old global index would make the second
household fail on the same date.

Rejected alternative: seed `members` from current environment variables inside
the migration. That would make private LINE / Telegram identifiers part of the
schema history. The later `userResolver.ts` phase will keep environment
variables as runtime fallback and write real members through admin flows.

Implementation note: `sessions.household_id` and `chat_turns.household_id` use
`NOT NULL DEFAULT 1` without an inline `REFERENCES` clause because SQLite/D1
cannot safely add a referenced column with a non-null default to an existing
table. Referential enforcement can be tightened later by rebuilding those
tables once all code paths write tenant ids explicitly.

### 中文版

新增 migration `0007_multi_tenant_base.sql`，實作 Mode C TODO 2。它建立
`households`、`members`、`api_usage`，並替 `sessions` 與 `chat_turns` 加上
`household_id`。

設計決策：migration 會建立 `id = 1` 的通用預設家庭。既有單戶資料會先歸到
`household_id = 1`，所以舊 session 和短期聊天上下文在 TODO 3/4 尚未完成前仍能讀取。

設計決策：`sessions` 從全域唯一 `date` 改成 `UNIQUE(household_id, date)`。多租戶排程需要每一戶每天都有自己的 session；如果保留舊全域索引，第二戶在同一天建立 session 會失敗。

排除方案：沒有在 migration 內從環境變數建立 `members`。那會把私人 LINE / Telegram 識別碼寫進 schema history。後續 `userResolver.ts` 階段會把環境變數當 runtime fallback，真正成員資料則透過 admin 流程寫入。

實作備註：`sessions.household_id` 和 `chat_turns.household_id` 使用
`NOT NULL DEFAULT 1`，但沒有在 `ALTER TABLE` 時加 inline `REFERENCES`。原因是 SQLite/D1 對「在既有資料表新增帶非 NULL default 的外鍵欄位」有限制。等所有程式碼都明確寫入 tenant id 後，可以用重建資料表的方式補強外鍵約束。

### 小朋友版

小乖以前像只有一個家在用。現在我們先幫它做「很多家庭都能住進來」的房間號碼。

舊資料先全部放到 1 號家庭，這樣舊紀錄不會不見。以後每個家庭都會有自己的號碼，所以 A 家今天回答問題，不會跟 B 家今天回答問題打架。

## 2026-07-07 — VIP Reminder Exception

### English

The multi-tenant plan now uses a tiered anti-nagging rule instead of removing
reminders for every household.

Default behavior: standard households do not receive the 19:00 unanswered
reminder. This keeps LINE push cost predictable and avoids turning reminders
into a trust-eroding product default.

VIP exception: households with `reminder_enabled = 1` may keep a 19:00 reminder.
The plan stores `reminder_hour` and `billing_tier` on `households`, not in the
global `config` table, because reminders are now a tenant-level commercial and
care decision.

Design decision: reminder scheduling must fan out only for households that have
explicitly opted into reminders. The old global `config.remind_hour` path must
be removed so a legacy setting cannot accidentally remind every household.

Rejected alternative: keep one global reminder schedule and skip households at
send time. That still creates unnecessary queue work and preserves a dangerous
global switch. Filtering eligible VIP households before enqueueing is cheaper
and safer.

Implementation note: `runScheduled()` no longer reads `config.remind_hour`.
Every top-of-hour tick asks D1 for households with `reminder_enabled = 1`,
`paused = 0`, and a matching `reminder_hour`, then enqueues
`{ action: "remindVipIfUnanswered", householdId }` into `TASK_QUEUE`.

### 中文版

多租戶方案現在改成「分級不嘮叨」，不是把所有家庭的提醒都移除。

預設行為：一般家庭不會收到 19:00 未回答提醒。這樣可以控制 LINE push 成本，也避免把催促變成產品預設，傷害長輩對小乖的信任。

VIP 例外：`reminder_enabled = 1` 的家庭可以保留 19:00 提醒。方案把 `reminder_hour` 和 `billing_tier` 放在 `households`，不再放在全域 `config`，因為提醒現在是每個家庭自己的商業方案與照護需求決策。

設計決策：排程只應該替明確開啟提醒的家庭建立任務。舊的全域 `config.remind_hour` 路徑必須移除，避免某個舊設定意外讓所有家庭都被提醒。

排除方案：沒有保留一個全域提醒排程、等到送出時才略過一般家庭。那樣仍會產生不必要的 queue 工作，也保留一個危險的全域開關。先篩出 VIP 家庭再 enqueue 比較便宜，也比較安全。

實作備註：`runScheduled()` 不再讀取 `config.remind_hour`。每個整點 tick 會向 D1 查詢 `reminder_enabled = 1`、`paused = 0` 且 `reminder_hour` 符合目前時間的家庭，然後把 `{ action: "remindVipIfUnanswered", householdId }` 放進 `TASK_QUEUE`。

### 小朋友版

小乖平常不會一直催大家，因為一直催會讓人煩，也會多花傳訊息的錢。

但是有些家庭付了比較多錢，或真的需要更用力照顧，就可以開一個特別開關。只有這些家庭晚上才會再被提醒一次，其他家庭不會被一起打擾。

## 2026-07-07 — Webhook Identity Resolver

### English

Webhook routing now resolves sender identity through `members` before falling
back to legacy environment variables.

Design decision: `resolveIdentity()` is the routing boundary for LINE and
Telegram webhooks. It looks up `members.line_user_id` or
`members.telegram_chat_id`, returning the `householdId`, role, label, admin
flag, and source. If no DB member exists, it falls back only to the default
household (`1`) using `MOM_*`, `SON_*`, and `FAMILY_*` environment variables.

This keeps onboarding compatible with the original single-family deployment,
while making new households database-managed instead of secret-managed.

Admin commands now accept the resolved household scope. Status, resend,
skip, pause/resume, ask-hour changes, and participation exports operate on the
sender's household instead of the global default. The old env whitelist remains
a fallback for household `1`.

Rejected alternative: keep checking `isMomSender()` and
`familyMailboxSenderLabel()` directly in each webhook. That duplicates identity
logic, preserves global secrets as the primary router, and makes cross-family
isolation depend on every route remembering to pass `householdId`.

### 中文版

Webhook 現在先查 `members` 表來判斷發訊者是誰，再退回舊的環境變數。

設計決策：`resolveIdentity()` 是 LINE / Telegram webhook 的身份分流邊界。它會用 `line_user_id` 或 `telegram_chat_id` 找成員，回傳家庭編號、角色、稱呼、是否可管理，以及來源。如果 DB 找不到，才用 `MOM_*`、`SON_*`、`FAMILY_*` 回退到 1 號預設家庭。

這樣舊的單戶部署不會斷，但新家庭的身份會放在資料庫，不再靠 secrets 管理。

Admin 指令也改吃解析後的家庭範圍。「狀態」「立即出題」「跳過今天」「暫停 / 恢復」「出題時間」「最近7天 / 30天」「週摘要匯出」都只作用在發訊者所屬家庭。舊環境變數白名單只保留給 1 號家庭 fallback。

排除方案：沒有繼續在每個 webhook 裡直接呼叫 `isMomSender()` 或 `familyMailboxSenderLabel()`。那會把身份規則分散在多個入口，讓全域 secrets 繼續當主要 router，也容易忘記傳 `householdId` 造成串戶。

### 小朋友版

以前小乖只認得「媽媽」和「兒子」兩個固定名字。

現在它會先查名冊：這個人是哪一家、是阿嬤還是家人、能不能改設定。查不到名冊時，才用以前那本舊小抄，所以舊家庭還能照常用。

## 2026-07-07 — Voice Cost Routing

### English

Generated 小乖 voice is now delivered to Telegram as voice, not only as text.
This is the accessibility path for Mom when she uses Telegram: she can listen to
the same spoken bot reply that LINE users already receive.

Cost rule: generated 小乖 voice does not incur double TTS generation cost just
because both LINE and Telegram accounts are configured.

Observed implementation:

- `pushToMom()` calls `synthesizeToR2(env, text)` once per outgoing bot message.
- `synthesizeToR2()` calls Gemini TTS once, stores one WAV object under
  `tts/` in R2, and returns a single public URL.
- LINE receives that same generated voice URL through `replyTextWithAudio()` or
  `pushTextWithAudio()`.
- Telegram receives the text version through `telegramSend()` and the same
  generated voice URL through `telegramSendVoice()`.
- Mom's incoming voice is also not regenerated per channel: `forwardVoiceToSon()`
  fetches the original voice once, stores one R2 object under `voice/`, then
  sends the same public URL to the son's LINE and Telegram destinations.

Failure behavior:

- If Gemini TTS or R2 voice storage fails, `pushToMom()` still sends the text
  message. Voice is an accessibility enhancement, not a hard dependency for the
  daily care flow.
- If Telegram voice delivery fails after text delivery succeeds, Mom still sees
  the text in Telegram and LINE delivery is unaffected because the channel sends
  run independently in `Promise.all()`.

Cost conclusion: one bot reply can create at most one Gemini TTS charge in the
current code path. Dual LINE/Telegram delivery can still add normal messaging,
Telegram `sendVoice`, R2 storage, and R2 read/egress usage, but it does not
double the Gemini TTS generation cost because both channels reuse the same
`SynthesizedVoice.url`.

Verification: `test/domain/dailyFlow.test.ts` asserts that a successful TTS
reply calls Telegram `sendVoice()` with the same generated R2 URL and rounded
duration that LINE receives.

Rejected alternative: synthesize separately per destination. That might allow
channel-specific formats, but it would create avoidable duplicate TTS cost and
more failure paths. The current single-R2-object fan-out is cheaper and simpler.

### 中文版

現在生成的「小乖」語音也會傳送到 Telegram，不再只傳送文字。這是為媽媽使用 Telegram 時設計的無障礙路徑：她可以聽到與 LINE 使用者相同的機器人語音回覆。

費用規則：生成小乖語音不會因為同時設定了 LINE 與 Telegram 帳號而產生雙倍的 TTS 生成費用。

實作細節：
- `pushToMom()` 每次傳送機器人訊息時，只會呼叫一次 `synthesizeToR2(env, text)`。
- `synthesizeToR2()` 只呼叫一次 Gemini TTS，在 R2 的 `tts/` 底下存放一個 WAV 物件，並回傳單一公開 URL。
- LINE 透過 `replyTextWithAudio()` 或 `pushTextWithAudio()` 接收該同一個產生的語音 URL。
- Telegram 透過 `telegramSend()` 接收文字版本，並透過 `telegramSendVoice()` 接收相同的語音 URL。
- 媽媽傳入的語音也不會因通道而重複生成：`forwardVoiceToSon()` 只獲取一次原始語音並存放在 R2 的 `voice/` 底下，然後將同一個公開 URL 傳送到兒子的 LINE 和 Telegram 目的地。

失敗行為：
- 若 Gemini TTS 或 R2 語音儲存失敗，`pushToMom()` 仍會傳送文字訊息。語音是無障礙的加強功能，並非每日關懷流程的硬性依賴。
- 若 Telegram 語音傳送在文字傳送成功後失敗，媽媽仍能在 Telegram 看到文字，且 LINE 的傳送不受影響，因為兩個通道的傳送是在 `Promise.all()` 中獨立執行的。

費用結論：在目前的程式碼路徑中，一次機器人回覆最多只會產生一次 Gemini TTS 費用。LINE/Telegram 的雙通道遞送仍會增加一般的訊息傳送、Telegram `sendVoice`、R2 儲存以及 R2 讀取/流量費用，但由於兩個通道都重用了相同的 `SynthesizedVoice.url`，因此不會使 Gemini TTS 生成費用翻倍。

驗證：`test/domain/dailyFlow.test.ts` 斷言成功的 TTS 回覆會使用與 LINE 相同的產生的 R2 URL 與四捨五入後的秒數來呼叫 Telegram `sendVoice()`。

排除方案：為每個目的地分別進行語音合成。那樣做雖然能允許通道特定的格式，但會產生可避免的重複 TTS 費用，並增加更多失敗路徑。目前單一 R2 物件的分發方式更便宜且更簡單。

### 小朋友版

小乖現在在 Telegram 上也會對媽媽說話囉，不只是傳文字。這樣媽媽用 Telegram 的時候，就可以用聽的，眼睛比較不會累。

而且小乖很聰明，它只會請語音小幫手把話唸一次，做成一個聲音檔案存在雲端櫃子裡，然後再把這個檔案同時丟給 LINE 和 Telegram。這樣我們就不用付兩次唸書的錢！

如果語音小幫手累了或櫃子壞掉，小乖還是會把字傳過去，不會因為沒有聲音就不理人。如果 Telegram 聲音傳不過去，LINE 那邊還是會好好的，媽媽也還是看得到字。

## 2026-07-07 — Telegram Mailbox Voice Relay

### English

Son-to-Mom mailbox voice now supports Telegram voice messages. The Worker
downloads Telegram `file_id`, stores the `.ogg` in R2, then sends it to Mom via
Telegram `sendVoice`.

User-visible behavior:

- A family member on the Telegram allowlist can send the bot a voice message for
  Mom.
- The bot stores the original Telegram Ogg/Opus voice file in R2 and sends Mom a
  short text notice plus the Telegram voice message.
- LINE is not asked to play the Telegram `.ogg` file. Mom receives the actual
  voice on Telegram, while LINE remains on the safe text/TTS path.

Design decision: Telegram-origin voice is not pushed to LINE audio. Telegram
voice files are Ogg/Opus, while the LINE audio playback path was verified with
LINE audio/TTS assets. The safe behavior is to deliver the original voice on the
channel that natively supports it and keep LINE as a text notice path.

Failure behavior:

- If Telegram file download fails, the sender receives an ops alert and no
  partial voice delivery is attempted.
- If R2 is missing or the write fails, the voice is not sent because Telegram
  `sendVoice()` needs a public URL for this Worker path.
- If Telegram `sendVoice()` fails after storage, an ops alert is sent so the
  family knows the message did not reach Mom.

Verification: `test/domain/familyMailbox.test.ts` covers the Telegram voice path
and asserts that the bot does not call LINE audio delivery for Telegram `.ogg`
files.

Rejected alternative: transcode Ogg into an LINE-friendly audio format inside
the Worker. That would add CPU, dependencies, and failure modes to a path whose
main value is preserving the original family voice.

### 中文版

兒子傳給媽媽的信箱語音現在支援 Telegram 語音訊息。Worker 會下載 Telegram `file_id`，將 `.ogg` 檔案存入 R2，接著透過 Telegram `sendVoice` 發送給媽媽。

使用者可見行為：
- 位於 Telegram 允許名單的家族成員可以傳送語音訊息給小乖，小乖會幫忙轉發給媽媽。
- 機器人會將原始 Telegram Ogg/Opus 語音檔案存放在 R2，並傳送給媽媽一則簡短文字通知，再加上該 Telegram 語音訊息。
- LINE 不會被要求播放 Telegram `.ogg` 檔案。媽媽會在 Telegram 上收到實際的語音，而 LINE 則維持在安全的文字/TTS 路徑。

設計決策：來自 Telegram 的語音不推送到 LINE 的音訊。Telegram 的語音檔案為 Ogg/Opus 格式，而 LINE 的音訊播放路徑是用 LINE 音訊/TTS 素材驗證過的。最安全的做法是在原生支援該格式的通道上遞送原始語音，並讓 LINE 維持在文字通知路徑。

失敗行為：
- 若 Telegram 檔案下載失敗，傳送者會收到營運警報，且不會嘗試進行部分的語音遞送。
- 若 R2 缺失或寫入失敗，語音便不會被傳送，因為此 Worker 路徑的 Telegram `sendVoice()` 需要公開的 URL。
- 若在儲存後 Telegram `sendVoice()` 失敗，則會發送營運警報，以便家人知道訊息沒有到達媽媽那裡。

驗證：`test/domain/familyMailbox.test.ts` 覆蓋了 Telegram 語音路徑，並斷言機器人不會對 Telegram `.ogg` 檔案呼叫 LINE 音訊遞送。

排除方案：沒有在 Worker 內將 Ogg 轉檔為 LINE 友善的音訊格式。那會在此路徑增加 CPU 負擔、依賴項目與失敗模式，而此路徑的主要價值在於保留原本家人的聲音。

### 小朋友版

現在家人也可以用 Telegram 傳語音訊息給媽媽了！小乖會把這段語音檔案好好地收在雲端小箱子（R2）裡，然後在 Telegram 上播給媽媽聽。

因為 Telegram 的語音格式跟 LINE 不太一樣，所以為了不讓系統壞掉，小乖不會把 Telegram 的語音拿去 LINE 播，而是只在 LINE 發文字通知，並在 Telegram 上播真正的聲音。

如果傳送過程中有任何地方壞掉（例如檔案下載失敗、或者雲端小箱子塞不進去），小乖會馬上跟家人報告，這樣大家就知道媽媽沒有收到這段話。

## 2026-07-07 — Place and Teaching Prompt Expansion

### English

Added migration `0006_place_and_teaching_prompts.sql` with 14 new prompts:
8 Qinhuangdao / old-home reminiscence prompts and 6 retired-English-teacher
prompts.

Design decision: this is a D1 migration, not an edit to the original seed file,
because production prompt changes need an auditable history. The prompt wording
uses open invitations like "說說看" and "想到什麼" instead of memory-test wording
like "妳記不記得", preserving the product rule that 小乖 is a companion, not
a cognitive assessment.

Rejected alternative: add structured tags or a new category table for prompt
subtopics. That would be overbuilt for this task; the current picker only needs
active prompt rows and the human-facing distinction is already clear from
`category` plus the prompt text.

The migration explicitly writes `active = 1` for each inserted row even though
the schema already defaults to active. That keeps the production intent obvious
in the migration itself and prevents future schema/default drift from silently
parking these prompts outside the picker.

### 中文版

新增 D1 migration `0006_place_and_teaching_prompts.sql`，加入 14 則新的聊天提示：
8 則跟老家回憶有關，6 則跟退休英文老師身分有關。

設計決策：這次用 D1 migration，而不是直接改原本的 seed 檔，因為正式環境的提示內容變更需要留下可追蹤的歷史紀錄。提示文字刻意使用「說說看」、「想到什麼」這類開放式邀請，而不是「妳記不記得」這類像在考記憶力的句子，維持小乖的產品規則：它是陪伴，不是認知測驗。

排除方案：沒有新增結構化 tag 或新的提示子分類資料表。對這次任務來說那樣太重，因為目前挑選器只需要可用的 prompt rows；使用者能看到的差異也已經可以從 `category` 和提示文字判斷。

migration 雖然可以依賴 schema 預設值，但仍明確寫入 `active = 1`。這樣正式意圖會直接留在 migration 裡，也避免未來 schema 或預設值變動時，這些提示意外沒有被挑選器使用。

### 小朋友版

小乖多了 14 張新的聊天小卡片。有些卡片會陪媽媽聊老家，有些會陪她聊以前當英文老師的事情。

我們沒有直接改舊盒子裡的卡片，而是另外放一疊有日期的新卡片，這樣以後大家都知道是哪一天加進去的。卡片上的話也不像考試題目，而是像溫柔地問：「想不想說說看？」

## 2026-07-07 — Scheduled Dispatch Alert

### English

The Worker `scheduled` entrypoint now sends an ops alert if `runScheduled()`
throws before a specific scheduled task can handle its own failure.

Design decision: task-level failures should still be handled near the task, but
the outer dispatcher is the last line of defense for broken D1 bindings,
unexpected config reads, or import/runtime failures. A log-only catch is too easy
to miss for a care workflow that depends on daily cron reliability.

Rejected alternative: keep only `safeLog({ type: "scheduled_dispatch_failed" })`.
That is useful for debugging, but it does not satisfy the project fail-loudly
rule because nobody is actively notified.

### 中文版

Worker 的 `scheduled` 入口現在會在 `runScheduled()` 發生未被任務本身處理的錯誤時，送出營運警報。

設計決策：單一排程任務自己的錯誤仍然應該盡量在任務附近處理，但最外層 dispatcher 是最後一道防線，可以抓到 D1 binding 壞掉、設定讀取異常、import 或 runtime 失敗等問題。對每天照護流程來說，只寫 log 太容易被忽略。

排除方案：沒有只保留 `safeLog({ type: "scheduled_dispatch_failed" })`。它對除錯有用，但沒有人會主動收到通知，不符合專案「fail loudly」的規則。

### 小朋友版

小乖每天都要按時做事。現在如果它在開始做事前就跌倒了，會馬上舉手通知家人，不只是偷偷把錯誤寫在本子裡。

## 2026-07-07 — Weekly Digest Markdown Export

### English

Admin command `週摘要匯出` returns a Markdown weekly summary suitable for
manual storage in external care notes (Markdown export).

Design decision: the export includes only participation metadata:
answered days, declined count, and average voice duration. It deliberately does
not include chat text, voice transcripts, prompts, or inference about cognition.
This preserves qualitative-observation value while keeping long-term
notes free of raw sensitive conversation content.

Rejected alternative: write directly into the external vault from the Worker.
That would couple this deployed LINE/Telegram bot to a private local storage
layout and require filesystem or repo credentials that do not belong in the
Worker runtime.

### 中文版

管理員指令 `週摘要匯出` 會回傳一份 Markdown 格式的每週摘要，方便手動存進外部照護紀錄。

設計決策：匯出內容只包含參與狀態的 metadata，例如有回應的天數、婉拒次數、平均語音長度。它刻意不包含聊天文字、語音逐字稿、提示內容，也不推論認知狀態。這樣可以保留質性觀察價值，同時避免長期筆記存放原始敏感對話內容。

排除方案：沒有讓 Worker 直接寫入外部 vault。那會把已部署的 LINE/Telegram bot 綁死到私人本機儲存結構，也會需要 Worker runtime 不該持有的 filesystem 或 repo credentials。

### 小朋友版

小乖可以做一張每週小報告，告訴家人這週媽媽有幾天有聊天、幾次不想聊、語音大概多長。

這張報告不會把媽媽說過的完整悄悄話存起來，只記下很基本的陪伴紀錄，保護隱私。

## 2026-07-07 — Family Mailbox Member Allowlist

### English

Family mailbox access now supports additional relatives through optional
comma-separated env vars:

- `FAMILY_LINE_USER_IDS`
- `FAMILY_TELEGRAM_CHAT_IDS`

The son remains implicitly allowed through `SON_LINE_USER_ID` and
`SON_TELEGRAM_CHAT_ID`. Extra relatives can only send mailbox messages to Mom;
they do not receive admin-command permissions. The message shown to Mom uses
`兒子傳話` for the son and `家人傳話` for everyone else.

Rejected alternative: reuse `ADMIN_*` allowlists for relatives. That would be
too broad because admin commands can pause or trigger the daily flow, while the
family mailbox should only forward warm messages to Mom.

### 中文版

家人信箱現在支援透過 optional comma-separated env vars 加入更多親戚：

- `FAMILY_LINE_USER_IDS`
- `FAMILY_TELEGRAM_CHAT_IDS`

兒子仍然會透過 `SON_LINE_USER_ID` 和 `SON_TELEGRAM_CHAT_ID` 自動被允許。額外加入的親戚只能傳家人信箱訊息給媽媽，不能使用管理員指令。媽媽看到的訊息會依來源顯示：兒子是 `兒子傳話`，其他家人是 `家人傳話`。

排除方案：沒有重用 `ADMIN_*` allowlists 給親戚。那個權限太大，因為管理員指令可以暫停或觸發每日流程；家人信箱只應該負責把溫暖訊息轉給媽媽。

### 小朋友版

以前主要是兒子可以請小乖幫忙傳話。現在也可以把其他家人加進名單，讓他們傳溫暖的話給媽媽。

但是其他家人只可以傳話，不能按小乖的管理按鈕，這樣比較安全。

## 2026-07-07 — Scheduled Hour Fallback

### English

`runScheduled()` now validates `ask_hour` from D1 config. Only integer values
from 0 through 23 are accepted; invalid or missing values fall back to the
built-in default, 10:00 for asking. Reminder hours no longer live in global
config; they belong to each household.

Design decision: admin commands already validate hour values, but production D1
config can still be changed manually. Falling back to defaults is safer than
letting `Number("bad")` become `NaN` and silently skip the daily flow.

Rejected alternative: send an ops alert on every invalid scheduled tick. That
would produce repeated noise every 10 minutes. A future one-shot config audit can
alert without spamming, but the scheduler itself should keep the service moving.

### 中文版

`runScheduled()` 現在會驗證 D1 config 裡的 `ask_hour`。只有 0 到 23 的整數會被接受；如果值不合法或缺失，就會退回內建預設值：10:00 詢問。提醒時間不再放在全域 config，而是屬於每一個家庭。

設計決策：管理員指令已經會驗證小時數，但正式環境的 D1 config 仍可能被手動修改。退回預設值比讓 `Number("bad")` 變成 `NaN`、然後每日流程安靜地被跳過更安全。

排除方案：沒有在每次排程 tick 發現 invalid config 時都送營運警報。那會每 10 分鐘製造一次噪音。未來可以做一次性的設定稽核來提醒，但 scheduler 本身應該先讓服務繼續運作。

### 小朋友版

小乖每天有固定時間要問候和提醒。現在如果時間設定被寫壞了，它會自己先用安全的預設時間，不會因為看不懂時間就整天不工作。

## 2026-07-07 — Telegram Bot Setup

### English

BotFather bot: `<your-telegram-bot>`.

Runtime design stays the same as `PLAN.md`: Telegram is a second channel for the
same 小乖 Worker. Incoming messages enter `POST /webhook/telegram`, protected by
`X-Telegram-Bot-Api-Secret-Token`, then reuse the same daily-flow, admin-command,
voice-forwarding, Gemini, and ops-alert paths as LINE.

Secrets are intentionally not stored in git:

- `TELEGRAM_BOT_TOKEN`
- `TELEGRAM_WEBHOOK_SECRET`
- `SON_TELEGRAM_CHAT_ID`
- `MOM_TELEGRAM_CHAT_ID`
- `ADMIN_TELEGRAM_CHAT_IDS`

Setup uses `npm run telegram:setup`, which reads `TELEGRAM_BOT_TOKEN` and
`TELEGRAM_WEBHOOK_SECRET` from the process environment and calls Telegram
`setWebhook` for `https://<your-worker>.workers.dev/webhook/telegram`.

Rejected alternative: hard-coding the token or webhook secret in `wrangler.toml`.
That would make local setup faster once, but it would violate the project privacy
rule and make token rotation harder after accidental exposure.

Production verification on 2026-07-07:

- Telegram `getWebhookInfo.url` points to
  `https://<your-worker>.workers.dev/webhook/telegram`.
- `pending_update_count` returned to `0` after setup.
- A real message from chat id `7787718518` reached the Worker, produced
  `telegram_message_received`, called Gemini, and completed `free_chat_replied`.

### 中文版

BotFather bot 是 `<your-telegram-bot>`。

Runtime 設計維持和 `PLAN.md` 一樣：Telegram 是同一個小乖 Worker 的第二個通道。進來的訊息會走 `POST /webhook/telegram`，並用 `X-Telegram-Bot-Api-Secret-Token` 保護，接著重用和 LINE 相同的每日流程、管理員指令、語音轉傳、Gemini、營運警報路徑。

Secrets 刻意不存進 git：

- `TELEGRAM_BOT_TOKEN`
- `TELEGRAM_WEBHOOK_SECRET`
- `SON_TELEGRAM_CHAT_ID`
- `MOM_TELEGRAM_CHAT_ID`
- `ADMIN_TELEGRAM_CHAT_IDS`

設定使用 `npm run telegram:setup`。它會從 process environment 讀取 `TELEGRAM_BOT_TOKEN` 和 `TELEGRAM_WEBHOOK_SECRET`，並呼叫 Telegram `setWebhook`，設定到 `https://<your-worker>.workers.dev/webhook/telegram`。

排除方案：沒有把 token 或 webhook secret 寫死在 `wrangler.toml`。那樣雖然第一次本機設定比較快，但會違反專案隱私規則，也會讓意外外洩後的 token rotation 更麻煩。

2026-07-07 的正式環境驗證：

- Telegram `getWebhookInfo.url` 指向
  `https://<your-worker>.workers.dev/webhook/telegram`。
- setup 後 `pending_update_count` 回到 `0`。
- 一則來自 chat id `7787718518` 的真實訊息進到 Worker，產生
  `telegram_message_received`，呼叫 Gemini，並完成 `free_chat_replied`。

### 小朋友版

小乖現在不只可以用 LINE，也可以用 Telegram。Telegram 傳進來的訊息會走同一套小乖大腦，所以每天問候、家人傳話、語音和警報都不用另外做一套。

重要鑰匙沒有放在程式碼裡，因為鑰匙如果被別人看到，就要很麻煩地換鎖。正式環境已經測過，Telegram 訊息真的可以送到小乖並得到回覆。

## 2026-07-07 — Telegram Quick Replies Alignment (Telegram 快速回覆對齊)

### English

Aligned Telegram's quick reply keyboard behavior with LINE by allowing `sendVoice` to accept the `quickReply` payload and dynamically attaching it to the last message in the sequence (the voice message).

- **Design decision**: Telegram's `/sendMessage` and `/sendVoice` are sent sequentially when both text and voice are delivered. Since Telegram's voice message was sent without `reply_markup` (keyboard), it would overwrite/hide the keyboard sent on the text message. Allowing `sendVoice` to carry `reply_markup` and attaching the keyboard to the voice message (or text if voice is absent) ensures the buttons are stably displayed at the bottom of the conversation.
- **Design decision**: Retained the same 5 actions (`婉拒`, `跳過`, `點歌`, `聊天`, `聽經`) in the Telegram keyboard layout.

### 中文版

對齊了 Telegram 與 LINE 的快速回覆按鈕行為，允許 `sendVoice` 傳送 `quickReply` 酬載，並動態將按鈕掛在訊息鏈的最後一則（語音訊息）上。

- **設計決策**：在 Telegram 中同時發送文字與語音訊息時，如果語音訊息沒有帶有 `reply_markup`（鍵盤設定），它會覆蓋或隱藏之前文字訊息所帶的鍵盤。藉由讓 `sendVoice` 也能攜帶鍵盤，並在有語音時將按鈕掛在語音上（無語音時掛在文字上），可以確保按鈕穩定地呈現在聊天視窗最底部。
- **設計決策**：Telegram 鍵盤的配置與 LINE 保持一致，提供相同的 5 個按鈕（`婉拒`、`跳過`、`點歌`、`聊天`、`聽經`）。

### 小朋友版

我們幫 Telegram 的按鈕做了一個修理！原本小乖在 Telegram 傳完文字和語音時，後面的語音會把前面文字帶有的按鈕蓋住，讓媽媽看不到。現在我們讓最後的語音訊息也跟著帶按鈕，這樣媽媽就可以在 Telegram 聊天視窗底部，隨時看到「點歌」、「聊天」、「聽經」等按鈕，用起來就跟 LINE 一模一樣了！
