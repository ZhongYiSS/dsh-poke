/**
 * dsh-poke 的配置面。
 * ============================================================================
 * 干什么：读/写 `$DSH_HOME/poke/config.json`，并把脏数据洗干净（少了补默认、
 *         坏了不炸、超范围夹回来）。**一个键只活在这里**——面板、节拍、注入
 *         读的都是同一份对象，不搞「yml 一份、json 一份、面板一份」三处打架。
 *
 *         0.2.0 起分三层：
 *           profiles  权重方案（一套涨/扣/阈值/节拍，可建多套：日常、主动、深夜…）
 *           pools     事件池方案（一套事件与份数，可建多套：日常池、深夜池…）
 *           sessions  会话，只记「用哪套方案」，不再各存一份数字
 *         会话卡上选方案，想改数字去方案页改——改一处，所有用它的会话一起变。
 *
 * 什么时候用：`apply()` 启动时读一次；面板每次请求重读（改完立刻生效）；
 *         节拍每一拍重读（这样面板改参数下一拍就跟着变）。
 * 什么时候别用：不要往这里塞「通道」相关的东西（QQ 号、发送、媒体目录），
 *         抽卡机不认识它们。
 * 常见坑：sessionId 是宿主给的会话 id（`session-xxxx` 或 `onebot-...` 老格式），
 *         不是 QQ 号、不是 chatId；写错一个字就是「注入了但没人收到」。
 * ============================================================================
 */
import { homedir } from 'node:os'
import { join } from 'node:path'
import { ensureDir, readJson, writeJson } from './state.mjs'
import { mergePool, seedPool } from './events.mjs'
import { normalizeCues } from './cue.mjs'
import { parseTimes } from './schedule.mjs'

/** 一套权重方案的默认值（跟泡泡实盘那套靠近） */
export const PROFILE_DEFAULTS = {
  name: '',
  tickMinutes: 5,
  threshold: 30,
  risePerTick: 2,
  triggerPmax: 0.3,
  releaseBase: 40,
  wFloor: -50,
  limitHours: 1,
  limitMax: 20,
  quietEnabled: false,
  quietFrom: '00:00',
  quietTo: '09:00',
}

/** 会话上只留这几样 + 指向方案/池/话头/定时卡的 id */
export const SESSION_DEFAULTS = {
  enabled: true,
  label: '',
  profileId: '',
  poolId: '',
  cueId: '',
  timers: [],
}

/** 一张定时卡最多几个会话绑（真正绑多少由会话那侧决定，这里只限上限） */
export const TIMERS_MAX = 24

/** 定时卡默认值：一张卡 = 一个时刻 + 一件事 */
export const TIMER_DEFAULTS = {
  afterEnabled: false,
  name: '',
  time: '',
  enabled: true,
  mode: 'pool',
  poolId: '',
  eventId: '',
}

const num = (v, dft, min, max) => {
  const n = Number(v)
  if (!Number.isFinite(n)) return dft
  return Math.min(max, Math.max(min, n))
}

const str = (v, max = 200) => {
  const t = String(v ?? '').trim()
  return t.length > max ? t.slice(0, max) : t
}

const hm = (v, dft) => (/^[0-9]{1,2}:[0-9]{2}$/.test(String(v ?? '')) ? String(v) : dft)

const newId = (prefix, taken) => {
  for (let i = 1; i < 500; i += 1) {
    const id = prefix + i
    if (!taken.has(id)) return id
  }
  return prefix + Date.now()
}

/** `$DSH_HOME/poke`（DSH_HOME 没设就用 ~/.dsh） */
export function pokeHome() {
  const raw = String(process.env.DSH_HOME ?? '').trim()
  const base = raw !== '' ? raw : join(homedir(), '.dsh')
  return join(base, 'poke')
}

/** 洗一套权重方案 */
export function normalizeProfile(raw, fallbackId = '') {
  const r = raw && typeof raw === 'object' ? raw : {}
  const d = PROFILE_DEFAULTS
  return {
    id: str(r.id, 40) || fallbackId,
    name: str(r.name, 24),
    tickMinutes: num(r.tickMinutes, d.tickMinutes, 1, 240),
    threshold: num(r.threshold, d.threshold, 0, 100),
    risePerTick: num(r.risePerTick, d.risePerTick, 0, 100),
    triggerPmax: num(r.triggerPmax, d.triggerPmax, 0, 1),
    releaseBase: num(r.releaseBase, d.releaseBase, 0, 100),
    wFloor: num(r.wFloor, d.wFloor, -100, 0),
    limitHours: num(r.limitHours, d.limitHours, 0, 168),
    limitMax: num(r.limitMax, d.limitMax, 0, 999),
    quietEnabled: r.quietEnabled === undefined ? d.quietEnabled : r.quietEnabled === true,
    quietFrom: hm(r.quietFrom, d.quietFrom),
    quietTo: hm(r.quietTo, d.quietTo),
  }
}

/** 洗一张定时卡 */
export function normalizeTimer(raw, fallbackId = '') {
  const r = raw && typeof raw === 'object' ? raw : {}
  const d = TIMER_DEFAULTS
  const time = parseTimes([r.time])[0] || ''
  const mode = r.mode === 'event' ? 'event' : 'pool'
  // 要不要回访：默认不要
  const cost = r.cost === null || r.cost === undefined || r.cost === ''
    ? null
    : num(r.cost, 0, -100, 500) // 扣分填负数就是加分
  return {
    id: str(r.id, 40) || fallbackId,
    name: str(r.name, 24),
    time,
    enabled: r.enabled === undefined ? d.enabled : r.enabled !== false,
    // mode：抽事件池（pool）还是只干这一件事（event）
    mode,
    poolId: str(r.poolId, 40),
    afterEnabled: r.afterEnabled === true,
    eventId: str(r.eventId, 40),
    // 固定一件事时，这件事直接写在卡上（和事件池里那件事一个待遇：名字、扣分、回访）
    label: str(r.label, 80),
    // 和界面一致：固定一件事又没填，就落方案里的 40 这个默认数
    cost: cost === null && mode === 'event' ? 40 : cost,
    afterMin: Math.round(num(r.afterMin, 0, 0, 1440)),
    afterText: str(r.afterText, 500),
  }
}

/** 洗一套事件池 */
export function normalizePool(raw, fallbackId = '') {
  const r = raw && typeof raw === 'object' ? raw : {}
  return {
    id: str(r.id, 40) || fallbackId,
    name: str(r.name, 24),
    events: mergePool(Array.isArray(r.events) && r.events.length ? r.events : seedPool()),
  }
}

/** 洗一个会话（只留指向方案的 id） */
export function normalizeSession(raw) {
  const r = raw && typeof raw === 'object' ? raw : {}
  const d = SESSION_DEFAULTS
  return {
    sessionId: str(r.sessionId, 120),
    label: str(r.label, 24),
    enabled: r.enabled === undefined ? d.enabled : r.enabled !== false,
    profileId: str(r.profileId, 40),
    poolId: str(r.poolId, 40),
    cueId: str(r.cueId, 40),
    timers: (Array.isArray(r.timers) ? r.timers : []).map((x) => str(x, 40)).filter((x) => x !== '').slice(0, TIMERS_MAX),
  }
}

/** 默认两套方案：日常 / 主动（数字沿用泡泡那套默认值，可自行调整） */
export function defaultProfiles() {
  return [
    normalizeProfile({ id: 'p1', ...PROFILE_DEFAULTS, name: '日常' }, 'p1'),
    normalizeProfile({
      id: 'p2', name: '主动', tickMinutes: 3, threshold: 30, risePerTick: 3,
      triggerPmax: 0.5, releaseBase: 30, wFloor: -30,
      limitHours: 1, limitMax: 30, quietEnabled: true, quietFrom: '02:00', quietTo: '09:00',
    }, 'p2'),
  ]
}

export function defaultPools() {
  return [normalizePool({ id: 'e1', name: '默认', events: seedPool() }, 'e1')]
}

export function defaultConfig() {
  return {
    enabled: true,
    dryRun: false,
    profiles: defaultProfiles(),
    pools: defaultPools(),
    timers: [],
    defaultProfileId: 'p1',
    defaultPoolId: 'e1',
    followupMaxHours: 12,
    followupPerDay: 20,
    sessions: [],
    cues: normalizeCues(null, null),
    defaultCueId: 'c1',
  }
}

/** 老配置（0.1.x：全局 tickMinutes + 每会话内联数字 + 单事件池）搬过来 */
function migrateLegacy(r, out) {
  const legacyTick = num(r.tickMinutes, 5, 1, 240)
  const legacyEvents = Array.isArray(r.events) && r.events.length ? r.events : seedPool()
  out.profiles = [
    normalizeProfile({ id: 'p1', ...PROFILE_DEFAULTS, name: '日常', tickMinutes: legacyTick }, 'p1'),
    // 老泡泡是「日常 / 主动」两套预设，迁移时把「主动」也带上，省得重新手搓
    ...defaultProfiles().filter((p) => p.id === 'p2'),
  ]
  out.pools = [normalizePool({ id: 'e1', name: '默认', events: legacyEvents }, 'e1')]
  out.defaultProfileId = 'p1'
  out.defaultPoolId = 'e1'
}

/** 洗整份配置；认不出来的一律退回默认，绝不抛 */
export function normalizeConfig(raw) {
  const r = raw && typeof raw === 'object' ? raw : {}
  const out = defaultConfig()

  out.enabled = r.enabled === undefined ? true : r.enabled !== false
  out.dryRun = r.dryRun === true
  out.followupMaxHours = num(r.followupMaxHours, 12, 1, 48)
  out.followupPerDay = num(r.followupPerDay, 20, 0, 100)
  out.cues = normalizeCues(r.cues, r.cue)

  const hasProfiles = Array.isArray(r.profiles) && r.profiles.length > 0
  const hasPools = Array.isArray(r.pools) && r.pools.length > 0
  if (!hasProfiles || !hasPools) migrateLegacy(r, out)

  if (hasProfiles) {
    const ids = new Set()
    out.profiles = []
    for (const item of r.profiles) {
      const p = normalizeProfile(item, newId('p', ids))
      if (ids.has(p.id)) continue
      ids.add(p.id)
      out.profiles.push(p)
      if (out.profiles.length >= 24) break
    }
  }
  if (hasPools) {
    const ids = new Set()
    out.pools = []
    for (const item of r.pools) {
      const p = normalizePool(item, newId('e', ids))
      if (ids.has(p.id)) continue
      ids.add(p.id)
      out.pools.push(p)
      if (out.pools.length >= 24) break
    }
  }

  // 定时卡：先洗已有的，再把旧「方案里的时刻表」拆成卡（2026-12-03）
  const rawTimers = Array.isArray(r.timers) ? r.timers : []
  const timerIds = new Set()
  out.timers = []
  for (const item of rawTimers) {
    const t = normalizeTimer(item)
    if (t.id === '' || timerIds.has(t.id) || t.time === '') continue
    timerIds.add(t.id)
    out.timers.push(t)
    if (out.timers.length >= TIMERS_MAX) break
  }
  const rawProfileList = Array.isArray(r.profiles) ? r.profiles : []
  const legacyByProfile = new Map()
  for (const item of rawProfileList) {
    const rp = item && typeof item === 'object' ? item : {}
    const pid = str(rp.id, 40)
    if (rp.scheduleEnabled !== true) continue
    const times = parseTimes(rp.scheduleTimes)
    if (pid === '' || times.length === 0) continue
    const made = []
    for (const hhmm of times) {
      if (out.timers.length >= TIMERS_MAX) break
      const id = newId('t', timerIds)
      timerIds.add(id)
      const base = (out.profiles.find((x) => x.id === pid)?.name || pid)
      out.timers.push(normalizeTimer({
        id, name: base + ' ' + hhmm, time: hhmm, mode: 'pool',
        poolId: out.defaultPoolId, enabled: true,
      }, id))
      made.push(id)
    }
    if (made.length) legacyByProfile.set(pid, made)
  }

  const profileIds = new Set(out.profiles.map((p) => p.id))
  const poolIds = new Set(out.pools.map((p) => p.id))
  out.defaultProfileId = profileIds.has(str(r.defaultProfileId, 40)) ? str(r.defaultProfileId, 40) : out.profiles[0].id
  out.defaultPoolId = poolIds.has(str(r.defaultPoolId, 40)) ? str(r.defaultPoolId, 40) : out.pools[0].id
  const cueIds = new Set(out.cues.map((c) => c.id))
  out.defaultCueId = cueIds.has(str(r.defaultCueId, 40)) ? str(r.defaultCueId, 40) : out.cues[0].id

  const seen = new Set()
  out.sessions = []
  for (const item of Array.isArray(r.sessions) ? r.sessions : []) {
    const s = normalizeSession(item)
    if (s.sessionId === '' || seen.has(s.sessionId)) continue
    seen.add(s.sessionId)
    if (!profileIds.has(s.profileId)) s.profileId = out.defaultProfileId
    if (!poolIds.has(s.poolId)) s.poolId = out.defaultPoolId
    // 空 = 跟着默认那套；指到不存在的就退回空
    if (s.cueId && !cueIds.has(s.cueId)) s.cueId = ''
    if (legacyByProfile.has(s.profileId) && s.timers.length === 0) s.timers = legacyByProfile.get(s.profileId).slice()
    s.timers = s.timers.filter((x) => timerIds.has(x))
    out.sessions.push(s)
  }
  return out
}

/** 这个会话绑了哪几张定时卡（按 id 找；卡没了就跳过） */
export function timersOf(cfg, session) {
  const ids = Array.isArray(session?.timers) ? session.timers : []
  const out = []
  for (const id of ids) {
    const t = cfg.timers.find((x) => x.id === id)
    if (t && t.enabled !== false && t.time) out.push(t)
  }
  return out
}

/** 按 id 找事件池 */
export function poolById(cfg, id) {
  return cfg.pools.find((x) => x.id === String(id || '')) || null
}

/** 会话用哪套权重（找不到就用默认那套） */
export function profileOf(cfg, session) {
  const id = String(session?.profileId ?? '')
  return cfg.profiles.find((p) => p.id === id) || cfg.profiles.find((p) => p.id === cfg.defaultProfileId) || cfg.profiles[0]
}

/** 会话用哪套话头（没绑就用默认那套） */
export function cueOf(cfg, session) {
  const id = String(session?.cueId ?? '')
  return (cfg.cues || []).find((c) => c.id === id)
    || (cfg.cues || []).find((c) => c.id === cfg.defaultCueId)
    || (cfg.cues || [])[0]
}

/** 会话用哪套事件池 */
export function poolOf(cfg, session) {
  const id = String(session?.poolId ?? '')
  return cfg.pools.find((p) => p.id === id) || cfg.pools.find((p) => p.id === cfg.defaultPoolId) || cfg.pools[0]
}

export function readConfig(home) {
  return normalizeConfig(readJson(join(home, 'config.json'), {}))
}

/** 原子写（先 .tmp 再 rename）；写不进去返回 false，调用方自己决定要不要报警 */
export function writeConfig(home, cfg) {
  ensureDir(home)
  return writeJson(join(home, 'config.json'), normalizeConfig(cfg)) !== false
}

/** 面板/接口回给前端的一份「能不能用」摘要，不含敏感内容 */
export function configSummary(home, cfg) {
  return {
    home,
    enabled: cfg.enabled,
    dryRun: cfg.dryRun,
    profiles: cfg.profiles.length,
    pools: cfg.pools.length,
    cues: (cfg.cues || []).length,
    sessions: cfg.sessions.length,
  }
}
