/**
 * 抽卡机的核心单测。
 * 干什么：把「洗配置 / 三层配置回落 / 闸门顺序 / 话头渲染 / 分数解析 / 结算 / 记录补分」这些不依赖宿主的
 *         逻辑钉住，改坏了立刻红。
 * 什么时候用：`npm test`。
 * 什么时候别用：不要在这里测「注入真的进了会话」——那要真宿主，属于冒烟。
 * 常见坑：
 *   - tick 的 `inject` 要换成假的（真注入会去 import 宿主 peer 依赖）。
 *   - 0.2.0 起会话不再有自己的数字：想改阈值/概率就得先改「方案」，再让会话指过去。
 *   - `settleOne` 走的是 `profileOf`，测试里别忘了同时写 state 和 config。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  defaultConfig, normalizeConfig, normalizeSession, normalizeProfile,
  writeConfig, readConfig, profileOf, poolOf, cueOf, normalizeTimer, timersOf, PROFILE_DEFAULTS, SESSION_DEFAULTS,
} from '../lib/config.mjs'
import { tickOnce, labelOf } from '../lib/tick.mjs'
import { parseScore, costOf, settleRound, createFeedback, textOfMessage } from '../lib/feedback.mjs'
import { appendRun, scoreRun, recentRuns } from '../lib/runs.mjs'
import { renderCue, normalizeCues, normalizeCueSet, newCueId, CUE_SETS_MAX } from '../lib/cue.mjs'
import { parseTimes, dueSlotFor, markFired, slotKey, TIMES_MAX, CATCHUP_MIN } from '../lib/schedule.mjs'
import { readBuckets, writeBuckets, bucketOf } from '../lib/state.mjs'
import { eventCost, eventAfterMin } from '../lib/events.mjs'
import { createAftercare } from '../lib/after.mjs'

const home = () => mkdtempSync(join(tmpdir(), 'poke-'))

function session(over = {}) {
  return normalizeSession({ sessionId: 'session-aaaa1111', ...over })
}

/** 造一份配置：改默认方案 p1 的数字，再把会话挂上去 */
function cfgWith(patch = {}, sessionOver = {}, profilePatch = {}) {
  const c = defaultConfig()
  const profiles = c.profiles.map((p) => (p.id === 'p1' ? { ...p, ...profilePatch } : p))
  return normalizeConfig({ ...c, ...patch, profiles, sessions: [session(sessionOver)] })
}

test('配置：默认两套方案 + 一套事件池 + 零个会话', () => {
  const c = normalizeConfig(defaultConfig())
  assert.equal(c.profiles.length, 2)
  assert.equal(c.profiles[0].name, '日常')
  assert.equal(c.profiles[1].name, '主动')
  assert.equal(c.pools.length, 1)
  assert.equal(c.sessions.length, 0)
  assert.equal(c.defaultProfileId, c.profiles[0].id)
  assert.equal(c.defaultPoolId, c.pools[0].id)
})

test('配置：方案里的脏数据被夹回来', () => {
  const p = normalizeProfile({
    id: 'px', name: '  乱写  ', tickMinutes: 9999, threshold: 999, risePerTick: -5,
    triggerPmax: 5, releaseBase: 999, releaseSpan: -1, wFloor: -999,
    limitHours: 999, limitMax: -3, quietFrom: '乱写', quietTo: '25:99',
  }, 'px')
  assert.equal(p.tickMinutes, 240)
  assert.equal(p.threshold, 100)
  assert.equal(p.risePerTick, 0)
  assert.equal(p.triggerPmax, 1)
  assert.equal(p.wFloor, -100)
  assert.equal(p.name, '乱写')
  assert.equal(p.quietFrom, PROFILE_DEFAULTS.quietFrom)
})

test('配置：会话只留 id/名字/开关/两套方案，没 sessionId 的丢掉、重复只留一条', () => {
  const c = normalizeConfig({
    ...defaultConfig(),
    sessions: [
      { sessionId: '', threshold: 10 },
      { sessionId: 'session-a', label: '一号', profileId: 'p2', poolId: 'e1' },
      { sessionId: 'session-a', label: '第二个' },
    ],
  })
  assert.equal(c.sessions.length, 1)
  const s = c.sessions[0]
  assert.equal(s.sessionId, 'session-a')
  assert.equal(s.label, '一号')
  assert.equal(s.profileId, 'p2')
  assert.equal(s.threshold, undefined) // 会话不再有自己的数字
})

test('三层回落：会话指到不存在的方案 → 用默认那套', () => {
  const c = normalizeConfig({
    sessions: [{ sessionId: 'session-a', profileId: 'nope', poolId: 'nope' }],
  })
  assert.equal(c.sessions[0].profileId, c.defaultProfileId)
  assert.equal(c.sessions[0].poolId, c.defaultPoolId)
  assert.equal(profileOf(c, c.sessions[0]).id, c.defaultProfileId)
  assert.equal(poolOf(c, c.sessions[0]).id, c.defaultPoolId)
  // 连默认都指坏（理论到不了）也别炸
  assert.ok(profileOf({ profiles: [] }, {}) === undefined)
})

test('迁移：老配置（全局 tickMinutes + 单事件池 + 内联数字）搬成 p1/e1', () => {
  const c = normalizeConfig({
    tickMinutes: 7,
    events: [{ id: 'chat', label: '说句话', weight: 50, bonus: 2, enabled: true }],
    sessions: [{ sessionId: 'session-old', threshold: 12 }],
  })
  assert.equal(c.profiles.length, 2) // 迁移时把「主动」也带上
  assert.equal(c.profiles[0].id, 'p1')
  assert.equal(c.profiles[1].name, '主动')
  assert.equal(c.profiles[0].tickMinutes, 7)
  assert.equal(c.pools.length, 1)
  assert.equal(c.pools[0].id, 'e1')
  const chat = c.pools[0].events.find((e) => e.id === 'chat')
  assert.equal(chat.weight, 50) // 老配置里的份数搬过来了，其余槽位用默认补齐
  assert.equal(c.sessions[0].sessionId, 'session-old')
  assert.equal(c.sessions[0].profileId, 'p1')
})

test('配置：存进去再读出来还是一样', () => {
  const h = home()
  const c = cfgWith({}, { label: '私聊' })
  assert.equal(writeConfig(h, c), true)
  assert.equal(existsSync(join(h, 'config.json')), true)
  const back = readConfig(h)
  assert.equal(back.sessions[0].label, '私聊')
  assert.equal(back.profiles.length, 2)
  assert.equal(back.pools[0].events.length, c.pools[0].events.length)
})

test('labelOf：没备注就用 id 尾巴', () => {
  assert.equal(labelOf({ sessionId: 'x', label: '私聊' }), '私聊')
  assert.equal(labelOf({ sessionId: 'session-0123456789abcdef', label: '' }), '456789abcdef')
})

test('话头：抽卡轮渲染出该有的东西', () => {
  const text = renderCue({
    cue: null, kind: 'bubble', modeLabel: '深夜', periodLabel: '深夜',
    countToday: 2, lastAgoText: '3 小时前', w: 62,
    event: { id: 'chat', label: '说句话' }, candidates: [], note: '',
    chatLabel: '私聊', chatId: 'private:10001', emptyCandidates: true,
  })
  assert.match(text, /\[抽卡\]/)
  assert.match(text, /深夜 · 今天第 2 次/)
  assert.match(text, /说句话/)
  assert.doesNotMatch(text, /\[SCORE/) // 2026-12-02：末尾不再有评分
  assert.doesNotMatch(text, /\[HOLD\]/) // 2026-11-30：新通道不会再吞消息，[HOLD] 撤掉
  assert.doesNotMatch(text, /泡泡/)
  assert.doesNotMatch(text, /本轮不用打分/)
  assert.doesNotMatch(text, /插件定时塞给你/) // 固定尾注整段撤掉
})

test('闸门：会话关了，拍子不跳（手动/定时/回访照走）', async () => {
  const h = home()
  const cfg = cfgWith({}, { enabled: false })
  const out = await tickOnce({ ctx: {}, home: h, cfg, inject: async () => ({ ok: true }) })
  assert.equal(out.results[0].skipped, 'session-off')
  // 2026-12-02：开关只管「拍子」；手动抽一发（force）不该被它挡住
  const out2 = await tickOnce({ ctx: {}, home: h, cfg, force: true, inject: async () => ({ ok: true }) })
  assert.equal(out2.results[0].skipped, undefined)
})

test('闸门：免打扰期间不涨权重（方案里的免打扰）', async () => {
  const h = home()
  const now = new Date(2026, 0, 1, 3, 0, 0).getTime() // 凌晨 3 点
  const cfg = cfgWith({}, {}, { quietEnabled: true, quietFrom: '00:00', quietTo: '09:00', risePerTick: 5 })
  const out = await tickOnce({ ctx: {}, home: h, cfg, now, force: false, inject: async () => ({ ok: true }) })
  assert.equal(out.results[0].skipped, 'quiet')
  const b = readBuckets(h)['session-aaaa1111']
  assert.equal(b?.w ?? 0, 0)
})

test('闸门：权重低于门槛不开口（门槛读方案）', async () => {
  const h = home()
  const now = new Date(2026, 0, 2, 12, 0, 0).getTime()
  const cfg = cfgWith({}, {}, { threshold: 80, risePerTick: 0 })
  const out = await tickOnce({ ctx: {}, home: h, cfg, now, force: false, inject: async () => ({ ok: true }) })
  assert.equal(out.results[0].skipped, 'below')
})

test('抽一发：手动强制时绕过门槛（面板按钮「不管权重」）', async () => {
  const h = home()
  const now = new Date(2026, 0, 2, 12, 0, 0).getTime()
  const cfg = cfgWith({}, {}, { threshold: 80, risePerTick: 0 })
  const out = await tickOnce({ ctx: {}, home: h, cfg, now, force: true, inject: async () => ({ ok: true }) })
  assert.equal(out.results[0].ok, true)
  assert.notEqual(out.results[0].skipped, 'below')
})

test('闸门：换一套方案，门槛跟着变', async () => {
  const h = home()
  const c = defaultConfig()
  c.profiles = c.profiles.map((p) => (p.id === 'p1' ? { ...p, threshold: 80 } : { ...p, threshold: 0, risePerTick: 0, triggerPmax: 1 }))
  const cfg = normalizeConfig({ ...c, sessions: [session({ profileId: 'p2' })] })
  const out = await tickOnce({ ctx: {}, home: h, cfg, force: true, inject: async () => ({ ok: true }) })
  assert.equal(out.results[0].ok, true)
  assert.equal(out.results[0].profile, '主动')
})

test('成功注入：写历史、写记录、推窗口、加事件分', async () => {
  const h = home()
  const cfg = cfgWith({}, {}, { threshold: 0, risePerTick: 0, triggerPmax: 1, releaseBase: 0 })
  const calls = []
  const out = await tickOnce({
    ctx: {}, home: h, cfg, force: true,
    inject: async (_ctx, id, text) => { calls.push({ id, text }); return { ok: true } },
  })
  assert.equal(out.results[0].ok, true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].id, 'session-aaaa1111')
  assert.match(calls[0].text, /\[抽卡\]/)
  const b = readBuckets(h)['session-aaaa1111']
  assert.equal(b.todayCount, 1)
  assert.equal(b.window.length, 1)
  assert.equal(b.w, 0) // 没填扣分、方案默认也 0 → 权重不动
  const rows = readFileSync(join(h, 'history.jsonl'), 'utf8').trim().split('\n')
  assert.equal(rows.length, 1)
  assert.equal(JSON.parse(rows[0]).delivered, true)
  // 记录：抽到了什么
  const runs = recentRuns(h, 5)
  assert.equal(runs.length, 1)
  assert.equal(runs[0].sessionId, 'session-aaaa1111')
  assert.equal(typeof runs[0].event, 'string')
  assert.equal(runs[0].score, null)
})

test('抽到即扣：抽中卡当场按 releaseBase 扣，不等注入结果', async () => {
  const h = home()
  const cfg = cfgWith({}, {}, { threshold: 0, risePerTick: 0, triggerPmax: 1, releaseBase: 40, wFloor: -100 })
  const before = readBuckets(h)['session-aaaa1111']
  const out = await tickOnce({
    ctx: {}, home: h, cfg, force: true,
    inject: async () => ({ ok: true }),
  })
  assert.equal(out.results[0].ok, true)
  const b = readBuckets(h)['session-aaaa1111']
  assert.equal(before, undefined) // 本来是空的，涨跌都在这一拍里
  const spendRow = JSON.parse(readFileSync(join(h, 'ledger.jsonl'), 'utf8').trim().split('\n').filter((x) => x.includes('"spend"')).pop())
  assert.equal(spendRow.delta, -40)
  assert.equal(spendRow.w0, 0)
  assert.equal(b.w, spendRow.w1)
})

test('抽到即加：扣分填负数，权重就往上走', async () => {
  const h = home()
  const cfg = cfgWith({}, {}, { threshold: 0, risePerTick: 0, triggerPmax: 1, releaseBase: 40, wFloor: -100 })
  cfg.pools[0].events = cfg.pools[0].events.map((e) => ({ ...e, cost: -7 }))
  await tickOnce({ ctx: {}, home: h, cfg, force: true, inject: async () => ({ ok: true }) })
  const spend = JSON.parse(readFileSync(join(h, 'ledger.jsonl'), 'utf8').trim().split('\n').filter((x) => x.includes('"spend"')).pop())
  assert.equal(spend.delta, 7, '-7 的扣分等于加 7')
})

test('dryRun：渲染但不注入、不记账、不写记录', async () => {
  const h = home()
  const cfg = cfgWith({ dryRun: true }, {}, { threshold: 0, risePerTick: 0, triggerPmax: 1 })
  const calls = []
  const out = await tickOnce({
    ctx: {}, home: h, cfg, force: true,
    inject: async () => { calls.push(1); return { ok: true } },
  })
  assert.equal(calls.length, 0)
  assert.equal(out.results[0].dryRun, true)
  assert.match(out.results[0].text, /\[抽卡\]/)
  const b = readBuckets(h)['session-aaaa1111']
  assert.equal(b.todayCount, 0)
  assert.equal(recentRuns(h, 5).length, 0)
})

test('会话没在跑：不记账、不写历史', async () => {
  const h = home()
  const cfg = cfgWith({}, {}, { threshold: 0, risePerTick: 0, triggerPmax: 1 })
  const out = await tickOnce({ ctx: {}, home: h, cfg, force: true, inject: async () => ({ ok: false, error: 'not-running' }) })
  assert.equal(out.results[0].skipped, 'inject-not-running')
  assert.equal(existsSync(join(h, 'history.jsonl')), false)
  assert.equal(recentRuns(h, 5).length, 0)
  // 没注进去也照扣——抽到就算发生
  const rows = readFileSync(join(h, 'ledger.jsonl'), 'utf8').trim().split('\n').map((x) => JSON.parse(x))
  const spend = rows.filter((r) => r.kind === 'spend').pop()
  assert.equal(spend.delta, -40)
  assert.equal(spend.w0, 0)
  assert.equal(out.results[0].w, spend.w1)
})

test('记录：分数只补给最近一条没打分的，补过就不再动', () => {
  const h = home()
  appendRun(h, { at: 1, sessionId: 'session-a', event: 'chat', eventLabel: '说句话', w0: 50, w1: 60, text: 'x' })
  appendRun(h, { at: 2, sessionId: 'session-b', event: 'video', eventLabel: '刷视频', w0: 50, w1: 60, text: 'y' })
  assert.equal(scoreRun(h, 'session-a', 80, 3), true)
  assert.equal(recentRuns(h, 5).find((r) => r.sessionId === 'session-a').score, 80)
  // 已经打过分，再补就返回 false、不改旧值
  assert.equal(scoreRun(h, 'session-a', 10, 4), false)
  assert.equal(recentRuns(h, 5).find((r) => r.sessionId === 'session-a').score, 80)
  // 别的会话不受影响
  assert.equal(recentRuns(h, 5).find((r) => r.sessionId === 'session-b').score, null)
  // 没记录过的会话：补不上，不编
  assert.equal(scoreRun(h, 'session-zzz', 50, 5), false)
})

test('记录：只留最近 RUNS_MAX 条', () => {
  const h = home()
  for (let i = 0; i < 410; i += 1) appendRun(h, { at: i, sessionId: 'session-a', event: 'chat', text: 'x' })
  const rows = recentRuns(h, 999)
  assert.ok(rows.length <= 400)
  assert.equal(rows[0].at, 409) // 倒序，最新在前
})

test('分数解析：0-10 与 0-100 都认', () => {
  assert.equal(parseScore('聊得不错 [SCORE 8]'), 80)
  assert.equal(parseScore('[SCORE 100]'), 100)
  assert.equal(parseScore('[SCORE 0]'), 0)
  assert.equal(parseScore('没有分数'), null)
})

test('结算：分越高扣得越少', () => {
  assert.ok(costOf(0) > costOf(50))
  assert.ok(costOf(50) > costOf(100))
  assert.equal(costOf(100, { base: 40, span: 40 }), 40)
  assert.equal(costOf(0, { base: 40, span: 40 }), 80)
  assert.equal(settleRound(60, 80, { base: 40, span: 40, floor: -50 }), 12)
  assert.equal(settleRound(0, 0, { base: 40, span: 40, floor: -50 }), -50)
})

test('textOfMessage：只取 text 段', () => {
  const t = textOfMessage({ content: [{ type: 'text', text: 'a' }, { type: 'image' }, { type: 'text', text: 'b' }] })
  assert.equal(t, 'a\nb')
})

/** 造一个假的 ctx：只实现 we subscribe 的 on()，手动 fire 事件 */
function fakeCtx() {
  const handlers = []
  return {
    on(name, fn) { handlers.push({ name, fn }) },
    emit(name, session, event) { for (const h of handlers) if (h.name === name) h.fn(session, event) },
    handlerCount: () => handlers.length,
  }
}

test('反馈：armed 才结算，分数按方案扣，并补进记录', async () => {
  const h = home()
  const ctx = fakeCtx()
  const cfg = cfgWith({}, {}, { releaseBase: 40, releaseSpan: 40, wFloor: -50 })
  writeBuckets(h, { 'session-aaaa1111': { ...bucketOf({}, 'session-aaaa1111'), w: 60 } })
  appendRun(h, { at: 1, sessionId: 'session-aaaa1111', event: 'chat', eventLabel: '说句话', w0: 50, w1: 60, text: 'x' })

  const fb = createFeedback({ ctx, home: h, getConfig: () => cfg, clock: () => 10_000 })
  assert.equal(fb.pendingCount(), 0)
  fb.arm('session-aaaa1111')
  assert.equal(fb.pendingCount(), 1)

  ctx.emit('session/event', { id: 'session-aaaa1111' }, {
    type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text: '聊得开心 [SCORE 10]' }] } },
  })
  ctx.emit('session/event', { id: 'session-aaaa1111' }, { type: 'turn/end', data: { reason: { kind: 'ok' } } })

  assert.equal(fb.pendingCount(), 0)
  const b = readBuckets(h)['session-aaaa1111']
  assert.equal(b.w, 20) // 60 - (40 + 0) = 20
  assert.equal(recentRuns(h, 5)[0].score, 100)
  fb.dispose()
})

test('反馈：HOLD 不结算（权重不动、记录不补分）', () => {
  const h = home()
  const ctx = fakeCtx()
  const cfg = cfgWith({}, {}, { releaseBase: 40, releaseSpan: 40, wFloor: -50 })
  writeBuckets(h, { 'session-aaaa1111': { ...bucketOf({}, 'session-aaaa1111'), w: 60 } })
  appendRun(h, { at: 1, sessionId: 'session-aaaa1111', event: 'chat', eventLabel: '说句话', w0: 50, w1: 60, text: 'x' })

  const fb = createFeedback({ ctx, home: h, getConfig: () => cfg, clock: () => 10_000 })
  fb.arm('session-aaaa1111')
  ctx.emit('session/event', { id: 'session-aaaa1111' }, {
    type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text: '[HOLD]' }] } },
  })
  ctx.emit('session/event', { id: 'session-aaaa1111' }, { type: 'turn/end', data: { reason: { kind: 'ok' } } })

  assert.equal(readBuckets(h)['session-aaaa1111'].w, 60)
  assert.equal(recentRuns(h, 5)[0].score, null)
  fb.dispose()
})

test('反馈：没写分数按 5 分（50）算', () => {
  const h = home()
  const ctx = fakeCtx()
  const cfg = cfgWith({}, {}, { releaseBase: 40, releaseSpan: 40, wFloor: -50 })
  writeBuckets(h, { 'session-aaaa1111': { ...bucketOf({}, 'session-aaaa1111'), w: 60 } })
  const fb = createFeedback({ ctx, home: h, getConfig: () => cfg, clock: () => 10_000 })
  fb.arm('session-aaaa1111')
  ctx.emit('session/event', { id: 'session-aaaa1111' }, {
    type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text: '忘了打分' }] } },
  })
  ctx.emit('session/event', { id: 'session-aaaa1111' }, { type: 'turn/end', data: { reason: { kind: 'ok' } } })
  assert.equal(readBuckets(h)['session-aaaa1111'].w, 0) // 60 - (40 + 20)
  fb.dispose()
})

test('话头多套：老配置只有 cue 一份 → 自动包成一套「默认」，模板不丢', () => {
  const cfg = normalizeConfig({ cue: { template: '[老话头] {{line}}', empty: '没料' } })
  assert.equal(cfg.cues.length, 1)
  assert.equal(cfg.cues[0].id, 'c1')
  assert.equal(cfg.cues[0].name, '默认')
  assert.equal(cfg.cues[0].template, '[老话头] {{line}}')
  assert.equal(cfg.cues[0].empty, '没料')
  assert.equal(cfg.defaultCueId, 'c1')
})

test('话头多套：会话能绑某一套，没绑用默认那套，绑到不存在的退回默认', () => {
  const cfg = normalizeConfig({
    cues: [{ id: 'c1', name: '日常', template: 'A {{line}}' }, { id: 'c2', name: '深夜', template: 'B {{line}}' }],
    defaultCueId: 'c2',
    sessions: [
      { sessionId: 'session-aaaaaaaa-1111', cueId: 'c1' },
      { sessionId: 'session-bbbbbbbb-2222' },
      { sessionId: 'session-cccccccc-3333', cueId: 'c9' },
    ],
  })
  assert.equal(cueOf(cfg, cfg.sessions[0]).name, '日常')
  assert.equal(cueOf(cfg, cfg.sessions[1]).name, '深夜')
  assert.equal(cfg.sessions[2].cueId, '')
  assert.equal(cueOf(cfg, cfg.sessions[2]).name, '深夜')
  assert.equal(cueOf(cfg, null).name, '深夜')
})

test('话头多套：id 重复只留一条、最多 12 套、名字空叫「未命名」', () => {
  const dup = normalizeCues([{ id: 'c1', name: '甲', template: 'x' }, { id: 'c1', name: '乙', template: 'y' }])
  assert.equal(dup.length, 1)
  assert.equal(dup[0].name, '甲')
  assert.equal(normalizeCueSet({ id: 'c3' }).name, '未命名')
  assert.equal(newCueId([{ id: 'c1' }, { id: 'c3' }]), 'c2')
  const many = normalizeCues(Array.from({ length: 20 }, (_, i) => ({ id: 'c' + (i + 1), name: 'n' + i })))
  assert.equal(many.length, CUE_SETS_MAX)
})

test('话头多套：存盘读回来，会话绑的那套还在', () => {
  const home = mkdtempSync(join(tmpdir(), 'poke-cue-'))
  const cfg = defaultConfig()
  cfg.cues.push(normalizeCueSet({ name: '群里', template: '群话头 {{line}}' }, newCueId(cfg.cues)))
  const id = cfg.cues[cfg.cues.length - 1].id
  cfg.defaultCueId = id
  cfg.sessions.push(normalizeSession({ sessionId: 'session-dddddddd-4444', cueId: 'c1' }))
  assert.equal(writeConfig(home, cfg), true)
  const back = readConfig(home)
  assert.equal(back.cues.length, 2)
  assert.equal(back.defaultCueId, id)
  assert.equal(back.sessions[0].cueId, 'c1')
  assert.equal(cueOf(back, back.sessions[0]).id, 'c1')
})

test('定时抽卡：时刻表洗干净（去重、升序、认全角冒号、上限）', () => {
  assert.deepEqual(parseTimes('9:00, 21:30 07:00 9:00'), ['07:00', '09:00', '21:30'])
  assert.deepEqual(parseTimes(['23:59', '00:00']), ['00:00', '23:59'])
  assert.deepEqual(parseTimes('09：05'), ['09:05'])
  assert.deepEqual(parseTimes(['25:00', 'aa', '', '7:5']), [])
  const many = parseTimes(Array.from({ length: 20 }, (_, i) => String(i % 24).padStart(2, '0') + ':00'))
  assert.equal(many.length, TIMES_MAX)
})

test('定时卡：到点才算，抽过的不再抽，第二天的同名档要重抽', () => {
  const t = normalizeTimer({ id: 't1', name: '早上', time: '09:00' })
  const times = [t.time]
  const at = (h, m, day) => new Date(2026, 10, day, h, m, 0, 0).getTime()
  assert.equal(dueSlotFor(times, [], at(8, 59, 30), t.id), null, '没到点不该抽')
  const first = dueSlotFor(times, [], at(9, 0, 30), t.id)
  assert.equal(first.hhmm, '09:00')
  assert.equal(first.missed, false)
  assert.ok(first.slotId.includes('t1'), '档位要带卡片 id，两张卡同刻不能互相顶掉')
  const fired = markFired([], first.slotId)
  assert.equal(dueSlotFor(times, fired, at(9, 1, 30), t.id), null, '同一档抽过就不该再抽')
  assert.equal(dueSlotFor(times, fired, at(9, 0, 31), t.id).hhmm, '09:00', '第二天同一时刻还得抽')
})

test('定时卡：迟到超过 CATCHUP_MIN 只算错过，不补抽', () => {
  const late = new Date(2026, 10, 30, 9, CATCHUP_MIN + 5, 0, 0).getTime()
  const slot = dueSlotFor(['09:00'], [], late, 't1')
  assert.equal(slot.missed, true)
  assert.ok(slot.lateMin > CATCHUP_MIN)
  assert.equal(slotKey(late, '09:00').endsWith('09:00'), true)
})

test('定时卡：卡自己关着就不交出来；两张卡绑在会话上；存盘读回来还在', () => {
  const cfg0 = defaultConfig()
  cfg0.timers = [normalizeTimer({ id: 't1', name: '早上', time: '09:00', enabled: false })]
  assert.deepEqual(timersOf(cfg0, { timers: ['t1'] }), [], '卡关着就当没绑')

  const home = mkdtempSync(join(tmpdir(), 'poke-sched-'))
  const cfg = defaultConfig()
  cfg.timers = [
    normalizeTimer({ id: 't1', name: '早上', time: '09:00' }),
    normalizeTimer({ id: 't2', name: '晚上', time: '21:30' }),
  ]
  cfg.sessions = [normalizeSession({ sessionId: 'session-aaaa1111', timers: ['t1', 't2'] })]
  assert.equal(writeConfig(home, cfg), true)
  const back = readConfig(home)
  assert.deepEqual(back.timers.map((t) => t.time), ['09:00', '21:30'])
  assert.deepEqual(back.sessions[0].timers, ['t1', 't2'])
  assert.equal(timersOf(back, back.sessions[0]).length, 2)
})

test('定时卡：老配置（方案里的 scheduleTimes）自动拆成卡并绑回会话', () => {
  const legacy = normalizeConfig({
    profiles: [{ id: 'p1', name: '常用', scheduleEnabled: true, scheduleTimes: ['09:00', '21:30'] }],
    sessions: [{ sessionId: 'session-aaaa1111', profileId: 'p1' }],
  })
  assert.equal(legacy.timers.length, 2)
  assert.deepEqual(legacy.timers.map((t) => t.time), ['09:00', '21:30'])
  assert.deepEqual(legacy.sessions[0].timers, legacy.timers.map((t) => t.id))
})

test('定时卡：固定一件事时，卡上写的名字、扣多少、加分都算数（加分可为负）', async () => {
  const h = home()
  const now = new Date(2026, 11, 2, 9, 0, 5).getTime()
  const cfg = cfgWith(
    {
      timers: [normalizeTimer({
        id: 't1', name: '早上', time: '09:00', mode: 'event',
        label: '叫他喝口水', cost: 12, bonus: -5,
      })],
    },
    { timers: ['t1'], enabled: false },
    { threshold: 100, risePerTick: 0, triggerPmax: 0 },
  )
  const out = await tickOnce({ ctx: {}, home: h, cfg, now, inject: async () => ({ ok: true }) })
  const r = out.results[0]
  assert.equal(r.scheduled, '早上 09:00')
  assert.equal(r.event, 'timer:t1')
  assert.equal(recentRuns(h, 5)[0].eventLabel, '叫他喝口水')
  const rows = readFileSync(join(h, 'ledger.jsonl'), 'utf8').trim().split('\n').map((x) => JSON.parse(x))
  const spend = rows.filter((x) => x.kind === 'spend').pop()
  assert.equal(spend.delta, -12, '扣多少用卡上的')
  assert.equal(rows.filter((x) => x.kind === 'bonus').length, 0, '不再有单独的加分流水')
})

test('事件独立扣分：填了 cost 按事件的扣，没填回落到 releaseBase', async () => {
  const h = home()
  const cfg = cfgWith({}, {}, { threshold: 0, risePerTick: 0, triggerPmax: 1, releaseBase: 40 })
  assert.equal(eventCost({ cost: 7 }), 7)
  assert.equal(eventCost({}), null)
  assert.equal(eventCost({ cost: -3 }), -3, '负数就是加分')
  assert.equal(eventAfterMin({ afterMin: 25 }), 25)
  assert.equal(eventAfterMin({ afterMin: 0 }), 0)
  assert.equal(eventAfterMin({}), 0)

  cfg.pools[0].events = cfg.pools[0].events.map((e, i) => ({ ...e, enabled: i === 0, cost: 7 }))
  await tickOnce({ ctx: {}, home: h, cfg, force: true, inject: async () => ({ ok: true }) })
  const spend = readFileSync(join(h, 'ledger.jsonl'), 'utf8').trim().split('\n')
    .map((x) => JSON.parse(x)).filter((r) => r.kind === 'spend').pop()
  assert.equal(spend.delta, -7)

  const h2 = home()
  cfg.pools[0].events = cfg.pools[0].events.map((e) => ({ ...e, cost: null }))
  await tickOnce({ ctx: {}, home: h2, cfg, force: true, inject: async () => ({ ok: true }) })
  const spend2 = readFileSync(join(h2, 'ledger.jsonl'), 'utf8').trim().split('\n')
    .map((x) => JSON.parse(x)).filter((r) => r.kind === 'spend').pop()
  assert.equal(spend2.delta, -40)
})

test('事件带 afterMin：抽中当场排一条回访，时间 = 现在 + 分钟数', async () => {
  const h = home()
  const now = new Date(2026, 11, 2, 21, 45, 0).getTime()
  const cfg = cfgWith({}, {}, { threshold: 0, risePerTick: 0, triggerPmax: 1 })
  cfg.pools[0].events = cfg.pools[0].events.map((e, i) => ({ ...e, enabled: i === 0, afterMin: 25 }))
  const got = []
  const out = await tickOnce({
    ctx: {}, home: h, cfg, force: true, now,
    inject: async () => ({ ok: true }),
    scheduleAfter: (x) => { got.push(x); return true },
  })
  assert.equal(out.results[0].skipped, undefined)
  assert.equal(got.length, 1)
  assert.equal(got[0].at, now + 25 * 60_000)
  assert.equal(got[0].sessionId, 'session-aaaa1111')
  assert.equal(got[0].eventId, cfg.pools[0].events[0].id)

  // afterMin 为 0 就不排
  const h2 = home()
  const got2 = []
  cfg.pools[0].events = cfg.pools[0].events.map((e) => ({ ...e, afterMin: 0 }))
  await tickOnce({
    ctx: {}, home: h2, cfg, force: true, now,
    inject: async () => ({ ok: true }),
    scheduleAfter: (x) => { got2.push(x); return true },
  })
  assert.equal(got2.length, 0)
})

test('回访轮：用同一张卡，不重抽、不加分、不重扣，只注入一次', async () => {
  const h = home()
  const cfg = cfgWith({}, {}, { threshold: 0, risePerTick: 0, triggerPmax: 1, releaseBase: 40 })
  cfg.pools[0].events = cfg.pools[0].events.map((e, i) => ({ ...e, enabled: i === 0, afterMin: 25 }))
  const evId = cfg.pools[0].events[0].id
  const texts = []
  const got = []
  const out = await tickOnce({
    ctx: {}, home: h, cfg, force: true, afterEventId: evId,
    inject: async (_ctx, _sid, text) => { texts.push(text); return { ok: true } },
    scheduleAfter: (x) => { got.push(x); return true },
  })
  assert.equal(out.results[0].skipped, undefined)
  assert.equal(out.results[0].event, evId)
  assert.equal(texts.length, 1)
  const rows = existsSync(join(h, 'ledger.jsonl'))
    ? readFileSync(join(h, 'ledger.jsonl'), 'utf8').trim().split('\n').map((x) => JSON.parse(x))
    : []
  assert.equal(rows.filter((r) => r.kind === 'spend').length, 0)
  assert.equal(rows.filter((r) => r.kind === 'bonus').length, 0)
  assert.equal(got.length, 0, '回访轮不能再排回访')
})

test('会话开关关掉：拍子不跳，但绑的定时卡到点照抽', async () => {
  const h = home()
  const now = new Date(2026, 11, 2, 21, 45, 0).getTime()
  const cfg = cfgWith(
    { timers: [normalizeTimer({ id: 't1', name: '晚上', time: '21:45' })] },
    { enabled: false, timers: ['t1'] },
    { threshold: 0, risePerTick: 0, triggerPmax: 1 },
  )
  const out = await tickOnce({ ctx: {}, home: h, cfg, now, inject: async () => ({ ok: true }) })
  assert.equal(out.results[0].skipped, undefined)
  assert.equal(out.results[0].scheduled, '晚上 21:45')
  assert.ok(out.results[0].event)

  // 没有定时、开关关着：拍子就不该跳
  const h2 = home()
  const cfg2 = cfgWith({}, { enabled: false }, { threshold: 0, risePerTick: 0, triggerPmax: 1 })
  const out2 = await tickOnce({ ctx: {}, home: h2, cfg: cfg2, now, inject: async () => ({ ok: true }) })
  assert.equal(out2.results[0].skipped, 'session-off')
})

test('回访那句：手写了就原样说，不套模板；留空就再说一遍同一件事', async () => {
  const h = home()
  const now = new Date(2026, 11, 2, 21, 45, 0).getTime()
  const cfg = cfgWith({}, {}, { threshold: 0, risePerTick: 0, triggerPmax: 1 })
  cfg.pools[0].events = cfg.pools[0].events.map((e, i) => ({
    ...e, enabled: i === 0, afterMin: 30, afterText: '刚才那事我又想了想，还是想跟你说一声。',
  }))
  const got = []
  await tickOnce({
    ctx: {}, home: h, cfg, force: true, now,
    inject: async () => ({ ok: true }),
    scheduleAfter: (x) => { got.push(x); return true },
  })
  assert.equal(got[0].text, '刚才那事我又想了想，还是想跟你说一声。')

  // 回访轮：带着那句回来，注入的就是手写原文
  const texts = []
  const out = await tickOnce({
    ctx: {}, home: h, cfg, force: true, now,
    afterEventId: got[0].eventId, afterText: got[0].text,
    inject: async (_ctx, _sid, text) => { texts.push(text); return { ok: true } },
  })
  assert.equal(out.results[0].skipped, undefined)
  assert.equal(texts.length, 1)
  assert.equal(texts[0], '刚才那事我又想了想，还是想跟你说一声。')
  assert.doesNotMatch(texts[0], /\[抽卡\]/)

  // 留空：回到同一张卡的话头（带 [抽卡] 头）
  const h2 = home()
  const texts2 = []
  await tickOnce({
    ctx: {}, home: h2, cfg, force: true, now,
    afterEventId: cfg.pools[0].events[0].id, afterText: '',
    inject: async (_ctx, _sid, text) => { texts2.push(text); return { ok: true } },
  })
  assert.match(texts2[0], /\[抽卡\]/)
})

test('回访待办把这句话存下来，重启读回来还在', async () => {
  const h = home()
  const now = Date.now()
  const a = createAftercare({ home: h, now: () => now, onFire: async () => {} })
  a.schedule({ sessionId: 'session-aaaa1111', at: now + 60_000, eventId: 'chat', text: '手写的那句' })
  assert.deepEqual(a.list().map((x) => x.text), ['手写的那句'])
  a.stop()

  const b = createAftercare({ home: h, now: () => now, onFire: async () => {} })
  b.restore()
  assert.deepEqual(b.list().map((x) => x.text), ['手写的那句'])
  b.stop()
})

test('定时卡：扣分负数能落盘读回，固定一件事没填就落 40', () => {
  const h = home()
  const cfg = defaultConfig()
  cfg.timers = [
    normalizeTimer({ id: 't1', name: '晚上', time: '21:30', mode: 'event', label: '喝水', cost: -7 }),
    normalizeTimer({ id: 't2', name: '中午', time: '12:00', mode: 'event', label: '吃饭' }),
  ]
  cfg.sessions = [{ sessionId: 'session-abc12345', label: '私聊', enabled: true, profileId: cfg.profiles[0].id, poolId: cfg.pools[0].id, cueId: '', timers: ['t1', 't2'] }]
  writeConfig(h, cfg)
  const back = readConfig(h)
  assert.equal(back.timers.find((t) => t.id === 't1').cost, -7, '负数就是加分，别被夹成 0')
  assert.equal(back.timers.find((t) => t.id === 't2').cost, 40, '固定一件事没填 = 40')
  assert.deepEqual(back.sessions[0].timers, ['t1', 't2'], '绑定要落盘')
  assert.ok(readFileSync(join(h, 'config.json'), 'utf8').includes('-7'), '磁盘上真有这个数')
})

test('回访：卡被删了也认得出那件事——用当时的样子说，不再扣分、不再排回访', async () => {
  const h = home()
  const now = new Date(2026, 11, 2, 22, 0, 0).getTime()
  const cfg = cfgWith({}, {}, { threshold: 0, risePerTick: 0, triggerPmax: 1 })
  cfg.pools[0].events = cfg.pools[0].events.map((e, i) => ({ ...e, enabled: i === 0, cost: 7 }))
  const got = []
  const out = await tickOnce({
    ctx: {}, home: h, cfg, now, force: true,
    afterEventId: 'timer:t1', afterText: '',
    afterEvent: { id: 'timer:t1', label: '叫他喝口水', hint: '', adapter: 'chat', cost: -3 },
    inject: async () => ({ ok: true }),
    scheduleAfter: (x) => { got.push(x); return true },
  })
  const r = out.results[0]
  assert.equal(r.ok, true)
  assert.equal(r.event, 'timer:t1', '回访该用原来那张卡，不是随机抽一张')
  assert.ok(r.text.includes('叫他喝口水'), '话头用当时那件事的名字')
  assert.equal(got.length, 0, '回访轮不能再排回访')
  const rows = existsSync(join(h, 'ledger.jsonl'))
    ? readFileSync(join(h, 'ledger.jsonl'), 'utf8').trim().split('\n').map((x) => JSON.parse(x))
    : []
  assert.equal(rows.filter((x) => x.kind === 'spend').length, 0, '回访不重复扣分')
})

test('回访：ID 对不上又没快照，就跳过（宁可不抽，也别随机抽一张再扣一次）', async () => {
  const h = home()
  const now = new Date(2026, 11, 2, 22, 0, 0).getTime()
  const cfg = cfgWith({}, {}, { threshold: 0, risePerTick: 0, triggerPmax: 1 })
  const out = await tickOnce({
    ctx: {}, home: h, cfg, now, force: true,
    afterEventId: 'gone:1', afterText: '',
    inject: async () => ({ ok: true }),
  })
  assert.equal(out.results[0].skipped, 'noevent')
  assert.equal(existsSync(join(h, 'runs.json')) && readFileSync(join(h, 'runs.json'), 'utf8').includes('gone:1'), false)
})

test('定时卡：卡上指的池子没了，就跳过并说明，不偷偷改用会话自己的池', async () => {
  const h = home()
  const now = new Date(2026, 11, 2, 21, 45, 0).getTime()
  const cfg = cfgWith(
    { timers: [normalizeTimer({ id: 't1', name: '晚上', time: '21:45', mode: 'pool', poolId: 'e99' })] },
    { timers: ['t1'], enabled: false },
    { threshold: 0, risePerTick: 0, triggerPmax: 1 },
  )
  const out = await tickOnce({ ctx: {}, home: h, cfg, now, inject: async () => ({ ok: true }) })
  assert.equal(out.results[0].skipped, 'timer-pool-missing')
})

test('干跑不吃定时档：干跑几次都还抽得到，真开跑还能抽', async () => {
  const h = home()
  const now = new Date(2026, 11, 2, 21, 45, 0).getTime()
  const cfg = cfgWith(
    { timers: [normalizeTimer({ id: 't1', name: '晚上', time: '21:45', mode: 'event', label: '说晚安' })] },
    { timers: ['t1'], enabled: false },
    { threshold: 0, risePerTick: 0, triggerPmax: 1 },
  )
  cfg.dryRun = true
  const a = await tickOnce({ ctx: {}, home: h, cfg, now, inject: async () => ({ ok: true }) })
  assert.equal(a.results[0].dryRun, true)
  const b = await tickOnce({ ctx: {}, home: h, cfg, now: now + 60_000, inject: async () => ({ ok: true }) })
  assert.equal(b.results[0].dryRun, true, '干跑过的那一档没被吃掉，还能再来')
  cfg.dryRun = false
  const c = await tickOnce({ ctx: {}, home: h, cfg, now: now + 120_000, inject: async () => ({ ok: true }) })
  assert.equal(c.results[0].ok, true, '真开跑还能抽到同一档')
})

test('注入失败不吃定时档：下一次还能重来', async () => {
  const h = home()
  const now = new Date(2026, 11, 2, 21, 45, 0).getTime()
  const cfg = cfgWith(
    { timers: [normalizeTimer({ id: 't1', name: '晚上', time: '21:45', mode: 'event', label: '说晚安' })] },
    { timers: ['t1'], enabled: false },
    { threshold: 0, risePerTick: 0, triggerPmax: 1 },
  )
  const bad = async () => ({ ok: false, error: 'not-running' })
  const a = await tickOnce({ ctx: {}, home: h, cfg, now, inject: bad })
  assert.equal(a.results[0].skipped, 'inject-not-running')
  const b = await tickOnce({ ctx: {}, home: h, cfg, now: now + 60_000, inject: bad })
  assert.equal(b.results[0].skipped, 'inject-not-running', '没注进去就不该吃掉档位')
  const c = await tickOnce({ ctx: {}, home: h, cfg, now: now + 120_000, inject: async () => ({ ok: true }) })
  assert.equal(c.results[0].ok, true)
})
