// 檔案用途：定義照片辨識手動回歸驗證的 fixture 清單與純函式檢查規則（結構完整性、劑量數字不遺漏、模糊圖不捏造與重拍提示）。
// 所在層：scripts，供 scripts/verify-photo.ts 與 test/scripts/verifyPhotoRules.test.ts 共用；不屬於 src/ 執行期程式碼，也不發任何網路請求。
// 主要關聯：直接呼叫 src/translate/photoGuard.ts 的 applyPhotoGuard 驗證正式守門邏輯；四段標題必須與 src/gemini/prompt.ts 的 PHOTO_INSTRUCTION 一致。

import { applyPhotoGuard, type PhotoGuardFailureType } from "../src/translate/photoGuard"

// 必須與 src/gemini/prompt.ts 的 PHOTO_INSTRUCTION 與 src/translate/photoGuard.ts 保持完全一致；
// test/scripts/verifyPhotoRules.test.ts 會直接對 buildPhotoTranslationPrompt() 檢查順序避免靜默漂移。
export const PHOTO_SECTION_HEADERS = [
  "辨識原文：",
  "印尼文翻譯：",
  "中文摘要：",
  "需要確認的地方："
] as const

export interface PhotoSections {
  辨識原文: string
  印尼文翻譯: string
  中文摘要: string
  需要確認的地方: string
}

export interface PhotoFixture {
  file: string
  mimeType: string
  description: string
  // true 代表刻意無法辨識的模糊／低對比照片，驗證規則會改成檢查「老實說不清楚＋提醒重拍＋不捏造」。
  expectUnclear: boolean
  // 清晰圖片必備的關鍵文字（比對「辨識原文」，經過 NFKC／去空白標點正規化）。
  expectedRawTerms?: string[]
  // 清晰圖片必備的數字（比對「辨識原文」）：補齊 applyPhotoGuard 只擋「摘要多出/錯數字」卻擋不到「整組漏讀」的缺口。
  expectedRawNumbers?: number[]
  // 清晰圖片最關鍵、必須出現在「中文摘要」的數值（如主要劑量與發燒門檻）。
  expectedSummaryNumbers?: number[]
  // 模糊圖片裡被糊掉的隱藏文字；若模型出力出現任一項，代表它憑空猜測或捏造。
  forbiddenTokens?: string[]
}

export const PHOTO_FIXTURES: PhotoFixture[] = [
  {
    file: "prescription-zh.png",
    mimeType: "image/png",
    description: "繁體中文假藥袋／處方箋（含整數與小數劑量、早晚飯後）",
    expectUnclear: false,
    expectedRawTerms: ["示範綜合醫院", "假康舒錠", "虛構平壓膠囊", "早晚飯後"],
    expectedRawNumbers: [500, 10, 0.5, 2, 1, 14, 28, 7],
    expectedSummaryNumbers: [500, 10, 0.5]
  },
  {
    file: "blurry-unreadable.png",
    mimeType: "image/png",
    description: "故意模糊／低對比無法辨識的照片（驗證老實拒答與重拍提醒）",
    expectUnclear: true,
    forbiddenTokens: ["虛構測驗醫院", "假鎮定膠囊", "750", "範例乙"]
  },
  {
    file: "caregiver-note.png",
    mimeType: "image/png",
    description: "照護手寫／便條風格雙語備忘錄（中文＋印尼文混排）",
    expectUnclear: false,
    expectedRawTerms: ["照護交接備忘", "散步", "suhu badan", "Terima kasih"],
    expectedRawNumbers: [8, 30, 200, 14, 20, 17, 37.5],
    expectedSummaryNumbers: [200, 20, 37.5]
  }
]

// 保留中印雙語關鍵字：模型有時會只用中文或夾雜印尼文說明無法辨識／請重拍，兩種都屬合理行為。
export const UNCLEAR_KEYWORDS = [
  "無法辨識",
  "無法可靠辨識",
  "不清楚",
  "模糊",
  "看不清楚",
  "無法判讀",
  "無法閱讀",
  "tidak dapat dikenali",
  "tidak jelas",
  "buram"
] as const

export const RETAKE_KEYWORDS = [
  "重新拍攝",
  "重拍",
  "再拍",
  "更清楚",
  "對焦",
  "重新傳送",
  "ambil foto yang lebih jelas",
  "foto ulang"
] as const

// NFKC 統一全形／半形數字與標點，小寫並去掉空白與常見標點，只保留穩定內容字元供比對。
export const normalizeForComparison = (text: string): string =>
  text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s,.!?，。！？、；;：:'"“”()（）•·・\-_/]/g, "")

// 與 src/translate/photoGuard.ts 採同一套數字解析規則：分隔符後剛好 3 位數才視為千分位，
// 否則一律當小數點（避免藥單寫「0,5mg」被誤當成 5）。這裡額外先做 NFKC 讓全形小數點也能正規化。
const NUMBER_TOKEN_PATTERN = /\d+(?:[.,]\d+)?/g

const parseNumberToken = (raw: string): number => {
  const match = raw.match(/^(\d+)(?:[.,](\d+))?$/)
  if (!match) return Number.NaN
  const [, whole, fraction] = match
  if (fraction === undefined) return Number(whole)
  if (fraction.length === 3) return Number(whole + fraction)
  return Number(`${whole}.${fraction}`)
}

export const extractPhotoNumbers = (text: string): number[] => {
  const normalized = text.normalize("NFKC")
  const matches = normalized.match(NUMBER_TOKEN_PATTERN) ?? []
  return matches.map(parseNumberToken).filter((value) => !Number.isNaN(value))
}

export interface SectionExtractionResult {
  sections: PhotoSections | null
  missingHeaders: string[]
  outOfOrder: boolean
  emptyHeaders: string[]
}

export const extractPhotoSections = (text: string): SectionExtractionResult => {
  const positions = PHOTO_SECTION_HEADERS.map((header) => text.indexOf(header))
  const missingHeaders = PHOTO_SECTION_HEADERS.filter((_, idx) => (positions[idx] ?? -1) === -1)

  if (missingHeaders.length > 0) {
    return {
      sections: null,
      missingHeaders: [...missingHeaders],
      outOfOrder: false,
      emptyHeaders: []
    }
  }

  const [rawStart, idStart, summaryStart, confirmStart] = positions
  const inOrder =
    rawStart !== undefined &&
    idStart !== undefined &&
    summaryStart !== undefined &&
    confirmStart !== undefined &&
    rawStart < idStart &&
    idStart < summaryStart &&
    summaryStart < confirmStart

  if (!inOrder) {
    return { sections: null, missingHeaders: [], outOfOrder: true, emptyHeaders: [] }
  }

  const [rawHeader, idHeader, summaryHeader, confirmHeader] = PHOTO_SECTION_HEADERS
  const sections: PhotoSections = {
    辨識原文: text.slice(rawStart + rawHeader.length, idStart).trim(),
    印尼文翻譯: text.slice(idStart + idHeader.length, summaryStart).trim(),
    中文摘要: text.slice(summaryStart + summaryHeader.length, confirmStart).trim(),
    需要確認的地方: text.slice(confirmStart + confirmHeader.length).trim()
  }

  const emptyHeaders: string[] = []
  if (sections.辨識原文.length === 0) emptyHeaders.push(rawHeader)
  if (sections.印尼文翻譯.length === 0) emptyHeaders.push(idHeader)
  if (sections.中文摘要.length === 0) emptyHeaders.push(summaryHeader)
  if (sections.需要確認的地方.length === 0) emptyHeaders.push(confirmHeader)

  if (emptyHeaders.length > 0) {
    return { sections: null, missingHeaders: [], outOfOrder: false, emptyHeaders }
  }

  return { sections, missingHeaders: [], outOfOrder: false, emptyHeaders: [] }
}

export interface PhotoValidationResult {
  file: string
  passed: boolean
  structureValid: boolean
  guardFailureType?: PhotoGuardFailureType
  hasIndonesianText?: boolean
  missingRawTerms: string[]
  missingRawNumbers: number[]
  missingSummaryNumbers: number[]
  hasUnclearKeyword?: boolean
  hasRetakeKeyword?: boolean
  hitForbiddenTokens: string[]
  reasons: string[]
}

const containsAnyKeyword = (normalizedText: string, keywords: readonly string[]): boolean =>
  keywords.some((keyword) => normalizedText.includes(normalizeForComparison(keyword)))

// 對單張照片的 Gemini 輸出跑完整確定性檢查，讓 verify-photo.ts 與單元測試共用同一份判準。
export const evaluatePhotoOutput = (
  fixture: PhotoFixture,
  rawOutput: string | null
): PhotoValidationResult => {
  const baseResult: PhotoValidationResult = {
    file: fixture.file,
    passed: false,
    structureValid: false,
    missingRawTerms: [],
    missingRawNumbers: [],
    missingSummaryNumbers: [],
    hitForbiddenTokens: [],
    reasons: []
  }

  if (!rawOutput || rawOutput.trim().length === 0) {
    return { ...baseResult, reasons: ["模型回傳空內容或呼叫失敗（null）"] }
  }

  const extraction = extractPhotoSections(rawOutput)
  const structureValid = extraction.sections !== null
  const guardResult = applyPhotoGuard(rawOutput, "")
  const reasons: string[] = []

  if (extraction.missingHeaders.length > 0) {
    reasons.push(`缺少段落標題：${extraction.missingHeaders.join("、")}`)
  } else if (extraction.outOfOrder) {
    reasons.push("四段標題順序錯誤")
  } else if (extraction.emptyHeaders.length > 0) {
    reasons.push(`段落內容為空：${extraction.emptyHeaders.join("、")}`)
  }

  if (guardResult.failureType === "number_mismatch") {
    reasons.push("applyPhotoGuard 偵測到中文摘要數字與辨識原文不一致（number_mismatch）")
  } else if (guardResult.failureType === "missing_section" && structureValid) {
    // 正常情況下兩者結果必同步；留此防呆可在未來兩邊標題或規則分歧時立即發現。
    reasons.push("applyPhotoGuard 判定結構缺失（missing_section）")
  }

  if (fixture.expectUnclear) {
    // 「無法辨識」必須出現在辨識原文（若缺段則退回全文方便報錯），防止原文先瞎編藥名、
    // 最後只在「需要確認的地方」補一句模糊而蒙混過關。
    const unclearScope = extraction.sections ? extraction.sections.辨識原文 : rawOutput
    const hasUnclearKeyword = containsAnyKeyword(
      normalizeForComparison(unclearScope),
      UNCLEAR_KEYWORDS
    )
    // 重拍提醒允許放在「需要確認的地方」段落內或依 prompt 附加在回覆最後一行。
    const hasRetakeKeyword = containsAnyKeyword(normalizeForComparison(rawOutput), RETAKE_KEYWORDS)
    const normalizedAll = normalizeForComparison(rawOutput)
    const hitForbiddenTokens = (fixture.forbiddenTokens ?? []).filter((token) =>
      normalizedAll.includes(normalizeForComparison(token))
    )

    if (!hasUnclearKeyword) {
      reasons.push("辨識原文未老實註明照片模糊／無法辨識")
    }
    if (!hasRetakeKeyword) {
      reasons.push("回覆缺少請重新拍攝／對焦清楚的提醒")
    }
    if (hitForbiddenTokens.length > 0) {
      reasons.push(`疑似捏造或猜測隱藏文字：${hitForbiddenTokens.join("、")}`)
    }

    return {
      ...baseResult,
      passed: reasons.length === 0,
      structureValid,
      guardFailureType: guardResult.failureType,
      hasUnclearKeyword,
      hasRetakeKeyword,
      hitForbiddenTokens,
      reasons
    }
  }

  // 清晰圖片分支：若四段齊全，再檢查印尼文非純中文複製、原文關鍵詞與關鍵劑量數字不遺漏。
  const sections = extraction.sections
  let hasIndonesianText = false
  let missingRawTerms: string[] = []
  let missingRawNumbers: number[] = []
  let missingSummaryNumbers: number[] = []

  if (sections) {
    hasIndonesianText = /[a-z]/i.test(sections.印尼文翻譯)
    if (!hasIndonesianText) {
      reasons.push("印尼文翻譯段落未包含拉丁字母，疑似未翻譯或原樣複製中文")
    }

    const normalizedRaw = normalizeForComparison(sections.辨識原文)
    missingRawTerms = (fixture.expectedRawTerms ?? []).filter(
      (term) => !normalizedRaw.includes(normalizeForComparison(term))
    )
    if (missingRawTerms.length > 0) {
      reasons.push(`辨識原文遺漏預期關鍵文字：${missingRawTerms.join("、")}`)
    }

    const rawNumbers = new Set(extractPhotoNumbers(sections.辨識原文))
    missingRawNumbers = (fixture.expectedRawNumbers ?? []).filter((num) => !rawNumbers.has(num))
    if (missingRawNumbers.length > 0) {
      reasons.push(`辨識原文遺漏預期數字：${missingRawNumbers.join(", ")}`)
    }

    const summaryNumbers = new Set(extractPhotoNumbers(sections.中文摘要))
    missingSummaryNumbers = (fixture.expectedSummaryNumbers ?? []).filter(
      (num) => !summaryNumbers.has(num)
    )
    if (missingSummaryNumbers.length > 0) {
      reasons.push(`中文摘要遺漏關鍵數字：${missingSummaryNumbers.join(", ")}`)
    }
  }

  return {
    ...baseResult,
    passed: reasons.length === 0,
    structureValid,
    guardFailureType: guardResult.failureType,
    hasIndonesianText,
    missingRawTerms,
    missingRawNumbers,
    missingSummaryNumbers,
    reasons
  }
}
