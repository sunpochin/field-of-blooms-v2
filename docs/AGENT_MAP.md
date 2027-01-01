<!--
檔案用途：提供 AI Agent 與維護者快速定位本 repository 的程式入口、資料流、測試與文件。
所在層：docs/ 導航文件；只做索引，不取代 AGENTS.md 或各領域技術文件。
主要關聯：AGENTS.md 的 Scoped-change Fast Path、README.md、TECHNICAL.md，以及 src/、test/、migrations/。
-->

# Agent Map

這份地圖的目的，是讓接手任務的人先找到「該看哪裡」，再開始搜尋與修改。路徑以 repository root 為基準；若程式行為與本圖不一致，以實際程式碼、測試與 [`AGENTS.md`](../AGENTS.md) 為準。

## 先讀哪裡

| 任務 | 第一個入口 | 接著查看 |
| --- | --- | --- |
| 任何修改 | [`AGENTS.md`](../AGENTS.md) | [`TECHNICAL.md`](../TECHNICAL.md)、本圖對應區塊 |
| 了解產品邊界與本機啟動 | [`README.md`](../README.md) | [`PROGRESS.md`](../PROGRESS.md)、[`TECHNICAL.md`](../TECHNICAL.md) |
| 了解目前設計決策 | [`TECHNICAL.md`](../TECHNICAL.md) | 對應的 `src/`、`test/` |
| 新家庭／多租戶流程 | [`TECHNICAL.md`](../TECHNICAL.md) | [`src/db/repo.ts`](../src/db/repo.ts)、[`migrations/0007_multi_tenant_base.sql`](../migrations/0007_multi_tenant_base.sql)、[`migrations/0009_household_settings.sql`](../migrations/0009_household_settings.sql) |
| 發現安全、隱私或照護風險 | [`AGENTS.md`](../AGENTS.md) | `src/privacy/`、`src/ops/`、相關測試 |

## 系統總覽

```text
LINE webhook ─> 身分解析 ─> 管理指令／意圖分類 ─> 每日流程或家人信箱
                                                │
                                                ├─> LINE／TTS 語音回覆
                                                ├─> Gemini（聊天、轉錄、經文解釋、排程關心）
                                                └─> D1 metadata、R2 語音檔

Cron ─> 排程 dispatcher ─> Cloudflare Queue ─> 據點提醒／日間關心／週摘要／清理
```

這個分流方式是刻意把 webhook、Cron 與實際工作拆開：入口保持快速，排程的大量家庭任務則交給 Queue，避免單次 Worker 執行被某一戶或外部 API 拖住。

## 程式碼定位

### 入口與路由

- [`src/index.ts`](../src/index.ts)：Hono 應用程式總入口；掛載路由、處理 Cron dispatcher 與 Queue consumer。
- [`src/routes/webhookLine.ts`](../src/routes/webhookLine.ts)：驗證 LINE signature、解析事件、解析身分，分流至每日流程或家人信箱。
- [`src/routes/health.ts`](../src/routes/health.ts)：健康檢查端點。

### Domain 與狀態

- [`src/domain/stateMachine.ts`](../src/domain/stateMachine.ts)：固定按鈕文字、意圖分類與每日 Session 狀態轉移；這是最適合先寫純單元測試的地方。
- [`src/domain/dailyFlow.ts`](../src/domain/dailyFlow.ts)：每日出題、回答、追問、完成／婉拒，以及回覆組裝的主要流程。
- [`src/domain/chat.ts`](../src/domain/chat.ts)：一般聊天與每日聊天額度控制。
- [`src/domain/familyMailbox.ts`](../src/domain/familyMailbox.ts)：家人文字／語音轉交長輩的信箱流程。
- [`src/domain/memberDelivery.ts`](../src/domain/memberDelivery.ts)：依家庭成員與 LINE 目標發送通知。
- [`src/domain/userResolver.ts`](../src/domain/userResolver.ts)：以 LINE 身分解析 household、角色與管理權限。
- [`src/domain/adminCommands.ts`](../src/domain/adminCommands.ts)：admin 白名單指令與其資料庫操作（含 1 對 1 私聊避開主題、個人記憶查詢／清除與照護者通話回饋）。
- [`src/domain/voiceCallFeedback.ts`](../src/domain/voiceCallFeedback.ts)：語音通話品質回饋的 4 個純標籤、LINE Quick Reply 按鈕、指令解析與純次數統計格式。
- [`src/domain/personalMemory.ts`](../src/domain/personalMemory.ts)：語音通話結束後的個人延續記憶背景萃取、敏感詞／紅旗詞／避開主題雙重過濾與 JSON 解析。
- [`src/domain/participationSummary.ts`](../src/domain/participationSummary.ts)：週摘要與參與統計的純資料整理。
- [`src/domain/time.ts`](../src/domain/time.ts)：台北時區的日期、時間與週期判斷。
- [`src/domain/weatherContext.ts`](../src/domain/weatherContext.ts)：台北時區 24 節氣純天文計算與免 API Key Open-Meteo 台灣天氣概況（短 timeout 靜默退回純節氣，嚴守零提醒語氣）。

### 外部服務與基礎設施

- [`src/db/repo.ts`](../src/db/repo.ts)：D1 查詢／寫入的集中轉接層；資料模型或多租戶 fallback 變更先從這裡開始追。
- [`src/gemini/`](../src/gemini/)：Gemini API client、提示詞、型別與敏感內容防護邊界。
- [`src/openai/`](../src/openai/)：OpenAI client；僅保留供 `evals/` 跨模型評測使用（線上回覆已統一走 Gemini）。
- [`src/line/`](../src/line/)：LINE signature、事件解析、訊息發送與 Rich Menu。
- [`src/voice/`](../src/voice/)：語音轉發、TTS（含 `wavFromPcm(sampleRate)` 與分段 `bytesToBase64`）與即時語音通話 Durable Object（`VoiceCallRoom`、`liveProtocol`，以及預設維持 `live` 的雙模非 Live 串流管線 `pipelineProtocol`、`pipelineProviders`、`pipelineSession`）。
- [`scripts/bench-voice-pipeline.ts`](../scripts/bench-voice-pipeline.ts)：Phase 0 低延遲非 Live 語音管線基準測試（支援離線 `--dry-run` 與實機 STT/LLM/TTS 延遲測量）。
- [`src/routes/voiceCall.ts`](../src/routes/voiceCall.ts) 與 [`src/routes/voiceCallPage.ts`](../src/routes/voiceCallPage.ts)：客廳平板響鈴 PWA 頁面與 WebSocket 升級路由。
- [`src/privacy/`](../src/privacy/)：敏感詞過濾與安全 log；任何 log／PII 修改都要連同測試檢查。
- [`src/ops/alert.ts`](../src/ops/alert.ts)：營運告警；入口或排程錯誤處理修改時一併確認告警是否仍會送達。
- [`wrangler.toml.example`](../wrangler.toml.example)：Worker、D1、R2、Queue、Cron 與公開 vars 的部署設定範本（實機 `wrangler.toml` 已列入 `.gitignore`）。

### 排程與資料庫

- [`src/scheduled/`](../src/scheduled/)：`daytimeCheckIn`、`dailyVoiceCall`（20:10 固定晚間來電與一次性預約語音來電）、據點聚會提醒（`reheGathering`）、週摘要（`weeklyDigest`）等 Queue 工作。
- [`migrations/`](../migrations/)：D1 migration 與 seed；資料表、權限或健康照護資料變更前必須遵守 `AGENTS.md` 的 migration approval rule。
- [`src/config/env.ts`](../src/config/env.ts)：Worker bindings 與環境變數型別；新增 binding 時同步檢查 `wrangler.toml.example`。
- [`evals/`](../evals/)：兩層式輕量 LLM Eval 測試套件（`cases.ts`、`cli.ts`、`graders.ts`、`judge.ts`、`report.ts`、`run.ts`）、多輪語音對練 Playtest（`playtestCore.ts`、`playtest.ts`）與預設追蹤基準線（`evals/baselines/README.md`），透過 `eval:dry`、`eval:check`、`eval:baseline`、`eval:playtest:dry` 直接驗證線上 prompt 與安全規則。

## 測試對照表

測試目錄與 `src/` 大致一對一。修改某個模組時，先跑同路徑的測試，再視跨模組風險擴大：

| 行為 | 主要測試 |
| --- | --- |
| Worker 總入口、Cron、Queue | [`test/index.test.ts`](../test/index.test.ts)、[`test/scheduled/`](../test/scheduled/) |
| LINE webhook／事件／Rich Menu | [`test/routes/webhookLine.test.ts`](../test/routes/webhookLine.test.ts)、[`test/line/`](../test/line/) |
| 每日流程與狀態機 | [`test/domain/dailyFlow.test.ts`](../test/domain/dailyFlow.test.ts)、[`test/domain/stateMachine.test.ts`](../test/domain/stateMachine.test.ts) |
| D1 repository 與多租戶 fallback | [`test/db/repo.test.ts`](../test/db/repo.test.ts) |
| 家人信箱、使用者解析 | [`test/domain/familyMailbox.test.ts`](../test/domain/familyMailbox.test.ts)、[`test/domain/userResolver.test.ts`](../test/domain/userResolver.test.ts) |
| 隱私與告警 | [`test/privacy/sensitiveFilter.test.ts`](../test/privacy/sensitiveFilter.test.ts)、[`test/ops/alert.test.ts`](../test/ops/alert.test.ts) |
| 語音與 TTS | [`test/voice/`](../test/voice/)、[`test/domain/personalMemory.test.ts`](../test/domain/personalMemory.test.ts)、[`test/domain/voiceCallFeedback.test.ts`](../test/domain/voiceCallFeedback.test.ts) |
| LLM Eval 評分與報表 | [`test/evals/cli.test.ts`](../test/evals/cli.test.ts)、[`test/evals/graders.test.ts`](../test/evals/graders.test.ts)、[`test/evals/playtest.test.ts`](../test/evals/playtest.test.ts)、[`test/evals/report.test.ts`](../test/evals/report.test.ts) |

## 修改前的最小檢查

1. 先確認 `git status --short --branch`，不要覆蓋既有未提交工作。
2. 讀 [`AGENTS.md`](../AGENTS.md)；若是小範圍任務，再用本圖鎖定最多幾個入口與測試。
3. 若碰到 auth／權限、D1 migration、PII、排程／推播安全、依賴或發布，停止使用小範圍捷徑，改讀憲法指定的領域文件。
4. 修改後至少執行 `npm run typecheck` 與受影響的 `npm test -- <path>`；文件-only 修改可做 Markdown／連結與 diff 檢查。
5. 檢查 `git diff --check` 與 `git diff`，確認沒有 secrets、真實照護內容或無關重構。

## 不要從哪裡開始

- 不要直接在 webhook 裡新增資料庫查詢、模型呼叫或大量 fan-out；先確認是否應放進 domain、`db/repo.ts` 或 Queue。
- 不要為了讓測試變綠而放寬身分、隱私或照護授權條件；先確認核心照護授權不變量與相關測試。
- 不要把 `README.md` 的產品說明當成資料模型或安全規則；權威規則仍在 `AGENTS.md`，資料行為以程式與 migration 為準。
