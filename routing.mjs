function normalizeId(value) {
  if (value === undefined || value === null || value === "") return ""
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value < 0) throw new Error("无效的分组或密钥 ID")
    return value
  }
  if (typeof value === "string" && /^\d+$/.test(value.trim())) return Number(value.trim())
  throw new Error("无效的分组或密钥 ID")
}

export function groupId(group) {
  return normalizeId(group?.id ?? group?.group_id)
}

export function keyIsActive(key) {
  const status = String(key?.status ?? "active").toLowerCase()
  if (["disabled", "inactive", "expired", "revoked", "blocked"].includes(status)) return false
  const expiry = key?.expires_at ?? key?.expiresAt ?? key?.expired_time
  if (expiry === undefined || expiry === null || expiry === "" || Number(expiry) === 0) return true
  const timestamp = typeof expiry === "number" && expiry < 100_000_000_000 ? expiry * 1000 : expiry
  const parsed = new Date(timestamp).getTime()
  return !Number.isFinite(parsed) || parsed > Date.now()
}

export function groupName(group) {
  return String(group?.name ?? group?.title ?? groupId(group) ?? "未命名分组")
}

export function keyId(key) {
  return normalizeId(key?.id ?? key?.key_id ?? key?.token_id ?? key?.tokenId)
}

export function keyValue(key) {
  return String(key?.key ?? key?.token ?? key?.value ?? key?.api_key ?? "").trim()
}

export function keyGroupId(key) {
  return normalizeId(key?.group_id ?? key?.groupId ?? key?.group?.id)
}

export function keyTail(key) {
  const value = typeof key === "string" ? key.trim() : keyValue(key)
  return value.length > 4 ? value.slice(-4) : value
}

export function findCurrentKey(keys, currentKey, expectedId, expectedGroupId) {
  const available = keys.filter(key => keyIsActive(key))
  const matches = expectedId !== undefined && expectedId !== null && expectedId !== ""
    ? available.filter(key => keyId(key) === expectedId || (keyId(key) === "" && keyValue(key) === currentKey))
    : available.filter(key => keyValue(key) === currentKey)
  if (matches.length !== 1) {
    if (expectedId === undefined || expectedId === null || expectedId === "") {
      throw new Error(matches.length ? "当前 API Key 匹配到多条记录，请先在北洛网页确认" : "当前 API Key 已不存在、已停用，或旧会话尚未保存密钥 ID 且列表已脱敏，请重新登录或刷新账号")
    }
    throw new Error("当前 API Key 已不存在或已停用，请重新登录或刷新账号")
  }
  const current = matches[0]
  const actualId = keyId(current)
  if ((expectedId !== undefined && expectedId !== null && expectedId !== "" && actualId !== "" && actualId !== expectedId) ||
    (expectedId !== undefined && expectedId !== null && expectedId !== "" && actualId === "" && keyValue(current) !== currentKey) ||
    (expectedGroupId !== undefined && keyGroupId(current) !== expectedGroupId)) {
    throw new Error("当前 API Key 或分组已变化，请重新打开切换分组线路")
  }
  return current
}

export function selectGroupKeys(groupKeys, currentKey, sourceId, targetId) {
  const next = { ...groupKeys, [targetId]: currentKey }
  if (next[sourceId] === currentKey) delete next[sourceId]
  return next
}
