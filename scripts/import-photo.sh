#!/usr/bin/env bash
# 把一張老照片變成一則照片懷舊題：上傳 R2（正本留在你的 iCloud，這裡只放服務用副本）
# 並在 D1 建一筆 prompts 資料。
#
# 用法：
#   bash scripts/import-photo.sh <照片路徑> "<要問的問題>" ["<追問句>"]
#
# 範例：
#   bash scripts/import-photo.sh \
#     "$HOME/Library/Mobile Documents/com~apple~CloudDocs/field-of-blooms-memory/photos/waipo-1960.jpg" \
#     "這張照片裡的人是誰呀？是在哪裡拍的？用語音說就可以了 🎤" \
#     "照片裡除了外婆還有誰？妳還記得那天發生什麼事嗎？"
set -euo pipefail

PHOTO="${1:?用法：bash scripts/import-photo.sh <照片路徑> \"<問題>\" [\"<追問句>\"]}"
QUESTION="${2:?請提供要問的問題（第二個參數）}"
FOLLOW_UP="${3:-這張照片讓妳想起什麼？}"

if [ ! -f "$PHOTO" ]; then
  echo "找不到照片：$PHOTO" >&2
  exit 1
fi

EXT="${PHOTO##*.}"
# 使用 UUID 避免公開 R2 老照片網址被時間戳枚舉；若環境缺 uuidgen 則退回時間戳＋PID。
RAND_ID=$(uuidgen 2>/dev/null | tr '[:upper:]' '[:lower:]' || printf '%s-%s' "$(date +%s)" "$$")
KEY="photos/$(date +%Y-%m-%d)-${RAND_ID}.${EXT}"

# ⚠️ 維運注意：實機確認 field-of-blooms-voice bucket 目前的 expire-voice-90d 生命週期規則
# 套用在「全部 prefix (all prefixes)」。請將 expire-voice-90d 限定在 voice/、tts/、mailbox/，
# 或將老照片拆至獨立無過期規則的 bucket，否則照片懷舊題會在 90 天後自動刪除變成死圖。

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
INSERT INTO prompts (category, text_zh, follow_up_zh, image_url)
VALUES ('photo', '$Q_ESCAPED', '$F_ESCAPED', '$IMAGE_URL');
SQL

npx wrangler d1 execute field-of-blooms --remote --file "$TMP_SQL"

echo "✅ 照片題已加入題庫"
echo "   圖片網址：$IMAGE_URL"
