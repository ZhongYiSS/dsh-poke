/**
 * 定时抽卡 —— 「每天固定时刻硬抽一发」这张表。
 * ============================================================================
 * 干什么：把方案里那串 `HH:MM` 洗成能用的时刻表，再回答两个问题——
 *         ①现在到点了没（`dueSlot`）②这一档今天抽过没有（`fired` 里记着）。
 *         它**不抽卡、不注入、不记账**，只算「该轮到谁」。
 *
 * 什么时候用：`lib/tick.mjs` 每一拍（每分钟）问一次；`lib/config.mjs` 洗配置时
 *         用 `parseTimes` 把用户敲的乱格式归一。
 * 什么时候别用：别拿它判「能不能说话」——权重、免打扰、限流都在 tick 里，
 *         定时是**硬抽**（到点就抽，免打扰和限流都不管），
 *         所以这里返回 `null` 就等于「这一拍按平常那套闸门走」。
 *
 * 常见坑：
 *   ① 去重按「日期 + 时刻」算（`slotKey`），只按 HH:MM 存的话第二天就再也不抽了。
 *   ② 电脑关着错过的那一档：`lateMin > CATCHUP_MIN` 只记账补个 `missed`，**不补抽**——
 *      否则一开机会把昨天欠的一串全补出来。
 *   ③ `scheduleScope: 'first'` 时「抽过没有」记在方案共用的一本账（`_sched:<方案id>`）里，
 *      不记在会话桶里，否则同一时刻几个会话各抽一发。
 * ============================================================================
 */

/** 一张表最多几个时刻（再多也没人看） */
export const TIMES_MAX = 12

/** 迟到超过这么多分钟就算错过，不补抽 */
export const CATCHUP_MIN = 30

const HHMM_RE = /^([01]?\d|2[0-3])\s*[:：]\s*([0-5]\d)$/

/**
 * 把用户敲的时刻洗成 `['09:00','21:30']`（去重、升序）。
 * 接受数组，也接受 `'9:00, 21:30 07:00'` 这种一串。
 */
export function parseTimes(raw) {
  const list = Array.isArray(raw) ? raw : String(raw ?? '').split(/[,，;；\s]+/)
  const out = []
  for (const item of list) {
    const m = HHMM_RE.exec(String(item ?? '').trim())
    if (!m) continue
    const key = String(Number(m[1])).padStart(2, '0') + ':' + m[2]
    if (!out.includes(key)) out.push(key)
  }
  out.sort()
  return out.slice(0, TIMES_MAX)
}

/** 今天这一档的时间戳（本地时钟） */
export function slotAt(now, hhmm) {
  const [h, m] = String(hhmm).split(':').map(Number)
  const d = new Date(now)
  d.setHours(h || 0, m || 0, 0, 0)
  return d.getTime()
}

/** 这一档的唯一记号：`2026-11-30 21:00` */
export function slotKey(now, hhmm) {
  const d = new Date(now)
  const pad = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hhmm}`
}

/**
 * 现在有没有该抽的一档。
 * @returns {{slotId:string, at:number, hhmm:string, lateMin:number, missed:boolean}|null}
 */
export function dueSlot(profile, fired, now) {
  if (!profile || profile.scheduleEnabled !== true) return null
  const times = Array.isArray(profile.scheduleTimes) ? profile.scheduleTimes : []
  if (times.length === 0) return null
  const done = new Set(Array.isArray(fired) ? fired : [])
  for (const hhmm of times) {
    const at = slotAt(now, hhmm)
    const slotId = slotKey(now, hhmm)
    if (done.has(slotId) || now < at) continue
    const lateMin = Math.floor((now - at) / 60_000)
    return { slotId, at, hhmm, lateMin, missed: lateMin > CATCHUP_MIN }
  }
  return null
}

/** 记下这一档抽过了（只留最近几十条，别让账本无限长） */
export function markFired(fired, slotId, keep = 60) {
  const arr = Array.isArray(fired) ? fired.slice() : []
  arr.push(String(slotId))
  return arr.slice(-Math.max(4, keep))
}

/** 面板上显示用：`09:00 · 21:30`，空表就说「没排」 */
export function timesText(times) {
  const list = Array.isArray(times) ? times : []
  return list.length === 0 ? '没排时刻' : list.join(' · ')
}
