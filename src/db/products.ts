// 檔案用途：讀取伺服器端的預付用量包目錄；付款流程只能從這裡取得金額與 units。
// 所在層：src/db，被 src/routes/payment.ts 的結帳頁與建單流程使用。
// 主要關聯：資料來自 src/db/schema.sql 的 products 種子；credit_ledger 與 prepaid_orders 以外鍵指向同一張表。

export interface PrepaidProduct {
  id: string
  name: string
  amount: number
  units: number
}

interface ProductRow {
  id: string
  name: string
  amount: number
  units: number
}

// 目錄若被改成 0 元或負數 units，寧可讓結帳失敗也不要賣出免費或負額度的包。
const toProduct = (row: ProductRow): PrepaidProduct => {
  if (!Number.isInteger(row.amount) || row.amount <= 0) {
    throw new Error(`product ${row.id} has an invalid amount`)
  }
  if (!Number.isInteger(row.units) || row.units <= 0) {
    throw new Error(`product ${row.id} has invalid units`)
  }
  return { id: row.id, name: row.name, amount: row.amount, units: row.units }
}

// 只回 active = 1：停售（例如 NT$10 手續費不划算）用 UPDATE 關掉即可，不必改程式，也不會破壞舊訂單的外鍵。
export const getActiveProduct = async (
  db: D1Database,
  productId: string
): Promise<PrepaidProduct | null> => {
  const row = await db
    .prepare("SELECT id, name, amount, units FROM products WHERE id = ? AND active = 1")
    .bind(productId)
    .first<ProductRow>()
  return row ? toProduct(row) : null
}

export const listActiveProducts = async (db: D1Database): Promise<PrepaidProduct[]> => {
  const { results } = await db
    .prepare("SELECT id, name, amount, units FROM products WHERE active = 1 ORDER BY amount ASC")
    .all<ProductRow>()
  return results.map(toProduct)
}
