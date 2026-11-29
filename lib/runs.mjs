/**
 * 「做过的事」记录 —— 只记两样：抽到了什么、打了几分。
 * ============================================================================
 * 干什么：每次真注入成功，往 `$DSH_HOME/poke/runs.json` 里压一条
 *         `{ at, sessionId, label, event, eventLabel, w0, w1, score, text }`；
 *         那一轮结束时（`feedback.mjs` 的 settle）把分数补到最后一条还没分数的记录上。
 *         最多留 400 条（够回看，也不会把文件撑大）。
 *
 * 什么时候用：`tick.mjs` 注入成功后记一条；`feedback.mjs` 结算后补分数；
 *         面板「记录」页读它。
 *
 * 什么时候别用：不要拿它当权重账本（那是 `ledger.mjs`，记的是每一笔涨/扣）；
 *         也不要指望它记「她具体做了什么」——抽卡机不管执行，只记它抽了什么。
 *
 * 常见坑：①分数补录是「该会话最近一条 score 为 null 的记录」——如果那一轮没打分，
 *         就永远空着（面板显示「—」），这是对的，不编 5 分糊过去。
 *         ②runs.json 整份读改写，别在里面塞大文本；`text` 只留前 400 字。
 * ============================================================================
 */
import { join } from 'node:path'
import { ensureDir, readJson, writeJson } from './state.mjs'

export const RUNS_MAX = 400
export const TEXT_MAX = 400

export function runsFile(home) {
  return join(home, 'runs.json')
}

export function readRuns(home) {
  const raw = readJson(runsFile(home), [])
  return Array.isArray(raw) ? raw.filter((x) => x && typeof x === 'object') : []
}

export function appendRun(home, entry) {
  const list = readRuns(home)
  list.push({
    at: Number(entry.at) || Date.now(),
    sessionId: String(entry.sessionId ?? ''),
    label: String(entry.label ?? ''),
    event: String(entry.event ?? ''),
    eventLabel: String(entry.eventLabel ?? ''),
    w0: Number(entry.w0) || 0,
    w1: Number(entry.w1) || 0,
    score: null,
    text: String(entry.text ?? '').slice(0, TEXT_MAX),
  })
  return writeJson(runsFile(home), list.slice(-RUNS_MAX)) !== false
}

/** 把分数补到该会话最近一条还没分数的记录上；补上了返回 true */
export function scoreRun(home, sessionId, score, at = Date.now()) {
  const list = readRuns(home)
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const x = list[i]
    if (x.sessionId !== sessionId) continue
    if (x.score !== null && x.score !== undefined) break
    x.score = Math.round(Math.min(100, Math.max(0, Number(score) || 0)))
    x.scoredAt = at
    return writeJson(runsFile(home), list) !== false
  }
  return false
}

/** 面板用：最近的在前 */
export function recentRuns(home, limit = 50) {
  const n = Math.max(1, Math.min(RUNS_MAX, Number(limit) || 50))
  return readRuns(home).slice(-n).reverse()
}

export function ensureRuns(home) {
  ensureDir(home)
}
