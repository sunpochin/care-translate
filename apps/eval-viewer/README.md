<!--
檔案用途：說明 apps/eval-viewer（Nuxt 3 + Vue 3 + TypeScript 公開唯讀 AI 照護評測與安全基準面板）的架構、同構共用邊界與開發部署指令。
所在層：apps/eval-viewer 根目錄。
主要關聯：對接根目錄 scripts/benchmarkRules.ts、src/translate/safetyGuard.ts 與 docs/ 下的評測／安全規格文件。
-->

# Care-translate AI 評測與安全基準面板（`apps/eval-viewer`）

以 **Nuxt 3 + Vue 3 (`<script setup lang="ts">`) + Tailwind CSS + Vitest** 建置的公開唯讀互動式儀表板，將好溝通翻譯（Care-translate）的核心 AI 品質與安全防線具體視覺化：

1. **三層嚴格分離的翻譯評測對照（`/`）**：遵循 [`docs/quality/care-translation-benchmark.md`](../../docs/quality/care-translation-benchmark.md) 第 3 節規範，依序呈現 **Tier 1 硬性安全與語意 PASS 率**、**Tier 2 獨立風格檢查通過率**、以及 **Tier 3 僅計入硬性 PASS 句之 0–2 照護語氣分布**（拒絕將錯誤譯文與語氣分數加權合併成單一總分）。
2. **54 題雙語照護翻譯題庫檢視（`/benchmark`）**：支援依翻譯方向（`zh→id` 40 題、`id→zh` 14 題）、12 類失敗模式、通過狀態與關鍵字篩選，並即時同步 URL Query 支援深連結分享。
3. **16 類、245 題確定性危險訊號守門基準（`/safety`）**：於瀏覽器直接執行線上同款 `detectDangerSignals()`，檢驗 143 題危急觸發與 102 題否定／假設／問句／同形異義防誤報語料。
4. **0ms 純前端同構規則沙盒（`/playground`）**：免 API Key、零外部網路呼叫，即時試算 `runHardChecks()`（含阿拉伯數字 token 集合與簡體字外洩偵測）與 `appendUrgentWarningIfNeeded()` LINE 回覆預覽。

## 同構共用架構（Single Source of Truth）

本面板**不複製**規則邏輯或 JSON 題庫，而是透過 `nuxt.config.ts` 與 `vitest.config.ts` 的最小權限同構別名直接引用根專案純規則模組（隔離 Cloudflare Worker 專屬執行期環境）：

- `@care-benchmark-rules` → `scripts/benchmarkRules.ts`（翻譯硬性規則檢查唯一實作）
- `@care-safety-guard` → `src/translate/safetyGuard.ts`（線上 Worker 危險訊號守門唯一實作）
- `@care-fixtures/benchmark/care-translation-v0.json`：54 題虛構雙語照護題庫
- `@care-fixtures/safety/danger-signals-v0.json`：245 題虛構危險訊號與抑制語料

## 本地開發與靜態建置（SSG）

需要 Node.js 22 以上：

```bash
cd apps/eval-viewer
npm install

# 啟動開發伺服器
npm run dev

# TypeScript / Vue SFC 嚴格型別檢查
npm run typecheck

# 執行單元與 Vue 元件測試
npm test

# 預渲染純靜態網站至 .output/public（可直接部署至 Cloudflare Pages / GitHub Pages / Vercel）
npm run generate
```

## 匯入真實跑分報告

預設畫面顯示由 `runHardChecks()` 即時運算的「內建示範對照快照」。若已於根目錄帶 API Key 執行：

```bash
GEMINI_API_KEY=... OPENAI_API_KEY=... npm run benchmark:translation -- --judge
```

可直接將產出的 `scripts/out/benchmark-<timestamp>.json` 拖曳或匯入至面板頂部列，所有解析均只發生於瀏覽器記憶體，不會上傳至任何外部伺服器。
