-- 檔案用途：為 households 資料表新增 settings_json 欄位，儲存各家庭獨立的個人化稱呼與功能開關（方案 B）。
-- 所在層：migrations/；D1 schema 變更檔。
-- 主要關聯：src/db/repo.ts (getHouseholdSettings / setHouseholdSettings / listActiveHouseholdSettings)、migrations/0007_multi_tenant_base.sql。

-- 欄位預設為 NULL：在程式層未執行遠端 migration 前，repo.ts 會自動退回 config 表（household_settings:<id>），確保部署順序不中斷。
ALTER TABLE households ADD COLUMN settings_json TEXT;
