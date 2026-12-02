/**
 * 回访 —— 「这件事，N 分钟后再补一句」。
 * ============================================================================
 * 干什么：抽卡时事件自带 `afterMin`（分钟），就登记一条待办；到点直接喊一次注入。
 *         它是**全硬**的：到点就抽，不看权重门槛、不看免打扰、不看限流——
 *         跟「定时抽卡」一个脾气（2026-12-02 用户定）。
 *         用的还是**同一张卡**：不重抽事件、不重复加分、不重复扣分，只把话头再说一遍。
 *
 * 什么时候用：插件启动时 `createAftercare()` 一次；tick 通过 `scheduleAfter` 落单。
 * 什么时候别用：别拿它替代定时抽卡（那是 `schedule.mjs`，走拍子）；也别拿它做循环——
 *         回访轮不会再排回访。
 *
 * 常见坑：
 *   ① 待办要跨进程活着，落 `$D:\...\poke\after-pending.json`，先写 .tmp 再 rename；
 *   ② 关机期间到点的那条**不补**：启动时已经晚于 `at + GRACE_MS` 就丢掉，
 *      免得开一次机把攒下的回访一次性喷出来；
 *   ③ 会话没在跑时注入会自然返回 `inject-not-running`，不重排、不重试。
 * ============================================================================
 */
import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

/** 迟到多久还算数（超过就当错过，不补） */
export const GRACE_MS = 10 * 60_000

const msgOf = (e) => (e && e.message ? e.message : String(e))

/** 回访要「还是那一张卡」：把抽到时那件事的样子一起存下来（卡删了也认得） */
function readEvent(x) {
  if (!x || typeof x !== 'object') return null
  return {
    id: String(x.id || ''),
    label: String(x.label || ''),
    hint: typeof x.hint === 'string' ? x.hint : '',
    adapter: String(x.adapter || 'chat'),
    cost: x.cost === null || x.cost === undefined ? null : Number(x.cost),
  }
}

function readItems(file) {
  if (!existsSync(file)) return []
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'))
    const list = Array.isArray(raw) ? raw : Array.isArray(raw?.items) ? raw.items : []
    return list
      .filter((x) => x && typeof x.sessionId === 'string' && Number.isFinite(Number(x.at)))
      .map((x) => ({
        sessionId: x.sessionId, at: Number(x.at),
        eventId: String(x.eventId || ''), text: typeof x.text === 'string' ? x.text : '',
        event: readEvent(x.event),
      }))
  } catch {
    return []
  }
}

function writeItems(file, items) {
  const tmp = file + '.tmp'
  writeFileSync(tmp, JSON.stringify({ items }, null, 2) + '\n', 'utf8')
  renameSync(tmp, file)
}

/**
 * @param {object} o
 * @param {string} o.home   数据目录（<$DSH_HOME>/poke）
 * @param {(it:{sessionId:string,eventId:string})=>Promise<any>} o.onFire  到点时干什么
 */
export function createAftercare({ home, onFire, log = () => {}, now = Date.now }) {
  const file = join(home, 'after-pending.json')
  try { mkdirSync(home, { recursive: true }) } catch { /* 目录已存在 */ }

  let items = readItems(file)
  const timers = new Map()
  const keyOf = (it) => it.sessionId + '@' + it.at
  let stopped = false

  const save = () => {
    try { writeItems(file, items) } catch (e) { log('warn', '回访待办存盘失败：' + msgOf(e)) }
  }

  const drop = (it) => {
    items = items.filter((x) => keyOf(x) !== keyOf(it))
    const t = timers.get(keyOf(it))
    if (t) { clearTimeout(t); timers.delete(keyOf(it)) }
    save()
  }

  const arm = (it) => {
    if (stopped) return
    const k = keyOf(it)
    if (timers.has(k)) return
    const wait = Math.max(0, it.at - now())
    const t = setTimeout(() => {
      timers.delete(k)
      items = items.filter((x) => keyOf(x) !== k)
      save()
      Promise.resolve()
        .then(() => onFire({ sessionId: it.sessionId, eventId: it.eventId, text: it.text || '', event: it.event || null }))
        .catch((e) => log('warn', '回访出错：' + msgOf(e)))
    }, wait)
    if (typeof t.unref === 'function') t.unref()
    timers.set(k, t)
  }

  return {
    /** 排一条；已经在同一时刻就不重复排 */
    schedule({ sessionId, at, eventId = '', text = '', event = null }) {
      if (stopped || !sessionId) return false
      const when = Number(at)
      if (!Number.isFinite(when) || when <= now()) return false
      const it = {
        sessionId: String(sessionId), at: when,
        eventId: String(eventId || ''), text: String(text || ''),
        event: readEvent(event),
      }
      if (items.some((x) => keyOf(x) === keyOf(it))) return true
      items = items.concat([it])
      save()
      arm(it)
      return true
    },

    /** 启动时重挂：过点的（超过宽限）直接丢，没到点的接着等 */
    restore() {
      if (stopped) return { armed: 0, dropped: 0 }
      let dropped = 0
      const keep = []
      for (const it of items) {
        if (it.at + GRACE_MS <= now()) { dropped++; continue }
        keep.push(it)
      }
      items = keep
      save()
      for (const it of items) arm(it)
      if (dropped) log('info', '回访：' + dropped + ' 条错过太久，丢了')
      if (items.length) log('info', '回访：重挂 ' + items.length + ' 条')
      return { armed: items.length, dropped }
    },

    list() { return items.slice().sort((a, b) => a.at - b.at) },

    stop() {
      stopped = true
      for (const t of timers.values()) clearTimeout(t)
      timers.clear()
    },
  }
}
