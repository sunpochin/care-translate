import { describe, it, expect } from "vitest"
import { detectLanguageMode } from "../../src/translate/languageDetect"

describe("detectLanguageMode", () => {
  it("detects traditional Chinese text", () => {
    expect(detectLanguageMode("阿嬤今天吃藥了嗎")).toBe("zh")
  })

  it("detects Indonesian text", () => {
    expect(detectLanguageMode("Apakah nenek sudah minum obat hari ini")).toBe("id")
  })

  it("detects mixed text as Chinese when CJK is present", () => {
    expect(detectLanguageMode("阿嬤sudah makan")).toBe("zh")
  })

  it("returns unknown for empty input", () => {
    expect(detectLanguageMode("   ")).toBe("unknown")
  })

  it("returns unknown for pure numbers or punctuation", () => {
    expect(detectLanguageMode("12:30 !!")).toBe("unknown")
  })
})
