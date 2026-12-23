// 檔案用途：驗證每月加值上限（Issue #117）的純規則：台北時間月界線、pending 保留時間、剩餘額度與下次重置日期。
// 所在層：test/billing，保護 src/billing/topUpCap.ts；不碰 D1，SQL 層的上限行為在 test/db/orders.test.ts。
// 主要關聯：src/db/orders.ts 用這裡算出的時間字串與 D1 的 CURRENT_TIMESTAMP 比較，所以格式必須完全一致。

import { describe, expect, it } from "vitest"
import {
  MONTHLY_TOP_UP_CAP_TWD,
  PENDING_ORDER_HOLD_MINUTES,
  getNextTopUpResetLabel,
  getRemainingTopUpAmount,
  getTaipeiMonthStart,
  getTopUpCapWindow
} from "../../src/billing/topUpCap"

describe("getTaipeiMonthStart（台北時間月界線）", () => {
  it("台北 10/31 23:59:59 仍屬於 10 月，本月起點是 UTC 9/30 16:00", () => {
    expect(getTaipeiMonthStart(new Date("2026-10-31T15:59:59Z")).toISOString()).toBe(
      "2026-09-30T16:00:00.000Z"
    )
  })

  it("台北 11/1 00:00 已經是 11 月，即使 UTC 還是 10/31", () => {
    expect(getTaipeiMonthStart(new Date("2026-10-31T16:00:00Z")).toISOString()).toBe(
      "2026-10-31T16:00:00.000Z"
    )
  })

  it("跨年：台北 1/1 00:00 的月起點是 UTC 前一年 12/31 16:00", () => {
    expect(getTaipeiMonthStart(new Date("2026-12-31T16:00:00Z")).toISOString()).toBe(
      "2026-12-31T16:00:00.000Z"
    )
  })
})

describe("getTopUpCapWindow", () => {
  it("輸出與 D1 CURRENT_TIMESTAMP 相同的 'YYYY-MM-DD HH:MM:SS' 格式，保留時間往回推固定分鐘數", () => {
    const window = getTopUpCapWindow(new Date("2026-10-15T04:00:00.123Z"))
    expect(window.monthStart).toBe("2026-09-30 16:00:00")
    expect(PENDING_ORDER_HOLD_MINUTES).toBe(30)
    expect(window.holdSince).toBe("2026-10-15 03:30:00")
  })
})

describe("getRemainingTopUpAmount", () => {
  it("上限扣掉已收款與保留中的金額", () => {
    expect(MONTHLY_TOP_UP_CAP_TWD).toBe(50)
    expect(getRemainingTopUpAmount({ settledAmount: 30, heldAmount: 10 })).toBe(10)
  })

  it("超過上限（例如 ATM 晚付造成的超額）時回 0，不回負數", () => {
    expect(getRemainingTopUpAmount({ settledAmount: 60, heldAmount: 0 })).toBe(0)
  })
})

describe("getNextTopUpResetLabel", () => {
  it("用台北時間判斷「下個月」，並給中印雙語日期", () => {
    // UTC 10/31 16:00 已是台北 11/1，下次重置是 12/1。
    expect(getNextTopUpResetLabel(new Date("2026-10-31T16:00:00Z"))).toEqual({
      zh: "12 月 1 日",
      id: "1 Desember"
    })
  })

  it("12 月的下一次重置是 1 月", () => {
    expect(getNextTopUpResetLabel(new Date("2026-12-15T04:00:00Z"))).toEqual({
      zh: "1 月 1 日",
      id: "1 Januari"
    })
  })
})
