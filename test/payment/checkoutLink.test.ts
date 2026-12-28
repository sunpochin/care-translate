// 檔案用途：驗證加值連結的 HMAC-SHA256 簽章、驗章（有效／缺少／竄改／過期／超過 TTL）與對外網域讀取。
// 所在層：test/payment，保護 src/payment/checkoutLink.ts 的安全邊界邏輯。
// 主要關聯：被 src/webhook/textCommands.ts（簽發）與 src/routes/payment.ts（驗章）共同依賴。

import { describe, expect, it } from "vitest"
import {
  CHECKOUT_LINK_TTL_SECONDS,
  buildSignedCheckoutUrl,
  getCheckoutLinkSecret,
  getPublicAppOrigin,
  signCheckoutLink,
  verifyCheckoutLink
} from "../../src/payment/checkoutLink"
import type { Env } from "../../src/config/env"

const TEST_SECRET = "test-checkout-hmac-secret-32-bytes"
const TENANT_A = "Uaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
const TENANT_B = "Ubbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

describe("checkoutLink HMAC signing & verification", () => {
  it("signs and verifies a valid link within TTL", async () => {
    const nowMs = 1_780_000_000_000
    const signed = await signCheckoutLink(TENANT_A, TEST_SECRET, nowMs)

    expect(await verifyCheckoutLink(signed, TEST_SECRET, nowMs + 60_000)).toBe("valid")
  })

  it("builds a full checkout URL whose query parameters verify cleanly", async () => {
    const nowMs = 1_780_000_000_000
    const urlStr = await buildSignedCheckoutUrl(
      "https://staging.example.workers.dev",
      TENANT_A,
      TEST_SECRET,
      nowMs
    )
    const parsed = new URL(urlStr)
    expect(parsed.origin).toBe("https://staging.example.workers.dev")
    expect(parsed.pathname).toBe("/payment/checkout")

    const verdict = await verifyCheckoutLink(
      {
        tenantId: parsed.searchParams.get("tenantId"),
        exp: parsed.searchParams.get("exp"),
        sig: parsed.searchParams.get("sig")
      },
      TEST_SECRET,
      nowMs + 10_000
    )
    expect(verdict).toBe("valid")
  })

  it("returns missing when tenantId, exp, or sig is absent", async () => {
    const signed = await signCheckoutLink(TENANT_A, TEST_SECRET)
    expect(await verifyCheckoutLink({ ...signed, sig: null }, TEST_SECRET)).toBe("missing")
    expect(await verifyCheckoutLink({ ...signed, exp: "" }, TEST_SECRET)).toBe("missing")
    expect(await verifyCheckoutLink({ ...signed, tenantId: null }, TEST_SECRET)).toBe("missing")
  })

  it("returns invalid when tenantId, exp, sig, or secret is tampered", async () => {
    const nowMs = 1_780_000_000_000
    const signed = await signCheckoutLink(TENANT_A, TEST_SECRET, nowMs)

    expect(await verifyCheckoutLink({ ...signed, tenantId: TENANT_B }, TEST_SECRET, nowMs)).toBe(
      "invalid"
    )
    expect(
      await verifyCheckoutLink(
        { ...signed, exp: String(Number(signed.exp) + 1) },
        TEST_SECRET,
        nowMs
      )
    ).toBe("invalid")
    expect(await verifyCheckoutLink({ ...signed, sig: "A".repeat(43) }, TEST_SECRET, nowMs)).toBe(
      "invalid"
    )
    expect(await verifyCheckoutLink({ ...signed, exp: "1e10" }, TEST_SECRET, nowMs)).toBe("invalid")
    expect(await verifyCheckoutLink(signed, "wrong-secret", nowMs)).toBe("invalid")
  })

  it("returns expired once past exp, and invalid if exp exceeds TTL + clock skew", async () => {
    const nowMs = 1_780_000_000_000
    const signed = await signCheckoutLink(TENANT_A, TEST_SECRET, nowMs)

    const afterExpiry = nowMs + (CHECKOUT_LINK_TTL_SECONDS + 1) * 1000
    expect(await verifyCheckoutLink(signed, TEST_SECRET, afterExpiry)).toBe("expired")

    // 若驗證端時間比簽發端早超過容許誤差（形同異常長效期），應判 invalid
    const farInPast = nowMs - 120_000
    expect(await verifyCheckoutLink(signed, TEST_SECRET, farInPast)).toBe("invalid")
  })

  it("reads trimmed CHECKOUT_LINK_SECRET (>= 32 bytes) and validated HTTPS PUBLIC_APP_ORIGIN safely", () => {
    expect(getCheckoutLinkSecret({ CHECKOUT_LINK_SECRET: "   " } as Env)).toBeNull()
    expect(getCheckoutLinkSecret({ CHECKOUT_LINK_SECRET: "my-short-secret" } as Env)).toBeNull()
    const validSecret = "a".repeat(32)
    expect(getCheckoutLinkSecret({ CHECKOUT_LINK_SECRET: ` ${validSecret} ` } as Env)).toBe(
      validSecret
    )
    expect(getPublicAppOrigin({ PUBLIC_APP_ORIGIN: "https://bot.example.com///" } as Env)).toBe(
      "https://bot.example.com"
    )
    expect(getPublicAppOrigin({ PUBLIC_APP_ORIGIN: "http://bot.example.com" } as Env)).toBeNull()
    expect(
      getPublicAppOrigin({ PUBLIC_APP_ORIGIN: "https://bot.example.com/subpath" } as Env)
    ).toBeNull()
    expect(
      getPublicAppOrigin({ PUBLIC_APP_ORIGIN: "https://user:pass@bot.example.com" } as Env)
    ).toBeNull()
    expect(getPublicAppOrigin({ PUBLIC_APP_ORIGIN: "  " } as Env)).toBeNull()
  })

  it("rejects oversized or non-canonical signatures and non-finite nowMs", async () => {
    const nowMs = 1_780_000_000_000
    const signed = await signCheckoutLink(TENANT_A, TEST_SECRET, nowMs)
    expect(await verifyCheckoutLink({ ...signed, sig: "A".repeat(100) }, TEST_SECRET, nowMs)).toBe(
      "invalid"
    )
    // 修改第 43 字元的最後 2 個未使用 bit，確認非規範編碼會被拒絕
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
    const lastIdx = alphabet.indexOf(signed.sig[42]!)
    const nonCanonical = signed.sig.slice(0, 42) + alphabet[lastIdx ^ 1]!
    expect(await verifyCheckoutLink({ ...signed, sig: nonCanonical }, TEST_SECRET, nowMs)).toBe(
      "invalid"
    )
    expect(await verifyCheckoutLink(signed, TEST_SECRET, Number.NaN)).toBe("invalid")
  })
})
