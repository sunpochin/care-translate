// 檔案用途：統一套用 Cloudflare Worker 全站 HTTP 安全回應標頭與付款頁面 CSP 建構器。
// 所在層：src/routes；掛載於 src/index.ts 主入口並由 src/routes/payment.ts 共用。
// 主要關聯：src/index.ts、src/routes/payment.ts、test/routes/securityHeaders.test.ts。

import type { MiddlewareHandler } from "hono"
import type { Env } from "../config/env"

const DEFAULT_API_CSP =
  "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"

// 產生 128-bit 隨機 base64 nonce，讓藍新自動提交表單的單行內聯腳本免用 'unsafe-inline'。
export const generateCspNonce = (): string => {
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  let binary = ""
  for (const byte of bytes) {
    binary += String.fromCharCode(byte)
  }
  return btoa(binary)
}

// 預設僅接受不含 userinfo 的 https: URL origin；僅在明確指定 allowLoopbackHttp（本機 loopback 請求）時
// 才允許 127.0.0.1／localhost http:，避免非本機誤設把結帳表單導向明文 HTTP 或本機位址。
export const extractSafeOrigin = (
  rawUrl: string | undefined,
  options?: { allowLoopbackHttp?: boolean }
): string | null => {
  if (!rawUrl?.trim()) return null
  try {
    const parsed = new URL(rawUrl.trim())
    if (parsed.username || parsed.password) return null
    if (parsed.protocol === "https:") return parsed.origin
    if (
      options?.allowLoopbackHttp &&
      parsed.protocol === "http:" &&
      (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost")
    ) {
      return parsed.origin
    }
    return null
  } catch {
    return null
  }
}

// 付款結帳／回傳頁不含外部腳本；只有藍新自動跳轉表單會帶入單次 nonce，其餘頁面一律 script-src 'none'。
export const buildPaymentHtmlCsp = (options?: {
  scriptNonce?: string
  formActionOrigins?: Array<string | null | undefined>
  allowLoopbackHttp?: boolean
}): string => {
  const scriptSrc = options?.scriptNonce ? `'nonce-${options.scriptNonce}'` : "'none'"
  const extraOrigins = Array.from(
    new Set(
      (options?.formActionOrigins ?? [])
        .map((url) =>
          extractSafeOrigin(url ?? undefined, { allowLoopbackHttp: options?.allowLoopbackHttp })
        )
        .filter((origin): origin is string => origin !== null)
    )
  )
  const formAction = ["'self'", ...extraOrigins].join(" ")
  return [
    "default-src 'none'",
    `script-src ${scriptSrc}`,
    "style-src 'unsafe-inline'",
    "img-src 'self' data:",
    "object-src 'none'",
    "base-uri 'none'",
    `form-action ${formAction}`,
    "frame-ancestors 'none'"
  ].join("; ")
}

export const securityHeadersMiddleware: MiddlewareHandler<{ Bindings: Env }> = async (c, next) => {
  await next()

  const headers = c.res.headers
  headers.set("X-Content-Type-Options", "nosniff")
  headers.set("X-Frame-Options", "DENY")
  headers.set("Referrer-Policy", "no-referrer")
  headers.set("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=()")
  headers.set("Cross-Origin-Opener-Policy", "same-origin")
  headers.set("Cross-Origin-Embedder-Policy", "credentialless")
  headers.set("Cross-Origin-Resource-Policy", "same-origin")

  if (!headers.has("Cache-Control")) {
    headers.set("Cache-Control", "no-store")
  }
  if (!headers.has("Content-Security-Policy")) {
    headers.set("Content-Security-Policy", DEFAULT_API_CSP)
  }
}
