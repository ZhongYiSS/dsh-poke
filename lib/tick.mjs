/**
 * 一拍 —— 只回答一个问题：「现在该不该喊醒这个会话」。
 * ============================================================================
 * 干什么：按闸门顺序算一遍，该喊就抽事件、渲染话头、注入；不该喊就记下原因。
 *         它**不管**发消息、不管 B站、不管人格——注入完就撒手。
 *
 *         0.2.0 起：每个会话用哪套数字，看它绑的**权重方案**（`profileOf`），
 *         抽什么事件看它绑的**事件池**（`poolOf`）。所以节拍器固定每分钟跳一次，
 *         「这一会话到点没」由方案里的 `tickMinutes` 自己判——不同会话可以有
 *         不同节奏，互不影响。
 *
 * 什么时候用：节拍器（`setInterval`，固定 60 秒）每拍调一次；
 *         面板上的「抽一发」= `force: true` 调一次。
 * 什么时候别用：不要在闸门外自己判断「现在不合适」——所有理由都写进返回值的
 *         `skipped` 里，别处才能解释「为什么没说话」。
 * 常见坑：①扣分在「抽中事件」那一刻（`releaseBase`），不等注入结果、不等回复、也不读评分。
 *         ②闸门顺序有讲究：免打扰必须在涨之前判（否则一夜攒满）、限流必须在
 *         抽之前判（别白抽）、阈值是硬门槛（低于门槛 p 恒 0）。
 *         ③`save()` 要在涨之后——涨之前就落盘等于这一拍白涨。
 * ============================================================================
 */
import { readBuckets, writeBuckets, bucketOf, dayKeyOf, appendHistory, agoText } from './state.mjs'
import { riseByTick, canSpeak, triggerChance, applyCost } from './weight.mjs'
import { drawEvent, eventById, eventCost, eventAfterEnabled, eventAfterMin, eventAfterText } from './events.mjs'
import { renderCue } from './cue.mjs'
import { periodOf, inQuiet } from './period.mjs'
import { pruneWindow, canTrigger } from './limit.mjs'
import { appendLedger } from './ledger.mjs'
import { appendRun } from './runs.mjs'
import { injectText } from './inject.mjs'
import { profileOf, poolOf, cueOf, timersOf, poolById } from './config.mjs'
import { dueSlotFor, markFired } from './schedule.mjs'

const msgOf = (e) => (e && e.message ? e.message : String(e))

/** 显示用的名字：没填备注就用会话 id 尾巴 */
export function labelOf(s) {
  const label = String(s?.label ?? '').trim()
  if (label !== '') return label
  const id = String(s?.sessionId ?? '')
  return id.length > 18 ? id.slice(-12) : id
}

/**
 * 跑一拍：把所有会话各过一遍（每个会话按自己方案的节拍判断到点没）。
 * @returns {{results:Array, skipped?:string}}
 */
export async function tickOnce({
  ctx,
  home,
  cfg,
  log = () => {},
  now = Date.now(),
  rnd = Math.random,
  force = false,
  onlySessionId = null,
  afterEventId = null,
  afterText = '',
  afterEvent = null,
  scheduleAfter = null,
  inject = injectText,
} = {}) {
  const results = []
  if (!cfg || cfg.enabled === false) return { results, skipped: 'disabled' }

  const buckets = readBuckets(home, '_default', true)
  let touched = false

  for (const s of cfg.sessions) {
    if (onlySessionId && s.sessionId !== onlySessionId) continue
    const r = await tickOne({ ctx, home, cfg, s, buckets, log, now, rnd, force, afterEventId, afterText, afterEvent, scheduleAfter, inject })
    if (r.touched) touched = true
    results.push(r)
  }

  if (touched) {
    try { writeBuckets(home, buckets) } catch (e) { log('warn', '权重账本存盘失败：' + msgOf(e)) }
  }
  return { results }
}

async function tickOne({ ctx, home, cfg, s, buckets, log, now, rnd, force, afterEventId = null, afterText = '', afterEvent = null, scheduleAfter = null, inject }) {
  const p = profileOf(cfg, s)
  const out = { sessionId: s.sessionId, label: labelOf(s), profile: p ? p.name || p.id : '', touched: false }
  if (!p) return { ...out, skipped: 'no-profile' }

  const b = bucketOf(buckets, s.sessionId)
  const gapMs = Math.max(1, Number(p.tickMinutes) || 5) * 60_000

  // ⓪ 定时卡（2026-12-03 改成独立卡片）：会话绑了哪几张卡，到点就按卡走，绕开门槛/免打扰/限流/掷骰。
  //    一张卡一个时刻；错过太久（> CATCHUP_MIN）只记账不补，免得一开机会把欠的一串全补出来。
  const myTimers = timersOf(cfg, s)
  let bypass = force === true || afterEventId !== null
  let timerEvent = null
  let timerPoolId = ''
  let slotHit = null
  if (!force && afterEventId === null && myTimers.length > 0) {
    for (const t of myTimers) {
      const slot = dueSlotFor([t.time], b.scheduleFired, now, t.id)
      if (!slot) continue
      out.touched = true
      out.scheduled = (t.name ? t.name + ' ' : '') + slot.hhmm
      if (slot.missed) {
        // 错过太久：这一档记掉，免得以后每分钟刷一遍
        b.scheduleFired = markFired(b.scheduleFired, slot.slotId)
        log('info', '定时卡「' + (t.name || t.time) + '」已经错过 ' + slot.lateMin + ' 分钟，这一档不补抽：' + labelOf(s))
        return { ...out, skipped: 'schedule-missed', w: b.w }
      }
      slotHit = slot
      bypass = true
      if (t.mode === 'event') {
        // 卡片自己就是一件事：名字、扣多少、要不要回访，全在卡上
        timerEvent = {
          id: 'timer:' + t.id,
          label: t.label || t.name || t.time,
          weight: 0,
          hint: '',
          adapter: 'chat',
          enabled: true,
          cost: t.cost === null || t.cost === undefined ? null : t.cost,
          afterEnabled: t.afterEnabled === true,
          afterMin: t.afterMin || 0,
          afterText: t.afterText || '',
        }
      } else timerPoolId = t.poolId
      log('debug', '定时卡「' + (t.name || t.time) + '」到点，硬抽一发：' + labelOf(s))
      break
    }
  }

  // 开关只管拍子：关掉就不主动抽卡，但手动 / 定时 / 回访照走（2026-12-02 定）。
  if (!s.enabled && !bypass) return { ...out, skipped: 'session-off' }

  // ① 没到点（节拍器每分钟跳一次，到点与否看这套方案；force 不看这个）
  if (!bypass && b.lastTickAt && now - b.lastTickAt < gapMs - 5_000) {
    return { ...out, skipped: 'notyet' }
  }

  const finish = (extra) => {
    b.lastTickAt = now
    out.touched = true
    return { ...out, ...extra }
  }

  // ② 免打扰：在涨之前判，免得一晚上攒满
  const quiet = p.quietEnabled ? { enabled: true, from: p.quietFrom, to: p.quietTo } : null
  if (!bypass && inQuiet(new Date(now), quiet)) {
    return finish({ skipped: 'quiet', w: b.w })
  }

  // ③ 涨权重（夹到地板上限）
  const w0 = b.w
  b.w = riseByTick(b.w, p.risePerTick, p.wFloor)
  b.lastRiseAt = now
  if (b.w !== w0) {
    appendLedger(home, { at: now, chatId: s.sessionId, kind: 'rise', delta: Math.round((b.w - w0) * 10) / 10, w0, w1: b.w })
  }

  // ④ 跨天重置（只在减分那侧算「今天几次开口」）
  const dk = dayKeyOf(now)
  if (b.dayKey !== dk) {
    b.dayKey = dk
    b.todayCount = 0
  }

  // ⑤ 滑动窗口限流（limitMax <= 0 视为不限）
  if (!bypass && p.limitMax > 0) {
    b.window = pruneWindow(b.window, p.limitHours, now)
    if (!canTrigger(b.window, p.limitHours, p.limitMax, now)) {
      return finish({ skipped: 'limit', w: b.w, window: b.window.length })
    }
  }

  // ⑥ 阈值是硬门槛
  // 「抽一发」是手动强制：权重没到门槛也照抽（时间/免打扰/限流/掷骰那四关 force 已经放过）
  if (!bypass && !canSpeak(b.w, p.threshold, p.wFloor)) {
    return finish({ skipped: 'below', w: b.w })
  }

  // ⑦ 掷骰
  const chance = triggerChance(b.w, p.threshold, p.triggerPmax, p.wFloor)
  if (!bypass && rnd() > chance) return finish({ skipped: 'roll', w: b.w, p: chance })

  // ⑧ 抽事件（用这个会话绑的事件池）；回访轮用指定那张卡，定时卡指定了池就用它，固定事件就锁那件事
  const pool = poolOf(cfg, s)
  const timerPool = timerPoolId ? poolById(cfg, timerPoolId) : null
  if (timerPoolId && !timerPool) {
    // 卡上指定的池子被删了：宁可这次不抽，也别偷偷改用会话自己的池
    log('warn', '定时卡指的池子已经没了（' + timerPoolId + '）：' + labelOf(s))
    return finish({ skipped: 'timer-pool-missing', w: b.w })
  }
  const events = timerPool ? timerPool.events : (pool ? pool.events : [])
  const pinned = afterEvent || (afterEventId !== null ? eventById(poolOf(cfg, s)?.events || [], afterEventId) : null)
  // 回访轮找不到那张卡（比如卡被删了）：就此打住，别随机抽一张还再扣一次
  const ev = pinned || timerEvent || (afterEventId !== null ? null : drawEvent(events, rnd))
  if (!ev) return finish({ skipped: 'noevent', w: b.w })

  if (!pinned) {
    // ⑨ 抽到即结算：一件事只有一个「扣分」——抽中这张卡就算发生了，不管后面渲染成没成、注没注进去。
    //    没填就用方案的 releaseBase；填负数就等于加分（2026-12-03 定）。
    const cost = eventCost(ev) === null ? p.releaseBase : eventCost(ev)
    if (cost !== 0) {
      const wBeforeSpend = b.w
      b.w = applyCost(b.w, cost, p.wFloor)
      appendLedger(home, {
        at: now, chatId: s.sessionId, kind: 'spend', event: ev.id,
        delta: Math.round((b.w - wBeforeSpend) * 10) / 10, w0: wBeforeSpend, w1: b.w,
      })
    }

    // ⑨′ 排回访：这件事说 N 分钟后再补一句（全硬：到点直接抽，不看门槛/免打扰/限流）
    const afterMin = eventAfterEnabled(ev) ? eventAfterMin(ev) : 0
    if (afterMin > 0 && !cfg.dryRun && typeof scheduleAfter === 'function') {
      const afterText = eventAfterText(ev)
      const ok = scheduleAfter({
        sessionId: s.sessionId,
        at: now + afterMin * 60_000,
        eventId: afterText === '' ? 'chat' : ev.id,
        text: afterText,
        // 留空就不复述同一件事，改成「说句话」；cost 0 免得再扣一次
        event: afterText === ''
          ? { id: 'chat', label: '说句话', hint: '', adapter: 'chat', cost: 0 }
          : { id: ev.id, label: ev.label || ev.id, hint: ev.hint || '', adapter: ev.adapter || 'chat', cost: eventCost(ev) },
      })
      if (ok === false) log('warn', '回访没排上：' + labelOf(s))
      else log('debug', '回访已排 ' + afterMin + ' 分钟后：' + labelOf(s))
    }
  }

  // ⑩ 渲染话头：回访轮如果手写了那句，就直接用它，不套模板
  let text = ''
  if (pinned && typeof afterText === 'string' && afterText.trim() !== '') {
    text = afterText.trim()
  } else try {
    text = renderCue({
      cue: cueOf(cfg, s),
      kind: 'bubble',
      modeLabel: p.name || '日常',
      periodLabel: periodOf(new Date(now)).label,
      countToday: (b.todayCount || 0) + 1,
      lastAgoText: b.lastTriggerAt ? agoText(now - b.lastTriggerAt) : '',
      w: b.w,
      event: ev,
      chatLabel: labelOf(s),
      chatId: s.sessionId,
    })
  } catch (e) {
    log('warn', '话头渲染失败：' + msgOf(e))
    return finish({ skipped: 'render-failed', w: b.w })
  }

  if (cfg.dryRun) {
    return finish({ ok: true, dryRun: true, w: b.w, event: ev.id, text })
  }

  // ⑪ 注入
  const injected = await inject(ctx, s.sessionId, text, { log })
  if (!injected.ok) {
    log('info', '没注进去（' + injected.error + '）：' + labelOf(s))
    return finish({ skipped: 'inject-' + injected.error, w: b.w })
  }

  // ⑫ 记账：窗口、今天第几次、历史、做过的事
  //    定时卡那一档到真注进去了才记账：干跑、注入失败都不吃档位，下一次还能重来
  if (slotHit) b.scheduleFired = markFired(b.scheduleFired, slotHit.slotId)
  b.lastTriggerAt = now
  b.todayCount = (b.todayCount || 0) + 1
  b.lastByEvent = { ...(b.lastByEvent || {}), [ev.id]: now }
  if (p.limitHours > 0 && p.limitMax > 0) b.window = [...(b.window || []), now].slice(-200)
  appendHistory(home, {
    at: now, event: ev.id, label: labelOf(s), w0, w1: b.w,
    delivered: true, mode: 'poke', text,
  })
  appendRun(home, {
    at: now, sessionId: s.sessionId, label: labelOf(s),
    event: ev.id, eventLabel: ev.label || ev.id, w0, w1: b.w, text,
  })
  log('info', '抽到了「' + (ev.label || ev.id) + '」→ ' + labelOf(s) + '（w ' + Math.round(w0) + '→' + Math.round(b.w) + '）')
  return finish({ ok: true, w: b.w, event: ev.id, text })
}
