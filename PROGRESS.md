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
- [x] CI 前置：tsc + vitest（隨功能擴充與即時語音通話上線，目前為 **28 檔 / 279 tests**，直接以 `node:sqlite` 執行真實 `migrations/*.sql`）＋ **27 題**兩層式 LLM Eval，部署前全綠

### 每日流程
- [x] 每天 10:00 出題（時間可用指令改）、VIP household 才排提醒任務、週日 20:00 週摘要
- [x] 「今天不想回答」「換一題」快速按鈕；婉拒是一等公民，當天不再打擾
- [x] 出題同步通知家屬（取代看護的物理觸發；看護已移出操作流程）
- [x] Admin 指令：狀態｜立即出題｜跳過今天｜暫停/恢復｜綁定此群組｜出題時間 HH｜打電話 [主題]｜最近7/30天｜週摘要匯出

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
- [x] Telegram 家人語音信箱：曾於 2026-07-07 實測原聲轉送；**Worker 端 Telegram 通道已於 Plan 1 Phase 1 移除**（程式碼留存於 Git 歷史），目前僅保留 GitHub Actions 與本機 `evals/run.ts --notify-telegram` 的評測結果通知

## 🔜 接下來（我可以自己做，不用等使用者）

- [x] 音樂懷舊題：12 首入題庫（群星會年代國語老歌 8＋英文老歌 4，YouTube 搜尋連結一鍵播）(2026-07-06)
- [x] TTS 唸稿清洗：URL 不入語音 (2026-07-06)
- [x] GitHub Actions CI：push/PR 自動跑 tsc + vitest (2026-07-06)
- [x] GitHub Actions CI：補上 Prettier format check，並改用 package scripts 避免本機/CI 指令漂移 (2026-07-07)
- [x] 題庫擴充：「教看護英文」教學題 ×2（英文老師的角色感）(2026-07-06)
- [ ] 週摘要真實資料驗證（等第一個完整週日 20:00）
- [x] 題庫再擴充：老家回憶題、過往職涯往事題（14 題；避免記憶考試口吻）(2026-07-07)

## 🖐 等使用者的（依賴外部動作）

- [ ] **長輩端 LINE 正式啟用設定 checklist**：
  1. 長輩 LINE 加官方帳號好友、傳一句話 → 從 log 抓她的 userId
  2. `MOM_LINE_USER_ID` 換成她的（家屬/長輩角色分離，信箱與轉送全面生效）
  （註：Worker 端 Telegram 通道已於 Plan 1 Phase 1 移除，不再需要設定 `MOM_TELEGRAM_CHAT_ID`）
- [ ] **客廳平板即時語音通話啟用／操作 checklist（#14 / #15）**：
  1. 確認本機 `wrangler.toml` 已設定 `VOICE_CALL_ROOM` Durable Object binding、`[[migrations]]`（`new_sqlite_classes = ["VoiceCallRoom"]`）與 `GEMINI_LIVE_MODEL`（預設 `gemini-2.5-flash-native-audio-latest`）
  2. 執行 `wrangler secret put VOICE_CALL_TOKEN` 設定專屬密碼（並確認 `GEMINI_API_KEY` 已設定；缺 `VOICE_CALL_TOKEN` 時 `/call` 與 `/call/ws` 會 fail-closed 回 `503`）
  3. 執行 `npm run deploy` 部署上線
  4. 在客廳平板瀏覽器開啟 `https://<your-worker>.workers.dev/call?token=<VOICE_CALL_TOKEN>`（第 2 戶以上須改用該戶專屬 HMAC 衍生密碼：`/call?household=<id>&token=<DERIVED_TOKEN>`，規則與 `src/voice/liveProtocol.ts` 的 `deriveHouseholdVoiceToken` 相同——以 `VOICE_CALL_TOKEN` 為金鑰對 `"household:<id>"` 做 HMAC-SHA256 轉小寫 hex；請在本機讀取環境變數計算，勿將主密碼貼進指令或外傳），**已支援 iPad「加入主畫面」全螢幕 PWA**：首次從主畫面圖示打開時（因 iPadOS 會隔離 Safari 與主畫面的 `localStorage`），只要把同一條 `/call?token=...` 連結或密碼貼進配對畫面儲存一次，之後重開都會自動透過 `POST /call/auth` 驗證並連上線，不會再出現 `401`。
  5. 點一下「**🔔 測試鈴聲 / 開啟聲音**」解鎖瀏覽器自動播放並試聽 3 循環傳統電話雙音鈴聲，確認音量足夠且右上角靜音提示消失
  6. 平板常插電放客廳桌邊（頁面會自動申請 Wake Lock 維持螢幕常亮與待機 WebSocket 自動重連）
  7. 家人在 LINE 傳 `打電話`（或 `打電話 <主題>`）實測響鈴、長輩按綠色「**📞 接聽小花田**」、插話打斷（Barge-in）、紅旗詞僅私訊照護者，以及 3 分鐘自動結束熔斷
- [x] Telegram 歷史里程碑（已於 Plan 1 Phase 1 移除 Worker 端 webhook 與 `npm run telegram:setup`，僅保留 `TELEGRAM_BOT_TOKEN`／`SON_TELEGRAM_CHAT_ID` 供 Eval CI 通知使用）(2026-07-07)
- [x] LINE channel access token 換發（曾貼在對話中，全部穩定後 Reissue）
- [x] 手動開的打錯名 bucket `field-or-blooms` 可到 dashboard 刪除
- [ ] 觀察媽媽第一週的真實反應 → 決定調整方向

## 🌄 更遠的（習慣穩定後再議）

- [x] 照片懷舊題機制（2026-07-07）：`prompts.image_url` 欄位、出題時先送圖再送文字＋語音、
      `scripts/import-photo.sh <照片路徑> "<問題>"` 一鍵匯入（正本留於私人備份，R2 只放服務用副本，
      不設自動刪除——老照片要長期留著）。**待匯入真實家庭老照片實測**。
- [x] 週摘要匯出：`週摘要匯出` 指令產生只含參與率的 Markdown（供家屬自行留存長期參與趨勢，不做診斷推論）(2026-07-07)
- [x] 音箱／即時語音形態：已由客廳平板即時雙向語音通話（#14／#15）落地取代！
  - [x] 延遲極限 spike（2026-07-07）：曾以 `POST /speaker/v1/turn` 與 `speaker-latency.ts` 量測 Mac 錄音往返延遲。
        **實測結果（2026-07-07，production，n=10）**：e2e p50=20.4s / p95=23.7s，
        瓶頸全在 Gemini（TTS p50=10.5s＞chat 7.2s＞STT 2.5s），網路＋R2 只佔 ~0.3s；
        TTS 失敗率 1/10（15s timeout）。**結論：現行三段串行管線做不到對話級延遲，
        改採 Live API；相關 spike 碼已於 Plan 1 Phase 1 自 `main` 移除（保留於 Git 歷史）。**
  - [x] **即時雙向語音通話（#14，2026-12-26）**：上線 `VoiceCallRoom` Durable Object（待機 WebSocket Hibernation 零記憶體駐留）+ Gemini Multimodal Live API（`BidiGenerateContent`、`Leda` 原生語音）+ `/call` 客廳平板響鈴 PWA（16kHz 收音 / 24kHz 播放、Barge-in 即時清佇列、TTFA 延遲遙測、紅旗詞即時私訊照護者、回寫 D1 `chat_turns`、3 分鐘／60 秒雙重熔斷、`VOICE_CALL_TOKEN` fail-closed 與分戶 HMAC 驗證），並支援排程 `"walk"` 推播與 LINE `打電話 [主題]` 喚醒。
  - [x] **經典電話雙音連續鈴聲升級（#15，2026-12-26）**：以純 Web Audio 合成傳統電話雙音（`440+480Hz` 疊加 `880+960Hz` 泛音與 `18Hz` 振鈴調變，3 秒雙響循環），伺服器 `PENDING_RING_TTL_MS` 與前端同步最長響鈴 90 秒、重連同步剩餘秒數、接聽／拒接立即切斷振盪器，並支援 3 循環連續試聽切換。
- [x] Plan 1 Phase 1 結構瘦身（2026-12-26）：移除死排程碼、擱置音箱 spike、暫停中的 Worker Telegram 通道與過時計畫文件，保留 Eval CI Telegram 通知。
- [x] Plan 1 Phase 2 結構瘦身（2026-12-26）：改以真實 `node:sqlite` 執行 `migrations/*.sql` 取代 regex `FakeD1`、移除過重開發依賴（`sharp`、`@vitest/coverage-v8`、`husky`、`lint-staged`）並壓縮 `evals/` 重複樣板（維持 25 檔 / 254 tests 與 22 題 Eval 全數通過）。
- [x] Plan 1 Phase 3 核心無損去重複（2026-12-26）：收斂 `repo.ts` 過時 pre-0007/0009 schema 例外分支與排程 slot 搶佔樣板、統一 `chat.ts` / `prompt.ts` 生成與敏感詞防線管線及通道轉接層（`src/` 由 4,930 行降至 4,237 行，全倉自 23,510 行降至 16,446 行，零現役功能犧牲）。
- [x] 輕量 PR 審查與合併閘門（#12，2026-12-26；#23 切換為 CodeRabbit）：新增 `reviewlatch.json`（鎖定 `test` check、CodeRabbit 審查驗證與 `squash` 合併）及 `$PATH` 版 `pr:*`／`agy:review-post` scripts。
- [x] 每日樓下大廳散步與具體是非題照護關心（#13，2026-12-26）：於 `households.settings_json` 新增 `enableWalkCheckIn`（第 1 戶預設開、其餘戶 opt-in），將日間輪替擴充為 4 項（`duolingo` / `wisdom` / `meal` / `walk`），並以具體是非題關心取代籠統問法（Eval 同步擴增至 27 題）。
- [x] 孫輩／親戚加入家人信箱（`FAMILY_LINE_USER_IDS` 白名單；`FAMILY_TELEGRAM_CHAT_IDS` 已隨 Worker Telegram 通道移除）(2026-07-07)

## 設計鐵律（不隨進度變）

1. 小花田**永不要求她做任何事**（不提醒吃藥/運動/回診——那是別的系統的事）
2. 永不糾正、永不評分、永不說「妳忘了嗎」
3. 政治只傾聽；不做認知推論；參與統計只看參與
4. 所有失敗都有保底回覆＋告警，絕不無聲失敗
5. 個人資料不進 git；聊天短期記憶（`chat_turns`）只留 7 天（每日台北時間 03:10 Cron 自動清理）；語音 90 天自動刪
