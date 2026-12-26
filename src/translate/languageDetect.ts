// 檔案用途：判斷一段文字（使用者訊息或語音逐字稿）該走「中翻印」還是「印翻中」，以及是否只有數字。
// 所在層：src/translate 的純函式，不呼叫任何外部 API。
// 主要關聯：src/webhook/textHandler.ts、src/webhook/audioHandler.ts 依結果選翻譯方向；
// src/gemini/prompt.ts 的 buildTranslationPrompt 依 mode 選 instruction；scripts/verify-audio.ts 手動驗證也共用。
// 設計決策與排除的替代方案見 TECHNICAL.md「翻譯數字守門與語言判斷修正」。

export type LanguageMode = "zh" | "id" | "unknown"

const CJK_PATTERN = /[一-鿿㐀-䶿]/g
const LATIN_WORD_PATTERN = /[a-zA-Z]+/g
// 網址本身不是印尼文語料，例如「請看 https://hospital.example/appointment」一個連結就會貢獻 4 個拉丁單字、
// 壓過短中文句子而把翻譯方向反轉成「印翻中」。只吃 RFC 3986 的 ASCII URI 字元（不吃全形標點與中文字），
// 避免「OK，https://hospital.example/appointment，明天帶阿嬤回診」這種沒有空白分隔的寫法把後面的中文也整段吞掉。
const URL_PATTERN =
  /(?:https?:\/\/|(?<![a-zA-Z0-9])www\.)[a-zA-Z0-9.-]+(?::\d+)?(?:[/?#][a-zA-Z0-9\-._~:/?#[\]@!$&'()*+,;=%]*)?/gi

export const detectLanguageMode = (text: string): LanguageMode => {
  const trimmed = text.replace(URL_PATTERN, " ").trim()
  if (trimmed.length === 0) return "unknown"

  const cjkCount = trimmed.match(CJK_PATTERN)?.length ?? 0
  const latinWordCount = trimmed.match(LATIN_WORD_PATTERN)?.length ?? 0

  if (cjkCount === 0 && latinWordCount === 0) return "unknown"

  // 為什麼用「CJK 字數 vs 拉丁單字數」而不是「出現任何一個中文字就判中文」：
  // 看護常在印尼文裡夾一個中文藥名或稱謂（例如「Nenek sudah minum obat 普拿疼 tadi pagi」），
  // 舊規則會把整句當中文送去「翻成印尼文」，雇主就拿到原封不動的印尼文、完全看不懂。
  // 一個中文字大致對應一個拉丁單字的資訊量（中文詞平均 1.5～2 字，這樣算其實偏向中文），
  // 平手時維持判中文，讓「阿嬤sudah makan」這類既有混寫行為不變，只修正「印尼文佔絕大多數」的誤判。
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
