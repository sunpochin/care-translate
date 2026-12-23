const LINE_REPLY_ENDPOINT = "https://api.line.me/v2/bot/message/reply"

export const replyMessage = async (
  replyToken: string,
  text: string,
  channelAccessToken: string,
  // 選擇性的快速回覆選項
  quickReplyItems?: Array<{
    type: "action"
    action: {
      type: "message"
      label: string
      text: string
    }
  }>
): Promise<boolean> => {
  // 建立 LINE 回覆訊息格式
  const message: any = { type: "text", text }
  if (quickReplyItems) {
    message.quickReply = { items: quickReplyItems }
  }

  const response = await fetch(LINE_REPLY_ENDPOINT, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${channelAccessToken}`
    },
    body: JSON.stringify({
      replyToken,
      messages: [message]
    })
  })

  return response.ok
}

// 傳送 LINE Flex Message 動態卡片的專用函式
export const replyFlexMessage = async (
  replyToken: string,
  altText: string,
  flexContents: Record<string, unknown>,
  channelAccessToken: string
): Promise<boolean> => {
  const message = {
    type: "flex",
    altText,
    contents: flexContents
  }

  const response = await fetch(LINE_REPLY_ENDPOINT, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${channelAccessToken}`
    },
    body: JSON.stringify({
      replyToken,
      messages: [message]
    })
  })

  return response.ok
}
