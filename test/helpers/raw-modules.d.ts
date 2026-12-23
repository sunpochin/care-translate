// 檔案用途：宣告 vitest（Vite）的 `?raw` 匯入型別，讓測試可以把 schema.sql 與 benchmark 題庫 JSON 當字串讀進來。
// 所在層：test/helpers，只影響 typecheck；專案 tsconfig 刻意不含 Node 型別，所以不用 node:fs 讀檔。
// 主要關聯：test/helpers/d1.ts 用它載入 src/db/schema.sql；test/fixtures/careTranslationBenchmark.test.ts 用它載入題庫。
declare module "*.sql?raw" {
  const content: string
  export default content
}

// 題庫刻意用 `?raw` 字串再 JSON.parse，而不是直接 import JSON：這樣測試跑的就是 Issue #71 驗收寫的那條
// `JSON.parse(readFileSync(...))`，型別也由測試自己宣告，不會被 TypeScript 從 JSON 推出來的字面型別綁住。
declare module "*.json?raw" {
  const content: string
  export default content
}
