export const isGroupAllowed = (
  groupId: string | undefined,
  allowedGroupIds: string | undefined
): boolean => {
  if (!allowedGroupIds || allowedGroupIds.trim().length === 0) return true
  if (!groupId) return true

  const allowList = allowedGroupIds.split(",").map((id) => id.trim())
  return allowList.includes(groupId)
}
