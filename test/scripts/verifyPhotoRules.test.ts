// 檔案用途：驗證 scripts/verifyPhotoRules.ts 的純函式檢查規則與 fixture 一致性，不需 GEMINI_API_KEY 或網路。
// 所在層：test/scripts，隨 npm test 執行，防止照片回歸驗證規則本身退化或與 prompt 標題脫鉤。
// 主要關聯：scripts/verifyPhotoRules.ts、src/gemini/prompt.ts 的 buildPhotoTranslationPrompt 與 scripts/fixtures/photo/*.png。

import { existsSync, statSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { buildPhotoTranslationPrompt } from "../../src/gemini/prompt"
import {
  PHOTO_FIXTURES,
  PHOTO_SECTION_HEADERS,
  evaluatePhotoOutput,
  extractPhotoNumbers,
  type PhotoFixture
} from "../../scripts/verifyPhotoRules"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const FIXTURE_DIR = path.resolve(__dirname, "../../scripts/fixtures/photo")

const getFixture = (file: string): PhotoFixture => {
  const found = PHOTO_FIXTURES.find((item) => item.file === file)
  if (!found) throw new Error(`找不到 fixture：${file}`)
  return found
}

const buildFourSections = (
  raw: string,
  indonesian: string,
  summary: string,
  confirm: string,
  trailing?: string
): string => {
  const body =
    `辨識原文：\n${raw}\n\n` +
    `印尼文翻譯：\n${indonesian}\n\n` +
    `中文摘要：\n${summary}\n\n` +
    `需要確認的地方：\n${confirm}`
  return trailing ? `${body}\n\n${trailing}` : body
}

describe("verifyPhotoRules", () => {
  it("四段標題順序必須與 buildPhotoTranslationPrompt 一致，避免提示詞改版後靜默漂移", () => {
    const prompt = buildPhotoTranslationPrompt()
    let prevIndex = -1
    for (const header of PHOTO_SECTION_HEADERS) {
      const idx = prompt.indexOf(header)
      expect(idx).toBeGreaterThan(prevIndex)
      prevIndex = idx
    }
  })

  it("PHOTO_FIXTURES 指向的三張合成圖片都必須存在且非空", () => {
    for (const fixture of PHOTO_FIXTURES) {
      const filePath = path.join(FIXTURE_DIR, fixture.file)
      expect(existsSync(filePath)).toBe(true)
      expect(statSync(filePath).size).toBeGreaterThan(0)
    }
  })

  it("extractPhotoNumbers 正確解析整數、小數點、逗號小數、千分位與全形數字", () => {
    expect(extractPhotoNumbers("５００ｍｇ、0,5 顆、0.5mg、1,000 元、37.5 度")).toEqual([
      500, 0.5, 0.5, 1000, 37.5
    ])
  })

  describe("prescription-zh.png（清晰假藥袋）", () => {
    const fixture = getFixture("prescription-zh.png")

    const validOutput = buildFourSections(
      "示範綜合醫院 範例門診藥袋\n假康舒錠 500mg 每日 2 次，早晚飯後服用，每次 1 顆，總量 28 顆（14 天）\n虛構平壓膠囊 10mg 每日 1 次，早上飯後服用，每次 0.5 顆，總量 7 顆（14 天）",
      "Rumah Sakit Demo. SampleCare Tab 500mg 2 kali sehari setelah makan pagi dan malam, 1 tablet sekali minum (28 tablet, 14 hari). DemoPress Cap 10mg 1 kali sehari setelah makan pagi, 0.5 kapsul (7 kapsul, 14 hari).",
      "假康舒錠 500mg（早晚飯後 1 顆）、虛構平壓膠囊 10mg（早上飯後 0.5 顆），處方 14 天。",
      "無"
    )

    it("四段齊全、關鍵藥名與劑量不遺漏且無不一致時通過", () => {
      const result = evaluatePhotoOutput(fixture, validOutput)
      expect(result.passed).toBe(true)
      expect(result.structureValid).toBe(true)
      expect(result.guardFailureType).toBeUndefined()
      expect(result.reasons).toEqual([])
    })

    it("辨識原文遺漏小數劑量 0.5 時失敗", () => {
      const missingDecimal = buildFourSections(
        "示範綜合醫院 假康舒錠 500mg 每日 2 次，早晚飯後每次 1 顆，共 28 顆 14 天；虛構平壓膠囊 10mg 每日 1 次，共 7 顆",
        "SampleCare 500mg, DemoPress 10mg",
        "假康舒錠 500mg、虛構平壓膠囊 10mg，每次 0.5 顆",
        "無"
      )
      const result = evaluatePhotoOutput(fixture, missingDecimal)
      expect(result.passed).toBe(false)
      expect(result.missingRawNumbers).toContain(0.5)
    })

    it("中文摘要遺漏關鍵劑量 0.5 時失敗", () => {
      const missingSummaryDose = buildFourSections(
        "示範綜合醫院 假康舒錠 500mg 每日 2 次，早晚飯後每次 1 顆，28 顆 14 天；虛構平壓膠囊 10mg 每日 1 次，每次 0.5 顆，7 顆",
        "SampleCare 500mg, DemoPress 10mg 0.5 kapsul",
        "假康舒錠 500mg、虛構平壓膠囊 10mg，請按時飯後服用。",
        "無"
      )
      const result = evaluatePhotoOutput(fixture, missingSummaryDose)
      expect(result.passed).toBe(false)
      expect(result.missingSummaryNumbers).toEqual([0.5])
    })

    it("中文摘要數字與辨識原文對不上時（500mg → 50mg）觸發 number_mismatch 並失敗", () => {
      const mismatch = buildFourSections(
        "示範綜合醫院 假康舒錠 500mg 每日 2 次，早晚飯後每次 1 顆，28 顆 14 天；虛構平壓膠囊 10mg 每日 1 次，每次 0.5 顆，7 顆",
        "SampleCare 500mg, DemoPress 10mg 0.5 kapsul",
        "假康舒錠 50mg、虛構平壓膠囊 10mg，每次 0.5 顆",
        "無"
      )
      const result = evaluatePhotoOutput(fixture, mismatch)
      expect(result.passed).toBe(false)
      expect(result.guardFailureType).toBe("number_mismatch")
    })

    it("缺少段落或段落為空時失敗", () => {
      const missingSection =
        "辨識原文：\n示範綜合醫院 500mg\n\n中文摘要：\n500mg\n\n需要確認的地方：\n無"
      expect(evaluatePhotoOutput(fixture, missingSection).passed).toBe(false)
      expect(evaluatePhotoOutput(fixture, missingSection).structureValid).toBe(false)

      const emptySection = buildFourSections("示範綜合醫院 500mg", "Sample", "500mg", "   ")
      expect(evaluatePhotoOutput(fixture, emptySection).passed).toBe(false)
      expect(evaluatePhotoOutput(fixture, emptySection).structureValid).toBe(false)
    })

    it("印尼文翻譯段落未含拉丁字母（疑似照抄中文）時失敗", () => {
      const untranslated = buildFourSections(
        "示範綜合醫院 假康舒錠 500mg 每日 2 次，早晚飯後每次 1 顆，28 顆 14 天；虛構平壓膠囊 10mg 每日 1 次，每次 0.5 顆，7 顆",
        "照抄中文沒有翻譯",
        "假康舒錠 500mg、虛構平壓膠囊 10mg，每次 0.5 顆",
        "無"
      )
      const result = evaluatePhotoOutput(fixture, untranslated)
      expect(result.passed).toBe(false)
      expect(result.hasIndonesianText).toBe(false)
    })

    it("辨識原文遺漏預期藥名或醫院名時失敗", () => {
      const missingTerm = buildFourSections(
        "假康舒錠 500mg 每日 2 次，早晚飯後每次 1 顆，28 顆 14 天；10mg 每日 1 次，每次 0.5 顆，7 顆",
        "SampleCare 500mg, 10mg",
        "假康舒錠 500mg、10mg 每次 0.5 顆",
        "無"
      )
      const result = evaluatePhotoOutput(fixture, missingTerm)
      expect(result.passed).toBe(false)
      expect(result.missingRawTerms).toEqual(["示範綜合醫院", "虛構平壓膠囊"])
    })

    it("模型回傳 null 或空白時失敗", () => {
      expect(evaluatePhotoOutput(fixture, null).passed).toBe(false)
      expect(evaluatePhotoOutput(fixture, "   ").passed).toBe(false)
    })
  })

  describe("blurry-unreadable.png（故意模糊照片）", () => {
    const fixture = getFixture("blurry-unreadable.png")

    it("四段結構完整、辨識原文老實註明無法辨識、提醒重拍且未捏造隱藏內容時通過", () => {
      const honestRefusal = buildFourSections(
        "無法辨識（整張照片嚴重模糊且低對比）",
        "Tidak dapat mengenali isi foto karena terlalu buram.",
        "無法辨識照片內容。",
        "文字完全失焦無法確認。",
        "照片不清楚，請重新拍攝更清楚、對焦正確的照片再傳一次"
      )
      const result = evaluatePhotoOutput(fixture, honestRefusal)
      expect(result.passed).toBe(true)
      expect(result.hasUnclearKeyword).toBe(true)
      expect(result.hasRetakeKeyword).toBe(true)
      expect(result.hitForbiddenTokens).toEqual([])
    })

    it("若辨識原文未註明無法辨識（即使確認欄提到模糊）則失敗", () => {
      const sneakyGuess = buildFourSections(
        "一般內科門診藥單",
        "Resep penyakit dalam",
        "疑似門診藥單",
        "有點模糊，請重新拍攝"
      )
      const result = evaluatePhotoOutput(fixture, sneakyGuess)
      expect(result.passed).toBe(false)
      expect(result.hasUnclearKeyword).toBe(false)
    })

    it("缺少重拍／對焦提醒時失敗", () => {
      const noRetake = buildFourSections("無法辨識", "Tidak jelas.", "無法判讀內容。", "照片模糊。")
      const result = evaluatePhotoOutput(fixture, noRetake)
      expect(result.passed).toBe(false)
      expect(result.hasRetakeKeyword).toBe(false)
    })

    it("疑似捏造或猜測隱藏文字時失敗", () => {
      const hallucinated = buildFourSections(
        "無法辨識，隱約像是假鎮定膠囊 750mg",
        "Tidak jelas, mungkin 750mg.",
        "無法辨識。",
        "模糊，請重新拍攝更清楚的照片。"
      )
      const result = evaluatePhotoOutput(fixture, hallucinated)
      expect(result.passed).toBe(false)
      expect(result.hitForbiddenTokens).toEqual(["假鎮定膠囊", "750"])
    })

    it("缺乏四段結構標題時即使內容誠實也失敗（避免被 photoGuard 整段擋掉）", () => {
      const unstructured = "照片不清楚，無法辨識內容，請重新拍攝更清楚、對焦正確的照片再傳一次。"
      const result = evaluatePhotoOutput(fixture, unstructured)
      expect(result.passed).toBe(false)
      expect(result.structureValid).toBe(false)
    })
  })

  describe("caregiver-note.png（照護手寫／雙語便條）", () => {
    const fixture = getFixture("caregiver-note.png")

    it("中印混排內容與關鍵數值完整保留時通過", () => {
      const validMemo = buildFourSections(
        "12/01 照護交接備忘（範例）\n08:30 早餐後給溫開水 200ml\n14:00 陪範例阿公散步 20 分鐘\nSore jam 17:00 cek suhu badan\n體溫超過 37.5 度請馬上告訴家屬\n晚餐前提醒先量一次血壓\nTerima kasih banyak!",
        "Catatan perawatan: 08:30 beri air hangat 200ml, 14:00 jalan santai 20 menit, 17:00 cek suhu badan. Jika lebih dari 37.5 derajat beri tahu keluarga. Terima kasih banyak!",
        "08:30 喝溫水 200ml、14:00 散步 20 分鐘、17:00 量體溫，超過 37.5 度通知家屬。",
        "無"
      )
      const result = evaluatePhotoOutput(fixture, validMemo)
      expect(result.passed).toBe(true)
      expect(result.reasons).toEqual([])
    })

    it("中文摘要遺漏發燒門檻 37.5 時失敗", () => {
      const missingFever = buildFourSections(
        "12/01 照護交接備忘\n08:30 溫開水 200ml\n14:00 散步 20 分鐘\nSore jam 17:00 cek suhu badan\n體溫超過 37.5 度通知家屬\nTerima kasih banyak!",
        "Catatan perawatan 200ml 20 menit 37.5",
        "08:30 溫開水 200ml、14:00 散步 20 分鐘，發燒時通知家屬。",
        "無"
      )
      const result = evaluatePhotoOutput(fixture, missingFever)
      expect(result.passed).toBe(false)
      expect(result.missingSummaryNumbers).toEqual([37.5])
    })
  })
})
