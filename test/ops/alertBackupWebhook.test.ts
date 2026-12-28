// 檔案用途：驗證 sendAlert 的非 LINE 備援 webhook 通道（ALERT_WEBHOOK_URL）的送出條件、逾時與不洩漏 URL。
// 所在層：test/ops，對應 src/ops/alert.ts 的 postWebhookAlert／sendAlert／hasAlertChannel。
// 主要關聯：告警與機器人共用 LINE token，LINE 壞掉時告警也會一起壞；這組測試釘住「LINE 失敗時改走備援」的契約，
// 以及 sendThrottledAlert 依「任一通道送達」寫節流鍵的行為。

import { describe, it, expect, vi, afterEach } from "vitest"
import {
  sendAlert,
  sendThrottledAlert,
  hasAlertChannel,
  ALERT_WEBHOOK_TIMEOUT_MS
} from "../../src/ops/alert"
import type { Env } from "../../src/config/env"

// 假的 webhook URL；路徑段模擬「URL 內含權杖」，用來斷言它不會出現在 log。
const WEBHOOK_URL = "https://hooks.example.test/services/FAKE-SECRET-TOKEN"

const BASE_ENV: Env = {
  LINE_CHANNEL_SECRET: "secret",
  LINE_CHANNEL_ACCESS_TOKEN: "access-token",
  GEMINI_API_KEY: "gemini-key"
}

const isPush = (url: unknown) => String(url).includes("message/push")
const isWebhook = (url: unknown) => String(url) === WEBHOOK_URL

const memoryKv = () => {
  const store = new Map<string, string>()
  return {
    store,
    binding: {
      get: async (key: string) => store.get(key) ?? null,
      put: async (key: string, value: string) => {
        store.set(key, value)
      },
      delete: async (key: string) => {
        store.delete(key)
      }
    } as unknown as KVNamespace
  }
}

describe("sendAlert 備援 webhook 通道", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it("LINE 推播失敗時改 POST 到 ALERT_WEBHOOK_URL，並回報已送達", async () => {
    const fetchSpy = vi.fn(async (url: unknown) =>
      isPush(url) ? { ok: false, status: 429 } : { ok: true, status: 204 }
    )
    vi.stubGlobal("fetch", fetchSpy)

    const delivered = await sendAlert("翻譯全數失敗（text）", {
      ...BASE_ENV,
      ALERT_LINE_USER_ID: "U-dev",
      ALERT_WEBHOOK_URL: WEBHOOK_URL
    })

    expect(delivered).toBe(true)
    const webhookCall = fetchSpy.mock.calls.find((call) => isWebhook(call[0]))
    expect(webhookCall).toBeDefined()
    const init = (webhookCall as unknown as [string, RequestInit])[1]
    expect(init.method).toBe("POST")
    const body = JSON.parse(init.body as string)
    // Slack 相容讀 text、Discord 讀 content，兩者都要帶。
    expect(body.text).toContain("翻譯全數失敗（text）")
    expect(body.content).toBe(body.text)
    expect(init.signal).toBeInstanceOf(AbortSignal)
  })

  it("LINE 推播成功時不重複送備援，避免同一事件兩邊各響一次", async () => {
    const fetchSpy = vi.fn(async () => ({ ok: true, status: 200 }))
    vi.stubGlobal("fetch", fetchSpy)

    const delivered = await sendAlert("x", {
      ...BASE_ENV,
      ALERT_LINE_USER_ID: "U-dev",
      ALERT_WEBHOOK_URL: WEBHOOK_URL
    })

    expect(delivered).toBe(true)
    expect(fetchSpy.mock.calls.some((call) => isWebhook((call as unknown[])[0]))).toBe(false)
  })

  it("沒設 ALERT_LINE_USER_ID 但有 webhook 時，webhook 成為唯一通道", async () => {
    const fetchSpy = vi.fn(async () => ({ ok: true, status: 200 }))
    vi.stubGlobal("fetch", fetchSpy)

    const delivered = await sendAlert("x", { ...BASE_ENV, ALERT_WEBHOOK_URL: WEBHOOK_URL })

    expect(delivered).toBe(true)
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(isWebhook((fetchSpy.mock.calls[0] as unknown[])[0])).toBe(true)
  })

  it("兩個通道都沒設定時完全不打網路（選填、未設定即 no-op）", async () => {
    const fetchSpy = vi.fn()
    vi.stubGlobal("fetch", fetchSpy)

    expect(await sendAlert("x", { ...BASE_ENV, ALERT_WEBHOOK_URL: "  " })).toBe(false)
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(hasAlertChannel(BASE_ENV)).toBe(false)
    expect(hasAlertChannel({ ...BASE_ENV, ALERT_WEBHOOK_URL: WEBHOOK_URL })).toBe(true)
  })

  it("非 https 的 URL 直接拒用，不送出告警內容", async () => {
    const fetchSpy = vi.fn()
    vi.stubGlobal("fetch", fetchSpy)
    vi.spyOn(console, "log").mockImplementation(() => undefined)

    const delivered = await sendAlert("x", {
      ...BASE_ENV,
      ALERT_WEBHOOK_URL: "http://hooks.example.test/plain"
    })

    expect(delivered).toBe(false)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it("webhook 卡住時在逾時後中止並回報未送達，不會拖住 Worker", async () => {
    vi.useFakeTimers()
    vi.spyOn(console, "log").mockImplementation(() => undefined)
    // 模擬對方永遠不回應，只在收到 abort 時才 reject——跟真實 fetch 的行為一致。
    const fetchSpy = vi.fn(
      (_url: unknown, init?: RequestInit) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")))
        })
    )
    vi.stubGlobal("fetch", fetchSpy)

    const pending = sendAlert("x", { ...BASE_ENV, ALERT_WEBHOOK_URL: WEBHOOK_URL })
    await vi.advanceTimersByTimeAsync(ALERT_WEBHOOK_TIMEOUT_MS)

    await expect(pending).resolves.toBe(false)
  })

  it("不論成功或失敗，log 都不會出現 webhook URL（URL 本身是寫入權杖）", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined)
    const env = { ...BASE_ENV, ALERT_LINE_USER_ID: "U-dev", ALERT_WEBHOOK_URL: WEBHOOK_URL }

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: unknown) =>
        isPush(url) ? { ok: false, status: 401 } : { ok: true, status: 200 }
      )
    )
    await sendAlert("x", env)
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: unknown) => {
        if (isPush(url)) return { ok: false, status: 401 }
        throw new Error(`connect failed ${WEBHOOK_URL}`)
      })
    )
    await sendAlert("x", env)

    const logged = logSpy.mock.calls.map((call) => String(call[0])).join("\n")
    expect(logged).toContain("alert_webhook_sent")
    expect(logged).toContain("alert_webhook_failed")
    expect(logged).not.toContain("FAKE-SECRET-TOKEN")
    expect(logged).not.toContain("hooks.example.test")
  })

  it("LINE 失敗但備援送達時，sendThrottledAlert 視為已通知並寫入節流鍵", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined)
    const fetchSpy = vi.fn(async (url: unknown) =>
      isPush(url) ? { ok: false, status: 401 } : { ok: true, status: 200 }
    )
    vi.stubGlobal("fetch", fetchSpy)
    const kv = memoryKv()
    const env = {
      ...BASE_ENV,
      ALERT_LINE_USER_ID: "U-dev",
      ALERT_WEBHOOK_URL: WEBHOOK_URL,
      BOT_KV: kv.binding
    }

    expect(await sendThrottledAlert("k", "x", env)).toBe(true)
    expect(kv.store.get("alert-throttle:k")).toBe("1")
    expect(await sendThrottledAlert("k", "x", env)).toBe(false)
    expect(fetchSpy.mock.calls.filter((call) => isWebhook((call as unknown[])[0]))).toHaveLength(1)
  })
})
