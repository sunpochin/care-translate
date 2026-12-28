// 檔案用途：Nuxt 3 互動式評測與安全基準面板（Eval Viewer）的框架設定、最小權限同構路徑別名與靜態預渲染（SSG）路由設定。
// 所在層：apps/eval-viewer 根目錄，控制 Vite 打包、Tailwind 樣式、TypeScript 邊界與預渲染輸出。
// 主要關聯：僅將純同構模組（benchmarkRules.ts、safetyGuard.ts）與 fixtures 暴露給前端，隔離根專案 Cloudflare Worker 專屬的 D1/KV 型別。

import path from "node:path"
import { fileURLToPath } from "node:url"

const currentDir = path.dirname(fileURLToPath(import.meta.url))
const repoRootDir = path.resolve(currentDir, "../..")

export default defineNuxtConfig({
  compatibilityDate: "2025-01-01",
  devtools: { enabled: false },
  modules: ["@nuxtjs/tailwindcss"],
  css: ["~/assets/css/main.css"],

  // 最小邊界原則：只對接零外部依賴的純 TypeScript 規則模組與測試語料目錄，
  // 避免把整個 repo 根目錄（含 Cloudflare Workers D1/KV 專屬全域型別）捲入前端 DOM tsconfig
  alias: {
    "@care-benchmark-rules": path.resolve(repoRootDir, "scripts/benchmarkRules.ts"),
    "@care-safety-guard": path.resolve(repoRootDir, "src/translate/safetyGuard.ts"),
    "@care-fixtures": path.resolve(repoRootDir, "scripts/fixtures")
  },

  typescript: {
    strict: true,
    shim: false,
    tsConfig: {
      exclude: ["../vitest.config.ts"]
    }
  },

  app: {
    head: {
      htmlAttrs: {
        lang: "zh-Hant"
      },
      titleTemplate: "%s · Care-translate AI 評測與安全基準面板",
      meta: [
        { charset: "utf-8" },
        { name: "viewport", content: "width=device-width, initial-scale=1" },
        {
          name: "description",
          content:
            "好溝通翻譯（Care-translate）公開唯讀 AI 照護翻譯評測（54 題）與確定性危險訊號守門（16 類、245 題）互動式基準儀表板。"
        }
      ]
    }
  },

  nitro: {
    prerender: {
      // 題庫與語料卡片帶有數百組指向 /playground?item=... 的查詢參數深連結；
      // 查詢參數由前端路由即時讀取，關閉爬蟲展開避免 SSG 對同一靜態殼層重複掃描數百次
      crawlLinks: false,
      routes: ["/", "/benchmark", "/safety", "/playground"]
    }
  },

  vite: {
    server: {
      fs: {
        // 允許開發伺服器跨越子專案目錄讀取根專案共用的純 TypeScript 規則模組與語料
        allow: [repoRootDir]
      }
    }
  }
})
