// 檔案用途：驗證 Issue #72 的照片辨識輸出守門——四段標題完整性與中文摘要／印尼文譯文雙向數字一致性檢查。
// 所在層：test/translate，保護 src/translate/photoGuard.ts 的純字串處理邏輯。
// 主要關聯：四段標題字串取自 src/gemini/prompt.ts 的 PHOTO_INSTRUCTION，與 test/webhook/photoHandler.test.ts 互補。

import { describe, expect, it } from "vitest"
import {
  PHOTO_UNCLEAR_PROMPT_HINT,
  applyPhotoGuard,
  extractMedicationHighlights,
  extractPhotoSections,
  isUnclearPhotoResult
} from "../../src/translate/photoGuard"

const FALLBACK = "抱歉，無法辨識這張照片。"

const buildText = (raw: string, id: string, summary: string, confirm: string): string =>
  `辨識原文：\n${raw}\n\n印尼文翻譯：\n${id}\n\n中文摘要：\n${summary}\n\n需要確認的地方：\n${confirm}`

describe("photoGuard（Issue #72）", () => {
  it("四段標題齊全且數字一致時，應原樣通過並照常扣量", () => {
    const text = buildText("500mg，每日一次", "500mg, sekali sehari", "藥量 500mg", "無")

    const result = applyPhotoGuard(text, FALLBACK)

    expect(result.text).toBe(text)
    expect(result.chargeable).toBe(true)
    expect(result.failureType).toBeUndefined()
  })

  it("缺少任一段標題時，應整段換成 fallback 且不扣量", () => {
    const text = "辨識原文：\n500mg\n\n中文摘要：\n藥量 500mg\n\n需要確認的地方：\n無"

    const result = applyPhotoGuard(text, FALLBACK)

    expect(result.text).toBe(FALLBACK)
    expect(result.chargeable).toBe(false)
    expect(result.failureType).toBe("missing_section")
  })

  it("四段標題順序錯誤時，應視為結構不可靠", () => {
    const text =
      "中文摘要：\n藥量 500mg\n\n辨識原文：\n500mg\n\n印尼文翻譯：\n500mg\n\n需要確認的地方：\n無"

    const result = applyPhotoGuard(text, FALLBACK)

    expect(result.text).toBe(FALLBACK)
    expect(result.chargeable).toBe(false)
    expect(result.failureType).toBe("missing_section")
  })

  it("中文摘要出現辨識原文沒有的數字時，應替換摘要但保留其餘三段並照常扣量", () => {
    const text = buildText("原文只提到 500mg", "500mg", "藥量 50mg", "無")

    const result = applyPhotoGuard(text, FALLBACK)

    expect(result.chargeable).toBe(true)
    expect(result.failureType).toBe("number_mismatch")
    expect(result.text).toContain("辨識原文：\n原文只提到 500mg")
    expect(result.text).toContain("印尼文翻譯：\n500mg")
    expect(result.text).toContain("摘要中的數字與辨識原文不一致")
    expect(result.text).not.toContain("藥量 50mg")
    expect(result.text).toContain("中文摘要的數字與辨識原文不一致，已用辨識原文為準，請另外確認。")
  })

  it("需要確認的地方原本不是「無」時，應保留原內容並補一行提醒", () => {
    const text = buildText("原文只提到 500mg", "500mg", "藥量 50mg", "字跡有點模糊")

    const result = applyPhotoGuard(text, FALLBACK)

    expect(result.text).toContain("字跡有點模糊")
    expect(result.text).toContain("中文摘要的數字與辨識原文不一致，已用辨識原文為準，請另外確認。")
  })

  it("全形數字應正規化後比對，一致時應通過", () => {
    const text = buildText("每次５００ｍｇ", "500mg", "藥量 500mg", "無")

    const result = applyPhotoGuard(text, FALLBACK)

    expect(result.chargeable).toBe(true)
    expect(result.failureType).toBeUndefined()
  })

  it("多個數字時只要有一個對不上，就視為不一致", () => {
    const text = buildText("每次 500mg，一天 2 次", "500mg, 2 kali", "一天 2 次，每次 300mg", "無")

    const result = applyPhotoGuard(text, FALLBACK)

    expect(result.failureType).toBe("number_mismatch")
  })

  it("原文有數字但摘要沒有數字時，應視為一致（不誤判）", () => {
    const text = buildText("每次 500mg", "500mg", "請依醫囑服用", "無")

    const result = applyPhotoGuard(text, FALLBACK)

    expect(result.chargeable).toBe(true)
    expect(result.failureType).toBeUndefined()
  })

  it("摘要只用中文數字（不比對）時，即使辨識原文完全沒有數字也應通過", () => {
    const text = buildText("每日三次，一次一顆", "3 kali sehari", "一天吃三次藥，一次一顆", "無")

    const result = applyPhotoGuard(text, FALLBACK)

    expect(result.chargeable).toBe(true)
    expect(result.failureType).toBeUndefined()
  })

  it("千分位逗號應被視為同一個數字", () => {
    const text = buildText("藥費 1,000 元", "1000", "藥費 1000 元", "無")

    const result = applyPhotoGuard(text, FALLBACK)

    expect(result.chargeable).toBe(true)
    expect(result.failureType).toBeUndefined()
  })

  it("逗號當小數點時不能被誤判成千分位（0,5 應視為 0.5，不是 5）", () => {
    const text = buildText("每次 0,5mg", "0,5mg", "藥量 5mg", "無")

    const result = applyPhotoGuard(text, FALLBACK)

    expect(result.failureType).toBe("number_mismatch")
  })

  it("逗號當小數點且摘要正確引用時應通過", () => {
    const text = buildText("每次 0,5mg", "0,5mg", "藥量 0,5mg", "無")

    const result = applyPhotoGuard(text, FALLBACK)

    expect(result.chargeable).toBe(true)
    expect(result.failureType).toBeUndefined()
  })

  it("標題齊全但中文摘要內容是空的，應視為結構不可靠而不是通過", () => {
    const text = "辨識原文：\n500mg\n\n印尼文翻譯：\n500mg\n\n中文摘要：\n\n需要確認的地方：\n無"

    const result = applyPhotoGuard(text, FALLBACK)

    expect(result.text).toBe(FALLBACK)
    expect(result.chargeable).toBe(false)
    expect(result.failureType).toBe("missing_section")
  })

  it("需要確認的地方標題存在但內容空白，應視為結構不可靠", () => {
    const text =
      "辨識原文：\n500mg\n\n印尼文翻譯：\n500mg\n\n中文摘要：\n藥量 500mg\n\n需要確認的地方：\n  "

    const result = applyPhotoGuard(text, FALLBACK)

    expect(result.chargeable).toBe(false)
    expect(result.failureType).toBe("missing_section")
  })

  it("印尼文翻譯出現原文沒有的數字時，應在譯文前加雙語警告並列出該數字", () => {
    const text = buildText("每次 500mg", "50mg sekali minum", "藥量 500mg", "無")

    const result = applyPhotoGuard(text, FALLBACK)

    expect(result.chargeable).toBe(true)
    expect(result.failureType).toBe("number_mismatch")
    expect(result.mismatchedSections).toEqual(["translation"])
    expect(result.text).toContain(
      "印尼文翻譯：\n⚠️ Angka berikut tidak ditemukan di teks asli: 50."
    )
    expect(result.text).toContain("50mg sekali minum")
    expect(result.text).toContain("中文摘要：\n藥量 500mg")
    expect(result.text).toContain("印尼文翻譯的數字與辨識原文不一致，請家屬協助確認。")
  })

  it("中文摘要與印尼文翻譯同時數字不一致時，應同時標記兩段並各自保護", () => {
    const text = buildText("每次 500mg", "50mg", "藥量 250mg", "無")

    const result = applyPhotoGuard(text, FALLBACK)

    expect(result.chargeable).toBe(true)
    expect(result.failureType).toBe("number_mismatch")
    expect(result.mismatchedSections).toEqual(["summary", "translation"])
    expect(result.text).toContain("⚠️ Angka berikut tidak ditemukan di teks asli: 50.")
    expect(result.text).toContain("摘要中的數字與辨識原文不一致")
    expect(result.text).not.toContain("藥量 250mg")
  })

  it("原文用中文數字（每日三次、一次一顆）而印尼文譯文用阿拉伯數字時，應比對通過", () => {
    const text = buildText(
      "每日三次，一次一顆",
      "3 kali sehari, 1 tablet sekali minum",
      "每日三次、每次一顆",
      "無"
    )

    const result = applyPhotoGuard(text, FALLBACK)

    expect(result.text).toBe(text)
    expect(result.chargeable).toBe(true)
    expect(result.failureType).toBeUndefined()
  })

  it("0.125 或 0,125 應解析為小數 0.125，不得被吃成整數 125", () => {
    const mismatchDot = applyPhotoGuard(
      buildText("每次 0.125mg", "0.125mg", "藥量 125mg", "無"),
      FALLBACK
    )
    expect(mismatchDot.failureType).toBe("number_mismatch")
    expect(mismatchDot.mismatchedSections).toEqual(["summary"])

    const mismatchComma = applyPhotoGuard(
      buildText("每次 0,125mg", "125mg", "藥量 0,125mg", "無"),
      FALLBACK
    )
    expect(mismatchComma.failureType).toBe("number_mismatch")
    expect(mismatchComma.mismatchedSections).toEqual(["translation"])

    const crossMatch = applyPhotoGuard(
      buildText("每次 0.125mg", "0,125mg", "藥量 0.125mg", "無"),
      FALLBACK
    )
    expect(crossMatch.failureType).toBeUndefined()

    // 整數部分超過 3 位的 1234.567 不得當成千分位吃成 1234567
    const nonThousand = applyPhotoGuard(
      buildText("編號 1234.567", "1234.567", "編號 1234567", "無"),
      FALLBACK
    )
    expect(nonThousand.failureType).toBe("number_mismatch")

    // 寫法一致的千分位 1.000 維持比對通過
    const sameThousand = applyPhotoGuard(
      buildText("總量 1.000", "1.000", "總量 1.000", "無"),
      FALLBACK
    )
    expect(sameThousand.failureType).toBeUndefined()
  })

  it("中文小數（如零點五毫克、一點二五毫克）應完整解析為小數，不得拆成整數放行十倍劑量錯誤", () => {
    const tenfoldError = applyPhotoGuard(
      buildText("每次零點五毫克", "5 mg sekali minum", "每次 5 毫克", "無"),
      FALLBACK
    )
    expect(tenfoldError.failureType).toBe("number_mismatch")
    expect(tenfoldError.mismatchedSections).toEqual(["summary", "translation"])

    const validHalfMg = applyPhotoGuard(
      buildText("每次零點五毫克", "0,5 mg sekali minum", "每次 0.5 毫克", "無"),
      FALLBACK
    )
    expect(validHalfMg.failureType).toBeUndefined()

    const validMultiDigit = applyPhotoGuard(
      buildText("每次一點二五毫克", "1,25 mg sekali minum", "每次 1.25 毫克", "無"),
      FALLBACK
    )
    expect(validMultiDigit.failureType).toBeUndefined()

    const unsupportedExpression = applyPhotoGuard(
      buildText("編號一點二點三", "2 mg", "藥量 2 mg", "無"),
      FALLBACK
    )
    expect(unsupportedExpression.failureType).toBe("number_mismatch")
    expect(unsupportedExpression.mismatchedSections).toEqual(["summary", "translation"])
  })

  it("中文分數、帶分數與萬位數（如四分之一顆、一又二分之一顆、一萬單位）應完整解析，不得拆出子數字放行倍數錯誤", () => {
    const fourfoldError = applyPhotoGuard(
      buildText("每次四分之一顆", "1 tablet sekali minum", "每次 1 顆", "無"),
      FALLBACK
    )
    expect(fourfoldError.failureType).toBe("number_mismatch")
    expect(fourfoldError.mismatchedSections).toEqual(["summary", "translation"])

    const validQuarter = applyPhotoGuard(
      buildText("每次四分之一顆", "0,25 tablet sekali minum", "每次 0.25 顆", "無"),
      FALLBACK
    )
    expect(validQuarter.failureType).toBeUndefined()

    const validMixed = applyPhotoGuard(
      buildText("每次一又二分之一顆", "1,5 tablet sekali minum", "每次 1.5 顆", "無"),
      FALLBACK
    )
    expect(validMixed.failureType).toBeUndefined()

    const mixedComponentLeak = applyPhotoGuard(
      buildText("每次一又二分之一顆", "2 tablet sekali minum", "每次 1 顆", "無"),
      FALLBACK
    )
    expect(mixedComponentLeak.failureType).toBe("number_mismatch")
    expect(mixedComponentLeak.mismatchedSections).toEqual(["summary", "translation"])

    const tenThousandMismatch = applyPhotoGuard(
      buildText("每日一萬單位", "1 unit sehari", "每日 1 單位", "無"),
      FALLBACK
    )
    expect(tenThousandMismatch.failureType).toBe("number_mismatch")
  })

  it("中文帶半表達式（如一顆半、兩湯匙半、半顆、一次半顆）應解析為含 0.5 的完整數值，不得漏出整數 1 放行劑量錯誤", () => {
    const halfTabletLeak = applyPhotoGuard(
      buildText("每次一顆半", "1 tablet sekali minum", "每次 1 顆", "無"),
      FALLBACK
    )
    expect(halfTabletLeak.failureType).toBe("number_mismatch")
    expect(halfTabletLeak.mismatchedSections).toEqual(["summary", "translation"])

    const validOneAndHalf = applyPhotoGuard(
      buildText("每次一顆半", "1,5 tablet sekali minum", "每次 1.5 顆", "無"),
      FALLBACK
    )
    expect(validOneAndHalf.failureType).toBeUndefined()

    const onceHalfTablet = applyPhotoGuard(
      buildText("一次半顆", "0,5 tablet sekali minum", "每次 0.5 顆", "無"),
      FALLBACK
    )
    expect(onceHalfTablet.failureType).toBeUndefined()

    const eatHalfLeak = applyPhotoGuard(
      buildText("每次吃一半", "1 tablet", "每次 1 顆", "無"),
      FALLBACK
    )
    expect(eatHalfLeak.failureType).toBe("number_mismatch")
    expect(eatHalfLeak.mismatchedSections).toEqual(["summary", "translation"])

    const ocrWhitespaceHalfLeaks = [
      "每次一顆 半",
      "每次一顆\n半",
      "每次一 顆半",
      "每次一 顆 半",
      "等待一 個 半小時"
    ]
    for (const raw of ocrWhitespaceHalfLeaks) {
      const leak = applyPhotoGuard(buildText(raw, "1 tablet", "每次 1 顆", "無"), FALLBACK)
      expect(leak.failureType, raw).toBe("number_mismatch")
      expect(leak.mismatchedSections, raw).toEqual(["summary", "translation"])

      const valid = applyPhotoGuard(buildText(raw, "1.5 tablet", "每次 1.5 顆", "無"), FALLBACK)
      expect(valid.failureType, raw).toBeUndefined()
    }

    const separatedHalfUnit = applyPhotoGuard(
      buildText("每日一次 半 mg", "1.5 mg", "每日 1.5 mg", "無"),
      FALLBACK
    )
    expect(separatedHalfUnit.failureType).toBe("number_mismatch")
    expect(separatedHalfUnit.mismatchedSections).toEqual(["summary", "translation"])

    const validSeparatedHalfUnit = applyPhotoGuard(
      buildText("每日一次 半 mg", "1 kali sehari, 0.5 mg", "每日 1 次 0.5 mg", "無"),
      FALLBACK
    )
    expect(validSeparatedHalfUnit.failureType).toBeUndefined()
  })

  it("頻率或劑量後緊接半＋重量／體積／時間單位，以及中文小數接半單位，不得誤合出 1.5 或 5.5 等倍數劑量", () => {
    const fusedCases = [
      { raw: "每日一次半毫升", trans: "Minum 1.5 ml sehari", sum: "每日 1.5 毫升" },
      { raw: "每日一次半毫克", trans: "Minum 1.5 mg sehari", sum: "每日 1.5 毫克" },
      { raw: "每日兩次半公克", trans: "Minum 2.5 g sehari", sum: "每日 2.5 公克" },
      { raw: "每八小時半毫克", trans: "Minum 8.5 mg tiap 8 jam", sum: "每 8 小時 8.5 毫克" },
      { raw: "每十二小時半毫升", trans: "Minum 12.5 ml tiap 12 jam", sum: "每 12 小時 12.5 毫升" },
      { raw: "每日一次半ml", trans: "Minum 1.5 ml sehari", sum: "每日 1.5 ml" },
      { raw: "每日一次半mg", trans: "Minum 1.5 mg sehari", sum: "每日 1.5 mg" },
      { raw: "每日一次半 mg", trans: "Minum 1.5 mg sehari", sum: "每日 1.5 mg" },
      { raw: "每日一次半\n毫升", trans: "Minum 1.5 ml sehari", sum: "每日 1.5 毫升" },
      { raw: "每日一次半g", trans: "Minum 1.5 g sehari", sum: "每日 1.5 g" },
      { raw: "每日一次半cc", trans: "Minum 1.5 cc sehari", sum: "每日 1.5 cc" },
      { raw: "一次半克", trans: "Minum 1.5 g sekali", sum: "一次 1.5 克" },
      { raw: "每次一顆半小時後吃", trans: "Minum 1.5 tablet", sum: "每次 1.5 顆" },
      { raw: "每次一顆半天後再吃", trans: "1.5 tablet sekali minum", sum: "每次 1.5 顆" },
      { raw: "每次一顆半月後回診", trans: "1.5 tablet sekali minum", sum: "每次 1.5 顆" }
    ]

    for (const c of fusedCases) {
      const res = applyPhotoGuard(buildText(c.raw, c.trans, c.sum, "無"), FALLBACK)
      expect(res.failureType, c.raw).toBe("number_mismatch")
      expect(res.mismatchedSections, c.raw).toEqual(["summary", "translation"])
    }

    const decimalTailLeak = applyPhotoGuard(
      buildText("每次零點五顆半小時前吃", "Minum 5.5 tablet", "每次 5.5 顆", "無"),
      FALLBACK
    )
    expect(decimalTailLeak.failureType).toBe("number_mismatch")
    expect(decimalTailLeak.mismatchedSections).toEqual(["summary", "translation"])

    const decimalTailZeroLeak = applyPhotoGuard(
      buildText("每次零點五顆半小時前吃", "Minum 0 tablet", "每次 0 顆", "無"),
      FALLBACK
    )
    expect(decimalTailZeroLeak.failureType).toBe("number_mismatch")
    expect(decimalTailZeroLeak.mismatchedSections).toEqual(["summary", "translation"])

    const validCases = [
      buildText("每日一次半毫升", "1 kali sehari, 0.5 ml", "每日 1 次 0.5 毫升", "無"),
      buildText("每日一次半ml", "1 kali sehari, 0.5 ml", "每日 1 次 0.5 ml", "無"),
      buildText("每日一次半 mg", "1 kali sehari, 0.5 mg", "每日 1 次 0.5 mg", "無"),
      buildText("每日一次半\n毫升", "1 kali sehari, 0.5 ml", "每日 1 次 0.5 毫升", "無"),
      buildText("每日一次半g", "1 kali sehari, 0.5 g", "每日 1 次 0.5 g", "無"),
      buildText("每次一顆半小時後吃", "1 tablet, 0.5 jam", "每次 1 顆，0.5 小時後吃", "無"),
      buildText(
        "每次一顆半天後再吃",
        "1 tablet, minum lagi setelah 0.5 hari",
        "每次 1 顆，0.5 天後再吃",
        "無"
      ),
      buildText("每次零點五顆半小時前吃", "0.5 tablet, 0.5 jam", "每次 0.5 顆，0.5 小時前吃", "無"),
      buildText("每次一克半", "1.5 g sekali minum", "每次 1.5 克", "無"),
      buildText("等待一個半小時", "Tunggu 1.5 jam", "等待 1.5 小時", "無")
    ]

    for (const valid of validCases) {
      expect(applyPhotoGuard(valid, FALLBACK).failureType).toBeUndefined()
    }
  })

  it("中文整數簡稱（如一百五、一千五、一萬五）應保留位值為 150／1500／15000，不得誤算成 105 或放行錯誤讀數", () => {
    const bpAbbrevMismatch = applyPhotoGuard(
      buildText("收縮壓一百五毫米汞柱", "Tekanan sistolik 105 mmHg", "收縮壓 105 mmHg", "無"),
      FALLBACK
    )
    expect(bpAbbrevMismatch.failureType).toBe("number_mismatch")
    expect(bpAbbrevMismatch.mismatchedSections).toEqual(["summary", "translation"])

    const thousandAbbrevMismatch = applyPhotoGuard(
      buildText("每日一千五單位", "1005 unit sehari", "每日 1005 單位", "無"),
      FALLBACK
    )
    expect(thousandAbbrevMismatch.failureType).toBe("number_mismatch")
    expect(thousandAbbrevMismatch.mismatchedSections).toEqual(["summary", "translation"])

    const tenThousandAbbrevMismatch = applyPhotoGuard(
      buildText("總量一萬五單位", "10005 unit", "總量 10005 單位", "無"),
      FALLBACK
    )
    expect(tenThousandAbbrevMismatch.failureType).toBe("number_mismatch")
    expect(tenThousandAbbrevMismatch.mismatchedSections).toEqual(["summary", "translation"])

    const ambiguousDigitsMismatch = applyPhotoGuard(
      buildText("收縮壓一百五六", "106 mmHg", "收縮壓 106 mmHg", "無"),
      FALLBACK
    )
    expect(ambiguousDigitsMismatch.failureType).toBe("number_mismatch")
    expect(ambiguousDigitsMismatch.mismatchedSections).toEqual(["summary", "translation"])

    const validAbbrevCases = [
      buildText("收縮壓一百五毫米汞柱", "Tekanan sistolik 150 mmHg", "收縮壓 150 mmHg", "無"),
      buildText("收縮壓一百零五毫米汞柱", "Tekanan sistolik 105 mmHg", "收縮壓 105 mmHg", "無"),
      buildText("每日一千五單位", "1500 unit sehari", "每日 1500 單位", "無"),
      buildText("每日一千二百五單位", "1250 unit sehari", "每日 1250 單位", "無"),
      buildText("總量一萬五單位", "15000 unit", "總量 15000 單位", "無"),
      buildText("總量一萬零五單位", "10005 unit", "總量 10005 單位", "無"),
      buildText("西元二〇二六年", "Tahun 2026", "2026 年", "無")
    ]

    for (const valid of validAbbrevCases) {
      expect(applyPhotoGuard(valid, FALLBACK).failureType, valid).toBeUndefined()
    }
  })

  it("中文概數區間（如兩三顆、一兩天、三四小時）不得串接成 23／12／34 放行錯誤劑量", () => {
    const approxRanges = [
      { raw: "每次兩三顆", trans: "23 tablet sekali minum", sum: "每次 23 顆" },
      { raw: "休息一兩天", trans: "Istirahat 12 hari", sum: "休息 12 天" },
      { raw: "間隔三四小時", trans: "Tiap 34 jam", sum: "間隔 34 小時" },
      { raw: "每次一二顆", trans: "12 tablet sekali minum", sum: "每次 12 顆" }
    ]
    for (const c of approxRanges) {
      const res = applyPhotoGuard(buildText(c.raw, c.trans, c.sum, "無"), FALLBACK)
      expect(res.failureType, c.raw).toBe("number_mismatch")
      expect(res.mismatchedSections, c.raw).toEqual(["summary", "translation"])
    }
  })

  it("OCR 在中文小數／分數／帶分數中插入空白或換行時，仍應完整解析而不得漏出整數元件", () => {
    const compoundWhitespaceLeaks = [
      { raw: "每次零點 五毫克", trans: "5 mg sekali minum", sum: "每次 5 毫克" },
      { raw: "每次零\n點 五毫克", trans: "5 mg sekali minum", sum: "每次 5 毫克" },
      { raw: "每次四分之 一顆", trans: "1 tablet sekali minum", sum: "每次 1 顆" },
      { raw: "每次四 分 之 一顆", trans: "1 tablet sekali minum", sum: "每次 1 顆" },
      { raw: "每次一又 二分之 一顆", trans: "2 tablet sekali minum", sum: "每次 2 顆" },
      { raw: "每次零點 五 顆 半小時前吃", trans: "5 tablet", sum: "每次 5 顆" }
    ]
    for (const c of compoundWhitespaceLeaks) {
      const res = applyPhotoGuard(buildText(c.raw, c.trans, c.sum, "無"), FALLBACK)
      expect(res.failureType, c.raw).toBe("number_mismatch")
      expect(res.mismatchedSections, c.raw).toEqual(["summary", "translation"])
    }

    const validCompoundWhitespace = [
      buildText("每次零點 五毫克", "0.5 mg sekali minum", "每次 0.5 毫克", "無"),
      buildText("每次四分之 一顆", "0.25 tablet sekali minum", "每次 0.25 顆", "無"),
      buildText("每次一又 二分之 一顆", "1.5 tablet sekali minum", "每次 1.5 顆", "無")
    ]
    for (const valid of validCompoundWhitespace) {
      expect(applyPhotoGuard(valid, FALLBACK).failureType, valid).toBeUndefined()
    }
  })

  it("中文百分比（如百分之五）應與阿拉伯 % 記號維持一致尺度，不得放行 0.05% 百倍濃度誤差", () => {
    const hundredfoldError = applyPhotoGuard(
      buildText(
        "使用百分之五葡萄糖溶液",
        "Gunakan larutan glukosa 0.05%",
        "使用 0.05% 葡萄糖溶液",
        "無"
      ),
      FALLBACK
    )
    expect(hundredfoldError.failureType).toBe("number_mismatch")
    expect(hundredfoldError.mismatchedSections).toEqual(["summary", "translation"])

    const unitMismatch = applyPhotoGuard(
      buildText("使用百分之五葡萄糖溶液", "Gunakan 5 mg", "使用 5 毫克", "無"),
      FALLBACK
    )
    expect(unitMismatch.failureType).toBe("number_mismatch")
    expect(unitMismatch.mismatchedSections).toEqual(["summary", "translation"])

    const validPercent = applyPhotoGuard(
      buildText("使用百分之五葡萄糖溶液", "Gunakan larutan glukosa 5%", "使用 5% 葡萄糖溶液", "無"),
      FALLBACK
    )
    expect(validPercent.failureType).toBeUndefined()

    const validPersen = applyPhotoGuard(
      buildText(
        "使用百分之五葡萄糖溶液",
        "Gunakan larutan glukosa 5 persen",
        "使用 5% 葡萄糖溶液",
        "無"
      ),
      FALLBACK
    )
    expect(validPersen.failureType).toBeUndefined()

    const arabicPercentMismatch = applyPhotoGuard(
      buildText(
        "使用 5% 葡萄糖溶液",
        "Gunakan larutan glukosa 0.05%",
        "使用 0.05% 葡萄糖溶液",
        "無"
      ),
      FALLBACK
    )
    expect(arabicPercentMismatch.failureType).toBe("number_mismatch")
    expect(arabicPercentMismatch.mismatchedSections).toEqual(["summary", "translation"])

    const chineseNumeralPercentUnitLeak = applyPhotoGuard(
      buildText("使用五％葡萄糖溶液", "Gunakan 5 mg", "使用 5 毫克", "無"),
      FALLBACK
    )
    expect(chineseNumeralPercentUnitLeak.failureType).toBe("number_mismatch")
    expect(chineseNumeralPercentUnitLeak.mismatchedSections).toEqual(["summary", "translation"])

    const validChineseNumeralPercent = applyPhotoGuard(
      buildText("使用五％葡萄糖溶液", "Gunakan larutan glukosa 5%", "使用 5% 葡萄糖溶液", "無"),
      FALLBACK
    )
    expect(validChineseNumeralPercent.failureType).toBeUndefined()
  })

  it("省略前導零的中文小數（如點五毫克）應解析為 0.5 並阻擋 5mg 十倍誤差，同時不誤傷點眼藥水與幾點鐘", () => {
    const omittedZeroTenfold = applyPhotoGuard(
      buildText("每次點五毫克", "5 mg sekali minum", "每次 5 毫克", "無"),
      FALLBACK
    )
    expect(omittedZeroTenfold.failureType).toBe("number_mismatch")
    expect(omittedZeroTenfold.mismatchedSections).toEqual(["summary", "translation"])

    const validOmittedZero = applyPhotoGuard(
      buildText("每次點五毫克", "0.5 mg sekali minum", "每次 0.5 毫克", "無"),
      FALLBACK
    )
    expect(validOmittedZero.failureType).toBeUndefined()

    const validEyeDropVerb = applyPhotoGuard(
      buildText("睡前點一滴", "Teteskan 1 tetes sebelum tidur", "睡前點 1 滴", "無"),
      FALLBACK
    )
    expect(validEyeDropVerb.failureType).toBeUndefined()

    const twentyDropsFalseDecimal = applyPhotoGuard(
      buildText("睡前點二十滴", "Teteskan 0.2 tetes sebelum tidur", "睡前點 0.2 滴", "無"),
      FALLBACK
    )
    expect(twentyDropsFalseDecimal.failureType).toBe("number_mismatch")
    expect(twentyDropsFalseDecimal.mismatchedSections).toEqual(["summary", "translation"])

    const validTwentyDrops = applyPhotoGuard(
      buildText("睡前點二十滴", "Teteskan 20 tetes sebelum tidur", "睡前點 20 滴", "無"),
      FALLBACK
    )
    expect(validTwentyDrops.failureType).toBeUndefined()

    const validClockTime = applyPhotoGuard(
      buildText("8點一顆", "Jam 8 minum 1 tablet", "8 點 1 顆", "無"),
      FALLBACK
    )
    expect(validClockTime.failureType).toBeUndefined()
  })

  it("中文時間點接劑量（如早上八點一顆、晚上九點兩顆）應拆成 8 與 1，不得誤合為 8.1 放行錯誤劑量", () => {
    const clockDecimalLeak = applyPhotoGuard(
      buildText("早上八點一顆", "8.1 tablet sekali minum", "每次 8.1 顆", "無"),
      FALLBACK
    )
    expect(clockDecimalLeak.failureType).toBe("number_mismatch")
    expect(clockDecimalLeak.mismatchedSections).toEqual(["summary", "translation"])

    const bareClockDecimalLeak = applyPhotoGuard(
      buildText("八點一顆", "8.1 tablet sekali minum", "每次 8.1 顆", "無"),
      FALLBACK
    )
    expect(bareClockDecimalLeak.failureType).toBe("number_mismatch")
    expect(bareClockDecimalLeak.mismatchedSections).toEqual(["summary", "translation"])

    const eveningClockTwoTablets = applyPhotoGuard(
      buildText("晚上九點兩顆", "9.2 tablet sekali minum", "每次 9.2 顆", "無"),
      FALLBACK
    )
    expect(eveningClockTwoTablets.failureType).toBe("number_mismatch")
    expect(eveningClockTwoTablets.mismatchedSections).toEqual(["summary", "translation"])

    const validClockTimes = [
      buildText("早上八點一顆", "Jam 8 pagi minum 1 tablet", "早上 8 點 1 顆", "無"),
      buildText("八點一顆", "Jam 8 minum 1 tablet", "8 點 1 顆", "無"),
      buildText("晚上九點兩顆", "Jam 9 malam minum 2 tablet", "晚上 9 點 2 顆", "無"),
      buildText("每次一點五顆", "1.5 tablet sekali minum", "每次 1.5 顆", "無"),
      buildText("每次三點五顆", "3.5 tablet sekali minum", "每次 3.5 顆", "無"),
      buildText("每日一點五毫克", "1.5 mg sehari", "每日 1.5 毫克", "無"),
      buildText("每次八點五毫克", "8.5 mg sekali minum", "每次 8.5 毫克", "無")
    ]
    for (const valid of validClockTimes) {
      expect(applyPhotoGuard(valid, FALLBACK).failureType, valid).toBeUndefined()
    }

    const decimalDoseNotClockLeak = applyPhotoGuard(
      buildText("每次三點五顆", "5 tablet sekali minum", "每次 5 顆", "無"),
      FALLBACK
    )
    expect(decimalDoseNotClockLeak.failureType).toBe("number_mismatch")
    expect(decimalDoseNotClockLeak.mismatchedSections).toEqual(["summary", "translation"])

    const dailyDecimalNotClockLeak = applyPhotoGuard(
      buildText("每日一點五毫克", "5 mg sehari", "每日 5 毫克", "無"),
      FALLBACK
    )
    expect(dailyDecimalNotClockLeak.failureType).toBe("number_mismatch")
    expect(dailyDecimalNotClockLeak.mismatchedSections).toEqual(["summary", "translation"])

    const halfHourClockLeak = applyPhotoGuard(
      buildText("早上八點半一顆", "8.5 tablet sekali minum", "每次 8.5 顆", "無"),
      FALLBACK
    )
    expect(halfHourClockLeak.failureType).toBe("number_mismatch")
    expect(halfHourClockLeak.mismatchedSections).toEqual(["summary", "translation"])

    const oneThirtyClockLeak = applyPhotoGuard(
      buildText("下午一點半吃一顆", "1.5 tablet sekali minum", "每次 1.5 顆", "無"),
      FALLBACK
    )
    expect(oneThirtyClockLeak.failureType).toBe("number_mismatch")
    expect(oneThirtyClockLeak.mismatchedSections).toEqual(["summary", "translation"])

    const validHalfHourClock = applyPhotoGuard(
      buildText(
        "早上八點半一顆",
        "Jam setengah sembilan pagi minum 1 tablet",
        "早上 8 點半 1 顆",
        "無"
      ),
      FALLBACK
    )
    expect(validHalfHourClock.failureType).toBeUndefined()

    const validHalfHourWithHalfDose = applyPhotoGuard(
      buildText(
        "早上八點半半顆",
        "Jam setengah sembilan pagi minum 0.5 tablet",
        "早上 8 點半 0.5 顆",
        "無"
      ),
      FALLBACK
    )
    expect(validHalfHourWithHalfDose.failureType).toBeUndefined()
  })

  it("非數詞中文詞彙（一般、一起、萬一、千萬、百憂解、萬芳醫院、零食）不得污染允許數字集合", () => {
    const cases: Array<[string, string, string]> = [
      ["一般狀況服用", "Minum 1 tablet", "服用 1 顆"],
      ["飯後一起吃", "Minum 1 tablet", "吃 1 顆"],
      ["萬一發燒就醫", "Minum 1 tablet", "發燒 1 次"],
      ["千萬不要停藥", "Minum 10000 tablet", "不要超過 10000 顆"],
      ["百憂解膠囊", "100 mg", "100 毫克"],
      ["萬芳醫院開立", "10000 mg", "10000 毫克"],
      ["避免吃零食", "0 mg", "0 毫克"]
    ]
    for (const [raw, idText, summary] of cases) {
      const result = applyPhotoGuard(buildText(raw, idText, summary, "無"), FALLBACK)
      expect(result.failureType, `${raw} vs ${idText}`).toBe("number_mismatch")
      expect(result.mismatchedSections, `${raw}`).toEqual(["summary", "translation"])
    }
  })

  it("睡前／每早／每晚／夜間／早晨接一點五或一點二五毫克時不得誤拆成鐘點放行 5 或 25 mg", () => {
    const prefixes = ["睡前", "每早", "每晚", "夜間", "早晨"]
    for (const prefix of prefixes) {
      const fiveMgLeak = applyPhotoGuard(
        buildText(`${prefix}一點五毫克`, "5 mg sekali minum", "每次 5 毫克", "無"),
        FALLBACK
      )
      expect(fiveMgLeak.failureType, `${prefix} 5mg`).toBe("number_mismatch")
      expect(fiveMgLeak.mismatchedSections).toEqual(["summary", "translation"])

      const validOnePointFive = applyPhotoGuard(
        buildText(`${prefix}一點五毫克`, "1.5 mg sekali minum", "每次 1.5 毫克", "無"),
        FALLBACK
      )
      expect(validOnePointFive.failureType, `${prefix} 1.5mg`).toBeUndefined()

      const twentyFiveMgLeak = applyPhotoGuard(
        buildText(`${prefix}一點二五毫克`, "25 mg sekali minum", "每次 25 毫克", "無"),
        FALLBACK
      )
      expect(twentyFiveMgLeak.failureType, `${prefix} 25mg`).toBe("number_mismatch")
      expect(twentyFiveMgLeak.mismatchedSections).toEqual(["summary", "translation"])

      const validOnePointTwoFive = applyPhotoGuard(
        buildText(`${prefix}一點二五毫克`, "1.25 mg sekali minum", "每次 1.25 毫克", "無"),
        FALLBACK
      )
      expect(validOnePointTwoFive.failureType, `${prefix} 1.25mg`).toBeUndefined()
    }
  })

  it("重點一／重點五與每次點一至兩滴不得誤判成省略前導零小數 0.1／0.5", () => {
    const keyPointOne = applyPhotoGuard(
      buildText("重點一：記得喝水", "Minum 0.1 gelas air", "喝 0.1 杯水", "無"),
      FALLBACK
    )
    expect(keyPointOne.failureType).toBe("number_mismatch")
    expect(keyPointOne.mismatchedSections).toEqual(["summary", "translation"])

    const keyPointFive = applyPhotoGuard(
      buildText("重點五：飯後吃", "Minum 0.5 tablet", "吃 0.5 顆", "無"),
      FALLBACK
    )
    expect(keyPointFive.failureType).toBe("number_mismatch")
    expect(keyPointFive.mismatchedSections).toEqual(["summary", "translation"])

    const eyeDropRange = applyPhotoGuard(
      buildText("每次點一至兩滴", "Teteskan 0.1 tetes", "點 0.1 滴", "無"),
      FALLBACK
    )
    expect(eyeDropRange.failureType).toBe("number_mismatch")
    expect(eyeDropRange.mismatchedSections).toEqual(["summary", "translation"])
  })

  it("半＋公升／公分／小匙／大匙／小包／大包／單位／量／劑／份／丸／貼／噴／下／秒／膠囊／mm／ug 不得與前一個次數誤併為 1.5", () => {
    const units = [
      "公升",
      "公分",
      "小匙",
      "大匙",
      "小包",
      "大包",
      "單位",
      "量",
      "劑",
      "份",
      "丸",
      "貼",
      "噴",
      "下",
      "秒",
      "膠囊",
      " mm",
      " ug",
      " μg"
    ]
    for (const unit of units) {
      const mergedLeak = applyPhotoGuard(
        buildText(`每日一次半${unit}`, `1.5${unit.trim()}`, `每日 1.5${unit.trim()}`, "無"),
        FALLBACK
      )
      expect(mergedLeak.failureType, unit).toBe("number_mismatch")
      expect(mergedLeak.mismatchedSections, unit).toEqual(["summary", "translation"])

      const validHalf = applyPhotoGuard(
        buildText(`每日一次半${unit}`, `1 kali sehari 0.5`, `每日 1 次 0.5`, "無"),
        FALLBACK
      )
      expect(validHalf.failureType, `${unit} valid`).toBeUndefined()
    }
  })

  it("OCR 點前空白、時段＋一點五單位／顆／mm／ug／分鐘、省略前導零誤判與非數詞慣用語皆須正確把關", () => {
    // 1. OCR 在數字與「點」間插入空白不得拆成整數 + 0.x。
    const ocrSpaced = [
      ["一 點五毫克", "1.5 mg", "5 mg"],
      ["一\n點五毫克", "1.5 mg", "0.5 mg"],
      ["零 點五毫克", "0.5 mg", "0 mg"],
      ["零 點五％", "0.5%", "0%"],
      ["三 點 二五毫克", "3.25 mg", "0.25 mg"]
    ] as const
    for (const [src, ok, bad] of ocrSpaced) {
      expect(
        applyPhotoGuard(buildText(src, ok, ok, "無"), FALLBACK).failureType,
        `${src} ok`
      ).toBeUndefined()
      expect(
        applyPhotoGuard(buildText(src, bad, bad, "無"), FALLBACK).failureType,
        `${src} bad`
      ).toBe("number_mismatch")
    }

    // 2. 早上一點五單位／顆／湯匙／ug／mm／睡前一點五分鐘不可拆成鐘點放行 5。
    const nonClockDecimals = [
      "早上一點五單位",
      "早上一點五顆",
      "晚上兩點五顆",
      "早上一點五湯匙",
      "早上一點五 ug",
      "早上一點五 mm",
      "睡前一點五分鐘"
    ]
    for (const src of nonClockDecimals) {
      const leak = applyPhotoGuard(buildText(src, "5", "5", "無"), FALLBACK)
      expect(leak.failureType, `${src} leak`).toBe("number_mismatch")
    }
    expect(
      applyPhotoGuard(buildText("早上一點五單位", "1.5 unit", "1.5 單位", "無"), FALLBACK)
        .failureType
    ).toBeUndefined()
    expect(
      applyPhotoGuard(buildText("早上八點五分", "Jam 8:05", "8 點 5 分", "無"), FALLBACK)
        .failureType
    ).toBeUndefined()

    // 3. kg／cm／mm 省略前導零小數應統一解析為 0.5 而非 5。
    for (const unit of ["kg", "cm", "mm"]) {
      const leak = applyPhotoGuard(
        buildText(`每次點五 ${unit}`, `5 ${unit}`, `5 ${unit}`, "無"),
        FALLBACK
      )
      expect(leak.failureType, `點五 ${unit} leak`).toBe("number_mismatch")
      const valid = applyPhotoGuard(
        buildText(`每次點五 ${unit}`, `0.5 ${unit}`, `0.5 ${unit}`, "無"),
        FALLBACK
      )
      expect(valid.failureType, `點五 ${unit} valid`).toBeUndefined()
    }

    // 4. 晚點／早點／吃點／喝點／痛點／紅點／時間點／清點／容器量詞不可誤轉 0.1。
    const notLeadingDecimal = [
      ["晚點一顆", "0.1 tablet"],
      ["早點一顆", "0.1 tablet"],
      ["早點一包", "0.1 bungkus"],
      ["貼於痛點一片", "0.1 lembar"],
      ["紅點一片", "0.1 lembar"],
      ["時間點一顆", "0.1 tablet"],
      ["吃點一碗粥", "0.1 mangkok"],
      ["多喝點一杯水", "0.1 gelas"],
      ["痛點一個位置", "0.1"],
      ["清點三個藥袋", "0.3 bungkus"],
      ["每次點一瓶", "0.1 botol"]
    ] as const
    for (const [src, bad] of notLeadingDecimal) {
      expect(
        applyPhotoGuard(buildText(src, bad, bad, "無"), FALLBACK).failureType,
        `${src} bad`
      ).toBe("number_mismatch")
    }

    // 5. 非數詞慣用語不得污染允許集合；「三餐飯後」須允許 3。
    const idiomaticLeaks = [
      ["萬一量血壓", "11000"],
      ["萬一回診", "11000"],
      ["萬分小心", "10000"],
      ["十分嚴重請注意", "10 mg"],
      ["百分比", "100"],
      ["休息一下再吃", "1 tablet"],
      ["搖一下", "1 tablet"],
      ["有一點頭暈", "1 tablet"],
      ["晚一點吃", "1 tablet"],
      ["多喝一點水", "1 tablet"],
      ["一時忘記", "1 tablet"],
      ["一度發燒", "1 tablet"],
      ["這一點二位", "1.2"]
    ] as const
    for (const [src, bad] of idiomaticLeaks) {
      expect(
        applyPhotoGuard(buildText(src, bad, bad, "無"), FALLBACK).failureType,
        `${src} bad`
      ).toBe("number_mismatch")
    }
    expect(
      applyPhotoGuard(buildText("這一點，一點五毫克", "1 mg", "1 毫克", "無"), FALLBACK).failureType
    ).toBe("number_mismatch")
    expect(
      applyPhotoGuard(buildText("這一點，一點五毫克", "1.5 mg", "1.5 毫克", "無"), FALLBACK)
        .failureType
    ).toBeUndefined()
    expect(
      applyPhotoGuard(
        buildText("三餐飯後一顆", "3 kali sehari, 1 tablet", "三餐 1 顆", "無"),
        FALLBACK
      ).failureType
    ).toBeUndefined()
  })

  it("印尼文譯文大量幻覺數字或超長單一數字 token 時警告文字應截斷列出並維持精簡", () => {
    const manyNumbers = Array.from({ length: 25 }, (_, i) => i + 100).join(", ")
    const result = applyPhotoGuard(buildText("每日一顆", manyNumbers, "每日 1 顆", "無"), FALLBACK)
    expect(result.failureType).toBe("number_mismatch")
    expect(result.text).toContain("(+17 lainnya)")
    expect(result.text).toContain("等（共 25 個）")
    expect(result.text).not.toContain("124、")

    const hugeToken = "9".repeat(4500)
    const hugeResult = applyPhotoGuard(
      buildText("每日一顆", hugeToken, "每日 1 顆", "無"),
      FALLBACK
    )
    expect(hugeResult.failureType).toBe("number_mismatch")
    const warningLines = hugeResult.text
      .split("\n")
      .filter((line) => line.startsWith("⚠️"))
      .join("\n")
    expect(warningLines).toContain(`${"9".repeat(32)}…`)
    expect(warningLines).not.toContain("9".repeat(100))
  })

  it("長串連續中文數字無「半」字、重複省略小數／半量詞或 Step 5 重複詞時皆須維持線性時間", () => {
    const start = Date.now()
    applyPhotoGuard(buildText(`${"一".repeat(10_000)}X`, "1", "1", "無"), FALLBACK)
    applyPhotoGuard(buildText("點五mg".repeat(10_000), "0.5", "0.5", "無"), FALLBACK)
    applyPhotoGuard(buildText("一顆半".repeat(10_000), "1.5", "1.5", "無"), FALLBACK)
    applyPhotoGuard(buildText("一點二 ".repeat(8_000), "1.2", "1.2", "無"), FALLBACK)
    applyPhotoGuard(buildText("休息 一下 ".repeat(8_000), "1", "1", "無"), FALLBACK)
    applyPhotoGuard(buildText("1..2..".repeat(4_000), "1", "1", "無"), FALLBACK)
    applyPhotoGuard(buildText("1..".repeat(4_000), "1", "1", "無"), FALLBACK)
    expect(Date.now() - start).toBeLessThan(1_000)
  })

  it("混寫阿拉伯數字＋中文點小數、鐘點保護、丸貼前導小數與 ASCII 單位＋半皆須正確解析", () => {
    // 1. 混寫「0 點五毫克」「0 點兩毫克」「1 點五毫克」「3 點二五毫克」「0 點五％」「1 點五% 分次」等不得漏出錯誤劑量／濃度。
    const mixedCases = [
      ["0 點五毫克", "0.5 mg", "5 mg"],
      ["每次 0 點五毫克", "0.5 mg", "0 mg"],
      ["0 點兩毫克", "0.2 mg", "2 mg"],
      ["0 點两毫克", "0.2 mg", "2 mg"],
      ["1 點兩毫克", "1.2 mg", "2 mg"],
      ["0 點兩％", "0.2%", "2%"],
      ["0 點五％", "0.5%", "5%"],
      ["0 點五‰", "0.05%", "0.5%"],
      ["1 點五毫克", "1.5 mg", "5 mg"],
      ["1 點五毫克", "1.5 mg", "1 mg"],
      ["１ 點五毫克", "1.5 mg", "5 mg"],
      ["1點五毫克", "1.5 mg", "5 mg"],
      ["3 點二五毫克", "3.25 mg", "25 mg"],
      ["2 點五顆", "2.5 tablet", "5 tablet"],
      ["早上 1 點五顆", "1.5 tablet", "5 tablet"],
      ["1 點五% 分次", "1.5%", "5%"],
      ["5 點五%分次塗抹", "5.5%", "5%"],
      ["1 點二%瓶", "1.2%", "2%"],
      ["1 點二%管", "1.2%", "2%"],
      ["1 點二%包", "1.2%", "2%"],
      ["1 點二%顆", "1.2%", "2%"],
      ["早上 1 點二％", "1.2%", "2%"],
      ["早上 8 點一%", "8.1%", "1%"],
      ["早上 8 點二‰", "0.82%", "0.2%"],
      ["1 點五分次", "1.5", "5"],
      ["1 點五 分包", "1.5", "1"],
      ["1 點五 分兩次", "1.5", "1"],
      ["1 點二 分包", "1.2", "1"],
      ["早上 1 點二 分兩次", "1.2", "1"],
      ["早上一點二分包", "1.2", "1"],
      ["早上一點二分兩次", "1.2", "1"],
      ["1 點五 persen", "1.5%", "1.5"],
      ["0 點五 persen", "0.5%", "0.5"],
      ["早上 1 點二 persen", "1.2%", "1"],
      ["8點五毫克", "8.5 mg", "5 mg"],
      ["睡前8點五毫克", "8.5 mg", "5 mg"],
      ["飯後，0 點五毫克", "0.5 mg", "5 mg"],
      ["飯後，0 點二五毫克", "0.25 mg", "25 mg"],
      ["飯後，0 點五％", "0.5%", "5%"],
      ["飯後，0 點五 persen", "0.5%", "5%"],
      ["早餐後,0 點五毫克", "0.5 mg", "5 mg"],
      ["1 點五毫克，2 點五毫克", "2.5 mg", "5 mg"],
      ["1 點五毫克.2 點五毫克", "2.5 mg", "5 mg"],
      ["含有點五毫克", "0.5 mg", "5 mg"],
      ["含有點二五毫克", "0.25 mg", "25 mg"],
      ["還有點五毫克", "0.5 mg", "5 mg"],
      ["有點五%", "0.5%", "5%"],
      ["有點五％", "0.5%", "5%"],
      ["有點五‰", "0.05%", "0.5%"],
      ["有點五顆", "0.5 tablet", "5 tablet"],
      ["有點二五顆", "0.25 tablet", "25 tablet"],
      ["含 有點五％", "0.5%", "5%"],
      ["帶有點五％", "0.5%", "5%"]
    ] as const
    for (const [src, ok, bad] of mixedCases) {
      expect(
        applyPhotoGuard(buildText(src, ok, ok, "無"), FALLBACK).failureType,
        `${src} ok=${ok}`
      ).toBeUndefined()
      expect(
        applyPhotoGuard(buildText(src, bad, bad, "無"), FALLBACK).failureType,
        `${src} bad=${bad}`
      ).toBe("number_mismatch")
    }

    // 1b. 混寫百分比不得與一般數字／小數尺度混淆。
    expect(
      applyPhotoGuard(buildText("0 點五％", "0.5 mg", "0.5 mg", "無"), FALLBACK).failureType
    ).toBe("number_mismatch")
    expect(
      applyPhotoGuard(buildText("0 點五％", "0.005", "0.005", "無"), FALLBACK).failureType
    ).toBe("number_mismatch")

    // 1c. 混寫鐘點保護：不誤轉為 8.1／12.1／8.5／1.2（多空白前綴亦須識別）。
    for (const [src, ok, bad] of [
      ["8點一顆", "8 jam 1 tablet", "8.1 tablet"],
      ["12點一包", "12 jam 1 bungkus", "12.1 bungkus"],
      ["8點半一顆", "8 jam 1 tablet", "8.5 tablet"],
      ["早上       1 點二顆", "1 jam 2 tablet", "1.2 tablet"],
      ["早上 8 點五分", "8", "8.5"]
    ] as const) {
      expect(
        applyPhotoGuard(buildText(src, ok, ok, "無"), FALLBACK).failureType,
        `clock ${src} ok=${ok}`
      ).toBeUndefined()
      expect(
        applyPhotoGuard(buildText(src, bad, bad, "無"), FALLBACK).failureType,
        `clock ${src} bad=${bad}`
      ).toBe("number_mismatch")
    }
    expect(
      applyPhotoGuard(buildText("晚上 9 點兩顆", "9 2", "9 2", "無"), FALLBACK).failureType
    ).toBeUndefined()
    expect(
      applyPhotoGuard(buildText("晚上 9 點兩顆", "9.2", "9.2", "無"), FALLBACK).failureType
    ).toBe("number_mismatch")

    // 1d. 混寫異常前導（含多分隔／全形分隔）／複合尾段／多人寫含「兩」／分之＋混寫須 fail-closed。
    for (const [src, bad] of [
      ["1點二點三毫克", "0.3 mg"],
      ["1點二點三毫克", "1.2 mg"],
      ["1 點二點五毫克", "0.5 mg"],
      ["1點二又二分之一", "0.5"],
      ["1點二又二分之一", "1.2"],
      ["0點五分之二", "0.5"],
      ["1.5 點五毫克", "5 mg"],
      ["0.1 點五毫克", "5 mg"],
      ["1,000 點五毫克", "5 mg"],
      ["1,000.5 點五毫克", "1 mg"],
      ["1,000,000 點五毫克", "1 mg"],
      ["1,000,000.5 點五毫克", "1000 mg"],
      ["1.2.3 點五毫克", "1 mg"],
      ["1.2.3.4 點五毫克", "1.2 mg"],
      ["100.5.3 點五毫克", "100 mg"],
      ["12.34.56 點五毫克", "12 mg"],
      ["1.5..2 點一毫克", "2.1 mg"],
      ["1．5 點五毫克", "5.5 mg"],
      ["0.5．1 點五毫克", "1.5 mg"],
      ["1，000 點五毫克", "0.5 mg"],
      ["四 分之 1 點五毫克", "1.5 mg"],
      ["四 分之 0 點五毫克", "0.5 mg"],
      ["0 點五十毫克", "50 mg"],
      ["0 點兩三毫克", "23 mg"]
    ] as const) {
      expect(
        applyPhotoGuard(buildText(src, bad, bad, "無"), FALLBACK).failureType,
        `malformed ${src} bad=${bad}`
      ).toBe("number_mismatch")
    }

    // 1e. 「分」與「之」之間超過 16 個空白或「分之／又＋點五」須整段 fail-closed，不得放行 0.5 或 10×–100× 過量 5／25／5%。
    for (const [src, bad] of [
      [`四 分${" ".repeat(20)}之 一顆半`, "1.5"],
      [`四 分${" ".repeat(20)}之 點五毫克`, "0.5"],
      [`四 分${" ".repeat(20)}之 點五毫克`, "5"],
      ["四 分之 點五毫克", "5 mg"],
      ["四 分之 點五％", "5%"],
      ["四 分之 點五顆", "5 tablet"],
      ["四 分之 點一毫克", "1 mg"],
      ["百分之 點五毫克", "5 mg"],
      ["千分之 點五毫克", "5 mg"],
      ["一又 點五毫克", "5 mg"],
      ["四 分之 點五 瓶", "5"],
      ["四 分之 點五 滴", "5"],
      ["四 分之 點二五 瓶", "25"],
      ["一又 點五 瓶", "5"],
      [".5 點五毫克", "5 mg"],
      ["．0 點五毫克", "5 mg"],
      [",.5 點五毫克", "5.5 mg"],
      ["，.5 點五毫克", "5.5 mg"],
      ["a.5 點五毫克", "5.5 mg"]
    ] as const) {
      expect(
        applyPhotoGuard(buildText(src, bad, bad, "無"), FALLBACK).failureType,
        `connector ${src} bad=${bad}`
      ).toBe("number_mismatch")
    }

    // 2. 丸／貼 省略前導零小數應解析為 0.5 並擋住 5；份／噴／下／秒 刻意不納入以免誤傷動詞與餐飲詞。
    for (const unit of ["丸", "貼"]) {
      expect(
        applyPhotoGuard(buildText(`每次點五 ${unit}`, "0.5", "0.5", "無"), FALLBACK).failureType,
        `點五 ${unit} ok`
      ).toBeUndefined()
      expect(
        applyPhotoGuard(buildText(`每次點五 ${unit}`, "5", "5", "無"), FALLBACK).failureType,
        `點五 ${unit} bad`
      ).toBe("number_mismatch")
    }
    for (const [src, bad] of [
      ["點一下", "0.1"],
      ["輕點一下", "0.1"],
      ["請點一下", "0.1"],
      ["每次點五下", "0.5"],
      ["點五秒", "0.5"],
      ["餐點一份", "0.1"],
      ["甜點一份", "0.1"],
      ["點五噴", "0.5"]
    ] as const) {
      expect(
        applyPhotoGuard(buildText(src, bad, bad, "無"), FALLBACK).failureType,
        `excluded ${src} bad=${bad}`
      ).toBe("number_mismatch")
    }

    // 3. ASCII 單位＋「半」應解析為 1.5 並擋住 1。
    for (const unit of ["mg", "ml", "cc", "ug", "μg", "µg", "kg", "cm", "mm", "IU", "g", "L"]) {
      expect(
        applyPhotoGuard(buildText(`每日一${unit}半`, `1.5 ${unit}`, `1.5 ${unit}`, "無"), FALLBACK)
          .failureType,
        `一${unit}半 ok`
      ).toBeUndefined()
      expect(
        applyPhotoGuard(buildText(`每日一${unit}半`, `1 ${unit}`, `1 ${unit}`, "無"), FALLBACK)
          .failureType,
        `一${unit}半 bad`
      ).toBe("number_mismatch")
    }

    // 4. 額外非數詞黑名單與「萬一十毫克不夠」。
    for (const [src, bad] of [
      ["慢點一顆", "0.1 tablet"],
      ["再點一顆", "0.1 tablet"],
      ["先點一顆", "0.1 tablet"],
      ["這點一顆", "0.1 tablet"],
      ["加點一包", "0.1 bungkus"],
      ["留點一包", "0.1 bungkus"],
      ["斑點一片", "0.1 lembar"],
      ["白點一片", "0.1 lembar"],
      ["黑點一片", "0.1 lembar"],
      ["黃點一片", "0.1 lembar"],
      ["癢點一貼", "0.1 lembar"],
      ["有點一顆", "0.1 tablet"],
      ["差點一顆", "0.1 tablet"],
      ["萬一十毫克不夠", "10010 mg"]
    ] as const) {
      expect(
        applyPhotoGuard(buildText(src, bad, bad, "無"), FALLBACK).failureType,
        `${src} bad`
      ).toBe("number_mismatch")
    }
  })
})

describe("extractPhotoSections / isUnclearPhotoResult / extractMedicationHighlights", () => {
  it("完整輸出含模糊重拍提示或純無法辨識原文時應視為模糊照片", () => {
    const withHint = buildText(
      "無法辨識",
      "Foto buram",
      "照片無法辨識",
      `請重拍。\n${PHOTO_UNCLEAR_PROMPT_HINT}`
    )
    const sections = extractPhotoSections(withHint)
    expect(sections).not.toBeNull()
    expect(isUnclearPhotoResult(sections!, withHint)).toBe(true)

    const partialUnclear = buildText(
      "普拿疼 500mg\n無法辨識有效日期",
      "Panadol 500mg",
      "普拿疼 500mg",
      "有效日期模糊"
    )
    const partialSections = extractPhotoSections(partialUnclear)
    expect(partialSections).not.toBeNull()
    expect(isUnclearPhotoResult(partialSections!, partialUnclear)).toBe(false)
  })

  it("應抽取飯前／飯後／早中晚時段標籤與原文劑量節錄，並對早中晚去重", () => {
    const text = buildText(
      "血壓藥 5mg\n早中晚各 1 顆，飯後服用\n胃藥 20mg\n飯前 30 分鐘，每次 1 包",
      "Obat tekanan darah 5mg, pagi siang malam sesudah makan. Obat lambung 20mg, sebelum makan.",
      "兩種藥，飯前與飯後分開服用",
      "無"
    )
    const sections = extractPhotoSections(text)!
    const highlights = extractMedicationHighlights(sections)

    expect(highlights.timingTags).toContain("飯前 / Sebelum makan")
    expect(highlights.timingTags).toContain("飯後 / Sesudah makan")
    expect(highlights.timingTags).toContain("早中晚 / Pagi・Siang・Malam")
    expect(highlights.timingTags).not.toContain("三餐 / Pagi・Siang・Malam")
    expect(highlights.dosageLines).toContain("血壓藥 5mg")
    expect(highlights.dosageLines).toContain("早中晚各 1 顆，飯後服用")
    expect(highlights.dosageLines).toContain("胃藥 20mg")
    expect(highlights.dosageLines).toContain("飯前 30 分鐘，每次 1 包")
    expect(highlights.dosageTruncated).toBe(false)
  })

  it("否定語境（含子句層級中印非緊鄰句型、逗號列舉否定延續與高頻醫療否定詞）不應抽成正向時段標籤", () => {
    const text = buildText(
      "不可空腹，請飯後服用，睡前不要吃。\n睡前請勿服用。請勿於飯前，空腹服用。",
      "Jangan perut kosong. Minum sesudah makan, jangan minum sebelum tidur. Jangan diminum sebelum makan, perut kosong atau sebelum tidur. Jangan makan sebelum tidur.",
      "飯後服用",
      "無"
    )
    const sections = extractPhotoSections(text)!
    const highlights = extractMedicationHighlights(sections)

    expect(highlights.timingTags).toContain("飯後 / Sesudah makan")
    expect(highlights.timingTags).not.toContain("空腹 / Perut kosong")
    expect(highlights.timingTags).not.toContain("飯前 / Sebelum makan")
    expect(highlights.timingTags).not.toContain("睡前 / Sebelum tidur")

    const medicalNegText = buildText(
      "不宜睡前服用。不准空腹服用。睡前停用。",
      "Tidak dianjurkan sebelum makan. Bukan sebelum makan, tetapi sesudah makan. Harus dihindari saat perut kosong. Janganlah diminum sebelum tidur. Gak boleh sebelum tidur.",
      "飯後服用",
      "無"
    )
    const medicalNegHighlights = extractMedicationHighlights(extractPhotoSections(medicalNegText)!)
    expect(medicalNegHighlights.timingTags).toContain("飯後 / Sesudah makan")
    expect(medicalNegHighlights.timingTags).not.toContain("睡前 / Sebelum tidur")
    expect(medicalNegHighlights.timingTags).not.toContain("空腹 / Perut kosong")
    expect(medicalNegHighlights.timingTags).not.toContain("飯前 / Sebelum makan")

    const compositeNegText = buildText(
      "早中晚飯後，但不要在晚上吃",
      "Sesudah makan pagi siang malam, tetapi jangan minum malam hari",
      "飯後服用",
      "無"
    )
    const compositeNegHighlights = extractMedicationHighlights(
      extractPhotoSections(compositeNegText)!
    )
    expect(compositeNegHighlights.timingTags).toContain("飯後 / Sesudah makan")
    expect(compositeNegHighlights.timingTags).not.toContain("早中晚 / Pagi・Siang・Malam")
    expect(compositeNegHighlights.timingTags).not.toContain("晚上 / Malam")

    // 早中晚因中午被否定而抑制時，不應連帶隱藏合法的「早晚」標籤。
    const partialCompositeText = buildText(
      "早中晚各一顆，但中午不要吃，改早晚服用",
      "Sesudah makan pagi siang malam, tetapi jangan siang. Pagi dan malam saja.",
      "早晚服用",
      "無"
    )
    const partialCompositeHighlights = extractMedicationHighlights(
      extractPhotoSections(partialCompositeText)!
    )
    expect(partialCompositeHighlights.timingTags).not.toContain("早中晚 / Pagi・Siang・Malam")
    expect(partialCompositeHighlights.timingTags).toContain("早晚 / Pagi & Malam")

    // 若印尼文逗號後未帶轉折詞且無句界（jangan siang, pagi dan malam saja），仍採保守抑制。
    const ambiguousCompositeHighlights = extractMedicationHighlights(
      extractPhotoSections(
        buildText(
          "早中晚各一顆，但中午不要吃，改早晚服用",
          "Sesudah makan pagi siang malam, jangan siang, pagi dan malam saja",
          "早晚服用",
          "無"
        )
      )!
    )
    expect(ambiguousCompositeHighlights.timingTags).not.toContain("早中晚 / Pagi・Siang・Malam")
    expect(ambiguousCompositeHighlights.timingTags).not.toContain("早晚 / Pagi & Malam")

    // 縮寫句點、條列編號、刪節號與小數不可提前切斷否定作用域。
    const dotAbbrevCases: Array<[string, string]> = [
      ["", "Jangan diminum s.d. sebelum tidur"],
      ["", "Jangan diminum 1 tab. sebelum tidur"],
      ["", "Jangan diminum 0.5 tab. sebelum tidur"],
      ["", "Jangan diminum 2 cap. sebelum makan"],
      ["", "Dilarang diminum dlm. keadaan perut kosong"],
      ["", "Hindari obat No. 2 sebelum tidur"],
      ["", "Jangan diminum min. 30 menit sebelum makan"],
      ["", "Jangan diminum pukul 9 p.m. atau sebelum tidur"],
      ["", "Jangan diminum 1. sebelum makan, 2. sebelum tidur"],
      ["", "Jangan diminum ... sebelum makan"],
      ["", "Jangan diminum 1. tablet sebelum tidur"],
      ["請勿服用 1. 飯前 2. 空腹", ""],
      ["請勿服用...睡前", ""]
    ]
    for (const [zh, id] of dotAbbrevCases) {
      const h = extractMedicationHighlights(
        extractPhotoSections(buildText(zh || "無", id || "Tidak ada", "核對", "無"))!
      )
      expect(h.timingTags, `${zh} | ${id}`).toEqual([])
    }

    // 補充高頻醫療否定詞與轉折後接 tidak（不誤放禁忌綠標）。
    const extraNegText = buildText(
      "早上吃，睡前不吃。不是飯前，而是飯後。切忌空腹。中午停吃。不適合晚上服用。無須傍晚服用。",
      "Jgn diminum sebelum tidur. Harus menghindari perut kosong. Malam tidak diminum. Tdk perlu sebelum tidur. Gak dianjurkan sebelum makan. Pantang perut kosong. Stop sebelum tidur. Jangan sebelum makan, sebaiknya tidak sebelum tidur. Jangan sebelum makan, tapi tidak sebelum tidur.",
      "飯後服用",
      "無"
    )
    const extraNegHighlights = extractMedicationHighlights(extractPhotoSections(extraNegText)!)
    expect(extraNegHighlights.timingTags).toContain("飯後 / Sesudah makan")
    expect(extraNegHighlights.timingTags).not.toContain("睡前 / Sebelum tidur")
    expect(extraNegHighlights.timingTags).not.toContain("飯前 / Sebelum makan")
    expect(extraNegHighlights.timingTags).not.toContain("空腹 / Perut kosong")
    expect(extraNegHighlights.timingTags).not.toContain("中午 / Siang")
    expect(extraNegHighlights.timingTags).not.toContain("晚上 / Malam")
    expect(extraNegHighlights.timingTags).not.toContain("傍晚 / Sore")

    const normalText = buildText(
      "特別注意：科別：心臟內科，別名：止痛藥，早晚分別服用。辨別早晚服用。判別早晚症狀，早晚飯後服用。",
      "Perhatian khusus: minum pagi dan malam secara terpisah",
      "早晚服用",
      "無"
    )
    const normalHighlights = extractMedicationHighlights(extractPhotoSections(normalText)!)
    expect(normalHighlights.timingTags).toContain("早晚 / Pagi & Malam")
    expect(normalHighlights.timingTags).toContain("飯後 / Sesudah makan")
  })

  it("摘要數字不一致時不應輸出原文劑量片段，避免卡片誤導", () => {
    const text = buildText("每次 500mg，飯後服用", "500mg sesudah makan", "請核對原文", "無")
    const sections = extractPhotoSections(text)!
    const highlights = extractMedicationHighlights(sections, { numberMismatch: true })

    expect(highlights.dosageLines).toEqual([])
    expect(highlights.dosageTruncated).toBe(false)
    expect(highlights.timingTags).toContain("飯後 / Sesudah makan")
  })

  it("劑量行超過 6 行時應截斷並標記 dosageTruncated", () => {
    const lines = Array.from({ length: 8 }, (_, idx) => `藥品${idx + 1} ${idx + 1}00mg`)
    const text = buildText(lines.join("\n"), "Obat", "共八種藥", "無")
    const sections = extractPhotoSections(text)!
    const highlights = extractMedicationHighlights(sections)

    expect(highlights.dosageLines).toHaveLength(6)
    expect(highlights.dosageTruncated).toBe(true)
  })
})
