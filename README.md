<!--
檔案用途：說明 field-of-blooms-v2 的產品邊界、本機啟動方式與部署所需設定。
所在層：repository root；提供家人、維護者與 Agent 的快速入門。
主要關聯：AGENTS.md、wrangler.toml.example、TECHNICAL.md 與 docs/AGENT_MAP.md。
-->

# field-of-blooms-v2 (小花田) 🌼

高齡長輩的語音優先每日主動輸出與陪伴機器人——長輩透過 **LINE OA** 用語音或按鈕互動，遠端家人聽見原聲與逐字稿。**刻意設計為「不是認知測驗、永遠不做認知評分、不糾錯、婉拒是一等公民」。**

A voice-first daily active-output and companionship AI bot for non-typing seniors on **LINE**, built on Cloudflare Workers + D1 + R2 + Queues + Cron. **Explicit Non-goals: not a cognitive test, never scores cognition, never corrects answers, and treats declining to answer as a first-class action.**

## 狀態與品質門禁 / Status & Quality Posture

- **Production 架構**：Multi-tenant Cloudflare Workers（Hono 4 + TypeScript 5.7）+ Durable Objects（`VoiceCallRoom` 即時語音通話）+ D1 + R2 + Cloudflare Queues + Cron。Plan 1 Phase 1–3 曾將全倉瘦身至 101 檔 / 16,446 行（`src/` 4,237 行）；加入每日大廳散步關心（#13）、即時雙向語音通話（#14）與經典電話鈴聲（#15）後，目前為 **109 檔 / 19,240 文字行**（不含 `assets/richmenu-default.png`；`src/` 37 檔 / 6,194 行）。
- **測試與評測覆蓋**：**28 個測試檔 / 279 項 Vitest 單元測試**（直接以 `node:sqlite` 執行真實 `migrations/*.sql` 驗證），搭配 **27 題兩層式零飄移 LLM Eval Harness**（`npm run eval:dry` 離線硬閘門 + 跨模型 LLM-as-a-Judge）。
- **自動化 CI/CD 與審查閘門**：GitHub Actions 自動執行格式檢查、TypeScript 型別檢查、單元測試與離線 Eval；Prompt／經文／安全規則／模型異動 PR 自動觸發實機 Eval 並推送 LINE／Telegram 私訊報告（Worker 端已移除暫停中的 Telegram 通道，僅保留 Eval 通知）。根目錄新增輕量 [`reviewlatch.json`](reviewlatch.json) 鎖定 `test` check（單人維護者＋AI 模式：`kind: "approval"`、`minimum: 0`、無未解討論串與無 downstream dependents）；詳細合併程序見 [`TECHNICAL.md`](TECHNICAL.md)。
- 階段進度見 **[PROGRESS.md](PROGRESS.md)**；架構決策、排除方案與程式導航見 **[TECHNICAL.md](TECHNICAL.md)** 與 **[docs/AGENT_MAP.md](docs/AGENT_MAP.md)**。

## 系統架構 / System Architecture

```text
LINE webhook ─> 身分解析 (D1 multi-tenant) ─> 管理指令／意圖分類 ─> 每日流程或家人信箱
                                                                  │
                                                                  ├─> LINE／TTS 語音回覆
                                                                  ├─> Gemini（聊天、STT、TTS、經文解讀、排程關心）
                                                                  └─> D1 metadata（不存回答原文）、R2 語音檔 (UUID)

Realtime Voice Call (/call, /call/ws)
  ├─> /call 客廳平板 PWA（高對比大字體、經典電話雙音連續鈴聲、Wake Lock、16kHz 錄音 / 24kHz 播放、Barge-in）
  └─> VoiceCallRoom Durable Object（按 householdId 分房）
        ├─> 待機：WebSocket Hibernation API ($0 記憶體駐留)，接收排程「散步關心」或 LINE「打電話」響鈴
        └─> 通話：雙向橋接 Gemini Multimodal Live API (BidiGenerateContent, Leda 原生語音)
              ├─> TTFA 首字音訊延遲遙測（不記原文）＋ 20 分鐘／2.5 分鐘靜音／60 秒斷線三重保護
              └─> 即時轉錄偵測紅旗詞私訊照護者，並寫回 D1 chat_turns 7 天短期記憶

Cron (*/10 * * * *) ─> 依每戶設定分流 dispatcher ─> Cloudflare Queue (100 筆分片)
                                                         └─> 據點提醒／4 向日間關心輪替 (含散步響鈴)／週摘要／記憶清理
```

## 核心產品與工程亮點 / Product & Engineering Highlights

1. **產品設計與照護安全（Product Design & Care Safety）**
   - **語音優先零壓力互動**：針對極少打字的高齡長輩設計，任何訊息型態（語音／文字／貼圖／照片）皆視為有效互動；「今天不想回答」「換一題」為一等公民按鈕，不施壓、不責備。
   - **紅旗求救與隱私隔離**：內建 `detectElderDistressSignal`（跌倒、胸痛、喘不過氣等關鍵訊號即時私訊照護者）；系統告警、每週摘要與語音備份嚴格隔離於照護者私訊，絕不貼進長輩群組；R2 語音 key 全數加入 `crypto.randomUUID()` 防枚舉並設 90 天生命週期。
2. **從 20.4s 串行瓶頸演進至即時雙向語音通話（Data-Driven Spike → Realtime Voice Call）**
   - 早期曾於 production 實測客廳音箱三段串行管線（STT→LLM→TTS，`n=10`）：端對端延遲 **P50=20.4s / P95=23.7s**（TTS 10.5s ＞ Chat 7.2s ＞ STT 2.5s，TTS timeout 1/10），因此果斷擱置並清理串行 spike 程式碼（見 #9）。
   - 現已以 **`VoiceCallRoom` Durable Object（WebSocket Hibernation 待機，$0 記憶體駐留）+ Gemini Multimodal Live API（`BidiGenerateContent`, `Leda` 原生語音）** 取代串行瓶頸（#14），搭配客廳平板 `/call` 響鈴 PWA（免境外來電 7 秒防詐警示與通話費）：支援 16kHz 收音 / 24kHz 排程播放、插話 **Barge-in（`interrupted`）** 立即清佇列、TTFA 延遲遙測、紅旗詞即時私訊照護者、**20 分鐘硬上限＋2 分 30 秒真實無人說話靜音逾時＋60 秒傳輸層無封包逾時**（搭配 Gemini Live `contextWindowCompression` 滑動視窗壓縮與 `sessionResumption` / `GoAway` make-before-break 無縫續接），以及 fail-closed `VOICE_CALL_TOKEN`（第 2 戶以上強制 HMAC 衍生密碼）。
   - 來電採純 Web Audio 合成的**經典電話雙音連續鈴聲**（#15：`440+480Hz` 疊加 `880+960Hz` 泛音與 `18Hz` 振鈴調變，每 3 秒雙響循環），伺服器 `PENDING_RING_TTL_MS` 與前端同步最長響鈴 **90 秒**，接聽或拒接即刻切斷振盪器並支援 3 循環連續預覽。
3. **零飄移兩層 LLM Eval 與自動化回歸門禁（Zero-Drift Two-Tier LLM Eval）**
   - `evals/cases.ts` 直接匯入線上 `src/gemini/prompt.ts` 與 `src/privacy/sensitiveFilter.ts`（杜絕測試與線上提示詞飄移），涵蓋 **27 題去識別化合成案例**（含多租戶跨戶防洩漏 `forbiddenSubstrings`、大廳散步關心與即時語音通話情境）。
   - **Layer 1（決定性 Hard Gates）**：零 token 離線檢查敏感詞、繁體字規範、經文出處 grounding、無 Markdown／meta 前綴。
   - **Layer 2（跨模型 LLM-as-a-Judge）**：預設 Gemini ↔ OpenAI 跨模型互評 4 項照護倫理維度（不糾正考問、醫療政治邊界、不說教同理心、自然溫度），採 fail-closed JSON 解析；PR 改動 prompt 時透過 [`.github/workflows/eval.yml`](.github/workflows/eval.yml) 自動跑評測並推送單一置頂 PR 報告與照護者私訊通知（LINE／Telegram）。
4. **多租戶零停機演進與系統韌性（Multi-Tenant & Reliability）**
   - 每戶設定採 `households.settings_json` 搭配 `config` 表退回相容（`listActiveHouseholdSettings` 批次載入避免 N+1），支援 4 向日間關心輪替（含 `enableWalkCheckIn` 樓下大廳散步與具體是非題關心），並嚴格隔離預設家庭環境變數與 `family_facts`。
   - Queue 分片發送（每批 100 筆）避開 Cloudflare Workers 50 個併發 subrequest 限制；搭配單一 SQLite UPSERT 排程 slot 冪等防重（`runWithClaimedSlot`）與重試耗盡 Fail-loudly 主動告警。
5. **AI-Native 工程治理（AI-Native Governance）**
   - 以 [`AGENTS.md`](AGENTS.md)、[`docs/AGENT_MAP.md`](docs/AGENT_MAP.md)、[`TECHNICAL.md`](TECHNICAL.md)（含 Rejected Alternatives）與 [`POSTMORTEM.md`](POSTMORTEM.md) 建立人機協作規範，包含 D1 遠端 migration 預先核准閘門、修改 Prompt 自動觸發 Eval 規則，以及公開 repo 禁用 self-hosted runner 之安全邊界。
   - 根目錄配置零 vendor 複製的 [`reviewlatch.json`](reviewlatch.json)，搭配 `package.json` 的 `pr:status`、`pr:threads`、`pr:gate` 與 `pr:audit` 直接呼叫 `$PATH` 上嚴格唯讀的共用 `reviewlatch` CLI（僅鎖定 CI `test` 與零未解討論，避免 `paths:` 過濾的 `eval` workflow 卡住非 prompt PR；通過後再依 [`TECHNICAL.md`](TECHNICAL.md) 以 `gh pr merge --squash --delete-branch --match-head-commit <SHA>` 合併）。

## 邊界與隱私保護 / Boundaries & Privacy

- **與個人私有系統完全隔離**：不讀取、不寫入任何外部個人記憶庫或私有資料夾，亦不共用資料庫或 secrets。
- **資料最小化**：D1 `sessions` 只存互動 metadata，不存長輩回答原文；聊天短期記憶僅保留 7 天並由每日 Cron 自動清除；語音檔存於 R2 並設 90 天自動刪除。
- **公開 Repo 安全**：單元測試、LLM Eval 與 demo 一律使用去識別化合成資料；`wrangler.toml` 與 `.dev.vars` 皆已列入 `.gitignore`。

Stack: Cloudflare Workers + Durable Objects + Hono + D1 + R2 + Queues + Cron + TypeScript + Vitest.

## 本機設定與 Secrets / Local Config & Secrets

為保護個人 LINE ID、Cloudflare D1 ID、R2 網址與家庭／看護個人化設定，`wrangler.toml` 與 `.dev.vars` 皆已列入 `.gitignore`，不進公開 Git：

```bash
cp wrangler.toml.example wrangler.toml
cp .dev.vars.example .dev.vars
```

- `wrangler.toml`：填入您的 Cloudflare D1 `database_id`、`VOICE_PUBLIC_BASE_URL`，以及選填的個人化參數：
  - `CAREGIVER_NAME`（看護稱呼，預設 `"看護"`）
  - `GATHERING_PLACE_NAME`（聚會據點名稱，預設 `"社區據點"`）
  - `ELDER_PROFILE_HINT`（長輩背景簡介，預設 `"退休長輩"`；更詳細的家庭背景可存於 D1 `family_facts`）
- `.dev.vars`：本機開發用 secrets，範本僅保留空值，請於本機填入。

## 開發速查 / Developer Quickstart

```bash
npm install
npm run typecheck
npm test
npm run eval:dry
```

### LLM Eval（Prompt 回歸與模型升級評測）

本專案內建兩層式輕量 LLM Eval（直接引用線上 `src/gemini/prompt.ts` 與 `src/privacy/sensitiveFilter.ts`，使用去識別化合成家庭資料），且已設定三重防呆讓維護者**無需死記指令**：

1. **PR CI 自動離線檢查**：每次 push／PR 都會自動跑 `npm run eval:dry`。
2. **AI Agent 自動檢查**：依 `AGENTS.md` 規範，Agent 修改 prompt、經文、安全過濾或模型設定時，會自動執行 `eval:dry` 與 `eval:check`。
3. **GitHub Actions PR 自動實機評測與 LINE／Telegram 私訊通知**：同 repo PR 修改到 prompt／經文／模型時，`.github/workflows/eval.yml` 會自動跑實機評測、自動對比 `evals/baselines/default.json` 並直接在 PR 留言報告（需先透過 `gh secret set GEMINI_API_KEY` 設定 Secret，選填 `OPENAI_API_KEY` 啟用跨模型裁判）；若再設定 `LINE_CHANNEL_ACCESS_TOKEN` + `SON_LINE_USER_ID` 或 `TELEGRAM_BOT_TOKEN` + `SON_TELEGRAM_CHAT_ID` Secrets，**無論全過 ✅ 或退化 ❌ 都會私訊通知照護者手機**（絕不打擾長輩群組）。

本機短指令速查（無需記參數旗標）：

```bash
# 改動 prompt 或換模型後自動對照預設基準線（evals/baselines/default.json）
npm run eval:check
npm run eval:check -- --model gemini-2.5-flash-lite

# 只測經文類別省時間（一樣會自動比對基準線）
npm run eval:scripture

# 建立或更新預設基準線（實機跑完存入 evals/baselines/default.json）
npm run eval:baseline

# 離線驗證 27 題案例組裝與第一層決定性規則（PR CI 會自動跑）
npm run eval:dry

# 本機單次測試推播 Eval 結果到 Telegram Bot（需在 .dev.vars 或環境變數設定 TELEGRAM_BOT_TOKEN 與 SON_TELEGRAM_CHAT_ID）
npm run eval:dry -- --notify-telegram
npm run eval:check -- --notify-telegram
```

本機 D1 migration：

```bash
npm run db:migrate:local
```

正式 D1 migration：

```bash
npm run db:migrate:remote
```

部署：

```bash
npm run deploy
```

## Secrets

所有 secrets 都用 Cloudflare secrets 或本機環境變數管理，不寫進 git。

- `LINE_CHANNEL_SECRET`
- `LINE_CHANNEL_ACCESS_TOKEN`
- `LINE_GROUP_ID`（家庭 LINE 群組目標）
- `MOM_LINE_USER_ID`
- `MOM_LINE_USER_IDS`（可選，多個長輩 LINE user ID 以逗號分隔）
- `SON_LINE_USER_ID`
- `FAMILY_LINE_USER_IDS`（可選，其他親戚加入家人信箱白名單，逗號分隔）
- `ADMIN_LINE_USER_IDS`（可選，逗號分隔）
- `GEMINI_API_KEY`（可選；缺少時聊天退回罐頭句，即時通話無法建立 Gemini Live 連線）
- `GEMINI_LIVE_MODEL`（可選，預設 `gemini-2.5-flash-native-audio-latest`）
- `VOICE_CALL_ENGINE`（可選，`"live"` 預設 / `"pipeline"` 低延遲串流 STT → LLM → TTS；Phase 0 台國語盲測與音色確認前維持 `"live"`，可用 `npm run bench:voice-pipeline -- --dry-run` 離線驗證）
- `PIPELINE_TTS_PROVIDER`（可選，`"azure"` / `"elevenlabs"` / `"gemini"`；設為 `"gemini"` 可直接複用 `GEMINI_API_KEY` 進行串流 TTS，免開新帳號，但啟用前建議先實測延遲）
- `DEEPGRAM_API_KEY` / `AZURE_SPEECH_KEY` / `AZURE_SPEECH_REGION` / `ELEVENLABS_API_KEY` / `ELEVENLABS_VOICE_ID`（可選，僅 `VOICE_CALL_ENGINE="pipeline"` 使用）
- `VOICE_CALL_TOKEN`（客廳平板 `/call` 與 `/call/ws` 專屬連線密碼；未設定時強制 fail-closed 回 `503`）
- `VOICE_CALL_MAX_DURATION_MS`（可選，單通即時通話硬熔斷上限，預設 `1200000` ms = 20 分鐘）
- `VOICE_CALL_SILENCE_TIMEOUT_MS`（可選，連續無人說話自動掛斷時間，預設 `150000` ms = 2 分 30 秒）
- `OPENAI_API_KEY` / `OPENAI_TEXT_MODEL`（可選，僅供 `evals/` 跨模型評測使用；線上回覆已統一走 Gemini）
- `VOICE_PUBLIC_BASE_URL`
- `CAREGIVER_NAME` / `GATHERING_PLACE_NAME` / `ELDER_PROFILE_HINT`（可選，用於個人化提示詞與提醒文案）
- `TELEGRAM_BOT_TOKEN` / `SON_TELEGRAM_CHAT_ID`（可選，僅供 LLM Eval `--notify-telegram` 與 GitHub Actions 評測報告私訊使用；Worker 主程式已移除 Telegram 通道）

## 多用戶 Onboarding / Multi-tenant Onboarding

新家庭（household）加入小花田的資料模型、雙層設定相容與隔離設計見 **[TECHNICAL.md](TECHNICAL.md)**、[`migrations/0007_multi_tenant_base.sql`](migrations/0007_multi_tenant_base.sql) 與 [`migrations/0009_household_settings.sql`](migrations/0009_household_settings.sql)。

Multi-tenant schema, dual-layer per-household settings, and strict tenant isolation are documented in **[TECHNICAL.md](TECHNICAL.md)**, [`migrations/0007_multi_tenant_base.sql`](migrations/0007_multi_tenant_base.sql), and [`migrations/0009_household_settings.sql`](migrations/0009_household_settings.sql).

## Admin 指令

兒子/admin 白名單可用：

- `狀態`
- `立即出題`
- `跳過今天`
- `暫停`
- `恢復`
- `綁定此群組`
- `出題時間 HH`
- `打電話`（或 `打電話 <主題>`，呼叫客廳平板響鈴）
- `最近7天`
- `最近30天`
- `週摘要匯出`
- `指令` / `help`

## 隱私原則 / Privacy

- D1 只存 metadata，不存媽媽的回答內容。
- 聊天短期記憶只保留 7 天。
- 語音檔放 R2，依 lifecycle 清理。
- 測試與 demo 不使用媽媽真實語音或對話。
