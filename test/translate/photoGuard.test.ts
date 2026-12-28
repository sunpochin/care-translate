// 檔案用途：驗證 Issue #72 的照片辨識輸出守門——四段標題完整性與中文摘要數字一致性檢查。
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

  it("否定語境（不可空腹、睡前不要吃、jangan sebelum tidur）不應抽成正向時段標籤", () => {
    const text = buildText(
      "不可空腹，飯後服用，睡前不要吃",
      "Jangan perut kosong, minum sesudah makan, jangan minum sebelum tidur",
      "飯後服用",
      "無"
    )
    const sections = extractPhotoSections(text)!
    const highlights = extractMedicationHighlights(sections)

    expect(highlights.timingTags).toContain("飯後 / Sesudah makan")
    expect(highlights.timingTags).not.toContain("空腹 / Perut kosong")
    expect(highlights.timingTags).not.toContain("睡前 / Sebelum tidur")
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
