// 檔案用途：驗證用量、訂閱、說明、加值四張 LINE Flex Message 卡片的結構與中印雙語文字內容。
// 所在層：test/line，保護 src/line/flexMessage.ts 的卡片組裝邏輯不因欄位調整而漂移。
// 主要關聯：以型別相容的假資料呼叫 src/line/flexMessage.ts 的 build* 函式，不牽涉 D1／KV 或 LINE API。

import { describe, expect, it } from "vitest"
import {
  buildHelpFlexContainer,
  buildSubscribeFlexContainer,
  buildTopUpFlexContainer,
  buildUsageFlexContainer
} from "../../src/line/flexMessage"

describe("LINE Flex Message Builders", () => {
  it("應正確產生用量查詢 (Usage) Flex Message 結構", () => {
    const quota = {
      allowed: true,
      usedCount: 45,
      limit: 100,
      tier: "free",
      availableUnits: 55
    }

    const flex = buildUsageFlexContainer(quota)
    expect(flex.type).toBe("bubble")
    expect(JSON.stringify(flex)).toContain("45 / 100 句")
    expect(JSON.stringify(flex)).toContain("使用率 45%")
  })

  it("有 dailyUsedUnits 時應顯示今日剩餘 units（Issue #90 每日軟限流）", () => {
    const quota = {
      allowed: true,
      usedCount: 45,
      limit: 100,
      tier: "free",
      availableUnits: 55,
      dailyUsedUnits: 12
    }

    const flex = buildUsageFlexContainer(quota)
    expect(JSON.stringify(flex)).toContain("今日剩餘")
    expect(JSON.stringify(flex)).toContain("18 units")
  })

  it("沒有 dailyUsedUnits 時（例如白名單租戶）不應顯示今日剩餘列", () => {
    const quota = {
      allowed: true,
      usedCount: 0,
      limit: 999999,
      tier: "pro",
      availableUnits: 999999
    }

    const flex = buildUsageFlexContainer(quota)
    expect(JSON.stringify(flex)).not.toContain("今日剩餘")
  })

  it("當用量接近上限時，應套用警告顏色 (#E53935)", () => {
    const quota = {
      allowed: false,
      usedCount: 95,
      limit: 100,
      tier: "free",
      availableUnits: 5
    }

    const flex = buildUsageFlexContainer(quota)
    expect(JSON.stringify(flex)).toContain("#E53935")
  })

  it("當方案為 pro 時，應顯示專業版方案標籤", () => {
    const quota = {
      allowed: true,
      usedCount: 10,
      limit: 1000,
      tier: "pro",
      availableUnits: 990
    }

    const flex = buildUsageFlexContainer(quota)
    expect(JSON.stringify(flex)).toContain("專業版方案 (Pro)")
  })

  it("當方案為訂閱權益 premium 時，應顯示專業版標籤與方案有效期限", () => {
    const quota = {
      allowed: true,
      usedCount: 10,
      limit: 1000,
      tier: "premium",
      availableUnits: 990,
      entitlementEndsAt: "2026-10-20 08:30:00"
    }

    const flex = buildUsageFlexContainer(quota)
    expect(JSON.stringify(flex)).toContain("專業版方案 (Pro)")
    expect(JSON.stringify(flex)).toContain("方案有效至")
    // 只顯示到日期，卡片在手機上一行才放得下；印尼文並列符合雙語規範。
    expect(JSON.stringify(flex)).toContain("2026-10-20 / Aktif s.d.")
  })

  it("免費版租戶不顯示方案有效期限，避免誤以為自己有訂閱", () => {
    const quota = {
      allowed: true,
      usedCount: 10,
      limit: 300,
      tier: "free",
      availableUnits: 290,
      entitlementEndsAt: "2026-10-20 08:30:00"
    }

    expect(JSON.stringify(buildUsageFlexContainer(quota))).not.toContain("方案有效至")
  })

  it("當用量介於 70% 到 90% 之間時，應套用提醒顏色 (#FB8C00)", () => {
    const quota = {
      allowed: true,
      usedCount: 75,
      limit: 100,
      tier: "free",
      availableUnits: 25
    }

    const flex = buildUsageFlexContainer(quota)
    expect(JSON.stringify(flex)).toContain("#FB8C00")
  })

  it("應正確產生訂閱方案比較 (Subscribe) Flex Message 結構", () => {
    const flex = buildSubscribeFlexContainer()
    expect(flex.type).toBe("bubble")
    expect(JSON.stringify(flex)).toContain("免費版 Free Plan")
    expect(JSON.stringify(flex)).toContain("專業版 Pro Plan")
    expect(JSON.stringify(flex)).toContain("NT$ 50 / 月")
  })

  it("應正確產生指令說明 (Help) Flex Message 結構", () => {
    const flex = buildHelpFlexContainer()
    expect(flex.type).toBe("bubble")
    expect(JSON.stringify(flex)).toContain("/用量")
    expect(JSON.stringify(flex)).toContain("/訂閱")
    expect(JSON.stringify(flex)).toContain("/說明")
    expect(JSON.stringify(flex)).toContain("/加值")
  })

  it("用量卡片應顯示預付餘額，並在有紀錄時列出最近扣量", () => {
    const quota = {
      allowed: true,
      usedCount: 45,
      limit: 100,
      tier: "free",
      availableUnits: 55
    }

    const flex = buildUsageFlexContainer(quota, [
      { units: 5, messageType: "photo" as const, createdAt: "2026-09-10T08:00:00.000Z" }
    ])
    const json = JSON.stringify(flex)
    expect(json).toContain("55 units")
    expect(json).toContain("-5 units")
    expect(json).toContain("2026-09-10")
    expect(json).toContain("/加值")
  })

  it("應正確產生加值 (TopUp) Flex Message，列出金額與 units 並列的用量包", () => {
    const flex = buildTopUpFlexContainer(
      [
        { id: "pack_100", name: "小包 Paket Kecil", amount: 10, units: 100 },
        { id: "pack_500", name: "標準包 Paket Standar", amount: 30, units: 500 },
        { id: "pack_1000", name: "大包 Paket Besar", amount: 50, units: 1000 }
      ],
      "https://indo-tw-translate-bot.example.workers.dev/payment/checkout?tenantId=U1"
    )

    expect(flex.type).toBe("bubble")
    const json = JSON.stringify(flex)
    expect(json).toContain("NT$10 ・ 100 units")
    expect(json).toContain("NT$30 ・ 500 units")
    expect(json).toContain("NT$50 ・ 1000 units")
    expect(json).toContain(
      "https://indo-tw-translate-bot.example.workers.dev/payment/checkout?tenantId=U1"
    )
    expect(json).toContain("信用卡")
    // 月加值上限在付款前就要看得到（Issue #117），而且要雙語。
    expect(json).toContain("每戶每月加值上限 NT$50")
    expect(json).toContain("Batas isi ulang NT$50 per bulan")

    // LINE 的 uri action label 上限是 20 個字元，超過整張 Flex Message 會被 LINE API 拒收
    const footer = flex.footer as { contents: Array<{ action?: { label?: string } }> }
    const buttonLabel = footer.contents.find((c) => c.action)?.action?.label ?? ""
    expect(buttonLabel.length).toBeLessThanOrEqual(20)
  })

  it("加值目錄為空時應顯示雙語的無用量包提示，而不是空白卡片", () => {
    const flex = buildTopUpFlexContainer([], "https://example.test/payment/checkout")
    const json = JSON.stringify(flex)
    expect(json).toContain("目前沒有可購買的用量包")
    expect(json).toContain("tidak ada paket")
  })
})
