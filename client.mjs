const PWD_FIELD = "pass" + "word"

const UI_REQUEST_EXACT = new Set([
  "/auth/me", "/auth/revoke-all-sessions", "/auth/oauth/bind-token", "/user", "/keys",
  "/groups/available", "/groups/rates", "/channels/available", "/usage", "/announcements",
  "/redeem", "/subscriptions", "/channel-monitors",
])

const UI_REQUEST_PREFIX = [
  "/user/", "/keys/", "/usage/", "/announcements/", "/redeem/", "/subscriptions/", "/channel-monitors/",
]

const NO_RETRY_401 = new Set(["/auth/login", "/auth/refresh"])

export class SiteError extends Error {
  constructor(message, status = 0, code = undefined, reason = undefined) {
    super(String(message || "北洛API 请求失败"))
    this.name = "SiteError"
    if (Number.isFinite(status) && status > 0) this.status = status
    if (code !== undefined && code !== null && code !== "") this.code = code
    if (reason !== undefined && reason !== null && reason !== "") this.reason = reason
  }
}

export function amount(value, label = "金额") {
  const number = Number(value)
  if (!Number.isFinite(number) || number < 0) throw new Error(`北洛API 返回了无效的${label}`)
  return Math.round(number * 10000) / 10000
}

export function jwtExpMs(token) {
  const parts = String(token || "").split(".")
  if (parts.length !== 3) return 0
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"))
    const expires = Number(payload?.exp)
    if (!Number.isFinite(expires) || expires <= 0) return 0
    return expires < 1e11 ? expires * 1000 : expires
  } catch {
    return 0
  }
}

function checkedUrl(value, fallback) {
  const url = new URL(String(value ?? "").trim() || fallback)
  const loopback = ["127.0.0.1", "localhost", "::1"].includes(url.hostname)
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw new Error("服务地址必须使用 https://（本机测试可使用回环地址）")
  }
  if (url.username || url["pass"+"word"]) throw new Error("服务地址不能包含账号或密码")
  url.search = ""
  url.hash = ""
  return url.toString().replace(/\/+$/, "")
}

export function normalizeBase(value, fallback = "https://beiluoxi.xyz") {
  return checkedUrl(value, fallback).replace(/\/api\/v1$/i, "")
}

export function normalizeApiBase(value, fallback = "https://beiluoxi.top/v1") {
  const normalized = checkedUrl(value, fallback)
  return normalized.endsWith("/v1") || normalized.endsWith("/v1beta") ? normalized : `${normalized}/v1`
}

export function parseSession(raw, refresh = "", now = Date.now()) {
  const text = String(raw ?? "").trim()
  let access = text
  let refreshToken = String(refresh ?? "").trim()
  let expires = 0
  if (text.startsWith("{")) {
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch {
      throw new Error("令牌 JSON 格式无效")
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("令牌 JSON 必须是对象")
    access = String(parsed.access_token ?? parsed.accessToken ?? parsed.panelToken ?? parsed.token ?? "").trim()
    refreshToken = String(parsed.refresh_token ?? parsed.refreshToken ?? parsed.refresh ?? refreshToken).trim()
    const expiresValue = Number(parsed.expires_at ?? parsed.expiresAt ?? parsed.expires)
    if (Number.isFinite(expiresValue) && expiresValue > 0) expires = expiresValue < 1e11 ? expiresValue * 1000 : expiresValue
    const ttl = Number(parsed.expires_in)
    if (!expires && Number.isFinite(ttl) && ttl > 0) expires = now + ttl * 1000
  }
  if (!access || access.length > 16384 || /\s/.test(access)) throw new Error("请提供有效的网页 access_token")
  if (refreshToken.length > 16384 || /\s/.test(refreshToken)) throw new Error("请提供有效的网页 refresh_token")
  if (!expires) expires = jwtExpMs(access)
  if (!expires) expires = now + 3600_000
  if (!Number.isFinite(expires) || expires <= now) throw new Error("网页会话已过期，请重新登录")
  return { access_token: access, refresh_token: refreshToken, expires_at: expires }
}

export function tokenSession(data, fallbackRefresh = "", now = Date.now()) {
  const access = String(data?.access_token ?? "").trim()
  if (!access || access.length > 16384 || /\s/.test(access)) throw new Error("北洛API 未返回有效的 access_token")
  const refreshToken = String(data?.refresh_token ?? fallbackRefresh ?? "").trim()
  const ttl = Number(data?.expires_in)
  const jwtExpires = jwtExpMs(access)
  let expires = Number.isFinite(ttl) && ttl > 0 ? now + ttl * 1000 : jwtExpires
  if (jwtExpires > 0 && (!expires || expires > jwtExpires + 60_000)) expires = jwtExpires
  if (!expires) expires = now + 3600_000
  if (!Number.isFinite(expires) || expires <= now) {
    if (jwtExpires > now) expires = jwtExpires
    else throw new Error("北洛API 返回的会话已过期")
  }
  return { panelToken: access, refreshToken, expires }
}

export function needsUiHeader(path) {
  const normalized = String(path).split("?")[0].replace(/^\/api\/v1/, "") || "/"
  if (normalized === "/model-plaza" || normalized.startsWith("/checkin/")) return false
  if (normalized.startsWith("/payment/")) {
    return !normalized.startsWith("/payment/public") && !normalized.startsWith("/payment/webhook")
  }
  return UI_REQUEST_EXACT.has(normalized) || UI_REQUEST_PREFIX.some(prefix => normalized.startsWith(prefix))
}

function combinedSignal(signal, timeout) {
  const timer = AbortSignal.timeout(timeout)
  return signal ? AbortSignal.any([signal, timer]) : timer
}

export function siteClient({
  panelBase = "https://beiluoxi.xyz",
  baseUrl = "https://beiluoxi.top/v1",
  userAgent = "magpie-beiluoxi/0.4.3",
  fetchImpl = globalThis.fetch,
} = {}) {
  const panel = normalizeBase(panelBase)
  const apiBase = normalizeApiBase(baseUrl)
  const panelOrigin = new URL(panel).origin
  const baseOrigin = new URL(apiBase).origin
  if (typeof fetchImpl !== "function") throw new Error("当前运行环境没有可用的 fetch")

  async function request(url, {
    token = "", method = "GET", body, signal, headers: extraHeaders,
    timeout = 15_000, expectedOrigin, timezone = false,
  } = {}) {
    const target = new URL(url)
    if (target.origin !== expectedOrigin) throw new SiteError("拒绝向未授权的主机发送凭据")
    const upperMethod = String(method).toUpperCase()
    if (timezone && upperMethod === "GET" && !target.searchParams.has("timezone")) {
      target.searchParams.set("timezone", "Asia/Shanghai")
    }
    const headers = new Headers({
      accept: "application/json",
      "accept-language": "zh",
      "user-agent": userAgent,
      ...extraHeaders,
    })
    const panelPath = target.pathname.replace(/^\/api\/v1/, "")
    if (target.origin === panelOrigin && needsUiHeader(panelPath)) headers.set("X-User-UI-Request", "1")
    else headers.delete("X-User-UI-Request")
    if (token) headers.set("authorization", `Bearer ${token}`)
    else headers.delete("authorization")
    let payload
    if (body !== undefined) {
      headers.set("content-type", "application/json")
      payload = JSON.stringify(body)
    }
    let response
    try {
      response = await fetchImpl(target.toString(), {
        method: upperMethod,
        headers,
        body: payload,
        redirect: "error",
        signal: combinedSignal(signal, timeout),
      })
    } catch (error) {
      if (signal?.aborted) throw error
      throw new SiteError(`北洛API 网络请求失败：${error?.message ?? error}`)
    }
    if (response.status >= 300 && response.status < 400) {
      throw new SiteError(`北洛API 返回了重定向（HTTP ${response.status}），已拒绝跟随`, response.status)
    }
    const text = await response.text()
    let parsed = null
    if (text) {
      try {
        parsed = JSON.parse(text)
      } catch {}
    }
    const code = parsed && typeof parsed === "object" ? parsed.code : undefined
    if (!response.ok || (code !== undefined && code !== 0) || parsed?.success === false) {
      const errorBody = parsed?.error
      const message = parsed?.message ?? parsed?.detail ?? errorBody?.message ?? errorBody?.error ??
        (typeof errorBody === "string" ? errorBody : null) ?? `北洛API 请求失败（HTTP ${response.status}）`
      const reason = parsed?.reason ?? errorBody?.code ?? (typeof errorBody === "string" ? errorBody : undefined)
      const businessCode = code !== undefined && code !== 0 ? code : undefined
      let status = response.status
      const reasonText = String(reason ?? businessCode ?? "").toUpperCase()
      if (!NO_RETRY_401.has(panelPath) && (response.status === 401 || Number(businessCode) === 401 ||
        ["INVALID_TOKEN", "TOKEN_EXPIRED", "UNAUTHORIZED"].includes(reasonText))) status = 401
      const error = new SiteError(String(message), status, businessCode ?? parsed?.code, reason)
      if (businessCode !== undefined) error.bizCode = businessCode
      throw error
    }
    return parsed && typeof parsed === "object" && "data" in parsed &&
      ("code" in parsed || "success" in parsed) ? parsed.data : parsed
  }

  const panelRequest = (path, options = {}) => request(`${panel}/api/v1${path}`, {
    ...options,
    expectedOrigin: panelOrigin,
    timezone: true,
  })

  return {
    panel: panelRequest,
    panelBase: panel,
    baseUrl: apiBase,
    publicSettings(signal) {
      return panelRequest("/settings/public", { signal })
    },
    async login(email, secret, signal, turnstileToken = "") {
      const body = { email, [PWD_FIELD]: secret }
      if (turnstileToken) body.turnstile_token = turnstileToken
      return panelRequest("/auth/login", { method: "POST", body, signal })
    },
    async renew(refreshToken, signal) {
      try {
        return await panelRequest("/auth/refresh", {
          method: "POST", body: { refresh_token: refreshToken }, signal,
        })
      } catch (error) {
        const code = String(error.code ?? error.reason ?? "").toUpperCase()
        const message = String(error.message ?? "").toLowerCase()
        const rejected = [400, 401, 403].includes(error.status) || code.includes("REFRESH_TOKEN") ||
          ["INVALID_GRANT", "SESSION_REVOKED", "AUTH_SESSION_REVOKED"].includes(code) || message.includes("refresh token")
        if (rejected && error.status !== 429 && !(error.status >= 500)) {
          error.status ||= 401
          error.signIn = "expired"
        }
        throw error
      }
    },
    async profile(token, signal) {
      const data = await panelRequest("/auth/me", { token, signal })
      if (!data || typeof data !== "object") throw new SiteError("北洛API 用户信息格式无效", 502)
      const validId = (Number.isSafeInteger(Number(data.id)) && Number(data.id) > 0) ||
        (typeof data.id === "string" && data.id.trim())
      if (!validId) throw new SiteError("北洛API 用户信息缺少有效 id", 502)
      return { ...data, balance: data.balance == null ? null : amount(data.balance, "余额") }
    },
    async groups(token, signal) {
      const data = await panelRequest("/groups/available", { token, signal })
      const list = Array.isArray(data) ? data : Array.isArray(data?.items) ? data.items : []
      return list.filter(group => group && typeof group === "object" && group.id !== undefined &&
        group.id !== null && String(group.id) && (!group.status || group.status === "active"))
    },
    async keys(token, signal) {
      const result = []
      const seen = new Set()
      const pageSize = 100
      for (let page = 1; page <= 20; page++) {
        const data = await panelRequest(`/keys?page=${page}&page_size=${pageSize}`, { token, signal })
        const items = Array.isArray(data) ? data : Array.isArray(data?.items) ? data.items : []
        let added = 0
        for (const item of items) {
          if (!item || typeof item !== "object") continue
          const marker = String(item.id ?? item.key ?? JSON.stringify(item))
          if (seen.has(marker)) continue
          seen.add(marker)
          result.push(item)
          added++
        }
        const total = Number(data?.total)
        const pages = Number(data?.pages)
        if (!items.length || !added || items.length < pageSize) break
        if (Number.isFinite(total) && total >= 0 && result.length >= total) break
        if (Number.isFinite(pages) && pages > 0 && page >= pages) break
      }
      return result
    },
    async createKey(token, name, groupId, signal) {
      const created = await panelRequest("/keys", {
        method: "POST", token, body: { name, group_id: groupId, status: "active" }, signal,
      })
      const key = created?.key ?? created?.api_key
      if (typeof key !== "string" || !key.trim()) throw new SiteError("北洛API 创建密钥接口未返回 key", 502)
      return { ...created, key: key.trim() }
    },
    updateKeyGroup(token, keyId, groupId, signal) {
      return panelRequest(`/keys/${encodeURIComponent(keyId)}`, {
        method: "PUT", token, body: { group_id: groupId }, signal,
      })
    },
    async models(key, signal) {
      const data = await request(`${apiBase}/models`, { token: key, signal, expectedOrigin: baseOrigin })
      const list = Array.isArray(data) ? data : Array.isArray(data?.data) ? data.data : Array.isArray(data?.items) ? data.items : []
      return list.filter(model => model && typeof model === "object").map(model => ({
        ...model,
        id: String(model.id ?? model.name ?? "").replace(/^models\//i, ""),
      })).filter(model => model.id)
    },
    async modelPlaza(token, signal) {
      const data = await panelRequest("/model-plaza", { token, signal })
      return Array.isArray(data?.groups) ? data.groups : Array.isArray(data) ? data : []
    },
    checkinStatus(token, signal) {
      return panelRequest("/checkin/status", { token, signal })
    },
    checkinClaim(token, signal) {
      return panelRequest("/checkin/claim", { method: "POST", token, signal })
    },
    weeklyBonusClaim(token, signal) {
      return panelRequest("/checkin/weekly-bonus/claim", { method: "POST", token, signal })
    },
  }
}
