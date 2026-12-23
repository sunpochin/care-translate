import type { LanguageMode } from "./languageDetect"

const UNTRANSLATED_FALLBACK = "無法翻譯"

export const formatAudioReply = (
  mode: LanguageMode,
  transcript: string,
  translation: string | null
): string => {
  const safeTranslation = translation?.trim() || UNTRANSLATED_FALLBACK

  if (mode === "id") {
    return `印尼文逐字稿：\n${transcript}\n\n中文翻譯：\n${safeTranslation}`
  }

  return `中文逐字稿：\n${transcript}\n\n印尼文翻譯：\n${safeTranslation}`
}
