// 檔案用途：根專案（Cloudflare Worker 與評測腳本）的 Vitest 測試設定。
// 所在層：repository root，供 npm test 與 npm run test:coverage 讀取。
// 主要關聯：明確限定掃描 test/**/*.test.ts，避免誤將 apps/eval-viewer 的前端 DOM 測試納入 Node 環境執行。

import { defineConfig } from "vitest/config"

export default defineConfig({
  test: {
    environment: "node",
    // 僅執行根目錄 Worker 與規則測試；apps/eval-viewer 擁有獨立的 happy-dom Vitest 設定
    include: ["test/**/*.test.ts"],
    coverage: {
      provider: "v8",
      reporter: ["text", "html", "json-summary"],
      include: ["src/**/*.ts"]
    }
  }
})
