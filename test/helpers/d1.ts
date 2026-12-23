// 檔案用途：用 miniflare 啟動真正的 D1（SQLite）並套用 src/db/schema.sql，讓金流與帳本測試跑真實 SQL。
// 所在層：test/helpers，被 test/db 與 test/routes 的付款測試共用；檔名沒有 .test，不會被 vitest 當成測試檔收集。
// 主要關聯：schema 直接讀 src/db/schema.sql，所以外鍵、UNIQUE 與 changes() 的行為和正式 D1 一致；mock 只用於失敗注入。

import { Miniflare } from "miniflare"
// 用 Vite 的 ?raw 匯入而不是 node:fs：專案 tsconfig 只含 workers 型別，沒有 Node 型別。
import schemaSql from "../../src/db/schema.sql?raw"

export interface TestD1 {
  db: D1Database
  dispose: () => Promise<void>
}

// 逐句執行而不是 db.exec()：D1 的 exec 以換行切句，多行 CREATE TABLE 會被切壞。
// 註解行先移除，才能安全地用分號切句；schema 的註解裡因此不能出現分號。
export const schemaStatements = (): string[] =>
  schemaSql
    .split("\n")
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n")
    .split(";")
    .map((statement) => statement.trim())
    .filter(Boolean)

export const applySchema = async (db: D1Database): Promise<void> => {
  for (const statement of schemaStatements()) {
    await db.prepare(statement).run()
  }
}

// 每個測試檔各自啟動一個 in-memory D1；沒有設定 persist，測試結束資料就消失。
export const createTestD1 = async (): Promise<TestD1> => {
  const mf = new Miniflare({
    modules: true,
    script: "export default { fetch() { return new Response('ok') } }",
    d1Databases: { DB: "test-db" }
  })
  const db = (await mf.getD1Database("DB")) as unknown as D1Database
  await applySchema(db)
  return { db, dispose: () => mf.dispose() }
}

// 產生看起來像 LINE user id 的假識別碼（U + 32 碼 hex），每次不同，讓同一個資料庫裡的測試互不干擾。
export const fakeLineUserId = (): string => {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  return `U${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`
}
