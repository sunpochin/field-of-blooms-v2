// 檔案用途：設定 Vitest 測試執行環境。
// 所在層：repository root；供 npm test 與 CI 單元測試使用。
// 主要關聯：package.json、test/ 與 test/testUtils/fakeD1.ts。

import { defineConfig } from "vitest/config"

export default defineConfig({
  test: {
    environment: "node"
  }
})
