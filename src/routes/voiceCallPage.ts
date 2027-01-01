// 檔案用途：產生高對比、大字體且支援響鈴、家人語音留言播放與雙向語音通話的客廳平板 PWA 頁面與 Manifest。
// 所在層：src/routes；由 src/routes/voiceCall.ts 驗證密碼後回傳給長輩客廳平板使用。
// 主要關聯：src/routes/voiceCall.ts、src/voice/voiceCallRoom.ts、src/domain/familyMailbox.ts。

// 內嵌小花田 SVG 圖示（無外部 CDN 依賴），供 iPad 主畫面 PWA 與分頁圖示共用。
const VOICE_CALL_ICON_DATA_URI =
  "data:image/svg+xml," +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 180 180">' +
      '<rect width="180" height="180" rx="40" fill="#236b43"/>' +
      '<circle cx="90" cy="54" r="21" fill="#ffffff"/>' +
      '<circle cx="126" cy="90" r="21" fill="#ffffff"/>' +
      '<circle cx="90" cy="126" r="21" fill="#ffffff"/>' +
      '<circle cx="54" cy="90" r="21" fill="#ffffff"/>' +
      '<circle cx="66" cy="66" r="20" fill="#ffffff"/>' +
      '<circle cx="114" cy="66" r="20" fill="#ffffff"/>' +
      '<circle cx="66" cy="114" r="20" fill="#ffffff"/>' +
      '<circle cx="114" cy="114" r="20" fill="#ffffff"/>' +
      '<circle cx="90" cy="90" r="24" fill="#f59e0b"/>' +
      "</svg>"
  )

export const renderVoiceCallManifest = (): string =>
  JSON.stringify(
    {
      id: "/call",
      name: "小花田電話",
      short_name: "小花田",
      start_url: "/call",
      scope: "/call",
      display: "standalone",
      background_color: "#fbf8f1",
      theme_color: "#2f6f4e",
      icons: [
        {
          src: VOICE_CALL_ICON_DATA_URI,
          sizes: "any",
          type: "image/svg+xml",
          purpose: "any"
        }
      ]
    },
    null,
    2
  )

// 回傳單頁無外部 CDN 依賴的 PWA HTML：內含 Web Audio 16kHz 降採樣錄音（AudioWorklet + ScriptProcessor 備援）、
// 24kHz 無縫排程播放、Barge-in 立即清佇列、Wake Lock、一次性配對畫面與自動重連待機。
// 傳入 nonce 時掛載於 <style> 與 <script>，配合 CSP 關閉 'unsafe-inline'；未傳入時維持向後相容。
export const renderVoiceCallHtml = (cspNonce?: string): string => {
  const nonceAttr = cspNonce ? ` nonce="${cspNonce}"` : ""
  return `<!doctype html>
<html lang="zh-Hant">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover" />
  <meta name="referrer" content="no-referrer" />
  <meta name="apple-mobile-web-app-capable" content="yes" />
  <meta name="apple-mobile-web-app-title" content="小花田電話" />
  <meta name="apple-mobile-web-app-status-bar-style" content="default" />
  <title>小花田電話</title>
  <link rel="icon" type="image/svg+xml" href="${VOICE_CALL_ICON_DATA_URI}" />
  <link rel="manifest" href="/call/manifest.webmanifest" />
  <style${nonceAttr}>
    :root {
      --bg: #fbf8f1;
      --card: #ffffff;
      --ink: #1e2a22;
      --muted: #54665a;
      --green: #236b43;
      --green-light: #e5f4ea;
      --red: #b42318;
      --amber: #9a5b13;
      --border: #dfd8c8;
    }
    * { box-sizing: border-box; -webkit-tap-highlight-color: transparent; }
    html, body {
      margin: 0;
      padding: 0;
      min-height: 100%;
      background: var(--bg);
      color: var(--ink);
      font-family: -apple-system, BlinkMacSystemFont, "Noto Sans TC", "PingFang TC", sans-serif;
    }
    body.ringing {
      animation: pulseBg 1s ease-in-out infinite;
    }
    @keyframes pulseBg {
      0%, 100% { background: #eef9f0; }
      50% { background: #b7e7c7; }
    }
    .shell {
      min-height: 100vh;
      min-height: 100dvh;
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      padding: max(28px, env(safe-area-inset-top)) max(20px, env(safe-area-inset-right)) max(24px, env(safe-area-inset-bottom)) max(20px, env(safe-area-inset-left));
      max-width: 720px;
      margin: 0 auto;
    }
    .top-bar {
      display: flex;
      justify-content: space-between;
      align-items: center;
      font-size: 20px;
      color: var(--muted);
      gap: 12px;
    }
    .pill {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      padding: 8px 16px;
      border-radius: 999px;
      background: var(--card);
      border: 2px solid var(--border);
      font-weight: 600;
    }
    .pill.audio-ok {
      background: var(--green-light);
      color: var(--green);
      border-color: #b7dfc4;
    }
    .pill.audio-warn {
      background: #fef3c7;
      color: var(--amber);
      border-color: #f59e0b;
      cursor: pointer;
    }
    .dot {
      width: 14px;
      height: 14px;
      border-radius: 50%;
      background: #9ca3af;
    }
    .dot.online { background: #16a34a; }
    .dot.calling { background: #ea580c; }
    .panel {
      display: none;
      flex-direction: column;
      align-items: center;
      text-align: center;
      gap: 24px;
      margin: auto 0;
      padding: 28px 20px;
      background: var(--card);
      border: 2px solid var(--border);
      border-radius: 32px;
      box-shadow: 0 12px 32px rgba(30, 42, 34, 0.08);
    }
    .panel.active { display: flex; }
    .avatar {
      font-size: 84px;
      line-height: 1;
    }
    .headline {
      margin: 0;
      font-size: clamp(36px, 6vw, 48px);
      line-height: 1.25;
      font-weight: 800;
      letter-spacing: 0.02em;
      text-wrap: balance;
    }
    .subtext {
      margin: 0;
      font-size: clamp(22px, 3.6vw, 28px);
      line-height: 1.45;
      color: var(--muted);
      text-wrap: pretty;
    }
    .timer {
      font-size: 40px;
      font-weight: 800;
      font-variant-numeric: tabular-nums;
      color: var(--green);
    }
    .btn {
      width: 100%;
      min-height: 96px;
      padding: 20px 28px;
      border: none;
      border-radius: 28px;
      font-size: clamp(28px, 4.5vw, 34px);
      font-weight: 800;
      cursor: pointer;
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 12px;
      transition: transform 0.08s ease;
      touch-action: manipulation;
    }
    .btn:active { transform: scale(0.98); }
    .btn:focus-visible {
      outline: 4px solid #f59e0b;
      outline-offset: 4px;
    }
    .btn:disabled {
      opacity: 0.7;
      cursor: not-allowed;
    }
    .btn-primary { background: var(--green); color: #ffffff; }
    /* 待機頁主動撥打鍵強化對比與點擊面積，讓長輩在客廳遠距離一眼看清並輕鬆按下。 */
    .btn-callout {
      min-height: 124px;
      font-size: clamp(30px, 5vw, 40px);
      background: #175933;
      color: #ffffff;
      border: 3px solid #0f3f23;
      box-shadow: 0 8px 20px rgba(15, 63, 35, 0.28);
    }
    .btn-danger { background: var(--red); color: #ffffff; }
    .btn-secondary {
      min-height: 72px;
      font-size: 24px;
      background: #f2ede2;
      color: var(--ink);
      border: 2px solid var(--border);
    }
    .btn-small {
      width: auto;
      min-height: 56px;
      padding: 12px 22px;
      border-radius: 999px;
      font-size: 20px;
      font-weight: 700;
      background: var(--green-light);
      color: var(--green);
      border: 2px solid #b7dfc4;
    }
    .standby-tools {
      display: flex;
      flex-wrap: wrap;
      justify-content: center;
      gap: 12px;
    }
    /* 防詐安心識別徽章與音訊提示條採高對比大字，讓長輩遠看就能安心分辨這是家人專屬安裝的電話。 */
    .trust-badge {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 8px;
      padding: 10px 20px;
      border-radius: 999px;
      background: var(--green-light);
      color: #164e2f;
      border: 2px solid #86c89d;
      font-size: clamp(18px, 3vw, 22px);
      font-weight: 800;
      line-height: 1.35;
    }
    .audio-hint-banner {
      width: 100%;
      padding: 14px 18px;
      border-radius: 20px;
      background: #fef3c7;
      color: #78350f;
      border: 2px solid #f59e0b;
      font-size: clamp(18px, 2.8vw, 21px);
      font-weight: 700;
      line-height: 1.45;
      cursor: pointer;
    }
    .audio-hint-banner.hidden { display: none; }
    .storage-warning {
      width: 100%;
      display: flex;
      flex-direction: column;
      gap: 10px;
      padding: 14px 18px;
      border-radius: 20px;
      background: #fef2f2;
      color: #7f1d1d;
      border: 2px solid #dc2626;
      font-size: clamp(17px, 2.6vw, 20px);
      font-weight: 700;
      line-height: 1.45;
    }
    .storage-warning.hidden { display: none; }
    .setup-form {
      width: 100%;
      display: flex;
      flex-direction: column;
      gap: 16px;
      text-align: left;
    }
    .setup-field {
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .setup-label {
      font-size: 20px;
      font-weight: 700;
      color: var(--ink);
    }
    .setup-input {
      width: 100%;
      padding: 16px 18px;
      border-radius: 18px;
      border: 2px solid #b8c2b9;
      background: #ffffff;
      color: var(--ink);
      font-size: 20px;
      line-height: 1.4;
    }
    .setup-input:focus {
      outline: 4px solid #f59e0b;
      outline-offset: 2px;
      border-color: var(--green);
    }
    .setup-status {
      margin: 0;
      min-height: 28px;
      font-size: 20px;
      font-weight: 700;
      line-height: 1.4;
      color: var(--red);
      text-align: center;
    }
    /* 家人語音留言卡採暖橘高對比配色（與綠色通話鈕、紅色掛斷鈕明確區分），字體放大且不閃爍以免干擾長輩。 */
    .mailbox-card {
      display: none;
      width: 100%;
      flex-direction: column;
      gap: 14px;
      padding: 20px;
      border-radius: 28px;
      background: #fff7ed;
      border: 3px solid #c2410c;
      text-align: center;
    }
    .mailbox-card.active { display: flex; }
    .btn-mailbox {
      min-height: 112px;
      flex-direction: column;
      gap: 6px;
      background: #9a3412;
      color: #ffffff;
      line-height: 1.3;
    }
    .btn-mailbox-title {
      font-size: clamp(26px, 4.4vw, 34px);
      font-weight: 800;
    }
    .btn-mailbox-action {
      font-size: clamp(20px, 3.2vw, 24px);
      font-weight: 700;
      opacity: 0.96;
    }
    .mailbox-status {
      margin: 0;
      font-size: 20px;
      line-height: 1.4;
      color: #433227;
      font-weight: 600;
    }
    .mailbox-status.error {
      color: var(--red);
    }
    .btn-mailbox-dismiss {
      min-height: 64px;
      font-size: 22px;
      border-radius: 20px;
    }
    .btn-mailbox-replay {
      display: none;
      background: #ffedd5;
      color: #9a3412;
      border-color: #fdba74;
    }
    .btn-mailbox-replay.active { display: inline-flex; }
    .footer {
      display: flex;
      justify-content: space-between;
      align-items: center;
      font-size: 16px;
      color: var(--muted);
      padding-top: 16px;
    }
    .wave {
      width: 120px;
      height: 120px;
      border-radius: 50%;
      background: var(--green-light);
      border: 6px solid var(--green);
      display: flex;
      align-items: center;
      justify-content: center;
      font-size: 54px;
      animation: breathe 1.8s ease-in-out infinite;
    }
    @keyframes breathe {
      0%, 100% { transform: scale(1); }
      50% { transform: scale(1.08); }
    }
    /* 來電時讓電話圖示左右搖晃，讓長輩在客廳遠處一眼就知道電話在響。 */
    #panelRinging .wave {
      animation: ringShake 0.75s ease-in-out infinite;
    }
    @keyframes ringShake {
      0%, 100% { transform: scale(1) rotate(0deg); }
      15% { transform: scale(1.1) rotate(-14deg); }
      30% { transform: scale(1.1) rotate(14deg); }
      45% { transform: scale(1.1) rotate(-10deg); }
      60% { transform: scale(1.1) rotate(10deg); }
      75% { transform: scale(1.04) rotate(0deg); }
    }
  </style>
</head>
<body>
  <div class="shell">
    <div class="top-bar">
      <div class="pill">
        <span id="connDot" class="dot"></span>
        <span id="connText">正在連線…</span>
      </div>
      <div class="pill audio-warn" id="audioUnlockBadge" role="button" tabindex="0">🔇 點一下開啟聲音</div>
    </div>

    <section id="panelSetup" class="panel">
      <div class="avatar">🔑</div>
      <h1 class="headline">家人首次設定小花田電話</h1>
      <p class="subtext">只需貼上一次 <strong>/call?token=...</strong> 連結或輸入配對密碼；儲存後從 iPad 主畫面重開都會自動連線，不會再出現錯誤。</p>
      <form id="setupForm" class="setup-form" novalidate>
        <div class="setup-field">
          <label class="setup-label" for="setupInput">配對連結或密碼</label>
          <input id="setupInput" class="setup-input" type="password" placeholder="貼上完整 /call?token=... 連結，或輸入配對密碼" autocomplete="off" autocapitalize="off" spellcheck="false" />
        </div>
        <div class="setup-field">
          <label class="setup-label" for="setupHousehold">家庭編號（預設 1）</label>
          <input id="setupHousehold" class="setup-input" type="number" min="1" step="1" value="1" inputmode="numeric" />
        </div>
        <p id="setupStatus" class="setup-status" role="status" aria-live="polite"></p>
        <button id="btnSaveSetup" class="btn btn-primary" type="submit">儲存並連線</button>
      </form>
    </section>

    <section id="panelStandby" class="panel">
      <div class="trust-badge">🛡️ 家人專屬安裝・安全安心電話（不是詐騙）</div>
      <div class="avatar">🌼</div>
      <h1 class="headline">小花田待命中</h1>
      <div id="audioHintBanner" class="audio-hint-banner" role="button" tabindex="0">🔇 點一下螢幕任意處或「測試鈴聲」，就能開啟來電響鈴聲音</div>
      <div id="storageWarning" class="storage-warning hidden" role="alert">
        <span id="storageWarningText">無法將配對密碼永久儲存到此裝置（可能處於無痕模式或空間已滿）。本次仍可通話，但重新整理後需再配對一次。</span>
        <button id="btnReopenSetup" class="btn btn-secondary btn-small" type="button">重新設定配對</button>
      </div>
      <div id="mailboxCard" class="mailbox-card" role="region" aria-label="家人語音留言">
        <button id="btnPlayMailbox" class="btn btn-mailbox" type="button">
          <span id="mailboxTitle" class="btn-mailbox-title">家人留了一段語音給您 💌</span>
          <span id="mailboxAction" class="btn-mailbox-action">▶️ 點一下播放</span>
        </button>
        <p id="mailboxStatus" class="mailbox-status" role="status" aria-live="polite"></p>
        <button id="btnDismissMailbox" class="btn btn-secondary btn-mailbox-dismiss" type="button">收起</button>
      </div>
      <p id="standbySubtext" class="subtext">平時放在客廳桌上看著就好，想聊天時隨時按下面綠色大按鈕。</p>
      <button id="btnCallOut" class="btn btn-primary btn-callout" type="button">想跟小花田聊天 📞</button>
      <div class="standby-tools">
        <button id="btnReplayMailbox" class="btn btn-small btn-mailbox-replay" type="button">💌 再聽剛剛的留言</button>
        <button id="btnTestSound" class="btn btn-small" type="button">🔔 測試鈴聲 / 開啟聲音</button>
      </div>
    </section>

    <section id="panelRinging" class="panel">
      <div class="trust-badge">🛡️ 家人設定的小花田・安心接聽</div>
      <div class="wave">📞</div>
      <h1 class="headline">小花田打電話來囉！</h1>
      <p id="ringReason" class="subtext">來跟您聊聊天</p>
      <button id="btnAnswer" class="btn btn-primary" type="button">📞 接聽小花田</button>
      <button id="btnDecline" class="btn btn-secondary" type="button">晚點再說</button>
    </section>

    <section id="panelInCall" class="panel">
      <div class="trust-badge">🛡️ 家人安心陪伴通話中</div>
      <div class="wave" id="callWave">🌼</div>
      <h1 class="headline" id="callStatusTitle">小花田正在說話…</h1>
      <div class="timer" id="callTimer">00:00</div>
      <p class="subtext" id="callHint">直接對著平板說話就可以囉，不用按任何鍵</p>
      <button id="btnHangup" class="btn btn-danger" type="button">掛斷電話</button>
    </section>

    <section id="panelError" class="panel">
      <div class="avatar">⚠️</div>
      <h1 class="headline">連線暫時中斷</h1>
      <p id="errorMessage" class="subtext">請確認網路連線或請家人重新整理此頁面。</p>
      <button id="btnBackStandby" class="btn btn-secondary" type="button">回到待機畫面</button>
    </section>

    <div class="footer">
      <span>小花田客廳語音電話</span>
      <span id="latencyBadge">延遲: -- ms</span>
    </div>
  </div>

  <script${nonceAttr}>
    (function () {
      var SPEAKER_KEY_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
      function sanitizeSpeakerKey(raw) {
        var s = String(raw || "").trim().toLowerCase();
        return SPEAKER_KEY_RE.test(s) && s !== "elder" ? s : "";
      }
      var params = new URLSearchParams(window.location.search);
      var tokenFromUrl = params.get("token");
      var hhFromUrl = params.get("household");
      var hasSpeakerInUrl = params.has("speaker") || params.has("profile");
      var speakerFromUrl = sanitizeSpeakerKey(params.get("speaker") || params.get("profile"));
      var speaker = "";
      var token = "";
      var household = "1";
      var storagePersistFailed = false;
      function persistAuth(nextToken, nextHousehold, nextSpeaker) {
        var cleanSpeaker = sanitizeSpeakerKey(nextSpeaker);
        var prevToken = null;
        var prevHh = null;
        var prevSpeaker = null;
        try {
          prevToken = localStorage.getItem("fob_voice_token");
          prevHh = localStorage.getItem("fob_voice_household");
          prevSpeaker = localStorage.getItem("fob_voice_speaker");
        } catch (e) {}
        try {
          localStorage.setItem("fob_voice_household", nextHousehold);
          localStorage.setItem("fob_voice_token", nextToken);
          // 同步持久化非預設 speaker，確保加入主畫面後以固定 start_url (/call) 重開 PWA 時不會靜默切回 elder。
          if (cleanSpeaker) localStorage.setItem("fob_voice_speaker", cleanSpeaker);
          else localStorage.removeItem("fob_voice_speaker");
          storagePersistFailed = false;
          return true;
        } catch (e) {
          // 寫入失敗時嘗試還原原本的值，避免只寫入一半導致新 token 配到舊 household 或舊 speaker。
          try {
            if (prevToken === null) localStorage.removeItem("fob_voice_token");
            else localStorage.setItem("fob_voice_token", prevToken);
            if (prevHh === null) localStorage.removeItem("fob_voice_household");
            else localStorage.setItem("fob_voice_household", prevHh);
            if (prevSpeaker === null) localStorage.removeItem("fob_voice_speaker");
            else localStorage.setItem("fob_voice_speaker", prevSpeaker);
          } catch (rollbackErr) {
            try {
              localStorage.removeItem("fob_voice_token");
              localStorage.removeItem("fob_voice_household");
              localStorage.removeItem("fob_voice_speaker");
            } catch (clearErr) {}
          }
          storagePersistFailed = true;
          return false;
        }
      }
      if (tokenFromUrl) {
        token = tokenFromUrl;
        household = hhFromUrl || "1";
        speaker = speakerFromUrl;
        persistAuth(token, household, speaker);
        // 不論寫入成功與否都清掉網址列密鑰，避免留在瀏覽紀錄或截圖；僅保留已通過白名單格式驗證的非預設 speaker 參數。
        var cleanPath = speaker ? "/call?speaker=" + encodeURIComponent(speaker) : "/call";
        try { window.history.replaceState(null, "", cleanPath); } catch (e) {}
      } else {
        try {
          token = localStorage.getItem("fob_voice_token") || "";
          household = hhFromUrl || localStorage.getItem("fob_voice_household") || "1";
          if (hasSpeakerInUrl) {
            speaker = speakerFromUrl;
            if (speaker) localStorage.setItem("fob_voice_speaker", speaker);
            else localStorage.removeItem("fob_voice_speaker");
          } else {
            speaker = sanitizeSpeakerKey(localStorage.getItem("fob_voice_speaker"));
          }
        } catch (e) {
          token = "";
          household = hhFromUrl || "1";
          speaker = hasSpeakerInUrl ? speakerFromUrl : "";
          storagePersistFailed = true;
        }
      }

      var connDot = document.getElementById("connDot");
      var connText = document.getElementById("connText");
      var audioUnlockBadge = document.getElementById("audioUnlockBadge");
      var audioHintBanner = document.getElementById("audioHintBanner");
      var storageWarning = document.getElementById("storageWarning");
      var btnReopenSetup = document.getElementById("btnReopenSetup");
      var setupForm = document.getElementById("setupForm");
      var setupInput = document.getElementById("setupInput");
      var setupHousehold = document.getElementById("setupHousehold");
      var setupStatus = document.getElementById("setupStatus");
      var btnSaveSetup = document.getElementById("btnSaveSetup");
      var standbySubtext = document.getElementById("standbySubtext");
      var ringReasonEl = document.getElementById("ringReason");
      var callStatusTitle = document.getElementById("callStatusTitle");
      var callTimerEl = document.getElementById("callTimer");
      var errorMessageEl = document.getElementById("errorMessage");
      var latencyBadge = document.getElementById("latencyBadge");
      var DEFAULT_STANDBY_SUBTEXT = "平時放在客廳桌上看著就好，想聊天時隨時按下面綠色大按鈕。";

      var panels = {
        setup: document.getElementById("panelSetup"),
        standby: document.getElementById("panelStandby"),
        ringing: document.getElementById("panelRinging"),
        inCall: document.getElementById("panelInCall"),
        error: document.getElementById("panelError")
      };

      var standbyWs = null;
      var standbyPingTimer = null;
      var standbyHeartbeatTimer = null;
      var standbyReconnectTimer = null;
      var lastHeartbeatSentAt = 0;
      var HEARTBEAT_INTERVAL_MS = 300000;
      var HEARTBEAT_MIN_GAP_MS = 60000;
      var standbyRetryDelay = 1000;
      var callWs = null;
      var callStarting = false;
      var callAttemptId = 0;
      var currentRingCallId = "";
      var wakeLock = null;
      var btnCallOut = document.getElementById("btnCallOut");
      var btnAnswer = document.getElementById("btnAnswer");
      var btnTestSound = document.getElementById("btnTestSound");
      var mailboxCard = document.getElementById("mailboxCard");
      var btnPlayMailbox = document.getElementById("btnPlayMailbox");
      var mailboxTitleEl = document.getElementById("mailboxTitle");
      var mailboxActionEl = document.getElementById("mailboxAction");
      var mailboxStatusEl = document.getElementById("mailboxStatus");
      var btnDismissMailbox = document.getElementById("btnDismissMailbox");
      var btnReplayMailbox = document.getElementById("btnReplayMailbox");

      var currentMailbox = null;
      var queuedMailbox = null;
      var lastMailbox = null;
      var mailboxAudio = null;
      var isMailboxPlaying = false;
      var activeMailboxPlayId = "";

      var audioCtx = null;
      var micStream = null;
      var micWorkletNode = null;
      var micScriptNode = null;
      var micSource = null;
      var nextPlayTime = 0;
      var activePlaybackSources = [];
      var ringtoneTimer = null;
      var ringTimeoutTimer = null;
      var ringPreviewActive = false;
      var activeRingControllers = [];
      var callTimerInterval = null;
      var callStartedAt = 0;

      // 經典雙音電話鈴聲節奏（響 0.65s + 停 0.20s + 響 0.65s，每 3 秒循環），90 秒未接自動回待機並提示未接來電。
      var RING_CYCLE_MS = 3000;
      var DEFAULT_RING_TIMEOUT_MS = 90000;
      var PREVIEW_RING_CYCLES = 3;

      function isSafeAudioUrl(raw) {
        if (typeof raw !== "string" || !raw.trim()) return false;
        try {
          var parsed = new URL(raw.trim(), window.location.href);
          return parsed.protocol === "https:" || parsed.protocol === "http:";
        } catch (e) {
          return false;
        }
      }

      function formatMailboxTime(ts) {
        var d = typeof ts === "number" && ts > 0 ? new Date(ts) : new Date();
        return String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0");
      }

      function formatMailboxDuration(ms) {
        if (typeof ms !== "number" || ms <= 0) return "";
        var sec = Math.max(1, Math.round(ms / 1000));
        if (sec < 60) return "約 " + sec + " 秒";
        var min = Math.floor(sec / 60);
        var rem = sec % 60;
        return rem > 0 ? "約 " + min + " 分 " + rem + " 秒" : "約 " + min + " 分鐘";
      }

      function formatMailboxMeta(item) {
        var timeText = formatMailboxTime(item.sentAt) + " 傳來";
        var durText = formatMailboxDuration(item.durationMs);
        return durText ? timeText + "（" + durText + "）" : timeText;
      }

      function renderMailboxCard(statusOverride, isError) {
        btnReplayMailbox.classList.toggle("active", Boolean(!currentMailbox && lastMailbox));
        if (!currentMailbox) {
          mailboxCard.classList.remove("active");
          mailboxStatusEl.textContent = "";
          mailboxStatusEl.className = "mailbox-status";
          return;
        }
        var label = currentMailbox.senderLabel || "家人";
        mailboxTitleEl.textContent = label + "留了一段語音給您 💌";
        if (isMailboxPlaying) {
          mailboxActionEl.textContent = "⏹ 播放中…（點一下停止）";
        } else if (isError) {
          mailboxActionEl.textContent = "🔁 再試一次";
        } else {
          mailboxActionEl.textContent = "▶️ 點一下播放";
        }
        mailboxStatusEl.textContent = statusOverride || formatMailboxMeta(currentMailbox);
        mailboxStatusEl.className = "mailbox-status" + (isError ? " error" : "");
        mailboxCard.classList.add("active");
      }

      function stopMailboxAudio(resetStatus) {
        if (mailboxAudio) {
          try {
            mailboxAudio.pause();
            mailboxAudio.currentTime = 0;
          } catch (e) {}
        }
        isMailboxPlaying = false;
        activeMailboxPlayId = "";
        if (resetStatus) {
          // 播放途中若有新留言排隊，手動停止後立即切換顯示新留言，避免新留言被卡在佇列裡看不到。
          if (queuedMailbox) {
            if (currentMailbox) lastMailbox = currentMailbox;
            currentMailbox = queuedMailbox;
            queuedMailbox = null;
          }
          renderMailboxCard("", false);
        }
      }

      function sendMailboxDismiss(messageId) {
        if (standbyWs && standbyWs.readyState === 1) {
          standbyWs.send(JSON.stringify({ type: "mailbox_voice_dismiss", messageId: messageId || "" }));
        }
      }

      function finishOrDismissMailbox(messageId, notifyServer) {
        var targetId = messageId || (currentMailbox ? currentMailbox.messageId : "");
        if (currentMailbox && (!targetId || currentMailbox.messageId === targetId)) {
          lastMailbox = currentMailbox;
          currentMailbox = null;
        }
        if (notifyServer && targetId) sendMailboxDismiss(targetId);
        if (queuedMailbox) {
          currentMailbox = queuedMailbox;
          queuedMailbox = null;
        }
        renderMailboxCard("", false);
      }

      function handleIncomingMailboxVoice(msg) {
        if (!isSafeAudioUrl(msg.audioUrl)) return;
        var item = {
          messageId: typeof msg.messageId === "string" && msg.messageId ? msg.messageId : String(Date.now()),
          audioUrl: msg.audioUrl.trim(),
          senderLabel: typeof msg.senderLabel === "string" && msg.senderLabel.trim() ? msg.senderLabel.trim() : "家人",
          durationMs: typeof msg.durationMs === "number" && msg.durationMs > 0 ? msg.durationMs : 0,
          sentAt: typeof msg.sentAt === "number" && msg.sentAt > 0 ? msg.sentAt : Date.now()
        };
        if (currentMailbox && currentMailbox.messageId === item.messageId) return;
        if (isMailboxPlaying) {
          // 播放中不硬切斷當前留言，等這則播完或按下停止再切換顯示新留言。
          queuedMailbox = item;
          return;
        }
        currentMailbox = item;
        lastMailbox = item;
        renderMailboxCard("", false);
      }

      function ensureMailboxAudio() {
        if (mailboxAudio) return mailboxAudio;
        // 直接使用原生 Audio 元素播放 R2 的 m4a 音檔，避免 fetch+decodeAudioData 受到跨網域 CORS 限制。
        var audio = new Audio();
        audio.preload = "none";
        audio.addEventListener("ended", function () {
          var finishedId = activeMailboxPlayId;
          isMailboxPlaying = false;
          activeMailboxPlayId = "";
          if (finishedId) {
            finishOrDismissMailbox(finishedId, true);
          } else {
            renderMailboxCard("", false);
          }
        });
        audio.addEventListener("error", function () {
          if (!isMailboxPlaying && !activeMailboxPlayId) return;
          isMailboxPlaying = false;
          activeMailboxPlayId = "";
          renderMailboxCard("這段語音暫時播不出來，可以再點一次，或請家人幫忙在 LINE 聽喔。", true);
        });
        mailboxAudio = audio;
        return audio;
      }

      function toggleMailboxPlayback() {
        if (!currentMailbox) return;
        if (isMailboxPlaying) {
          stopMailboxAudio(true);
          return;
        }
        // 避免測試鈴聲或殘留音效跟家人語音重疊。
        stopRingtone();
        var item = currentMailbox;
        var audio = ensureMailboxAudio();
        try {
          if (audio.src !== item.audioUrl) {
            audio.src = item.audioUrl;
          } else {
            audio.currentTime = 0;
          }
        } catch (e) {}
        activeMailboxPlayId = item.messageId;
        isMailboxPlaying = true;
        renderMailboxCard("正在播放家人語音，想停止就再點一下…", false);
        var playPromise;
        try {
          playPromise = audio.play();
        } catch (e) {
          isMailboxPlaying = false;
          activeMailboxPlayId = "";
          renderMailboxCard("這段語音暫時播不出來，可以再點一次，或請家人幫忙在 LINE 聽喔。", true);
          return;
        }
        if (playPromise && typeof playPromise.catch === "function") {
          playPromise.catch(function () {
            if (activeMailboxPlayId !== item.messageId) return;
            isMailboxPlaying = false;
            activeMailboxPlayId = "";
            renderMailboxCard("平板暫時沒辦法播放聲音，請再點一下上方按鈕重試喔。", true);
          });
        }
      }

      function showPanel(name) {
        document.body.classList.toggle("ringing", name === "ringing");
        Object.keys(panels).forEach(function (k) {
          panels[k].classList.toggle("active", k === name);
        });
      }

      function setConnState(state, label) {
        connDot.className = "dot" + (state ? " " + state : "");
        connText.textContent = label;
      }

      async function requestWakeLock() {
        try {
          if ("wakeLock" in navigator && !wakeLock) {
            wakeLock = await navigator.wakeLock.request("screen");
            wakeLock.addEventListener("release", function () { wakeLock = null; });
          }
        } catch (e) {}
      }

      document.addEventListener("visibilitychange", function () {
        if (document.visibilityState === "visible" && token) {
          requestWakeLock();
          // iPad 休眠喚醒後 WebSocket 可能已靜默斷線，若已關閉或關閉中直接重連以免乾等 backoff。
          if (!standbyWs || standbyWs.readyState > 1) {
            connectStandby();
          } else if (standbyWs.readyState === 1) {
            sendStandbyHeartbeat(standbyWs, false);
          }
        }
      });

      function syncAudioBadge() {
        var unlocked = Boolean(audioCtx && audioCtx.state === "running");
        audioUnlockBadge.className = "pill " + (unlocked ? "audio-ok" : "audio-warn");
        audioUnlockBadge.textContent = unlocked ? "🔊 聲音已開啟" : "🔇 點一下開啟聲音";
        audioHintBanner.classList.toggle("hidden", unlocked);
      }

      function ensureAudioContext() {
        if (!audioCtx) {
          var Ctx = window.AudioContext || window.webkitAudioContext;
          audioCtx = new Ctx();
          audioCtx.onstatechange = syncAudioBadge;
          // 播放 1 sample 靜音緩衝區，滿足 iOS/iPadOS Safari 首次互動後解鎖音訊硬體的要求。
          try {
            var silent = audioCtx.createBuffer(1, 1, 22050);
            var src = audioCtx.createBufferSource();
            src.buffer = silent;
            src.connect(audioCtx.destination);
            src.start(0);
          } catch (e) {}
        }
        if (audioCtx.state !== "running") {
          return audioCtx
            .resume()
            .then(function () {
              syncAudioBadge();
            })
            .catch(function () {
              syncAudioBadge();
            });
        }
        syncAudioBadge();
        return Promise.resolve();
      }

      // 在瀏覽器允許的任意第一次觸碰螢幕時就順便解鎖聲音，避免長輩忘了先按測試鈕而來電無聲。
      function unlockAudioOnGesture() {
        ensureAudioContext().then(function () {
          if (panels.ringing.classList.contains("active") && ringtoneTimer && activeRingControllers.length === 0) {
            playPhoneRingCycle();
          }
        });
      }
      document.addEventListener("pointerdown", unlockAudioOnGesture, { passive: true });
      document.addEventListener("touchstart", unlockAudioOnGesture, { passive: true, once: true });

      function playPhoneRingCycle() {
        if (!audioCtx || audioCtx.state !== "running") return;
        var baseTime = audioCtx.currentTime + 0.02;
        var masterGain = audioCtx.createGain();
        masterGain.gain.setValueAtTime(1, baseTime);
        masterGain.connect(audioCtx.destination);

        var nodes = [];
        var stopped = false;

        // 採用 440+480Hz 傳統話機基頻疊加 880+960Hz 高八度泛音並以 18Hz 振鈴調變：
        // 平板小喇叭對 500Hz 以下出力有限且長輩對高頻/低頻敏感度不同，加上泛音與抖動能模擬清亮「鈴鈴鈴」機械鈴聲。
        function scheduleRingBurst(startOffset, duration) {
          var t0 = baseTime + startOffset;
          var t1 = t0 + duration;

          var envGain = audioCtx.createGain();
          envGain.gain.setValueAtTime(0.0001, t0);
          envGain.gain.linearRampToValueAtTime(0.75, t0 + 0.02);
          envGain.gain.setValueAtTime(0.75, Math.max(t0 + 0.02, t1 - 0.03));
          envGain.gain.linearRampToValueAtTime(0.0001, t1);
          envGain.connect(masterGain);

          var tremoloGain = audioCtx.createGain();
          tremoloGain.gain.setValueAtTime(0.65, t0);
          tremoloGain.connect(envGain);

          var lfo = audioCtx.createOscillator();
          var lfoDepth = audioCtx.createGain();
          lfo.type = "sine";
          lfo.frequency.value = 18;
          lfoDepth.gain.value = 0.35;
          lfo.connect(lfoDepth);
          lfoDepth.connect(tremoloGain.gain);
          lfo.start(t0);
          lfo.stop(t1 + 0.02);
          nodes.push(lfo);

          [
            [440, 0.26],
            [480, 0.26],
            [880, 0.20],
            [960, 0.18]
          ].forEach(function (pair) {
            var osc = audioCtx.createOscillator();
            var toneGain = audioCtx.createGain();
            osc.type = "sine";
            osc.frequency.value = pair[0];
            toneGain.gain.value = pair[1];
            osc.connect(toneGain);
            toneGain.connect(tremoloGain);
            osc.start(t0);
            osc.stop(t1 + 0.02);
            nodes.push(osc);
          });
        }

        // 「鈴鈴鈴— 鈴鈴鈴—」兩段式來電鈴聲，貼近台灣市內家用電話聽覺習慣。
        scheduleRingBurst(0, 0.65);
        scheduleRingBurst(0.85, 0.65);

        try {
          if (navigator.vibrate) navigator.vibrate([650, 200, 650]);
        } catch (e) {}

        var controller = {
          stop: function () {
            if (stopped) return;
            stopped = true;
            try {
              var now = audioCtx ? audioCtx.currentTime : 0;
              masterGain.gain.cancelScheduledValues(now);
              masterGain.gain.setValueAtTime(masterGain.gain.value, now);
              masterGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.015);
              nodes.forEach(function (n) {
                try { n.stop(now + 0.02); } catch (e) {}
              });
              setTimeout(function () {
                try { masterGain.disconnect(); } catch (e) {}
              }, 40);
            } catch (e) {}
          }
        };
        activeRingControllers.push(controller);
        setTimeout(function () {
          activeRingControllers = activeRingControllers.filter(function (c) {
            return c !== controller;
          });
          if (!stopped) {
            try { masterGain.disconnect(); } catch (e) {}
          }
        }, 1650);
      }

      function startRingtone(timeoutMs) {
        stopRingtone();
        var maxMs =
          typeof timeoutMs === "number" && timeoutMs >= 5000
            ? timeoutMs
            : DEFAULT_RING_TIMEOUT_MS;

        ensureAudioContext()
          .then(function () {
            if (ringtoneTimer) playPhoneRingCycle();
          })
          .catch(function () {
            syncAudioBadge();
          });

        ringtoneTimer = setInterval(function () {
          ensureAudioContext()
            .then(function () {
              if (ringtoneTimer) playPhoneRingCycle();
            })
            .catch(function () {
              syncAudioBadge();
            });
        }, RING_CYCLE_MS);

        ringTimeoutTimer = setTimeout(function () {
          stopRingtone();
          currentRingCallId = "";
          var nowDate = new Date();
          var hh = String(nowDate.getHours()).padStart(2, "0");
          var mm = String(nowDate.getMinutes()).padStart(2, "0");
          standbySubtext.textContent =
            "剛剛 " + hh + ":" + mm + " 小花田有打電話來喔，想聊天隨時按下面綠色大按鈕！";
          showPanel("standby");
        }, maxMs);
      }

      function stopRingtone() {
        if (ringtoneTimer) {
          clearInterval(ringtoneTimer);
          ringtoneTimer = null;
        }
        if (ringTimeoutTimer) {
          clearTimeout(ringTimeoutTimer);
          ringTimeoutTimer = null;
        }
        ringPreviewActive = false;
        btnTestSound.textContent = "🔔 測試鈴聲 / 開啟聲音";
        // 接聽或掛斷當下必須立刻切斷進行中的振盪器，避免殘留鈴聲被麥克風收進並覆蓋小花田開場白。
        activeRingControllers.forEach(function (controller) {
          controller.stop();
        });
        activeRingControllers = [];
        try {
          if (navigator.vibrate) navigator.vibrate(0);
        } catch (e) {}
      }

      function toggleRingtonePreview() {
        if (ringPreviewActive) {
          stopRingtone();
          return;
        }
        stopRingtone();
        stopMailboxAudio(true);
        ringPreviewActive = true;
        btnTestSound.textContent = "🔕 停止測試鈴聲";
        var cyclesPlayed = 0;
        var runCycle = function () {
          cyclesPlayed++;
          ensureAudioContext()
            .then(function () {
              if (ringPreviewActive) playPhoneRingCycle();
            })
            .catch(function () {
              syncAudioBadge();
            });
        };
        runCycle();
        ringtoneTimer = setInterval(function () {
          if (!ringPreviewActive || cyclesPlayed >= PREVIEW_RING_CYCLES) {
            stopRingtone();
            return;
          }
          runCycle();
        }, RING_CYCLE_MS);
        requestWakeLock();
      }

      function flushPlayback() {
        activePlaybackSources.forEach(function (src) {
          try { src.stop(); } catch (e) {}
        });
        activePlaybackSources = [];
        if (audioCtx) nextPlayTime = audioCtx.currentTime;
      }

      function playPcm24kChunk(base64) {
        if (!audioCtx) return;
        var binary = atob(base64);
        var len = binary.length;
        var bytes = new Uint8Array(len);
        for (var i = 0; i < len; i++) bytes[i] = binary.charCodeAt(i);
        var view = new DataView(bytes.buffer);
        var sampleCount = Math.floor(len / 2);
        if (sampleCount === 0) return;

        var buffer = audioCtx.createBuffer(1, sampleCount, 24000);
        var channel = buffer.getChannelData(0);
        for (var s = 0; s < sampleCount; s++) {
          channel[s] = view.getInt16(s * 2, true) / 32768;
        }

        var source = audioCtx.createBufferSource();
        source.buffer = buffer;
        source.connect(audioCtx.destination);
        var startAt = Math.max(audioCtx.currentTime + 0.02, nextPlayTime);
        nextPlayTime = startAt + buffer.duration;
        activePlaybackSources.push(source);
        source.onended = function () {
          activePlaybackSources = activePlaybackSources.filter(function (x) { return x !== source; });
          if (activePlaybackSources.length === 0 && callWs) {
            callStatusTitle.textContent = "請您說，我在聽…";
          }
        };
        callStatusTitle.textContent = "小花田正在說話…";
        source.start(startAt);
      }

      function float32ToPcm16Base64(float32, inputRate) {
        var targetRate = 16000;
        var ratio = inputRate / targetRate;
        var outLen = Math.max(1, Math.floor(float32.length / ratio));
        var pcm = new Int16Array(outLen);
        for (var i = 0; i < outLen; i++) {
          var start = Math.floor(i * ratio);
          var end = Math.min(float32.length, Math.floor((i + 1) * ratio));
          var sum = 0;
          var count = 0;
          for (var j = start; j < end; j++) { sum += float32[j]; count++; }
          var sample = count > 0 ? sum / count : float32[start] || 0;
          var clamped = Math.max(-1, Math.min(1, sample));
          pcm[i] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
        }
        var bytes = new Uint8Array(pcm.buffer);
        var bin = "";
        for (var k = 0; k < bytes.length; k++) bin += String.fromCharCode(bytes[k]);
        return btoa(bin);
      }

      async function startMicCapture(attemptId) {
        await ensureAudioContext();
        if (attemptId !== callAttemptId) return false;
        var stream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true
          }
        });
        // 若等待權限或載入 Worklet 期間使用者已掛斷或重開新通話，只釋放這次的 local stream，不可呼叫全域 stopMicCapture() 誤砍新通話的麥克風。
        if (attemptId !== callAttemptId) {
          stream.getTracks().forEach(function (t) { t.stop(); });
          return false;
        }
        var source = audioCtx.createMediaStreamSource(stream);
        var inputRate = audioCtx.sampleRate;
        var buffered = [];
        var minSamples = Math.floor(inputRate * 0.1);

        var pushChunk = function (samples) {
          if (attemptId !== callAttemptId) return;
          for (var i = 0; i < samples.length; i++) buffered.push(samples[i]);
          if (buffered.length >= minSamples && callWs && callWs.readyState === 1) {
            var arr = new Float32Array(buffered);
            buffered = [];
            var b64 = float32ToPcm16Base64(arr, inputRate);
            callWs.send(JSON.stringify({ type: "audio", data: b64 }));
          }
        };

        if (audioCtx.audioWorklet && window.Blob) {
          var blobUrl = null;
          try {
            var workletCode =
              "class FobMicProcessor extends AudioWorkletProcessor {" +
              "  process(inputs) {" +
              "    var input = inputs[0] && inputs[0][0];" +
              "    if (input) this.port.postMessage(input);" +
              "    return true;" +
              "  }" +
              "}" +
              "registerProcessor('fob-mic-processor', FobMicProcessor);";
            blobUrl = URL.createObjectURL(new Blob([workletCode], { type: "application/javascript" }));
            await audioCtx.audioWorklet.addModule(blobUrl);
            if (attemptId !== callAttemptId) {
              try { source.disconnect(); } catch (e) {}
              stream.getTracks().forEach(function (t) { t.stop(); });
              return false;
            }
            stopMicCapture();
            micStream = stream;
            micSource = source;
            micWorkletNode = new AudioWorkletNode(audioCtx, "fob-mic-processor");
            micWorkletNode.port.onmessage = function (ev) { pushChunk(ev.data); };
            micSource.connect(micWorkletNode);
            micWorkletNode.connect(audioCtx.destination);
            return true;
          } catch (e) {
          } finally {
            if (blobUrl) URL.revokeObjectURL(blobUrl);
          }
        }

        if (attemptId !== callAttemptId) {
          try { source.disconnect(); } catch (e) {}
          stream.getTracks().forEach(function (t) { t.stop(); });
          return false;
        }
        stopMicCapture();
        micStream = stream;
        micSource = source;
        micScriptNode = audioCtx.createScriptProcessor(4096, 1, 1);
        micScriptNode.onaudioprocess = function (ev) {
          pushChunk(ev.inputBuffer.getChannelData(0));
        };
        micSource.connect(micScriptNode);
        micScriptNode.connect(audioCtx.destination);
        return true;
      }

      function stopMicCapture() {
        if (micWorkletNode) { try { micWorkletNode.disconnect(); } catch (e) {} micWorkletNode = null; }
        if (micScriptNode) { try { micScriptNode.disconnect(); } catch (e) {} micScriptNode = null; }
        if (micSource) { try { micSource.disconnect(); } catch (e) {} micSource = null; }
        if (micStream) {
          micStream.getTracks().forEach(function (t) { t.stop(); });
          micStream = null;
        }
      }

      function startCallTimer() {
        stopCallTimer();
        callStartedAt = Date.now();
        callTimerEl.textContent = "00:00";
        callTimerInterval = setInterval(function () {
          var sec = Math.floor((Date.now() - callStartedAt) / 1000);
          var mm = String(Math.floor(sec / 60)).padStart(2, "0");
          var ss = String(sec % 60).padStart(2, "0");
          callTimerEl.textContent = mm + ":" + ss;
        }, 1000);
      }

      function stopCallTimer() {
        if (callTimerInterval) {
          clearInterval(callTimerInterval);
          callTimerInterval = null;
        }
      }

      function buildWsUrl(mode, callId) {
        var proto = window.location.protocol === "https:" ? "wss:" : "ws:";
        var u = proto + "//" + window.location.host + "/call/ws?mode=" + encodeURIComponent(mode) +
          "&household=" + encodeURIComponent(household) +
          "&token=" + encodeURIComponent(token);
        if (callId) u += "&callId=" + encodeURIComponent(callId);
        if (speaker && speaker !== "elder") u += "&speaker=" + encodeURIComponent(speaker);
        return u;
      }

      function sendStandbyHeartbeat(ws, force) {
        if (!ws || ws.readyState !== 1) return;
        var now = Date.now();
        if (!force && now - lastHeartbeatSentAt < HEARTBEAT_MIN_GAP_MS) return;
        lastHeartbeatSentAt = now;
        try {
          ws.send(JSON.stringify({ type: "heartbeat" }));
        } catch (e) {}
      }

      function connectStandby() {
        if (!token) return;
        if (standbyReconnectTimer) {
          clearTimeout(standbyReconnectTimer);
          standbyReconnectTimer = null;
        }
        if (standbyWs) {
          try { standbyWs.close(); } catch (e) {}
          standbyWs = null;
        }
        setConnState("", "正在連線…");
        var ws = new WebSocket(buildWsUrl("standby"));
        standbyWs = ws;

        ws.onopen = function () {
          if (ws !== standbyWs) return;
          standbyRetryDelay = 1000;
          if (!callWs && !callStarting) setConnState("online", "待機連線中");
          requestWakeLock();
          // 另送獨立 heartbeat 喚醒 DO 更新最後心跳時間，避開 ping/pong 被 Cloudflare 邊緣自動回覆而不觸發 webSocketMessage 的坑。
          sendStandbyHeartbeat(ws, true);
          if (standbyPingTimer) clearInterval(standbyPingTimer);
          standbyPingTimer = setInterval(function () {
            if (ws.readyState === 1) ws.send(JSON.stringify({ type: "ping" }));
          }, 30000);
          if (standbyHeartbeatTimer) clearInterval(standbyHeartbeatTimer);
          standbyHeartbeatTimer = setInterval(function () {
            sendStandbyHeartbeat(ws, true);
          }, HEARTBEAT_INTERVAL_MS);
        };

        ws.onmessage = function (ev) {
          if (ws !== standbyWs) return;
          try {
            var msg = JSON.parse(ev.data);
            if (msg.type === "incoming_call" && !callWs && !callStarting) {
              stopMailboxAudio(true);
              currentRingCallId = msg.callId || "";
              standbySubtext.textContent = DEFAULT_STANDBY_SUBTEXT;
              ringReasonEl.textContent = msg.reason || "小花田想跟您說說話";
              showPanel("ringing");
              startRingtone(msg.ringTimeoutMs);
            } else if ((msg.type === "call_answered" || msg.type === "call_declined") && !callWs && !callStarting) {
              stopRingtone();
              showPanel("standby");
            } else if (msg.type === "mailbox_voice") {
              handleIncomingMailboxVoice(msg);
            } else if (msg.type === "mailbox_voice_dismissed") {
              if (queuedMailbox && (!msg.messageId || queuedMailbox.messageId === msg.messageId)) {
                queuedMailbox = null;
              }
              if (!isMailboxPlaying && currentMailbox && (!msg.messageId || currentMailbox.messageId === msg.messageId)) {
                finishOrDismissMailbox(msg.messageId || currentMailbox.messageId, false);
              }
            }
          } catch (e) {}
        };

        ws.onclose = function () {
          if (ws !== standbyWs) return;
          if (standbyPingTimer) { clearInterval(standbyPingTimer); standbyPingTimer = null; }
          if (standbyHeartbeatTimer) { clearInterval(standbyHeartbeatTimer); standbyHeartbeatTimer = null; }
          if (!token) return;
          if (!callWs && !callStarting) setConnState("", "重新連線中…");
          var waitMs = standbyRetryDelay;
          standbyRetryDelay = Math.min(15000, standbyRetryDelay * 2);
          standbyReconnectTimer = setTimeout(connectStandby, waitMs);
        };
      }

      async function beginCall(callId) {
        if (callWs || callStarting) return;
        var attemptId = ++callAttemptId;
        callStarting = true;
        btnCallOut.disabled = true;
        btnAnswer.disabled = true;
        standbySubtext.textContent = DEFAULT_STANDBY_SUBTEXT;
        stopRingtone();
        stopMailboxAudio(true);
        showPanel("inCall");
        callStatusTitle.textContent = "正在接通小花田…";
        setConnState("calling", "通話中");
        latencyBadge.textContent = "延遲: -- ms";

        try {
          await ensureAudioContext();
          var micOk = await startMicCapture(attemptId);
          if (!micOk || attemptId !== callAttemptId) {
            if (attemptId === callAttemptId) stopMicCapture();
            return;
          }
        } catch (err) {
          if (attemptId !== callAttemptId) return;
          callStarting = false;
          btnCallOut.disabled = false;
          btnAnswer.disabled = false;
          stopMicCapture();
          errorMessageEl.textContent = "需要麥克風權限才能跟小花田講電話，請允許瀏覽器使用麥克風。";
          showPanel("error");
          setConnState("online", "待機連線中");
          return;
        }

        var ws;
        try {
          ws = new WebSocket(buildWsUrl("call", callId));
        } catch (err) {
          cleanupCall(false);
          errorMessageEl.textContent = "無法建立語音通話連線，請稍後再試。";
          showPanel("error");
          return;
        }
        callWs = ws;
        callStarting = false;
        nextPlayTime = audioCtx ? audioCtx.currentTime : 0;

        ws.onmessage = function (ev) {
          if (ws !== callWs) return;
          try {
            var msg = JSON.parse(ev.data);
            if (msg.type === "call_connected") {
              startCallTimer();
              callStatusTitle.textContent = "小花田打招呼中…";
            } else if (msg.type === "audio" && msg.data) {
              playPcm24kChunk(msg.data);
            } else if (msg.type === "interrupted") {
              flushPlayback();
              callStatusTitle.textContent = "請您說，我在聽…";
            } else if (msg.type === "telemetry" && typeof msg.ttfaMs === "number") {
              latencyBadge.textContent = "延遲: " + msg.ttfaMs + " ms";
            } else if (msg.type === "turn_complete") {
              if (activePlaybackSources.length === 0) {
                callStatusTitle.textContent = "請您說，我在聽…";
              }
            } else if (msg.type === "call_ended") {
              cleanupCall(false);
            }
          } catch (e) {}
        };

        ws.onclose = function () { if (ws === callWs) cleanupCall(false); };
        ws.onerror = function () { if (ws === callWs) cleanupCall(false); };
      }

      function cleanupCall(graceful) {
        callAttemptId++;
        callStarting = false;
        btnCallOut.disabled = false;
        btnAnswer.disabled = false;
        if (callWs) {
          var ws = callWs;
          callWs = null;
          try {
            if (ws.readyState === 1 && graceful) ws.send(JSON.stringify({ type: "hangup" }));
            ws.close();
          } catch (e) {}
        }
        stopMicCapture();
        flushPlayback();
        stopCallTimer();
        currentRingCallId = "";
        setConnState(standbyWs && standbyWs.readyState === 1 ? "online" : "", standbyWs && standbyWs.readyState === 1 ? "待機連線中" : "正在連線…");
        showPanel("standby");
      }

      btnPlayMailbox.addEventListener("click", toggleMailboxPlayback);

      btnDismissMailbox.addEventListener("click", function () {
        var dismissedId = currentMailbox ? currentMailbox.messageId : "";
        stopMailboxAudio(false);
        finishOrDismissMailbox(dismissedId, true);
      });

      btnReplayMailbox.addEventListener("click", function () {
        if (!lastMailbox) return;
        currentMailbox = lastMailbox;
        renderMailboxCard("", false);
        toggleMailboxPlayback();
      });

      document.getElementById("btnTestSound").addEventListener("click", toggleRingtonePreview);

      audioUnlockBadge.addEventListener("click", function () {
        ensureAudioContext().then(requestWakeLock);
      });
      audioUnlockBadge.addEventListener("keydown", function (ev) {
        if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault();
          ensureAudioContext().then(requestWakeLock);
        }
      });

      document.getElementById("btnCallOut").addEventListener("click", function () {
        beginCall("");
      });

      document.getElementById("btnAnswer").addEventListener("click", function () {
        beginCall(currentRingCallId);
      });

      document.getElementById("btnDecline").addEventListener("click", function () {
        stopRingtone();
        if (standbyWs && standbyWs.readyState === 1) {
          standbyWs.send(JSON.stringify({ type: "decline_call", callId: currentRingCallId }));
        }
        currentRingCallId = "";
        showPanel("standby");
      });

      var AUTH_TIMEOUT_MS = 8000;

      function syncStorageWarning() {
        if (storageWarning) {
          storageWarning.classList.toggle("hidden", !storagePersistFailed);
        }
      }

      function fetchAuthWithTimeout(payload) {
        var controller = typeof AbortController === "function" ? new AbortController() : null;
        var timer = controller
          ? setTimeout(function () {
              controller.abort();
            }, AUTH_TIMEOUT_MS)
          : null;
        var options = {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload)
        };
        if (controller) options.signal = controller.signal;
        return fetch("/call/auth", options).finally(function () {
          if (timer !== null) clearTimeout(timer);
        });
      }

      function parseSetupInput(raw, fallbackHousehold, fallbackSpeaker) {
        var text = String(raw || "").trim();
        var hh = String(fallbackHousehold || "1").trim() || "1";
        var sp = sanitizeSpeakerKey(fallbackSpeaker);
        var isFullUrl = /^https?:\\/\\//i.test(text);
        var isCallPath = /^\\/call\\?/i.test(text);
        var isQueryOnly = text.charAt(0) === "?" && /(?:^\\?|&)token=/i.test(text);
        // 僅在輸入為完整 URL、/call? 路徑或 ?token= 查詢字串時解析參數，避免誤把含 token= 的純密碼清空。
        if (isFullUrl || isCallPath || isQueryOnly) {
          var withoutHash = text.split("#")[0];
          var queryIdx = withoutHash.indexOf("?");
          if (queryIdx >= 0) {
            var parsed = new URLSearchParams(withoutHash.slice(queryIdx + 1));
            var extractedToken = (parsed.get("token") || "").trim();
            if (extractedToken) {
              var extractedHh = (parsed.get("household") || "").trim();
              var extractedSpeaker = sanitizeSpeakerKey(parsed.get("speaker") || parsed.get("profile"));
              return {
                token: extractedToken,
                household: extractedHh || hh,
                speaker: extractedSpeaker
              };
            }
          }
        }
        return { token: text, household: hh, speaker: sp };
      }

      function clearSavedAuth() {
        token = "";
        speaker = "";
        storagePersistFailed = false;
        syncStorageWarning();
        try {
          localStorage.removeItem("fob_voice_token");
          localStorage.removeItem("fob_voice_household");
          localStorage.removeItem("fob_voice_speaker");
        } catch (e) {}
        if (standbyReconnectTimer) {
          clearTimeout(standbyReconnectTimer);
          standbyReconnectTimer = null;
        }
        if (standbyWs) {
          var oldWs = standbyWs;
          standbyWs = null;
          try { oldWs.close(); } catch (e) {}
        }
      }

      async function verifyAndSaveAuth(nextToken, nextHousehold, nextSpeaker) {
        var cleanToken = String(nextToken || "").trim();
        var hhNum = Number(nextHousehold);
        var cleanHousehold = Number.isInteger(hhNum) && hhNum >= 1 ? String(hhNum) : "1";
        var cleanSpeaker = sanitizeSpeakerKey(nextSpeaker);
        if (!cleanToken) {
          setupStatus.textContent = "請先貼上配對連結或輸入密碼喔。";
          return;
        }
        btnSaveSetup.disabled = true;
        setupStatus.textContent = "驗證中…";
        try {
          var res = await fetchAuthWithTimeout({
            token: cleanToken,
            household: Number(cleanHousehold)
          });
          if (res.ok) {
            token = cleanToken;
            household = cleanHousehold;
            speaker = cleanSpeaker;
            var saved = persistAuth(token, household, speaker);
            syncStorageWarning();
            setupStatus.textContent = "";
            // 若本機寫入失敗，保留輸入框內容以便使用者關閉無痕或修正後直接重試，不靜默丟棄密碼。
            if (saved) setupInput.value = "";
            ensureAudioContext().then(requestWakeLock);
            showPanel("standby");
            connectStandby();
            return;
          }
          if (res.status === 401) {
            setupStatus.textContent = "密碼不正確或家庭編號不符，請再確認一次。";
            return;
          }
          setupStatus.textContent = "伺服器暫時無法驗證，請稍後再試一次。";
        } catch (err) {
          if (err && err.name === "AbortError") {
            setupStatus.textContent = "驗證逾時，請確認 Wi-Fi 連線後再試一次。";
          } else {
            setupStatus.textContent = "網路暫時連不上，請確認 Wi-Fi 後再試一次。";
          }
        } finally {
          btnSaveSetup.disabled = false;
        }
      }

      async function bootstrapAuth() {
        setupHousehold.value = household || "1";
        syncStorageWarning();
        if (!token) {
          showPanel("setup");
          setConnState("", "等待家人配對");
          return;
        }
        showPanel("standby");
        setConnState("", "驗證連線中…");
        try {
          var res = await fetchAuthWithTimeout({
            token: token,
            household: Number(household) || 1
          });
          if (res.ok) {
            connectStandby();
            return;
          }
          if (res.status === 401) {
            clearSavedAuth();
            setupStatus.textContent = "配對密碼已更新或失效，請家人重新輸入連結或密碼。";
            showPanel("setup");
            setConnState("", "等待家人配對");
            return;
          }
        } catch (err) {
          // 暫時斷網、逾時或 5xx 時保留既有配對密碼，直接交給待機自動重連機制恢復。
        }
        connectStandby();
      }

      btnReopenSetup.addEventListener("click", function () {
        setupHousehold.value = household || "1";
        // 若先前由網址帶入的密鑰尚在記憶體中但本機寫入失敗，先回填輸入框讓家人直接重試儲存，無須重新尋找連結。
        if (token && !setupInput.value) setupInput.value = token;
        setupStatus.textContent = "若此裝置處於無痕模式，請先關閉無痕後再重新按「儲存並連線」。";
        showPanel("setup");
      });

      setupForm.addEventListener("submit", function (ev) {
        ev.preventDefault();
        var parsed = parseSetupInput(setupInput.value, setupHousehold.value, speaker);
        setupHousehold.value = parsed.household;
        verifyAndSaveAuth(parsed.token, parsed.household, parsed.speaker);
      });

      audioHintBanner.addEventListener("click", function () {
        ensureAudioContext().then(requestWakeLock);
      });
      audioHintBanner.addEventListener("keydown", function (ev) {
        if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault();
          ensureAudioContext().then(requestWakeLock);
        }
      });

      document.getElementById("btnHangup").addEventListener("click", function () {
        cleanupCall(true);
      });

      document.getElementById("btnBackStandby").addEventListener("click", function () {
        showPanel("standby");
      });

      bootstrapAuth();
    })();
  </script>
</body>
</html>
`
}
