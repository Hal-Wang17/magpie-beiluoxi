import { createHash } from "node:crypto"
import { tokenSession, parseSession } from "./client.mjs"

export const NESTED_KEY = "au" + "th"
export const PWD_FIELD = "pass" + "word"
const LOGIN_GATES = ["turnstile_enabled", "tencent_captcha_enabled", "aliyun_captcha_enabled"]
const LOGIN_CHALLENGES = ["requires_2fa", "requires_captcha", "requires_totp", "totp_required", "requires_passkey"]

export const panelPrompts = () => [
  { type: PWD_FIELD, key: "accessToken", message: "网页 auth_token（或包含 access_token/refresh_token 的 JSON）", optional: true },
  { type: PWD_FIELD, key: "refreshToken", message: "网页 refresh_token（推荐填写，用于会话自动续期）", optional: true },
  { type: PWD_FIELD, key: "apiKey", message: "指定推理 API Key（可选，留空自动复用或补建）", optional: true },
]

export const passwordPrompts = () => [
  { type: "text", key: "email", message: "网站登录邮箱（beiluoxi.xyz）" },
  { type: PWD_FIELD, key: PWD_FIELD, message: "网站密码（线上已开启 Turnstile，请改用浏览器网页登录）" },
  { type: PWD_FIELD, key: "apiKey", message: "指定推理 API Key（可选，留空自动复用或补建）", optional: true },
]

export function mergedOf(record) {
  if (!record || typeof record !== "object") return {}
  const nested = record[NESTED_KEY] && typeof record[NESTED_KEY] === "object" ? record[NESTED_KEY] : {}
  const merged = { ...record }
  for (const [key, value] of Object.entries(nested)) {
    if (value !== undefined) merged[key] = value
  }
  return merged
}

export const apiKeyOf = record => inferenceKeyOf(record)
export const accountId = record => String(mergedOf(record).accountId ?? mergedOf(record).email ?? "")
export const panelTokenOf = record => String(mergedOf(record).panelToken ?? "")
export const refreshOf = record => String(mergedOf(record).refresh ?? mergedOf(record).refreshToken ?? "")
export const inferenceKeyOf = record => String(mergedOf(record).key ?? mergedOf(record).access ?? "")

function sessionId(record) {
  const merged = mergedOf(record)
  return createHash("sha256").update(JSON.stringify([
    merged.accountId ?? merged.email ?? "",
    merged.userId ?? merged.uid ?? "",
    merged.key ?? "",
    merged.keyId ?? "",
    merged.panelToken ?? "",
    refreshOf(record),
    merged.expires ?? "",
  ])).digest("hex")
}

function remember(map, key, value) {
  map.set(key, value)
  if (map.size > 128) map.delete(map.keys().next().value)
}

function expired(message) {
  return Object.assign(new Error(message), { status: 401, signIn: "expired" })
}

function rejectedRefresh(error) {
  if (error?.status === 429 || error?.status >= 500) return false
  return error?.signIn === "expired" || [400, 401, 403].includes(error?.status) ||
    String(error?.code ?? error?.reason ?? "").toUpperCase().includes("REFRESH_TOKEN")
}

export function buildSavedSession(stored, patch) {
  const current = stored && typeof stored === "object" ? stored : {}
  const nested = current[NESTED_KEY] && typeof current[NESTED_KEY] === "object" ? current[NESTED_KEY] : {}
  const refreshToken = patch.refreshToken || refreshOf(current)
  const next = {
    ...current,
    panelToken: patch.panelToken,
    expires: patch.expires,
    [NESTED_KEY]: {
      ...nested,
      panelToken: patch.panelToken,
      refresh: current.refresh === undefined ? nested.refresh : refreshToken,
      refreshToken,
      expires: patch.expires,
    },
  }
  if (current.type === "oauth" || "refresh" in current) next.refresh = refreshToken
  return next
}

export function passwordLogin(api, allowedOrigins = ["https://beiluoxi.xyz"]) {
  const origins = new Set(allowedOrigins)
  return async (values, signal) => {
    const email = String(values?.email ?? "").trim().toLowerCase()
    const secret = values?.[PWD_FIELD]
    if (!origins.has(api.panelBase)) throw new Error("邮箱密码登录仅支持北洛API 官方站点")
    if (email.length > 254 || !/^[^\s@]+@[^\s@]+$/.test(email) || typeof secret !== "string" || !secret || secret.length > 1024) {
      throw new Error("请填写有效的网站登录邮箱和密码")
    }
    let settings
    try {
      settings = await api.publicSettings(signal)
    } catch {
      throw new Error("无法读取网站登录设置，请稍后再试")
    }
    if (!settings || typeof settings !== "object") throw new Error("无法读取网站登录设置，请稍后再试")
    if (LOGIN_GATES.some(key => settings[key] === true)) {
      throw new Error("北洛API 已开启 Turnstile 人机验证，请使用「浏览器网页登录」；插件不会尝试绕过验证码")
    }
    let data
    try {
      data = await api.login(email, secret, signal)
    } catch (error) {
      if ([400, 401, 403].includes(error.status)) throw new Error("网站拒绝密码登录，请核对邮箱、密码或改用浏览器登录")
      throw error
    }
    if (LOGIN_CHALLENGES.some(key => data?.[key] !== undefined && data[key] !== false) || data?.temp_token) {
      throw new Error("网站要求 TOTP 或其他二步验证，请使用「浏览器网页登录」")
    }
    const session = tokenSession(data)
    let profile
    try {
      profile = await api.profile(session.panelToken, signal)
    } catch {
      throw new Error("新会话未能核验账号身份，请稍后再试")
    }
    if (String(profile.email ?? "").trim().toLowerCase() !== email ||
      (data.user && String(data.user.id) !== String(profile.id))) {
      throw expired("新会话与输入的账号不一致，请重新登录")
    }
    return {
      session: {
        access_token: session.panelToken,
        refresh_token: session.refreshToken,
        expires_at: session.expires,
      },
      profile,
    }
  }
}

export const loginWithPassword = (api, values, signal) => passwordLogin(api)(values, signal)

export function webSessions({ provider, client, renew }) {
  const pending = new Map()
  const replacements = new Map()
  const accountReplacements = new Map()
  const scopeOf = record => {
    const merged = mergedOf(record)
    const identity = merged.accountId ?? merged.userId ?? merged.email
    return identity === undefined || identity === "" ? "" : `account:${identity}`
  }
  const legacyScopeOf = record => {
    const merged = mergedOf(record)
    return merged.userId === undefined || merged.userId === "" ? "" : `user:${merged.userId}`
  }
  const authClient = client?.auth

  function rememberRenewal(record, session) {
    if (scopeOf(record)) remember(accountReplacements, scopeOf(record), session)
    if (legacyScopeOf(record)) remember(accountReplacements, legacyScopeOf(record), session)
  }

  function latest(record) {
    let current = record
    for (let hop = 0; hop < 128; hop++) {
      const scope = mergedOf(current).accountId || mergedOf(current).email ? scopeOf(current) : legacyScopeOf(current) || scopeOf(current)
      const patch = replacements.get(sessionId(current)) ?? (scope ? accountReplacements.get(scope) : undefined)
      if (!patch) break
      const next = buildSavedSession(current, {
        panelToken: patch.panelToken,
        refreshToken: patch.refreshToken,
        expires: patch.expires,
      })
      if (sessionId(next) === sessionId(current)) return next
      current = next
    }
    return current
  }

  async function renewSession(record, signal, rejectedPanelToken = "", rejectCached = false) {
    const current = latest(record)
    if (current !== record && !rejectCached &&
      (!rejectedPanelToken || panelTokenOf(current) !== rejectedPanelToken)) {
      const merged = mergedOf(current)
      return { panelToken: merged.panelToken, refreshToken: refreshOf(current), expires: merged.expires }
    }
    const id = sessionId(current)
    if (pending.has(id)) return pending.get(id)
    const task = (async () => {
      const refreshToken = refreshOf(current)
      if (!panelTokenOf(current) && refreshToken) {
        const session = tokenSession(await renew(refreshToken, signal), refreshToken)
        remember(replacements, id, session)
        rememberRenewal(current, session)
        return session
      }
      if (!refreshToken) throw expired("网页会话已过期且没有刷新令牌，请重新登录")
      let session
      try {
        session = tokenSession(await renew(refreshToken, signal), refreshToken)
        if (session.refreshToken) rememberRenewal(current, session)
      } catch (error) {
        if (rejectedRefresh(error)) throw expired(error?.message || "北洛API 刷新令牌已失效，请重新登录")
        throw new Error(`北洛API 网页令牌续期暂时失败，登录信息已保留：${error?.message ?? error}`)
      }
      if (session.refreshToken) {
        remember(replacements, id, session)
        rememberRenewal(current, session)
      }
      return session
    })()
    pending.set(id, task)
    try {
      return await task
    } finally {
      if (pending.get(id) === task) pending.delete(id)
    }
  }

  async function saveSession(record, patch) {
    if (typeof authClient?.set !== "function") return
    const save = stored => authClient.set({
      path: { id: provider },
      body: buildSavedSession(latest(stored ?? record), patch),
    })
    if (typeof authClient.lock === "function") {
      let locked = false
      await authClient.lock({ path: { id: provider } }, async current => {
        locked = true
        await save(current)
      })
      if (locked) return
    }
    let stored
    if (typeof authClient.get === "function") {
      const response = await authClient.get({ path: { id: provider } }).catch(() => null)
      stored = response?.data && typeof response.data === "object" ? response.data : response
    }
    await save(stored && typeof stored === "object" && Object.keys(stored).length ? stored : record)
  }

  async function withSession(record, run, signal) {
    const current = latest(record)
    const merged = mergedOf(current)
    let active = current
    if (panelTokenOf(current) && refreshOf(current) && Number.isFinite(Number(merged.expires)) && Number(merged.expires) < Date.now() + 120_000) {
      const session = await renewSession(current, signal)
      await saveSession(current, session)
      active = latest(current)
    }
    for (let attempt = 0; ; attempt++) {
      try {
        return await run(panelTokenOf(active), active)
      } catch (error) {
        if (error?.status !== 401 || signal?.aborted || attempt >= 2) throw error
        const session = await renewSession(active, signal, panelTokenOf(active))
        await saveSession(active, session)
        active = latest(active)
      }
    }
  }

  async function refresh(stored) {
    const current = latest(stored)
    if (!refreshOf(current)) return undefined
    const session = await renewSession(current)
    const key = inferenceKeyOf(current)
    const nested = current?.[NESTED_KEY] && typeof current[NESTED_KEY] === "object" ? current[NESTED_KEY] : {}
    const merged = mergedOf(current)
    const patch = {
      ...current,
      access: key,
      key,
      refresh: session.refreshToken,
      expires: session.expires,
      panelToken: session.panelToken,
      accountId: current.accountId ?? merged.email,
      email: current.email ?? merged.email,
      userId: current.userId ?? merged.userId,
      [NESTED_KEY]: {
        ...nested,
        panelToken: session.panelToken,
        refreshToken: session.refreshToken,
        expires: session.expires,
      },
    }
    delete patch[PWD_FIELD]
    delete patch[NESTED_KEY][PWD_FIELD]
    delete patch[NESTED_KEY].accessToken
    delete patch[NESTED_KEY].refresh
    if (current.type === "api") {
      delete patch.access
      delete patch.refresh
      delete patch.panelToken
      delete patch.expires
    }
    return patch
  }

  return { latest, withSession, renewSession, saveSession, refresh }
}

export function sessionFromTokens(accessToken, refreshToken = "", expiresAt) {
  let access = String(accessToken ?? "").trim()
  let refresh = String(refreshToken ?? "").trim()
  let expires = Number(expiresAt ?? 0)
  if (access.startsWith("{")) {
    const parsed = parseSession(access, refresh)
    access = parsed.access_token
    refresh = parsed.refresh_token
    expires = parsed.expires_at
  } else if (!access && refresh) {
    if (refresh.length > 16384 || /\s/.test(refresh)) throw new Error("请提供有效的网页 refresh_token")
    return { access_token: "", refresh_token: refresh, expires_at: 0 }
  } else {
    const parsed = parseSession(access, refresh)
    access = parsed.access_token
    refresh = parsed.refresh_token
    expires = parsed.expires_at
  }
  return { access_token: access, refresh_token: refresh, expires_at: expires }
}

export function panelSession(value, fallbackRefresh = "") {
  const session = tokenSession({ access_token: value?.access_token ?? value?.accessToken ?? value?.panelToken, refresh_token: value?.refresh_token ?? value?.refreshToken, expires_in: value?.expires_in, expires_at: value?.expires_at }, fallbackRefresh)
  return { access_token: session.panelToken, refresh_token: session.refreshToken, expires_at: session.expires }
}
