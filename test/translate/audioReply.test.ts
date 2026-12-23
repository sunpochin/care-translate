import { describe, it, expect } from "vitest"
import { formatAudioReply } from "../../src/translate/audioReply"

describe("formatAudioReply", () => {
  it("labels a Chinese transcript with its Indonesian translation", () => {
    const result = formatAudioReply(
      "zh",
      "阿嬤今天吃藥了嗎",
      "Apakah nenek sudah minum obat hari ini?"
    )

    expect(result).toBe(
      "中文逐字稿：\n阿嬤今天吃藥了嗎\n\n印尼文翻譯：\nApakah nenek sudah minum obat hari ini?"
    )
  })

  it("labels an Indonesian transcript with its Chinese translation", () => {
    const result = formatAudioReply(
      "id",
      "Apakah nenek sudah minum obat hari ini?",
      "阿嬤今天吃藥了嗎"
    )

    expect(result).toBe(
      "印尼文逐字稿：\nApakah nenek sudah minum obat hari ini?\n\n中文翻譯：\n阿嬤今天吃藥了嗎"
    )
  })

  it("falls back to a placeholder when the translation call failed", () => {
    const result = formatAudioReply("zh", "阿嬤今天吃藥了嗎", null)

    expect(result).toBe("中文逐字稿：\n阿嬤今天吃藥了嗎\n\n印尼文翻譯：\n無法翻譯")
  })

  it("falls back to a placeholder when the translation is an empty string", () => {
    const result = formatAudioReply("zh", "阿嬤今天吃藥了嗎", "   ")

    expect(result).toBe("中文逐字稿：\n阿嬤今天吃藥了嗎\n\n印尼文翻譯：\n無法翻譯")
  })
})
