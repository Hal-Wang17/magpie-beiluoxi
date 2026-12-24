import { amount } from "./client.mjs"

export const REWARD_MIN = 0.01
export const REWARD_MAX = 0.10
export const WEEKLY_MIN = 0.20
export const WEEKLY_MAX = 0.30

export function parseLocalDay(value) {
  if (value instanceof Date) return value.getTime()
  if (typeof value === "number" && Number.isFinite(value)) return value < 1e11 ? value * 1000 : value
  const text = String(value ?? "").trim()
  if (!/^\d{4}-\d{2}-\d{2}/.test(text)) {
    const timestamp = Date.parse(text)
    return Number.isFinite(timestamp) ? timestamp : undefined
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    const [year, month, day] = text.split("-").map(Number)
    return Date.UTC(year, month - 1, day, -8)
  }
  const timestamp = Date.parse(/(?:Z|[+-]\d{2}:?\d{2})$/i.test(text) ? text : `${text}+08:00`)
  return Number.isFinite(timestamp) ? timestamp : undefined
}

export function computeStreak(status) {
  const progress = status?.weekly_bonus?.progress
  if (typeof progress === "number" && Number.isFinite(progress)) return Math.max(0, Math.floor(progress))
  const dates = Array.isArray(status?.checkin_dates) ? status.checkin_dates : []
  const days = new Set()
  for (const date of dates) {
    const timestamp = parseLocalDay(date)
    if (timestamp == null) continue
    const shifted = new Date(timestamp + 8 * 3600_000)
    days.add(`${shifted.getUTCFullYear()}-${shifted.getUTCMonth() + 1}-${shifted.getUTCDate()}`)
  }
  let streak = 0
  const reference = parseLocalDay(status?.last_claimed_date ?? status?.today)
  const cursor = reference == null ? new Date() : new Date(reference + 8 * 3600_000)
  while (days.has(`${cursor.getUTCFullYear()}-${cursor.getUTCMonth() + 1}-${cursor.getUTCDate()}`)) {
    streak++
    cursor.setUTCDate(cursor.getUTCDate() - 1)
    if (streak > 3660) break
  }
  return streak
}

export function beijingDate(value = new Date()) {
  const shifted = new Date(new Date(value).getTime() + 8 * 3600_000)
  return `${shifted.getUTCFullYear()}-${String(shifted.getUTCMonth() + 1).padStart(2, "0")}-${String(shifted.getUTCDate()).padStart(2, "0")}`
}

export function mapCheckinStatus(status) {
  const data = status && typeof status === "object" ? status : {}
  const weekly = data.weekly_bonus && typeof data.weekly_bonus === "object" ? data.weekly_bonus : {}
  const progress = typeof weekly.progress === "number" && Number.isFinite(weekly.progress)
    ? Math.max(0, Math.floor(weekly.progress)) : computeStreak(data)
  const checkedIn = data.claimed === true || data.checked_in === true
  return {
    checkedIn,
    streak: progress,
    progress,
    weeklyAvailable: weekly.eligible === true || weekly.available === true,
    weeklyClaimed: weekly.claimed_this_week === true || weekly.claimed === true,
    weeklyClaimedDate: typeof weekly.claimed_date === "string" ? weekly.claimed_date : "",
    lastCheckinDate: typeof data.last_claimed_date === "string" ? data.last_claimed_date : "",
    serverDate: typeof data.today === "string" ? data.today : beijingDate(data.server_time ?? new Date()),
    active: data.active !== false,
    reason: checkedIn ? "already_claimed" : undefined,
    balance: data.balance == null ? null : amount(data.balance),
  }
}

export function statusMessage(status) {
  if (!status) return "状态暂不可用"
  const mapped = mapCheckinStatus(status)
  if (!mapped.active) return "签到活动未开启"
  if (!mapped.checkedIn) return "今日待签到 · 已连续签到 " + mapped.progress + " 天"
  return "今日已签到 · 七日进度 " + mapped.progress + "/7"
}

export function rewardMessage(report) {
  if (report.outcome === "claimed") {
    const daily = report.dailyCredit > 0 ? "每日奖励 $" + report.dailyCredit.toFixed(2) : "今日已签到"
    return report.weeklyCredit > 0
      ? daily + "，七日奖励 $" + report.weeklyCredit.toFixed(2) + "，七日进度已清零"
      : daily + "，当前七日进度 " + report.streak + "/7"
  }
  if (report.outcome === "done") return "今日已签到，七日进度 " + report.streak + "/7"
  if (report.outcome === "ineligible") return "当前登录方式不支持签到，请使用浏览器网页登录或网页令牌登录"
  if (report.outcome === "inactive") return "北洛API 签到活动未开启"
  if (report.outcome === "expired") return "北洛API 网页会话已过期，请重新登录"
  return report.message || "北洛API 签到失败，请稍后重试"
}

function alreadyClaimed(error) {
  const text = String(error?.reason ?? error?.code ?? error?.message ?? "").toLowerCase()
  return /already[_ ]?claimed|already[_ ]?checked|already[_ ]?checkin|already/.test(text) ||
    text.includes("已签到") || text.includes("已领取") || text.includes("今日已") || text.includes("本周已")
}

function isWeeklyError(error) {
  const text = String(error?.reason ?? error?.code ?? error?.message ?? "").toLowerCase()
  return text.includes("weekly") || text.includes("week") || text.includes("周") || text.includes("七日")
}

export async function fetchCheckin(api, token, signal) {
  return mapCheckinStatus(await api.checkinStatus(token, signal))
}

export async function claimRewards(api, token, {
  autoCheckin = true,
  autoWeekly = true,
  signal,
} = {}) {
  const fail = error => Object.assign(new Error(`北洛API 签到失败：${error?.message ?? error}`), { outcome: "failed" })
  if (!token) return { outcome: "ineligible", credit: 0, streak: 0, message: rewardMessage({ outcome: "ineligible" }) }
  let status
  try { status = await api.checkinStatus(token, signal) }
  catch (error) {
    if ([401, 403, 404].includes(error?.status)) return {
      outcome: error.status === 401 ? "failed" : error.status === 404 ? "inactive" : "ineligible",
      credit: 0, streak: 0, message: error.status === 401 ? "请重新登录北洛API" : "当前账号无法签到",
      ...(error.status === 401 ? { signIn: "expired" } : {}),
    }
    throw fail(error)
  }
  let mapped = mapCheckinStatus(status)
  if (!mapped.active) return { outcome: "inactive", credit: 0, streak: mapped.progress, message: rewardMessage({ outcome: "inactive" }) }
  let dailyCredit = 0
  let weeklyCredit = 0
  if (autoCheckin && !mapped.checkedIn) {
    try {
      const claimed = await api.checkinClaim(token, signal)
      dailyCredit = claimed?.already_claimed === true ? 0 : amount(claimed?.reward ?? claimed?.credit, "签到奖励")
    } catch (error) {
      if (error?.status === 401) return { outcome: "failed", signIn: "expired", credit: 0, streak: mapped.progress, message: "请重新登录北洛API" }
      if (error?.status === 404) return { outcome: "inactive", credit: 0, streak: mapped.progress, message: rewardMessage({ outcome: "inactive" }) }
      else throw fail(error)
    }
  }
  if (autoWeekly) {
    try {
      mapped = mapCheckinStatus(await api.checkinStatus(token, signal))
      if (mapped.weeklyAvailable && !mapped.weeklyClaimed) {
        const claimed = await api.weeklyBonusClaim(token, signal)
        weeklyCredit = claimed?.already_claimed === true ? 0 : amount(claimed?.reward ?? claimed?.credit ?? claimed?.bonus, "七日签到奖励")
        mapped = mapCheckinStatus(await api.checkinStatus(token, signal))
      }
    } catch (error) {
      if (error?.status === 401) return { outcome: "failed", signIn: "expired", credit: dailyCredit + weeklyCredit, streak: mapped.progress, message: "请重新登录北洛API" }
      if (error?.status !== 404 && !(alreadyClaimed(error) && isWeeklyError(error))) throw fail(error)
    }
  }
  const credit = Math.round((dailyCredit + weeklyCredit) * 10000) / 10000
  const outcome = credit > 0 ? "claimed" : "done"
  const report = { outcome, credit, dailyCredit, weeklyCredit, streak: mapped.progress, until: `${mapped.serverDate}T23:59:59+08:00`, checkinPage: "https://beiluoxi.xyz/daily-checkin" }
  return { ...report, message: rewardMessage(report) }
}

export const runCheckin = (api, token, options = {}) => claimRewards(api, token, {
  autoCheckin: options.autoCheckin ?? options.manual ?? true,
  autoWeekly: options.autoWeeklyBonus ?? true,
  signal: options.signal,
})
