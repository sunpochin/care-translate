export const isUserAllowed = (
  userId: string | undefined,
  allowedUserIds: string | undefined
): boolean => {
  if (!allowedUserIds || allowedUserIds.trim().length === 0) return true
  if (!userId) return false

  const allowList = allowedUserIds.split(",").map((id) => id.trim())
  return allowList.includes(userId)
}
