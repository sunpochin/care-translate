// 檔案用途：驗證 Cloudflare Worker 全站安全標頭中介層與付款頁面 CSP（含藍新跳轉頁單次 nonce 與 form-action）。
// 所在層：test/routes；針對 Layer 3 DAST 發現之缺漏標頭提供回歸保護。
// 主要關聯：src/index.ts、src/routes/securityHeaders.ts、src/routes/payment.ts。

import { describe, expect, it } from "vitest"
import app from "../../src/index"
import { buildPaymentHtmlCsp } from "../../src/routes/securityHeaders"
import type { Env } from "../../src/config/env"

const makeEnv = (overrides: Partial<Env> = {}): Env =>
  ({
    LINE_CHANNEL_SECRET: "mock-secret",
    PAYMENTS_ENABLED: "true",
    CHECKOUT_LINK_SECRET: "mock-checkout-secret-at-least-32-bytes-long",
    NEWEBPAY_MERCHANT_ID: "MOCK_MERCHANT",
    NEWEBPAY_HASH_KEY: "0123456789abcdef0123456789abcdef",
    NEWEBPAY_HASH_IV: "0123456789abcdef",
    DB: {} as D1Database,
    ...overrides
  }) as unknown as Env

describe("securityHeadersMiddleware", () => {
  it("applies strict baseline headers to API routes and 404 responses", async () => {
    const healthRes = await app.request("/health", {}, makeEnv())
    expect(healthRes.status).toBe(200)
    expect(healthRes.headers.get("X-Content-Type-Options")).toBe("nosniff")
    expect(healthRes.headers.get("X-Frame-Options")).toBe("DENY")
    expect(healthRes.headers.get("Referrer-Policy")).toBe("no-referrer")
    expect(healthRes.headers.get("Permissions-Policy")).toBe(
      "camera=(), microphone=(), geolocation=(), payment=()"
    )
    expect(healthRes.headers.get("Cross-Origin-Opener-Policy")).toBe("same-origin")
    expect(healthRes.headers.get("Cross-Origin-Embedder-Policy")).toBe("credentialless")
    expect(healthRes.headers.get("Cross-Origin-Resource-Policy")).toBe("same-origin")
    expect(healthRes.headers.get("Cache-Control")).toBe("no-store")
    expect(healthRes.headers.get("Content-Security-Policy")).toBe(
      "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"
    )

    const notFoundRes = await app.request("/unknown-route", {}, makeEnv())
    expect(notFoundRes.status).toBe(404)
    expect(notFoundRes.headers.get("X-Content-Type-Options")).toBe("nosniff")
    expect(notFoundRes.headers.get("X-Frame-Options")).toBe("DENY")
  })

  it("applies HTML CSP without script unsafe-inline on /payment/return and /payment/checkout", async () => {
    const returnRes = await app.request("/payment/return", {}, makeEnv())
    expect(returnRes.status).toBe(200)
    expect(returnRes.headers.get("Cache-Control")).toBe("no-store")
    expect(returnRes.headers.get("X-Frame-Options")).toBe("DENY")
    expect(returnRes.headers.get("Content-Security-Policy")).toContain("script-src 'none'")
    expect(returnRes.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'")
    expect(returnRes.headers.get("Content-Security-Policy")).toContain("form-action 'self'")

    const checkoutRes = await app.request("/payment/checkout", {}, makeEnv())
    expect(checkoutRes.status).toBe(403)
    expect(checkoutRes.headers.get("Content-Security-Policy")).toContain("script-src 'none'")
    expect(checkoutRes.headers.get("X-Content-Type-Options")).toBe("nosniff")
  })

  it("builds gateway CSP with script nonce and validated https gateway origin only", () => {
    const csp = buildPaymentHtmlCsp({
      scriptNonce: "abc123==",
      formActionOrigins: [
        "https://ccore.newebpay.com/MPG/mpg_gateway",
        "javascript:alert(1)",
        "http://evil.example/pay"
      ]
    })
    expect(csp).toContain("script-src 'nonce-abc123=='")
    expect(csp).toContain("form-action 'self' https://ccore.newebpay.com")
    expect(csp).not.toContain("javascript:")
    expect(csp).not.toContain("evil.example")
  })
})
