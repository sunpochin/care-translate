// 檔案用途：以真正的 D1（miniflare）驗證預付訂單 repository 的建單、每月加值上限、只入帳一次與失敗／金額不符邊界。
// 所在層：test/db，保護 src/db/orders.ts 與 src/db/schema.sql 的 prepaid_orders／products 種子。
// 主要關聯：用 test/helpers/d1.ts 套用真實 schema，所以外鍵、UNIQUE 與 changes() 的行為都是實際 SQLite 的結果。

import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  buildOrderCreditKey,
  createPrepaidOrder,
  generateOrderId,
  getPrepaidOrder,
  markPrepaidOrderFailed,
  getMonthlyTopUpUsage,
  markPrepaidOrderMismatch,
  settlePrepaidOrder
} from "../../src/db/orders"
import { getTopUpCapWindow } from "../../src/billing/topUpCap"
import { getActiveProduct, listActiveProducts } from "../../src/db/products"
import { createTestD1, fakeLineUserId, schemaStatements, type TestD1 } from "../helpers/d1"
import { FREE_MONTHLY_LIMIT_UNITS } from "../../src/auth/quota"

let d1: TestD1

beforeAll(async () => {
  d1 = await createTestD1()
}, 30_000)

afterAll(async () => {
  await d1?.dispose()
})

const walletUnits = async (tenantId: string): Promise<number | null> => {
  const row = await d1.db
    .prepare("SELECT available_units FROM wallets WHERE tenant_id = ?")
    .bind(tenantId)
    .first<{ available_units: number }>()
  return row?.available_units ?? null
}

const creditRows = async (tenantId: string): Promise<{ units: number; product_id: string }[]> => {
  const { results } = await d1.db
    .prepare("SELECT units, product_id FROM credit_ledger WHERE tenant_id = ? AND kind = 'credit'")
    .bind(tenantId)
    .all<{ units: number; product_id: string }>()
  return results
}

const createOrderFor = async (tenantId: string, productId = "pack_100") => {
  const product = await getActiveProduct(d1.db, productId)
  if (!product) throw new Error(`missing seed product ${productId}`)
  const orderId = generateOrderId()
  await createPrepaidOrder(d1.db, {
    orderId,
    tenantId,
    productId: product.id,
    amount: product.amount,
    units: product.units,
    periodStart: "2026-09-01",
    capWindow: getTopUpCapWindow()
  })
  const order = await getPrepaidOrder(d1.db, orderId)
  if (!order) throw new Error("order not created")
  return order
}

describe("prepaid product catalog (schema seeds)", () => {
  it("schema 可以重複套用：第二次執行不會因種子或表已存在而失敗", async () => {
    for (const statement of schemaStatements()) {
      await d1.db.prepare(statement).run()
    }
    const { results } = await d1.db
      .prepare("SELECT COUNT(*) AS n FROM products")
      .all<{ n: number }>()
    expect(results[0]?.n).toBe(3)
  })

  it("種子提供 NT$10／30／50 三個用量包，且依價格排序", async () => {
    const products = await listActiveProducts(d1.db)
    expect(products).toEqual([
      { id: "pack_100", name: "小包 Paket Kecil", amount: 10, units: 100 },
      { id: "pack_500", name: "標準包 Paket Standar", amount: 30, units: 500 },
      { id: "pack_1000", name: "大包 Paket Besar", amount: 50, units: 1000 }
    ])
  })

  it("停售（active = 0）與不存在的商品都查不到，不能被結帳", async () => {
    await d1.db
      .prepare("INSERT INTO products (id, name, amount, units, active) VALUES (?, ?, ?, ?, 0)")
      .bind("pack_retired", "retired", 10, 100)
      .run()
    expect(await getActiveProduct(d1.db, "pack_retired")).toBeNull()
    expect(await getActiveProduct(d1.db, "pack_does_not_exist")).toBeNull()
  })
})

describe("prepaid order repository", () => {
  it("generateOrderId 符合藍新 MerchantOrderNo 限制（30 字內、只有英數與底線）且不重複", () => {
    const ids = new Set(Array.from({ length: 50 }, () => generateOrderId()))
    expect(ids.size).toBe(50)
    for (const id of ids) {
      expect(id.length).toBeLessThanOrEqual(30)
      expect(id).toMatch(/^ORD_[A-Z0-9]+_[A-Z2-9]{10}$/)
    }
  })

  it("建單會一併補上租戶與錢包，並快照目錄的金額與 units", async () => {
    const tenantId = fakeLineUserId()
    const order = await createOrderFor(tenantId, "pack_500")

    expect(order).toMatchObject({
      tenantId,
      productId: "pack_500",
      amount: 30,
      units: 500,
      status: "pending",
      gatewayTradeNo: null
    })
    const tenant = await d1.db
      .prepare("SELECT monthly_limit FROM tenants WHERE id = ?")
      .bind(tenantId)
      .first<{ monthly_limit: number }>()
    // 這兩條釘的是「建單補出來的租戶，免費額度與 checkQuota 建新租戶時一致」。
    // 斷言改成引用同一個常數而不是寫死 100，是為了讓推廣期加碼／結束調回時，
    // 不一致才會讓測試變紅，而不是每次調整數字都要跟著改測試（Issue #89）。
    expect(tenant?.monthly_limit).toBe(FREE_MONTHLY_LIMIT_UNITS)
    expect(await walletUnits(tenantId)).toBe(FREE_MONTHLY_LIMIT_UNITS)
  })

  it("建單引用不存在的商品會被外鍵擋下，且不會留下租戶或錢包（整批回滾）", async () => {
    const tenantId = fakeLineUserId()
    await expect(
      createPrepaidOrder(d1.db, {
        orderId: generateOrderId(),
        tenantId,
        productId: "pack_ghost",
        amount: 10,
        units: 100,
        periodStart: "2026-09-01",
        capWindow: getTopUpCapWindow()
      })
    ).rejects.toThrow()
    expect(await walletUnits(tenantId)).toBeNull()
  })

  it("付款成功只入帳一次：重複結算回 already_settled，錢包與帳本都不再變動", async () => {
    const tenantId = fakeLineUserId()
    const order = await createOrderFor(tenantId, "pack_100")
    const before = await walletUnits(tenantId)

    const first = await settlePrepaidOrder(d1.db, order, {
      gatewayTradeNo: "TRADE_A_1",
      gatewayPaymentType: "CREDIT"
    })
    expect(first).toBe("credited")
    expect(await walletUnits(tenantId)).toBe((before ?? 0) + 100)

    const second = await settlePrepaidOrder(d1.db, order, {
      gatewayTradeNo: "TRADE_A_1",
      gatewayPaymentType: "CREDIT"
    })
    expect(second).toBe("already_settled")
    expect(await walletUnits(tenantId)).toBe((before ?? 0) + 100)

    expect(await creditRows(tenantId)).toEqual([{ units: 100, product_id: "pack_100" }])
    const ledger = await d1.db
      .prepare("SELECT idempotency_key FROM credit_ledger WHERE tenant_id = ?")
      .bind(tenantId)
      .first<{ idempotency_key: string }>()
    expect(ledger?.idempotency_key).toBe(buildOrderCreditKey(order.id))

    const stored = await getPrepaidOrder(d1.db, order.id)
    expect(stored).toMatchObject({ status: "paid", gatewayTradeNo: "TRADE_A_1" })
  })

  it("兩個 callback 同時結算同一張訂單，只有一個會入帳", async () => {
    const tenantId = fakeLineUserId()
    const order = await createOrderFor(tenantId, "pack_1000")
    const before = await walletUnits(tenantId)

    const outcomes = await Promise.all([
      settlePrepaidOrder(d1.db, order, { gatewayTradeNo: "TRADE_RACE", gatewayPaymentType: null }),
      settlePrepaidOrder(d1.db, order, { gatewayTradeNo: "TRADE_RACE", gatewayPaymentType: null })
    ])

    expect(outcomes.filter((o) => o === "credited")).toHaveLength(1)
    expect(await walletUnits(tenantId)).toBe((before ?? 0) + 1000)
    expect(await creditRows(tenantId)).toHaveLength(1)
  })

  it("同一個藍新 TradeNo 不能掛到第二張訂單：回 trade_no_conflict 且不入帳", async () => {
    const tenantId = fakeLineUserId()
    const first = await createOrderFor(tenantId)
    const second = await createOrderFor(tenantId)
    await settlePrepaidOrder(d1.db, first, {
      gatewayTradeNo: "TRADE_SHARED",
      gatewayPaymentType: null
    })
    const after = await walletUnits(tenantId)

    const outcome = await settlePrepaidOrder(d1.db, second, {
      gatewayTradeNo: "TRADE_SHARED",
      gatewayPaymentType: null
    })

    expect(outcome).toBe("trade_no_conflict")
    expect(await walletUnits(tenantId)).toBe(after)
    expect((await getPrepaidOrder(d1.db, second.id))?.status).toBe("pending")
    // 即使繞過 repository 直接寫，UNIQUE 也會擋下
    await expect(
      d1.db
        .prepare("UPDATE prepaid_orders SET gateway_trade_no = ? WHERE id = ?")
        .bind("TRADE_SHARED", second.id)
        .run()
    ).rejects.toThrow(/UNIQUE/)
  })

  it("付款失敗只改狀態、不加值；之後驗過章的成功通知仍可入帳，但已付清的單不會被改回失敗", async () => {
    const tenantId = fakeLineUserId()
    const order = await createOrderFor(tenantId)
    const before = await walletUnits(tenantId)

    expect(await markPrepaidOrderFailed(d1.db, order.id, "MPG03009")).toBe(true)
    expect((await getPrepaidOrder(d1.db, order.id))?.status).toBe("failed")
    expect(await walletUnits(tenantId)).toBe(before)
    expect(await creditRows(tenantId)).toHaveLength(0)

    expect(
      await settlePrepaidOrder(d1.db, order, {
        gatewayTradeNo: "TRADE_LATE",
        gatewayPaymentType: null
      })
    ).toBe("credited")
    expect(await markPrepaidOrderFailed(d1.db, order.id, "MPG03009")).toBe(false)
    expect((await getPrepaidOrder(d1.db, order.id))?.status).toBe("paid")
  })

  it("金額不符會標記 mismatch 並保留 TradeNo 供人工對帳，之後的自動結算不再入帳", async () => {
    const tenantId = fakeLineUserId()
    const order = await createOrderFor(tenantId)
    const before = await walletUnits(tenantId)

    expect(await markPrepaidOrderMismatch(d1.db, order.id, "TRADE_BAD_AMT", "SUCCESS")).toBe(true)
    expect(await getPrepaidOrder(d1.db, order.id)).toMatchObject({
      status: "mismatch",
      gatewayTradeNo: "TRADE_BAD_AMT"
    })
    expect(
      await settlePrepaidOrder(d1.db, order, {
        gatewayTradeNo: "TRADE_BAD_AMT",
        gatewayPaymentType: null
      })
    ).toBe("already_settled")
    expect(await walletUnits(tenantId)).toBe(before)
  })

  it("帳本早有同一把 key 時只標記訂單、不重複加值（ledger_conflict）", async () => {
    const tenantId = fakeLineUserId()
    const order = await createOrderFor(tenantId)
    await d1.db
      .prepare(
        "INSERT INTO credit_ledger (tenant_id, kind, units, product_id, idempotency_key) VALUES (?, 'adjustment', 0, NULL, ?)"
      )
      .bind(tenantId, buildOrderCreditKey(order.id))
      .run()
    const before = await walletUnits(tenantId)

    expect(
      await settlePrepaidOrder(d1.db, order, {
        gatewayTradeNo: "TRADE_KEYED",
        gatewayPaymentType: null
      })
    ).toBe("ledger_conflict")
    expect(await walletUnits(tenantId)).toBe(before)
    expect((await getPrepaidOrder(d1.db, order.id))?.status).toBe("paid")
  })
})

describe("每月加值上限（Issue #117，台北時間月界線）", () => {
  // 固定一個「現在」：台北時間 2030-03-15 12:00。本月起點是 UTC 2030-02-28 16:00:00，
  // 保留時間起點是 UTC 2030-03-15 03:30:00。用未來日期是為了讓測試資料不會跟其他測試真實時間建的單混在一起。
  const NOW = new Date("2030-03-15T04:00:00Z")
  const window = getTopUpCapWindow(NOW)

  // 正常流程的 created_at 由 D1 自己蓋，無法精準測月界線與保留時間，所以這裡直接寫入指定時間與狀態的訂單。
  const insertOrderAt = async (
    tenantId: string,
    amount: number,
    status: "pending" | "paid" | "failed" | "mismatch",
    createdAt: string
  ): Promise<void> => {
    await d1.db
      .prepare("INSERT OR IGNORE INTO tenants (id, period_start) VALUES (?, '2030-03-01')")
      .bind(tenantId)
      .run()
    const productId = amount === 10 ? "pack_100" : amount === 30 ? "pack_500" : "pack_1000"
    await d1.db
      .prepare(
        `INSERT INTO prepaid_orders (id, tenant_id, product_id, amount, units, status, created_at)
         VALUES (?, ?, ?, ?, 100, ?, ?)`
      )
      .bind(generateOrderId(), tenantId, productId, amount, status, createdAt)
      .run()
  }

  const tryCreate = (tenantId: string, amount: number) =>
    createPrepaidOrder(d1.db, {
      orderId: generateOrderId(),
      tenantId,
      productId: amount === 10 ? "pack_100" : amount === 30 ? "pack_500" : "pack_1000",
      amount,
      units: 100,
      periodStart: "2030-03-01",
      capWindow: window
    })

  const orderCountFor = async (tenantId: string): Promise<number> =>
    (
      await d1.db
        .prepare("SELECT COUNT(*) AS n FROM prepaid_orders WHERE tenant_id = ?")
        .bind(tenantId)
        .first<{ n: number }>()
    )?.n ?? 0

  it("本月已付 NT$50：任何用量包都建不了單，也不會多出訂單列", async () => {
    const tenantId = fakeLineUserId()
    await insertOrderAt(tenantId, 50, "paid", "2030-03-10 00:00:00")

    expect(await tryCreate(tenantId, 10)).toBe("monthly_cap_reached")
    expect(await orderCountFor(tenantId)).toBe(1)
  })

  it("本月已付 NT$30：NT$30 會超過而被擋，NT$10 剛好還放得下", async () => {
    const tenantId = fakeLineUserId()
    await insertOrderAt(tenantId, 30, "paid", "2030-03-10 00:00:00")

    expect(await tryCreate(tenantId, 30)).toBe("monthly_cap_reached")
    expect(await tryCreate(tenantId, 10)).toBe("created")
    expect(await orderCountFor(tenantId)).toBe(2)
  })

  it("剛好加到上限可以（<=），不是超過一塊錢才擋", async () => {
    const tenantId = fakeLineUserId()
    await insertOrderAt(tenantId, 30, "paid", "2030-03-05 00:00:00")
    await insertOrderAt(tenantId, 10, "paid", "2030-03-06 00:00:00")

    expect(await tryCreate(tenantId, 10)).toBe("created")
  })

  it("保留時間內的 pending 佔額度：同時開兩個分頁各付一次就繞不過上限", async () => {
    const tenantId = fakeLineUserId()
    await insertOrderAt(tenantId, 50, "pending", "2030-03-15 03:31:00")

    expect(await tryCreate(tenantId, 10)).toBe("monthly_cap_reached")
  })

  it("超過保留時間的 pending 與 failed 都不佔額度：沒付的人與刷卡被拒要換卡的人不會被整個月鎖住", async () => {
    const tenantId = fakeLineUserId()
    await insertOrderAt(tenantId, 50, "pending", "2030-03-15 03:29:59")
    await insertOrderAt(tenantId, 50, "failed", "2030-03-15 03:59:00")

    expect(await tryCreate(tenantId, 50)).toBe("created")
  })

  it("mismatch 可能已經扣款，保守地算進上限", async () => {
    const tenantId = fakeLineUserId()
    await insertOrderAt(tenantId, 50, "mismatch", "2030-03-10 00:00:00")

    expect(await tryCreate(tenantId, 10)).toBe("monthly_cap_reached")
  })

  it("月界線用台北時間：UTC 前一天 15:59:59 屬於上個月，16:00:00 已經是本月", async () => {
    const lastMonthTenant = fakeLineUserId()
    await insertOrderAt(lastMonthTenant, 50, "paid", "2030-02-28 15:59:59")
    expect(await tryCreate(lastMonthTenant, 50)).toBe("created")

    const thisMonthTenant = fakeLineUserId()
    await insertOrderAt(thisMonthTenant, 50, "paid", "2030-02-28 16:00:00")
    expect(await tryCreate(thisMonthTenant, 10)).toBe("monthly_cap_reached")
  })

  it("上限是每個租戶各自計算，別人買滿不影響自己", async () => {
    const other = fakeLineUserId()
    await insertOrderAt(other, 50, "paid", "2030-03-10 00:00:00")

    expect(await tryCreate(fakeLineUserId(), 50)).toBe("created")
  })

  it("getMonthlyTopUpUsage 分開回報已收款與保留中的金額，其餘狀態與上個月都不算", async () => {
    const tenantId = fakeLineUserId()
    await insertOrderAt(tenantId, 30, "paid", "2030-03-02 00:00:00")
    await insertOrderAt(tenantId, 10, "mismatch", "2030-03-03 00:00:00")
    await insertOrderAt(tenantId, 10, "pending", "2030-03-15 03:45:00")
    await insertOrderAt(tenantId, 30, "pending", "2030-03-14 00:00:00")
    await insertOrderAt(tenantId, 50, "failed", "2030-03-15 03:50:00")
    await insertOrderAt(tenantId, 50, "paid", "2030-02-20 00:00:00")

    expect(await getMonthlyTopUpUsage(d1.db, tenantId, window)).toEqual({
      settledAmount: 40,
      heldAmount: 10
    })
  })

  it("沒有任何訂單時回 0 而不是 null", async () => {
    expect(await getMonthlyTopUpUsage(d1.db, fakeLineUserId(), window)).toEqual({
      settledAmount: 0,
      heldAmount: 0
    })
  })
})
