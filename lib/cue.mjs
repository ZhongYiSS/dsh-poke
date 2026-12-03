/**
 * 话头模板 —— 可自行修改、改完能预览。
 * ============================================================================
 * 插件对会话说的**唯一一句话**由这里拼出来。红线还是那条：
 * 只说「什么时候、手上有什么」，正文一个字都不代写。
 *
 * 模板里能用的占位符（设置页里也照这张表提示，改完两边别忘同步）：
 *   {{mode}}    这套配置的名字（日常 / 主动 …）
 *   {{period}}  时段（深夜 / 上午 / 傍晚 …）
 *   {{count}}   今天第几次主动开口
 *   {{ago}}     「，上次是 40 分钟前」；没有上一次就整段空
 *   {{who}}     这次发给谁（私聊 某人 / 群 某个群 …）
 *   {{w}}       现在的权重（整数）
 *   {{line}}    这一轮的由头：事件页里那个事件填的词
 *   {{label}}   同 {{line}}（老写法）
 *   {{candidates}} 备好的候选列表（视频 / 消息 …），没有就整段空
 *   {{note}}    备注（追聊、来料这些临时说明）
 *
 * 一行里只有占位符、而占位符渲染成空 → 这一行整行去掉（不留空行）。
 * ============================================================================
 */

export const CUE_MAX = 4000

/**
 * 固定尾注：**2026-12-02 起为空**。
 * 发送不归抽卡机管，末尾多一句她也藏不住；权重在开口那一刻按 releaseBase 扣，
 * 不再读回复里的评分——所以这里一句都不加，话头渲染出来是什么就是什么。
 */
export const FIXED_FOOTER = []

/** 抽卡轮额外压的一句：不再需要，留空（与 FIXED_FOOTER 一起作废） */
export const TICK_FOOTER = []

/**
 * 老配置里带的机制说明句 → 剥掉（[HOLD]、[SCORE] 都算）。
 * 只剥这一句，同一行上别的字（比如「不用交代来路…」）留着——那是用户自己的选择。
 */
const LEGACY_RE = /(?:不想发就写\s*\[HOLD\]|另起一行写\s*\[SCORE[^\]]*\])[^。]*。?/gi
const MARK_RE = /\[(?:HOLD|SCORE\b)[^\]]*\][^。]*。?/gi
export function stripFixed(template) {
  const out = []
  for (const raw of String(template ?? '').split(/\r?\n/)) {
    if (!/\[(?:HOLD|SCORE)/i.test(raw)) { out.push(raw); continue }
    const cleaned = raw.replace(LEGACY_RE, '').replace(MARK_RE, '').replace(/\s+$/, '')
    // 这一行本来就是在讲标记 → 整行不要；行上还有别的话就留着
    if (cleaned.trim() === '') continue
    out.push(cleaned)
  }
  return out.join('\n')
}

/** 默认话头：一段「现在几点、今天第几次」的场景 + 这一轮的由头 + 可选补充。 */
const LEGACY_DEFAULT = [
  '[抽卡]（{{period}} · 今天第 {{count}} 次{{ago}}）',
  '',
  '{{line}}',
  '{{hint}}',
  '{{candidates}}',
  '{{note}}',
].join('\n')

export const DEFAULT_CUE = {
  template: [
    '[抽卡]（{{period}} · 今天第 {{count}} 次{{ago}}）',
    '',
    '{{line}}',
    '{{hint}}',
    '{{candidates}}',
    '{{note}}',
    '',
    '（这条是你突然想这么做才说的。）',
  ].join('\n'),
  // 候选列表默认不另起标题——上一行的台词已经带冒号了，再来一个「手上这些：」就叠了
  candidatesTitle: '',
  empty: '（这次没备到料，自己决定干什么。）',
}

/** 设置页照这张表写提示 */
export const PLACEHOLDERS = [
  { key: '{{mode}}', desc: '这套配置的名字', example: '日常' },
  { key: '{{period}}', desc: '现在的时段', example: '深夜' },
  { key: '{{count}}', desc: '今天第几次主动开口', example: '3' },
  { key: '{{ago}}', desc: '上次多久前（没有就空）', example: '，上次是 40 分钟前' },
  { key: '{{who}}', desc: '这次发给谁', example: '私聊 某人' },
  { key: '{{w}}', desc: '现在的权重（整数）', example: '63' },
  { key: '{{line}}', desc: '这一轮的由头：事件页里那个事件填的「词」（追聊 / 来料是插件自带的一句）', example: '去b站找个视频' },
  { key: '{{label}}', desc: '同 {{line}}（老写法，两个一样）', example: '去b站找个视频' },
  { key: '{{hint}}', desc: '那个事件下面你自己填的补充（没填就空）', example: '补充：挑短的' },
  { key: '{{candidates}}', desc: '备好的候选（视频 / 消息），没有就整段空', example: '手上这些：\n- 标题 · UP · 3:20' },
  { key: '{{note}}', desc: '插件临时加的一句（追聊 / 来料），平时空', example: '他那边有点动静：' },
]

const s = (v, max) => {
  const t = String(v ?? '')
  return t.length > max ? t.slice(0, max) : t
}

/** 把一份 cue 洗干净（缺的补默认、坏的当默认、超长的截断） */
export function normalizeCue(raw) {
  const r = raw && typeof raw === 'object' ? raw : {}
  // 两条机制说明是固定尾巴，模板里不许留（老配置里那两句在这儿剥掉）
  const given = String(r.template ?? DEFAULT_CUE.template)
  // 2026-12-03：默认话头末尾多了一句「突然想这么做」——没改过的老配置跟着升级
  const tpl = stripFixed(given === LEGACY_DEFAULT ? DEFAULT_CUE.template : given).replace(/\n+$/, '')
  return {
    template: tpl.slice(0, CUE_MAX) || DEFAULT_CUE.template,
    candidatesTitle: r.candidatesTitle === undefined ? DEFAULT_CUE.candidatesTitle : s(r.candidatesTitle, 40),
    empty: r.empty === undefined ? DEFAULT_CUE.empty : s(r.empty, 120),
  }
}

/** 话头最多几套（跟方案/池一个量级） */
export const CUE_SETS_MAX = 12

/** 新话头 id：c1、c2…（空位优先，删了再加也不会撞） */
export function newCueId(list) {
  const used = new Set((Array.isArray(list) ? list : []).map((c) => String(c?.id ?? '')))
  for (let i = 1; i <= 999; i += 1) if (!used.has('c' + i)) return 'c' + i
  return 'c' + ((Array.isArray(list) ? list.length : 0) + 1)
}

/** 洗一套带名字的话头：名字空就叫「未命名」 */
export function normalizeCueSet(raw, fallbackId = '') {
  const r = raw && typeof raw === 'object' ? raw : {}
  return {
    id: String(r.id ?? '').trim().slice(0, 40) || fallbackId || '',
    name: String(r.name ?? '').trim().slice(0, 24) || '未命名',
    ...normalizeCue(r),
  }
}

/** 多套话头；老配置只有一份 cue → 包成一套「默认」 */
export function normalizeCues(rawList, legacyCue) {
  const list = Array.isArray(rawList) ? rawList : []
  if (!list.length) return [{ id: 'c1', name: '默认', ...normalizeCue(legacyCue) }]
  const out = []
  const ids = new Set()
  for (const item of list) {
    const c = normalizeCueSet(item, newCueId(out))
    if (ids.has(c.id)) continue
    ids.add(c.id)
    out.push(c)
    if (out.length >= CUE_SETS_MAX) break
  }
  return out.length ? out : [{ id: 'c1', name: '默认', ...normalizeCue(null) }]
}

export function cloneCue(cue) {
  return JSON.parse(JSON.stringify(normalizeCue(cue)))
}

/** 候选列表 → 一整块文本（没候选返回空串） */
export function candidatesBlock(cue, list, { title } = {}) {
  const arr = (Array.isArray(list) ? list : [])
    .map((c) => String(typeof c === 'string' ? c : (c && c.text) || '').trim())
    .filter(Boolean)
  if (!arr.length) return ''
  const head = String(title ?? cue.candidatesTitle ?? '').trim()
  const out = arr.map((t) => '- ' + t)
  return (head ? [head, ...out] : out).join('\n')
}

/**
 * 渲染话头。
 * kind: bubble（抽卡）/ inbox（来料）/ followup（追聊）
 * event: { id, label, hint } —— 来料那轮传的是 watch，追聊传 null
 */
export function renderCue({
  cue,
  kind = 'bubble',
  modeLabel = '日常档',
  periodLabel = '',
  countToday = 1,
  lastAgoText = '',
  w = 0,
  event = null,
  candidates = [],
  chatLabel = '',
  chatId = '',
  note = '',
  emptyCandidates = false,
} = {}) {
  const c = normalizeCue(cue)
  // 「这一轮干什么」只有一处：事件页那个事件填的词（台词表和事件那边会冲突）
  const line = String(event?.label || '').trim()

  const candText = candidatesBlock(c, candidates)
  const fallbackEmpty = (emptyCandidates && !candText) ? String(c.empty || '').trim() : ''

  const vars = {
    mode: String(modeLabel || ''),
    period: String(periodLabel || ''),
    count: String(countToday),
    ago: lastAgoText ? '，上次是 ' + lastAgoText : '',
    who: String(chatLabel || chatId || ''),
    w: String(Math.round(Number(w) || 0)),
    line,
    label: String(event?.label || ''),
    hint: String(event?.hint || '').trim() ? '补充：' + String(event.hint).trim() : '',
    candidates: candText || fallbackEmpty,
    note: String(note || ''),
  }

  const out = []
  for (const rawLine of String(c.template || '').split(/\r?\n/)) {
    const keys = rawLine.match(/\{\{\s*[a-zA-Z]+\s*\}\}/g) || []
    // 只有占位符的一行：全渲染成空就整行不要
    if (keys.length && rawLine.replace(/\{\{\s*[a-zA-Z]+\s*\}\}/g, '').trim() === '') {
      const all = keys.map((k) => vars[k.replace(/[{}\s]/g, '')] ?? '')
      const joined = all.join('').trim()
      if (!joined) continue
      out.push(joined)
      continue
    }
    out.push(rawLine.replace(/\{\{\s*([a-zA-Z]+)\s*\}\}/g, (_, k) => vars[k] ?? ''))
  }

  // 收尾：去行尾空格、压掉三连空行、首尾空行
  let text = out.map((x) => x.replace(/[ \t]+$/, '')).join('\n')
  text = text.replace(/\n{3,}/g, '\n\n').replace(/^\n+/, '').replace(/\n+$/, '')
  // 2026-12-02 起不再追加任何固定尾注：渲染出来是什么就是什么
  return text
}

/** 设置页预览用的假数据（和真跑一模一样的形状，就是内容是编的） */
export function previewSamples(cue) {
  const c = normalizeCue(cue)
  const cands = [
    '【假如生活欺骗了你】· 某UP主 · 4:12',
    '【我家的猫今天又发疯了】· 另一个UP · 1:30',
    '【深夜食堂：白饭的一百种吃法】· 第三个UP · 8:05',
  ]
  const base = {
    cue: c,
    modeLabel: '日常',
    periodLabel: '深夜',
    countToday: 3,
    lastAgoText: '40 分钟前',
    w: 63,
    chatLabel: '私聊',
    chatId: 'private:10001',
  }
  const one = (extra) => renderCue({ ...base, ...extra })
  return [
    { id: 'video', name: '刷视频（有候选）', text: one({ kind: 'bubble', event: { id: 'video', label: '去b站找个视频' }, candidates: cands }) },
    { id: 'chat', name: '说句话（没候选）', text: one({ kind: 'bubble', event: { id: 'chat', label: '说句话' } }) },
    { id: 'followup', name: '追聊', text: one({ kind: 'followup', note: '（是你自己早先说想这会儿再聊的，不用解释为什么是这个点。）' }) },
    { id: 'inbox', name: '来料（B站 有动静）', text: one({ kind: 'inbox', note: '他那边有点动静：', candidates: ['某UP 回复了你：好啊好啊', '某人 私信你：在吗'] }) },
  ]
}