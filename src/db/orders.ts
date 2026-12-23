// 檔案用途：預付用量包訂單的 D1 repository，負責建單（含每月加值上限檢查）、查單、本月加值加總與只會入帳一次的付款結算。
// 所在層：src/db，供 src/routes/payment.ts 的結帳與藍新 callback 使用；不做驗章也不決定價格。
// 主要關聯：訂單表定義在 src/db/schema.sql 的 prepaid_orders；入帳寫入 credit_ledger 與 wallets（同 src/db/ledger.ts）。

import { ensureWalletStatement } from "./ledger"
// 免費額度的唯一真相在 src/auth/quota.ts；這裡只讀常數，不反向依賴任何額度判斷邏輯。
import { FREE_MONTHLY_LIMIT_UNITS } from "../auth/quota"
// 月加值上限的規則（金額、台北月界線、pending 保留時間）住在 src/billing/topUpCap.ts；這裡只負責把它變成 SQL。
import {
  MONTHLY_TOP_UP_CAP_TWD,
  type MonthlyTopUpUsage,
  type TopUpCapWindow
} from "../billing/topUpCap"

export type PrepaidOrderStatus = "pending" | "paid" | "failed" | "mismatch"

export interface PrepaidOrder {
  id: string
  tenantId: string
  productId: string
  amount: number
  units: number
  status: PrepaidOrderStatus
  gatewayTradeNo: string | null
}

interface PrepaidOrderRow {
  id: string
  tenant_id: string
  product_id: string
  amount: number
  units: number
  status: PrepaidOrderStatus
  gateway_trade_no: string | null
}

// 藍新 MerchantOrderNo 限 30 字內、只能英數與底線。用 crypto 亂數而不是 Math.random，
// 因為回傳頁可以用 orderId 查付款狀態，號碼不該被猜到。去掉 0/O/1/I 是方便人工對帳時唸讀。
const ORDER_ID_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"

export const generateOrderId = (now: number = Date.now()): string => {
  const bytes = crypto.getRandomValues(new Uint8Array(10))
  // 32 個字元剛好整除 256，取餘數不會讓部分字元出現機率偏高。
  const random = Array.from(bytes, (b) =>
    ORDER_ID_ALPHABET.charAt(b % ORDER_ID_ALPHABET.length)
  ).join("")
  return `ORD_${now.toString(36).toUpperCase()}_${random}`
}

export interface CreatePrepaidOrderInput {
  orderId: string
  tenantId: string
  productId: string
  amount: number
  units: number
  // 第一次付款的人可能還沒在 tenants 建檔，建單要一併補上；月份規則屬於 src/auth/quota.ts，由呼叫端算好傳入。
  periodStart: string
  // 月加值上限的時間範圍（Issue #117）。設成必填：任何建單路徑都不可能「忘了檢查上限」。
  capWindow: TopUpCapWindow
}

// 哪些訂單算進本月上限，只在這裡寫一次，查詢與條件式建單共用，避免兩邊的判斷慢慢漂移。
// - paid／mismatch：錢已經收了（mismatch 也可能已扣款，保守算進去）。
// - pending：只算保留時間內的，超過就視為放棄付款，不再佔額度。
// - failed 不算：最常見是刷卡被拒，使用者要能馬上換卡重試。
// 月份看 created_at：建單當下檢查的是哪個月，這張單就屬於哪個月，檢查與加總才會一致。
// 依序要綁定：tenant_id、monthStart、holdSince。查詢走既有的 idx_prepaid_orders_tenant_created 索引。
const COUNTED_TOWARD_CAP_WHERE = `tenant_id = ? AND created_at >= ?
  AND (status IN ('paid', 'mismatch') OR (status = 'pending' AND created_at >= ?))`

export const getMonthlyTopUpUsage = async (
  db: D1Database,
  tenantId: string,
  window: TopUpCapWindow
): Promise<MonthlyTopUpUsage> => {
  const row = await db
    .prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN status IN ('paid', 'mismatch') THEN amount ELSE 0 END), 0) AS settled,
         COALESCE(SUM(CASE WHEN status = 'pending' THEN amount ELSE 0 END), 0) AS held
       FROM prepaid_orders WHERE ${COUNTED_TOWARD_CAP_WHERE}`
    )
    .bind(tenantId, window.monthStart, window.holdSince)
    .first<{ settled: number; held: number }>()
  return { settledAmount: row?.settled ?? 0, heldAmount: row?.held ?? 0 }
}

// created：訂單建好了，可以產生付款表單。monthly_cap_reached：這張單會讓本月加值超過上限，沒有建單。
export type CreatePrepaidOrderOutcome = "created" | "monthly_cap_reached"

export const createPrepaidOrder = async (
  db: D1Database,
  input: CreatePrepaidOrderInput
): Promise<CreatePrepaidOrderOutcome> => {
  const results = await db.batch([
    // 預設值與 src/auth/quota.ts 建立新租戶時相同，避免先付款再傳訊息的人拿到不同的免費額度。
    // 直接引用同一個常數而不是再抄一次數字：推廣期加碼（Issue #89）就是靠這裡跟著 quota.ts 一起動，
    // 否則「先付款、後傳第一則訊息」的人會被這句先建成舊額度的租戶。
    db
      .prepare(
        `INSERT OR IGNORE INTO tenants (id, tier, monthly_limit, used_count, period_start)
         VALUES (?, 'free', ${FREE_MONTHLY_LIMIT_UNITS}, 0, ?)`
      )
      .bind(input.tenantId, input.periodStart),
    ensureWalletStatement(db, input.tenantId),
    // 上限檢查與建單是同一句 SQL：先查再寫會有空窗，兩個分頁同時送出可能都看到「還沒超過」而各建一張。
    // D1 同一時間只有一個寫入者，單句 INSERT … SELECT … WHERE 的檢查與寫入不會被別的請求插隊。
    // 超過上限時 WHERE 不成立、寫入 0 列；前面兩句補租戶／錢包照樣執行，但那本來就是冪等且無害的。
    db
      .prepare(
        `INSERT INTO prepaid_orders (id, tenant_id, product_id, amount, units, status)
         SELECT ?, ?, ?, ?, ?, 'pending'
         WHERE ? + (SELECT COALESCE(SUM(amount), 0) FROM prepaid_orders WHERE ${COUNTED_TOWARD_CAP_WHERE}) <= ?`
      )
      .bind(
        input.orderId,
        input.tenantId,
        input.productId,
        input.amount,
        input.units,
        input.amount,
        input.tenantId,
        input.capWindow.monthStart,
        input.capWindow.holdSince,
        MONTHLY_TOP_UP_CAP_TWD
      )
  ])
  // D1 batch 是交易：任何一句失敗整批回滾，所以不會留下「有訂單卻沒有租戶或錢包」的半套資料。
  // 寫入失敗（外鍵、重複單號）會直接 throw；走到這裡寫入 0 列，只可能是上限條件不成立。
  const changes = results[2]?.meta.changes
  if (changes === 0) return "monthly_cap_reached"
  if (changes !== 1) {
    throw new Error("prepaid order was not created")
  }
  return "created"
}

const toOrder = (row: PrepaidOrderRow): PrepaidOrder => ({
  id: row.id,
  tenantId: row.tenant_id,
  productId: row.product_id,
  amount: row.amount,
  units: row.units,
  status: row.status,
  gatewayTradeNo: row.gateway_trade_no
})

export const getPrepaidOrder = async (
  db: D1Database,
  orderId: string
): Promise<PrepaidOrder | null> => {
  const row = await db
    .prepare(
      `SELECT id, tenant_id, product_id, amount, units, status, gateway_trade_no
       FROM prepaid_orders WHERE id = ?`
    )
    .bind(orderId)
    .first<PrepaidOrderRow>()
  return row ? toOrder(row) : null
}

export interface SettlePrepaidOrderInput {
  gatewayTradeNo: string
  gatewayPaymentType: string | null
}

// credited：這一次真的入帳。already_settled：訂單早已付清（重複 callback），不再入帳。
// trade_no_conflict：同一個藍新 TradeNo 已掛在別張訂單，交給人工對帳。
// ledger_conflict：訂單剛被標成已付，但帳本早有同一把 key 的 credit，因此沒有再加餘額，需人工確認。
export type SettlePrepaidOrderOutcome =
  "credited" | "already_settled" | "trade_no_conflict" | "ledger_conflict"

export const buildOrderCreditKey = (orderId: string): string => `order:${orderId}`

export const settlePrepaidOrder = async (
  db: D1Database,
  order: PrepaidOrder,
  input: SettlePrepaidOrderInput
): Promise<SettlePrepaidOrderOutcome> => {
  // UNIQUE 約束是最後一道防線；先查一次是為了讓 log 與回應說得清楚，而不是丟出一個 constraint error。
  const existing = await db
    .prepare("SELECT id FROM prepaid_orders WHERE gateway_trade_no = ?")
    .bind(input.gatewayTradeNo)
    .first<{ id: string }>()
  if (existing && existing.id !== order.id) return "trade_no_conflict"

  const results = await db.batch([
    ensureWalletStatement(db, order.tenantId),
    // 只有 pending／failed 能變成 paid：同一張訂單第二次 callback 會改到 0 列，後面兩句就自動跳過。
    // failed 也允許，是因為驗過章的 SUCCESS 代表錢真的收了，不能因為之前一次授權失敗就吞掉客人的額度。
    db
      .prepare(
        `UPDATE prepaid_orders
         SET status = 'paid', gateway_trade_no = ?, gateway_payment_type = ?, gateway_status = 'SUCCESS',
             paid_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
         WHERE id = ? AND status IN ('pending', 'failed')`
      )
      .bind(input.gatewayTradeNo, input.gatewayPaymentType, order.id),
    // changes() 是上一句 UPDATE 的列數；訂單沒改到就不寫帳本。idempotency_key 用訂單號，同一張單永遠只有一筆 credit。
    db
      .prepare(
        `INSERT OR IGNORE INTO credit_ledger (tenant_id, kind, units, product_id, idempotency_key)
         SELECT ?, 'credit', ?, ?, ? WHERE changes() = 1`
      )
      .bind(order.tenantId, order.units, order.productId, buildOrderCreditKey(order.id)),
    // 帳本真的多了一列才加餘額；三句在同一個交易裡，不會出現「訂單已付但錢包沒加」的中間狀態被別人看到。
    db
      .prepare(
        `UPDATE wallets SET available_units = available_units + ?, updated_at = CURRENT_TIMESTAMP
         WHERE tenant_id = ? AND changes() = 1`
      )
      .bind(order.units, order.tenantId)
  ])

  const orderUpdated = results[1]?.meta.changes === 1
  const walletCredited = results[3]?.meta.changes === 1
  if (!orderUpdated) return "already_settled"
  return walletCredited ? "credited" : "ledger_conflict"
}

// 付款失敗、取消或逾時只改狀態，不碰帳本；已付清的訂單不會被晚到的失敗通知改回去。
export const markPrepaidOrderFailed = async (
  db: D1Database,
  orderId: string,
  gatewayStatus: string
): Promise<boolean> => {
  const result = await db
    .prepare(
      `UPDATE prepaid_orders SET status = 'failed', gateway_status = ?, updated_at = CURRENT_TIMESTAMP
       WHERE id = ? AND status = 'pending'`
    )
    .bind(gatewayStatus, orderId)
    .run()
  return result.meta.changes === 1
}

// 閘道回報的金額與訂單不符：不入帳、留下 TradeNo 供人工退款或補帳，且之後的自動流程不會再碰這張單。
export const markPrepaidOrderMismatch = async (
  db: D1Database,
  orderId: string,
  gatewayTradeNo: string | null,
  gatewayStatus: string
): Promise<boolean> => {
  const result = await db
    .prepare(
      `UPDATE prepaid_orders
       SET status = 'mismatch', gateway_trade_no = COALESCE(?, gateway_trade_no), gateway_status = ?,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = ? AND status IN ('pending', 'failed')`
    )
    .bind(gatewayTradeNo, gatewayStatus, orderId)
    .run()
  return result.meta.changes === 1
}
