<!--
檔案用途：追蹤 field-of-blooms 的階段進度、已落地功能、實測數據與設計鐵律。
所在層：repository root；作為產品與工程進度的活紀錄，實作細節以 src/ 與 TECHNICAL.md 為準。
主要關聯：README.md、TECHNICAL.md 與 evals/。
-->

# PROGRESS.md — 小花田進度儀表板

> 這份文件是**活的**：每完成一項就打勾並註記日期。
> 產品定位一句話：讓怕人、足不出戶的媽媽有一個安全的說話對象，
> 每天有主動「回想、選擇、表達」的時刻，並把她和家人連得更緊。
> 成敗指標：**她每週主動跟小花田開口幾次**。

## ✅ 已完成（2026-07-06 一日衝刺）

### 基礎建設
- [x] Cloudflare Workers + D1 + Cron 部署上線（`https://<your-worker>.workers.dev`）
- [x] LINE OA 串接（簽章驗證、webhook、免費 reply 優先於計費 push）
- [x] D1 資料庫：64 題種子題庫（選擇/回想/表達/往事/教學五類）
- [x] R2 開通：語音檔儲存，90 天自動刪除，公開讀取網址
- [x] Fail loudly：出題後 10 分鐘自我檢查，失敗告警兒子；所有失敗路徑都有 ops alert
- [x] Fail loudly：Worker scheduled 總入口失敗也會告警，不只寫 log (2026-07-07)
- [x] Scheduler 防呆：D1 時間設定若被手動寫壞，回預設時間而不是靜默停擺 (2026-07-07)
- [x] CI 前置：tsc + vitest（隨功能擴充與 Phase 1 結構瘦身後，目前為 25 檔 / 254 tests）＋兩層式 LLM Eval，部署前全綠

### 每日流程
- [x] 每天 10:00 出題（時間可用指令改）、VIP household 才排提醒任務、週日 20:00 週摘要
- [x] 「今天不想回答」「換一題」快速按鈕；婉拒是一等公民，當天不再打擾
- [x] 出題同步通知家屬（取代看護的物理觸發；看護已移出操作流程）
- [x] Admin 指令：狀態｜立即出題｜跳過今天｜暫停/恢復｜出題時間｜最近7/30天

### 聊天夥伴（B+C 方案，推翻「v1 不接 AI」原定案）
- [x] Gemini 自由聊天：任何時候都可聊，多輪、有上下文（7 天短期記憶）
- [x] 聰明追問：針對她的回答內容接話，不再罐頭句
- [x] 敏感詞防線：失智/憂鬱/「妳忘了嗎」等黑名單，命中即改罐頭句
- [x] 聊天品質調校：flash 模型＋動態思考＋人設範例；斷句問題已修（token 上限放寬）

### 語音（她的介面）
- [x] 她的語音 → Gemini 逐字稿（國台語）→ 兒子收到原聲＋逐字
- [x] 小花田 TTS 語音回覆：每則訊息＝文字＋語音（Leda 聲線；LINE 實測 WAV 可播）
- [x] 語音只下載一次，逐字稿與轉送共用

### 記憶與家人橋樑
- [x] 長期記憶：家庭背景（過往職涯、老家記憶、家人與照護設定）存 D1，不進 repo
- [x] 個人資料主檔留於 repo 外部私有儲存空間，透過 `scripts/sync-family-facts.sh` 單向同步至 D1
- [x] 硬規則：支援各戶自訂敏感主題避開清單（per-household sensitive-topic avoidance）
- [x] 家人語音信箱：兒子傳文字/語音 → 小花田轉交媽媽（原聲直達）
- [x] Telegram 家人語音信箱：兒子從 Telegram 傳 voice → 媽媽 Telegram 收原聲（不硬塞 LINE ogg）(2026-07-07)

## 🔜 接下來（我可以自己做，不用等使用者）

- [x] 音樂懷舊題：12 首入題庫（群星會年代國語老歌 8＋英文老歌 4，YouTube 搜尋連結一鍵播）(2026-07-06)
- [x] TTS 唸稿清洗：URL 不入語音 (2026-07-06)
- [x] GitHub Actions CI：push/PR 自動跑 tsc + vitest (2026-07-06)
- [x] GitHub Actions CI：補上 Prettier format check，並改用 package scripts 避免本機/CI 指令漂移 (2026-07-07)
- [x] 題庫擴充：「教看護英文」教學題 ×2（英文老師的角色感）(2026-07-06)
- [ ] 週摘要真實資料驗證（等第一個完整週日 20:00）
- [x] 題庫再擴充：老家回憶題、過往職涯往事題（14 題；避免記憶考試口吻）(2026-07-07)

## 🖐 等使用者的（依賴外部動作）

- [ ] **長輩端正式啟用設定 checklist**：
  1. 長輩 LINE 加官方帳號好友、傳一句話 → 從 log 抓她的 userId
  2. `MOM_LINE_USER_ID` 換成她的（家屬/長輩角色分離，信箱與轉送全面生效）
  3. （可選）裝 Telegram → 長輩傳一句話給自己的 Telegram Bot → 從 log 抓她的 chat id → 換掉暫用的 `MOM_TELEGRAM_CHAT_ID`
- [x] Telegram BotFather 建 bot（2026-07-07）
- [x] Telegram webhook 設定流程入 repo：`npm run telegram:setup`，token 與 webhook secret 只走環境變數/Cloudflare secrets（2026-07-07）
- [x] Telegram production webhook 實測：傳訊息 → Worker 收到 webhook → Gemini 自由聊天回覆完成（2026-07-07）
- [x] Telegram bot token 換發（曾貼在對話中，正式穩定後到 BotFather Revoke/Generate，再重設 `TELEGRAM_BOT_TOKEN`）
- [x] LINE channel access token 換發（曾貼在對話中，全部穩定後 Reissue）
- [x] 手動開的打錯名 bucket `field-or-blooms` 可到 dashboard 刪除
- [ ] 觀察媽媽第一週的真實反應 → 決定調整方向

## 🌄 更遠的（習慣穩定後再議）

- [x] 照片懷舊題機制（2026-07-07）：`prompts.image_url` 欄位、出題時先送圖再送文字＋語音、
      `scripts/import-photo.sh <照片路徑> "<問題>"` 一鍵匯入（正本留於私人備份，R2 只放服務用副本，
      不設自動刪除——老照片要長期留著）。**待匯入真實家庭老照片實測**。
- [x] 週摘要匯出：`週摘要匯出` 指令產生只含參與率的 Markdown（供家屬自行留存長期參與趨勢，不做診斷推論）(2026-07-07)
- [ ] 音箱形態：同一個腦接客廳音箱，零 UI 零按鍵（終極型態）
  - [x] 延遲極限 spike（2026-07-07）：曾以 `POST /speaker/v1/turn` 與 `speaker-latency.ts` 量測 Mac 錄音往返延遲。
        **實測結果（2026-07-07，production，n=10）**：e2e p50=20.4s / p95=23.7s，
        瓶頸全在 Gemini（TTS p50=10.5s＞chat 7.2s＞STT 2.5s），網路＋R2 只佔 ~0.3s；
        TTS 失敗率 1/10（15s timeout）。**結論：現行三段串行管線做不到對話級延遲，
        音箱要成立必須換 streaming TTS 或 Live API（或大幅縮短回覆），先擱置；相關 spike 碼已於 Plan 1 Phase 1 自 `main` 移除（保留於 Git 歷史）。**
- [x] Plan 1 Phase 1 結構瘦身（2026-12-26）：移除死排程碼、擱置音箱 spike、暫停中的 Worker Telegram 通道與過時計畫文件，保留 Eval CI Telegram 通知。
- [x] Plan 1 Phase 2 結構瘦身（2026-12-26）：改以真實 `node:sqlite` 執行 `migrations/*.sql` 取代 regex `FakeD1`、移除過重開發依賴（`sharp`、`@vitest/coverage-v8`、`husky`、`lint-staged`）並壓縮 `evals/` 重複樣板（維持 25 檔 / 254 tests 與 22 題 Eval 全數通過）。
- [x] Plan 1 Phase 3 核心無損去重複（2026-12-26）：收斂 `repo.ts` 過時 pre-0007/0009 schema 例外分支與排程 slot 搶佔樣板、統一 `chat.ts` / `prompt.ts` 生成與敏感詞防線管線及通道轉接層（`src/` 由 4,930 行降至 4,237 行，全倉自 23,510 行降至 ~16.5k 行，零現役功能犧牲）。
- [x] 孫輩／親戚加入家人信箱（`FAMILY_LINE_USER_IDS` / `FAMILY_TELEGRAM_CHAT_IDS` 白名單）(2026-07-07)

## 設計鐵律（不隨進度變）

1. 小花田**永不要求她做任何事**（不提醒吃藥/運動/回診——那是別的系統的事）
2. 永不糾正、永不評分、永不說「妳忘了嗎」
3. 政治只傾聽；不做認知推論；參與統計只看參與
4. 所有失敗都有保底回覆＋告警，絕不無聲失敗
5. 個人資料不進 git；聊天內容只留 60 天；語音 90 天自動刪
