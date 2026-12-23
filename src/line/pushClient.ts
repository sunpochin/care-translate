const LINE_PUSH_ENDPOINT = "https://api.line.me/v2/bot/message/push"

export const pushMessage = async (
  userId: string,
  text: string,
  channelAccessToken: string
): Promise<boolean> => {
  try {
    const response = await fetch(LINE_PUSH_ENDPOINT, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${channelAccessToken}`
      },
      body: JSON.stringify({
        to: userId,
        messages: [{ type: "text", text }]
      })
    })

    return response.ok
  } catch {
    return false
  }
}
