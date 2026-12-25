<!--
檔案用途：說明 field-of-blooms-v2 的產品邊界、本機啟動方式與部署所需設定。
所在層：repository root；提供家人、維護者與 Agent 的快速入門。
主要關聯：AGENTS.md、wrangler.toml.example、PLAN.md 與 MULTI_TENANT_PLAN.md。
-->

# field-of-blooms-v2 🌼

媽媽的每日主動輸出 bot——每天一題，媽媽用語音回答（LINE＋Telegram 雙通道），
兒子遠端聽到原聲。**不是認知測驗，永遠不做認知評分。**

A daily active-output bot for Mom: one question a day, she answers by voice on
LINE + Telegram, her son hears her actual voice remotely.
**Not a cognitive test; never scores cognition.**

## 狀態 / Status

**Phase 1 開發中（2026-07-06 起）**。完整規劃（含對外部 AI 提案的評估、
架構、階段與驗收標準、拍板決策）見 **[PLAN.md](PLAN.md)**（中文前半、英文後半）。

Phase 1 in progress (started 2026-07-06). See **[PLAN.md](PLAN.md)** for the full
bilingual plan (proposal review, architecture, phases, acceptance criteria,
decisions).

## 邊界 / Boundaries

- 本 repo 是 family-care-ops 工作區的子模組候選，遵循其頂層 `CLAUDE.md`
  設計鐵律與 `OPERATING_RULES.md`（在父工作區內閱讀）。
- 與 `ai-memory/nanoclaw-markdown-agent`（個人記憶庫）**完全隔離**：
  不讀、不寫、不共用 DB 或 secrets。
- D1 只存互動 metadata，不存回答內容；語音檔 R2 90 天自動刪除；
  demo 與測試一律假資料。

Planned stack: Cloudflare Workers + D1 + R2 + Cron, TypeScript.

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

# 離線驗證 20 題案例組裝與第一層決定性規則（PR CI 會自動跑）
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
