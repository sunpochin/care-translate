import { describe, it, expect } from "vitest"
import { formatReply } from "../../src/translate/formatter"

describe("formatReply", () => {
  it("returns the trimmed Gemini text unchanged when within limits", () => {
    const result = formatReply("  【印尼文】\nhalo\n  ")

    expect(result).toBe("【印尼文】\nhalo")
  })

  it("returns a fallback message when Gemini returns null", () => {
    const result = formatReply(null)

    expect(result).toBe("抱歉，目前無法完成翻譯，請稍後再傳一次訊息。")
  })

  it("returns a fallback message when Gemini returns an empty string", () => {
    const result = formatReply("   ")

    expect(result).toBe("抱歉，目前無法完成翻譯，請稍後再傳一次訊息。")
  })

  it("truncates text longer than the LINE message limit", () => {
    const longText = "a".repeat(6000)

    const result = formatReply(longText)

    expect(result.length).toBe(5000)
  })

  it("uses a custom fallback message when provided and Gemini returns null", () => {
    const result = formatReply(null, "抱歉，無法辨識這張照片")

    expect(result).toBe("抱歉，無法辨識這張照片")
  })
})
