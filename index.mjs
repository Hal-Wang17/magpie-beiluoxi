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
  GROUP_ROUTE_PREFIX, MODEL_SPECS, candidateKeys, groupRouteModelId, inferenceUrl,
  modelEntry, modelIdFromRequest, parseGroupRouteModelId, provisionGroups,
} from "./models.mjs"
import {
  findCurrentKey, groupId, groupName, keyGroupId, keyId, keyTail, selectGroupKeys,
  keyIsActive,
} from "./routing.mjs"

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
      .sort((a, b) => Number(groupId(b) === primaryId) - Number(groupId(a) === primaryId))
    const allCatalog = new Map(Object.entries(route.plaza ?? {}))
    const candidates = {}
    const groupModels = {}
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
        groupModels[id] = [...new Set(listed.map(model => model.id))]
        for (const model of listed) {
          allCatalog.set(model.id, model)
          ;(candidates[model.id] ??= []).push(id)
        }
        const matching = Object.values(route.plaza ?? {}).filter(entry => String(entry.groupId ?? "") === id)
        const plazaModels = matching.length ? matching : Object.values(route.plaza ?? {}).filter(entry => entry.platform === group.platform)
        for (const model of plazaModels) (candidates[model.id] ??= []).push(id)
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
      route: { ...route, modelGroups: candidates, groupModels, plaza: Object.fromEntries(allCatalog) },
    }
  }

  function shortGroupLabel(group) {
    const label = groupName(group).replace(/[\p{Cc}\p{Cf}]/gu, "").replace(/\s+/g, " ").trim()
    const clean = Array.from(label).slice(0, 16).join("")
    return clean || String(group.id)
  }

  function groupServesModel(route, gid, modelId) {
    const knownModels = route.groupModels?.[gid]
    if (Array.isArray(knownModels)) return knownModels.includes(modelId)
    const knownGroups = route.modelGroups?.[modelId]
    return Array.isArray(knownGroups) && knownGroups.includes(gid)
  }

  function withGroupRoutes(result, route) {
    const clean = {}
    for (const [key, value] of Object.entries(result ?? {})) {
      if (!key.startsWith(GROUP_ROUTE_PREFIX)) clean[key] = value
    }
    for (const symbol of Object.getOwnPropertySymbols(result ?? {})) clean[symbol] = result[symbol]
    if (!flag("show_group_routes", "showGroupRoutes", true)) return clean
    const baseEntries = Object.entries(clean)
    for (const group of route?.groups ?? []) {
      const gid = String(group.id)
      const key = route?.groupKeys?.[gid]
      if (typeof key !== "string" || !key) continue
      const label = shortGroupLabel(group)
      for (const [, base] of baseEntries) {
        if (!base?.id || !groupServesModel(route, gid, base.id)) continue
        const routeId = groupRouteModelId(gid, base.id)
        const rate = Number(group.rate_multiplier)
        const entry = { ...base, id: routeId, name: `${base.name} · ${label}`, api: { ...base.api, id: routeId } }
        if (Number.isFinite(rate) && rate > 0) entry.rate = rate
        else delete entry.rate
        clean[routeId] = entry
      }
    }
    return clean
  }

  async function groupSnapshot(record, signal, preferredKeyId) {
    return withSession(record, async (token, current) => {
      const [groups, keys] = await Promise.all([api.groups(token, signal), api.keys(token, signal)])
      if (!apiKeyOf(current)) return { groups, keys, activeKey: null, sourceId: "", currentKey: "", keyId: "" }
      const activeKey = findCurrentKey(keys, apiKeyOf(current), preferredKeyId ?? mergedOf(current).keyId)
      const sourceId = keyGroupId(activeKey)
      if (!groups.some(group => groupId(group) === sourceId)) throw new Error("当前密钥的分组已不可用，请先在北洛网页检查")
      const activeKeyId = keyId(activeKey)
      if (activeKeyId === "") throw new Error("当前密钥缺少面板 ID，请重新登录后重试")
      return { groups, keys, activeKey, sourceId, currentKey: apiKeyOf(current), keyId: activeKeyId }
    }, signal)
  }

  function shortName(group) {
    return group ? groupName(group).slice(0, 32) : "未知分组"
  }

  function routeActions(snapshot) {
    return [
      { id: "checkin-now", label: "立即签到" },
      { id: "open-checkin", label: "打开签到页" },
      { id: "route-select", label: snapshot ? "选择分组线路" : "管理分组线路" },
      snapshot
        ? { id: "route-confirm", label: "确认切换分组", confirm: "将当前账号使用的 API Key 切换到所选分组？该分组可能具有不同的计费倍率，请核对后确认。" }
        : { id: "route-confirm", label: "打开密钥管理页" },
    ]
  }

  function routeWindows(record, snapshot) {
    const scope = scopeOf(record)
    const selection = routeSelections.get(scope)
    const windows = [{
      name: "当前线路",
      display: snapshot.activeKey
        ? shortName(snapshot.groups.find(group => groupId(group) === snapshot.sourceId))
        : "未匹配到当前密钥，请重新登录或刷新账号",
      aside: true,
    }]
    if (!snapshot.activeKey) return windows
    if (snapshot.groups.length < 2) {
      if (!selection?.switching) routeSelections.delete(scope)
      return windows
    }
    const targets = routeTargets(snapshot)
    const currentSelection = selection?.currentKey === snapshot.currentKey && selection.keyId === snapshot.keyId
    let targetId = currentSelection && targets.some(group => groupId(group) === selection.targetId)
      ? selection.targetId : groupId(targets[0])
    const target = targets.find(group => groupId(group) === targetId)
    if (!target && !selection?.switching) {
      routeSelections.delete(scope)
      return windows
    }
    routeSelections.set(scope, { currentKey: snapshot.currentKey, keyId: snapshot.keyId,
      sourceId: snapshot.sourceId, targetId, switching: currentSelection && selection.switching === true })
    if (target) {
      windows.push({
        name: "待切换线路",
        display: `${shortName(target)}${targetId === snapshot.sourceId ? " · 已选当前线路" : ""} · 尾号 ${keyTail(snapshot.currentKey)} · 点击“选择分组线路”循环选择`,
        aside: true,
      })
    }
    return windows
  }

  function routeTargets(snapshot) {
    return [
      ...snapshot.groups.filter(group => groupId(group) !== snapshot.sourceId),
      ...snapshot.groups.filter(group => groupId(group) === snapshot.sourceId),
    ]
  }

  async function switchGroup(getAuth, signal) {
    const record = latest(await getAuth())
    const scope = scopeOf(record)
    const selection = routeSelections.get(scope)
    if (!selection || selection.currentKey !== apiKeyOf(record)) throw new Error("请先“查看用量”读取线路，再选择目标分组")
    if (selection.switching) throw new Error("正在切换分组，请勿重复操作")
    selection.switching = true
    try {
      return await serializeRoutes(scope, async () => {
        const current = latest(await getAuth())
        const pending = routeSelections.get(scope)
        if (!pending?.switching || pending.currentKey !== selection.currentKey || pending.keyId !== selection.keyId ||
          pending.sourceId !== selection.sourceId || pending.targetId !== selection.targetId || selection.currentKey !== apiKeyOf(current)) {
          throw new Error("选择已失效，请重新查看用量并选择目标分组")
        }
        const snapshot = await groupSnapshot(current, signal, selection.keyId)
        if (snapshot.currentKey !== selection.currentKey || snapshot.sourceId !== selection.sourceId || snapshot.keyId !== selection.keyId) throw new Error("密钥或当前分组已变化，请重新查看用量")
        const target = snapshot.groups.find(group => groupId(group) === selection.targetId)
        if (!target) {
          const remaining = snapshot.groups.filter(group => groupId(group) !== snapshot.sourceId)
          if (!remaining.length) {
            routeSelections.delete(scope)
            return { message: "当前账号没有其他可用分组，可在密钥管理页查看或调整分组。", url: `${panelBase}/keys` }
          }
          throw new Error("目标分组已不存在，请重新选择")
        }
        if (snapshot.sourceId === selection.targetId) {
          return { message: `密钥尾号 ${keyTail(snapshot.currentKey)} 已在「${shortName(target)}」分组，无需切换。` }
        }
        const updated = await withSession(current, async (token, active) => {
          if (scopeOf(active) !== scope || apiKeyOf(active) !== selection.currentKey) {
            throw new Error("账号或当前 API Key 已变化，请重新选择目标分组")
          }
          await api.updateKeyGroup(token, snapshot.keyId, selection.targetId, signal)
          return active
        }, signal)
        const saved = await withSession(updated, async (token, active) => {
          if (scopeOf(active) !== scope || apiKeyOf(active) !== selection.currentKey) {
            throw new Error("密钥已修改，但账号或当前 API Key 已变化，请重新读取线路")
          }
          const [groups, keys] = await Promise.all([api.groups(token, signal), api.keys(token, signal)])
          const moved = findCurrentKey(keys, snapshot.currentKey, snapshot.keyId, selection.targetId)
          if (!groups.some(group => groupId(group) === selection.targetId)) throw new Error("密钥已修改，但目标线路已不可用，请重新查看用量")
          if (keyGroupId(moved) !== selection.targetId) throw new Error("服务端未确认密钥已切换到目标分组，请刷新用量核对")
          const base = await loadRoutes(active) ?? { groups: [], groupKeys: {}, modelGroups: {}, plaza: {} }
          const route = { ...base, groups, groupKeys: selectGroupKeys(base.groupKeys, snapshot.currentKey, snapshot.sourceId, selection.targetId), primaryGroup: selection.targetId }
          await persist(active, { route })
          return route
        }, signal)
        let refreshError
        try {
          const currentRecord = latest(await getAuth())
          if (scopeOf(currentRecord) !== scope || apiKeyOf(currentRecord) !== selection.currentKey) {
            throw new Error("账号或当前 API Key 已变化，线路已保存，请重新读取模型目录")
          }
          const directory = await modelDirectory(currentRecord, saved, signal)
          await persist(currentRecord, { route: directory.route })
        } catch (error) { refreshError = error }
        return { message: `已将密钥尾号 ${keyTail(snapshot.currentKey)} 切换到「${shortName(target)}」${refreshError ? "。线路已保存，请稍后刷新模型目录" : "，模型路由已更新"}。请刷新用量查看当前线路。` }
      })
    } finally {
      const current = routeSelections.get(scope)
      if (current?.currentKey === selection.currentKey && current.keyId === selection.keyId &&
        current.sourceId === selection.sourceId && current.targetId === selection.targetId) routeSelections.delete(scope)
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
        return withGroupRoutes(directory.models, directory.route)
      })
    } catch (error) {
      const previous = await loadRoutes(record)
      const fallback = {}
      for (const [id, groups] of Object.entries(previous?.modelGroups ?? {})) {
        const model = previous?.plaza?.[id]
        if (model) fallback[id] = modelEntry(model, baseUrl, previous.groups?.find(group => String(group.id) === groups[0]))
      }
      return withGroupRoutes({ ...fallback, [Symbol.for("magpie.fellBack")]: true }, previous)
    }
  }

  function applyKeyHeaders(headers, url, key) {
    headers.delete("authorization")
    headers.delete("x-api-key")
    headers.delete("x-goog-api-key")
    if (/\/messages\/?$/.test(url.pathname)) {
      headers.set("x-api-key", key)
      headers.set("authorization", `Bearer ${key}`)
      if (!headers.get("anthropic-version")) headers.set("anthropic-version", "2023-06-01")
    } else if (/\/models\/.+:(?:streamGenerateContent|generateContent|countTokens)$/.test(url.pathname)) {
      headers.set("x-goog-api-key", key)
      headers.set("authorization", `Bearer ${key}`)
      if (url.searchParams.get("alt") === "sse") headers.set("accept", "text/event-stream")
    } else {
      headers.set("authorization", `Bearer ${key}`)
    }
  }

  async function fetchGroupRoute(originalUrl, source, parsed, headers, method, signal, current) {
    const candidates = [parsed?.model, modelIdFromRequest(originalUrl, undefined), parsed?.request?.model]
    let routeRef = null
    for (const candidate of candidates) {
      routeRef = parseGroupRouteModelId(candidate)
      if (routeRef) break
    }
    if (!routeRef) return undefined
    const savedRoute = (await loadRoutes(current)) ?? mergedOf(current).routes
    const gid = String(routeRef.groupId)
    const groupKey = savedRoute?.groupKeys?.[gid]
    if (typeof groupKey !== "string" || !groupKey) {
      throw new Error("该分组没有可用的 API Key，请刷新模型列表或重新登录北洛API")
    }
    if (!groupServesModel(savedRoute ?? {}, gid, routeRef.modelId)) {
      throw new Error("该分组线路不支持所选模型或分组已变更，请刷新模型列表")
    }
    const url = inferenceUrl(originalUrl, baseUrl)
    if (url.pathname.includes("/models/")) {
      const encodedModel = routeRef.modelId.split("/").map(encodeURIComponent).join("/")
      url.pathname = url.pathname.replace(/(\/models\/)([^:]+)(:)/, (_match, pre, _old, post) => pre + encodedModel + post)
    }
    let body = source
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      if (typeof parsed.model === "string") body = JSON.stringify({ ...parsed, model: routeRef.modelId })
      else if (parsed.request && typeof parsed.request === "object" && typeof parsed.request.model === "string") {
        body = JSON.stringify({ ...parsed, request: { ...parsed.request, model: routeRef.modelId } })
      }
    }
    applyKeyHeaders(headers, url, groupKey)
    headers.delete("content-length")
    const response = await fetchImpl(url, { method, signal, headers, redirect: "manual", body })
    const outHeaders = new Headers(response.headers)
    outHeaders.set("x-magpie-sent-model", routeRef.modelId)
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers: outHeaders })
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
        const routed = await fetchGroupRoute(originalUrl, source, parsed, headers, init.method ?? request?.method ?? "POST", init.signal ?? request?.signal, current)
        if (routed) return routed
        const modelId = modelIdFromRequest(originalUrl, parsed)
        const keys = candidateKeys(current, modelId)
        if (!keys.length) throw new Error("此模型没有可用的分组密钥，请刷新模型列表或重新登录北洛API")
        const url = inferenceUrl(originalUrl, baseUrl)
        const method = init.method ?? request?.method ?? "POST"
        const settings = { ...init, method, signal: init.signal ?? request?.signal, headers, redirect: "manual", body: source }
        headers.delete("content-length")
        for (const key of keys) {
          applyKeyHeaders(headers, url, key)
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
        windows: [
          { name: "每日签到", display: "请使用浏览器网页登录或网页令牌登录后启用", aside: true },
          { name: "分组线路", display: "请使用网页登录后切换当前 API Key 的分组", aside: true },
        ],
        actions: routeActions(),
      }
    }
    try {
      return await withSession(record, async (token, current) => {
        const [profile, status, routeResult] = await Promise.all([
          api.profile(token, context.signal),
          api.checkinStatus(token, context.signal),
          groupSnapshot(current, context.signal).then(snapshot => ({ snapshot }), error => ({ error })),
        ])
        const snapshot = routeResult.snapshot
        const targets = !routeResult.error && snapshot.groups.some(group => groupId(group) !== snapshot.sourceId)
        return {
          user: profile.email || String(profile.id),
          plan: "北洛API",
          windows: [
            ...(typeof profile.balance === "number" ? [{ name: "账户余额", balance: profile.balance, unit: "USD" }] : []),
            ...(status ? [{ name: "每日签到", display: statusMessage(status), aside: true }] : []),
            { name: "本周签到进度", amount: status?.weekly_bonus?.progress ?? 0, unit: "/ 7 天", aside: true },
            ...(snapshot ? routeWindows(current, snapshot) : []),
            ...(routeResult.error ? [{ name: "分组线路", display: `暂时无法读取：${routeResult.error?.message ?? "请稍后刷新"}`, aside: true }] : []),
          ],
          actions: routeActions(!routeResult.error && targets ? snapshot : undefined),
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
    const record = latest(await getAuth())
    if (!panelTokenOf(record)) {
      if (id === "route-select" || id === "route-confirm") {
        return { message: "仅 API Key 登录不包含网页会话。请使用浏览器网页登录或网页令牌登录后切换分组，也可在网页中管理密钥。", url: `${panelBase}/keys` }
      }
      throw new Error("请先使用浏览器网页登录或网页令牌登录")
    }
    if (id === "route-select") {
      const scope = scopeOf(record)
      return serializeRoutes(scope, async () => {
        const current = latest(await getAuth())
        const snapshot = await groupSnapshot(current, signal)
        const targets = routeTargets(snapshot)
        if (targets.length < 2) {
          routeSelections.delete(scope)
          return { message: "当前账号没有其他可用分组，可在密钥管理页查看或调整分组。", url: `${panelBase}/keys` }
        }
        const selection = routeSelections.get(scope)
        if (selection?.switching) throw new Error("正在切换分组，请稍后再选择线路")
        const currentIndex = selection?.currentKey === snapshot.currentKey && selection.keyId === snapshot.keyId &&
          selection.sourceId === snapshot.sourceId
          ? targets.findIndex(group => groupId(group) === selection.targetId) : -1
        const target = targets[(currentIndex + 1) % targets.length]
        routeSelections.set(scope, { currentKey: snapshot.currentKey, keyId: snapshot.keyId,
          sourceId: snapshot.sourceId, targetId: groupId(target), switching: false })
        return { message: `已选择「${shortName(target)}」。请刷新用量核对线路，再点击“确认切换分组”。不同分组可能有不同计费倍率。` }
      })
    }
    if (id === "route-confirm" && !routeSelections.has(scopeOf(record))) {
      return { message: "请先查看用量并选择目标分组。当前没有其他可选线路时，可在网页密钥管理中查看或调整分组。", url: `${panelBase}/keys` }
    }
    if (id === "route-confirm") return switchGroup(getAuth, signal)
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
        { key: "show_group_routes", label: "模型列表显示分组线路", description: "在模型选择列表按“模型名 · 分组名”列出各分组线路，选中即使用该分组的密钥调用，不修改服务端 API Key 分组。", default: true },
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
        const kept = {}
        for (const [key, value] of Object.entries(given.models ?? {})) {
          if (!key.startsWith(GROUP_ROUTE_PREFIX)) kept[key] = value
        }
        given.models = { ...kept, ...listed }
        return given.models
      },
    },
  }
}

export default BeiluoxiPlugin
