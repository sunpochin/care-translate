// 檔案用途：驗證 LINE webhookEventId 在 KV 上的去重保護與故障 fail-open 行為。
// 所在層：test/webhook，保護 src/webhook/eventDedupe.ts 的冪等判斷與 TTL 寫入。
// 主要關聯：被 src/routes/webhook.ts 的 waitUntil 包裝流程依賴；與 test/routes/webhook.test.ts 互補。

import { describe, it, expect, vi, afterEach } from "vitest"
import {
  claimWebhookEvent,
  WEBHOOK_EVENT_KEY_PREFIX,
  WEBHOOK_EVENT_TTL_SECONDS
} from "../../src/webhook/eventDedupe"
import type { Env } from "../../src/config/env"

const createMockKv = () => {
  const store = new Map<string, string>()
  const kv = {
    get: vi.fn(async (key: string) => store.get(key) ?? null),
    put: vi.fn(async (key: string, value: string) => {
      store.set(key, value)
    })
  } as unknown as KVNamespace
  return { kv, store }
}

describe("claimWebhookEvent", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("claims a new eventId once with 24h TTL and skips subsequent duplicates with redelivery flag in log", async () => {
    const consoleSpy = vi.spyOn(console, "log").mockImplementation(() => undefined)
    const { kv } = createMockKv()
    const env = { BOT_KV: kv } as unknown as Env

    const first = await claimWebhookEvent({ eventId: "evt-1", isRedelivery: false }, env)
    expect(first).toBe(true)
    expect(kv.put).toHaveBeenCalledWith(`${WEBHOOK_EVENT_KEY_PREFIX}evt-1`, "1", {
      expirationTtl: WEBHOOK_EVENT_TTL_SECONDS
    })

    const second = await claimWebhookEvent({ eventId: "evt-1", isRedelivery: true }, env)
    expect(second).toBe(false)

    const third = await claimWebhookEvent({ eventId: "evt-1", isRedelivery: false }, env)
    expect(third).toBe(false)

    const logs = consoleSpy.mock.calls.map((c) => JSON.parse(String(c[0])))
    expect(logs).toContainEqual(
      expect.objectContaining({ type: "webhook_event_duplicate_skipped", detail: "redelivery" })
    )
    expect(logs).toContainEqual(
      expect.objectContaining({ type: "webhook_event_duplicate_skipped", detail: "unflagged" })
    )
  })

  it("returns true without touching KV when eventId is missing", async () => {
    const { kv } = createMockKv()
    const result = await claimWebhookEvent({}, { BOT_KV: kv } as unknown as Env)
    expect(result).toBe(true)
    expect(kv.get).not.toHaveBeenCalled()
    expect(kv.put).not.toHaveBeenCalled()
  })

  it("fails open when BOT_KV is missing or throws", async () => {
    const consoleSpy = vi.spyOn(console, "log").mockImplementation(() => undefined)

    expect(await claimWebhookEvent({ eventId: "evt-no-kv" }, {} as Env)).toBe(true)

    const brokenKv = {
      get: vi.fn().mockRejectedValue(new Error("kv down")),
      put: vi.fn()
    } as unknown as KVNamespace
    expect(await claimWebhookEvent({ eventId: "evt-err-kv" }, { BOT_KV: brokenKv } as Env)).toBe(
      true
    )

    const logs = consoleSpy.mock.calls.map((c) => JSON.parse(String(c[0])))
    expect(logs).toContainEqual(
      expect.objectContaining({ type: "webhook_event_dedupe_unavailable", detail: "no_kv_binding" })
    )
    expect(logs).toContainEqual(
      expect.objectContaining({ type: "webhook_event_dedupe_unavailable", detail: "kv_error" })
    )
  })
})
