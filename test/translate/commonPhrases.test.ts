import { describe, it, expect } from "vitest"
import { translateCommonPhrase } from "../../src/translate/commonPhrases"

describe("translateCommonPhrase", () => {
  // 驗證在沒有傳入語言模式的情況下，依然能正確比對並翻譯中文常用短句
  it("translates exact predefined Traditional Chinese caregiver phrases without Gemini", () => {
    expect(translateCommonPhrase("請記得量血壓")).toBe(
      "Tolong ingat untuk mengukur tekanan darah. (Lokal)"
    )
  })

  // 驗證首尾空白與大小寫正常化處理
  it("normalizes spacing and casing for predefined Indonesian phrases", () => {
    expect(translateCommonPhrase("  TERIMA   KASIH  ")).toBe("謝謝你。 (本地)")
    expect(translateCommonPhrase("  BAIK,   BOS!  ")).toBe("好的，老闆。 (本地)")
  })

  // 驗證移去結尾標點符號後，仍能成功匹配常用短句
  it("matches even with trailing punctuation variations", () => {
    expect(translateCommonPhrase("請記得量血壓！")).toBe(
      "Tolong ingat untuk mengukur tekanan darah. (Lokal)"
    )
    expect(translateCommonPhrase("Baik !")).toBe("好的。 (本地)")
    expect(translateCommonPhrase("好的 ！")).toBe("Baik. (Lokal)")
    expect(translateCommonPhrase("sudah minum obat")).toBe("已經吃藥了嗎？ (本地)")
    expect(translateCommonPhrase("好的。")).toBe("Baik. (Lokal)")
  })

  // 短詞常常有連寫、空格與連字號差異，這些固定變體要留在本地表，避免為一句謝謝呼叫外部 API。
  it("translates common short courtesy variants locally", () => {
    expect(translateCommonPhrase("terimakasih")).toBe("謝謝你。 (本地)")
    expect(translateCommonPhrase("Sama sama")).toBe("不客氣。 (本地)")
    expect(translateCommonPhrase("sama-sama")).toBe("不客氣。 (本地)")
    expect(translateCommonPhrase("謝謝")).toBe("Terima kasih. (Lokal)")
    expect(translateCommonPhrase("不客氣")).toBe("Sama-sama. (Lokal)")
  })

  // 驗證非固定常用短句不會被誤命中，應回傳 null 走 LLM 流程
  it("does not guess for free-form messages", () => {
    expect(translateCommonPhrase("阿嬤今天吃藥了嗎？她說肚子痛")).toBeNull()
  })
})
