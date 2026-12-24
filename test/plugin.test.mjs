import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import BeiluoxiPlugin from "../index.mjs"
import { provisionGroups, inferenceUrl, candidateKeys, modelEntry } from "../models.mjs"
import { claimRewards, parseLocalDay } from "../rewards.mjs"
import { webSessions, sessionFromTokens, PWD_FIELD } from "../session.mjs"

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
  assert.equal(pkg.version, "0.1.1")
  assert.equal(pkg.magpie.name, "北洛API")
})
