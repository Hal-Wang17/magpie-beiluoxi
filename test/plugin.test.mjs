import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import BeiluoxiPlugin from "../index.mjs"
import { provisionGroups, inferenceUrl, candidateKeys, modelEntry } from "../models.mjs"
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
  assert.equal(pkg.version, "0.4.4")
  assert.equal(pkg.magpie.name, "北洛API")
  assert.equal(pkg.repository.url, "git+https://github.com/Hal-Wang17/magpie-beiluoxi.git")
  assert.ok(pkg.files.includes("routing.mjs"))
  assert.ok(pkg.files.includes("route-card.mjs"))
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

function routeFixture({ modelError = false, id = 1, balance = 1, progress = 1 } = {}) {
  const groups = [
    { id: 1, name: "默认", rate_multiplier: 1 },
    { id: 2, name: "低价", rate_multiplier: 0.8 },
    { id: 3, name: "高速", rate_multiplier: 2 },
  ]
  const rates = { 2: 0.5 }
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
      return ok({ id, email: `demo-${id}@example.test`, balance })
    },
    "/api/v1/groups/available": (_url, request) => {
      if (!authorized(request)) return Response.json({ success: false, error: "expired" }, { status: 401 })
      return ok(groups)
    },
    "/api/v1/groups/rates": () => ok(rates),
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
      return ok({ today: "2026-12-24", claimed: true, weekly_bonus: { progress } })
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
    groups,
    rates,
    changeGroup(value) { keyGroup = value },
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

test("refresh removes v0.3.0 route entries and keeps ordinary models, aliases and fallback state", async () => {
  const fixture = routeFixture()
  const plugin = await fixture.plugin
  assert.ok(!plugin.auth.options.some(option => option.key === "show_group_routes"))
  const legacyId = "blx1.Mg.Z3B0LTUuMg"
  const configured = { models: {
    [legacyId]: { name: "old group" },
    old: { id: legacyId },
    oldAlias: { api: { id: legacyId } },
    custom: { id: "blx1.custom", api: { id: "gpt-5.2" } },
  } }
  const listed = await plugin.provider.models(configured, { auth: fixture.record() })
  assert.equal(configured.models, listed)
  assert.deepEqual(Object.keys(listed).sort(), ["custom", "gpt-5.2"])
  assert.equal(listed["gpt-5.2"].name.includes(" · "), false)

  const offline = await BeiluoxiPlugin({}, { fetch: async () => { throw new Error("offline") } })
  const cached = await offline.provider.models({ models: { [legacyId]: {} } }, { auth: fixture.record() })
  assert.deepEqual(Object.keys(cached), ["gpt-5.2"])
  assert.equal(cached[Symbol.for("magpie.fellBack")], true)
})

test("stale route selections fail locally before any model call or group change", async () => {
  const fixture = routeFixture()
  const plugin = await fixture.plugin
  const loader = await plugin.auth.loader(fixture.record)
  const legacyId = "blx1.Mg.Z3B0LTUuMg"
  const chatUrl = "https://beiluoxi.top/v1/chat/completions"
  const body = JSON.stringify({ model: legacyId })
  const expected = /线路模型已停用.*刷新模型列表/
  await assert.rejects(loader.fetch(chatUrl, { body }), expected)
  await assert.rejects(loader.fetch(chatUrl, { body: Buffer.from(body) }), expected)
  await assert.rejects(loader.fetch(new Request(chatUrl, { method: "POST", body })), expected)
  await assert.rejects(loader.fetch(chatUrl, { body: JSON.stringify({ request: { model: legacyId } }) }), expected)
  const geminiUrl = "https://beiluoxi.top/v1beta/models/blx1%2EMg%2EZ3B0LTUuMg:streamGenerateContent?alt=sse"
  await assert.rejects(loader.fetch(geminiUrl, { body: JSON.stringify({ model: "gpt-5.2" }) }), expected)
  assert.deepEqual(fixture.network.calls, [])
  assert.deepEqual(fixture.updates, [])
})

async function openPicker(plugin, getAuth) {
  await plugin.auth.action(getAuth, {}, { id: "route-open" })
  return plugin.auth.usage(getAuth)
}

function routeWindows(card) {
  const start = card.windows.findIndex(w => w.name.startsWith("当前线路"))
  assert.ok(start === 0 || start === 2, "expected up to one full account row before the picker")
  return card.windows.slice(start)
}

async function pickRoute(plugin, getAuth, name) {
  const card = await openPicker(plugin, getAuth)
  const row = card.windows.find(window => /^[1-6] · /.test(window.name) && window.display === name)
  assert.ok(row, `missing route window ${name}`)
  const button = card.actions.find(action => action.label === `选 ${row.name[0]}`)
  assert.ok(button?.confirm, `missing route ${name}`)
  return button
}

test("the account card shows rates, selects a route by number and restores the original route", async () => {
  const fixture = routeFixture()
  const plugin = await fixture.plugin
  const getAuth = fixture.record
  const usage = await plugin.auth.usage(getAuth)
  assert.match(usage.windows.find(window => window.name === "当前线路").display, /默认 ×1 · 尾号 rent/)
  assert.deepEqual(usage.actions.map(button => button.label), ["切换线路", "立即签到"])
  await assert.rejects(() => plugin.auth.action(getAuth, {}, { id: "open-checkin" }), /未知操作/)
  const progress = usage.windows.find(window => window.name === "七日签到")
  assert.deepEqual(progress, { name: "七日签到", amount: 1, limit: 7, used: 100 / 7, unit: "天", aside: true })
  const picker = await openPicker(plugin, getAuth)
  assert.deepEqual(picker.actions.map(button => button.label), ["选 1", "选 2", "返回"])
  assert.deepEqual(routeWindows(picker).slice(2, 4).map(w => [w.name, w.display]), [["1 · ×0.5", "低价"], ["2 · ×2", "高速"]])
  assert.deepEqual((await plugin.auth.usage(getAuth)).actions, picker.actions)
  const high = picker.actions[1]
  assert.match(high.confirm, /尾号 rent.*默认 ×1.*高速 ×2.*共用/)
  assert.doesNotMatch(JSON.stringify(picker), /sk-current|sk-other/)
  assert.deepEqual(fixture.updates, [])
  await assert.rejects(() => plugin.auth.action(getAuth, {}, { id: "unknown" }), /未知操作/)
  const result = await plugin.auth.action(getAuth, {}, { id: high.id })
  assert.match(result.message, /高速/)
  assert.deepEqual(fixture.updates, [{ group_id: 3 }])
  assert.equal(fixture.record().auth.routes.primaryGroup, 3)
  assert.equal(fixture.record().auth.keyId, 8)
  assert.equal(fixture.record().auth.routes.groupKeys["3"], "sk-current")
  assert.equal(fixture.record().auth.routes.groupKeys["2"], "sk-other")
  assert.equal(candidateKeys(fixture.record(), "gpt-5.2")[0], "sk-current")
  const updated = await plugin.auth.usage(getAuth)
  assert.equal(updated.actions[0].label, "切换线路")
  assert.deepEqual(updated.windows.slice(0, 3), usage.windows.slice(0, 3))
  assert.match(updated.windows.find(window => window.name === "当前线路").display, /高速 ×2/)
  await assert.rejects(() => plugin.auth.action(getAuth, {}, high), /失效/)
  const original = await pickRoute(plugin, getAuth, "默认")
  const restored = await plugin.auth.action(getAuth, {}, original)
  assert.match(restored.message, /默认/)
  assert.deepEqual(fixture.updates, [{ group_id: 3 }, { group_id: 1 }])
})

test("route windows and confirmations distinguish duplicate and long names within Magpie's limits", async () => {
  const fixture = routeFixture()
  const plugin = await fixture.plugin
  fixture.groups[2].name = "低价"
  const card = await openPicker(plugin, fixture.record)
  assert.deepEqual(card.actions.map(action => action.label), ["选 1", "选 2", "返回"])
  assert.deepEqual(routeWindows(card).slice(2, 4).map(w => w.name), ["1 · ×0.5 #2", "2 · ×2 #3"])
  assert.match(card.actions[0].confirm, /低价 #2 ×0.5/)

  fixture.rates[2] = Number.MAX_VALUE
  for (const group of fixture.groups) {
    Object.assign(group, {
      name: "线路" + "\u{1f680}".repeat(40) + group.id,
      rate_multiplier: Number.MAX_VALUE,
      peak_rate_enabled: true,
      peak_start: "08:00",
      peak_end: "20:00",
      peak_rate_multiplier: Number.MAX_VALUE,
    })
  }
  const updated = await plugin.auth.usage(fixture.record)
  const rows = routeWindows(updated).slice(2)
  for (const [i, action] of updated.actions.slice(0, 2).entries()) {
    assert.equal(action.label, `选 ${i + 1}`)
    assert.ok(rows[i].name.includes(`#${i + 2}`))
    assert.equal(rows[i].display, fixture.groups[i + 1].name)
    assert.ok(action.label.length <= 40 && action.label.isWellFormed())
    assert.ok(action.confirm.length <= 300 && action.confirm.isWellFormed())
    assert.ok(action.confirm.includes(`#${i + 2}`))
    assert.match(action.confirm, /高峰 08:00–20:00.*共用/)
  }
  await plugin.auth.action(fixture.record, {}, updated.actions.at(-1))
  const current = await plugin.auth.usage(fixture.record)
  assert.equal(current.actions[0].label, "切换线路")
  assert.ok(current.windows.find(window => window.name === "当前线路").display.isWellFormed())
  assert.deepEqual(fixture.updates, [])
})

test("the compact picker keeps real meters above the routes and restores the account on Back", async () => {
  for (const account of [{}, { balance: 0, progress: 0 }, { balance: null }, { progress: null }, { balance: null, progress: null }]) {
    const fixture = routeFixture(account)
    fixture.groups.push(...Array.from({ length: 4 }, (_, i) => ({ id: i + 4, name: `分组${i + 4}`, rate_multiplier: 1 })))
    const plugin = await fixture.plugin
    const before = await plugin.auth.usage(fixture.record)
    const card = await openPicker(plugin, fixture.record)
    const routes = routeWindows(card)
    assert.deepEqual(routes.map(w => w.name), [
      "当前线路 · ×1", "可选线路",
      "1 · ×0.5", "2 · ×2",
      "3 · ×1", "4 · ×1",
      "5 · ×1", "6 · ×1",
    ])
    const meters = card.windows.slice(0, card.windows.length - routes.length)
    const expected = account.balance === null && account.progress === null ? [] : [
      account.balance === null ? "每日签到" : "账户余额",
      account.progress === null ? "每日签到" : "七日签到",
    ]
    assert.deepEqual(meters.map(w => w.name), expected)
    for (const meter of meters) {
      const original = before.windows.find(w => w.name === meter.name)
      assert.deepEqual(meter, meter.name === "每日签到" ? original : { ...original, family: meter.name })
    }
    if (account.balance === 0) assert.equal(meters[0].balance, 0)
    if (account.progress === 0) assert.equal(meters[1].used, 0)
    await plugin.auth.action(fixture.record, {}, card.actions.at(-1))
    assert.deepEqual(await plugin.auth.usage(fixture.record), before)
  }
})

test("37 routes keep full names and visible rates across six full pages and a single last entry", async () => {
  const fixture = routeFixture()
  const plugin = await fixture.plugin
  const getAuth = fixture.record
  const click = button => plugin.auth.action(getAuth, {}, button)
  fixture.groups.push(
    { id: 365, name: "客服Pro-全模型专供不降智版超长分组", rate_multiplier: 0.12 },
    { id: 366, name: "GPT-Pro【企业】", rate_multiplier: 0.25 },
    ...Array.from({ length: 33 }, (_, i) => ({ id: i + 5, name: `线路${i + 5}`, rate_multiplier: 1 })),
  )
  let card = await openPicker(plugin, getAuth)
  const first = card.actions[0]
  const seen = []
  for (let page = 1; page <= 7; page++) {
    const routes = routeWindows(card)
    assert.deepEqual(routes.slice(0, 2).map(w => w.name), ["当前线路 · ×1", "可选线路"])
    assert.equal(routes[0].display, "默认")
    assert.equal(routes[1].display, `第 ${page}/7 页 · 共 37 条`)
    const rows = routes.filter(window => /^[1-6] · /.test(window.name))
    assert.equal(rows.length, page === 7 ? 1 : 6)
    assert.deepEqual(rows, routes.slice(2, 2 + rows.length))
    assert.deepEqual(rows.map(row => Number(row.name[0])), rows.map((_, i) => i + 1))
    seen.push(...rows.map(row => row.display))
    const labels = page === 7 ? ["选 1", "回首页", "返回"] : ["选 1–3", "选 4–6", "下一页", "返回"]
    assert.deepEqual(card.actions.map(button => button.label), labels)
    assert.ok(card.actions.every(button => !button.confirm))
    if (page === 1) {
      assert.deepEqual(rows.slice(0, 4).map(row => row.name), ["1 · ×0.5", "2 · ×2", "3 · ×0.12 #365", "4 · ×0.25"])
      assert.equal(rows[2].display, "客服Pro-全模型专供不降智版超长分组")
      assert.equal(rows[3].display, "GPT-Pro【企业】")
      await assert.rejects(() => click({ id: first.id.replace(/range-0$/, "0") }), /失效/)
    }
    await click(card.actions.at(-2))
    await assert.rejects(() => click(first), /失效/)
    card = await plugin.auth.usage(getAuth)
  }
  assert.deepEqual(seen, fixture.groups.slice(1).map(group => group.name))
  assert.notEqual(card.actions[0].id, first.id)
  assert.equal(card.actions[0].label, first.label)
  await click(card.actions.at(-1))
  await assert.rejects(() => click(card.actions[1]), /失效/)
  assert.equal((await plugin.auth.usage(getAuth)).actions[0].id, "route-open")
  assert.deepEqual(fixture.updates, [])
})

test("both three-route ranges keep long names in the grid and Back in the numbered action bar", async () => {
  const fixture = routeFixture()
  const plugin = await fixture.plugin
  const click = button => plugin.auth.action(fixture.record, {}, button)
  fixture.groups.splice(1, 2,
    { id: 337, name: "GPT【特惠组】速度优质/质量优先直连", rate_multiplier: 0.039 },
    { id: 338, name: "GPT 砸盘（备用）90缓", rate_multiplier: 0.055 },
    { id: 380, name: "GPT不降智-全模型【砸盘】（直连）", rate_multiplier: 0.055 },
    { id: 4, name: "快速", rate_multiplier: 0.2 },
    { id: 5, name: "长文本", rate_multiplier: 0.6 },
    { id: 6, name: "通用", rate_multiplier: 1.2 },
  )
  let list = await openPicker(plugin, fixture.record)
  assert.deepEqual(routeWindows(list).slice(2, 5).map(w => w.name), ["1 · ×0.039 #337", "2 · ×0.055", "3 · ×0.055 #380"])
  for (const start of [0, 3]) {
    await click(list.actions[start / 3])
    const card = await plugin.auth.usage(fixture.record)
    const numbers = [start + 1, start + 2, start + 3]
    assert.deepEqual(card.actions.map(button => button.label), [...numbers.map(n => `选 ${n}`), "返回列表"])
    const routes = routeWindows(card)
    assert.deepEqual(routes.slice(2, 5), routeWindows(list).slice(2 + start, 5 + start))
    assert.deepEqual(routes[5], { name: "密钥尾号", display: "rent", aside: true })
    assert.deepEqual(card.windows.slice(0, 2), list.windows.slice(0, 2))
    for (const [slot, number] of numbers.entries()) {
      const group = fixture.groups[number]
      assert.equal(routes[slot + 2].display, group.name)
      assert.ok(card.actions[slot].confirm.includes(group.name))
      assert.ok(card.actions[slot].confirm.includes(`×${group.rate_multiplier}`))
    }
    assert.equal(card.actions.at(-1).confirm, undefined)
    await click(card.actions.at(-1))
    const restored = await plugin.auth.usage(fixture.record)
    assert.deepEqual(restored.windows, list.windows)
    list = restored
  }
  assert.deepEqual(fixture.updates, [])
})

test("a range opens numbered choices on its own page, supports Back and writes only the confirmed group", async () => {
  const fixture = routeFixture()
  const plugin = await fixture.plugin
  const getAuth = fixture.record
  const click = button => plugin.auth.action(getAuth, {}, button)
  fixture.groups.push(...Array.from({ length: 9 }, (_, i) => ({ id: i + 4, name: `分组${i + 4}`, rate_multiplier: 0 })))
  const first = await openPicker(plugin, getAuth)
  await click(first.actions[2])
  const second = await plugin.auth.usage(getAuth)
  assert.deepEqual(second.actions.map(button => button.label), ["选 1–3", "选 4–5", "回首页", "返回"])
  await click(second.actions[1])
  const choices = await plugin.auth.usage(getAuth)
  assert.deepEqual(choices.actions.map(button => button.label), ["选 4", "选 5", "返回列表"])
  assert.deepEqual(routeWindows(choices).slice(2), routeWindows(second).slice(5, 7))
  assert.equal(choices.windows[0].name, "账户余额")
  assert.match(choices.actions[1].confirm, /默认 ×1.*分组12 ×0/)
  assert.deepEqual((await plugin.auth.usage(getAuth)).actions, choices.actions)
  await assert.rejects(() => click(second.actions[0]), /失效/)
  await assert.rejects(() => click({ id: choices.actions[0].id.replace(/-0$/, "-next") }), /失效/)
  await click(choices.actions.at(-1))
  const again = await plugin.auth.usage(getAuth)
  assert.deepEqual(again.windows, second.windows)
  await assert.rejects(() => click(choices.actions[1]), /失效/)
  await click(again.actions[1])
  const selection = await plugin.auth.usage(getAuth)
  assert.deepEqual(fixture.updates, [])
  await click(selection.actions[1])
  assert.deepEqual(fixture.updates, [{ group_id: 12 }])
  assert.equal((await plugin.auth.usage(getAuth)).actions[0].label, "切换线路")
})

test("refresh handles a single remaining route and changes in the number of pages or ranges", async () => {
  const fixture = routeFixture()
  const plugin = await fixture.plugin
  const getAuth = fixture.record
  const click = button => plugin.auth.action(getAuth, {}, button)
  fixture.groups.push({ id: 4, name: "备用" })
  const direct = await openPicker(plugin, getAuth)
  assert.deepEqual(direct.actions.map(button => button.label), ["选 1", "选 2", "选 3", "返回"])
  assert.deepEqual(routeWindows(direct)[4], { name: "3 · 倍率未知", display: "备用", aside: true })
  fixture.groups.push({ id: 5, name: "长文", rate_multiplier: 0 })
  const grouped = await plugin.auth.usage(getAuth)
  assert.deepEqual(grouped.actions.map(button => button.label), ["选 1–3", "选 4", "返回"])
  await assert.rejects(() => click(direct.actions[0]), /失效/)
  fixture.groups.push({ id: 6, name: "通用" }, { id: 7, name: "备用二" }, { id: 8, name: "末条" })
  const first = await plugin.auth.usage(getAuth)
  await assert.rejects(() => click(grouped.actions[1]), /失效/)
  await click(first.actions[2])
  const last = await plugin.auth.usage(getAuth)
  assert.deepEqual(last.actions.map(button => button.label), ["选 1", "回首页", "返回"])
  await click(last.actions[0])
  const single = await plugin.auth.usage(getAuth)
  assert.deepEqual(single.actions.map(button => button.label), ["选 1", "返回列表"])
  assert.deepEqual(routeWindows(single)[2], { name: "1 · 倍率未知", display: "末条", aside: true })
  assert.equal(single.windows[0].name, "账户余额")
  assert.match(single.actions[0].confirm, /末条 倍率未知/)
  fixture.groups.pop()
  const shrunk = await plugin.auth.usage(getAuth)
  assert.deepEqual(shrunk.actions.map(button => button.label), ["选 1–3", "选 4–6", "返回"])
  await assert.rejects(() => click(single.actions[0]), /失效/)
  await click(shrunk.actions[1])
  const secondRange = await plugin.auth.usage(getAuth)
  fixture.groups.splice(4)
  const restored = await plugin.auth.usage(getAuth)
  assert.deepEqual(restored.actions.map(button => button.label), direct.actions.map(button => button.label))
  await assert.rejects(() => click(secondRange.actions[0]), /失效/)
  assert.deepEqual(fixture.updates, [])
})

test("rechecks the source, target, peak rate and personalized rate before writing", async () => {
  const fixture = routeFixture()
  const plugin = await fixture.plugin
  const getAuth = fixture.record
  Object.assign(fixture.groups[1], { peak_rate_enabled: true, peak_start: "18:00", peak_end: "21:00", peak_rate_multiplier: 1.2 })
  const low = await pickRoute(plugin, getAuth, "低价")
  assert.equal(low.label, "选 1")
  assert.equal(routeWindows(await plugin.auth.usage(getAuth))[2].name, "1 · ×0.5 · 分时")
  assert.match(low.confirm, /高峰 18:00–21:00 ×1.2/)
  fixture.rates[2] = 0.75
  await assert.rejects(() => plugin.auth.action(getAuth, {}, low), /倍率已变化/)
  const refreshed = (await plugin.auth.usage(getAuth)).actions[0]
  assert.notEqual(refreshed.id, low.id)
  assert.match(refreshed.confirm, /×0.75/)
  fixture.groups[1].peak_rate_multiplier = 2
  await assert.rejects(() => plugin.auth.action(getAuth, {}, refreshed), /倍率已变化/)
  const changed = (await plugin.auth.usage(getAuth)).actions[0]
  fixture.changeGroup(3)
  await assert.rejects(() => plugin.auth.action(getAuth, {}, changed), /已变化/)
  fixture.changeGroup(1)
  fixture.groups.splice(1, 1)
  await assert.rejects(() => plugin.auth.action(getAuth, {}, changed), /已变化/)
  assert.deepEqual(fixture.updates, [])
})

test("different accounts cannot submit each other's choices and duplicate clicks only write once", async () => {
  const fixture = routeFixture()
  const plugin = await fixture.plugin
  const getAuth = fixture.record
  const another = () => ({ ...getAuth(), accountId: "another@example.test", auth: { ...getAuth().auth, userId: 42 } })
  const low = await pickRoute(plugin, getAuth, "低价")
  const high = await pickRoute(plugin, another, "高速")
  await assert.rejects(() => plugin.auth.action(another, {}, low), /失效/)
  await assert.rejects(() => plugin.auth.action(getAuth, {}, high), /失效/)
  await plugin.auth.action(another, {}, { id: "route-back" })
  const [first, second] = await Promise.allSettled([
    plugin.auth.action(getAuth, {}, low), plugin.auth.action(getAuth, {}, low),
  ])
  assert.equal(first.status, "fulfilled")
  assert.match(second.reason.message, /请勿重复操作/)
  assert.deepEqual(fixture.updates, [{ group_id: 2 }])
})

test("stale choices expire or close when the active key changes", async t => {
  const fixture = routeFixture()
  const plugin = await fixture.plugin
  const getAuth = fixture.record
  const start = Date.now()
  const now = t.mock.method(Date, "now", () => start)
  const choice = await pickRoute(plugin, getAuth, "低价")
  now.mock.mockImplementation(() => start + 300_001)
  await assert.rejects(() => plugin.auth.action(getAuth, {}, choice), /失效/)
  assert.equal((await plugin.auth.usage(getAuth)).actions[0].id, "route-open")
  const otherChoice = await pickRoute(plugin, getAuth, "高速")
  getAuth().key = "sk-other"
  await assert.rejects(() => plugin.auth.action(getAuth, {}, otherChoice), /失效/)
  assert.deepEqual(fixture.updates, [])
})

test("group switching renews a 401 session and survives consecutive failures", async () => {
  const fixture = routeFixture()
  fixture.setExpires(Date.now() + 3_600_000)
  fixture.expireBeforeUpdate()
  const plugin = await fixture.plugin
  const getAuth = async () => fixture.record()
  const low = await pickRoute(plugin, getAuth, "低价")
  await plugin.auth.action(getAuth, {}, low)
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
  const high = await pickRoute(plugin, getAuth, "高速")
  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(() => plugin.auth.action(getAuth, {}, high), /mock failure/)
  }
  assert.deepEqual(fixture.updates, [{ group_id: 2 }])
})

test("a rejected renewed token is refreshed again before the group update is retried", async () => {
  const fixture = routeFixture()
  fixture.setExpires(Date.now() + 3_600_000)
  fixture.expireRenewedBeforeUpdate()
  const plugin = await fixture.plugin
  const getAuth = async () => fixture.record()
  const low = await pickRoute(plugin, getAuth, "低价")
  const outcome = await plugin.auth.action(getAuth, {}, low)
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
  const low = await pickRoute(plugin, getAuth, "低价")
  const result = await plugin.auth.action(getAuth, {}, low)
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
  assert.equal(usage.windows.some(window => window.name === "七日签到"), false)
  assert.equal(usage.actions.find(action => action.id === "route-manage").label, "打开密钥管理页")
  const confirmation = await plugin.auth.action(async () => webRecord, {}, { id: "route-manage" })
  assert.equal(confirmation.url, "https://beiluoxi.xyz/keys")
  const keyOnly = { key: "sk-only", auth: { userId: "key:only" } }
  const keyUsage = await plugin.auth.usage(async () => keyOnly)
  assert.ok(keyUsage.windows.some(window => window.name === "分组线路"))
  assert.deepEqual(keyUsage.actions.map(action => action.id), ["route-manage"])
  const fallback = await plugin.auth.action(async () => keyOnly, {}, { id: "route-manage" })
  assert.equal(fallback.url, "https://beiluoxi.xyz/keys")
})
