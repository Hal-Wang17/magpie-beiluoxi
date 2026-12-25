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
  MODEL_SPECS, candidateKeys, inferenceUrl, isLegacyRouteModel,
  modelEntry, modelIdFromRequest, provisionGroups,
} from "./models.mjs"
import {
  findCurrentKey, groupId, keyGroupId, keyId, keyTail, selectGroupKeys,
  keyIsActive,
} from "./routing.mjs"
import { checkSelection, manageKeys, routeCard } from "./route-card.mjs"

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
    updateKeyGroup: (token, keyId, groupId, signal) => client.updateKeyGroup(token, keyId, groupId, signal),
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
  const routeQueues = new Map()
  const routeSelections = new Map()
  let catalogWrite = Promise.resolve()
  const catalogFile = input?.directory ? join(input.directory, "beiluoxi-models.json") : undefined

  function optionValue(name) {
    if (typeof input?.magpie?.option !== "function") return undefined
    const value = input.magpie.option(PROVIDER, name)
    return value === undefined && input.magpie.option.length < 2 ? input.magpie.option(name) : value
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
    const accountApi = input?.magpie?.account
    const account = typeof accountApi === "function" ? accountApi(PROVIDER) : undefined
    if (account !== undefined && account !== null && String(account)) return String(account)
    const current = mergedOf(latest(record))
    return String(current.accountId ?? current.userId ?? current.key ?? current.access ?? current.panelToken ?? "")
  }

  async function persist(record, change = {}) {
    const scope = scopeOf(record)
    if (change.route) routes.set(scope, change.route)
    if (typeof input?.client?.auth?.set === "function") {
      const save = stored => {
        const current = latest(stored ?? record)
        const nested = current?.[NESTED_KEY] && typeof current[NESTED_KEY] === "object" ? current[NESTED_KEY] : {}
        const route = change.route ?? routes.get(scope) ?? mergedOf(current).routes ?? {}
        return input.client.auth.set({ path: { id: PROVIDER }, body: {
          ...current,
          ...(change.key ? { access: change.key, key: change.key } : {}),
          [NESTED_KEY]: {
            ...nested,
            primaryGroup: route.primaryGroup,
            ...(mergedOf(current).keyId !== undefined ? { keyId: mergedOf(current).keyId } : {}),
            ...(change.key ? { key: change.key } : {}),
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
    if (!scope || !change.route) return
    if (!catalogFile) return
    const pending = catalogWrite.catch(() => {}).then(async () => {
      let existing = {}
      try { existing = JSON.parse(await readFile(catalogFile, "utf8")) } catch {}
      existing[scope] = routes.get(scope)
      await mkdir(input.directory, { recursive: true })
      const temporary = `${catalogFile}.${process.pid}.tmp`
      await writeFile(temporary, JSON.stringify(existing) + "\n", { mode: 0o600 })
      await rename(temporary, catalogFile)
    })
    catalogWrite = pending
    await pending
  }

  function serializeRoutes(scope, task) {
    const previous = routeQueues.get(scope) ?? Promise.resolve()
    const running = previous.catch(() => {}).then(task)
    routeQueues.set(scope, running)
    return running.finally(() => {
      if (routeQueues.get(scope) === running) routeQueues.delete(scope)
    })
  }

  async function loadRoutes(record) {
    const scope = scopeOf(record)
    if (routes.has(scope)) return routes.get(scope)
    const stored = mergedOf(latest(record)).routes
    if (stored) {
      routes.set(scope, stored)
      return stored
    }
    if (catalogFile) {
      try {
        const stored = JSON.parse(await readFile(catalogFile, "utf8"))[scope]
        if (stored) {
          routes.set(scope, stored)
          return stored
        }
      } catch {}
    }
    return undefined
  }

  async function modelDirectory(record, route, signal) {
    const primaryId = String(route.primaryGroup ?? "")
    const availableGroups = route.groups.filter(group => typeof route.groupKeys[String(group.id)] === "string" && route.groupKeys[String(group.id)])
      .sort((a, b) => Number(String(groupId(b)) === primaryId) - Number(String(groupId(a)) === primaryId))
    const allCatalog = new Map(Object.entries(route.plaza ?? {}))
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
        const matching = Object.values(route.plaza ?? {}).filter(entry => String(entry.groupId ?? "") === id)
        const groupModels = matching.length ? matching : Object.values(route.plaza ?? {}).filter(entry => entry.platform === group.platform)
        for (const model of groupModels) (candidates[model.id] ??= []).push(id)
      }
      for (const [id, list] of Object.entries(candidates)) candidates[id] = [...new Set(list)]
      if (!Object.keys(candidates).length && firstError) throw firstError
    }
    const result = {}
    for (const [id, model] of allCatalog) {
      if (!candidates[id]?.length) continue
      result[id] = modelEntry(model, baseUrl, route.groups.find(group => String(group.id) === candidates[id][0]))
    }
    return {
      models: result,
      route: { ...route, modelGroups: candidates, plaza: Object.fromEntries(allCatalog) },
    }
  }

  async function groupSnapshot(record, signal, preferredKeyId) {
    return withSession(record, async (token, current) => {
      const [groups, keys, rates] = await Promise.all([
        api.groups(token, signal),
        api.keys(token, signal),
        client.panel("/groups/rates", { token, signal, timeout: 3000 }).catch(() => ({})),
      ])
      if (!apiKeyOf(current)) return { groups, keys, activeKey: null, sourceId: "", currentKey: "", keyId: "" }
      const activeKey = findCurrentKey(keys, apiKeyOf(current), preferredKeyId ?? mergedOf(current).keyId)
      const sourceId = keyGroupId(activeKey)
      if (!groups.some(group => groupId(group) === sourceId)) throw new Error("当前密钥的分组已不可用，请先在北洛网页检查")
      const activeKeyId = keyId(activeKey)
      if (activeKeyId === "") throw new Error("当前密钥缺少面板 ID，请重新登录后重试")
      return { groups, keys, rates, activeKey, sourceId, currentKey: apiKeyOf(current), keyId: activeKeyId }
    }, signal)
  }

  function pickerFor(scope, record) {
    const picker = routeSelections.get(scope)
    if (picker?.switching) return picker
    if (picker && (picker.expiresAt <= Date.now() || picker.currentKey !== apiKeyOf(record))) {
      routeSelections.delete(scope)
      return
    }
    return picker
  }

  function openPage(scope, record, page, offset = null) {
    routeSelections.set(scope, { currentKey: apiKeyOf(record), page, offset, expiresAt: Date.now() + 5 * 60_000 })
  }

  async function routeAction(getAuth, record, id, signal) {
    const scope = scopeOf(record)
    const picker = pickerFor(scope, record)
    if (picker?.switching) throw new Error("正在切换线路，请勿重复操作")
    if (id === "route-back") {
      routeSelections.delete(scope)
      return { message: "已返回账号卡片" }
    }
    if (id === "route-open") {
      openPage(scope, record, 0)
      return { message: "请选择目标线路" }
    }
    if (!picker?.prefix) throw new Error("线路选择已失效，请刷新账号卡片后重新选择")
    if (id === `${picker.prefix}-list` && picker.offset !== null) {
      openPage(scope, record, picker.page)
      return { message: `已返回第 ${picker.page + 1} 页` }
    }
    const offset = picker.ranges.find(start => id === `${picker.prefix}-range-${start}`)
    if (offset !== undefined) {
      openPage(scope, record, picker.page, offset)
      return { message: "请选择目标线路" }
    }
    if (id === `${picker.prefix}-next` && picker.next !== null) {
      openPage(scope, record, picker.next)
      return { message: `第 ${picker.next + 1} 页` }
    }
    const target = picker.visible.find((_, slot) => id === `${picker.prefix}-${slot}`)
    if (!target) throw new Error("线路选择已失效，请刷新账号卡片后重新选择")
    picker.switching = true
    try {
      return await serializeRoutes(scope, async () => {
        const current = latest(await getAuth())
        if (scopeOf(current) !== scope || picker.currentKey !== apiKeyOf(current) || picker.expiresAt <= Date.now()) {
          throw new Error("线路选择已失效，请刷新账号卡片后重新选择")
        }
        const snapshot = await groupSnapshot(current, signal, picker.keyId)
        checkSelection(snapshot, picker, target)
        const updated = await withSession(current, async (token, active) => {
          if (scopeOf(active) !== scope || apiKeyOf(active) !== picker.currentKey) {
            throw new Error("账号或当前 API Key 已变化，请重新选择目标分组")
          }
          await api.updateKeyGroup(token, snapshot.keyId, target.id, signal)
          return active
        }, signal)
        const saved = await withSession(updated, async (token, active) => {
          if (scopeOf(active) !== scope || apiKeyOf(active) !== picker.currentKey) {
            throw new Error("密钥已修改，但账号或当前 API Key 已变化，请重新读取线路")
          }
          const [groups, keys] = await Promise.all([api.groups(token, signal), api.keys(token, signal)])
          const moved = findCurrentKey(keys, snapshot.currentKey, snapshot.keyId, target.id)
          if (!groups.some(group => groupId(group) === target.id)) throw new Error("密钥已修改，但目标线路已不可用，请重新查看用量")
          if (keyGroupId(moved) !== target.id) throw new Error("服务端未确认密钥已切换到目标分组，请刷新用量核对")
          const base = await loadRoutes(active) ?? { groups: [], groupKeys: {}, modelGroups: {}, plaza: {} }
          const route = { ...base, groups, groupKeys: selectGroupKeys(base.groupKeys, snapshot.currentKey, snapshot.sourceId, target.id), primaryGroup: target.id }
          await persist(active, { route })
          return route
        }, signal)
        let refreshError
        try {
          const currentRecord = latest(await getAuth())
          if (scopeOf(currentRecord) !== scope || apiKeyOf(currentRecord) !== picker.currentKey) {
            throw new Error("账号或当前 API Key 已变化，线路已保存，请重新读取模型目录")
          }
          const directory = await modelDirectory(currentRecord, saved, signal)
          await persist(currentRecord, { route: directory.route })
        } catch (error) { refreshError = error }
        routeSelections.delete(scope)
        return { message: `已将密钥尾号 ${keyTail(snapshot.currentKey)} 切换到「${target.name}」${refreshError ? "。线路已保存，请稍后刷新模型目录" : "，模型路由已更新"}。` }
      })
    } finally {
      picker.switching = false
    }
  }

  async function signIn(session, explicitKey = "", signal, verifiedProfile) {
    const profile = verifiedProfile ?? await api.profile(session.access_token, signal)
    const available = await provisionGroups(api, session.access_token, {
      explicitKey,
      createKeys: !explicitKey && flag("create_keys_on_login", "createKeysOnLogin", true),
      signal,
    })
    const explicitGroup = available.groups.find(group => available.groupKeys[String(group.id)] === explicitKey)
    const primaryGroup = explicitGroup?.id ?? available.groups.find(group =>
      String(group.id) === String(available.primaryGroup) && available.groupKeys[String(group.id)]
    )?.id ?? available.groups.find(group => available.groupKeys[String(group.id)])?.id
    const allKeys = await api.keys(session.access_token, signal)
    const fallback = allKeys.find(key => keyIsActive(key) && typeof key.key === "string" && key.key)
    const key = explicitKey || (primaryGroup !== undefined ? available.groupKeys[String(primaryGroup)] : "") || fallback?.key
    if (!key) throw new Error("没有可用的 API Key，请在北洛API 控制台创建密钥，或使用仅 API Key 登录")
    const selectedKey = explicitKey
      ? findCurrentKey(allKeys, explicitKey)
      : available.keyRecords[String(primaryGroup)]
    const selectedId = selectedKey === undefined ? "" : keyId(selectedKey)
    if (explicitKey && selectedId === "") {
      throw new Error("无法确认指定 API Key 的面板 ID，请确认密钥属于当前账号后重试")
    }
    await api.models(key, signal)
    const nested = {
      userId: profile.id,
      ...(selectedId !== "" ? { keyId: selectedId } : {}),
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
      keyId: selectedId,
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
      return await serializeRoutes(scopeOf(record), async () => {
        const current = latest(auth)
        let route = await loadRoutes(current)
        if (panelTokenOf(current) && (refreshCatalog || !route?.groupKeys)) {
          route = await withSession(current, token => provisionGroups(api, token, {
            explicitKey: apiKeyOf(current),
            createKeys: flag("create_keys_on_login", "createKeysOnLogin", true), signal,
          }), signal)
          const primaryGroup = route.groups.find(group => route.groupKeys[String(group.id)] === apiKeyOf(current))?.id
          route = { ...route, primaryGroup }
          await persist(current, { route })
        }
        if (!route) route = { groups: [], groupKeys: {}, modelGroups: {}, plaza: {} }
        const directory = await modelDirectory(current, route, signal)
        await persist(current, { route: directory.route })
        return directory.models
      })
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
        if (source && !headers.get("content-type")?.includes("multipart")) {
          const text = ArrayBuffer.isView(source) || source instanceof ArrayBuffer
            ? new TextDecoder().decode(source) : source
          if (typeof text === "string") {
            try { parsed = JSON.parse(text) } catch {}
          }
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

  function checkinProgress(status) {
    const value = status?.weekly_bonus?.progress
    if (typeof value !== "number" && !(typeof value === "string" && value.trim())) return
    const days = Number(value)
    if (!Number.isInteger(days) || days < 0 || days > 7) return
    return { name: "七日签到", used: days * 100 / 7, amount: days, limit: 7, unit: "天", aside: true }
  }

  function accountWindows(profile, status, picking) {
    const wallet = typeof profile.balance === "number" ? { name: "账户余额", balance: profile.balance, unit: "USD" } : undefined
    const daily = { name: "每日签到", display: status ? statusMessage(status) : "暂时无法读取签到状态", aside: true }
    const weekly = checkinProgress(status)
    if (!picking) return [wallet, daily, weekly].filter(Boolean)

    // Keep the wallet for routing and the weekly meter for tray actions.
    // Magpie skips history for family windows. Separate families keep both
    // meters on one row above the routes without a chart below them.
    if (!wallet && !weekly) return []
    if (wallet) wallet.family = wallet.name
    if (weekly) weekly.family = weekly.name
    return [wallet ?? daily, weekly ?? daily]
  }

  function accountCard(record, result) {
    const scope = scopeOf(record)
    const picker = pickerFor(scope, record)
    if (result.error) {
      return {
        windows: [{ name: "分组线路", display: `暂时无法读取：${result.error.message ?? "请稍后刷新"}`, aside: true }],
        actions: picker ? [{ id: "route-back", label: "返回" }] : [manageKeys],
      }
    }
    const card = routeCard(result.snapshot, picker?.switching ? undefined : picker)
    if (picker?.switching) card.actions = []
    else if (picker && !card.picking) routeSelections.delete(scope)
    return card
  }

  async function usage(getAuth, _provider, context = {}) {
    const record = latest(await getAuth())
    if (!record) return { error: "账号未登录", windows: [] }
    if (!panelTokenOf(record)) {
      return {
        user: accountId(record) || "仅 API Key",
        plan: "北洛API · 仅 API Key",
        windows: [
          { name: "每日签到", display: "请使用浏览器网页登录或网页令牌登录后启用", aside: true },
          { name: "分组线路", display: "请使用网页登录后切换当前 API Key 的分组", aside: true },
        ],
        actions: [manageKeys],
      }
    }
    try {
      return await withSession(record, async (token, current) => {
        const [profile, status, routeResult] = await Promise.all([
          api.profile(token, context.signal),
          api.checkinStatus(token, context.signal).catch(() => undefined),
          groupSnapshot(current, context.signal).then(snapshot => ({ snapshot }), error => ({ error })),
        ])
        const card = accountCard(current, routeResult)
        return {
          user: profile.email || String(profile.id),
          plan: "北洛API",
          windows: [...accountWindows(profile, status, card.picking), ...card.windows],
          actions: card.picking ? card.actions : [
            ...card.actions,
            { id: "checkin-now", label: "立即签到" },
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
    if (id === "route-manage") return { url: `${panelBase}/keys`, message: "请在北洛网页中管理密钥分组" }
    const record = latest(await getAuth())
    if (!panelTokenOf(record)) throw new Error("请先使用浏览器网页登录或网页令牌登录")
    if (id?.startsWith("route-")) return routeAction(getAuth, record, id, signal)
    if (id !== "checkin-now") throw new Error(`未知操作：${id}`)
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
      keysUrl: `${panelBase}/keys`,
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
        for (const [id, model] of Object.entries(given.models)) {
          if ([id, model?.id, model?.api?.id].some(isLegacyRouteModel)) delete given.models[id]
        }
        return given.models
      },
    },
  }
}

export default BeiluoxiPlugin
