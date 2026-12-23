-- 照片懷舊題：image_url 指向 R2 的公開網址。
-- 照片正本存 iCloud（使用者的個人備份），R2 只放服務用副本（供 LINE 顯示）。
-- 與語音/TTS 不同：照片沒有 90 天自動刪除——家庭老照片是要長期留著的素材。

ALTER TABLE prompts ADD COLUMN image_url TEXT;
