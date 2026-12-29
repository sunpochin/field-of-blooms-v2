#!/usr/bin/env bash
# 檔案用途：手動匯入一張老照片至 R2 永久區（photos/<householdId>/）並在 D1 atomically 建立懷舊題與家庭歸屬。
# 所在層：scripts；離線維運匯入工具（與 LINE 1 對 1 一鍵新增照片共用同一套 R2 prefix 與隔離契約）。
# 主要關聯：src/config/r2Keys.ts、src/db/repo.ts、scripts/check-r2-lifecycle.ts。
#
# 把一張老照片變成一則照片懷舊題：上傳 R2（正本留在你的 iCloud，這裡只放服務用副本）
# 並在 D1 建一筆 prompts 資料＋ config 歸屬紀錄（prompt_household:<id>）。
#
# 用法：
#   bash scripts/import-photo.sh <照片路徑> "<要問的問題>" ["<追問句>"] ["<household_id>"]
#
# 範例：
#   bash scripts/import-photo.sh \
#     "$HOME/Library/Mobile Documents/com~apple~CloudDocs/field-of-blooms-memory/photos/waipo-1960.jpg" \
#     "這張照片裡的人是誰呀？是在哪裡拍的？用語音說就可以了 🎤" \
#     "照片裡除了外婆還有誰？妳還記得那天發生什麼事嗎？" \
#     1
set -euo pipefail

PHOTO="${1:?用法：bash scripts/import-photo.sh <照片路徑> \"<問題>\" [\"<追問句>\"] [\"<household_id>\"]}"
QUESTION="${2:?請提供要問的問題（第二個參數）}"
FOLLOW_UP="${3:-這張照片讓妳想起什麼？}"
HOUSEHOLD_ID="${4:-1}"

if [ ! -f "$PHOTO" ]; then
  echo "找不到照片：$PHOTO" >&2
  exit 1
fi

if ! [[ "$HOUSEHOLD_ID" =~ ^[1-9][0-9]*$ ]]; then
  echo "household_id 必須為正整數：$HOUSEHOLD_ID" >&2
  exit 1
fi

# LINE Messaging API image 訊息僅支援 JPG/JPEG 與 PNG，先在匯入端攔截避免題目發出變成破圖。
RAW_EXT="${PHOTO##*.}"
EXT=$(printf '%s' "$RAW_EXT" | tr '[:upper:]' '[:lower:]')
case "$EXT" in
  jpg|jpeg|png) ;;
  *)
    echo "不支援的副檔名：.${RAW_EXT}（LINE 僅支援 jpg / jpeg / png）" >&2
    exit 1
    ;;
esac

# 使用 UUID 避免公開 R2 老照片網址被時間戳枚舉；若環境缺 uuidgen 則退回時間戳＋PID。
RAND_ID=$(uuidgen 2>/dev/null | tr '[:upper:]' '[:lower:]' || printf '%s-%s' "$(date +%s)" "$$")
KEY="photos/${HOUSEHOLD_ID}/$(date +%Y-%m-%d)-${RAND_ID}.${EXT}"

# 防誤刪安全閥：確保匯入目標嚴格落在永久區 photos/<householdId>/，絕對不得落入 90 天會過期的前綴。
case "$KEY" in
  photos/${HOUSEHOLD_ID}/*) ;;
  *)
    echo "拒絕上傳：R2 key 未位於永久區 photos/${HOUSEHOLD_ID}/：$KEY" >&2
    exit 1
    ;;
esac
case "$KEY" in
  voice/*|tts/*|mailbox/*)
    echo "拒絕上傳：R2 key 誤落入 90 天自動刪除前綴：$KEY" >&2
    exit 1
    ;;
esac

# ⚠️ 維運安全檢查：expire-voice-90d 規則「僅能」套用於 voice/、tts/、mailbox/，
# 絕對不可套用於全 bucket（空 prefix）或 photos/，否則老照片懷舊題會在 90 天後自動刪除變成死圖。
# 本腳本不會自動修改線上 R2 lifecycle；匯入前請先用唯讀檢查確認設定安全：
#   npx tsx scripts/check-r2-lifecycle.ts --example
#   npx tsx scripts/check-r2-lifecycle.ts --file <匯出的-lifecycle.json>

echo "上傳中：$PHOTO → R2 key: $KEY"
npx wrangler r2 object put "field-of-blooms-voice/${KEY}" --file "$PHOTO" --remote

PUBLIC_BASE="${VOICE_PUBLIC_BASE_URL:?請先設定 VOICE_PUBLIC_BASE_URL 環境變數（例如 https://<your-r2-public-domain>）}"
PUBLIC_BASE="${PUBLIC_BASE%/}"
IMAGE_URL="${PUBLIC_BASE}/${KEY}"

# SQL 單引號跳脫
Q_ESCAPED=$(printf '%s' "$QUESTION" | sed "s/'/''/g")
F_ESCAPED=$(printf '%s' "$FOLLOW_UP" | sed "s/'/''/g")

TMP_SQL=$(mktemp)
trap 'rm -f "$TMP_SQL"' EXIT
cat > "$TMP_SQL" <<SQL
-- Cloudflare D1 wrangler d1 execute --remote 不接受顯式 BEGIN/COMMIT，直接以單檔依序執行。
INSERT INTO prompts (category, text_zh, follow_up_zh, image_url, active)
VALUES ('photo', '$Q_ESCAPED', '$F_ESCAPED', '$IMAGE_URL', 1);
INSERT INTO config (key, value)
VALUES ('prompt_household:' || last_insert_rowid(), '$HOUSEHOLD_ID')
ON CONFLICT(key) DO UPDATE SET value = excluded.value;
SQL

npx wrangler d1 execute field-of-blooms --remote --file "$TMP_SQL"

echo "✅ 照片題已加入家庭 #${HOUSEHOLD_ID} 題庫（永久區 photos/${HOUSEHOLD_ID}/）"
echo "   圖片網址：$IMAGE_URL"
