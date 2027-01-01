<!--
檔案用途：說明追蹤版控的 LLM Eval 預設基準線檔案用途、隱私邊界與更新指令。
所在層：evals/baselines/；與 evals/cli.ts、package.json 及 .github/workflows/eval.yml 搭配使用。
主要關聯：evals/cases.ts、evals/run.ts、evals/cli.ts。
-->

# LLM Eval 預設基準線目錄

本目錄存放進版控的預設 LLM 評測基準線報表 `evals/baselines/default.json`，供下列情境自動對齊回歸比較：

- 本機快速驗證：`npm run eval:check`、`npm run eval:scripture` 與 `npm run eval -- --category voice_call --dry-run`
- GitHub Actions PR 自動評測：`.github/workflows/eval.yml` 偵測到 prompt、經文或模型設定變動時（支援手動篩選 `voice_call` 類別）

## 隱私安全說明

`evals/cases.ts` 共 37 題（含 `voice_call` 語音通話 10 題），全部使用 100% 去識別化合成家庭背景（第 1 戶「林阿姨」「阿美」「松柏據點」；第 2 戶「小芬」「向日葵日照中心」），因此匯出的 JSON 報表不含任何真實家庭個資或金鑰，可安心納入公開版本控制。

## 建立或更新基準線

當第一次啟用，或刻意升級 prompt／切換模型且確認品質穩定不退化時，執行以下指令重新寫入 `evals/baselines/default.json` 並隨 PR 提交：

```bash
npm run eval:baseline
```

> 注意：`eval:dry`（`--dry-run`）禁止寫入本目錄，以免離線假輸出污染正式回歸基準。
