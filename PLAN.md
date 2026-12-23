# PLAN.md — field-of-blooms 整合規劃（媽媽的每日主動輸出 LINE Bot）

> 撰寫日期：2026-07-06。本文件整合了外部 AI（ChatGPT）三段提案的評估意見，
> 並依 family-care-ops 的設計鐵律、DECISIONS.md 與實際家庭狀況修正成可執行版本。
> 格式依專案慣例：**中文在前半、英文在後半**。
>
> 關鍵前提（2026-07-06 與使用者確認）：
> 1. 媽媽會用 LINE 但**幾乎不打字** → 語音優先。
> 2. 腦動脈瘤手術**還沒開刀、等待中** → 術前只做輕量試跑。
> 3. 本次產出為規劃文件，尚未動工寫程式。

---

## 1. 一句話定位

讓媽媽每天有一小段「回想、選擇、表達」的主動輸出時刻——由 bot 出題、
看護 遞手機、媽媽用語音回答、兒子遠端聽到她的原聲。
**這不是認知測驗，也永遠不做認知評分。**

在 family-care-ops 產品地圖中的位置：屬 Track B（全人照護）精神——長期、
質性、不做即時警報——但以獨立 repo 實作（理由見 §3）。

**與北極星的誠實對帳**：這個模組不省看護時間，反而每天用掉 看護 約 1–2 分鐘、
兒子每週約 20–30 分鐘。它服務的是另一個目標：延緩媽媽的認知退化、
增加母子之間有內容的連結。要接受這個 trade-off 再動工。

---

## 2. 對 ChatGPT 提案的評估

### 2.1 照單全收的部分（寫進營運手冊，不是寫進程式）

ChatGPT 的核心哲學是對的，而且與 FINGER 多領域介入等研究方向一致：
改造生活而非出考題、給「老師」角色而非「病人」角色、看護 是每日執行者、
你是系統設計者不是遠端教官、兩選一決策、電視後摘要、回憶照片重連結不糾錯、
單一遺忘事件不等於退化（看趨勢與生活功能）、羞恥是頭號敵人（媽媽同時有
憂鬱症，這點加倍成立）。第二篇「遠端可行性」的自我修正也對：
沒有在地觸發者，任何遠端方案都會變成「你一直提醒、媽媽一直說好、實際沒發生」。

技術選型也大致合理：LINE（媽媽已在用）、Cloudflare Workers + TypeScript
（與 `bahasa-tw-bot` production 同 stack，可沿用已驗證的簽章驗證／safeLog／
sendAlert／vitest 模式）、v1 不接 AI API（費用零、內容不外流、不會出現
AI 擅自判定「疑似失智」——這條與本專案「不做 AI 健康建議／診斷」的
不做清單完全一致）。費用主張已查證屬實：台灣 LINE OA 輕用量 0 元/月
含 200 則推播、Reply API 不計費（2026-07-06 查證，部署前再確認一次）。

### 2.2 必須修正的部分（按嚴重度排序）

**a. 最大盲點：整個 bot 假設媽媽會打字。**
已確認她幾乎不打字。純文字問答的參與率會在第一週歸零。修正：
**語音優先**——任何型態的回覆（語音／文字／貼圖／照片）都算「有回答」；
bot 的追問與致謝不依賴理解內容（見 §4.3 盲追問設計）；媽媽的語音原檔
轉送給兒子，他聽到的是原聲，比逐字稿更有價值（語氣、精神狀態都在裡面）。

**b. 「看護 完全不需要操作」是幻想，且與它自己第二篇分析矛盾。**
高齡、較少主動打字的長輩，不會因為手機叮一聲就自發回答。
真正的觸發器是 看護 把手機遞過去加一句邀請。修正：看護 有一個
**≤15 秒的固定動作**（遞手機＋一句話＋幫按語音鍵），配一頁印尼文 SOP
（鐵律 1、2）。bot 在出題時同步通知 看護 的手機。

**c. 時機沒有考慮手術。**
術前等待期不適合推新習慣（媽媽焦慮、你的注意力在手術與血壓警報鏈上）。
修正：術前只做 Phase 0–1 輕量試跑（每天一題、完全零壓力、不想答就算了），
正式節奏與新功能等術後恢復穩定——與 D1「術後重新確認」的精神一致。

**d. Fail loudly 完全缺席（違反鐵律 4）。**
cron 沒發題是 silent failure：媽媽的習慣斷裂、你卻以為系統在跑。
修正：出題後寫入 D1，10 分鐘後第二個 cron 自我檢查，未發送即向兒子
推播固定分類的系統告警（沿用 `sendOpsAlert` 模式，不夾原始錯誤細節）。

**e. 隱私設計太粗（違反 OPERATING_RULES §3 精神）。**
媽媽的語音與回答是敏感內容。修正：D1 只存 metadata（日期、題目類別、
回答型態、時長、是否婉拒），**不存回答內容本身**；語音檔存 R2 並設
90 天自動刪除；log 走 safeLog 模式不記內容；demo／截圖一律假資料（鐵律 6）。

**f. 「最近 7/30 天」統計要防止變成失智儀表板。**
修正：統計只呈現**參與率**（完成幾天、婉拒幾次、語音平均時長），
不做任何「認知表現」推論。參與率下降屬觀察級：進每週摘要，
**不即時推播**（鐵律 3；Track B 不做即時警報是已定案決策 D6 的延伸）。

**g. 它給的 ZIP 專案不沿用。**
內容無法審查驗證（OPERATING_RULES §0 的精神：不裝沒讀過的外部程式碼），
且其互動模型（打字問答）在前提 a 之下整個要改。按 `bahasa-tw-bot`
的既有模式重寫，成本不高、可測試、與家裡 production 慣例一致。

**h. 小錯：媽媽端不需要印尼文。**
鐵律 2 是「看護看到的一切」印尼文優先。媽媽端一律中文、短句、大字友善
（顧及長輩視力：每則 ≤3 短行、關鍵字放句首；LINE 字級靠手機系統設定放大）。

---

## 3. 與 ai-memory/nanoclaw 的關係：不要動它，獨立做在 field-of-blooms

**結論：完全隔離。這個 bot 不讀、不寫 `ai-memory/nanoclaw-markdown-agent`。**

理由：

1. **nanoclaw 是你的個人生活記憶庫**（CONTEXT.md 明載：混著你自己的
   看診紀錄、工作筆記）。把它接進媽媽的 bot，等於把你的個資帶進
   一條對外部署鏈（Cloudflare、LINE webhook），沒有任何功能上的必要——
   bot 出題需要的是題庫，不是你的醫藥紀錄。
2. **D9 已定案物理隔離原則**：媽媽相關資料獨立 vault／repo，
   不與個人筆記混用，不靠過濾邏輯。同一邏輯反向也成立：
   媽媽的互動系統也不該掛在你的個人記憶庫上。
3. **單一職責**：nanoclaw 是「記憶／檢索」，field-of-blooms 是
   「每日互動／介入」。耦合只會讓兩邊都難改。
4. **部署自包含**：CF Workers 專案一個 repo 就能 deploy、測試、rollback。

**未來可選的單向整合**（v1 不做）：每週參與摘要以 Markdown 匯出，
若你想留長期紀錄，手動或用腳本放進 `care-records-vault`（Track B 媽媽
專屬 vault）。只有檔案匯出，不共用資料庫、不共用 secrets。
媽媽「參與意願的長期趨勢」本身就是 B1.2（憂鬱症質性觀察）想要的訊號之一。

**對 family-care-ops 頂層文件的影響**（等你核可本規劃後才動）：
CONTEXT.md 產品地圖加一列、ROADMAP 現況體檢補一條、
若你確認「獨立 repo＋語音優先＋術後才正式上線」這三個方向，值得進 DECISIONS.md。
之後再把 field-of-blooms 登記進 `.gitmodules`。

---

## 4. 產品設計（v1 範圍）

### 4.1 兩個使用者，雙通道介面（2026-07-06 更新：看護 移出流程，見 §7.2）

| 人 | 語言 | 介面 | 每日成本 |
|---|---|---|---|
| 媽媽 | 中文（短句、≤3 行、關鍵字句首） | **LINE＋Telegram 雙通道**，語音回答 | 3–10 分鐘（這是目的，不是成本） |
| 兒子 | 中文 | **LINE＋Telegram 雙通道**收出題通知（人工備援觸發用）／媽媽語音轉送／admin 指令 | 看通知判斷是否致電提醒 30 秒＋聽語音 1–3 分鐘 |

> 看護 不再是流程的一部分：她不需要看懂通知，也不負責任何觸發動作。
> 媽媽端 Telegram 要到下週四（回診神經外科裝機）才會實際生效，之前僅
> LINE 可用真實環境測試。

### 4.2 每日流程

```
10:00  bot → 媽媽（LINE＋Telegram 雙通道）：今日一題（中文，附「今天不想回答」「換一題」quick reply）
10:00  bot → 兒子（LINE＋Telegram 雙通道）：「今天的題目已送出」通知——
       兒子自行判斷是否要打電話／傳訊提醒媽媽（人工備援觸發，見 §7.2）
10:10  self-check cron：題目真的送出了嗎？沒有 → 告警給兒子
       媽媽回答（任一通道、任何型態都算）→ bot 盲追問一次 → 媽媽再答（可不答）
       → bot 固定致謝語 → 語音／內容轉送兒子（雙通道）
19:00  尚未回答 → 提醒**一次**（只此一次，絕不疊加）
週日 20:00  週摘要給兒子（參與 n/7、婉拒次數、語音平均時長）
```

### 4.3 互動規則（刻在程式裡的價值觀）

- **任何訊息型態＝有回答。** 語音、兩個字、一張貼圖都算完成。門檻低到不會失敗。
- **盲追問**：rule-based bot 聽不懂語音，所以追問句必須對任何回答都成立，
  例如「說得真好。妳最有感覺的是哪一部分？還想補充什麼嗎？」
  每題最多追問一次，媽媽不理就直接進致謝。
- **永不糾正、永不評分、永不說「妳忘了嗎」。** 致謝語固定溫暖：
  「謝謝媽媽老師，我把這段話收好了 🌼」
- **婉拒是一等公民**：「今天不想回答」按了就記錄並道晚安，當天不再打擾，
  也不通知兒子（婉拒進週摘要，不是即時事件）。
- **政治內容不辯論**：她說什麼都照單轉送給兒子。bot 的工作是讓她摘要與表達，
  不是矯正立場。

### 4.4 題庫設計

五類，兩選一題型佔比最高（最不費力）、教學題最有角色感：

| 類別 | 例題（皆以「用語音說就可以了 🎤」收尾） |
|---|---|
| 選擇 | 明天早餐想吃蛋餅，還是豆漿加燕麥？為什麼？ |
| 回想 | 今天和 看護 一起做了哪一件事？ |
| 表達 | 今天電視裡哪一段最有感覺？用自己的話說說它在講什麼。 |
| 往事 | 妳當老師的時候，最記得哪一個學生？說一段他的故事。 |
| 教學 | 今天想教 看護 哪一句中文？先說給我聽，我明天請她講給妳聽。 |

規則：同題 45 天內不重複；起始題庫 ≥60 題進 D1 seed；
**刻意不出**定向測驗題（今天星期幾、妳記不記得、豆漿有什麼營養）。
Phase 2 可加「家庭事實」靜態設定檔（孫子名字、她教過的科目）做輕度個人化——
是 repo 裡的一個 YAML，不是接 nanoclaw。

### 4.5 Admin 指令（兒子專用，userId 白名單）

`狀態`｜`立即出題`｜`跳過今天`（回診日用）｜`暫停`／`恢復`｜
`出題時間 HH`／`提醒時間 HH`｜`最近7天`／`最近30天`（只有參與統計）

### 4.6 本 repo 的不做清單

- 不做認知評分、答對率、AI 判讀「疑似退化」。
- 不做即時「媽媽今天沒回答」推播——觀察級只進週摘要。
- 不接你的個人記憶庫（nanoclaw）。
- 不在 v1 接任何 AI API。
- 不做 web app／native app——媽媽在 LINE，就去 LINE。
- 不拿媽媽真實語音／對話做 demo 或測試 fixture（鐵律 6）。

---

## 5. 技術架構

**Stack**：Cloudflare Workers + D1 + R2 + Cron Triggers，全 TypeScript（D11），
webhook 簽章驗證（`x-line-signature`）、safeLog、sendOpsAlert、vitest
全部沿用 `bahasa-tw-bot` 已驗證的模式。

**LINE channel**：**新開一個 OA**（輕用量 0 元），不與血壓 bot 或翻譯 bot
共用——警報通道和聊天通道混在一起違反鐵律 3 的精神，而且各自的
配額與 secrets 分開比較乾淨。

**Telegram bot**：與媽媽端、兒子端都同時上線（2026-07-06 拍板，見 §7.3），
沿用 `blood-pressure-tracker/worker` 的 `TELEGRAM_BOT_TOKEN` push 前例，
但本專案需要**雙向**（媽媽用語音回答），故另建 webhook（`X-Telegram-Bot-Api-Secret-Token`
驗證）＋ `getFile` 下載語音，而非血壓 bot 那種單向 push-only 用法。
媽媽的 Telegram 要下週四才會裝機，故 Phase 1 開發期間 Telegram 端只能
用開發者自己的 chat id 測試，正式對媽媽生效需等裝機後再次確認。

**語音轉送流程**（本專案唯一比較特殊的工程點）：

```
媽媽語音 webhook（LINE: event 含 messageId + duration／
                  Telegram: message.voice 含 file_id + duration）
→ LINE: GET /v2/bot/message/{id}/content（大檔先查 /content/transcoding 狀態）
  Telegram: getFile 取得 file_path → 下載
→ 存 R2（key: voice/YYYY-MM-DD-n.m4a 或 .ogg，lifecycle 90 天自動刪）
→ push audio message 給兒子（LINE＋Telegram 雙通道都推，
  originalContentUrl／sendVoice 指向 R2 公開 URL + duration）
失敗 fallback：改推文字通知「媽媽回了 XX 秒語音，開 App 看」＋ ops alert
```

**D1 schema（只存 metadata，不存內容）**：

```sql
prompts(id, category, text_zh, follow_up_zh, active, last_sent_at)
sessions(id, date, prompt_id, state,           -- ASKED/ANSWERED/FOLLOWED_UP/DONE/DECLINED
         answer_channel,                        -- line/telegram：媽媽這次從哪個通道回答
         answer_type, answer_duration_sec, created_at)
config(key, value)                              -- ask_hour, remind_hour, paused, user/chat ids
```

**Cron**：wrangler.toml 只設一條 `*/10 * * * *`（每 10 分鐘觸發一次），
實際要不要動作由 `runScheduled()` 換算台北時間後比對 D1 `config`
（`ask_hour`／`remind_hour`）決定——預設 10:00 出題、10:10 self-check、
19:00 提醒、週日 20:00 週摘要（後者固定不開放 admin 指令調整）。
這樣「出題時間 HH」「提醒時間 HH」才是真的能生效，而不是寫死在 cron 字串裡
卻假裝可以調整。

**訊息額度預算**（免費 200 則/月，push 才計費、reply 不計；均為 LINE 側，
Telegram 免費無上限不計入）：出題 30＋提醒 ~10＋語音轉送 ~30＋週摘要 8＋
告警 ~2 ≈ **80 則/月**，遠低於 200 則上限（移除 看護 通知後額度更寬裕）。

**Secrets**（wrangler secret，比照家規絕不進 repo）：
`LINE_CHANNEL_SECRET`、`LINE_CHANNEL_ACCESS_TOKEN`、
`TELEGRAM_BOT_TOKEN`、`TELEGRAM_WEBHOOK_SECRET`、
`MOM_LINE_USER_ID`、`MOM_TELEGRAM_CHAT_ID`、
`SON_LINE_USER_ID`、`SON_TELEGRAM_CHAT_ID`（＝出題通知／ops alert／語音轉送收件人）。

**測試**：狀態機 contract test（出題→回答→追問→完成／婉拒／隔日重置）、
簽章驗證、額度統計、假資料 fixture。CI 起步用 GitHub Actions 跑 vitest + tsc。

---

## 6. 階段計畫與驗收

### Phase 0 — 人的系統（本週可做，零程式）
- ~~決定名稱~~ **已拍板：小花田**（見 §7.1）。給媽媽的說法用「小花田老師時間」
  或「教中文」；絕不出現「認知訓練」「防失智」。
- ~~看護 SOP 一頁~~ **已取消**：看護 完全移出流程（見 §7.2），不需要 SOP。
- 你跟媽媽的開場說法（一次視訊講清楚，由你本人講，見 §7.4）：
  「我做了一個小幫手『小花田』，想請妳每天陪它聊聊天、教教中文。」
  ——角色是老師，不是病人。
- 掃描 15–20 張老照片備用（Phase 2 照片題）。
- 下週四回診神經外科時，順手在媽媽手機裝上 Telegram（§7.3 的前置條件）。

### Phase 1 — MVP bot（術前輕量試跑；估 2–3 個工作 session）
範圍：每日一題（LINE＋Telegram 雙通道同時發送）＋語音優先回答＋盲追問＋
轉送兒子（雙通道）＋19:00 單次提醒＋「今天不想回答」＋admin 基本指令＋
fail-loudly self-check。出題通知同時發給兒子，取代原本 看護 的觸發角色
（見 §7.2）。
**驗收**：(a) 用你自己的 LINE 與 Telegram id 完整走過假資料流程（比照警報鏈
驗證慣例，不打擾媽媽）；(b) 拔掉出題 cron 模擬故障，告警確實送達你的
LINE 與 Telegram 兩邊；(c) 語音轉送在 60 秒內到你手機（兩個通道都要到）；
(d) tsc + vitest 全綠。媽媽端 Telegram 因下週四才裝機，正式對她本人生效
需裝機後再驗一次。

### Phase 2 — 術後恢復穩定才開（由你判斷時機）
照片題（R2 存照片，「這張是在哪裡？誰在旁邊？」）、教學題與 看護 閉環
（隔天由 看護 說給媽媽聽）、週摘要、家庭事實 YAML 個人化、題庫擴充指令。

### Phase 3 — 跑滿 6–8 週且參與率及格才考慮
語音轉文字摘要（可選，隱私要再議——bahasa-tw-bot 已有 Gemini 音訊前例
可參考，但媽媽的內容是否送第三方模型由你拍板）、週摘要匯出
`care-records-vault`、樂齡課程行事曆提醒（高醫共照中心轉介等在地資源
屬營運面，先由你電話確認，不寫進程式）。

### 成功指標（8 週試跑）
- 參與 ≥4/7 天（含婉拒後隔天回來，婉拒不算失敗）。
- 看護 的觸發動作實測 ≤15 秒且她說得出流程。
- 你每週花費 ≤30 分鐘。
- 質性：媽媽有沒有主動提起「今天的題目」——這比任何數字都重要。

### 現實預期
她可能只配合一半、可能繼續整天 TVBS、可能有一週完全不理——**這都不是失敗**。
目標只是：從每天幾乎全被動，變成每天至少一小段主動回想、選擇、表達。
新鮮感通常 2–3 週衰退，靠的是 看護 的固定觸發與題型輪替，不是 bot 本身多聰明。

---

## 7. 拍板決定（2026-07-06）

1. **bot 名稱**：**小花田**。媽媽端人設與 repo 名稱一致。
2. **看護 完全移出流程**（推翻 §2.2(b) 原本「看護 是唯一物理觸發器」的假設）。
   使用者決定：看護 不需要看懂、也不需要負責任何觸發動作——bot 與媽媽是
   中文互動，看護 目前看不懂內容。改為**兒子本人是人工備援觸發器**：
   出題通知會同時發給兒子（LINE＋Telegram 兩邊都收得到），他看到通知後
   自行判斷要不要打電話／傳訊提醒媽媽去回答。
   **風險與 trade-off（已與使用者確認並接受）**：兒子不像 看護 常駐同一
   屋簷下，可能忙碌、可能忘記，即時性不如原方案；長期若參與率偏低，
   要回頭檢視是否需要重新引入在地觸發者。本次修正影響：
   - Phase 0 不再需要「看護 SOP 一頁」這項工作。
   - 架構不再需要 `CAREGIVER_USER_ID` secret／看護 印尼文通知邏輯。
   - §2.2(b)、§4 的 看護 相關敘述維持作為歷史分析紀錄，不刪除，
     但目前實作以本節為準。
3. **媽媽端與兒子端都採 LINE＋Telegram 雙通道，一次到位**（不是先做一邊）。
   背景：媽媽的 Telegram 預計**下週四**（使用者帶她回診神經外科時）才會
   實際裝上手機；在那之前，媽媽端 Telegram 只能用假資料／自己的帳號測試，
   無法用媽媽本人實測。兒子端的告警、出題通知、語音轉送，兩個通道都要收到。
4. **Phase 0 開場說法**：使用者本人親自跟媽媽講，不假手他人。
5. **接入 Gemini 成為聊天夥伴（B＋C 方案，2026-07-06 晚間拍板，推翻 §2.1／§4.6
   「v1 不接 AI API」的原定案）**。使用者的理由：他不可能整天在線陪聊，
   而這個專案的核心目的就是讓「怕人、足不出戶、整天看新聞」的媽媽有一個
   **安全的說話對象**——AI 陪聊不是風險，是產品本體。實作與防線：
   - **B（聰明追問）**：每日題目的追問由 Gemini 依她的回答生成，仍然
     只追問一次；**C（自由聊天）**：題目流程之外的任何訊息都由小花田接住，
     多輪對話、隨時可聊。
   - **語音**：Gemini 音訊模型轉逐字稿（供對話上下文），逐字稿也一併
     推給兒子；原聲照樣轉送。
   - **防線**：人設 prompt 刻死「永不糾正／評分／說妳忘了嗎」；輸出過
     敏感詞黑名單（失智、憂鬱、認知退化等，命中即丟棄改罐頭句）；
     超過 120 字的回覆一律擋下；LLM 掛掉永遠有罐頭句保底；
     每日 80 句上限（`chat_daily_cap` 可調），超過後溫暖收尾。
   - **隱私折衷（使用者知情接受）**：對話內容會送 Google Gemini 處理；
     D1 新增 `chat_turns` 表存對話供上下文使用，**只保留 7 天**，
     每日 cron 自動清除。「D1 不存內容」原則自此僅適用於 `sessions`
     （參與 metadata），聊天短期記憶是有意識的例外。
   - 週摘要與參與統計**維持不做任何認知推論**（§2.2 f 不變）。

---
---

# PLAN.md — field-of-blooms Integrated Plan (English)

> Written 2026-07-06. Reviews an external AI's (ChatGPT) three-part proposal and
> reshapes it into an executable plan per family-care-ops iron rules and DECISIONS.md.
> Confirmed premises: Mom uses LINE but **rarely types** (voice-first);
> aneurysm surgery is **pending** (pre-op = light pilot only); deliverable = plan doc only.

## 1. One-line positioning

Give Mom one small daily moment of active output — recall, choose, express — where
the bot asks, 看護 hands over the phone, Mom answers by voice, and her son hears her
actual voice remotely. **Not a cognitive test; never scores cognition.**

Fits Track B in spirit (long-term, qualitative, no real-time alerts) but lives in its
own repo. Honest north-star accounting: this module *costs* ~1–2 min/day of the caregiver's
time and ~30 min/week of the son's; it serves a different goal (slowing cognitive
decline, meaningful connection), and that trade-off is accepted deliberately.

## 2. Verdict on the ChatGPT proposal

**Adopted as-is (into the ops playbook, not code)**: redesign daily life instead of
quizzing; "teacher" role, not "patient"; 看護 as daily executor, son as system
designer; two-option decisions; TV-summary prompts; reminiscence for connection, not
accuracy; judge trends not single lapses; shame is the enemy (doubly so given her
depression). Its remote-feasibility self-correction is also right: without an on-site
trigger, remote plans decay into nagging. Tech direction is sound: LINE,
Cloudflare Workers + TypeScript (same stack as production `bahasa-tw-bot`),
rule-based with no AI API in v1. Cost claim verified 2026-07-06: Taiwan LINE OA
light plan = NT$0/month with 200 free push messages; Reply API is free.

**Corrections (by severity):**

- **(a) Fatal assumption: Mom types.** She doesn't. v1 is voice-first: any message
  type counts as an answer; her raw voice notes are forwarded to the son (tone and
  energy carry more signal than transcripts).
- **(b) "看護 needs zero involvement" is fantasy** and contradicts the proposal's own
  remote analysis. 看護 is the trigger: a ≤15-second fixed action (hand phone, one
  invitation sentence, help press record) with a one-page Bahasa Indonesia SOP.
- **(c) Timing ignores the surgery.** Pre-op: Phases 0–1 only, zero pressure.
  Full cadence and new features wait for stable post-op recovery (mirrors D1).
- **(d) No fail-loudly (violates iron rule 4).** Add a self-check cron 10 minutes
  after send time; missing send → categorized ops alert to the son (sendOpsAlert
  pattern, no raw error details).
- **(e) Privacy too loose.** D1 stores metadata only (date, category, answer type,
  duration, declined) — never content. Voice files in R2 with 90-day auto-delete.
  safeLog everywhere. Fake data for demos/fixtures (iron rule 6).
- **(f) Stats must not become a dementia dashboard.** Only participation metrics;
  declining participation is observation-grade → weekly digest, never a real-time
  push (iron rule 3; extends the frozen "Track B does no real-time alerts" decision).
- **(g) Discard the shipped ZIP.** Unauditable third-party code (OPERATING_RULES §0
  spirit) and its typing-based interaction model is invalidated by (a). Rewrite on
  the proven `bahasa-tw-bot` patterns.
- **(h) Minor: Mom's UI is Chinese**, short lines (≤3), keywords first (right-eye
  blindness). Bahasa-first applies to caregiver-facing surfaces only.

## 3. Relationship to ai-memory/nanoclaw: full isolation

**This bot never reads or writes `ai-memory/nanoclaw-markdown-agent`.** That vault is
the son's personal life memory (his own medical notes included — per CONTEXT.md);
wiring it into Mom's bot would drag his personal data into an externally-deployed
chain for zero functional gain. D9 already established physical isolation for Mom's
data; the same logic applies in reverse. Single responsibility: nanoclaw = memory and
retrieval; field-of-blooms = daily interaction. Optional future one-way integration
only: weekly participation digest exported as Markdown into `care-records-vault`
(a natural qualitative signal for B1.2) — file export only, no shared DB or secrets.
Top-level docs (CONTEXT product map, ROADMAP, DECISIONS entry, `.gitmodules`
registration) get updated only after the user approves this plan.

## 4. Product design (v1)

Two users (2026-07-06 update: 看護 removed, see §7.2): Mom (Chinese, voice-first,
large-print-friendly, **LINE + Telegram dual channel**), son (admin commands +
receives voice, **LINE + Telegram dual channel**, also gets the "question sent"
notification as manual backup trigger).

Daily flow: 10:00 question to Mom (both channels) + "question sent" notification
to son (both channels, his cue to call/text Mom if he wants) → 10:10 self-check →
any-type answer → one **blind follow-up** (phrased to fit any answer: "Beautifully
said. Which part touched you most? Anything to add?") → fixed warm thanks ("Thank
you, Teacher Mom — I've kept this safe 🌼") → forward to son. 19:00 single reminder
if unanswered. Sunday 20:00 weekly digest (son: participation stats;看護: one
Bahasa sentence of thanks). "Don't want to answer today" is a first-class button:
logged, good-night message, no further contact that day, no real-time notification.
Politics are never debated — everything is forwarded verbatim.

Question bank: 5 categories (choose / recall / express / reminisce / teach-caregiver),
two-option questions dominant, ≥60 seed prompts, 45-day no-repeat, zero orientation
test questions ("what day is it"). Phase 2 adds a static family-facts YAML for light
personalization — a repo file, not nanoclaw.

Admin commands: `狀態`, `立即出題`, `跳過今天`, `暫停`/`恢復`, `出題時間 HH`,
`提醒時間 HH`, `最近7天`/`最近30天` (participation only).

Repo-level do-not-do list: no cognition scoring; no real-time "she didn't answer"
push; no nanoclaw coupling; no AI API in v1; no web/native app; no real voice/data
in demos or fixtures.

## 5. Architecture

Cloudflare Workers + D1 + R2 + Cron, all TypeScript (D11). Signature verification,
safeLog, sendOpsAlert, vitest — all reused from `bahasa-tw-bot`. **New dedicated
LINE OA** (free light plan); never share the alert channel. **Telegram bot ships
alongside LINE from day one** (both Mom and son) — bidirectional, unlike
`blood-pressure-tracker`'s push-only Telegram worker; needs its own webhook
(`X-Telegram-Bot-Api-Secret-Token`) and `getFile` download for voice. Mom's
Telegram won't be installed until next Thursday, so pre-install testing on her
channel is fake-data only. Voice forwarding: webhook (LINE messageId+duration /
Telegram voice file_id+duration) → fetch content → store in R2
(`voice/YYYY-MM-DD-n.{m4a,ogg}`, 90-day lifecycle) → push audio to son on **both**
channels (R2 public URL + duration); on failure, fall back to a text notice + ops
alert. D1 stores metadata only (`prompts`, `sessions` incl. `answer_channel`,
`config`). Cron: a single `*/10 * * * *` trigger; `runScheduled()` compares Taipei
time against D1 config (`ask_hour`/`remind_hour`) to decide what to run — default
10:00 ask, 10:10 self-check, 19:00 remind, Sunday 20:00 digest (fixed, not
admin-configurable) — so the admin hour commands actually take effect instead of
being cosmetic. Message budget ≈80/month vs 200 free on
the LINE side (Telegram is free/unlimited and uncounted); dropping the caregiver's
notification freed up more headroom than removing 看護 cost. Secrets via wrangler
only: `LINE_CHANNEL_SECRET`, `LINE_CHANNEL_ACCESS_TOKEN`, `TELEGRAM_BOT_TOKEN`,
`TELEGRAM_WEBHOOK_SECRET`, `MOM_LINE_USER_ID`, `MOM_TELEGRAM_CHAT_ID`,
`SON_LINE_USER_ID`, `SON_TELEGRAM_CHAT_ID`. Tests: state-machine contract tests,
signature, quota accounting.

## 6. Phases & acceptance

- **Phase 0 (this week, no code)**: naming — **decided: 小花田** (never "cognitive
  training"); ~~Bahasa SOP for看護~~ **cancelled, 看護 is out of the flow** (§7.2);
  the son's own framing speech to Mom, delivered by him personally ("I built a
  little helper, 小花田 — could you chat with it and teach it Chinese every day?");
  scan 15–20 old photos; install Telegram on Mom's phone next Thursday
  (neurosurgery follow-up).
- **Phase 1 (pre-op light pilot, ~2–3 work sessions)**: daily question sent on
  **both LINE and Telegram**, voice-first answers, blind follow-up, forwarding to
  son (both channels), single reminder, decline button, core admin commands,
  fail-loudly self-check. The "question sent" notification also goes to the son,
  replacing the caregiver's old trigger role. Acceptance: full fake-data run against the
  son's own LINE and Telegram ids; simulated cron failure alerts him on both;
  voice forwarded within 60 s on both channels; tsc + vitest green. Mom's Telegram
  side needs a second real-world check after next Thursday's install.
- **Phase 2 (post-op, user decides when)**: photo prompts, teach-caregiver loop, weekly
  digest, family-facts YAML, bank-expansion commands.
- **Phase 3 (only after 6–8 weeks of adequate participation)**: optional voice
  transcription (privacy decision reserved for the user), vault export, senior-class
  calendar nudges.

**Success (8-week pilot)**: participation ≥4/7 days (declines don't count as
failure); the caregiver's trigger measured ≤15 s; son ≤30 min/week; qualitatively — Mom
mentions "today's question" unprompted. **Reality check**: half-compliance, TVBS
marathons, and silent weeks are all normal. The goal is only: from almost fully
passive days to one small active moment of recall, choice, and expression per day.

## 7. Decisions (2026-07-06)

1. **Bot name**: **小花田 (Field of Blooms)**, matching the repo name.
2. **看護 fully removed from the flow** (overturns §2.2(b)'s "看護 is the only
   physical trigger" assumption). The interaction is Chinese-only and 看護 can't
   read it anyway, so she carries no responsibility at all now. The **son becomes
   the manual backup trigger**: the "question sent" notification goes to him too
   (LINE + Telegram), and he decides whether to call/text Mom as a reminder.
   **Accepted trade-off**: unlike 看護 (who lives with Mom), the son isn't
   always immediately available — less immediacy than the original design. If
   participation stays low long-term, revisit whether an on-site trigger is
   needed again. Consequences: Phase 0 no longer needs a 看護 SOP page; the
   architecture drops `CAREGIVER_USER_ID` and the Bahasa notification path.
3. **Both Mom's and the son's channels ship as LINE + Telegram from day one**
   (not sequential). Mom's Telegram won't be installed on her phone until next
   Thursday (neurosurgery follow-up), so pre-install testing on her channel is
   fake-data only.
4. **Phase 0 framing speech**: delivered by the son himself, no intermediary.
5. **Gemini chat companion (B+C, decided the evening of 2026-07-06; supersedes
   the "no AI API in v1" rule in §2.1/§4.6)**. The user's rationale: he cannot
   be online all day, and the project's core purpose is to give his
   people-avoidant, homebound, news-watching mother a **safe conversation
   partner** — the AI companion IS the product. Implementation & guardrails:
   smart follow-ups generated from her actual answer (still max one per
   question); free chat outside the daily-question flow, multi-turn, anytime;
   voice transcribed via Gemini audio (transcript also pushed to the son,
   original voice still forwarded); persona prompt hard-codes never-correct/
   never-score/never-"did you forget"; output blocklist (dementia/depression/
   cognitive-decline vocabulary → discard, fall back to canned line); replies
   over 120 chars rejected; canned fallback whenever the LLM fails; daily cap
   of 80 mom-turns (`chat_daily_cap`) with a warm sign-off. Privacy trade-off
   accepted knowingly: chat content goes to Google Gemini; a new `chat_turns`
   table keeps conversation context for **7 days only** (daily cron purge).
   The "no content in D1" principle now applies to `sessions` metadata only.
   Weekly digests still make zero cognitive inferences (§2.2 f unchanged).
6. **Telegram bot created (2026-07-07)**: BotFather created
   `<your-telegram-bot>`. The repo now uses
   `npm run telegram:setup` only to register the webhook; bot token, webhook
   secret, and Mom/Son chat ids remain Cloudflare secrets and never enter git.
   Because the token was pasted into chat, rotate it in BotFather after the
   channel is stable, then reset `TELEGRAM_BOT_TOKEN`.
