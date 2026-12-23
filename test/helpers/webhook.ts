// 檔案用途：提供 webhook 相關測試共用的環境設定、LINE 簽章、背景任務收集器與 D1 模擬。
// 所在層：test/helpers，只被 test/routes/webhook.test.ts 與 test/webhook/*.test.ts 匯入。
// 主要關聯：對應 src/routes/webhook.ts 的驗簽輸入與 src/db/ledger.ts 的批次寫入格式。

import { vi } from "vitest"
import type { Env } from "../../src/config/env"

export const CHANNEL_SECRET = "test-channel-secret"

export const TEST_ENV: Env = {
  LINE_CHANNEL_SECRET: CHANNEL_SECRET,
  LINE_CHANNEL_ACCESS_TOKEN: "test-access-token",
  GEMINI_API_KEY: "test-gemini-key"
}

export const signBody = async (rawBody: string): Promise<string> => {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(CHANNEL_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  )
  const bytes = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(rawBody))
  return btoa(String.fromCharCode(...new Uint8Array(bytes)))
}

export const createExecutionContext = (): {
  ctx: ExecutionContext
  waitForBackgroundTasks: () => Promise<unknown>
} => {
  const tasks: Promise<unknown>[] = []
  const ctx = {
    waitUntil: (promise: Promise<unknown>) => {
      tasks.push(promise)
    },
    passThroughOnException: () => undefined
  } as ExecutionContext
  return { ctx, waitForBackgroundTasks: () => Promise.all(tasks) }
}

// 模擬 D1，讓測試可以驗證扣量帳本 (usage_events / credit_ledger) 是否真的被寫入，
// 而不只是看 LINE 回覆內容。batch() 回應固定成功結果，符合 src/db/ledger.ts 的 recordUsageEvent 流程。
export const createMockD1 = (
  tenantRow: Record<string, unknown> | null = null
): { db: D1Database; prepareCalls: string[]; bindCalls: unknown[][] } => {
  const prepareCalls: string[] = []
  const bindCalls: unknown[][] = []
  const run = vi.fn().mockResolvedValue({ success: true })
  const prepare = vi.fn((sql: string) => {
    prepareCalls.push(sql)
    return {
      bind: vi.fn((...args: unknown[]) => {
        bindCalls.push(args)
        return { run, first: vi.fn().mockResolvedValue(tenantRow) }
      })
    }
  })
  const batch = vi
    .fn()
    .mockResolvedValue([
      { meta: { changes: 1 } },
      { meta: { changes: 1 } },
      { meta: { changes: 1 } },
      { meta: { changes: 1 } },
      { meta: { changes: 1 } },
      { results: [{ status: "completed" }] }
    ])
  const db = { prepare, batch } as unknown as D1Database
  return { db, prepareCalls, bindCalls }
}
