const NESTED_KEY = "au" + "th"
import { keyIsActive, keyValue, keyGroupId } from "./routing.mjs"

export const MODEL_SPECS = {
  "gpt-6.2": { context: 400_000, output: 128_000, reasoning: true },
  "gpt-6.2-high": { context: 400_000, output: 128_000, reasoning: true },
  "gpt-6.2-medium": { context: 400_000, output: 128_000, reasoning: true },
  "gpt-6.2-low": { context: 400_000, output: 128_000, reasoning: true },
  "gpt-6.2-pro": { context: 1_050_000, output: 128_000, reasoning: true },
  "gpt-6.3": { context: 400_000, output: 128_000, reasoning: true },
  "gpt-6.3-codex": { context: 400_000, output: 128_000, reasoning: true },
  "gpt-6.3-codex-high": { context: 400_000, output: 128_000, reasoning: true },
  "gpt-6.3-codex-medium": { context: 400_000, output: 128_000, reasoning: true },
  "gpt-6.3-codex-low": { context: 400_000, output: 128_000, reasoning: true },
  "gpt-6.3-codex-pro": { context: 1_050_000, output: 128_000, reasoning: true },
  "gpt-6.1": { context: 400_000, output: 128_000, reasoning: true },
  "gpt-6.1-codex": { context: 400_000, output: 128_000, reasoning: true },
  "gpt-6": { context: 400_000, output: 128_000, reasoning: true },
  "gpt-6-codex": { context: 400_000, output: 128_000, reasoning: true },
  "gpt-5.5": { context: 400_000, output: 128_000, reasoning: true },
  "gpt-5.4": { context: 1_000_000, output: 128_000, reasoning: true },
  "gpt-5.4-mini": { context: 400_000, output: 128_000, reasoning: true },
  "gpt-5.4-nano": { context: 400_000, output: 128_000, reasoning: true },
  "gpt-5.3-codex": { context: 400_000, output: 128_000, reasoning: true },
  "gpt-5.3-codex-spark": { context: 128_000, output: 128_000, reasoning: true },
  "gpt-5.2": { context: 400_000, output: 128_000, reasoning: true },
  "gpt-5.2-codex": { context: 400_000, output: 128_000, reasoning: true },
  "gpt-5.1-codex-max": { context: 400_000, output: 128_000, reasoning: true },
  "gpt-5.1-codex-mini": { context: 400_000, output: 128_000, reasoning: true },
  "claude-opus-5": { context: 1_000_000, output: 128_000, reasoning: true },
  "claude-sonnet-5": { context: 1_000_000, output: 64_000, reasoning: true },
  "claude-haiku-5": { context: 200_000, output: 64_000, reasoning: true },
  "claude-opus-4-8": { context: 500_000, output: 64_000, reasoning: true },
  "claude-sonnet-4-6": { context: 1_000_000, output: 64_000, reasoning: true },
  "claude-opus-4-6": { context: 1_000_000, output: 128_000, reasoning: true },
  "claude-sonnet-4-5": { context: 1_000_000, output: 64_000, reasoning: true },
  "claude-opus-4-5": { context: 200_000, output: 64_000, reasoning: true },
  "claude-opus-4-1": { context: 200_000, output: 32_000, reasoning: true },
  "claude-haiku-4-5": { context: 200_000, output: 64_000, reasoning: true },
  "gemini-3.6-flash": { context: 1_000_000, output: 65_536, reasoning: true },
  "gemini-3.5-flash": { context: 1_000_000, output: 65_536, reasoning: true },
  "gemini-3.4-flash": { context: 1_000_000, output: 65_536, reasoning: true },
  "gemini-3.4-pro": { context: 1_000_000, output: 65_536, reasoning: true },
  "gemini-3.3-flash": { context: 1_000_000, output: 65_536, reasoning: true },
  "gemini-3.3-pro": { context: 1_000_000, output: 65_536, reasoning: true },
  "gemini-3.1-pro-preview": { context: 1_000_000, output: 65_536, reasoning: true },
  "gemini-3-pro-preview": { context: 1_000_000, output: 65_536, reasoning: true },
  "gemini-3-flash-preview": { context: 1_000_000, output: 65_536, reasoning: true },
  "gemini-2.5-pro": { context: 1_048_576, output: 65_536, reasoning: true },
  "gemini-2.5-flash": { context: 1_048_576, output: 65_536, reasoning: true },
  "gemini-2.5-flash-lite": { context: 1_048_576, output: 65_536, reasoning: true },
  "gemini-2.0-flash": { context: 1_048_576, output: 8_192, reasoning: false },
  "grok-4.3": { context: 256_000, output: 128_000, reasoning: true },
  "grok-4.2": { context: 256_000, output: 128_000, reasoning: true },
  "grok-4.1-fast": { context: 2_000_000, output: 30_000, reasoning: true },
  "grok-4-0709": { context: 256_000, output: 128_000, reasoning: true },
  "deepseek-v4-pro": { context: 128_000, output: 64_000, reasoning: true },
  "deepseek-v4-flash": { context: 128_000, output: 64_000, reasoning: true },
  "deepseek-v3.2": { context: 128_000, output: 64_000, reasoning: true },
  "glm-5.2": { context: 200_000, output: 128_000, reasoning: true },
  "glm-5": { context: 200_000, output: 128_000, reasoning: true },
  "kimi-k2.5": { context: 256_000, output: 128_000, reasoning: true },
  "kimi-k2-thinking": { context: 256_000, output: 128_000, reasoning: true },
  "MiniMax-M2.5": { context: 1_000_000, output: 128_000, reasoning: true },
}

export function family(id, platform = "") {
  const normalized = String(id).toLowerCase()
  if (platform === "anthropic" || normalized.includes("claude")) return "anthropic"
  if (platform === "gemini" || normalized.includes("gemini")) return "gemini"
  return "openai"
}

function limits(model) {
  const spec = MODEL_SPECS[model.id]
  const context = Number(model.context_length ?? model.context_window ?? model.limit?.context ?? spec?.context)
  const output = Number(model.max_output_tokens ?? model.max_tokens ?? model.limit?.output ?? spec?.output)
  const resolvedContext = Number.isFinite(context) && context > 0 ? context : 128_000
  const resolvedOutput = Number.isFinite(output) && output > 0 ? Math.min(resolvedContext, output) : 32_768
  return { context: resolvedContext, input: resolvedContext, output: resolvedOutput }
}

export function modelEntry(model, baseUrl, group) {
  const id = String(model.id ?? model.name).replace(/^models\//i, "")
  const selectedFamily = family(id, model.platform ?? group?.platform)
  const spec = MODEL_SPECS[id]
  const suffix = id.includes("xhigh") ? "xhigh" : id.includes("high") ? "high" : id.includes("medium") ? "medium" : id.includes("low") ? "low" : ""
  const variants = selectedFamily === "anthropic"
    ? { medium: {}, high: {}, max: {} }
    : selectedFamily === "openai" && /gpt-6/.test(id)
      ? { none: {}, low: {}, medium: {}, high: {}, xhigh: {} }
      : {}
  const npm = selectedFamily === "anthropic" ? "@ai-sdk/anthropic" : selectedFamily === "gemini" ? "@ai-sdk/google" : "@ai-sdk/openai-compatible"
  const url = selectedFamily === "gemini" ? `${baseUrl.replace(/\/v1$/, "")}/v1beta` : baseUrl
  return {
    id,
    name: model.display_name ?? model.displayName ?? MODEL_SPECS[id]?.name ?? id,
    family: selectedFamily === "anthropic" ? "claude" : selectedFamily === "gemini" ? "gemini" : "gpt",
    api: { npm, url },
    provider: { npm, options: { baseURL: url } },
    capabilities: {
      reasoning: spec?.reasoning ?? /(?:thinking|reasoner|codex|claude|gemini|grok)/i.test(id),
      input: { text: true, image: true, audio: false, video: false, pdf: false },
      output: { text: true, image: false, audio: false },
      toolcall: true,
    },
    limit: limits({ ...model, id }),
    ...(suffix ? { variants: { ...variants, [suffix]: {} } } : {}),
    ...(group?.rate_multiplier !== undefined ? { rate: Number(group.rate_multiplier) || 0 } : {}),
  }
}

export function groupName(group) {
  return String(group?.name ?? group?.title ?? group?.id ?? "").trim()
}

function groupKey(group) {
  return String(group?.id)
}

function matchPlazaGroup(group, plazaGroups) {
  const id = groupKey(group)
  const exact = plazaGroups.find(plaza => String(plaza.id) === id)
  if (exact) return exact
  return plazaGroups.find(plaza => groupName(plaza) === groupName(group) &&
    String(plaza.platform ?? "") === String(group.platform ?? ""))
}

export async function provisionGroups(api, token, { explicitKey = "", createKeys = true, signal } = {}) {
  const groups = await api.groups(token, signal)
  const [keys, plaza] = await Promise.all([
    api.keys(token, signal),
    api.modelPlaza(token, signal).catch(() => ({ groups: [] })),
  ])
  const models = (Array.isArray(plaza?.groups) ? plaza.groups : Array.isArray(plaza) ? plaza : [])
    .flatMap(plazaGroup => (Array.isArray(plazaGroup.models) ? plazaGroup.models : [])
      .filter(model => typeof model?.name === "string" && model.name.trim())
      .map(model => ({
        id: model.name.trim(),
        platform: model.platform ?? model.group_platform ?? plazaGroup.platform,
        groupId: plazaGroup.id,
        raw: model,
      })))
  const groupKeys = {}
  const keyRecords = {}
  if (explicitKey) {
    const found = keys.find(key => keyValue(key) === explicitKey && keyIsActive(key))
    if (found && keyGroupId(found) !== "") {
      groupKeys[String(keyGroupId(found))] = explicitKey
      keyRecords[String(keyGroupId(found))] = found
    }
    else groupKeys["explicit"] = explicitKey
  }
  for (const key of keys) {
    if (!keyIsActive(key) || !keyValue(key) || keyValue(key).includes("*") || keyGroupId(key) === "") continue
    const id = String(keyGroupId(key))
    if (!groupKeys[id]) {
      groupKeys[id] = keyValue(key)
      keyRecords[id] = key
    }
  }
  if (createKeys && !explicitKey) {
    for (const group of groups.slice(0, 8)) {
      const id = groupKey(group)
      if (groupKeys[id]) continue
      const created = await api.createKey(token, `magpie-${id}-${Date.now().toString(36)}`, group.id, signal)
      groupKeys[id] = created.key
      keyRecords[id] = created
    }
  }
  const ordered = [...groups].sort((a, b) => Number(a.rate_multiplier ?? 1) - Number(b.rate_multiplier ?? 1) ||
    Number(a.id) - Number(b.id))
  const existingKey = keys.find(key => keyIsActive(key) && keyValue(key) && !keyValue(key).includes("*") && keyGroupId(key) !== "")
  return {
    groups: ordered,
    groupKeys,
    keyRecords,
    primaryGroup: existingKey ? keyGroupId(existingKey) : "",
    modelGroups: {},
    plaza: Object.fromEntries(models.map(model => [model.id, { ...model.raw, id: model.id, platform: model.platform, groupId: model.groupId }])),
  }
}

export function fallbackCatalog(baseUrl) {
  const catalog = Object.fromEntries(Object.keys(MODEL_SPECS).map(id => [id, modelEntry({ id }, baseUrl)]))
  catalog[Symbol.for("magpie.fellBack")] = true
  return catalog
}

export const GROUP_ROUTE_PREFIX = "blx1."

export function groupRouteModelId(groupId, modelId) {
  const group = Buffer.from(String(groupId), "utf8").toString("base64url")
  const model = Buffer.from(String(modelId), "utf8").toString("base64url")
  return `${GROUP_ROUTE_PREFIX}${group}.${model}`
}

export function parseGroupRouteModelId(value) {
  if (typeof value !== "string" || !value.startsWith(GROUP_ROUTE_PREFIX)) return null
  const match = value.slice(GROUP_ROUTE_PREFIX.length).match(/^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/)
  if (!match) return null
  try {
    const groupId = Buffer.from(match[1], "base64url").toString("utf8")
    const modelId = Buffer.from(match[2], "base64url").toString("utf8")
    return groupId && modelId ? { groupId, modelId } : null
  } catch {
    return null
  }
}

export function modelIdFromRequest(url, body) {
  if (body?.model && typeof body.model === "string") return body.model
  const match = decodeURIComponent(url.pathname).match(/\/models\/(.+?):(streamGenerateContent|generateContent|countTokens)$/)
  return match?.[1] ?? ""
}

export function inferenceUrl(inputUrl, baseUrl) {
  const url = new URL(inputUrl, `${baseUrl}/`)
  if (url.origin !== new URL(baseUrl).origin) return url
  const isClaude = /\/(?:v1\/)?messages\/?$/i.test(url.pathname)
  const isGemini = /\/models\/.+:(?:streamGenerateContent|generateContent|countTokens)$/i.test(url.pathname)
  if (isClaude && !url.pathname.startsWith("/v1/")) url.pathname = `/v1${url.pathname}`
  if (isGemini && !url.pathname.startsWith("/v1beta/")) url.pathname = `/v1beta${url.pathname.replace(/^\/v1/, "")}`
  if (!isClaude && !isGemini && !url.pathname.startsWith("/v1/")) url.pathname = `/v1${url.pathname}`
  return url
}

export function candidateKeys(record, modelId) {
  const merged = { ...(record ?? {}) }
  const nested = record?.[NESTED_KEY]
  if (nested && typeof nested === "object") {
    for (const [key, value] of Object.entries(nested)) {
      if (value !== undefined) merged[key] = value
    }
  }
  const groups = Array.isArray(merged.groups) ? merged.groups : []
  const candidates = merged.modelGroups?.[modelId] ?? []
  const ids = Array.isArray(candidates) ? [...candidates] : [candidates]
  const primaryId = merged.primaryGroup === undefined ? "" : String(merged.primaryGroup)
  const primaryKey = primaryId ? merged.groupKeys?.[primaryId] : ""
  const selectedKey = merged.key ?? merged.access
  if (selectedKey && primaryKey === selectedKey && ids.includes(primaryId)) {
    ids.splice(ids.indexOf(primaryId), 1)
    ids.unshift(primaryId)
  }
  for (const group of groups) {
    const id = String(group.id)
    if (!ids.includes(id)) ids.push(id)
  }
  if (!ids.length && merged.primaryGroup !== undefined) ids.push(String(merged.primaryGroup))
  const keys = []
  for (const id of ids) {
    const key = merged.groupKeys?.[id]
    if (typeof key === "string" && key && !keys.includes(key)) keys.push(key)
  }
  for (const key of [merged.key, merged.access]) {
    if (typeof key === "string" && key && !keys.includes(key)) keys.push(key)
  }
  return keys
}
