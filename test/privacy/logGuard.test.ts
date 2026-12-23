import { describe, it, expect, vi, afterEach } from "vitest"
import { safeLog } from "../../src/privacy/logGuard"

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
