import { describe, it, expect } from "vitest"
import { isGroupAllowed } from "../../src/auth/allowedGroups"

describe("isGroupAllowed", () => {
  it("allows any group when the whitelist is not configured", () => {
    expect(isGroupAllowed("G123", undefined)).toBe(true)
    expect(isGroupAllowed("G123", "")).toBe(true)
  })

  it("allows a groupId present in the whitelist", () => {
    expect(isGroupAllowed("G123", "G111,G123,G999")).toBe(true)
  })

  it("rejects a groupId not present in the whitelist", () => {
    expect(isGroupAllowed("G456", "G111,G123,G999")).toBe(false)
  })

  it("allows 1:1 chats (no groupId) even when a whitelist is configured", () => {
    expect(isGroupAllowed(undefined, "G111,G123")).toBe(true)
  })
})
