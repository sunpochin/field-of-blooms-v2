#!/usr/bin/env bash
# 把本機的家庭背景檔同步進 D1（小花田的長期記憶）。
# 用法：bash scripts/sync-family-facts.sh <family_facts.md 的路徑>
# 個人資料不進 git repo，所以檔案放在 repo 外（例如 iCloud Drive），路徑由參數傳入。
set -euo pipefail

FILE="${1:?用法：bash scripts/sync-family-facts.sh <family_facts.md 的路徑>}"

if [ ! -f "$FILE" ]; then
  echo "找不到檔案：$FILE" >&2
  exit 1
fi

# SQL 單引號跳脫：' → ''
CONTENT=$(sed "s/'/''/g" "$FILE")

TMP_SQL=$(mktemp)
trap 'rm -f "$TMP_SQL"' EXIT

cat > "$TMP_SQL" <<SQL
INSERT INTO config (key, value) VALUES ('family_facts', '$CONTENT')
ON CONFLICT(key) DO UPDATE SET value = excluded.value;
SQL

npx wrangler d1 execute field-of-blooms --remote --file "$TMP_SQL"
echo "✅ 家庭背景已同步進小花田的長期記憶"
