// 檔案用途：驗證 production log 的欄位遮罩與去識別化工具（safeLog、maskLineId 與 isEventAllowed 閘門 log）。
// 所在層：test/privacy，保護 src/privacy/logGuard.ts 與 src/webhook/eventAccess.ts 的個資保護邊界。
// 主要關聯：與 src/auth/quota.ts、src/webhook/eventAccess.ts 的 log 脫敏規定一致。

import { describe, it, expect, vi, afterEach } from "vitest"
import { maskLineId, safeLog } from "../../src/privacy/logGuard"
import { isEventAllowed } from "../../src/webhook/eventAccess"
import type { Env } from "../../src/config/env"

describe("safeLog", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("logs only the allowed metadata fields", () => {
    const consoleSpy = vi.spyOn(console, "log").mockImplementation(() => undefined)

    safeLog({ type: "webhook_reply_sent", status: 200 })

    expect(consoleSpy).toHaveBeenCalledTimes(1)
    const loggedPayload = JSON.parse(consoleSpy.mock.calls[0]![0] as string)
    expect(Object.keys(loggedPayload).sort()).toEqual(["status", "timestamp", "type"])
  })

  it("fills in a timestamp when not provided", () => {
    const consoleSpy = vi.spyOn(console, "log").mockImplementation(() => undefined)

    safeLog({ type: "webhook_invalid_signature" })

    const loggedPayload = JSON.parse(consoleSpy.mock.calls[0]![0] as string)
    expect(typeof loggedPayload.timestamp).toBe("string")
  })
})

describe("maskLineId", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("masks standard 33-char U/C/R IDs to prefix + *** + last 4 chars", () => {
    expect(maskLineId("U1234567890abcdef1234567890abcd12")).toBe("U***cd12")
    expect(maskLineId("Cabcdef1234567890abcdef1234569876")).toBe("C***9876")
    expect(maskLineId("R00000000000000000000000000004321")).toBe("R***4321")
  })

  it("masks short IDs (<9 chars) without leaking a suffix", () => {
    expect(maskLineId("U12345")).toBe("U***")
  })

  it("returns undefined for empty or nullish inputs", () => {
    expect(maskLineId(undefined)).toBeUndefined()
    expect(maskLineId(null)).toBeUndefined()
    expect(maskLineId("")).toBeUndefined()
  })

  it("ensures isEventAllowed never logs raw LINE user or group IDs", () => {
    const consoleSpy = vi.spyOn(console, "log").mockImplementation(() => undefined)
    const rawUser = "U11112222333344445555666677778888"
    const rawGroup = "C99998888777766665555444433332222"

    isEventAllowed({ userId: rawUser, groupId: rawGroup }, {
      ALLOWED_GROUP_IDS: "C00000000000000000000000000000000"
    } as Env)

    const output = consoleSpy.mock.calls.map((c) => String(c[0])).join("\n")
    expect(output).not.toContain(rawUser)
    expect(output).not.toContain(rawGroup)
    expect(output).toContain("U***8888")
    expect(output).toContain("C***2222")
  })
})
