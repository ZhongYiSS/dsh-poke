/**
 * 权重核 —— 只做数学，不碰 IO、不碰时钟。
 * ============================================================================
 * 语义：
 *   · 权重 w ∈ [地板, 100]，地板每套配置自己定（-100 ~ 0），低于阈值就不主动开口
 *   · 每抽一拍涨 risePerTick（跟隔了多久无关）
 *   · w 越高，定时触发事件的概率越高
 *   · 抽中一件事就按那件事的「扣分」结算（负数等于加分），不等回复
 *   · 事件本身与扣分全在插件里跑；会话只管开口，抽卡机不读它的回复
 * ============================================================================
 */

export const W_MIN = -100
export const W_MAX = 100
/** 没配下限时的默认地板（下限开放到 -100 ~ 0，每套模式自己定） */
export const W_FLOOR_DEFAULT = -20

/** 夹在 [上限, 下限]；floor 默认用老地板 -20，坏值当 0 */
export function clamp(w, floor = W_FLOOR_DEFAULT) {
  const n = Number(w)
  if (!Number.isFinite(n)) return 0
  const lo = Math.min(0, Math.max(W_MIN, Number.isFinite(Number(floor)) ? Number(floor) : W_FLOOR_DEFAULT))
  return Math.min(W_MAX, Math.max(lo, n))
}

/** 每次抽卡加分：跑一拍就涨 risePerTick，跟过了多久无关 */
export function riseByTick(w, risePerTick, floor = W_FLOOR_DEFAULT) {
  const per = Number(risePerTick)
  if (!Number.isFinite(per) || per <= 0) return clamp(w, floor)
  return clamp(w + per, floor)
}

/** 过没过阈值 */
export function canSpeak(w, threshold, floor = W_FLOOR_DEFAULT) {
  return clamp(w, floor) >= Number(threshold)
}

/**
 * 这一次抽卡命中的概率。
 * 口径：p = (w / 100) × pmax —— 权重多少，概率就是它的百分之几。
 * 阈值仍然是硬门槛：w 低于阈值一律 0（确认保留）。
 * 旧算法是 pmax × (0.35 + 0.65 × 过了阈值多少)，权重和概率对不上号，已换掉。
 */
export function triggerChance(w, threshold, pmax = 0.12, floor = W_FLOOR_DEFAULT) {
  const ww = clamp(w, floor)
  if (ww < Number(threshold)) return 0
  return Math.max(0, Number(pmax)) * (Math.max(0, ww) / W_MAX)
}

/** 抽中一件事的代价：cost 是「扣多少」，填负数就等于加分（2026-12-03 定） */
export function applyCost(w, cost, floor = W_FLOOR_DEFAULT) {
  return clamp(clamp(w, floor) - (Number(cost) || 0), floor)
}
