// 檔案用途：釘住付費入口總開關 PAYMENTS_ENABLED 的 fail-closed 判讀規則。
// 所在層：test/config，只驗 src/config/env.ts 的 isPaymentsEnabled，不碰 HTTP、D1 或 KV。
// 主要關聯：src/config/env.ts；實際的關閉行為由 test/routes/paymentsDisabled.test.ts 與
//         test/webhook/promoTextCommands.test.ts 從外部驗證。

import { describe, expect, it } from "vitest"
import { isPaymentsEnabled, type Env } from "../../src/config/env"
import {
  quotaRejectionMessage,
  INSUFFICIENT_UNITS_MESSAGE,
  INSUFFICIENT_UNITS_MESSAGE_PAID,
  QUOTA_EXCEEDED_MESSAGE,
  QUOTA_EXCEEDED_MESSAGE_PAID,
  type QuotaCheckResult
} from "../../src/auth/quota"

const envWith = (value?: string): Env => ({
  LINE_CHANNEL_SECRET: "sec",
  LINE_CHANNEL_ACCESS_TOKEN: "tok",
  GEMINI_API_KEY: "key",
  ...(value === undefined ? {} : { PAYMENTS_ENABLED: value })
})

describe("PAYMENTS_ENABLED（付費入口總開關）", () => {
  // 這一則是整個旗標最重要的保護：寫成 fail-open 會在藍新特店審核未過時把付款頁曝光出去，屬於合規風險。
  it("變數完全沒有設定時視為關閉（fail-closed）", () => {
    expect(isPaymentsEnabled(envWith())).toBe(false)
  })

  it("空字串、空白字串與明確的 false 都視為關閉", () => {
    for (const value of ["", "   ", "false", "FALSE", "0", "no", "off"]) {
      expect(isPaymentsEnabled(envWith(value))).toBe(false)
    }
  })

  // 拼錯的值不能被當成「有值就是開」：只有明確寫對才開，設定打錯字時要往安全的一側倒。
  it("看起來像開啟但不是約定值的字串仍視為關閉", () => {
    for (const value of ["ture", "enabled", "yes", "on", "1.0", "true!"]) {
      expect(isPaymentsEnabled(envWith(value))).toBe(false)
    }
  })

  it('只有 "true" 與 "1" 才算開啟，大小寫與前後空白不影響', () => {
    for (const value of ["true", "TRUE", "True", " true ", "1", " 1 "]) {
      expect(isPaymentsEnabled(envWith(value))).toBe(true)
    }
  })
})

// 兩種拒絕原因都要跟著旗標換文案。漏掉 quota_exhausted 的話，付費入口開著時
// 「餘額剛好歸零」的人——最需要知道能去哪裡買的那群——會拿到「等下個月」而沒有任何可走的路。
describe("額度拒絕文案跟著付費入口旗標走", () => {
  const exhausted: QuotaCheckResult = {
    allowed: false,
    usedCount: 300,
    limit: 300,
    tier: "free",
    availableUnits: 0,
    reason: "quota_exhausted"
  }
  const insufficient: QuotaCheckResult = {
    ...exhausted,
    availableUnits: 3,
    reason: "insufficient_units"
  }

  it("旗標關閉（未設定）時兩種原因都給推廣期文案，且不提加值", () => {
    for (const result of [exhausted, insufficient]) {
      const message = quotaRejectionMessage(result, envWith())
      expect(message).not.toContain("/加值")
      expect(message).toContain("masa promosi")
    }
    expect(quotaRejectionMessage(exhausted, envWith())).toBe(QUOTA_EXCEEDED_MESSAGE)
    expect(quotaRejectionMessage(insufficient, envWith())).toBe(INSUFFICIENT_UNITS_MESSAGE)
  })

  it("旗標開啟時兩種原因都給得出加值路徑", () => {
    expect(quotaRejectionMessage(exhausted, envWith("true"))).toBe(QUOTA_EXCEEDED_MESSAGE_PAID)
    expect(quotaRejectionMessage(insufficient, envWith("true"))).toBe(
      INSUFFICIENT_UNITS_MESSAGE_PAID
    )
    for (const result of [exhausted, insufficient]) {
      const message = quotaRejectionMessage(result, envWith("true"))
      // 兩版都必須指得出「去加值」這條路；額度完全用罄那版再進一步點名 /加值 指令，
      // 因為它取代的舊文案（「請聯繫管理員升級訂閱方案」）根本沒有可走的路。
      expect(message).toContain("加值")
      // 付費入口開著時不該再說「推廣期，下個月會重置」——那會把可以買的人擋在門外。
      expect(message).not.toContain("masa promosi")
    }
    expect(quotaRejectionMessage(exhausted, envWith("true"))).toContain("/加值")
  })

  it("不傳 env 時沿用 fail-closed 的推廣期文案", () => {
    expect(quotaRejectionMessage(exhausted)).toBe(QUOTA_EXCEEDED_MESSAGE)
    expect(quotaRejectionMessage(insufficient)).toBe(INSUFFICIENT_UNITS_MESSAGE)
  })
})
