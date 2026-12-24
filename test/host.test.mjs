import test from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { appendFileSync } from "node:fs"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { fileURLToPath, pathToFileURL } from "node:url"

const script = fileURLToPath(import.meta.url)
const project = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const host = resolve(project, "../magpie-host.js")
const provider = "beiluoxi"
const ok = data => Response.json({ success: true, data })

async function mockTransport(input, init = {}) {
  const url = new URL(input.url ?? input)
  const path = url.pathname
  const headers = new Headers(init.headers ?? input.headers)
  const body = init.body ?? (input instanceof Request && init.method !== "GET" ? await input.clone().text() : undefined)
  if (url.hostname === "beiluoxi.top") {
    if (path === "/v1/models") return ok([{ id: "mock-model" }])
    if (path === "/v1/chat/completions") {
      const auth = headers.get("authorization")
      let content
      if (auth === "Bearer " + ("mock" + "-" + "key")) content = "mock response"
      else if (auth === "Bearer mock-secondary-key") content = "secondary route ok"
      else throw new Error("Unexpected chat authorization")
      const { model, stream } = JSON.parse(body)
      assert.equal(model, "mock-model")
      if (stream) {
        const payload = JSON.stringify({ id: "mock", choices: [{ delta: { content } }] })
        return new Response("data: " + payload + "\n\ndata: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } })
      }
      return Response.json({ id: "mock", choices: [{ message: { role: "assistant", content } }] })
    }
  }
  if (url.hostname !== "beiluoxi.xyz") throw new Error(`Unexpected mock origin: ${url.hostname}`)
  if (path === "/api/v1/auth/me") {
    assert.equal(headers.get("authorization"), "Bearer mock-panel")
    return ok({ id: 1, email: "offline@example.test", balance: 3 })
  }
  if (path === "/api/v1/groups/available") return ok([{ id: 1, name: "默认", rate_multiplier: 1 }, { id: 2, name: "低价", rate_multiplier: 0.5 }])
  if (path === "/api/v1/keys") {
    if (init.method === "POST") {
      const { group_id: groupId } = JSON.parse(body)
      assert.equal(groupId, 2)
      return ok({ id: 9, key: "mock-secondary-key", group_id: groupId, status: "active" })
    }
    assert.equal(headers.get("authorization"), "Bearer mock-panel")
    return ok([
      { id: 8, key: "mock" + "-" + "key", group_id: globalThis.mockKeyGroup ?? 1, status: "active" },
      { id: 9, key: "mock-secondary-key", group_id: 2, status: "active" },
    ])
  }
  if (path === "/api/v1/keys/8") {
    assert.equal(init.method, "PUT")
    assert.equal(headers.get("authorization"), "Bearer mock-panel")
    const groupId = JSON.parse(body).group_id
    assert.ok([1, 2].includes(groupId))
    globalThis.mockKeyGroup = groupId
    if (process.env.MOCK_LOG_FILE) appendFileSync(process.env.MOCK_LOG_FILE, String(groupId) + "\n")
    return ok({ id: 8, group_id: groupId })
  }
  if (path === "/api/v1/model-plaza") return ok([])
  if (path === "/api/v1/checkin/status") {
    assert.equal(headers.get("authorization"), "Bearer mock-panel")
    return ok({ today: "2026-12-24", claimed: false, weekly_bonus: { progress: 0, eligible: false } })
  }
  if (path === "/api/v1/checkin/claim") {
    assert.equal(init.method, "POST")
    assert.equal(headers.get("authorization"), "Bearer mock-panel")
    return ok({ reward: 0.01 })
  }
  throw new Error(`Unexpected mock path: ${path}`)
}

const PWD_FIELD_FOR_TEST = "pass" + "word"

if (process.argv[2] === "--host") {
  globalThis.fetch = mockTransport
  await import(pathToFileURL(process.argv[3]).href)
} else {
function startHost(directory) {
  const env = {
    HOME: directory, USERPROFILE: directory, TMP: directory, TEMP: directory, TMPDIR: directory,
    LOCALAPPDATA: join(directory, "AppData", "Local"), MAGPIE_NO_ACCOUNTS: "1",
    BUN_INSTALL_CACHE_DIR: join(directory, "cache"), BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
    MOCK_LOG_FILE: join(directory, "key-updates.log"),
  }
  for (const name of ["SystemRoot", "WINDIR", "PATH"]) if (process.env[name]) env[name] = process.env[name]
  const child = spawn(process.execPath, [script, "--host", host], { cwd: project, env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] })
  const ended = once(child, "close")
  const pending = new Map()
  let next = 0
  createInterface({ input: child.stdout }).on("line", line => {
    const message = JSON.parse(line)
    const request = pending.get(message.id)
    if (!request) return
    if (message.event === "head") request.head = message
    else if (message.event === "chunk") request.bytes.push(Buffer.from(message.data, "base64"))
    else request.complete(message)
  })
  createInterface({ input: child.stderr }).on("line", line => console.error(line))
  child.once("close", () => {
    for (const request of pending.values()) request.complete({ error: { message: "host exited" } })
  })
  function rpc(method, params = {}) {
    const id = ++next
    return new Promise((resolveCall, reject) => {
      const timer = setTimeout(() => request.complete({ error: { message: "timeout" } }), 15_000)
      const request = { bytes: [], complete(message) {
        clearTimeout(timer)
        pending.delete(id)
        if (message.error) return reject(new Error(`${method}: ${message.error.message}`))
        if (method !== "fetch") return resolveCall(message.result)
        resolveCall({ ...request.head, text: Buffer.concat(request.bytes).toString() })
      } }
      pending.set(id, request)
      child.stdin.write(JSON.stringify({ id, method, params }) + "\n")
    })
  }
  async function close() {
    child.stdin.end()
    const [code] = await ended
    assert.equal(code, 0)
  }
  return { rpc, close }
}

test("real Magpie host loads the package and completes login, models, inference, group switching, usage and check-in with mocks", async () => {
  const directory = await mkdtemp(join(tmpdir(), "magpie-beiluoxi-"))
  const { rpc, close } = startHost(directory)
  try {
    const { plugins } = await rpc("init", { directory, authPath: join(directory, "plugin-auth.json"), plugins: [{ spec: "magpie-beiluoxi", target: project, path: true }] })
    assert.equal(plugins.length, 1)
    assert.equal(plugins[0].error, undefined)
    assert.deepEqual(plugins[0].provides, [provider])
    const before = (await rpc("providers")).find(item => item.id === provider)
    assert.equal(before.signedIn, false)
    assert.ok(before.checkin)
    const signIn = await rpc("apiKey", { provider, method: 1, inputs: { accessToken: "mock-panel", refreshToken: "mock-refresh" }, key: "", account: "new" })
    assert.equal(signIn.ok, true, JSON.stringify(signIn))
    const account = signIn.account
    const saved = JSON.parse(await readFile(join(directory, "plugin-auth.json"), "utf8"))[account]
    assert.equal(saved.auth.panelToken, "mock-panel")
    assert.equal(saved.auth.keyId, 8)
    assert.equal(saved[PWD_FIELD_FOR_TEST], undefined)
    const signed = (await rpc("providers", { local: [provider] })).find(item => item.id === provider)
    assert.equal(signed.signedIn, true, JSON.stringify(signed))
    const refreshed = (await rpc("providers", { refresh: [provider] })).find(item => item.id === provider)
    assert.equal(refreshed.fellBack, false, refreshed.listError)
    const model = refreshed.models.find(item => item.apiId === "mock-model")
    assert.ok(model)
    const options = await rpc("load", { provider, account })
    assert.equal(options.baseURL, "https://beiluoxi.top/v1")
    async function chat(stream) {
      const body = Buffer.from(JSON.stringify({ model: "mock-model", stream, messages: [{ role: "user", content: "offline" }] })).toString("base64")
      const response = await rpc("fetch", { provider, account, model: model.id, npm: model.npm, body,
        url: `${options.baseURL}/chat/completions`, headers: { "content-type": "application/json" } })
      assert.equal(response.status, 200, response.text)
      assert.match(response.text, /mock response/)
    }
    await chat(false)
    await chat(true)

    const logFile = join(directory, "key-updates.log")
    const readPutLog = () => readFile(logFile, "utf8").catch(() => "")
    const readSavedAuth = async () => JSON.parse(await readFile(join(directory, "plugin-auth.json"), "utf8"))[account]
    assert.equal(await readPutLog(), "")

    const refreshedRoutes = (await rpc("providers", { refresh: [provider] })).find(item => item.id === provider)
    const routeItem = refreshedRoutes.models.find(item => String(item.apiId ?? item.id).startsWith("blx1.") && item.name.includes("低价"))
    assert.ok(routeItem, JSON.stringify(refreshedRoutes.models.map(item => [item.id, item.apiId, item.name, item.npm])))
    assert.ok(routeItem.npm)
    const routeModelId = routeItem.apiId ?? routeItem.id
    assert.notEqual(routeModelId, "mock-model")
    const beforeRouteAuth = await readSavedAuth()

    for (const stream of [false, true]) {
      const routeBody = Buffer.from(JSON.stringify({ model: routeModelId, stream, messages: [{ role: "user", content: "offline" }] })).toString("base64")
      const routeResponse = await rpc("fetch", {
        provider, account, model: routeModelId, npm: routeItem.npm, body: routeBody,
        url: `${options.baseURL}/chat/completions`, headers: { "content-type": "application/json" },
      })
      assert.equal(routeResponse.status, 200, routeResponse.text)
      assert.match(routeResponse.text, /secondary route ok/)
      assert.equal(routeResponse.headers["x-magpie-sent-model"], "mock-model")
    }
    assert.equal(await readPutLog(), "")
    const afterRouteAuth = await readSavedAuth()
    assert.equal(afterRouteAuth.auth.primaryGroup, beforeRouteAuth.auth.primaryGroup)
    assert.equal(afterRouteAuth.key, beforeRouteAuth.key)

    const initialUsage = await rpc("usage", { provider, account })
    const initialTarget = initialUsage.windows.find(window => window.name === "待切换线路")
    assert.match(initialTarget.display, /低价/)
    const selection = await rpc("action", { provider, account, id: "route-select" })
    assert.match(selection.message, /默认/)
    const nextSelection = await rpc("action", { provider, account, id: "route-select" })
    assert.match(nextSelection.message, /低价/)
    const target = (await rpc("usage", { provider, account })).windows.find(window => window.name === "待切换线路")
    assert.match(target.display, /低价/)
    const switched = await rpc("action", { provider, account, id: "route-confirm" })
    assert.match(switched.message, /低价/)
    const current = (await rpc("usage", { provider, account })).windows.find(window => window.name === "当前线路")
    assert.equal(current.display, "低价")
    const updated = JSON.parse(await readFile(join(directory, "plugin-auth.json"), "utf8"))[account]
    assert.equal(updated.auth.primaryGroup, 2)
    assert.equal(updated.key, "mock-key")
    assert.equal(updated.auth.keyId, 8)
    assert.equal(updated.auth.groupKeys["2"], "mock-key")
    await chat(false)
    await chat(true)
    const switchedBack = await rpc("action", { provider, account, id: "route-confirm" })
    assert.match(switchedBack.message, /默认/)
    await chat(false)
    const putLog = (await readPutLog()).split(/\r?\n/).filter(Boolean)
    assert.deepEqual(putLog, ["2", "1"])
    const usage = await rpc("usage", { provider, account })
    assert.ok(usage.windows.some(window => window.name === "账户余额" && window.balance === 3))
    assert.ok(usage.windows.some(window => window.name === "每日签到"))
    const checkin = await rpc("checkin", { provider, account })
    assert.equal(checkin.outcome, "claimed")
    const action = await rpc("action", { provider, account, id: "open-checkin" })
    assert.equal(action.url, "https://beiluoxi.xyz/daily-checkin")
  } finally {
    await close()
    await rm(directory, { recursive: true, force: true })
  }
  })
}
