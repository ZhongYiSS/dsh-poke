/**
 * 事件池 —— 插件「都做些什么」的清单。
 * ============================================================================
 * 事件池不只说话，也可以是刷视频 / 找图片 / 上网看看…
 * 要能勾选、能调概率、**总数加起来 100%**。
 *
 * 所以这里的 weight 是「份数」，任意正整数；UI 上显示的是归一化后的百分比，
 * 加起来永远是 100 —— 改任何一项，其余按比例跟着变，不会出现 103%。
 *
 * 事件只需要**注入一个词**，怎么做让会话自己想办法。
 * 所以默认 hint 全空；hint 是留给自己填的一句补充（设置页里每个事件下面），
 * 留空就只把 label 递给会话。
 * ============================================================================
 */

/** 默认事件池（10 个槽位，开着的合计 100 份）。
 *  **默认词全空**，只有「第一次初始化」才把 SEED_LABEL 填进配置里 ——
 *  下载下来就是填好的样子（好改），但空词就是「用户清掉了」，不许自动补回去。
 *  「唱首歌」要多装一套歌声引擎，默认关着，用户配好再打开。 */
export const EVENT_POOL = [
  // bonus 默认 0：扣分已经是每件事自己的事，加分要加就自己填（负数也行）
  { id: 'chat',   label: '', weight: 24, bonus: 0, adapter: 'chat',   hint: '' },
  { id: 'video',  label: '', weight: 18, bonus: 0, adapter: 'bili',   hint: '' },
  { id: 'meme',   label: '', weight: 10, bonus: 0, adapter: 'meme',   hint: '' },
  { id: 'image',  label: '', weight: 10, bonus: 0, adapter: 'image',  hint: '' },
  { id: 'voice',  label: '', weight: 8,  bonus: 0, adapter: 'voice',  hint: '' },
  { id: 'web',    label: '', weight: 8,  bonus: 0, adapter: 'web',    hint: '' },
  { id: 'joke',   label: '', weight: 8,  bonus: 0, adapter: 'chat',   hint: '' },
  { id: 'memory', label: '', weight: 6,  bonus: 0, adapter: 'memory', hint: '' },
  { id: 'remind', label: '', weight: 8,  bonus: 0, adapter: 'remind', hint: '' },
  { id: 'sing',   label: '', weight: 5,  bonus: 0, adapter: 'sing',   hint: '', enabled: false },
]

/** 第一次初始化时写进配置的词（写进去之后就跟用户手填的一样，随便改） */
export const SEED_LABEL = {
  chat: '聊天',
  video: '发个视频',
  meme: '发表情包',
  image: '找张图',
  voice: '发个语音',
  web: '上网看看',
  joke: '讲个笑话',
  memory: '翻个旧账',
  remind: '提醒我',
  sing: '唱首歌',
}

/** 装好就填好的那一份（只有新建配置时用得到） */
export function seedPool() {
  return EVENT_POOL.map((e) => ({ ...e, label: SEED_LABEL[e.id] || '' }))
}

/** 词最长多少字 */
export const LABEL_MAX = 20

/** 这个事件算不算「活着」：开着、有份数、而且填了词 */
export function isLive(e) {
  return e.enabled !== false && Number(e.weight) > 0 && String(e.label || '').trim() !== ''
}

/** 补充那句最长多少字 */
export const HINT_MAX = 80

/** 单个事件最多扣多少（防止手滑写成 4000） */
export const COST_MAX = 500
/** 扣分能填到多负：负数 = 加分（-100 就是加 100） */
export const COST_MIN = -100

/** 「几分钟后再说一句」最长多久（0 = 不说） */
export const AFTER_MAX = 1440

/** 回访手写那句最长多少字（0 = 不手写，再说一遍同一张卡） */
export const AFTER_TEXT_MAX = 500

/** 抽中这个事件扣多少权重；返回 null = 用方案的默认扣分（releaseBase） */
export function eventCost(e) {
  const n = Number(e && e.cost)
  if (e == null || e.cost === null || e.cost === undefined || e.cost === '') return null
  if (!Number.isFinite(n)) return null
  // 负数不是脏数据，是「加分」：-5 就是加 5
  return Math.max(COST_MIN, Math.min(COST_MAX, n))
}

/** 回访时手写的那句；空串 = 不手写，用同一张卡的话头 */
export function eventAfterText(e) {
  const t = typeof e?.afterText === 'string' ? e.afterText.trim() : ''
  return t === '' ? '' : t.slice(0, AFTER_TEXT_MAX)
}

/** 抽中这个事件后多少分钟再补一句；0 = 不补 */
export function eventAfterMin(e) {
  const n = Number(e && e.afterMin)
  if (!Number.isFinite(n) || n <= 0) return 0
  return Math.min(AFTER_MAX, Math.round(n))
}

/** 归一化成百分比（禁用、没份数、没词的项 percent = 0） */
export function normalizePercent(pool = EVENT_POOL) {
  const on = pool.filter(isLive)
  const total = on.reduce((s, e) => s + Number(e.weight), 0) || 1
  return pool.map((e) => ({
    ...e,
    percent: isLive(e) ? Math.round((Number(e.weight) / total) * 1000) / 10 : 0,
  }))
}

/** 按份数抽一个；没有可用事件（没词也算不可用）时返回 null */
export function drawEvent(pool = EVENT_POOL, rnd = Math.random) {
  const on = pool.filter(isLive)
  if (!on.length) return null
  const total = on.reduce((s, e) => s + Number(e.weight), 0)
  let r = rnd() * total
  for (const e of on) {
    r -= Number(e.weight)
    if (r <= 0) return e
  }
  return on[on.length - 1]
}

/** 按 id 找 */
export function eventById(pool, id) {
  return pool.find((e) => e.id === id) || null
}

/** 把存盘的 pool 和默认池合并（新版本加了事件也不会丢） */
export function mergePool(saved) {
  if (!Array.isArray(saved) || !saved.length) return EVENT_POOL.map((e) => ({ ...e, enabled: e.enabled !== false }))
  const byId = new Map(saved.map((e) => [e.id, e]))
  const merged = EVENT_POOL.map((e) => {
    const s = byId.get(e.id)
    return s
      ? {
        ...e,
        // 存盘里的词优先；存的是空串就保持空——空 = 用户自己清掉了，不替她补回来
        label: (typeof s.label === 'string' && s.label.trim()) ? s.label.trim().slice(0, LABEL_MAX) : e.label,
        weight: Number(s.weight) > 0 ? Number(s.weight) : e.weight,
        enabled: s.enabled !== false,
        bonus: Number.isFinite(Number(s.bonus)) ? Number(s.bonus) : e.bonus,
        // 0.4.0：每件事自己扣多少、几分钟后再说一句（没填就回落到方案默认 / 不补）
        cost: eventCost(s),
        afterMin: eventAfterMin(s),
        afterText: eventAfterText(s),
        // 自己填的补充要留住（默认池里是空的）
        hint: typeof s.hint === 'string' ? s.hint.slice(0, HINT_MAX) : e.hint,
      }
      : { ...e, enabled: e.enabled !== false }
  })
  // 用户自己加的事件（没有内置定义）也留着
  for (const s of saved) {
    if (!EVENT_POOL.some((e) => e.id === s.id) && s.id) {
      merged.push({
        id: s.id,
        label: String(s.label || s.id).trim().slice(0, LABEL_MAX),
        weight: Number(s.weight) || 1,
        bonus: Number(s.bonus) || 0,
        cost: eventCost(s),
        afterMin: eventAfterMin(s),
        afterText: eventAfterText(s),
        adapter: s.adapter || 'chat',
        hint: typeof s.hint === 'string' ? s.hint.slice(0, HINT_MAX) : '',
        enabled: s.enabled !== false,
      })
    }
  }
  return merged
}
