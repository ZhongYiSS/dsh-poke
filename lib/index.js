/**
 * dsh-poke（抽卡机）—— 只负责「定时喊醒会话」。
 * ============================================================================
 * 干什么：按权重定时往指定会话里塞一条话头（事件 + 模板），开口那一刻就扣权重；
 *         不读回复、不接 IM、不发消息、不带人格。
 * 什么时候用：挂着当常驻插件，配 `$DSH_HOME/poke/config.json` 里的 sessions。
 * 什么时候别用：指望它发 QQ 消息——那是通道插件的事；它只认 sessionId。
 * 常见坑：①`lib/*.js` 是静态 import，改完要重启宿主才生效（面板不适用）；
 *         ②`agents.get()` 只认得已经在跑的会话，没跑起来的只会记
 *         `skipped: inject-not-running`；③HTTP 只在宿主 webServer 上挂一层
 *         `/api/poke`，没有独立端口；④节拍器固定 60 秒一跳，
 *         「这一会话到点没」由它绑的权重方案的 `tickMinutes` 判。
 * ============================================================================
 */
import { join } from 'node:path'
import { existsSync, mkdirSync, writeFileSync, readFileSync, appendFileSync } from 'node:fs'
import { pokeHome, readConfig, writeConfig, normalizeConfig, normalizeSession, normalizeProfile, normalizePool, PROFILE_DEFAULTS, configSummary, cueOf, normalizeTimer, TIMER_DEFAULTS, TIMERS_MAX } from './config.mjs'
import { readBuckets, readHistory, writeBuckets, bucketOf, noteReset } from './state.mjs'
import { appendLedger, readLedger } from './ledger.mjs'
import { recentRuns } from './runs.mjs'

// 权重保留一位小数（跟流水里其它数值一个口径）
const round1 = (x) => Math.round((Number(x) || 0) * 10) / 10
import { EVENT_POOL, SEED_LABEL, seedPool, mergePool } from './events.mjs'
import {
  normalizeCue, normalizeCueSet, newCueId, renderCue,
  PLACEHOLDERS, FIXED_FOOTER, CUE_SETS_MAX,
} from './cue.mjs'
import { tickOnce } from './tick.mjs'
import { createAftercare } from './after.mjs'

let z
try {
  ({ default: z } = await import('@deepseek-ai/schemastery'))
} catch (error) {
  console.error('[dsh-poke] 挂载失败：找不到 @deepseek-ai/schemastery —— ' + (error?.message ?? error))
  throw error
}

export const name = 'dsh-poke'
export const inject = ['agents', 'webServer']

/** 只留引导键：其余（方案、事件池、会话、话头）都在 config.json 里 */
export const Config = z.object({
  enabled: z.boolean().default(true).description('总开关：关掉之后一拍都不跑'),
  dryRun: z.boolean().default(false).description('只看不注入：抽到了只渲染话头、写日志，不碰会话'),
  tickMinutes: z.number().default(1).description('节拍器多久跳一次（分钟）。这一项只管「查得多勤」，真正到没到点看每个会话绑的权重方案'),
})

const msgOf = (e) => (e && e.message ? e.message : String(e))

/** 版本号只认 package.json（别再在接口里手写） */
const VERSION = (() => {
  try {
    return JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version ?? '0.0.0'
  } catch {
    return '0.0.0'
  }
})()

const newTimerId = (cfg) => {
  const taken = new Set((cfg.timers || []).map((t) => t.id))
  for (let i = 1; i < 500; i += 1) if (!taken.has('t' + i)) return 't' + i
  return 't' + Date.now()
}

const newProfileId = (cfg) => {
  const taken = new Set(cfg.profiles.map((p) => p.id))
  for (let i = 1; i < 500; i += 1) if (!taken.has('p' + i)) return 'p' + i
  return 'p' + Date.now()
}

const newPoolId = (cfg) => {
  const taken = new Set(cfg.pools.map((p) => p.id))
  for (let i = 1; i < 500; i += 1) if (!taken.has('e' + i)) return 'e' + i
  return 'e' + Date.now()
}

export function apply(ctx, config) {
  if (ctx?.__dshPokeApplied) {
    console.warn('[dsh-poke] 这个 context 已经挂过了，跳过重复 apply')
    return
  }
  try { if (ctx) ctx.__dshPokeApplied = true } catch { /* ctx 不许写就算了 */ }
  try {
    ctx?.effect?.(() => () => { try { delete ctx.__dshPokeApplied } catch { /* 忽略 */ } }, 'dsh-poke.apply-guard')
  } catch { /* 没有 effect 也能跑 */ }

  const home = pokeHome()
  try { mkdirSync(home, { recursive: true }) } catch (e) { console.error('[dsh-poke] 建目录失败：' + msgOf(e)) }

  // 第一次跑：把 yml 那几个键当种子写一份 config.json，之后一切以 json 为准
  if (!existsSync(join(home, 'config.json'))) {
    const seeded = normalizeConfig({
      enabled: config?.enabled !== false,
      dryRun: config?.dryRun === true,
    })
    try { writeFileSync(join(home, 'config.json'), JSON.stringify(seeded, null, 2) + '\n', 'utf8') } catch (e) {
      console.error('[dsh-poke] 写初始配置失败：' + msgOf(e))
    }
  }

  const log = (level, message) => {
    if (level === 'debug') return
    const line = '[dsh-poke] ' + message
    if (level === 'warn') console.warn(line)
    else if (level === 'error') console.error(line)
    else console.log(line)
  }

  const getConfig = () => readConfig(home)

  let lastRun = { at: 0, results: [] }
  let running = false

  let after = null
  const fire = async ({ force = false, onlySessionId = null, afterEventId = null, afterText = '', afterEvent = null } = {}) => {
    if (running) return { ok: false, error: 'busy' }
    running = true
    try {
      const cfg = getConfig()
      const out = await tickOnce({
        ctx, home, cfg, log, force, onlySessionId, afterEventId, afterText, afterEvent,
        scheduleAfter: (info) => (after ? after.schedule(info) : false),
      })
      lastRun = { at: Date.now(), results: out.results || [] }
      return { ok: true, ...out }
    } catch (e) {
      log('warn', '节拍出错：' + msgOf(e))
      return { ok: false, error: msgOf(e) }
    } finally {
      running = false
    }
  }

  // 回访：事件里的「N 分钟后再补一句」，到点直接硬喊一次（用同一张卡，不重扣）
  after = createAftercare({
    home,
    log,
    onFire: async (it) => {
      const out = await fire({ force: true, onlySessionId: it.sessionId, afterEventId: it.eventId, afterText: it.text || '', afterEvent: it.event || null })
      const r = (out.results || [])[0]
      if (r && r.skipped) log('info', '回访没成（' + r.skipped + '）：' + it.sessionId)
    },
  })
  after.restore()
  ctx.effect(() => () => after.stop(), 'dsh-poke: 停回访')

  // 节拍器：固定跳（默认 1 分钟），到没到点由各会话方案的 tickMinutes 判
  let timer = null
  const schedule = () => {
    if (timer) clearInterval(timer)
    const minutes = Math.max(1, Math.min(60, Number(config?.tickMinutes) || 1))
    timer = setInterval(() => { void fire({}) }, minutes * 60_000)
    if (typeof timer.unref === 'function') timer.unref()
  }
  schedule()
  ctx.effect(() => () => { if (timer) clearInterval(timer) }, 'dsh-poke: 停节拍')

  // —— 最小 HTTP：面板与 curl 都用它 ——
  const json = (res, code, obj) => {
    const body = JSON.stringify(obj)
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end(body)
  }
  const readBody = async (req) => {
    const chunks = []
    let size = 0
    for await (const c of req) {
      size += c.length
      if (size > 1_000_000) throw new Error('请求体太大')
      chunks.push(c)
    }
    const raw = Buffer.concat(chunks).toString('utf8')
    return raw === '' ? {} : JSON.parse(raw)
  }

  try {
    ctx.effect(() => ctx.webServer.register({
      kind: 'prefix',
      path: '/api/poke',
      handler: async (req, res) => {
        const url = new URL(req.url, 'http://127.0.0.1')
        const p = url.pathname.replace(/^\/api\/poke/, '') || '/'
        // 每个请求留一行痕：面板点了保存却没变化时，先看这里 ——
        // 有没有 browser 的请求进来，就能分清「前端没发」和「后端没收」。
        {
          const ua = String(req.headers['user-agent'] || '')
          const who = /mozilla|chrome|edg\//i.test(ua) ? 'browser' : 'script'
          const origEnd = res.end.bind(res)
          res.end = (...rest) => {
            try {
              appendFileSync(join(home, 'requests.log'),
                `${new Date().toISOString()} ${who} ${req.method} ${p} -> ${res.statusCode}\n`)
            } catch { /* 日志写不了不影响主流程 */ }
            return origEnd(...rest)
          }
        }
        try {
          // —— 状态 ——
          if (req.method === 'POST' && p === '/hello') {
            const body = await readBody(req).catch(() => ({}))
            try {
              appendFileSync(join(home, 'requests.log'),
                `${new Date().toISOString()} HELLO build=${body?.build ?? '?'} tabs=${body?.tabs ?? '?'}\n`)
            } catch { /* 不影响主流程 */ }
            return json(res, 200, { ok: true, version: VERSION })
          }

          // 前端自己报错（面板载入失败时兜底会上报一次），只写日志不回显。
          if (req.method === 'POST' && p === '/client-error') {
            const body = await readBody(req).catch(() => ({}))
            try {
              appendFileSync(join(home, 'requests.log'),
                `${new Date().toISOString()} CLIENT-ERROR where=${body?.where ?? '?'} build=${body?.build ?? '?'} :: ${String(body?.message ?? '').slice(0, 400)}\n`)
            } catch { /* 不影响主流程 */ }
            return json(res, 200, { ok: true })
          }

          if (req.method === 'GET' && (p === '/' || p === '/state')) {
            const cfg = getConfig()
            const buckets = readBuckets(home)
            const sessions = cfg.sessions.map((s) => {
              const b = buckets[s.sessionId] || {}
              const prof = cfg.profiles.find((x) => x.id === s.profileId) || null
              const pool = cfg.pools.find((x) => x.id === s.poolId) || null
              return {
                ...s,
                profileName: prof ? prof.name || prof.id : '',
                poolName: pool ? pool.name || pool.id : '',
                w: Math.round(Number(b.w) || 0),
                lastTriggerAt: b.lastTriggerAt || 0,
                todayCount: b.todayCount || 0,
                lastScore: b.lastScore ?? null,
                inWindow: Array.isArray(b.window) ? b.window.length : 0,
                agent: (() => { try { return ctx.agents?.get?.(s.sessionId) ? 'running' : 'idle' } catch { return 'unknown' } })(),
              }
            })
            return json(res, 200, {
              ok: true,
              home,
              version: VERSION,
              config: configSummary(home, cfg),
              profiles: cfg.profiles,
              pools: cfg.pools.map((x) => ({ id: x.id, name: x.name, count: x.events.filter((e) => e.enabled !== false).length })),
              timers: (cfg.timers || []).map((t) => Object.assign({}, t, {
                bound: cfg.sessions.filter((s) => (s.timers || []).includes(t.id)).map((s) => s.sessionId),
              })),
              defaultProfileId: cfg.defaultProfileId,
              defaultPoolId: cfg.defaultPoolId,
              sessions,
              pending: after ? after.list().length : 0,
              after: after ? after.list() : [],
              lastRun,
              history: readHistory(home, 8),
            })
          }
          if (req.method === 'POST' && p === '/tick') {
            const body = await readBody(req)
            const out = await fire({ force: true, onlySessionId: body?.sessionId ? String(body.sessionId) : null })
            return json(res, 200, out)
          }
          if (req.method === 'GET' && p === '/config') {
            return json(res, 200, { ok: true, home, config: getConfig() })
          }
          if (req.method === 'POST' && p === '/config') {
            const body = await readBody(req)
            const next = normalizeConfig({ ...getConfig(), ...(body?.config ?? {}) })
            const saved = writeConfig(home, next)
            return json(res, saved ? 200 : 500, { ok: saved, config: next })
          }

          // —— 权重方案 ——
          if (req.method === 'GET' && p === '/profiles') {
            return json(res, 200, { ok: true, profiles: getConfig().profiles, defaults: PROFILE_DEFAULTS })
          }
          if (req.method === 'POST' && p === '/profiles') {
            const body = await readBody(req)
            const cfg = getConfig()
            const raw = body?.profile ?? {}
            const id = String(raw?.id ?? '').trim()
            const prof = normalizeProfile({ ...PROFILE_DEFAULTS, ...raw, id: id || newProfileId(cfg) })
            if (!prof.name) prof.name = prof.id
            const at = cfg.profiles.findIndex((x) => x.id === prof.id)
            if (at >= 0) cfg.profiles[at] = prof
            else cfg.profiles.push(prof)
            const saved = writeConfig(home, cfg)
            return json(res, saved ? 200 : 500, { ok: saved, profiles: getConfig().profiles })
          }
          if (req.method === 'POST' && p === '/profiles/remove') {
            const body = await readBody(req)
            const id = String(body?.id ?? '').trim()
            const cfg = getConfig()
            if (cfg.profiles.length <= 1) return json(res, 400, { ok: false, error: '至少要留一套方案' })
            cfg.profiles = cfg.profiles.filter((x) => x.id !== id)
            if (cfg.defaultProfileId === id) cfg.defaultProfileId = cfg.profiles[0].id
            for (const s of cfg.sessions) if (s.profileId === id) s.profileId = cfg.defaultProfileId
            const saved = writeConfig(home, cfg)
            return json(res, saved ? 200 : 500, { ok: saved, profiles: getConfig().profiles })
          }

          // —— 定时卡 ——
          if (req.method === 'GET' && p === '/timers') {
            const cfg = getConfig()
            return json(res, 200, { ok: true, timers: cfg.timers || [], defaults: TIMER_DEFAULTS })
          }
          if (req.method === 'POST' && p === '/timers') {
            const body = await readBody(req)
            const cfg = getConfig()
            const raw = body?.timer ?? {}
            const id = String(raw?.id ?? '').trim()
            if (cfg.timers.length >= TIMERS_MAX && !id) return json(res, 400, { ok: false, error: '定时卡最多 ' + TIMERS_MAX + ' 张' })
            const prev = id ? (cfg.timers.find((x) => x.id === id) || {}) : {}
            const t = normalizeTimer({ ...TIMER_DEFAULTS, ...prev, ...raw, id: id || newTimerId(cfg) })
            if (!t.time) return json(res, 400, { ok: false, error: '这张卡还没填时刻' })
            if (!t.name) t.name = t.time
            if (!t.poolId) t.poolId = cfg.defaultPoolId
            if (!cfg.pools.some((x) => x.id === t.poolId)) return json(res, 400, { ok: false, error: '这个事件池已经没了，换一个' })
            const at = cfg.timers.findIndex((x) => x.id === t.id)
            if (at >= 0) cfg.timers[at] = t
            else cfg.timers.push(t)
            const saved = writeConfig(home, cfg)
            return json(res, saved ? 200 : 500, { ok: saved, timers: getConfig().timers })
          }
          if (req.method === 'POST' && p === '/timers/remove') {
            const body = await readBody(req)
            const id = String(body?.id ?? '').trim()
            const cfg = getConfig()
            cfg.timers = cfg.timers.filter((x) => x.id !== id)
            for (const s of cfg.sessions) s.timers = (s.timers || []).filter((x) => x !== id)
            const saved = writeConfig(home, cfg)
            return json(res, saved ? 200 : 500, { ok: saved, timers: getConfig().timers })
          }

          // —— 事件池方案 ——
          if (req.method === 'GET' && p === '/pools') {
            return json(res, 200, {
              ok: true,
              pools: getConfig().pools,
              meta: EVENT_POOL.map((e) => ({ id: e.id, label: SEED_LABEL[e.id] ?? '' })),
              defaults: mergePool(seedPool()),
            })
          }
          if (req.method === 'POST' && p === '/pools') {
            const body = await readBody(req)
            const cfg = getConfig()
            const raw = body?.pool ?? {}
            const id = String(raw?.id ?? '').trim()
            const pool = normalizePool({ ...raw, id: id || newPoolId(cfg) })
            if (!pool.name) pool.name = pool.id
            const at = cfg.pools.findIndex((x) => x.id === pool.id)
            if (at >= 0) cfg.pools[at] = pool
            else cfg.pools.push(pool)
            const saved = writeConfig(home, cfg)
            return json(res, saved ? 200 : 500, { ok: saved, pools: getConfig().pools })
          }
          if (req.method === 'POST' && p === '/pools/remove') {
            const body = await readBody(req)
            const id = String(body?.id ?? '').trim()
            const cfg = getConfig()
            if (cfg.pools.length <= 1) return json(res, 400, { ok: false, error: '至少要留一套事件池' })
            cfg.pools = cfg.pools.filter((x) => x.id !== id)
            if (cfg.defaultPoolId === id) cfg.defaultPoolId = cfg.pools[0].id
            for (const s of cfg.sessions) if (s.poolId === id) s.poolId = cfg.defaultPoolId
            const saved = writeConfig(home, cfg)
            return json(res, saved ? 200 : 500, { ok: saved, pools: getConfig().pools })
          }

          // —— 单个会话：加 / 改 / 删 ——
          if (req.method === 'POST' && p === '/session') {
            const body = await readBody(req)
            const sid = String(body?.sessionId ?? '').trim()
            if (sid === '') return json(res, 400, { ok: false, error: '缺 sessionId' })
            const cfg = getConfig()
            const at = cfg.sessions.findIndex((s) => s.sessionId === sid)
            const base = at >= 0 ? cfg.sessions[at] : { sessionId: sid }
            const merged = normalizeSession({ ...base, ...(body?.patch ?? {}), sessionId: sid })
            if (!merged.profileId) merged.profileId = cfg.defaultProfileId
            if (!merged.poolId) merged.poolId = cfg.defaultPoolId
            if (at >= 0) cfg.sessions[at] = merged
            else cfg.sessions.push(merged)
            const saved = writeConfig(home, cfg)
            return json(res, saved ? 200 : 500, { ok: saved, config: getConfig() })
          }
          if (req.method === 'POST' && p === '/session/remove') {
            const body = await readBody(req)
            const sid = String(body?.sessionId ?? '').trim()
            const cfg = getConfig()
            cfg.sessions = cfg.sessions.filter((s) => s.sessionId !== sid)
            const saved = writeConfig(home, cfg)
            return json(res, saved ? 200 : 500, { ok: saved, config: getConfig() })
          }
          if (req.method === 'POST' && p === '/reset') {
            const body = await readBody(req)
            const sid = String(body?.sessionId ?? '').trim()
            const cfg = getConfig()
            const targets = sid !== '' ? [sid] : cfg.sessions.map((s) => s.sessionId)
            const buckets = readBuckets(home)
            const zeroed = []
            for (const id of targets) {
              const b = bucketOf(buckets, id)
              zeroed.push({ id, w0: round1(b.w) })
              b.w = 0
              b.todayCount = 0
              b.window = []
            }
            writeBuckets(home, buckets)
            noteReset(home, targets)
            // 归零也进流水：不然界面上的权重会莫名往下跳一段
            const at = Date.now()
            for (const x of zeroed) {
              if (x.w0 === 0) continue
              appendLedger(home, { at, chatId: x.id, kind: 'reset', delta: round1(-x.w0), w0: x.w0, w1: 0, note: '面板归零' })
            }
            return json(res, 200, { ok: true, reset: targets })
          }

          // —— 事件池内容（按池） ——
          if (req.method === 'GET' && p === '/events') {
            const cfg = getConfig()
            const poolId = String(url.searchParams.get('poolId') ?? '') || cfg.defaultPoolId
            const pool = cfg.pools.find((x) => x.id === poolId) || cfg.pools[0]
            return json(res, 200, {
              ok: true,
              poolId: pool.id,
              events: pool.events,
              meta: EVENT_POOL.map((e) => ({ id: e.id, label: SEED_LABEL[e.id] ?? '' })),
              defaults: mergePool(seedPool()),
            })
          }
          if (req.method === 'POST' && p === '/events') {
            const body = await readBody(req)
            const cfg = getConfig()
            const poolId = String(body?.poolId ?? '') || cfg.defaultPoolId
            const pool = cfg.pools.find((x) => x.id === poolId) || cfg.pools[0]
            pool.events = mergePool(Array.isArray(body?.events) ? body.events : [])
            const saved = writeConfig(home, cfg)
            return json(res, saved ? 200 : 500, { ok: saved, events: pool.events })
          }
          if (req.method === 'POST' && p === '/events/reset') {
            const body = await readBody(req)
            const cfg = getConfig()
            const poolId = String(body?.poolId ?? '') || cfg.defaultPoolId
            const pool = cfg.pools.find((x) => x.id === poolId) || cfg.pools[0]
            pool.events = mergePool(seedPool())
            const saved = writeConfig(home, cfg)
            return json(res, saved ? 200 : 500, { ok: saved, events: pool.events })
          }

          // —— 话头 ——
          if (req.method === 'GET' && p === '/cue') {
            const cfg = getConfig()
            return json(res, 200, {
              ok: true,
              cue: cueOf(cfg, null),
              cues: cfg.cues,
              defaultCueId: cfg.defaultCueId,
              defaults: normalizeCue(null),
              placeholders: PLACEHOLDERS,
              fixed: FIXED_FOOTER,
            })
          }
          // 多套话头：新建 / 改名 / 改内容 都走这一个入口（带 id 就改，不带就新建）
          if (req.method === 'POST' && p === '/cues') {
            const body = await readBody(req)
            const cfg = getConfig()
            const raw = body?.cue && typeof body.cue === 'object' ? body.cue : {}
            const id = String(raw.id ?? '').trim()
            const at = cfg.cues.findIndex((c) => c.id === id)
            if (at < 0 && cfg.cues.length >= CUE_SETS_MAX) {
              return json(res, 400, { ok: false, error: '话头最多 ' + CUE_SETS_MAX + ' 套，先删一套' })
            }
            const next = normalizeCueSet(raw, newCueId(cfg.cues))
            if (at >= 0) cfg.cues[at] = next
            else cfg.cues.push(next)
            if (!cfg.cues.some((c) => c.id === cfg.defaultCueId)) cfg.defaultCueId = next.id
            const saved = writeConfig(home, cfg)
            const after = getConfig()
            return json(res, saved ? 200 : 500, { ok: saved, cues: after.cues, defaultCueId: after.defaultCueId, cue: next })
          }
          if (req.method === 'POST' && p === '/cues/remove') {
            const body = await readBody(req)
            const cfg = getConfig()
            const id = String(body?.id ?? '').trim()
            if (cfg.cues.length <= 1) return json(res, 400, { ok: false, error: '只剩一套了，删不了' })
            cfg.cues = cfg.cues.filter((c) => c.id !== id)
            // 删掉的正好是默认 → 落到第一套；绑着它的会话退回「跟默认」
            if (!cfg.cues.some((c) => c.id === cfg.defaultCueId)) cfg.defaultCueId = cfg.cues[0].id
            cfg.sessions = cfg.sessions.map((s) => (s.cueId === id ? { ...s, cueId: '' } : s))
            const saved = writeConfig(home, cfg)
            const after = getConfig()
            return json(res, saved ? 200 : 500, { ok: saved, cues: after.cues, defaultCueId: after.defaultCueId })
          }
          if (req.method === 'POST' && p === '/cues/default') {
            const body = await readBody(req)
            const cfg = getConfig()
            const id = String(body?.id ?? '').trim()
            if (!cfg.cues.some((c) => c.id === id)) return json(res, 400, { ok: false, error: '没有这套话头' })
            cfg.defaultCueId = id
            const saved = writeConfig(home, cfg)
            return json(res, saved ? 200 : 500, { ok: saved, defaultCueId: getConfig().defaultCueId })
          }
          if (req.method === 'POST' && p === '/cue/preview') {
            const body = await readBody(req)
            const cfg = getConfig()
            const poolId = String(body?.poolId ?? '') || cfg.defaultPoolId
            const pool = cfg.pools.find((x) => x.id === poolId) || cfg.pools[0]
            const cue = normalizeCue(body?.cue ?? cueOf(cfg, null))
            const live = pool.events.filter((e) => e.enabled !== false)
            const samples = (live.length > 0 ? live : pool.events).slice(0, 3).map((ev) => ({
              event: ev.id,
              text: renderCue({
                cue,
                kind: 'bubble',
                modeLabel: '日常',
                periodLabel: '深夜',
                countToday: 3,
                lastAgoText: '昨天下午',
                w: 62,
                event: ev,
                candidates: [],
                chatLabel: '私聊',
                chatId: 'private:10001',
                note: '',
              }),
            }))
            return json(res, 200, { ok: true, samples })
          }

          // —— 做过的事 / 账本 / 谁在跑 ——
          if (req.method === 'GET' && p === '/runs') {
            const limit = Number(url.searchParams.get('limit')) || 50
            return json(res, 200, { ok: true, rows: recentRuns(home, limit) })
          }
          if (req.method === 'GET' && p === '/running') {
            const ids = []
            try {
              const reg = ctx.agents
              if (reg && typeof reg.list === 'function') {
                for (const a of reg.list() ?? []) {
                  const id = a?.sessionId ?? a?.id ?? a?.session?.id
                  if (typeof id === 'string' && id !== '') ids.push(id)
                }
              }
            } catch { /* 拿不到就空着 */ }
            return json(res, 200, { ok: true, ids })
          }
          if (req.method === 'GET' && p === '/history') {
            return json(res, 200, { ok: true, rows: readHistory(home, 50) })
          }
          if (req.method === 'GET' && p === '/ledger') {
            const limit = Number(url.searchParams.get('limit')) || 100
            return json(res, 200, { ok: true, rows: readLedger(home, { limit }) })
          }
          return json(res, 404, { ok: false, error: '没有这个接口：' + p })
        } catch (e) {
          return json(res, 500, { ok: false, error: msgOf(e) })
        }
      },
    }), 'dsh-poke: HTTP')
  } catch (e) {
    log('warn', '挂 HTTP 失败（插件功能不受影响）：' + msgOf(e))
  }

  const c0 = getConfig()
  log('info', '抽卡机起来了：' + home + '（' + c0.sessions.length + ' 个会话 / ' + c0.profiles.length + ' 套权重方案 / ' + c0.pools.length + ' 套事件池）')
}
