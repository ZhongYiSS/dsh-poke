/**
 * 注入 —— 把一段文字塞进一个**正在跑**的会话。
 * ============================================================================
 * 干什么：`ctx.agents.get(sessionId)` 拿到活着的 agent，`agent.followup(...)`
 *         塞一条用户消息进去（来源标成 `plugin:dsh-poke`，会话那头看得出
 *         是插件塞的，不是他发的）。
 * 什么时候用：抽中了、话头渲染好了，就调这里。
 * 什么时候别用：**不要用 `agents.resume()`** —— 会话被打开时是独占写句柄
 *         （`persistence.open(id,'write')`），去 resume 别人挂着的会话必撞
 *         「already owned by an active write handle」。代价是只喊得醒已经在
 *         跑的会话；没跑的就返回 `not-running`，等它自己开起来。
 * 常见坑：`createUserMessage` 来自 `@deepseek-ai/dsh-llm`（宿主 peer），
 *         这里延迟 import —— 装不上时报错要说人话，不要静默。
 * ============================================================================
 */

let cachedCreate = null

async function getCreateUserMessage() {
  if (cachedCreate) return cachedCreate
  let mod
  try {
    mod = await import('@deepseek-ai/dsh-llm')
  } catch (error) {
    throw new Error('找不到 @deepseek-ai/dsh-llm（宿主 peer 依赖没解析上）：' + (error?.message ?? error))
  }
  const fn = mod?.createUserMessage
  if (typeof fn !== 'function') throw new Error('@deepseek-ai/dsh-llm 里没有 createUserMessage')
  cachedCreate = fn
  return fn
}

const msgOf = (e) => (e && e.message ? e.message : String(e))

/**
 * 往会话里塞一句话。
 * @returns {{ok:boolean, error?:string}}
 *   error 取值：`no-session-id` / `no-agents` / `not-running` / `no-followup` /
 *   `get-failed: …` / `inject-failed: …`
 */
export async function injectText(ctx, sessionId, text, { log } = {}) {
  const id = String(sessionId ?? '').trim()
  if (id === '') return { ok: false, error: 'no-session-id' }
  const body = String(text ?? '')
  if (body.trim() === '') return { ok: false, error: 'empty-text' }

  const agents = ctx?.agents
  if (!agents || typeof agents.get !== 'function') return { ok: false, error: 'no-agents' }

  let agent
  try {
    agent = agents.get(id)
  } catch (error) {
    log?.('warn', '取会话失败：' + id + ' → ' + msgOf(error))
    return { ok: false, error: 'get-failed: ' + msgOf(error) }
  }
  if (!agent) return { ok: false, error: 'not-running' }
  if (typeof agent.followup !== 'function') return { ok: false, error: 'no-followup' }

  try {
    const create = await getCreateUserMessage()
    const message = create({
      content: [{ type: 'text', text: body }],
      source: { kind: 'plugin:dsh-poke' },
    })
    agent.followup(message)
    return { ok: true }
  } catch (error) {
    log?.('warn', '注入失败：' + id + ' → ' + msgOf(error))
    return { ok: false, error: 'inject-failed: ' + msgOf(error) }
  }
}
