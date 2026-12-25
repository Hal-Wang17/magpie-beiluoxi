import { randomBytes } from "node:crypto"
import { groupId, groupName, keyTail } from "./routing.mjs"

export const manageKeys = { id: "route-manage", label: "打开密钥管理页" }

// Magpie keeps four buttons. Two ranges leave space for paging and Back.
const rangeSize = 3
const pageSize = 2 * rangeSize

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

// Magpie clips the value to one column. Keep the price and group ID in the title.
function routeWindow(prefix, route) {
  return { name: `${prefix} ·${priceLabel(route)}${route.tag}`, display: route.name, aside: true }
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
    const room = 40 - priceLabel(route).length
    if (duplicates.has(route.name) || route.name.length > Math.min(16, room)) {
      route.tag = ` #${route.id}`
    }
  }
  return {
    current: groups.find(route => route.id === snapshot.sourceId),
    targets: groups.filter(route => route.id !== snapshot.sourceId),
  }
}

function rangeLabel(start, count) {
  const end = Math.min(start + rangeSize, count)
  return end === start + 1 ? String(end) : `${start + 1}–${end}`
}

export function routeCard(snapshot, picker) {
  if (!snapshot.activeKey) {
    return { windows: [{ name: "当前线路", display: "未匹配到当前密钥，请重新登录或刷新账号", aside: true }], actions: [manageKeys] }
  }
  const { current, targets } = lines(snapshot)
  const tail = keyTail(snapshot.currentKey)
  const windows = [picker && targets.length
    ? routeWindow("当前线路", current)
    : { name: "当前线路", display: `${detail(current)} · 尾号 ${tail}`, aside: true }]
  if (!targets.length) return { windows, actions: [manageKeys] }
  if (!picker) return { windows, actions: [{ id: "route-open", label: "切换线路" }] }

  const pages = Math.ceil(targets.length / pageSize)
  const page = Math.min(picker.page, pages - 1)
  const rows = targets.slice(page * pageSize, (page + 1) * pageSize)
  const grouped = targets.length > rangeSize
  const starts = [0, rangeSize].filter(start => start < rows.length)
  const offset = grouped && page === picker.page && starts.includes(picker.offset) ? picker.offset : null
  const browsing = grouped && offset === null
  const signature = JSON.stringify([snapshot.keyId, current, page, targets.length, rows, offset])
  if (picker.signature !== signature) {
    picker.signature = signature
    picker.prefix = `route-${randomBytes(6).toString("hex")}`
    picker.page = page
    picker.offset = offset
    picker.keyId = snapshot.keyId
    picker.current = current
    picker.ranges = browsing ? starts : []
    picker.visible = browsing ? [] : rows.slice(offset ?? 0, (offset ?? 0) + rangeSize)
    picker.next = browsing && pages > 1 ? (page + 1) % pages : null
  }

  const pageLabel = `第 ${page + 1}/${pages} 页`
  if (browsing) {
    windows.push({ name: "可选线路", display: `${pageLabel} · 共 ${targets.length} 条`, aside: true })
    for (const [index, route] of rows.entries()) {
      windows.push(routeWindow(index + 1, route))
    }
    const actions = picker.ranges.map(start => ({
      id: `${picker.prefix}-range-${start}`,
      label: `选 ${rangeLabel(start, rows.length)}`,
    }))
    if (picker.next !== null) {
      actions.push({ id: `${picker.prefix}-next`, label: picker.next ? "下一页" : "回首页" })
    }
    actions.push({ id: "route-back", label: "返回" })
    return { windows, actions, picking: true }
  }

  const actions = picker.visible.map((target, slot) => ({
    id: `${picker.prefix}-${slot}`,
    label: label(target, grouped ? `${offset + slot + 1}. ` : ""),
    confirm: `将密钥尾号 ${tail} 从「${detail(current)}」切换到「${detail(target)}」？共用这把密钥的工具会一起切换，可用模型可能变化。`,
  }))
  if (grouped) {
    windows.push({ name: "选择线路", display: `${pageLabel} · 本页 ${rangeLabel(offset, rows.length)} 号`, aside: true })
    actions.push({ id: `${picker.prefix}-list`, label: "返回列表" })
  } else {
    actions.push({ id: "route-back", label: "返回" })
  }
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
