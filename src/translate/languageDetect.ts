// 檔案用途：判斷一段文字（使用者訊息或語音逐字稿）該走「中翻印」還是「印翻中」，以及是否只有數字。
// 所在層：src/translate 的純函式，不呼叫任何外部 API。
// 主要關聯：src/webhook/textHandler.ts、src/webhook/audioHandler.ts 依結果選翻譯方向；
// src/gemini/prompt.ts 的 buildTranslationPrompt 依 mode 選 instruction；scripts/verify-audio.ts 手動驗證也共用。
// 設計決策與排除的替代方案見 TECHNICAL.md「翻譯數字守門與語言判斷修正」。

export type LanguageMode = "zh" | "id" | "unknown"

const CJK_PATTERN = /[一-鿿㐀-䶿]/g
const LATIN_TOKEN_PATTERN = /[a-zA-Z0-9]+(?:-[a-zA-Z0-9]+)*/g
// 網址本身不是印尼文語料，例如「請看 https://hospital.example/appointment」一個連結就會貢獻 4 個拉丁單字、
// 壓過短中文句子而把翻譯方向反轉成「印翻中」。只吃 RFC 3986 的 ASCII URI 字元（不吃全形標點與中文字），
// 避免「OK，https://hospital.example/appointment，明天帶阿嬤回診」這種沒有空白分隔的寫法把後面的中文也整段吞掉。
const URL_PATTERN =
  /(?:https?:\/\/|(?<![a-zA-Z0-9])www\.)[a-zA-Z0-9.-]+(?::\d+)?(?:[/?#][a-zA-Z0-9\-._~:/?#[\]@!$&'()*+,;=%]*)?/gi

// 台灣照護對話常在短中文指令裡夾帶國際通用醫療縮寫、單位與頻次代碼（如「請量 BP、HR、SpO2」「停用 Aspirin 100 mg QD」）。
// 這些跨語系符號不是印尼文單字；在中印混寫判斷時排除，避免只有兩三個中文字的醫囑被反轉成「印翻中」。
const NEUTRAL_CLINICAL_OR_UNIT_TOKENS = new Set([
  // 劑量、劑型與生理量測單位
  "mg",
  "ml",
  "mcg",
  "ug",
  "kg",
  "g",
  "cm",
  "mm",
  "mmhg",
  "bpm",
  "iu",
  "cc",
  "kcal",
  "mmol",
  "mol",
  "dl",
  "ul",
  "l",
  "hr",
  "hrs",
  "min",
  "mins",
  "sec",
  "tab",
  "tabs",
  "tablet",
  "cap",
  "caps",
  "capsule",
  "drop",
  "drops",
  "puff",
  "puffs",
  "unit",
  "units",
  // 生命徵象、檢驗與臨床處置縮寫
  "bp",
  "pr",
  "rr",
  "spo",
  "bt",
  "temp",
  "ct",
  "mri",
  "ecg",
  "ekg",
  "xray",
  "icu",
  "er",
  "opd",
  "rx",
  "dr",
  // 給藥途徑與頻次拉丁縮寫
  "qd",
  "od",
  "bid",
  "tid",
  "qid",
  "qhs",
  "hs",
  "ac",
  "pc",
  "prn",
  "stat",
  "po",
  "iv",
  "im",
  "sc",
  "sl",
  "npo",
  // 常見跨語系介面縮寫
  "ok",
  "app",
  "pdf",
  "line"
])

const countIndonesianEvidenceWords = (withoutUrls: string): number => {
  const tokens = withoutUrls.match(LATIN_TOKEN_PATTERN) ?? []
  // 排除含數字或連字號的代碼（如 SpO2、HbA1c、500mg、B12、X-ray）以及醫療單位／給藥頻次縮寫。
  const candidateWords = tokens.filter(
    (token) =>
      /^[a-zA-Z]+$/.test(token) && !NEUTRAL_CLINICAL_OR_UNIT_TOKENS.has(token.toLowerCase())
  )
  if (candidateWords.length === 0) return 0

  const lowercaseWords = candidateWords.filter((word) => /^[a-z]+$/.test(word))
  if (lowercaseWords.length > 0) {
    // 只計入小寫一般單字，外加最多一個句首首字大寫單字（如「Nenek sudah minum obat 普拿疼 tadi pagi」的 Nenek）；
    // 句中大寫開頭的英文藥名與人名（如 Aspirin、Panadol Extra）不計入印尼文單字數。
    const startsWithCapitalizedWord =
      /^[A-Z][a-z]+/.test(withoutUrls) &&
      candidateWords[0] !== undefined &&
      /^[A-Z][a-z]+$/.test(candidateWords[0])
    return lowercaseWords.length + (startsWithCapitalizedWord ? 1 : 0)
  }

  // 整句沒有任何小寫開頭單字時：
  // - 若全是專有名詞／英文藥名或縮寫（如「停用 Aspirin 100 mg QD」「吃 Panadol Extra 500 mg」），不當成印尼文句子；
  // - 但若看護整句開大寫輸入（如「NENEK SUDAH MINUM OBAT 普拿疼 TADI PAGI」），單字數明顯多時仍保留判斷能力。
  const allCapsWords = candidateWords.filter((word) => /^[A-Z]{2,}$/.test(word))
  if (allCapsWords.length === candidateWords.length && allCapsWords.length >= 4) {
    return allCapsWords.length
  }
  return 0
}

export const detectLanguageMode = (text: string): LanguageMode => {
  const withoutUrls = text.replace(URL_PATTERN, " ").trim()
  if (withoutUrls.length === 0) return "unknown"

  const cjkCount = withoutUrls.match(CJK_PATTERN)?.length ?? 0
  // 完全沒有中文字時，只要有任何英文字母就一律走印翻中（確保「BP 120/80」等純拉丁語音逐字稿不會被當成 unknown 丟棄）。
  if (cjkCount === 0) {
    return /[a-zA-Z]/.test(withoutUrls) ? "id" : "unknown"
  }

  const latinWordCount = countIndonesianEvidenceWords(withoutUrls)

  // 為什麼用「CJK 字數 vs 印尼文一般單字數」而不是「出現任何一個中文字就判中文」：
  // 看護常在印尼文裡夾一個中文藥名或稱謂（例如「Nenek sudah minum obat 普拿疼 tadi pagi」），
  // 舊規則會把整句當中文送去「翻成印尼文」，雇主就拿到原封不動的印尼文、完全看不懂。
  // 同時排除醫療單位、縮寫與英文藥名，讓「請量 BP、HR、SpO2」「停用 Aspirin 100 mg QD」維持中翻印。
  return cjkCount >= latinWordCount ? "zh" : "id"
}

// 只由數字與常見劑量／算式符號組成（例如「500」「2 x 1」「0,5」「1/2」）。
// 刻意不收冒號：Gemini 語音轉錄卡在 MAX_TOKENS 重複迴圈時會吐出「00:01 00:01 …」這種時間戳垃圾，
// 那種輸出必須維持「無法辨識」（見 test/webhook/audioHandler.test.ts 的 regression），不能被當成數字內容回覆。
const NUMERIC_ONLY_PATTERN = /^[\d０-９\s.,，、/×xX*+\-%]+$/
// 長度上限：真正的「只講數字」語音通常很短（劑量、次數、金額）；過長的純數字串更像模型重複迴圈或雜訊。
const NUMERIC_ONLY_MAX_LENGTH = 32

export const isNumericOnlyContent = (text: string): boolean => {
  const trimmed = text.trim()
  if (trimmed.length === 0 || trimmed.length > NUMERIC_ONLY_MAX_LENGTH) return false
  if (!/[\d０-９]/.test(trimmed)) return false
  return NUMERIC_ONLY_PATTERN.test(trimmed)
}
