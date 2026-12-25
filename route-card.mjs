import { randomBytes } from "node:crypto"
import { groupId, groupName, keyTail } from "./routing.mjs"

export const manageKeys = { id: "route-manage", label: "打开密钥管理页" }

function rateNumber(value) {
  if (typeof value !== "number" && !(typeof value === "string" && value.trim())) return
  const rate = Number(value)
  if (Number.isFinite(rate) && rate >= 0) return rate
}

function multiplier(value) {
  return value == null ? "倍率未知" : `×${value}`
}

function describe(group, rates) {
  const id = groupId(group)
  const name = groupName(group).replace(/\s+/g, " ").trim() || `分组 ${id}`
  const rate = multiplier(rateNumber(rates?.[id]) ?? rateNumber(group.rate_multiplier))
  const peak = group.peak_rate_enabled && group.peak_start && group.peak_end
    ? `高峰 ${group.peak_start}–${group.peak_end} ${multiplier(rateNumber(group.peak_rate_multiplier))}` : ""
  return { id, name, rate, peak, tag: "" }
}

function short(text, limit) {
  if (text.length <= limit) return text
  return text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, "") + "…"
}

function priceLabel(route) {
  return ` ${route.rate}${route.peak ? " · 分时" : ""}`
}

function label(route, prefix = "") {
  const suffix = route.tag + priceLabel(route)
  // Magpie truncates labels at 40 UTF-16 units. Keep the group ID and price intact.
  const room = 40 - prefix.length - suffix.length
  if (room < 4) return `${prefix}分组 ${route.id} · 倍率见详情${route.peak ? " · 分时" : ""}`
  return `${prefix}${short(route.name, Math.min(16, room))}${suffix}`
}

function detail(route) {
  const suffix = `${route.tag} ${route.rate}${route.peak ? `（${short(route.peak, 48)}）` : ""}`
  // Two descriptions plus the shared-key warning must fit the 300-unit prompt.
  return short(route.name, Math.min(48, 120 - suffix.length)) + suffix
}

function lines(snapshot) {
  const groups = snapshot.groups.map(group => describe(group, snapshot.rates))
  const names = new Set()
  const duplicates = new Set()
  for (const route of groups) {
    if (names.has(route.name)) duplicates.add(route.name)
    names.add(route.name)
  }
  for (const route of groups) {
    const prefixLength = route.id === snapshot.sourceId ? "切换线路 · ".length : 0
    const room = 40 - prefixLength - priceLabel(route).length
    if (duplicates.has(route.name) || route.name.length > Math.min(16, room)) {
      route.tag = ` #${route.id}`
    }
  }
  return {
    current: groups.find(route => route.id === snapshot.sourceId),
    targets: groups.filter(route => route.id !== snapshot.sourceId),
  }
}

export function routeCard(snapshot, picker) {
  if (!snapshot.activeKey) {
    return { windows: [{ name: "当前线路", display: "未匹配到当前密钥，请重新登录或刷新账号", aside: true }], actions: [manageKeys] }
  }
  const { current, targets } = lines(snapshot)
  const tail = keyTail(snapshot.currentKey)
  const windows = [{ name: "当前线路", display: `${detail(current)} · 尾号 ${tail}`, aside: true }]
  if (!targets.length) return { windows, actions: [manageKeys] }
  if (!picker) return { windows, actions: [{ id: "route-open", label: label(current, "切换线路 · ") }] }

  // Magpie keeps four actions. Leave space for Back and, when needed, Next.
  const size = targets.length > 3 ? 2 : 3
  const pages = Math.ceil(targets.length / size)
  const page = Math.min(picker.page, pages - 1)
  const visible = targets.slice(page * size, (page + 1) * size)
  const signature = JSON.stringify([snapshot.keyId, current, page, pages, visible])
  if (picker.signature !== signature) {
    picker.signature = signature
    picker.prefix = `route-${randomBytes(6).toString("hex")}`
    picker.page = page
    picker.keyId = snapshot.keyId
    picker.current = current
    picker.visible = visible
    picker.next = pages > 1 ? (page + 1) % pages : null
  }
  const actions = visible.map((target, slot) => ({
    id: `${picker.prefix}-${slot}`,
    label: label(target),
    confirm: `将密钥尾号 ${tail} 从「${detail(current)}」切换到「${detail(target)}」？共用这把密钥的工具会一起切换，可用模型可能变化。`,
  }))
  if (pages > 1) {
    actions.push({ id: `${picker.prefix}-next`, label: `${picker.next ? "下一页" : "回首页"} ${page + 1}/${pages}` })
  }
  actions.push({ id: "route-back", label: "返回" })
  windows.push({ name: "选择线路", display: `第 ${page + 1}/${pages} 页 · 共 ${targets.length} 条可选线路`, aside: true })
  return { windows, actions, picking: true }
}

export function checkSelection(snapshot, picker, target) {
  const fresh = lines(snapshot)
  const destination = fresh.targets.find(route => route.id === target.id)
  if (snapshot.currentKey !== picker.currentKey || snapshot.keyId !== picker.keyId ||
    JSON.stringify(fresh.current) !== JSON.stringify(picker.current) ||
    JSON.stringify(destination) !== JSON.stringify(target)) {
    throw new Error("密钥、分组或计费倍率已变化，请刷新账号卡片后重新选择")
  }
}
