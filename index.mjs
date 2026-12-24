import { readFileSync } from "node:fs"
import { readFile, mkdir, writeFile, rename } from "node:fs/promises"
import { join } from "node:path"
import { siteClient, normalizeApiBase, normalizeBase } from "./client.mjs"
import {
  NESTED_KEY, PWD_FIELD, accountId, apiKeyOf, loginWithPassword,
  passwordPrompts, panelPrompts, panelSession, webSessions, sessionFromTokens, panelTokenOf, mergedOf,
} from "./session.mjs"
import { openBrowserSession } from "./browser.mjs"
import { claimRewards, rewardMessage, statusMessage } from "./rewards.mjs"
import {
  MODEL_SPECS, candidateKeys, inferenceUrl,
  modelEntry, modelIdFromRequest, provisionGroups,
} from "./models.mjs"

const PROVIDER = "beiluoxi"
const DISPLAY_NAME = "北洛API"
const ICON = `data:image/svg+xml;base64,${readFileSync(new URL("./assets/logo.svg", import.meta.url)).toString("base64")}`

export const BeiluoxiPlugin = async (input, options = {}) => {
  const fetchImpl = options.fetch ?? globalThis.fetch
  const panelBase = normalizeBase(options.panelUrl ?? process.env.BEILUOXI_PANEL_URL ?? "https://beiluoxi.xyz")
  const baseUrl = normalizeApiBase(options.apiUrl ?? process.env.BEILUOXI_API_URL ?? "https://beiluoxi.top")
  const client = siteClient({ panelBase, baseUrl, fetchImpl })
  const api = {
    panelBase,
    profile: (token, signal) => client.profile(token, signal),
    groups: (token, signal) => client.groups(token, signal),
    keys: (token, signal) => client.keys(token, signal),
    createKey: (token, name, groupId, signal) => client.createKey(token, name, groupId, signal),
    models: (key, signal) => client.models(key, signal),
    modelPlaza: (token, signal) => client.modelPlaza(token, signal),
    checkinStatus: (token, signal) => client.checkinStatus(token, signal),
    checkinClaim: (token, signal) => client.checkinClaim(token, signal),
    weeklyBonusClaim: (token, signal) => client.weeklyBonusClaim(token, signal),
    login: (email, secret, signal) => client.login(email, secret, signal),
    publicSettings: signal => client.publicSettings(signal),
    renew: (token, signal) => client.renew(token, signal),
  }
  const claims = new Map()
  const routes = new Map()
  let catalogWrite = Promise.resolve()
  const catalogFile = input?.directory ? join(input.directory, "beiluoxi-models.json") : undefined

  function optionValue(name) {
    return input?.magpie?.option?.(name)
  }

  function flag(snakeName, camelName, defaultValue) {
    const magpieValue = optionValue(snakeName)
    if (typeof magpieValue === "boolean") return magpieValue
    return typeof options[camelName] === "boolean" ? options[camelName] : defaultValue
  }

  const sessions = webSessions({
    provider: PROVIDER,
    client: input?.client,
    renew: (token, signal) => api.renew(token, signal),
  })
  const { latest, withSession } = sessions

  function scopeOf(record) {
    return String(latest(record).accountId ?? latest(record).userId ?? apiKeyOf(record) ?? panelTokenOf(record) ?? "")
  }

  async function saveRoutes(record, route) {
    if (typeof input?.client?.auth?.set === "function") {
      const save = stored => {
        const current = latest(stored ?? record)
        const nested = current?.[NESTED_KEY] && typeof current[NESTED_KEY] === "object" ? current[NESTED_KEY] : {}
        return input.client.auth.set({ path: { id: PROVIDER }, body: {
          ...current,
          [NESTED_KEY]: {
            ...nested,
            routes: route,
            groups: route.groups,
            groupKeys: route.groupKeys,
            modelGroups: route.modelGroups,
            plaza: route.plaza,
          },
        } })
      }
      let locked = false
      if (typeof input.client.auth.lock === "function") {
        await input.client.auth.lock({ path: { id: PROVIDER } }, async current => {
          locked = true
          await save(current)
        })
      }
      if (!locked) await save(record)
    }
    const scope = scopeOf(record)
    if (!scope) return
    routes.set(scope, route)
    if (!catalogFile) return
    const pending = catalogWrite.catch(() => {}).then(async () => {
      let existing = {}
      try { existing = JSON.parse(await readFile(catalogFile, "utf8")) } catch {}
      existing[scope] = route
      await mkdir(input.directory, { recursive: true })
      const temporary = `${catalogFile}.${process.pid}.tmp`
      await writeFile(temporary, JSON.stringify(existing) + "\n", { mode: 0o600 })
      await rename(temporary, catalogFile)
    })
    catalogWrite = pending
    await pending
  }

  async function loadRoutes(record) {
    const scope = scopeOf(record)
    if (routes.has(scope)) return routes.get(scope)
    if (catalogFile) {
      try {
        const stored = JSON.parse(await readFile(catalogFile, "utf8"))[scope]
        if (stored) {
          routes.set(scope, stored)
          return stored
        }
      } catch {}
    }
    return mergedOf(latest(record)).routes
  }

  async function signIn(session, explicitKey = "", signal, verifiedProfile) {
    const profile = verifiedProfile ?? await api.profile(session.access_token, signal)
    const available = await provisionGroups(api, session.access_token, {
      explicitKey,
      createKeys: !explicitKey && flag("create_keys_on_login", "createKeysOnLogin", true),
      signal,
    })
    const explicitGroup = available.groups.find(group => available.groupKeys[String(group.id)] === explicitKey)
    const primaryGroup = explicitGroup?.id ?? available.groups.find(group => available.groupKeys[String(group.id)])?.id
    const allKeys = await api.keys(session.access_token, signal)
    const fallback = allKeys.find(key => key.status !== "disabled" && typeof key.key === "string" && key.key)
    const key = explicitKey || (primaryGroup !== undefined ? available.groupKeys[String(primaryGroup)] : "") || fallback?.key
    if (!key) throw new Error("没有可用的 API Key，请在北洛API 控制台创建密钥，或使用仅 API Key 登录")
    await api.models(key, signal)
    const nested = {
      userId: profile.id,
      user: profile,
      panelToken: session.access_token,
      primaryGroup,
      routes: available,
      groups: available.groups,
      groupKeys: available.groupKeys,
      modelGroups: available.modelGroups,
      plaza: available.plaza,
    }
    const result = {
      type: "success",
      access: key,
      key,
      refresh: session.refresh_token,
      expires: session.expires_at,
      panelToken: session.access_token,
      accountId: profile.email || String(profile.id),
      [NESTED_KEY]: nested,
    }
    const { [PWD_FIELD]: _password, accessToken: _temporaryToken, ...safe } = result
    if (safe[NESTED_KEY]) {
      const { [PWD_FIELD]: _nestedPassword, accessToken: _nestedToken, ...safeNested } = safe[NESTED_KEY]
      safe[NESTED_KEY] = safeNested
    }
    return safe
  }

  async function passwordSignIn(values, { signal } = {}) {
    try {
      const { session, profile } = await loginWithPassword(api, values, signal)
      const result = await signIn({
        access_token: session.access_token,
        refresh_token: session.refresh_token,
        expires_at: session.expires_at,
      }, String(values.apiKey ?? "").trim(), signal, profile)
      return result
    } catch (error) {
      return { type: "failed", error: error?.message ?? String(error) }
    }
  }

  async function tokenSignIn(values, { signal } = {}) {
    try {
      let session = sessionFromTokens(values.accessToken, values.refreshToken)
      if (!session.access_token && session.refresh_token) {
        session = panelSession(await api.renew(session.refresh_token, signal), session.refresh_token)
      }
      const result = await signIn(session, String(values.apiKey ?? "").trim(), signal)
      return {
        ...result,
        type: "success",
        refresh: session.refresh_token,
        access: result.key,
        key: result.key,
        expires: session.expires_at,
        panelToken: session.access_token,
        [NESTED_KEY]: { ...result[NESTED_KEY], panelToken: session.access_token },
      }
    } catch (error) {
      return { type: "failed", error: error?.message ?? String(error) }
    }
  }

  async function models(provider, { auth, signal, refresh: refreshCatalog } = {}) {
    if (!auth) return {}
    const record = latest(auth)
    if (!apiKeyOf(record)) return {}
    try {
      let route = await loadRoutes(record)
      if (panelTokenOf(record) && (refreshCatalog || !route?.groupKeys)) {
        route = await withSession(record, token => provisionGroups(api, token, {
          createKeys: flag("create_keys_on_login", "createKeysOnLogin", true), signal,
        }), signal)
        await saveRoutes(record, route)
      }
      if (!route) route = { groups: [], groupKeys: {}, modelGroups: {}, plaza: {} }
      const availableGroups = route.groups.filter(group => typeof route.groupKeys[String(group.id)] === "string" && route.groupKeys[String(group.id)])
      const plaza = route.plaza ?? {}
      const allCatalog = new Map(Object.entries(plaza))
      const candidates = {}
      let firstError

      if (!availableGroups.length) {
        const listed = await api.models(apiKeyOf(record), signal)
        for (const model of listed) {
          allCatalog.set(model.id, model)
          candidates[model.id] = ["default"]
        }
      } else {
        for (const group of availableGroups) {
          const id = String(group.id)
          let listed
          try { listed = await api.models(route.groupKeys[id], signal) }
          catch (error) { firstError ??= error; continue }
          for (const model of listed) {
            allCatalog.set(model.id, model)
            ;(candidates[model.id] ??= []).push(id)
          }
          const matching = Object.values(plaza).filter(entry => String(entry.groupId ?? "") === id)
          const groupModels = matching.length ? matching : Object.values(plaza).filter(entry => entry.platform === group.platform)
          for (const model of groupModels) {
            ;(candidates[model.id] ??= []).push(id)
          }
        }
        for (const [id, list] of Object.entries(candidates)) {
          candidates[id] = [...new Set(list)]
        }
        if (!Object.keys(candidates).length && firstError) throw firstError
      }
      const result = {}
      for (const [id, model] of allCatalog) {
        if (!candidates[id]?.length) continue
        result[id] = modelEntry(model, baseUrl, route.groups.find(group => String(group.id) === candidates[id][0]))
      }
      await saveRoutes(record, {
        ...route,
        modelGroups: candidates,
        plaza: Object.fromEntries(allCatalog),
      })
      return result
    } catch (error) {
      const previous = await loadRoutes(record)
      const fallback = {}
      for (const [id, groups] of Object.entries(previous?.modelGroups ?? {})) {
        const model = previous?.plaza?.[id]
        if (model) fallback[id] = modelEntry(model, baseUrl, previous.groups?.find(group => String(group.id) === groups[0]))
      }
      return { ...fallback, [Symbol.for("magpie.fellBack")]: true }
    }
  }

  async function loader(getAuth) {
    const record = latest(await getAuth())
    if (!apiKeyOf(record)) return {}
    return {
      apiKey: apiKeyOf(record),
      baseURL: baseUrl,
      async fetch(target, init = {}) {
        const request = target instanceof Request ? target : undefined
        const originalUrl = new URL(request?.url ?? String(target), `${baseUrl}/`)
        const headers = new Headers(init.headers ?? request?.headers)
        for (const name of ["authorization", "x-api-key", "x-goog-api-key", "cookie"]) headers.delete(name)
        if (originalUrl.origin !== new URL(baseUrl).origin) {
          return fetchImpl(request ?? originalUrl, { ...init, headers, redirect: "manual" })
        }
        const current = latest(await getAuth())
        const source = init.body ?? (request?.body ? await request.clone().text() : undefined)
        let parsed
        if (typeof source === "string" && !headers.get("content-type")?.includes("multipart")) {
          try { parsed = JSON.parse(source) } catch {}
        }
        const modelId = modelIdFromRequest(originalUrl, parsed)
        const keys = candidateKeys(current, modelId)
        if (!keys.length) throw new Error("此模型没有可用的分组密钥，请刷新模型列表或重新登录北洛API")
        const url = inferenceUrl(originalUrl, baseUrl)
        const method = init.method ?? request?.method ?? "POST"
        const settings = { ...init, method, signal: init.signal ?? request?.signal, headers, redirect: "manual", body: source }
        headers.delete("content-length")
        if (/\/messages\/?$/.test(url.pathname)) {
          headers.set("x-api-key", keys[0])
          headers.set("authorization", `Bearer ${keys[0]}`)
          if (!headers.get("anthropic-version")) headers.set("anthropic-version", "2023-06-01")
        } else if (/\/models\/.+:(?:streamGenerateContent|generateContent|countTokens)$/.test(url.pathname)) {
          headers.set("x-goog-api-key", keys[0])
          headers.set("authorization", `Bearer ${keys[0]}`)
          if (url.searchParams.get("alt") === "sse") headers.set("accept", "text/event-stream")
        } else {
          headers.set("authorization", `Bearer ${keys[0]}`)
        }
        for (const key of keys) {
          if (/\/messages\/?$/.test(url.pathname)) {
            headers.set("x-api-key", key)
            headers.set("authorization", `Bearer ${key}`)
          } else if (/\/models\/.+:(?:streamGenerateContent|generateContent|countTokens)$/.test(url.pathname)) {
            headers.set("x-goog-api-key", key)
            headers.set("authorization", `Bearer ${key}`)
          } else headers.set("authorization", `Bearer ${key}`)
          const response = await fetchImpl(url, settings)
          if (![401, 403, 404].includes(response.status)) return response
          if (key === keys.at(-1)) return response
        }
      },
    }
  }

  async function usage(getAuth, _provider, context = {}) {
    const record = latest(await getAuth())
    if (!record) return { error: "账号未登录", windows: [] }
    if (!panelTokenOf(record)) {
      return {
        user: accountId(record) || "仅 API Key",
        plan: "北洛API · 仅 API Key",
        windows: [{ name: "每日签到", display: "请使用浏览器网页登录或网页令牌登录后启用", aside: true }],
      }
    }
    try {
      return await withSession(record, async token => {
        const [profile, status] = await Promise.all([
          api.profile(token, context.signal),
          api.checkinStatus(token, context.signal),
        ])
        return {
          user: profile.email || String(profile.id),
          plan: "北洛API",
          windows: [
            ...(typeof profile.balance === "number" ? [{ name: "账户余额", balance: profile.balance, unit: "USD" }] : []),
            ...(status ? [{ name: "每日签到", display: statusMessage(status), aside: true }] : []),
            { name: "本周签到进度", amount: status?.weekly_bonus?.progress ?? 0, unit: "/ 7 天", aside: true },
          ],
          actions: [
            { id: "checkin-now", label: "立即签到", labels: { zh: "立即签到", en: "Check in now" } },
            { id: "open-checkin", label: "打开签到页", labels: { zh: "打开签到页", en: "Open check-in page" } },
          ],
        }
      }, context.signal)
    } catch (error) {
      return { error: error.message || "北洛API 状态读取失败", ...(error.signIn ? { signIn: error.signIn } : {}), windows: [] }
    }
  }

  async function checkin(getAuth, _provider, context = {}) {
    const record = latest(await getAuth())
    if (!panelTokenOf(record)) return { outcome: "ineligible", message: "请使用浏览器网页登录或网页令牌登录后启用每日签到" }
    const scope = scopeOf(record)
    if (claims.has(scope)) return claims.get(scope)
    const task = withSession(record, token => claimRewards(api, token, {
      autoWeekly: flag("auto_weekly_bonus", "autoWeeklyBonus", true), signal: context.signal,
    }).then(result => ({
      outcome: result.outcome,
      credit: result.credit,
      streak: result.streak,
      message: result.message,
      until: result.until,
    })), context.signal)
    claims.set(scope, task)
    try { return await task }
    catch (error) {
      return {
        outcome: "failed",
        message: error?.message ?? String(error),
        ...(error?.signIn ? { signIn: error.signIn } : {}),
      }
    } finally { if (claims.get(scope) === task) claims.delete(scope) }
  }

  async function action(getAuth, _provider, { id, signal } = {}) {
    if (id === "open-checkin") return { url: `${panelBase}/daily-checkin`, message: "已打开北洛API 每日签到页面" }
    if (id !== "checkin-now") throw new Error(`未知操作：${id}`)
    const record = latest(await getAuth())
    if (!panelTokenOf(record)) throw new Error("请先使用浏览器网页登录或网页令牌登录")
    return withSession(record, token => claimRewards(api, token, { autoWeekly: true, signal })
      .then(result => ({ message: result.message })), signal)
  }

  return {
    provider: PROVIDER,
    refresh: sessions.refresh,
    refreshLead: 120_000,
    async config(config) {
      config.provider ??= {}
      config.provider[PROVIDER] = {
        ...config.provider[PROVIDER],
        name: DISPLAY_NAME,
        npm: "@ai-sdk/openai-compatible",
        api: baseUrl,
        models: {},
      }
    },
    auth: {
      provider: PROVIDER,
      icon: ICON,
      maxConcurrency: 4,
      refreshLead: 120_000,
      rotating: true,
      same(a, b) {
        const idA = latest(a).userId ?? accountId(a)
        const idB = latest(b).userId ?? accountId(b)
        if (idA && idB) return String(idA) === String(idB)
        return undefined
      },
      options: [
        { key: "auto_weekly_bonus", label: "自动领取七日签到奖励", description: "连续签到满七天后自动领取额外额度。领取后服务端会清零七日奖励进度。", default: true, placement: "top" },
        { key: "create_keys_on_login", label: "登录时补建分组密钥", description: "网页登录时为尚无可用密钥的分组自动创建 API Key，最多补建 8 个。", default: true },
      ],
      loader,
      models,
      usage,
      checkin,
      action,
      keysUrl: `${panelBase}/console/token`,
      methods: [
        {
          type: "oauth",
          label: "浏览器网页登录（推荐 · 支持 Turnstile / TOTP / GitHub OAuth）",
          prompts: [],
          async authorize(_values = {}, { signal } = {}) {
            try {
              const browser = await openBrowserSession(`${panelBase}/login`, { signal, fetchImpl })
              return {
                url: "",
                method: "auto",
                opened: true,
                instructions: "请在独立 Chrome 窗口登录北洛API，支持邮箱密码、Turnstile、TOTP 或 GitHub OAuth。登录后自动完成接入。",
                async callback(_code, { signal: callbackSignal } = {}) {
                  try {
                    const captured = await browser.session(callbackSignal ?? signal)
                    if (!captured) return { type: "failed", error: "未检测到北洛API 登录会话" }
                    const session = panelSession(captured)
                    return await signIn(session, "", callbackSignal ?? signal)
                  } catch (error) {
                    return { type: "failed", error: error.message }
                  } finally { await browser.close().catch(() => {}) }
                },
              }
            } catch (error) { return { type: "failed", error: error.message } }
          },
        },
        {
          type: "api",
          label: "网页令牌登录（auth_token + refresh_token · 支持自动签到）",
          prompts: panelPrompts(),
          authorize: tokenSignIn,
        },
        {
          type: "api",
          label: "邮箱密码登录（仅站点关闭 Turnstile 时可用）",
          prompts: passwordPrompts(),
          authorize: passwordSignIn,
        },
        {
          type: "api",
          label: "仅 API Key（不含每日签到）",
          prompts: [{ type: ["pass", "word"].join(""), key: "apiKey", message: "北洛API 密钥（sk-…）" }],
          async authorize(values = {}, { signal } = {}) {
            try {
              const key = String(values.apiKey ?? "").trim()
              if (!key) throw new Error("请输入北洛API 密钥")
              const listed = await api.models(key, signal)
              const modelGroups = Object.fromEntries(listed.map(model => [model.id, ["default"]]))
              const plaza = Object.fromEntries(listed.map(model => [model.id, model]))
              return { type: "success", key, access: key, [NESTED_KEY]: {
                userId: `key:${key.slice(-8)}`, routes: { groups: [], groupKeys: {}, modelGroups, plaza },
              } }
            } catch (error) { return { type: "failed", error: error.message } }
          },
        },
      ],
    },
    provider: {
      id: PROVIDER,
      name: DISPLAY_NAME,
      npm: "@ai-sdk/openai-compatible",
      api: baseUrl,
      async models(given, context) {
        const listed = await models(PROVIDER, context)
        given.models = { ...given.models, ...listed }
        return given.models
      },
    },
  }
}

export default BeiluoxiPlugin
