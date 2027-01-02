// 檔案用途：驗證 Cloudflare Worker 全站安全標頭中介層與付款頁面 CSP（含藍新跳轉頁單次 nonce 與 form-action）。
// 所在層：test/routes；針對 Layer 3 DAST 發現之缺漏標頭提供回歸保護。
// 主要關聯：src/index.ts、src/routes/securityHeaders.ts、src/routes/payment.ts。

import { afterAll, beforeAll, describe, expect, it } from "vitest"
import app from "../../src/index"
import { buildPaymentHtmlCsp, extractSafeOrigin } from "../../src/routes/securityHeaders"
import { signCheckoutLink } from "../../src/payment/checkoutLink"
import { createTestD1, fakeLineUserId, type TestD1 } from "../helpers/d1"
import type { Env } from "../../src/config/env"

const makeEnv = (overrides: Partial<Env> = {}): Env => ({
  LINE_CHANNEL_SECRET: "mock-secret",
  LINE_CHANNEL_ACCESS_TOKEN: "mock-access-token",
  GEMINI_API_KEY: "mock-gemini-key",
  PAYMENTS_ENABLED: "true",
  CHECKOUT_LINK_SECRET: "mock-checkout-secret-at-least-32-bytes-long",
  NEWEBPAY_MERCHANT_ID: "MOCK_MERCHANT",
  NEWEBPAY_HASH_KEY: "0123456789abcdef0123456789abcdef",
  NEWEBPAY_HASH_IV: "0123456789abcdef",
  ...overrides
})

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
    expect(checkoutRes.status).toBe(503)
    expect(checkoutRes.headers.get("Content-Security-Policy")).toContain("script-src 'none'")
    expect(checkoutRes.headers.get("X-Content-Type-Options")).toBe("nosniff")
  })

  it("builds gateway CSP with script nonce and validated https gateway origin only", () => {
    const csp = buildPaymentHtmlCsp({
      scriptNonce: "abc123==",
      formActionOrigins: [
        "https://ccore.newebpay.com/MPG/mpg_gateway",
        "javascript:alert(1)",
        "http://evil.example/pay",
        "http://127.0.0.1:8787/pay",
        "http://localhost/pay",
        "https://ccore.newebpay.com@evil.example/pay"
      ]
    })
    expect(csp).toContain("script-src 'nonce-abc123=='")
    expect(csp).toContain("form-action 'self' https://ccore.newebpay.com")
    expect(csp).not.toContain("javascript:")
    expect(csp).not.toContain("evil.example")
    expect(csp).not.toContain("127.0.0.1")
    expect(csp).not.toContain("localhost")

    expect(extractSafeOrigin("http://127.0.0.1:8787/pay")).toBeNull()
    expect(extractSafeOrigin("http://127.0.0.1:8787/pay", { allowLoopbackHttp: true })).toBe(
      "http://127.0.0.1:8787"
    )
    expect(
      extractSafeOrigin("https://user:pass@ccore.newebpay.com/pay", { allowLoopbackHttp: true })
    ).toBeNull()
  })
})

describe("POST /payment/checkout CSP & gateway validation", () => {
  let d1: TestD1
  const checkoutSecret = "mock-checkout-secret-at-least-32-bytes-long"

  beforeAll(async () => {
    d1 = await createTestD1()
  }, 30_000)

  afterAll(async () => {
    await d1?.dispose()
  })

  const postCheckout = async (
    tenantId: string,
    envOverrides: Partial<Env> = {},
    requestUrl = "http://localhost/payment/checkout"
  ) => {
    const signed = await signCheckoutLink(tenantId, checkoutSecret)
    return app.request(
      requestUrl,
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          tenantId,
          exp: signed.exp,
          sig: signed.sig,
          productId: "pack_100"
        }).toString()
      },
      makeEnv({
        DB: d1.db,
        CHECKOUT_LINK_SECRET: checkoutSecret,
        PUBLIC_APP_ORIGIN: "https://example.test",
        ...envOverrides
      })
    )
  }

  it("returns 403 with script-src 'none' for unsigned GET /payment/checkout when DB is bound", async () => {
    const checkoutRes = await app.request("/payment/checkout", {}, makeEnv({ DB: d1.db }))
    expect(checkoutRes.status).toBe(403)
    expect(checkoutRes.headers.get("Content-Security-Policy")).toContain("script-src 'none'")
    expect(checkoutRes.headers.get("X-Content-Type-Options")).toBe("nosniff")
  })

  it.each([
    { label: "http remote URL", gatewayUrl: "http://evil.example/pay" },
    { label: "http 127.0.0.1 on non-loopback request", gatewayUrl: "http://127.0.0.1:8787/pay" },
    { label: "http localhost on non-loopback request", gatewayUrl: "http://localhost/pay" },
    {
      label: "userinfo phishing URL",
      gatewayUrl: "https://ccore.newebpay.com@evil.example/pay"
    },
    { label: "empty gateway URL", gatewayUrl: "" },
    { label: "whitespace gateway URL", gatewayUrl: "   " }
  ])(
    "rejects unsafe gateway URL ($label) with 503 before creating a pending order",
    async ({ gatewayUrl }) => {
      const tenantId = fakeLineUserId()
      const res = await postCheckout(
        tenantId,
        { NEWEBPAY_PAY_GATEWAY_URL: gatewayUrl },
        "https://example.test/payment/checkout"
      )
      expect(res.status).toBe(503)
      expect(res.headers.get("Content-Security-Policy")).toContain("script-src 'none'")

      const row = await d1.db
        .prepare("SELECT COUNT(*) AS n FROM prepaid_orders WHERE tenant_id = ?")
        .bind(tenantId)
        .first<{ n: number }>()
      expect(row?.n).toBe(0)
    }
  )

  it("allows loopback http gateway URL only on loopback requests", async () => {
    const tenantId = fakeLineUserId()
    const res = await postCheckout(
      tenantId,
      { NEWEBPAY_PAY_GATEWAY_URL: "  http://127.0.0.1:8787/pay  " },
      "http://localhost/payment/checkout"
    )
    expect(res.status).toBe(200)
    expect(res.headers.get("Content-Security-Policy")).toContain(
      "form-action 'self' http://127.0.0.1:8787"
    )
    const html = await res.text()
    expect(html).toContain('action="http://127.0.0.1:8787/pay"')
  })

  it("emits matching per-request script nonce and gateway origin in CSP on successful checkout", async () => {
    const firstTenant = fakeLineUserId()
    const secondTenant = fakeLineUserId()

    const firstRes = await postCheckout(firstTenant)
    expect(firstRes.status).toBe(200)
    const firstCsp = firstRes.headers.get("Content-Security-Policy") ?? ""
    const firstHtml = await firstRes.text()
    const firstMatch = firstHtml.match(/<script nonce="([^"]+)">/)
    expect(firstMatch?.[1]).toBeTruthy()
    const firstNonce = firstMatch![1]
    expect(firstCsp).toContain(`script-src 'nonce-${firstNonce}'`)
    expect(firstCsp).toContain("form-action 'self' https://ccore.newebpay.com")
    expect(firstCsp).not.toContain("script-src 'unsafe-inline'")

    const secondRes = await postCheckout(secondTenant)
    expect(secondRes.status).toBe(200)
    const secondCsp = secondRes.headers.get("Content-Security-Policy") ?? ""
    const secondHtml = await secondRes.text()
    const secondMatch = secondHtml.match(/<script nonce="([^"]+)">/)
    expect(secondMatch?.[1]).toBeTruthy()
    const secondNonce = secondMatch![1]
    expect(secondCsp).toContain(`script-src 'nonce-${secondNonce}'`)
    expect(secondNonce).not.toBe(firstNonce)
  })
})
