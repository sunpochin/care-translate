const LINE_MAX_MESSAGE_LENGTH = 5000

const FALLBACK_MESSAGE = "抱歉，目前無法完成翻譯，請稍後再傳一次訊息。"

export const formatReply = (
  geminiText: string | null,
  fallbackMessage: string = FALLBACK_MESSAGE
): string => {
  if (!geminiText || geminiText.trim().length === 0) return fallbackMessage

  const trimmed = geminiText.trim()
  if (trimmed.length <= LINE_MAX_MESSAGE_LENGTH) return trimmed

  return trimmed.slice(0, LINE_MAX_MESSAGE_LENGTH)
}
