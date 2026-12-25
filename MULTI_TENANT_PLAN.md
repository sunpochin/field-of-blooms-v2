<!--
檔案用途：定義小花田多租戶 Mode C 架構藍圖、分戶設定欄位與新家庭 Onboarding 操作手冊。
所在層：repository root；產品與架構規劃文件，程式碼實作以 src/ 與 migrations/ 為準。
主要關聯：src/db/repo.ts、src/index.ts、migrations/0007_multi_tenant_base.sql 與 migrations/0009_household_settings.sql。
-->

# 小花田多租戶最終架構藍圖 (Mode C)

## 核心設計決策：如何做到好上手又便宜？

為了兼顧「極低的 onboarding 門檻（單一官方帳號）」與「商業化規模（不被 LINE push 費用拖垮）」，我們採用 **模式 C：混合通道 + 分級不嘮叨原則**。

### 1. 通道職責分離 (The Channel Strategy)
- **單一小花田 LINE OA + 單一 Telegram Bot**：所有家庭共用，朋友只需掃 QR code 即可加入，onboarding 門檻極低。
- **照護者（Caregiver / 家人）**：**強制使用 Telegram**。所有系統主動推播（出題通知、語音轉送、週摘要、Ops 告警）一律走 Telegram，**費用 = 0**。
- **被照護者（Elder / 老人）**：可以使用 LINE 或 Telegram。
  - 每天唯一的主動推播（10:00 出題）會優先走 Telegram。
  - 如果老人只用 LINE，這是他們每天唯一消耗的 1 則 Push。

### 2. 貫徹「分級不嘮叨」原則 (Tiered Anti-Nagging Principle)
- **一般家庭預設取消 19:00 提醒**：催促會殺死信任，且浪費 push 額度。
- **VIP 家庭可保留 19:00 提醒**：只針對明確付費或人工核准的高照護需求家庭開啟，避免把高成本行為變成全體預設。
- **全面改用 Reply API**：老人回答題目後的「追問」、後續的「自由聊天」，全部在老人發話的 context 內使用 Reply API 回覆，**費用 = 0**。

**商業化成本試算**：
在極端情況下（1000 個一般家庭的老人都只用 LINE），每戶每天只消耗 1 則 push。
1000 戶 = 30,000 則/月。LINE 中用量方案 + 加購約需 **NT$6,000/月**（平均每戶成本僅 NT$6）。這在 SaaS 商業模式中是完全可以 cover 的邊際成本。

VIP 提醒另計：若某家庭啟用 19:00 提醒，且老人只用 LINE，該家庭最多會從每天 1 則 push 變成 2 則 push。這個成本必須由 VIP 定價 cover，不能混入一般家庭的成本模型。

---

## 系統架構變更 (Phase 1 ~ 3)

### Phase 1：多租戶資料模型 (Database Schema)

新增三張核心資料表來管理租戶與計費：

```sql
-- 1. 家庭（最小租戶單位）
CREATE TABLE households (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,                -- 例如 '陳媽媽家'
  elder_display_name TEXT NOT NULL,  -- 例如 '媽媽'
  persona TEXT,                      -- Gemini 人設覆寫（支援各家不同的長輩背景）
  family_facts TEXT,                 -- 長期記憶 / 人生故事
  ask_hour INTEGER NOT NULL DEFAULT 10,
  reminder_enabled INTEGER NOT NULL DEFAULT 0, -- 預設不嘮叨；只有 VIP/人工核准家庭才打開，避免全體 LINE push 成本失控
  reminder_hour INTEGER NOT NULL DEFAULT 19,
  billing_tier TEXT NOT NULL DEFAULT 'standard',
  paused INTEGER NOT NULL DEFAULT 0,
  chat_daily_cap INTEGER NOT NULL DEFAULT 300,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 2. 成員（身份與通道映射）
CREATE TABLE members (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  household_id INTEGER NOT NULL REFERENCES households(id),
  role TEXT NOT NULL,              -- 'elder' | 'caregiver' | 'family'
  label TEXT NOT NULL,             -- 例如 '兒子'、'姊姊'
  line_user_id TEXT,               -- 可空
  telegram_chat_id TEXT,           -- 可空
  can_admin INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE UNIQUE INDEX idx_members_hh_line ON members(household_id, line_user_id) WHERE line_user_id IS NOT NULL;
CREATE UNIQUE INDEX idx_members_hh_telegram ON members(household_id, telegram_chat_id) WHERE telegram_chat_id IS NOT NULL;

-- 3. 費用追蹤
CREATE TABLE api_usage (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  household_id INTEGER NOT NULL REFERENCES households(id),
  call_type TEXT NOT NULL,     -- 'chat' | 'tts' | 'transcribe' | 'line_push'
  model TEXT NOT NULL,         
  total_tokens INTEGER,        
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
```

### Phase 2：排程系統 Queue-based Fan-out

為了支援 100+ 戶的併發出題，捨棄 `for` 迴圈，改用 Cloudflare Queues。

1. **Cron Trigger (`index.ts`)**：
   - 時間到時，查出所有符合條件的 `households`。
   - 將任務（例如 `{ householdId: 12, action: 'askToday' }`）批量送入 `TASK_QUEUE`。
   - 19:00 提醒只查 `reminder_enabled = 1` 的 VIP household，不能回到全域 `remind_hour`。
2. **Queue Consumer (`index.ts`)**：
   - 接收 Queue 訊息，並行處理每個家庭的 API 呼叫與推播。
   - 享有獨立的 15 分鐘 CPU time，內建錯誤重試（retries）與 Dead Letter Queue (DLQ)。

### Phase 3：程式碼層邏輯隔離

- **Webhook 路由 (`userResolver.ts`)**：
  - 收訊時優先透過 `line_user_id` 或 `telegram_chat_id` 找出 `household_id` 與角色。
- **資料隔離**：
  - `sessions` 表新增 `household_id`。
  - `chat_turns` 表新增 `household_id`（隔離各家聊天記憶）。
- **推播邏輯 (`dailyFlow.ts`, `forward.ts`, `alert.ts`)**：
  - 改寫 `pushToCaregivers`：只向該家庭的 `caregiver` 發送，且**強制只發 Telegram**。
  - 改寫 `pushToElder`：如果有 Telegram 就發 Telegram，沒有才 fallback 到 LINE Push。

---

## 實作順序 (TODOs)

1. **基礎建設與清理**
   - [x] 將 `remindIfUnanswered` 從全域提醒改成 `remindVipIfUnanswered(householdId)`；一般家庭不建立提醒任務，VIP 家庭才依 `reminder_enabled` / `reminder_hour` 進 Queue。
   - [x] 移除全域 `config.remind_hour` 與全域 cron 判斷，避免一般家庭被舊設定誤提醒。
   - [x] 設定 `wrangler.toml` 啟用 Cloudflare Queues (`producers` 與 `consumers`)。
2. **資料庫遷移**
   - [x] 撰寫 migration 建立 `households`, `members`, `api_usage`。
   - [x] 撰寫 migration 為 `sessions` 與 `chat_turns` 加上 `household_id`。
3. **身份解析重構**
   - [x] 實作 `userResolver.ts`，將環境變數（`MOM_LINE_USER_ID` 等）改為向 DB 查詢，並保留環境變數做為預設家庭的 fallback。
   - [x] 更新 Webhook 進入點，使用解析出的 `ResolvedIdentity` 進行分流。
4. **多租戶流程改造**
   - [x] 改寫 `repo.ts` 的所有查詢，加入 `householdId` 作為條件。
   - [x] 改寫 `askToday`、`forwardVoiceToSon`、`sendWeeklyDigest`、`sendOpsAlert`，使其依賴 `members` 表的配置發送。確保 Caregiver 只走 Telegram。
5. **排程 Fan-out 實作**
   - [x] 實作 Queue Consumer handler。
   - [x] 將 `runScheduled` 改為向 Queue 發送任務。
6. **管理與營運**
   - [ ] 實作 `api_usage` 記錄邏輯（Gemini 回傳時與 LINE push 成功時）。
   - [ ] 實作 Admin 指令：`新增家庭`、`加入成員`、`費用查詢`。

---

## 多用戶 Onboarding 步驟

> 目標：讓新家庭能在不新增 LINE OA、不新增 Telegram Bot、不碰 production secrets 的前提下加入小花田，並確保每一戶資料、推播與費用都能正確隔離。

### Onboarding 角色分工

- **營運 Admin**：建立家庭、確認照護需求、處理 QR code 與測試訊息。
- **主要照護者 Caregiver**：必須使用 Telegram，接收摘要、語音轉送、提醒與系統通知。
- **長輩 Elder**：可使用 LINE 或 Telegram；若兩者都有，主動推播優先走 Telegram。
- **其他家人 Family**：可加入家庭名冊，主要用於收家庭信箱訊息或未來協作功能。

### Step 0：收集新家庭資料

建立家庭前，先用人工表單或客服對話收集以下資料：

- 家庭顯示名稱：例如 `陳媽媽家`。
- 長輩稱呼：例如 `媽媽`、`阿嬤`、`爸爸`。
- 出題時間：預設 `10`，只接受 0-23 的整點。
- 主要照護者 Telegram chat id：必填，因為高頻通知不能走 LINE push。
- 長輩通道：LINE user id、Telegram chat id 至少一個。
- 是否 VIP 提醒：預設 `false`；只有付費或人工核准才可設為 `true`。
- Persona 與 family facts：只放照護必要背景，不放不必要的敏感內容。

### Step 1：建立 Household

先建立 `households` row，取得 `household_id` 作為後續所有 member、session、usage 的租戶邊界。

```sql
INSERT INTO households (
  name,
  elder_display_name,
  persona,
  family_facts,
  ask_hour,
  reminder_enabled,
  reminder_hour,
  billing_tier,
  paused,
  chat_daily_cap
) VALUES (
  '陳媽媽家',
  '媽媽',
  NULL,
  NULL,
  10,
  0,
  19,
  'standard',
  1,
  300
);
```

**為什麼先 `paused = 1`？**

新家庭剛建立時，成員綁定、推播測試、persona 都可能尚未完成。先暫停可以避免 cron 在半設定狀態下出題，造成訊息送錯或長輩收到沒準備好的內容。

### Step 2：加入主要照護者

主要照護者必須先加入，且 `can_admin = 1`。這個人會負責後續測試與家庭設定。

```sql
INSERT INTO members (
  household_id,
  role,
  label,
  telegram_chat_id,
  can_admin
) VALUES (
  :household_id,
  'caregiver',
  '兒子',
  ':caregiver_telegram_chat_id',
  1
);
```

驗證：

- Caregiver 傳 `狀態` 給 Telegram Bot。
- 系統回覆應只顯示該 `household_id` 的狀態。
- 若 DB 找不到此 member，不應 fallback 到其他家庭。

### Step 3：加入長輩

長輩至少綁定一個通道。若同時有 LINE 與 Telegram，兩個 id 應放在同一個 `members` row，避免同一位長輩被解析成兩個人。

```sql
INSERT INTO members (
  household_id,
  role,
  label,
  line_user_id,
  telegram_chat_id,
  can_admin
) VALUES (
  :household_id,
  'elder',
  '媽媽',
  ':elder_line_user_id',
  ':elder_telegram_chat_id',
  0
);
```

通道策略驗證：

- 長輩有 Telegram：`askToday` 應優先推到 Telegram。
- 長輩只有 LINE：`askToday` 才使用 LINE push。
- 長輩回覆後的追問與聊天應使用 Reply API，不應製造額外 LINE push。

### Step 4：加入其他家人（可選）

其他家人可以先只加入 Telegram，LINE 綁定等未來需要時再補。

```sql
INSERT INTO members (
  household_id,
  role,
  label,
  telegram_chat_id,
  can_admin
) VALUES (
  :household_id,
  'family',
  '女兒',
  ':family_telegram_chat_id',
  0
);
```

### Step 5：設定 Persona、Family Facts 與每戶功能開關

用最少必要資訊補齊 `persona`、`family_facts` 與 `settings_json`（雙層相容：`households.settings_json` 或未套 `0009` migration 時的 `config` 表 `household_settings:<household_id>`）：

- Persona：小花田對這位長輩說話時的語氣與禁忌。
- Family facts：只放能幫助聊天延續的長期背景，例如重要家人稱呼、興趣、生活節奏。
- `settings_json`：設定每戶獨立的個人化稱呼與功能開關（第 2 戶以上若未設定，預設 `hasCaregiver: false`、`enableDuolingo: false`、`enableGatheringReminder: false`、`enabledWisdomTraditions: []`、`daytimeCheckInHours: [13, 19]`，且絕不會繼承第 1 戶的 `env` 變數）：
  - `caregiverName` / `gatheringPlaceName` / `elderProfileHint`
  - `hasCaregiver`、`enableDuolingo`、`enableMealCheckIn`、`enableGatheringReminder`
  - `gatheringWeekdays`（`0`–`6`，週日到週六）
  - `enabledWisdomTraditions`（`"quran"` / `"bible"` / `"sutra"` 子集合）
  - `daytimeCheckInHours`（`0`–`23`，`8` 代表 `08:30` 晨間窗口）
- 不放醫療診斷、完整地址、財務資訊、證件號碼、OAuth 或任何 secrets。

```sql
UPDATE households
SET
  persona = :persona,
  family_facts = :family_facts,
  settings_json = '{"hasCaregiver":false,"gatheringPlaceName":"向日葵日照中心","enableGatheringReminder":true,"gatheringWeekdays":[2],"daytimeCheckInHours":[8,13,19]}'
WHERE id = :household_id;
```

**為什麼 persona 放在 household，不放在全域 prompt？**

每個家庭的說話方式與敏感邊界不同。放在 household 可以讓 prompt 依家庭切換，不會讓 A 家的背景影響 B 家。

### Step 6：啟用前測試

正式解除暫停前，至少完成以下測試：

- Caregiver 在 Telegram 傳 `狀態`，確認 household、角色、出題時間正確。
- Caregiver 傳 `立即出題`，確認長輩通道收到題目。
- 長輩回覆一則文字或語音，確認 session 與 chat turns 寫入同一個 `household_id`。
- 若長輩使用語音，確認 caregiver 只在 Telegram 收到語音轉送。
- 觸發週摘要測試時，只有該家庭 caregiver 收到摘要。
- 檢查 logs 不應出現其他 household id、LINE token、Telegram token 或完整使用者識別碼。

### Step 7：正式啟用

測試完成後解除暫停：

```sql
UPDATE households
SET paused = 0
WHERE id = :household_id;
```

啟用後告知主要照護者：

- 每天出題時間。
- 一般家庭預設沒有 19:00 提醒。
- 若長輩只用 LINE，每天主動推播成本會從 LINE quota 扣除。
- 照護者通知會固定走 Telegram。
- 若要暫停，可由 admin 傳 `暫停`。

### Step 8：VIP 提醒開通（可選）

只有在明確付費或人工核准後才可啟用：

```sql
UPDATE households
SET
  reminder_enabled = 1,
  reminder_hour = 19,
  billing_tier = 'vip'
WHERE id = :household_id;
```

驗證：

- `runScheduled()` 只應 enqueue `remindVipIfUnanswered` 給 `reminder_enabled = 1` 且 `paused = 0` 的家庭。
- VIP 家庭若長輩只有 LINE，成本模型必須把第二則 LINE push 算進該方案。

### Step 9：營運交接檢查表

- [ ] Household 已建立且 `id` 已記錄在營運台帳。
- [ ] Caregiver Telegram member 已建立，且 `can_admin = 1`。
- [ ] Elder member 至少有一個可用通道。
- [ ] 出題時間、VIP 提醒、billing tier 已確認。
- [ ] Persona / family facts 已過濾敏感資訊。
- [ ] `立即出題` 測試成功。
- [ ] 長輩回覆測試成功。
- [ ] Caregiver Telegram 通知測試成功。
- [ ] `paused = 0` 已設定。
- [ ] 營運台帳沒有保存 secrets 或不必要個資。

### Rollback：新家庭上線後要停用

若新家庭測試失敗或照護者要求暫停，先停用 household，不刪資料：

```sql
UPDATE households
SET paused = 1
WHERE id = :household_id;
```

**為什麼不直接刪除？**

刪除會讓 sessions、chat turns、api usage 失去追溯來源，也可能破壞日後查帳或客服排錯。先暫停比較安全；若真的要刪除，應另開資料保留與刪除流程。
