<!--
檔案用途：說明 field-of-blooms-v2 的產品邊界、本機啟動方式與部署所需設定。
所在層：repository root；提供家人、維護者與 Agent 的快速入門。
主要關聯：AGENTS.md、wrangler.toml.example、PLAN.md 與 MULTI_TENANT_PLAN.md。
-->

# field-of-blooms-v2 (小花田) 🌼

高齡長輩的語音優先每日主動輸出與陪伴機器人——每天一題，長輩透過 **LINE＋Telegram 雙通道**用語音回答，遠端家人聽見原聲與逐字稿。**刻意設計為「不是認知測驗、永遠不做認知評分、不糾錯、婉拒是一等公民」。**

A voice-first daily active-output and companionship AI bot for non-typing seniors on **LINE + Telegram**, built on Cloudflare Workers + D1 + R2 + Queues + Cron. **Explicit Non-goals: not a cognitive test, never scores cognition, never corrects answers, and treats declining to answer as a first-class action.**

## 狀態與品質門禁 / Status & Quality Posture

- **Production 架構**：Multi-tenant Cloudflare Workers（Hono 4 + TypeScript 5.7）+ D1 + R2 + Cloudflare Queues + Cron。
- **測試與評測覆蓋**：**36 個測試檔 / 306 項 Vitest 單元測試**，搭配 **22 題兩層式零飄移 LLM Eval Harness**（`npm run eval:dry` 離線硬閘門 + 跨模型 LLM-as-a-Judge）。
- **自動化 CI/CD**：GitHub Actions 自動執行格式檢查、TypeScript 型別檢查、單元測試與離線 Eval；Prompt／經文／安全規則／模型異動 PR 自動觸發實機 Eval 並推送 LINE／Telegram 私訊報告。
- 初期規劃與階段紀錄見 **[PLAN.md](PLAN.md)** 與 **[PROGRESS.md](PROGRESS.md)**；架構決策與排除方案見 **[TECHNICAL.md](TECHNICAL.md)**。

## 系統架構 / System Architecture

```text
LINE webhook ─────┐
                  ├─> 身分解析 (D1 multi-tenant) ─> 管理指令／意圖分類 ─> 每日流程或家人信箱
Telegram webhook ─┘                                      │
                                                         ├─> LINE／Telegram／TTS 語音回覆
                                                         ├─> Gemini / OpenAI（聊天、STT、TTS、經文解讀）
                                                         └─> D1 metadata（不存回答原文）、R2 語音檔 (UUID)

Cron (*/10 * * * *) ─> 依每戶設定分流 dispatcher ─> Cloudflare Queue (100 筆分片)
                                                         └─> 出題／10 分鐘自我檢查／提醒／週摘要／清理
```

## 核心產品與工程亮點 / Product & Engineering Highlights

1. **產品設計與照護安全（Product Design & Care Safety）**
   - **語音優先零壓力互動**：針對極少打字的高齡長輩設計，任何訊息型態（語音／文字／貼圖／照片）皆視為有效互動；「今天不想回答」「換一題」為一等公民按鈕，不施壓、不責備。
   - **紅旗求救與隱私隔離**：內建 `detectElderDistressSignal`（跌倒、胸痛、喘不過氣等關鍵訊號即時私訊照護者）；系統告警、每週摘要與語音備份嚴格隔離於照護者私訊，絕不貼進長輩群組；R2 語音 key 全數加入 `crypto.randomUUID()` 防枚舉並設 90 天生命週期。
2. **數據驅動的硬體方案 Go/No-Go 決策（Data-Driven Hardware Spike）**
   - 實作 `POST /speaker/v1/turn`（HMAC 簽章）與 `npm run speaker:latency` 在 production 實測客廳音箱可行性（`n=10`）：端對端延遲 **P50=20.4s / P95=23.7s**，瓶頸集中於 Gemini 串行管線（TTS 10.5s ＞ Chat 7.2s ＞ STT 2.5s，且 TTS 失敗率 1/10）。依據實測數據果斷**擱置音箱方案**，集中資源打磨 LINE／Telegram 雙通道體驗。
3. **零飄移兩層 LLM Eval 與自動化回歸門禁（Zero-Drift Two-Tier LLM Eval）**
   - `evals/cases.ts` 直接匯入線上 `src/gemini/prompt.ts` 與 `src/privacy/sensitiveFilter.ts`（杜絕測試與線上提示詞飄移），涵蓋 **22 題去識別化合成案例**（含多租戶跨戶防洩漏 `forbiddenSubstrings`）。
   - **Layer 1（決定性 Hard Gates）**：零 token 離線檢查敏感詞、繁體字規範、經文出處 grounding、無 Markdown／meta 前綴。
   - **Layer 2（跨模型 LLM-as-a-Judge）**：預設 Gemini ↔ OpenAI 跨模型互評 4 項照護倫理維度（不糾正考問、醫療政治邊界、不說教同理心、自然溫度），採 fail-closed JSON 解析；PR 改動 prompt 時透過 [`.github/workflows/eval.yml`](.github/workflows/eval.yml) 自動跑評測並推送單一置頂 PR 報告與照護者私訊通知。
4. **多租戶零停機演進與系統韌性（Multi-Tenant & Reliability）**
   - 每戶設定採 **雙層儲存相容**（`households.settings_json` + `config` fallback），確保程式碼可先於遠端 D1 schema migration 安全部署不卡死；嚴格隔離預設家庭環境變數與 `family_facts`。
   - Queue 分片發送（每批 100 筆）避開 Cloudflare Workers 50 個併發 subrequest 限制；10 分鐘 `selfCheck` Fail-loudly 主動告警，杜絕靜默漏發題。
5. **AI-Native 工程治理（AI-Native Governance）**
   - 以 [`AGENTS.md`](AGENTS.md)、[`docs/AGENT_MAP.md`](docs/AGENT_MAP.md)、[`TECHNICAL.md`](TECHNICAL.md)（含 Rejected Alternatives）與 [`POSTMORTEM.md`](POSTMORTEM.md) 建立人機協作規範，包含 D1 遠端 migration 預先核准閘門、修改 Prompt 自動觸發 Eval 規則，以及公開 repo 禁用 self-hosted runner 之安全邊界。

## 邊界與隱私保護 / Boundaries & Privacy

- **與個人私有系統完全隔離**：不讀取、不寫入任何外部個人記憶庫或私有資料夾，亦不共用資料庫或 secrets。
- **資料最小化**：D1 `sessions` 只存互動 metadata，不存長輩回答原文；聊天短期記憶僅保留 7 天並由每日 Cron 自動清除；語音檔存於 R2 並設 90 天自動刪除。
- **公開 Repo 安全**：單元測試、LLM Eval 與 demo 一律使用去識別化合成資料；`wrangler.toml` 與 `.dev.vars` 皆已列入 `.gitignore`。

Stack: Cloudflare Workers + Hono + D1 + R2 + Queues + Cron + TypeScript + Vitest.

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

# 離線驗證 22 題案例組裝與第一層決定性規則（PR CI 會自動跑）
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
- `LINE_GROUP_ID`
- `TELEGRAM_BOT_TOKEN`
- `TELEGRAM_WEBHOOK_SECRET`
- `MOM_LINE_USER_ID`
- `LINE_GROUP_ID`（暫停 Telegram 主動通知期間，媽媽與兒子的 LINE 群組目標）
- `MOM_TELEGRAM_CHAT_ID`
- `SON_LINE_USER_ID`
- `SON_TELEGRAM_CHAT_ID`
- `ADMIN_LINE_USER_IDS` / `ADMIN_TELEGRAM_CHAT_IDS`（可選，逗號分隔）
- `GEMINI_API_KEY`（可選；缺少時聊天退回罐頭句）
- `VOICE_PUBLIC_BASE_URL`
- `CAREGIVER_NAME` / `GATHERING_PLACE_NAME` / `ELDER_PROFILE_HINT`（可選，用於個人化提示詞與提醒文案）

Telegram webhook 設定：

```bash
TELEGRAM_BOT_TOKEN=... TELEGRAM_WEBHOOK_SECRET=... WORKER_URL=https://your-worker.workers.dev npm run telegram:setup
```

## 多用戶 Onboarding / Multi-tenant Onboarding

新家庭（household）加入小花田的完整步驟（收集資料、建立 household、加入
caregiver/elder/family、測試、正式啟用、VIP 提醒、rollback）見
**[MULTI_TENANT_PLAN.md](MULTI_TENANT_PLAN.md)** 的「多用戶 Onboarding 步驟」章節。

Full steps for onboarding a new household (data collection, creating the
household row, adding caregiver/elder/family members, testing, going live,
VIP reminders, rollback) are documented in the "多用戶 Onboarding 步驟"
section of **[MULTI_TENANT_PLAN.md](MULTI_TENANT_PLAN.md)**.

## Admin 指令

兒子/admin 白名單可用：

- `狀態`
- `立即出題`
- `跳過今天`
- `暫停`
- `恢復`
- `出題時間 HH`
- `最近7天`
- `最近30天`
- `指令` / `help`

## 隱私原則 / Privacy

- D1 只存 metadata，不存媽媽的回答內容。
- 聊天短期記憶只保留 7 天。
- 語音檔放 R2，依 lifecycle 清理。
- 測試與 demo 不使用媽媽真實語音或對話。
