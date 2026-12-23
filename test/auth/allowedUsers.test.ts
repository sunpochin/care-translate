import { describe, it, expect } from "vitest"
import { isUserAllowed } from "../../src/auth/allowedUsers"

describe("isUserAllowed", () => {
  it("allows any user when the whitelist is not configured", () => {
    expect(isUserAllowed("U123", undefined)).toBe(true)
    expect(isUserAllowed(undefined, "")).toBe(true)
  })

  it("allows a userId present in the whitelist", () => {
    expect(isUserAllowed("U123", "U111,U123,U999")).toBe(true)
  })

  it("rejects a userId not present in the whitelist", () => {
    expect(isUserAllowed("U456", "U111,U123,U999")).toBe(false)
  })

  it("rejects a missing userId when a whitelist is configured", () => {
    expect(isUserAllowed(undefined, "U111,U123")).toBe(false)
  })
})
