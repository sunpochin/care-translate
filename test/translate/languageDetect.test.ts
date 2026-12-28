// 檔案用途：驗證語言方向判斷（detectLanguageMode）與純數字內容辨識（isNumericOnlyContent）。
// 所在層：test/translate，保護 src/translate/languageDetect.ts 的純字串分類邏輯。
// 主要關聯：與 src/webhook/audioHandler.ts 及 src/webhook/textHandler.ts 的語向路由規則對應。

import { describe, it, expect } from "vitest"
import { detectLanguageMode, isNumericOnlyContent } from "../../src/translate/languageDetect"

describe("detectLanguageMode", () => {
  it("detects traditional Chinese text", () => {
    expect(detectLanguageMode("阿嬤今天吃藥了嗎")).toBe("zh")
  })

  it("detects Indonesian text", () => {
    expect(detectLanguageMode("Apakah nenek sudah minum obat hari ini")).toBe("id")
  })

  it("detects Indonesian sentence with a stray Chinese term as Indonesian", () => {
    expect(detectLanguageMode("Nenek sudah minum obat 普拿疼 tadi pagi")).toBe("id")
  })

  it("detects mixed text as Chinese when CJK count meets or exceeds Latin words", () => {
    expect(detectLanguageMode("阿嬤sudah makan")).toBe("zh")
  })

  it("ignores URLs when counting Latin words so Chinese messages with links stay zh", () => {
    expect(detectLanguageMode("請看 https://hospital.example/appointment")).toBe("zh")
    expect(detectLanguageMode("請看https://hospital.example/appointment")).toBe("zh")
    expect(detectLanguageMode("請看 www.hospital.example/appointment")).toBe("zh")
    expect(detectLanguageMode("OK，https://hospital.example/appointment，明天帶阿嬤回診")).toBe(
      "zh"
    )
    expect(detectLanguageMode("https://hospital.example/appointment，明天帶阿嬤回診")).toBe("zh")
    expect(detectLanguageMode("Tolong lihat https://hospital.example/appointment")).toBe("id")
    expect(detectLanguageMode("https://hospital.example/appointment")).toBe("unknown")
  })

  it("ignores medical notation, units, dosing codes, and drug names inside Chinese care instructions", () => {
    expect(detectLanguageMode("請量 BP、HR、SpO2")).toBe("zh")
    expect(detectLanguageMode("停用 Aspirin 100 mg QD")).toBe("zh")
    expect(detectLanguageMode("吃 Panadol Extra 500 mg tid pc")).toBe("zh")
    expect(detectLanguageMode("吃 panadol extra 500 mg tid pc")).toBe("zh")
    expect(detectLanguageMode("安排 X-ray 檢查")).toBe("zh")
    expect(detectLanguageMode("BP 120/80")).toBe("id")
    expect(detectLanguageMode("NENEK SUDAH MINUM OBAT 普拿疼 TADI PAGI")).toBe("id")
    expect(detectLanguageMode("Nenek Sudah Minum Obat 普拿疼 Tadi Pagi")).toBe("id")
    expect(detectLanguageMode("Hati-hati, pelan-pelan, anak-anak sudah minum obat 普拿疼")).toBe(
      "id"
    )
  })

  it("returns unknown for empty input", () => {
    expect(detectLanguageMode("   ")).toBe("unknown")
  })

  it("returns unknown for pure numbers or punctuation", () => {
    expect(detectLanguageMode("12:30 !!")).toBe("unknown")
  })

  it("keeps all-caps English drug names mixed with Chinese as zh when no Indonesian cue appears", () => {
    expect(detectLanguageMode("停用 TYLENOL EXTRA STRENGTH FORTE")).toBe("zh")
  })
})

describe("isNumericOnlyContent", () => {
  it("recognizes numeric-only doses and expressions", () => {
    expect(isNumericOnlyContent("500")).toBe(true)
    expect(isNumericOnlyContent("2 x 1")).toBe(true)
    expect(isNumericOnlyContent("0,5")).toBe(true)
    expect(isNumericOnlyContent("1/2")).toBe(true)
    expect(isNumericOnlyContent("１００")).toBe(true)
  })

  it("rejects empty strings, pure punctuation, timestamp loops, and overly long strings", () => {
    expect(isNumericOnlyContent("")).toBe(false)
    expect(isNumericOnlyContent("+-/")).toBe(false)
    expect(isNumericOnlyContent("00:01 00:01")).toBe(false)
    expect(isNumericOnlyContent("1".repeat(33))).toBe(false)
  })
})
