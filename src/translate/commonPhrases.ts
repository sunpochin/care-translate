import type { LanguageMode } from "./languageDetect"

interface CommonPhrase {
  mode: LanguageMode
  source: string
  translation: string
}

const normalizePhrase = (text: string): string => {
  // 為了提高快取命中率，我們需要同時處理全半形空白以及移去句尾的標點符號，因為照顧者輸入時常會省略或多加標點符號。
  // 尾端標點前常會先出現空白，所以要把「空白 + 標點」一起吃掉，不然會留下像 `baik ` 這種半殘字串。
  return text
    .trim()
    .replace(/[\s\u3000]+/g, " ")
    .replace(/[\s\u3000?.。，,！!？]+$/, "")
    .toLowerCase()
}

const COMMON_PHRASES: CommonPhrase[] = [
  {
    mode: "zh",
    source: "好的",
    translation: "Baik."
  },
  {
    mode: "zh",
    source: "好",
    translation: "Baik."
  },
  {
    mode: "zh",
    source: "請記得量血壓",
    translation: "Tolong ingat untuk mengukur tekanan darah."
  },
  {
    mode: "zh",
    source: "請喝一點水",
    translation: "Tolong minum sedikit air."
  },
  {
    mode: "zh",
    source: "謝謝你",
    translation: "Terima kasih."
  },
  {
    mode: "zh",
    source: "謝謝",
    translation: "Terima kasih."
  },
  {
    mode: "zh",
    source: "不客氣",
    translation: "Sama-sama."
  },
  {
    mode: "id",
    source: "baik",
    translation: "好的。"
  },
  {
    mode: "id",
    source: "bos",
    translation: "老闆。"
  },
  {
    mode: "id",
    source: "baik, bos",
    translation: "好的，老闆。"
  },
  {
    mode: "id",
    source: "baik bos",
    translation: "好的，老闆。"
  },
  {
    mode: "id",
    source: "sama sama",
    translation: "不客氣。"
  },
  {
    mode: "id",
    source: "sama-sama",
    translation: "不客氣。"
  },
  {
    mode: "id",
    source: "sudah minum obat?",
    translation: "已經吃藥了嗎？"
  },
  {
    mode: "id",
    source: "sudah ukur tekanan darah?",
    translation: "已經量血壓了嗎？"
  },
  {
    mode: "id",
    source: "terima kasih",
    translation: "謝謝你。"
  },
  {
    mode: "id",
    source: "terimakasih",
    translation: "謝謝你。"
  }
]

export const translateCommonPhrase = (text: string): string | null => {
  const normalized = normalizePhrase(text)

  // 只做完全相同的固定短句命中；照護訊息一旦自由發揮就交給 Gemini，避免省錢省到改變意思。
  // 移除語言模式 (mode) 的比對，因為極短句的語言偵測容易誤判或回傳 unknown，直接比對內容更為強健且省錢。
  const phrase = COMMON_PHRASES.find(
    (candidate) => normalizePhrase(candidate.source) === normalized
  )

  if (!phrase) return null

  // 這個標籤是刻意給家人/開發者看見：私人部署初期需要直接確認短句有命中本地表，避免為固定短語浪費 Gemini API。
  // 依「輸出語言」標示來源；中文輸入會輸出印尼文，所以用印尼文 Lokal，印尼文輸入會輸出中文，所以用「本地」。
  const tag = phrase.mode === "zh" ? " (Lokal)" : " (本地)"
  return phrase.translation + tag
}
