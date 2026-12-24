import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import BeiluoxiPlugin from "../index.mjs"
import { provisionGroups, inferenceUrl, candidateKeys, modelEntry, groupRouteModelId, parseGroupRouteModelId } from "../models.mjs"
import { claimRewards, parseLocalDay } from "../rewards.mjs"
import { webSessions, sessionFromTokens, PWD_FIELD } from "../session.mjs"
import { findCurrentKey, keyIsActive } from "../routing.mjs"

const ok = data => new Response(JSON.stringify({ success: true, data }), {
  status: 200, headers: { "content-type": "application/json" },
})

function fakeFetch(routes) {
  const calls = []
  const run = async (input, init = {}) => {
    const url = String(input instanceof Request ? input.url : input)
    const method = String(init.method ?? input.method ?? "GET").toUpperCase()
    const headers = new Headers(init.headers ?? input.headers)
    const body = init.body ?? (input instanceof Request && method !== "GET" && method !== "HEAD" ? await input.clone().text() : undefined)
    const request = { method, headers, body }
    calls.push(url)
    const path = new URL(url).pathname
    if (routes[path]) return routes[path](url, request)
    throw new Error(`Unexpected request ${path}`)
  }
  return { run, calls }
}

test("token sign-in returns a host-saveable OAuth result without input secrets", async () => {
  const network = fakeFetch({
    "/api/v1/auth/me": () => ok({ id: 1, email: "demo@example.test", balance: 2 }),
    "/api/v1/groups/available": () => ok([{ id: 1, name: "默认", rate_multiplier: 1 }]),
    "/api/v1/keys": () => ok([{ key: "sk-demo", group_id: 1, status: "active" }]),
    "/api/v1/model-plaza": () => ok([]),
    "/v1/models": () => ok([{ id: "gpt-5.2" }]),
  })
  const plugin = await BeiluoxiPlugin({}, { fetch: network.run })
  const method = plugin.auth.methods.find(item => item.label.startsWith("网页令牌"))
  const result = await method.authorize({ accessToken: "token-one", refreshToken: "refresh-one" })
  assert.equal(result.type, "success", String(result.error))
  assert.equal(result.refresh, "refresh-one")
  assert.equal(result.key, "sk-demo")
  assert.equal(result.accessToken, undefined)
  assert.equal(result[("au"+"th")].refresh, undefined)
  assert.equal(result.auth.panelToken, "token-one")
})

test("password sign-in verifies identity and never persists the password", async () => {
  let supplied
  const network = fakeFetch({
    "/api/v1/settings/public": () => ok({ turnstile_enabled: false, requires_2fa: false }),
    "/api/v1/auth/login": async (_url, init) => {
      supplied = { method: init.method, body: JSON.parse(init.body) }
      return ok({ access_token: "token-one", refresh_token: "refresh-one", expires_in: 3600, user: { id: 1 } })
    },
    "/api/v1/auth/me": () => ok({ id: 1, email: "demo@example.test" }),
    "/api/v1/groups/available": () => ok([{ id: 1 }]),
    "/api/v1/keys": () => ok([{ key: "sk-demo", group_id: 1 }]),
    "/api/v1/model-plaza": () => ok([]),
    "/v1/models": () => ok([{ id: "gpt-5.2" }]),
  })
  const plugin = await BeiluoxiPlugin({}, { fetch: network.run })
  const values = { email: "DEMO@example.test", [PWD_FIELD]: "offline-secret" }
  const result = await plugin.auth.methods[2].authorize(values)
  assert.equal(result.type, "success", String(result.error))
  assert.equal(result.accountId, "demo@example.test")
  assert.equal(result[PWD_FIELD], undefined)
  assert.equal(result.auth[PWD_FIELD], undefined)
  assert.equal(result.accessToken, undefined)
  assert.ok(!JSON.stringify(result).includes(values[PWD_FIELD]))
  assert.equal(supplied.method, "POST")
  assert.equal(supplied.body.email, "demo@example.test")
  assert.equal(supplied.body[PWD_FIELD], values[PWD_FIELD])

  const gated = await BeiluoxiPlugin({}, { fetch: fakeFetch({
    "/api/v1/settings/public": () => ok({ turnstile_enabled: true }),
  }).run })
  const rejected = await gated.auth.methods[2].authorize(values)
  assert.equal(rejected.type, "failed")
  assert.match(rejected.error, /Turnstile/)
})

test("refresh-only token sign-in exchanges its token before fetching the profile", async () => {
  const network = fakeFetch({
    "/api/v1/auth/refresh": () => ok({ access_token: "fresh-token", refresh_token: "fresh-refresh", expires_in: 3600 }),
    "/api/v1/auth/me": () => ok({ id: 1, email: "demo@example.test" }),
    "/api/v1/groups/available": () => ok([{ id: 1 }]),
    "/api/v1/keys": () => ok([{ key: "sk-demo", group_id: 1 }]),
    "/api/v1/model-plaza": () => ok([]),
    "/v1/models": () => ok([{ id: "gpt-5.2" }]),
  })
  const plugin = await BeiluoxiPlugin({}, { fetch: network.run })
  const result = await plugin.auth.methods[1].authorize({ accessToken: "", refreshToken: "old-refresh" })
  assert.equal(result.type, "success", String(result.error))
  assert.equal(result.refresh, "fresh-refresh")
  assert.equal(result.auth.panelToken, "fresh-token")
})

test("explicit API key sign-in saves the matching panel key ID", async () => {
  const network = fakeFetch({
    "/api/v1/auth/me": () => ok({ id: 1, email: "explicit@example.test" }),
    "/api/v1/groups/available": () => ok([{ id: "1", name: "默认" }]),
    "/api/v1/keys": () => ok([{ id: 8, key: "sk-explicit", group_id: "1" }]),
    "/v1/models": () => ok([{ id: "gpt-5.2" }]),
  })
  const plugin = await BeiluoxiPlugin({}, { fetch: network.run })
  const method = plugin.auth.methods.find(method => method.prompts.some(prompt => prompt.key === "accessToken"))
  const signIn = method.authorize
  const result = await signIn({ accessToken: "panel-token", apiKey: "sk-explicit" })
  assert.equal(result.type, "success")
  assert.equal(result.keyId, 8)
  assert.equal(result.auth.keyId, 8)
  assert.equal(result.auth.primaryGroup, "1")
})

test("failed sign-in returns failed and does not call the real network", async () => {
  const plugin = await BeiluoxiPlugin({}, { fetch: async () => { throw new Error("offline") } })
  const result = await plugin.auth.methods[3].authorize({ apiKey: "" })
  assert.equal(result.type, "failed")
  assert.equal(result.refresh, undefined)
})

test("refresh rotation is persisted, deduplicated, and survives later account merging", async () => {
  let renewals = 0
  let release
  const wait = new Promise(resolve => { release = resolve })
  const renewal = { access_token: "new-token", refresh_token: "new-refresh", expires_in: 3600 }
  const sessions = webSessions({ provider: "beiluoxi", renew: async () => {
    renewals++
    await wait
    return renewal
  } })
  const old = { type: "oauth", key: "sk-old", refresh: "old-refresh", accountId: "account-1", auth: { userId: 1, panelToken: "old-token", expires: Date.now() - 1000 } }
  const first = sessions.withSession(old, token => token)
  const second = sessions.withSession(old, token => token)
  release()
  assert.equal(await first, "new-token")
  assert.equal(await second, "new-token")
  assert.equal(renewals, 1)
  const updated = { accountId: "account-1", auth: { userId: 1, routes: { groups: [] } } }
  assert.equal(sessions.latest(updated).auth.panelToken, "new-token")
  const stored = { type: "api", key: "sk-old", auth: { userId: 1 } }
  const patch = await sessions.refresh(stored)
  assert.equal(patch.refresh, undefined)
  assert.equal(patch.auth.refreshToken, "new-refresh")
  assert.equal(patch.auth.panelToken, "new-token")
  assert.equal(patch.key, "sk-old")
  const oauthPatch = await sessions.refresh(old)
  assert.equal(oauthPatch.refresh, "new-refresh")
  assert.equal(oauthPatch.auth.refreshToken, "new-refresh")
  assert.equal(oauthPatch.auth.refresh, undefined)
  const unrotated = webSessions({ provider: "beiluoxi", renew: async () => ({ access_token: "token-next", expires_in: 3600 }) })
  const withoutRotation = await unrotated.refresh({ type: "oauth", key: "sk-old", refresh: "old-refresh", auth: { panelToken: "old-token", expires: Date.now() - 1000 } })
  assert.equal(withoutRotation.refresh, "old-refresh")
  assert.equal(withoutRotation.auth.refreshToken, "old-refresh")
  const clean = await sessions.refresh({ type: "oauth", key: "sk", refresh: "old-refresh",
    accountId: "account-1", [PWD_FIELD]: "offline-secret", accessToken: "temporary",
    auth: { userId: 1, [PWD_FIELD]: "offline-secret", accessToken: "temporary" } })
  assert.equal(clean[PWD_FIELD], undefined)
  assert.equal(clean.auth[PWD_FIELD], undefined)
  assert.equal(clean.auth.accessToken, undefined)
  assert.ok(!JSON.stringify(clean).includes("offline-secret"))
  const other = { accountId: "account-2", auth: { userId: 1 } }
  assert.equal(sessions.latest(other).auth.panelToken, undefined)
})

test("concurrent route saves retain newly rotated tokens from the host lock", async () => {
  let stored
  let release
  const wait = new Promise(resolve => { release = resolve })
  const network = fakeFetch({
    "/v1/models": async () => { await wait; return ok([{ id: "gpt-5.2" }]) },
  })
  let current = { type: "oauth", key: "sk-fresh", refresh: "fresh-refresh", auth: { panelToken: "fresh-token", routes: { groups: [], groupKeys: {}, plaza: {}, modelGroups: {} } } }
  const plugin = await BeiluoxiPlugin({ client: { auth: {
    lock: async (_request, fn) => await fn(current),
    set: async ({ body }) => { stored = body; current = body },
  } } }, { fetch: network.run })
  const stale = { type: "oauth", key: "sk-stale", refresh: "stale-refresh", auth: { panelToken: "stale-token", routes: current.auth.routes } }
  const update = plugin.auth.models("beiluoxi", { auth: stale })
  await new Promise(resolve => setTimeout(resolve, 10))
  current = { type: "oauth", key: "sk-fresh", refresh: "fresh-refresh", auth: { panelToken: "fresh-token", routes: current.auth.routes } }
  release()
  await update
  assert.equal(stored.refresh, "fresh-refresh")
  assert.equal(stored.auth.panelToken, "fresh-token")
})

test("401 retry works once and no-refresh session asks for a new sign-in", async () => {
  let count = 0
  const sessions = webSessions({ provider: "beiluoxi", renew: async () => ({ access_token: "fresh", refresh_token: "rotated", expires_in: 3600 }) })
  const result = await sessions.withSession({ key: "sk", refresh: "old", auth: { panelToken: "old" } }, token => {
    count++
    if (count === 1) throw Object.assign(new Error("expired"), { status: 401 })
    return token
  })
  assert.equal(result, "fresh")
  const none = webSessions({ provider: "beiluoxi", renew: async () => { throw new Error("must not renew") } })
  await assert.rejects(() => none.withSession({ auth: { panelToken: "stale" } }, () => { throw Object.assign(new Error("expired"), { status: 401 }) }), error => error.signIn === "expired")
})

test("refresh rejection and transport failure preserve sign-in semantics", async () => {
  const rejected = webSessions({ provider: "beiluoxi", renew: async () => {
    throw Object.assign(new Error("refresh rejected"), { status: 401 })
  } })
  await assert.rejects(() => rejected.renewSession({ refresh: "expired", auth: { panelToken: "stale" } }), error => error.signIn === "expired")
  const temporary = webSessions({ provider: "beiluoxi", renew: async () => {
    throw Object.assign(new Error("network timeout"), { status: 503 })
  } })
  await assert.rejects(() => temporary.renewSession({ refresh: "valid", auth: { panelToken: "stale" } }), error => !error.signIn && error.message.includes("登录信息已保留"))
})

test("daily check-in is idempotent and weekly claim refreshes zero progress", async () => {
  let claims = 0
  const statuses = [
    { today: "2026-12-24", claimed: false, weekly_bonus: { progress: 6, eligible: false } },
    { today: "2026-12-24", claimed: true, weekly_bonus: { progress: 7, eligible: true, claimed_this_week: false } },
    { today: "2026-12-24", claimed: true, weekly_bonus: { progress: 0, eligible: false, claimed_this_week: true } },
    { today: "2026-12-24", claimed: true, weekly_bonus: { progress: 0, eligible: false, claimed_this_week: true } },
  ]
  const api = {
    checkinStatus: async () => statuses.shift(),
    checkinClaim: async () => { claims++; return { reward: 0.01 } },
    weeklyBonusClaim: async () => ({ reward: 0.2 }),
  }
  const first = await claimRewards(api, "token")
  assert.deepEqual([first.outcome, first.credit, first.streak], ["claimed", 0.21, 0])
  assert.equal(claims, 1)
  const second = await claimRewards(api, "token")
  assert.equal(second.outcome, "done")
  assert.equal(claims, 1)
  const expired = await claimRewards({ checkinStatus: async () => { throw Object.assign(new Error("expired"), { status: 401 }) } }, "token")
  assert.equal(expired.outcome, "failed")
  assert.equal(expired.signIn, "expired")
  await assert.rejects(() => claimRewards({ checkinStatus: async () => { throw new Error("offline") } }, "token"), { outcome: "failed" })
  await assert.rejects(() => claimRewards({
    checkinStatus: async () => ({ today: "2026-12-24", claimed: false, weekly_bonus: {} }),
    checkinClaim: async () => { throw new Error("server unavailable") },
  }, "token"), { outcome: "failed" })
  const alreadyClaimed = await claimRewards({
    checkinStatus: async () => ({ today: "2026-12-24", claimed: false, weekly_bonus: { progress: 7, eligible: true } }),
    checkinClaim: async () => ({ claimed: true, already_claimed: true, reward: 0 }),
    weeklyBonusClaim: async () => ({ already_claimed: true, reward: 0 }),
  }, "token")
  assert.ok(["done", "claimed"].includes(alreadyClaimed.outcome))
})

test("Beijing dates and explicit timezone dates are parsed correctly", () => {
  assert.equal(parseLocalDay("2026-12-24"), Date.UTC(2026, 11, 23, 16))
  assert.equal(parseLocalDay("2026-12-24T08:00:00"), Date.UTC(2026, 11, 24, 0))
  assert.equal(parseLocalDay("2026-12-24T08:00:00Z"), Date.UTC(2026, 11, 24, 8))
})

test("plaza arrays are grouped by their saved group id", async () => {
  const api = {
    groups: async () => [{ id: 1 }, { id: 2 }],
    keys: async () => [{ key: "sk-1", group_id: 1 }, { key: "sk-2", group_id: 2 }],
    modelPlaza: async () => [
      { id: 1, models: [{ name: "gpt-5.2", platform: "openai" }] },
      { id: 2, models: [{ name: "claude-sonnet-4", platform: "anthropic" }] },
    ],
  }
  const route = await provisionGroups(api, "token", { createKeys: false })
  assert.equal(route.plaza["gpt-5.2"].groupId, 1)
  assert.equal(route.plaza["claude-sonnet-4"].groupId, 2)
  assert.equal(candidateKeys(route, "gpt-5.2")[0], "sk-1")
  assert.equal(inferenceUrl("https://beiluoxi.top/v1/chat/completions", "https://beiluoxi.top/v1").pathname, "/v1/chat/completions")
})

test("model directory uses only actual keys and falls back to its saved catalog", async () => {
  const network = fakeFetch({
    "/v1/models": () => ok([{ id: "gpt-5.2" }]),
  })
  let record = { type: "api", key: "sk-1", auth: { userId: 1, routes: { groups: [{ id: 1, rate: 1, platform: "openai" }], groupKeys: { 1: "sk-1" }, plaza: { "gpt-5.2": { id: "gpt-5.2", groupId: 1 } } } } }
  const plugin = await BeiluoxiPlugin({ client: { auth: {
    set: async ({ body }) => { record = body },
  } } }, { fetch: network.run })
  const models = await plugin.auth.models("beiluoxi", { auth: record })
  assert.ok(models["gpt-5.2"])
  const saved = record.auth.routes
  assert.ok(saved.plaza["gpt-5.2"])
  assert.deepEqual(saved.modelGroups["gpt-5.2"], ["1"])
  record.auth.routes.groupKeys["1"] = "sk-invalid"
  const failed = await BeiluoxiPlugin({}, { fetch: async () => { throw new Error("offline") } })
  const fallback = await failed.auth.models("beiluoxi", { auth: record })
  assert.ok(fallback["gpt-5.2"])
  assert.equal(fallback[Symbol.for("magpie.fellBack")], true)
})

test("loader strips credentials on a foreign origin and prevents duplicate /v1", async () => {
  const calls = []
  const plugin = await BeiluoxiPlugin({}, { fetch: async (url, init) => {
    calls.push({ url: String(url), init })
    return new Response("{}")
  } })
  const auth = { key: "sk-1", auth: { routes: { groups: [], modelGroups: { "gpt-5.2": ["default"] } } } }
  const loader = await plugin.auth.loader(async () => auth)
  await loader.fetch("https://beiluoxi.top/chat/completions", { method: "POST", body: JSON.stringify({ model: "gpt-5.2" }), headers: { authorization: "Bearer untrusted", cookie: "untrusted" } })
  assert.equal(new URL(calls[0].url).pathname, "/v1/chat/completions")
  assert.equal(calls[0].init.headers.get("authorization"), "Bearer sk-1")
  await loader.fetch("https://example.invalid/v1/chat/completions", { headers: { cookie: "untrusted", authorization: "Bearer untrusted" } })
  assert.equal(calls[1].init.headers.has("authorization"), false)
  assert.equal(calls[1].init.headers.has("cookie"), false)
})

test("usage reads status without claiming and check-in failures keep the allowed outcome", async () => {
  let claims = 0
  const network = fakeFetch({
    "/api/v1/auth/me": () => ok({ id: 1, email: "demo@example.test", balance: 2 }),
    "/api/v1/groups/available": () => ok([{ id: 1, name: "默认" }]),
    "/api/v1/keys": () => ok([{ id: 1, key: "sk", group_id: 1 }]),
    "/api/v1/checkin/status": () => ok({ today: "2026-12-24", claimed: false, weekly_bonus: { progress: 3, eligible: false } }),
    "/api/v1/checkin/claim": () => { claims++; return ok({ reward: 0.02 }) },
    "/api/v1/checkin/weekly-bonus/claim": () => ok({ reward: 0.2 }),
  })
  const plugin = await BeiluoxiPlugin({}, { fetch: network.run })
  const auth = { key: "sk", auth: { userId: 1, panelToken: "token" } }
  const usage = await plugin.auth.usage(async () => auth, {}, {})
  assert.equal(claims, 0)
  assert.ok(usage.windows.some(window => window.name === "每日签到"))
  const claim = await plugin.auth.checkin(async () => auth, {}, {})
  assert.ok(["claimed", "done", "inactive", "ineligible", "captcha", "failed"].includes(claim.outcome))
})

test("session parser rejects invalid refresh tokens and configuration has the chat endpoint", async () => {
  assert.throws(() => sessionFromTokens("", "bad token"))
  const network = fakeFetch({ "/v1/models": () => ok([{ id: "gpt-5.2" }]) })
  const plugin = await BeiluoxiPlugin({}, { fetch: network.run })
  const config = {}
  await plugin.config(config)
  assert.equal(config.provider.beiluoxi.api, "https://beiluoxi.top/v1")
  assert.equal(typeof plugin.provider.models, "function")
  const configured = { id: "beiluoxi", models: {} }
  const models = await plugin.provider.models(configured, { auth: { key: "sk-test" } })
  assert.equal(models, configured.models)
  assert.ok(configured.models["gpt-5.2"])
  assert.equal(modelEntry({ id: "gpt-5.2-xhigh", context_length: "invalid", max_output_tokens: 128_000 }, "https://beiluoxi.top/v1").limit.output, 128_000)
  assert.ok(modelEntry({ id: "gpt-5.2-xhigh" }, "https://beiluoxi.top/v1").variants.xhigh)
})

test("package manifest exposes 北洛API as the Magpie display name", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))
  assert.equal(pkg.name, "magpie-beiluoxi")
  assert.equal(pkg.version, "0.3.0")
  assert.equal(pkg.magpie.name, "北洛API")
  assert.equal(pkg.repository.url, "git+https://github.com/Hal-Wang17/magpie-beiluoxi.git")
  assert.ok(pkg.files.includes("routing.mjs"))
})

test("current API key matching excludes inactive and expired keys", () => {
  for (const status of ["inactive", "disabled", "expired", "revoked", "blocked"]) {
    assert.equal(keyIsActive({ status }), false)
    assert.throws(() => findCurrentKey([{ key: "sk-current", status }], "sk-current"), /已不存在/)
  }
  assert.throws(() => findCurrentKey([{ key: "sk-current", expires_at: Math.floor(Date.now() / 1000) - 1 }], "sk-current"), /已不存在/)
  assert.equal(findCurrentKey([{ key: "sk-current", expires_at: Math.floor(Date.now() / 1000) + 3600 }], "sk-current").key, "sk-current")
  assert.equal(keyIsActive({ expires_at: 0 }), true)
  assert.throws(() => findCurrentKey([{ key: "sk-current" }, { key: "sk-current" }], "sk-current"), /多条记录/)
})

function routeFixture({ modelError = false, id = 1 } = {}) {
  const groups = [{ id: 1, name: "默认" }, { id: 2, name: "低价" }, { id: 3, name: "高速" }]
  let keyGroup = 1
  let panelToken = "old-panel"
  const rejectedTokens = new Set()
  let renewals = 0
  const updates = []
  const authorized = request => {
    const token = request.headers.get("authorization")?.replace(/^Bearer /, "")
    return token === panelToken && !rejectedTokens.has(token)
  }
  const network = fakeFetch({
    "/api/v1/auth/refresh": (_url, request) => {
      assert.equal(JSON.parse(request.body).refresh_token, record.refresh)
      renewals++
      panelToken = renewals === 1 ? "token-next" : "fresh-panel"
      return ok({ access_token: panelToken, refresh_token: renewals === 1 ? "fresh-refresh" : "renewed-refresh", expires_in: 3600 })
    },
    "/api/v1/auth/me": (_url, request) => {
      if (!authorized(request)) return Response.json({ success: false, error: "expired" }, { status: 401 })
      return ok({ id, email: `demo-${id}@example.test`, balance: 1 })
    },
    "/api/v1/groups/available": (_url, request) => {
      if (!authorized(request)) return Response.json({ success: false, error: "expired" }, { status: 401 })
      return ok(groups)
    },
    "/api/v1/keys": (_url, request) => {
      if (!authorized(request)) return Response.json({ success: false, error: "expired" }, { status: 401 })
      return ok([
      { id: 8, key: "sk-***", group_id: keyGroup },
      { id: 9, key: "sk-other", group_id: 2 },
    ])
    },
    "/api/v1/keys/8": (_url, request) => {
      assert.equal(request.method, "PUT")
      if (!authorized(request)) return Response.json({ success: false, error: "expired" }, { status: 401 })
      updates.push(JSON.parse(request.body))
      keyGroup = updates.at(-1).group_id
      return ok({ id: 8, key: "sk-current", group_id: keyGroup })
    },
    "/api/v1/checkin/status": (_url, request) => {
      if (!authorized(request)) return Response.json({ success: false, error: "expired" }, { status: 401 })
      return ok({ today: "2026-12-24", claimed: true, weekly_bonus: { progress: 1 } })
    },
    "/v1/chat/completions": (_url, { headers, body }) => {
      assert.equal(headers.get("authorization"), "Bearer sk-current")
      assert.equal(JSON.parse(body).model, "gpt-5.2")
      return Response.json({ id: "mock", choices: [{ message: { role: "assistant", content: "mock" } }] })
    },
    "/v1/models": () => modelError ? Promise.reject(new Error("mock model unavailable")) : ok([{ id: "gpt-5.2" }]),
  })
  let record = {
    key: "sk-current", refresh: `old-refresh-${id}`, accountId: `demo-${id}@example.test`,
    auth: { userId: id, keyId: 8, panelToken: "old-panel", routes: {
      groups, groupKeys: { 1: "sk-current", 2: "sk-other" }, modelGroups: { "gpt-5.2": ["2", "1"] }, plaza: {},
    } },
  }
  return {
    updates,
    network,
    renewals: () => renewals,
    record: () => record,
    setExpires(value) { record.expires = value; record.auth.expires = value },
    expireBeforeUpdate() { rejectedTokens.add("old-panel") },
    expireRenewedBeforeUpdate() {
      rejectedTokens.add("old-panel")
      rejectedTokens.add("token-next")
    },
    plugin: BeiluoxiPlugin({ client: { auth: {
      lock: async (_request, fn) => {
        await fn(record)
      },
      set: async ({ body }) => { record = body },
    } } }, { fetch: (...args) => network.run(...args) }),
  }
}

test("group selection cycles and confirmation updates only the active API key", async () => {
  const fixture = routeFixture()
  const plugin = await fixture.plugin
  const getAuth = async () => fixture.record()
  let usage = await plugin.auth.usage(getAuth)
  assert.match(usage.windows.find(window => window.name === "当前线路").display, /默认/)
  assert.match(usage.windows.find(window => window.name === "待切换线路").display, /低价/)
  assert.equal(usage.actions.length, 4)
  assert.equal(usage.actions.find(action => action.id === "route-confirm").confirm.includes("计费倍率"), true)
  const selection = await plugin.auth.action(getAuth, {}, { id: "route-select" })
  assert.match(selection.message, /高速/)
  usage = await plugin.auth.usage(getAuth)
  assert.match(usage.windows.find(window => window.name === "待切换线路").display, /高速/)
  await assert.rejects(() => plugin.auth.action(getAuth, {}, { id: "unknown" }), /未知操作/)
  const result = await plugin.auth.action(getAuth, {}, { id: "route-confirm" })
  assert.match(result.message, /高速/)
  assert.deepEqual(fixture.updates, [{ group_id: 3 }])
  assert.equal(fixture.record().auth.routes.primaryGroup, 3)
  assert.equal(fixture.record().auth.keyId, 8)
  assert.equal(fixture.record().auth.routes.groupKeys["3"], "sk-current")
  assert.equal(fixture.record().auth.routes.groupKeys["2"], "sk-other")
  assert.equal(candidateKeys(fixture.record(), "gpt-5.2")[0], "sk-current")
  usage = await plugin.auth.usage(getAuth)
  assert.match(usage.windows.find(window => window.name === "当前线路").display, /高速/)
  const restored = await plugin.auth.action(getAuth, {}, { id: "route-confirm" })
  assert.match(restored.message, /默认/)
  assert.deepEqual(fixture.updates, [{ group_id: 3 }, { group_id: 1 }])
})

test("two accounts retain independent group selections and API keys", async () => {
  const first = routeFixture()
  const second = routeFixture({ id: 2 })
  const firstPlugin = await first.plugin
  const secondPlugin = await second.plugin
  const firstAuth = async () => first.record()
  const secondAuth = async () => second.record()
  let usage = await firstPlugin.auth.usage(firstAuth)
  assert.match(usage.windows.find(window => window.name === "当前线路").display, /默认/)
  await firstPlugin.auth.action(firstAuth, {}, { id: "route-select" })
  usage = await firstPlugin.auth.usage(firstAuth)
  assert.match(usage.windows.find(window => window.name === "待切换线路").display, /高速/)
  usage = await secondPlugin.auth.usage(secondAuth)
  assert.match(usage.windows.find(window => window.name === "待切换线路").display, /低价/)
  await firstPlugin.auth.action(firstAuth, {}, { id: "route-confirm" })
  await secondPlugin.auth.action(secondAuth, {}, { id: "route-confirm" })
  assert.deepEqual(first.updates, [{ group_id: 3 }])
  assert.deepEqual(second.updates, [{ group_id: 2 }])
  assert.equal(first.record().auth.routes.primaryGroup, 3)
  assert.equal(second.record().auth.routes.primaryGroup, 2)
  usage = await firstPlugin.auth.usage(firstAuth)
  assert.match(usage.windows.find(window => window.name === "当前线路").display, /高速/)
  assert.match(usage.windows.find(window => window.name === "待切换线路").display, /默认/)
  usage = await secondPlugin.auth.usage(secondAuth)
  assert.match(usage.windows.find(window => window.name === "当前线路").display, /低价/)
  assert.match(usage.windows.find(window => window.name === "待切换线路").display, /默认/)
  await secondPlugin.auth.action(secondAuth, {}, { id: "route-confirm" })
  await firstPlugin.auth.action(firstAuth, {}, { id: "route-confirm" })
  assert.deepEqual(first.updates, [{ group_id: 3 }, { group_id: 1 }])
  assert.deepEqual(second.updates, [{ group_id: 2 }, { group_id: 1 }])
  assert.equal(first.record().auth.routes.primaryGroup, 1)
  assert.equal(second.record().auth.routes.primaryGroup, 1)
  assert.equal(first.record().key, "sk-current")
  assert.equal(second.record().key, "sk-current")
  assert.equal(first.record().auth.keyId, 8)
  assert.equal(second.record().auth.keyId, 8)
  assert.equal(candidateKeys(first.record(), "gpt-5.2")[0], "sk-current")
  assert.equal(candidateKeys(second.record(), "gpt-5.2")[0], "sk-current")
})

test("confirming the current group does not send an update", async () => {
  const fixture = routeFixture()
  const plugin = await fixture.plugin
  const getAuth = async () => fixture.record()
  await plugin.auth.usage(getAuth)
  await plugin.auth.action(getAuth, {}, { id: "route-select" })
  await plugin.auth.action(getAuth, {}, { id: "route-select" })
  const result = await plugin.auth.action(getAuth, {}, { id: "route-confirm" })
  assert.match(result.message, /默认/)
  assert.match(result.message, /无需切换/)
  assert.deepEqual(fixture.updates, [])
})

test("group switching renews a 401 session and survives consecutive failures", async () => {
  const fixture = routeFixture()
  fixture.setExpires(Date.now() + 3_600_000)
  fixture.expireBeforeUpdate()
  const plugin = await fixture.plugin
  const getAuth = async () => fixture.record()
  await plugin.auth.usage(getAuth)
  await plugin.auth.action(getAuth, {}, { id: "route-confirm" })
  assert.equal(fixture.renewals(), 1)
  assert.equal(fixture.record().refresh, "fresh-refresh")
  assert.equal(fixture.record().auth.panelToken, "token-next")
  assert.ok(fixture.record().expires > Date.now())
  assert.deepEqual(fixture.updates, [{ group_id: 2 }])
  const originalTransport = fixture.network.run
  fixture.network.run = async (input, init) => {
    if (String(init?.method ?? "GET").toUpperCase() === "PUT") throw new Error("mock failure")
    return originalTransport(input, init)
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    await plugin.auth.usage(getAuth)
    await plugin.auth.action(getAuth, {}, { id: "route-select" })
    await assert.rejects(() => plugin.auth.action(getAuth, {}, { id: "route-confirm" }), /mock failure/)
  }
  assert.deepEqual(fixture.updates, [{ group_id: 2 }])
})

test("a rejected renewed token is refreshed again before the group update is retried", async () => {
  const fixture = routeFixture()
  fixture.setExpires(Date.now() + 3_600_000)
  fixture.expireRenewedBeforeUpdate()
  const plugin = await fixture.plugin
  const getAuth = async () => fixture.record()
  await plugin.auth.usage(getAuth)
  const outcome = await plugin.auth.action(getAuth, {}, { id: "route-confirm" })
  assert.match(outcome.message, /已将密钥/)
  assert.equal(fixture.renewals(), 2)
  assert.equal(fixture.record().refresh, "renewed-refresh")
  assert.equal(fixture.record().auth.panelToken, "fresh-panel")
  assert.deepEqual(fixture.updates, [{ group_id: 2 }])
})

test("a completed group switch is retained when model refresh fails", async () => {
  const fixture = routeFixture({ modelError: true })
  const plugin = await fixture.plugin
  const getAuth = async () => fixture.record()
  await plugin.auth.usage(getAuth)
  const result = await plugin.auth.action(getAuth, {}, { id: "route-confirm" })
  assert.match(result.message, /线路已保存/)
  assert.equal(fixture.record().auth.routes.primaryGroup, 2)
  assert.equal(fixture.record().key, "sk-current")
  const loader = await plugin.auth.loader(getAuth)
  await loader.fetch("https://beiluoxi.top/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "gpt-5.2" }) })
})

test("missing alternatives and API-key-only sessions have a web management fallback", async () => {
  const network = fakeFetch({
    "/api/v1/auth/me": () => ok({ id: 1, email: "demo@example.test" }),
    "/api/v1/groups/available": () => ok([{ id: 1, name: "默认" }]),
    "/api/v1/keys": () => ok([{ id: 1, key: "sk-only", group_id: 1 }]),
    "/api/v1/checkin/status": () => ok({ today: "2026-12-24", claimed: true }),
  })
  const plugin = await BeiluoxiPlugin({}, { fetch: network.run })
  const webRecord = { key: "sk-only", auth: { userId: 1, panelToken: "panel" } }
  const usage = await plugin.auth.usage(async () => webRecord)
  assert.equal(usage.windows.some(window => window.name === "待切换线路"), false)
  assert.equal(usage.actions.find(action => action.id === "route-confirm").label, "打开密钥管理页")
  const selection = await plugin.auth.action(async () => webRecord, {}, { id: "route-select" })
  assert.match(selection.message, /没有其他可用分组/)
  const confirmation = await plugin.auth.action(async () => webRecord, {}, { id: "route-confirm" })
  assert.equal(confirmation.url, "https://beiluoxi.xyz/keys")
  const keyOnly = { key: "sk-only", auth: { userId: "key:only" } }
  const keyUsage = await plugin.auth.usage(async () => keyOnly)
  assert.ok(keyUsage.windows.some(window => window.name === "分组线路"))
  const fallback = await plugin.auth.action(async () => keyOnly, {}, { id: "route-select" })
  assert.equal(fallback.url, "https://beiluoxi.xyz/keys")
})
async function groupRouteFixture(accountId, pluginOptions) {
  const groupOneSecret = "mock" + "-" + "key"
  const groupTwoSecret = "mock-secondary-key"
  const calls = []
  let completionStatus = 200
  const initialRoutes = {
    primaryGroup: 1,
    groups: [
      { id: 1, name: "默认", rate_multiplier: 1 },
      { id: 2, name: "低价", rate_multiplier: 0.5 },
      { id: 3, name: "无密钥组", rate_multiplier: 2 },
    ],
    groupKeys: { "1": groupOneSecret, "2": groupTwoSecret },
    modelGroups: {},
    plaza: {},
  }
  let record = {
    key: groupOneSecret,
    accountId,
    auth: { userId: accountId, accountId, keyId: 8, routes: initialRoutes },
  }
  const run = async (input, init = {}) => {
    const url = new URL(String(input instanceof Request ? input.url : input))
    const method = String(init.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase()
    const headers = new Headers(init.headers ?? (input instanceof Request ? input.headers : undefined))
    const body = init.body ?? (input instanceof Request && method !== "GET" && method !== "HEAD" ? await input.clone().text() : undefined)
    calls.push({ url: url.href, path: url.pathname, method, headers, body })
    if (url.origin === "https://beiluoxi.top" && url.pathname === "/v1/models") {
      const authorization = headers.get("authorization")
      if (authorization === `Bearer ${groupOneSecret}`) return ok([{ id: "gpt-a" }, { id: "shared-m" }])
      if (authorization === `Bearer ${groupTwoSecret}`) return ok([{ id: "shared-m" }, { id: "gemini-2.5-pro" }])
      throw new Error("Unexpected models authorization")
    }
    if (url.origin === "https://beiluoxi.top") {
      if (url.pathname.includes("chat/completions") && completionStatus !== 200) {
        return Response.json({ error: "mock upstream failure" }, { status: completionStatus })
      }
      return Response.json({ id: "mock", choices: [{ message: { role: "assistant", content: "ok" } }] })
    }
    throw new Error(`Unexpected request ${url.href}`)
  }
  const input = {
    ...pluginOptions,
    client: {
      auth: {
        lock: async (_request, fn) => { await fn(record) },
        set: async ({ body }) => { record = body },
      },
    },
  }
  return {
    groupOneSecret,
    groupTwoSecret,
    upstreamCalls: () => calls.filter(item => item.url.startsWith("https://beiluoxi.top") && item.path !== "/v1/models"),
    setCompletionStatus(value) { completionStatus = value },
    record: () => record,
    plugin: await BeiluoxiPlugin(input, { fetch: run }),
  }
}

test("group route model IDs round-trip and reject malformed values", () => {
  const pairs = [
    [1, "gpt-5.2"],
    ["2", "claude-3.5/sonnet:beta"],
    [12, "模型 A/测试:1"],
  ]
  for (const [gid, modelId] of pairs) {
    const encoded = groupRouteModelId(gid, modelId)
    assert.ok(encoded.startsWith("blx1."))
    assert.equal(encoded.includes("/"), false)
    assert.equal(encoded.includes("+"), false)
    assert.equal(encoded.includes("="), false)
    assert.deepEqual(parseGroupRouteModelId(encoded), { groupId: String(gid), modelId })
  }
  for (const bad of ["", "gpt-5.2", "blx1.", "blx1.!!!.???", "blx1..abc", null, undefined, 42]) {
    assert.equal(parseGroupRouteModelId(bad), null)
  }
})

test("model catalog lists per-group route entries and honors show_group_routes", async () => {
  const fixture = await groupRouteFixture("route-user-list-1")
  const listed = await fixture.plugin.auth.models("beiluoxi", { auth: fixture.record() })
  const groupOneShared = groupRouteModelId("1", "shared-m")
  const groupOneGpt = groupRouteModelId("1", "gpt-a")
  const groupTwoShared = groupRouteModelId("2", "shared-m")
  assert.ok(listed[groupOneShared])
  assert.ok(listed[groupOneGpt])
  assert.ok(listed[groupTwoShared])
  assert.equal(listed[groupRouteModelId("2", "gpt-a")], undefined)
  assert.equal(listed[groupRouteModelId("3", "shared-m")], undefined)
  assert.ok(listed["gpt-a"])
  assert.ok(listed["shared-m"])

  const entry = listed[groupTwoShared]
  assert.equal(entry.id, groupTwoShared)
  assert.equal(entry.api.id, groupTwoShared)
  assert.ok(entry.api.npm)
  assert.equal(entry.name, "shared-m · 低价")
  assert.equal(entry.rate, 0.5)

  const offFixture = await groupRouteFixture("route-user-list-off", {
    magpie: { option: (_provider, name) => name === "show_group_routes" ? false : undefined },
  })
  const offListed = await offFixture.plugin.auth.models("beiluoxi", { auth: offFixture.record() })
  assert.ok(offListed["gpt-a"])
  assert.ok(offListed["shared-m"])
  assert.equal(Object.keys(offListed).some(key => key.startsWith("blx1.")), false)
})

test("provider.models removes stale route entries and preserves custom models", async () => {
  const fixture = await groupRouteFixture("route-user-merge-1")
  const staleId = groupRouteModelId("9", "stale-model")
  const given = {
    id: "beiluoxi",
    models: {
      [staleId]: { id: "stale-model", name: "stale" },
      custom: { id: "custom", name: "custom" },
    },
  }
  const result = await fixture.plugin.provider.models(given, { auth: fixture.record() })
  assert.equal(result, given.models)
  assert.equal(given.models[staleId], undefined)
  assert.deepEqual(given.models.custom, { id: "custom", name: "custom" })
  assert.ok(given.models[groupRouteModelId("2", "shared-m")])
})

test("loader routes requests by group key without mutating group bindings or retrying across groups", async () => {
  const fixture = await groupRouteFixture("route-user-fetch-1")
  await fixture.plugin.auth.models("beiluoxi", { auth: fixture.record() })
  assert.deepEqual(fixture.record().auth.routes.groupModels["2"], ["shared-m", "gemini-2.5-pro"])
  const loader = await fixture.plugin.auth.loader(async () => fixture.record())
  assert.equal(loader.baseURL, "https://beiluoxi.top/v1")
  const groupTwoSecret = fixture.groupTwoSecret

  const openAiRoute = groupRouteModelId("2", "shared-m")
  const beforeOpenAi = fixture.upstreamCalls().length
  const openAi = await loader.fetch("https://beiluoxi.top/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer wrong-key", "x-api-key": "wrong-key" },
    body: JSON.stringify({ model: openAiRoute, stream: false, messages: [{ role: "user", content: "hi" }] }),
  })
  assert.equal(openAi.status, 200)
  assert.equal(openAi.headers.get("x-magpie-sent-model"), "shared-m")
  const openAiCalls = fixture.upstreamCalls().slice(beforeOpenAi)
  assert.equal(openAiCalls.length, 1)
  assert.equal(openAiCalls[0].path, "/v1/chat/completions")
  assert.equal(openAiCalls[0].headers.get("authorization"), `Bearer ${groupTwoSecret}`)
  assert.equal(openAiCalls[0].headers.get("x-api-key"), null)
  assert.equal(JSON.parse(openAiCalls[0].body).model, "shared-m")

  const beforeClaude = fixture.upstreamCalls().length
  const claude = await loader.fetch("https://beiluoxi.top/messages", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer wrong-key" },
    body: JSON.stringify({ model: openAiRoute, max_tokens: 16, messages: [{ role: "user", content: "hi" }] }),
  })
  assert.equal(claude.status, 200)
  assert.equal(claude.headers.get("x-magpie-sent-model"), "shared-m")
  const claudeCalls = fixture.upstreamCalls().slice(beforeClaude)
  assert.equal(claudeCalls.length, 1)
  assert.equal(claudeCalls[0].path, "/v1/messages")
  assert.equal(claudeCalls[0].headers.get("x-api-key"), groupTwoSecret)
  assert.equal(claudeCalls[0].headers.get("authorization"), `Bearer ${groupTwoSecret}`)
  assert.ok(claudeCalls[0].headers.get("anthropic-version"))
  assert.equal(JSON.parse(claudeCalls[0].body).model, "shared-m")

  const geminiRoute = groupRouteModelId("2", "gemini-2.5-pro")
  const beforeGemini = fixture.upstreamCalls().length
  const gemini = await loader.fetch(`https://beiluoxi.top/v1/models/${geminiRoute}:streamGenerateContent?alt=sse`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-goog-api-key": "wrong-key" },
    body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }),
  })
  assert.equal(gemini.status, 200)
  assert.equal(gemini.headers.get("x-magpie-sent-model"), "gemini-2.5-pro")
  const geminiCalls = fixture.upstreamCalls().slice(beforeGemini)
  assert.equal(geminiCalls.length, 1)
  assert.equal(geminiCalls[0].path, "/v1beta/models/gemini-2.5-pro:streamGenerateContent")
  assert.equal(new URL(geminiCalls[0].url).searchParams.get("alt"), "sse")
  assert.equal(geminiCalls[0].headers.get("x-goog-api-key"), groupTwoSecret)
  assert.equal(geminiCalls[0].headers.get("authorization"), `Bearer ${groupTwoSecret}`)
  assert.match(geminiCalls[0].headers.get("accept") ?? "", /text\/event-stream/)

  for (const status of [401, 403, 404]) {
    fixture.setCompletionStatus(status)
    const before = fixture.upstreamCalls().length
    const failed = await loader.fetch("https://beiluoxi.top/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: openAiRoute, messages: [] }),
    })
    assert.equal(failed.status, status)
    const attempts = fixture.upstreamCalls().slice(before)
    assert.equal(attempts.length, 1)
    assert.equal(attempts[0].headers.get("authorization"), `Bearer ${groupTwoSecret}`)
  }
  fixture.setCompletionStatus(200)

  const beforeReject = fixture.upstreamCalls().length
  await assert.rejects(
    () => loader.fetch("https://beiluoxi.top/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: groupRouteModelId("2", "gpt-a"), messages: [] }),
    }),
    /该分组线路不支持所选模型/,
  )
  assert.equal(fixture.upstreamCalls().length, beforeReject)
  assert.equal(fixture.record().auth.routes.primaryGroup, 1)
  assert.equal(fixture.record().key, fixture.groupOneSecret)
})

test("loader rejects routes for groups without a saved API key before any upstream call", async () => {
  const missingKeySecret = "mock" + "-" + "key"
  let record = {
    key: missingKeySecret,
    accountId: "route-user-missing-key",
    auth: {
      userId: "route-user-missing-key",
      routes: {
        primaryGroup: 1,
        groups: [
          { id: 1, name: "默认" },
          { id: 4, name: "缺钥组" },
        ],
        groupKeys: { "1": missingKeySecret },
        groupModels: { "1": ["gpt-a"], "4": ["gpt-a"] },
        modelGroups: { "gpt-a": ["1", "4"] },
        plaza: {},
      },
    },
  }
  const upstreamCalls = []
  const run = async (input, init = {}) => {
    const url = String(input instanceof Request ? input.url : input)
    upstreamCalls.push(url)
    return Response.json({ id: "mock", choices: [] })
  }
  const plugin = await BeiluoxiPlugin({
    client: {
      auth: {
        lock: async (_request, fn) => { await fn(record) },
        set: async ({ body }) => { record = body },
      },
    },
  }, { fetch: run })
  const loader = await plugin.auth.loader(async () => record)
  await assert.rejects(
    () => loader.fetch("https://beiluoxi.top/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: groupRouteModelId("4", "gpt-a"), messages: [] }),
    }),
    /该分组没有可用的 API Key/,
  )
  assert.equal(upstreamCalls.length, 0)
})
