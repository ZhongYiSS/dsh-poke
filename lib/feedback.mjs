/**
 * 回收 —— 她回复之后，把这一轮的分读回来、落到权重上。
 * ============================================================================
 * 干什么：订阅 `session/event`；注入过的会话在回合结束时，从正文里读
 *         `[SCORE n]`（0–10 或 0–100 都认）和 `[HOLD]`，算这一轮花掉多少权重。
 * 什么时候用：`apply()` 里订阅一次，跟插件同生共死。
 * 什么时候别用：**别按「他说话」来结算**——抽卡机只结算自己喊醒的那些轮
 *         （靠 `arm()` 登记），他跟会话随便聊不关我们的事。
 * 常见坑：①`turn/end` 的 `reason.kind === 'error'` 也要结算（那轮也花了权重），
 *         但读到的正文可能是空的 → 按中性分算。②`[HOLD]` 是「这轮不算」，
 *         一分不扣也不补；它的「吞掉」由通道插件负责，不是我们。
 *         ③扣分公式：`base + (1 - score/100) × span` —— 分越高扣得越少。
 * ============================================================================
 */
import { readBuckets, writeBuckets, bucketOf, appendHistory } from './state.mjs'
import { clamp } from './weight.mjs'
import { hasHold, matchScore } from './markers.js'
import { appendLedger } from './ledger.mjs'
import { profileOf } from './config.mjs'
import { scoreRun } from './runs.mjs'

const msgOf = (e) => (e && e.message ? e.message : String(e))

/** 正文里 `[SCORE n]` → 0–100（`n ≤ 10` 当 0–10 分制，再 ×10）；没有返回 null */
export function parseScore(text) {
  const raw = matchScore(text)
  if (raw === null) return null
  let n = Number(raw)
  if (!Number.isFinite(n)) return null
  if (n <= 10) n = n * 10
  return Math.max(0, Math.min(100, n))
}

/** 一轮的代价：分越高扣得越少；`score = 0` 扣 base+span，`score = 100` 只扣 base */
export function costOf(score100, { base = 40, span = 40 } = {}) {
  const s = Math.max(0, Math.min(100, Number(score100) || 0))
  return Math.max(0, Number(base) || 0) + (1 - s / 100) * Math.max(0, Number(span) || 0)
}

/** 结算一轮：只扣，不补（抽卡机不做「倒赚」，免得权重越聊越高） */
export function settleRound(w, score100, { base = 40, span = 40, floor = -50 } = {}) {
  return clamp(clamp(w, floor) - costOf(score100, { base, span }), floor)
}

/** 从一条 message 里抠出纯文本 */
export function textOfMessage(message) {
  const parts = message?.content
  if (!Array.isArray(parts)) return ''
  return parts
    .filter((p) => p && p.type === 'text')
    .map((p) => String(p.text ?? ''))
    .join('\n')
    .trim()
}

/**
 * 订阅会话事件。
 * @returns {{arm:Function, dispose:Function, pendingCount:Function}}
 */
export function createFeedback({ ctx, home, getConfig, log = () => {}, clock = () => Date.now() }) {
  /** sessionId → { armedAt }；只有注入过的轮才结算 */
  const armed = new Map()
  /** sessionId → 这一轮她说的话（最后一条 assistant 文本） */
  const said = new Map()

  const arm = (sessionId) => {
    const id = String(sessionId ?? '')
    if (id === '') return
    armed.set(id, { armedAt: clock() })
    said.delete(id)
  }

  const unarm = (sessionId) => {
    armed.delete(String(sessionId ?? ''))
    said.delete(String(sessionId ?? ''))
  }

  const onEvent = (session, event) => {
    const id = String(session?.id ?? '')
    if (id === '' || !armed.has(id)) return
    const type = event?.type

    if (type === 'assistant/message') {
      const text = textOfMessage(event?.data?.message)
      if (text !== '') said.set(id, text)
      return
    }

    if (type !== 'turn/end') return
    const info = armed.get(id)
    armed.delete(id)
    const text = said.get(id) ?? ''
    said.delete(id)
    settleOne({ id, text, armedAt: info?.armedAt ?? 0 })
  }

  const settleOne = ({ id, text, armedAt }) => {
    try {
      const cfg = getConfig()
      const s = (cfg.sessions || []).find((x) => x.sessionId === id)
      if (!s) return
      if (hasHold(text)) {
        appendHistory(home, { at: clock(), event: 'hold', label: s.label || id, delivered: true, mode: 'poke', text })
        log('debug', '这轮她写了 [HOLD]，不结算：' + (s.label || id))
        return
      }
      // 太旧的登记（超过 6 小时）当没发生过：回合没跑起来，别倒扣一笔
      if (armedAt && clock() - armedAt > 6 * 3600_000) {
        log('debug', '这轮登记太久（>6h），不结算：' + (s.label || id))
        return
      }
      const buckets = readBuckets(home)
      const b = bucketOf(buckets, id)
      const w0 = b.w
      const score = parseScore(text)
      const used = score === null ? 50 : score
      // 数字按这个会话绑的权重方案走（0.2.0 起），不再各存一份
      const p = profileOf(cfg, s)
      b.w = settleRound(b.w, used, { base: p.releaseBase, span: p.releaseSpan, floor: p.wFloor })
      b.lastScore = used
      b.lastSettleAt = clock()
      writeBuckets(home, buckets)
      appendLedger(home, {
        at: clock(), chatId: id, kind: 'settle', delta: Math.round((b.w - w0) * 10) / 10,
        w0, w1: b.w, score: used, note: score === null ? '没写分数，按 5 分算' : '',
      })
      // 把分数补到「做过的事」那条记录上（面板「记录」页显示的就是它）
      scoreRun(home, id, used, clock())
      log('info', '结算：' + (s.label || id) + ' 打 ' + used + ' 分，w ' + Math.round(w0) + '→' + Math.round(b.w))
    } catch (e) {
      log('warn', '结算失败：' + msgOf(e))
    }
  }

  let dispose = () => {}
  try {
    dispose = ctx.on('session/event', onEvent)
  } catch (e) {
    log('warn', '订阅会话事件失败（反馈闭环会失效）：' + msgOf(e))
  }

  return {
    arm,
    unarm,
    dispose: () => { try { dispose?.() } catch { /* 收摊 */ } },
    pendingCount: () => armed.size,
  }
}
