<!--
檔案用途：記錄 Samsung Galaxy A55 專用小花田電話 Android App 的 Firebase 設定、安裝指令、One UI 檢查表與端到端驗收流程。
所在層：docs/；給維護者與家人實機部署使用，不包含任何真實金鑰或個資。
主要關聯：android/app/google-services.json.example、src/voice/fcmPush.ts、TECHNICAL.md。
-->

# Samsung Galaxy A55（Android）專用小花田電話設定手冊

這份手冊說明如何將備用 **Samsung Galaxy A55** 設定成「不用開著瀏覽器、鎖螢幕也會全螢幕響鈴」的小花田專用電話機。

## 1. 架構總覽

- **`:core`**（`android/core/`）：OkHttp WebSocket（`wss://<worker>/call/ws?mode=call`）+ `AudioRecord` 16kHz（硬體回音消除 `AcousticEchoCanceler`）+ `AudioTrack` 24kHz（收到 `interrupted` 立即清音實現 Barge-in）。
- **`:app`**（`android/app/`）：接收 **FCM HTTP v1 高優先 data-only** 推播，喚醒 `IncomingCallService` 並透過 Full-Screen Intent 跳出鎖螢幕高對比 `IncomingCallActivity`（合成雙音連續電話鈴聲 90 秒自動逾時）。
- **後端對齊**：
  - Wave 1（PR `#38` / `#33`）：D1 `push_devices` 表、`src/voice/fcmPush.ts`、`POST/DELETE /call/devices`、`POST /call/decline`。
  - Wave 2（`#36`）：串接 `triggerHouseholdVoiceRing`、DO `/internal/decline` 廣播與離線 LINE 備援。

## 2. 本機編譯與無線安裝至 Galaxy A55

```bash
export JAVA_HOME="/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home"
export ANDROID_HOME="$HOME/Library/Android/sdk"
export PATH="$JAVA_HOME/bin:$ANDROID_HOME/platform-tools:$PATH"

# 跑單元測試並產出 Debug APK（無 google-services.json 亦可編譯並測試本地響鈴）
./android/gradlew -p android :core:testDebugUnitTest :app:testDebugUnitTest :app:assembleDebug

# 首次使用無線偵錯需先配對（手機開啟「開發人員選項 → 無線偵錯 → 使用配對碼配對裝置」）：
adb pair <配對IP:PORT> <6位數配對碼>
adb connect <連線IP:PORT>
adb devices

# 透過無線 adb 安裝並啟動（將 <IP:PORT> 換成手機無線偵錯顯示的連線位址）
adb -s <IP:PORT> install -r android/app/build/outputs/apk/debug/app-debug.apk
adb -s <IP:PORT> shell am start -n com.sunpochin.fieldofblooms.call/.MainActivity
```

## 3. Firebase 推播設定（鎖螢幕真來電必做）

1. 到 Firebase Console 建立專案，新增 Android 應用程式，套件名稱填 **`com.sunpochin.fieldofblooms.call`**。
2. 下載 **`google-services.json`**，放到本機 **`android/app/google-services.json`**（已被 `.gitignore` 排除，嚴禁提交 Git）。
3. 到「專案設定 → 服務帳戶」產生私鑰 JSON，將下列三個值設進 Cloudflare Worker secrets：
   ```bash
   wrangler secret put FCM_PROJECT_ID
   wrangler secret put FCM_CLIENT_EMAIL
   wrangler secret put FCM_PRIVATE_KEY
   ```
4. 確認遠端 D1 已套用 `migrations/0010_push_devices.sql`（**執行 `npm run db:migrate:remote` 前須依 `AGENTS.md` 確認變更內容**）。
5. 重新執行 `./android/gradlew -p android :app:assembleDebug` 並重新安裝 APK，在 App 內「家人設定」填入 Worker 網址、家庭編號與 `VOICE_CALL_TOKEN` 後按「儲存並註冊裝置」。

## 4. Samsung Galaxy A55 One UI 必檢查設定

Samsung One UI 預設省電策略較積極，請務必完成這 4 項：

1. **電池不受限制**：App 主畫面點「設為電池不受限制」，或在 `設定 → 應用程式 → 小花田電話 → 電池` 選 **`不受限制`**。
2. **從不休眠應用程式**：`設定 → 裝置維護 → 電池 → 背景用量限制 → 從不休眠的應用程式`，加入 **小花田電話**。
3. **全螢幕來電顯示權限**：App 主畫面點「開啟全螢幕來電顯示」，允許顯示全螢幕通知（`USE_FULL_SCREEN_INTENT`）。
4. **麥克風與通知權限**：確認「允許」麥克風（僅使用 App 期間）與通知權限；安裝完成後若不再開發，可視需求重新開啟 Samsung「自動阻擋程式」。

## 5. 端到端驗收清單

- [ ] App 點「測試全螢幕響鈴畫面 🔔」→ 鎖螢幕下能聽到雙音電話鈴聲並看到大字體「接聽／掛斷」。
- [ ] App 填入 Worker 網址與密碼後按「立刻打給小花田 📞」→ 能即時聽到 Leda 問候、插話時會馬上停音。
- [ ] （Wave 2 `#36` 完成且 Firebase 就緒後）鎖螢幕待機 5 分鐘 → 從 LINE 傳 `打電話` → 手機自動亮起全螢幕響鈴 → 接聽對話 → 掛斷後確認 D1 `chat_turns` 已寫入記憶且 Worker logs 無對話原文與 token。
