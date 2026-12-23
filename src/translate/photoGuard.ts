// 檔案用途：照片辨識輸出守門（Issue #72）。photoHandler 完全信任 Gemini 的自由格式輸出，
// 沒有任何 parser；這裡加兩道便宜、確定性的檢查：四段標題是否齊全且順序正確，以及中文摘要
// 的數字是否都能在辨識原文裡找到，攔住「模型漏輸出一段」與「摘要劑量跟原文對不上」這兩種錯誤。
// 所在層：src/translate，被 src/webhook/photoHandler.ts 呼叫；只做純字串處理，不呼叫任何外部 API。
// 主要關聯：四段標題字串必須跟 src/gemini/prompt.ts 的 PHOTO_INSTRUCTION 完全一致，改一邊要同步改另一邊。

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

interface PhotoSections {
  辨識原文: string
  印尼文翻譯: string
  中文摘要: string
  需要確認的地方: string
}

const extractSections = (text: string): PhotoSections | null => {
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

// rawText 是 Gemini 照片辨識的原始輸出；fallbackMessage 是結構不齊全時要回覆的中印雙語提示。
export const applyPhotoGuard = (rawText: string, fallbackMessage: string): PhotoGuardResult => {
  const sections = extractSections(rawText)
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
