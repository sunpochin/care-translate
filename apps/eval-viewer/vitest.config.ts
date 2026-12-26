// 檔案用途：apps/eval-viewer 的獨立 Vitest 單元與 Vue 元件測試設定。
// 所在層：apps/eval-viewer 根目錄，與根專案 Node 環境測試隔離，採用 happy-dom 驗證 Vue 3 元件與 Composables。
// 主要關聯：對齊 nuxt.config.ts 的最小同構別名（@care-benchmark-rules、@care-safety-guard、@care-fixtures）。

import path from "node:path"
import { fileURLToPath } from "node:url"
import vue from "@vitejs/plugin-vue"
import { defineConfig } from "vitest/config"

const currentDir = path.dirname(fileURLToPath(import.meta.url))
const repoRootDir = path.resolve(currentDir, "../..")

export default defineConfig({
  plugins: [vue()],
  resolve: {
    alias: {
      "~": currentDir,
      "@": currentDir,
      "@care-benchmark-rules": path.resolve(repoRootDir, "scripts/benchmarkRules.ts"),
      "@care-safety-guard": path.resolve(repoRootDir, "src/translate/safetyGuard.ts"),
      "@care-fixtures": path.resolve(repoRootDir, "scripts/fixtures")
    }
  },
  test: {
    environment: "happy-dom",
    globals: true,
    include: ["tests/**/*.test.ts"]
  }
})
