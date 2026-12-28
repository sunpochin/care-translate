// 檔案用途：照片辨識輸出守門與結構解析（Issue #72 與 Flex 卡片升級）。
// 檢查四段標題完整性與中文摘要數字一致性，並提供單一真相來源的區塊解析、模糊重拍判斷與服藥劑量／時間重點抽取。
// 所在層：src/translate，被 src/webhook/photoHandler.ts 與 src/line/flexMessage.ts 呼叫；只做純字串處理，不呼叫外部 API。
// 主要關聯：四段標題與重拍提示字串必須跟 src/gemini/prompt.ts 的 PHOTO_INSTRUCTION 完全一致，改一邊要同步改另一邊。

import { safeLog } from "../privacy/logGuard"

export type PhotoGuardFailureType = "missing_section" | "number_mismatch"

export interface PhotoGuardResult {
  text: string
  // 結構不齊全時整段替換成 fallback，辨識本身不算成功，不扣量；數字不一致時辨識仍算成功，照常扣量。
  chargeable: boolean
  failureType?: PhotoGuardFailureType
}

// 順序即檢查依據：四段標題必須依序出現，順序錯或缺任何一段都視為辨識不可靠。
const RAW_HEADER = "辨識原文："
const ID_HEADER = "印尼文翻譯："
const SUMMARY_HEADER = "中文摘要："
const CONFIRM_HEADER = "需要確認的地方："
const SECTION_HEADERS = [RAW_HEADER, ID_HEADER, SUMMARY_HEADER, CONFIRM_HEADER] as const

// 與 src/gemini/prompt.ts PHOTO_INSTRUCTION 的模糊照片重拍提示保持完全一致。
export const PHOTO_UNCLEAR_PROMPT_HINT = "照片不清楚，請重新拍攝更清楚、對焦正確的照片再傳一次"

const UNCLEAR_RAW_ONLY_VALUES = new Set([
  "無法辨識",
  "無法辨識文字",
  "無法可靠辨識",
  "看不清楚",
  "照片模糊",
  "照片不清楚",
  "辨識失敗"
])

export interface PhotoSections {
  辨識原文: string
  印尼文翻譯: string
  中文摘要: string
  需要確認的地方: string
}

export interface MedicationHighlights {
  // 不含數字的雙語時段標籤，方便看護與家屬快速掃視服藥時段。
  timingTags: string[]
  // 直接從「辨識原文」保留原字的劑量／頻率節錄；數字不一致時留空，避免誤導。
  dosageLines: string[]
  dosageTruncated: boolean
}

export const extractPhotoSections = (text: string): PhotoSections | null => {
  const [rawStart, idStart, summaryStart, confirmStart] = SECTION_HEADERS.map((header) =>
    text.indexOf(header)
  )
  if (
    rawStart === undefined ||
    idStart === undefined ||
    summaryStart === undefined ||
    confirmStart === undefined ||
    rawStart === -1 ||
    idStart === -1 ||
    summaryStart === -1 ||
    confirmStart === -1
  ) {
    return null
  }
  // 四段必須依序出現，順序錯視同結構不可靠。
  if (!(rawStart < idStart && idStart < summaryStart && summaryStart < confirmStart)) return null

  const sections: PhotoSections = {
    辨識原文: text.slice(rawStart + RAW_HEADER.length, idStart).trim(),
    印尼文翻譯: text.slice(idStart + ID_HEADER.length, summaryStart).trim(),
    中文摘要: text.slice(summaryStart + SUMMARY_HEADER.length, confirmStart).trim(),
    需要確認的地方: text.slice(confirmStart + CONFIRM_HEADER.length).trim()
  }

  // 標題都在，但內容是空的（模型漏寫該段實際內容）一樣視為結構不可靠：
  // 「需要確認的地方」沒有疑慮時 prompt 要求寫「無」，不能是空字串；其餘三段更不該是空的。
  // Codex review：這裡曾經只檢查標題存在，內容全空的情況會被規則 b（數字比對）誤判成一致而放行。
  if (Object.values(sections).some((value) => value.length === 0)) return null

  return sections
}

// 全形數字先轉半形；不比對單位與中文數字，見 TECHNICAL.md 的已知缺口說明。
const normalizeDigits = (text: string): string =>
  text.replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))

// 一個 token 最多只有一個分隔符號，可能是千分位逗號也可能是小數點（逗號當小數點是常見寫法，
// 例如藥單寫「0,5mg」）。判斷方式跟 src/translate/safetyGuard.ts 的 parseMeasurement 與翻譯品質
// benchmark 的千分位規則一致：分隔符號後面剛好 3 位數字才當千分位去掉，否則一律當小數點解析。
// Codex review：原本不分青紅皂白把逗號當千分位去掉，「0,5mg」會被吃成 5，跟「5mg」的摘要錯誤配對。
const NUMBER_TOKEN_PATTERN = /\d+(?:[.,]\d+)?/g

const parseNumberToken = (raw: string): number => {
  const match = raw.match(/^(\d+)(?:[.,](\d+))?$/)
  if (!match) return Number.NaN
  const [, whole, fraction] = match
  if (fraction === undefined) return Number(whole)
  if (fraction.length === 3) return Number(whole + fraction)
  return Number(`${whole}.${fraction}`)
}

const extractNumbers = (text: string): number[] => {
  const normalized = normalizeDigits(text)
  const matches = normalized.match(NUMBER_TOKEN_PATTERN) ?? []
  return matches.map(parseNumberToken).filter((n) => !Number.isNaN(n))
}

const MISMATCH_SUMMARY_TEXT =
  "摘要中的數字與辨識原文不一致，請以辨識原文為準並向藥師確認。\n" +
  "Angka pada ringkasan tidak konsisten dengan teks asli, harap merujuk ke teks asli " +
  "dan konfirmasi ke apoteker."

const MISMATCH_CONFIRM_NOTE =
  "中文摘要的數字與辨識原文不一致，已用辨識原文為準，請另外確認。\n" +
  "Angka pada ringkasan bahasa Mandarin tidak konsisten dengan teks asli; " +
  "teks asli digunakan sebagai acuan, harap konfirmasi ulang."

const rebuildWithMismatchSummary = (sections: PhotoSections): string => {
  // extractSections 已經擋掉空字串，這裡只需要判斷「無」（prompt 規定沒有疑慮時的固定寫法）。
  const confirmNote =
    sections.需要確認的地方 === "無"
      ? MISMATCH_CONFIRM_NOTE
      : `${sections.需要確認的地方}\n${MISMATCH_CONFIRM_NOTE}`

  return (
    `${RAW_HEADER}\n${sections.辨識原文}\n\n` +
    `${ID_HEADER}\n${sections.印尼文翻譯}\n\n` +
    `${SUMMARY_HEADER}\n${MISMATCH_SUMMARY_TEXT}\n\n` +
    `${CONFIRM_HEADER}\n${confirmNote}`
  )
}

// 判斷是否為「雖然輸出完整四段，但模型實際上認定照片模糊並請使用者重拍」。
// 避免誤傷正常藥袋上只有某一小欄位寫「無法辨識有效日期」的情況，因此僅比對完整提示或純無法辨識原文。
export const isUnclearPhotoResult = (sections: PhotoSections, rawText: string): boolean => {
  if (rawText.includes(PHOTO_UNCLEAR_PROMPT_HINT)) return true
  if (sections.需要確認的地方.includes("請重新拍攝")) return true

  const normalizedRaw = sections.辨識原文.replace(/[（()）。.！!？?\s]/g, "")
  return UNCLEAR_RAW_ONLY_VALUES.has(normalizedRaw)
}

// 否定詞防護：像「不可空腹」、「睡前不要吃」或「jangan sebelum tidur」不能抽成正向標籤，否則有照護安全風險。
const ZH_TIMING_NEGATION_BEFORE_PATTERN =
  /(?:不可|不要|勿|禁|禁止|避免|不能|不需|不用|不必)(?:於|在)?$/
const ZH_TIMING_NEGATION_AFTER_PATTERN = /^\s*(?:不要|不可|勿|禁|禁止|避免|不用|不需|不必)/
const ID_TIMING_NEGATION_PATTERN =
  /(?:\b(?:jangan|dilarang|hindari|tanpa)|tidak\s+boleh)(?:\s+(?:diminum|minum|dikonsumsi|saat|pada))?$/i

interface TimingRule {
  label: string
  zhPattern: RegExp
  idPattern?: RegExp
}

const TIMING_RULES: readonly TimingRule[] = [
  {
    label: "飯前 / Sebelum makan",
    zhPattern: /(?:飯|餐|早餐|午餐|晚餐)前/g,
    idPattern: /\bsebelum\s+makan\b/gi
  },
  {
    label: "飯後 / Sesudah makan",
    zhPattern: /(?:飯|餐|早餐|午餐|晚餐)後/g,
    idPattern: /\b(?:sesudah|setelah)\s+makan\b/gi
  },
  {
    label: "隨餐 / Saat makan",
    zhPattern: /隨餐/g,
    idPattern: /\b(?:saat|bersama|sewaktu)\s+makan\b/gi
  },
  {
    label: "空腹 / Perut kosong",
    zhPattern: /空腹/g,
    idPattern: /\bperut\s+kosong\b/gi
  },
  {
    label: "睡前 / Sebelum tidur",
    zhPattern: /睡前/g,
    idPattern: /\bsebelum\s+tidur\b/gi
  },
  {
    label: "早中晚 / Pagi・Siang・Malam",
    zhPattern: /早\s*[、,，/・]?\s*中\s*[、,，/・]?\s*晚/g
  },
  {
    label: "三餐 / Pagi・Siang・Malam",
    zhPattern: /三餐/g
  },
  {
    label: "早晚 / Pagi & Malam",
    zhPattern: /早\s*[、,，/・]?\s*晚/g
  },
  {
    label: "早上 / Pagi",
    zhPattern: /早(?:上|餐)/g,
    idPattern: /\bpagi\b/gi
  },
  {
    label: "中午 / Siang",
    zhPattern: /中(?:午|餐)/g,
    idPattern: /\bsiang\b/gi
  },
  {
    label: "傍晚 / Sore",
    zhPattern: /傍晚|下午/g,
    idPattern: /\bsore\b/gi
  },
  {
    label: "晚上 / Malam",
    zhPattern: /晚(?:上|餐)/g,
    idPattern: /\bmalam\b/gi
  }
]

const DOSAGE_UNIT_PATTERN =
  /\d+(?:[.,]\d+)?\s*(?:(?:mg|mcg|g|ml|cc|IU)(?![A-Za-z])|顆|粒|錠|包|匙|滴|噴|片|支|袋|單位)/i
const FREQUENCY_PATTERN =
  /(?:每日|每天|一天|一日|每\s*\d+\s*小時|一次|每次|早中晚|早晚|睡前|(?:飯|餐|早餐|午餐|晚餐)[前後]|空腹|隨餐).{0,16}(?:[一二三四五六七八九十半\d]+(?:[.,]\d+)?\s*(?:次|顆|粒|錠|包|匙|滴|噴|片|支|袋|小時|天|mg|mcg|ml|cc)|服用)/i
const SHORT_RATE_PATTERN = /[一二三四五六七八九十半\d]+\s*(?:次|顆|粒|錠|包)\s*(?:\/|每|日|天)/

const MAX_DOSAGE_LINES = 6
const MAX_DOSAGE_LINE_LENGTH = 80

const isNegatedAround = (
  text: string,
  index: number,
  matchLength: number,
  lang: "zh" | "id"
): boolean => {
  if (lang === "zh") {
    const before = text.slice(Math.max(0, index - 6), index).replace(/\s+/g, "")
    const after = text.slice(index + matchLength, index + matchLength + 6)
    return (
      ZH_TIMING_NEGATION_BEFORE_PATTERN.test(before) || ZH_TIMING_NEGATION_AFTER_PATTERN.test(after)
    )
  }
  const before = text.slice(Math.max(0, index - 32), index).trimEnd()
  return ID_TIMING_NEGATION_PATTERN.test(before)
}

const scanTimingMatches = (
  text: string,
  pattern: RegExp,
  lang: "zh" | "id"
): { matched: boolean; negated: boolean } => {
  const matcher = new RegExp(pattern.source, pattern.flags)
  let matched = false
  let negated = false
  for (const match of text.matchAll(matcher)) {
    const idx = match.index ?? 0
    if (isNegatedAround(text, idx, match[0].length, lang)) {
      negated = true
    } else {
      matched = true
    }
  }
  return { matched, negated }
}

// 從照片結構化段落抽取高可讀的時段標籤與原文劑量節錄。
// 數字片段只取自「辨識原文」且在 numberMismatch 時留空，不從摘要推估或拼湊跨句數字。
export const extractMedicationHighlights = (
  sections: PhotoSections,
  options?: { numberMismatch?: boolean }
): MedicationHighlights => {
  const negatedLabels = new Set<string>()
  const matchedLabels = new Set<string>()

  for (const rule of TIMING_RULES) {
    const zh = scanTimingMatches(sections.辨識原文, rule.zhPattern, "zh")
    const id = rule.idPattern
      ? scanTimingMatches(sections.印尼文翻譯, rule.idPattern, "id")
      : { matched: false, negated: false }

    // 只要中文原文或印尼文任一側出現否定語境就擋掉該正向標籤，採保守安全原則。
    if (zh.negated || id.negated) {
      negatedLabels.add(rule.label)
      continue
    }
    if (zh.matched || id.matched) {
      matchedLabels.add(rule.label)
    }
  }

  const timingTags: string[] = []
  const hasFullDay = matchedLabels.has("早中晚 / Pagi・Siang・Malam")
  for (const rule of TIMING_RULES) {
    if (negatedLabels.has(rule.label) || !matchedLabels.has(rule.label)) continue
    // 已命中「早中晚」時省略同義的「三餐」與子集合「早晚」，避免版面重複擁擠。
    if (
      hasFullDay &&
      (rule.label === "三餐 / Pagi・Siang・Malam" || rule.label === "早晚 / Pagi & Malam")
    ) {
      continue
    }
    if (!timingTags.includes(rule.label)) timingTags.push(rule.label)
  }

  if (options?.numberMismatch) {
    return { timingTags, dosageLines: [], dosageTruncated: false }
  }

  const seenLines = new Set<string>()
  const allDosageLines: string[] = []
  // 保留原始未正規化行文字以便對照藥袋，逐行正規化數字比對以避免兩份陣列索引漂移。
  const rawCandidates = sections.辨識原文
    .split(/[\n。；;]+/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && line.length <= MAX_DOSAGE_LINE_LENGTH)

  for (const rawLine of rawCandidates) {
    if (seenLines.has(rawLine)) continue
    const normalizedLine = normalizeDigits(rawLine)
    if (
      DOSAGE_UNIT_PATTERN.test(normalizedLine) ||
      FREQUENCY_PATTERN.test(normalizedLine) ||
      SHORT_RATE_PATTERN.test(normalizedLine)
    ) {
      seenLines.add(rawLine)
      allDosageLines.push(rawLine)
    }
  }

  return {
    timingTags,
    dosageLines: allDosageLines.slice(0, MAX_DOSAGE_LINES),
    dosageTruncated: allDosageLines.length > MAX_DOSAGE_LINES
  }
}

// rawText 是 Gemini 照片辨識的原始輸出；fallbackMessage 是結構不齊全時要回覆的中印雙語提示。
export const applyPhotoGuard = (rawText: string, fallbackMessage: string): PhotoGuardResult => {
  const sections = extractPhotoSections(rawText)
  if (!sections) {
    safeLog({ type: "photo_guard_failed", detail: "missing_section" })
    return { text: fallbackMessage, chargeable: false, failureType: "missing_section" }
  }

  const rawNumbers = new Set(extractNumbers(sections.辨識原文))
  const summaryNumbers = extractNumbers(sections.中文摘要)
  const hasMismatch = summaryNumbers.some((n) => !rawNumbers.has(n))

  if (!hasMismatch) return { text: rawText, chargeable: true }

  safeLog({ type: "photo_guard_failed", detail: "number_mismatch" })
  return {
    text: rebuildWithMismatchSummary(sections),
    chargeable: true,
    failureType: "number_mismatch"
  }
}
