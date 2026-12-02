/**
 * 「抽到的卡」记录 —— 只记一件事：这一拍抽到了什么。
 * ============================================================================
 * 干什么：每次真注入成功，往 `$DSH_HOME/poke/runs.json` 里压一条
 *         `{ at, sessionId, label, event, eventLabel, w0, w1, text }`；
 *         最多留 400 条（够回看，也不会把文件撑大）。
 *
 * 什么时候用：`tick.mjs` 注入成功后记一条；面板「抽到的卡」页读它。
 *
 * 什么时候别用：不要拿它当权重账本（那是 `ledger.mjs`，记的是每一笔涨/扣）；
 *         也不要指望它记「她具体做了什么」——抽卡机不管执行，只记它抽了什么。
 *
 * 常见坑：runs.json 整份读改写，别在里面塞大文本；`text` 只留前 400 字。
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
    text: String(entry.text ?? '').slice(0, TEXT_MAX),
  })
  return writeJson(runsFile(home), list.slice(-RUNS_MAX)) !== false
}

/** 面板用：最近的在前 */
export function recentRuns(home, limit = 50) {
  const n = Math.max(1, Math.min(RUNS_MAX, Number(limit) || 50))
  return readRuns(home).slice(-n).reverse()
}

export function ensureRuns(home) {
  ensureDir(home)
}
