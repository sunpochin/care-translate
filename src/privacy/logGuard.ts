export interface SafeLogEvent {
  type: string
  status?: number
  detail?: string
  timestamp?: string
}

export const safeLog = (event: SafeLogEvent): void => {
  console.log(
    JSON.stringify({
      ...event,
      timestamp: event.timestamp ?? new Date().toISOString()
    })
  )
}
