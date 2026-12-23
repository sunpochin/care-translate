export type LanguageMode = "zh" | "id" | "unknown"

const CJK_PATTERN = /[一-鿿㐀-䶿]/

export const detectLanguageMode = (text: string): LanguageMode => {
  const trimmed = text.trim()
  if (trimmed.length === 0) return "unknown"
  if (CJK_PATTERN.test(trimmed)) return "zh"

  const hasLatinLetters = /[a-zA-Z]/.test(trimmed)
  if (hasLatinLetters) return "id"

  return "unknown"
}
