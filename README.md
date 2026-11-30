# dsh-poke（抽卡机）

**只干一件事：定时抽一件事，塞进指定会话里。**

它不接任何 IM、不发消息、不管 B 站、不带人格。发消息交给通道插件，做什么交给会话自己——
抽卡机只负责「现在该不该喊醒她」和「喊醒的时候递一句什么话头」，事后按她自己的打分结算权重。

```
闹钟 → 这套方案到点没 → 免打扰 → 涨权重 → 限流
     → 权重够门槛吗 → 掷骰 → 抽事件 → 渲染话头 → 注入会话
                                          ↓
                          她回复 [SCORE n] → 按方案扣权重 → 记一笔
```

## 装

```bash
# 本地目录（推荐先这么装；换成你自己 clone 下来的路径）
dsh plugin --profile desktop add link:/path/to/dsh-poke

# 或者直接从 GitHub 装（指定 commit 更稳）
dsh plugin --profile desktop add github:YOU/dsh-poke#<commit>
```

装完重启 DSH（或把插件停用再启用一次），日志里出现
`[dsh-poke] 抽卡机起来了：N 个会话 / M 套权重方案 / K 套事件池` 就成了。

## 三个概念

| 东西 | 是什么 | 谁在用它 |
| --- | --- | --- |
| **权重方案**（profile） | 一整套数字：多长时间一拍、门槛、每拍涨多少、最高概率、一轮扣多少、地板、限流、免打扰 | 会话卡片上选一套 |
| **事件池**（pool） | 一组事件：叫什么、多少份、抽中加分、补充提示 | 会话卡片上选一套 |
| **会话**（session） | 只有 `sessionId` + 名字 + 开关 + 指向哪套方案/哪套池 | 要抽的对象 |

「日常」「主动」就是两套方案：同一件事，一个慢一个急。想给某个群换个节奏，
不用去改它的数字——新建一套方案，把那个会话指过去就行。

## 配

配置只有一个文件：`$DSH_HOME/poke/config.json`（`$DSH_HOME` 没设就是 `~/.dsh`）。
第一次跑会自动生成，改完保存下一拍生效（每套方案的 `tickMinutes` 改了立即重排节拍）。

```jsonc
{
  "enabled": true,
  "dryRun": false,          // true = 只渲染话头不注入，调试用
  "defaultProfileId": "p1",
  "defaultPoolId": "e1",
  "profiles": [
    {
      "id": "p1", "name": "日常",
      "tickMinutes": 5,          // 这套方案多久拍一次
      "threshold": 30,           // 硬门槛：低于它概率直接 0
      "risePerTick": 2,          // 每拍涨多少
      "triggerPmax": 0.3,        // 权重 100 时的命中率；实际 p = pmax × w / 100
      "releaseBase": 40,         // 一轮的基础代价
      "releaseSpan": 40,         // 打分越低扣得越多：base + (1 - 分/100) × span
      "wFloor": -50,             // 权重地板
      "limitHours": 1,           // 滑动窗口：N 小时内……
      "limitMax": 20,            // ……最多开口 M 次（≤0 表示不限）
      "quietEnabled": false,     // 免打扰（跨夜也认）
      "quietFrom": "00:00",
      "quietTo": "09:00"
    }
  ],
  "pools": [
    { "id": "e1", "name": "默认", "events": [{ "id": "chat", "label": "说句话", "weight": 24, "bonus": 3, "enabled": true }] }
  ],
  "sessions": [
    {
      "sessionId": "session-1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d",
      "label": "私聊",
      "enabled": true,
      "profileId": "p1",
      "poolId": "e1"
    }
  ],
  "cue": { "template": "…", "candidatesTitle": "…", "empty": "…" }
}
```

**`sessionId` 必须是宿主认的会话 id**（`session-xxxx…`，老的 `onebot-…` 也认），
不是 QQ 号、不是 `private:123`。三个地方能查到：

- 面板「会话」页签底下的「现在开着的会话」，点一下就加
- `GET /api/poke/state` → 每个会话带 `agent: running|idle`
- `$DSH_HOME/media/onebot/chat-sessions.json`（QQ 通道插件写的映射表）

老版本配置（全局 `tickMinutes` + 每会话内联数字 + 单个 `events`）会被自动迁移成
「p1 日常 + p2 主动」两套方案与一套池，不用手工改。

## 话头

话头可以存好几套（最多 12 套）：一套一个名字、模板各不相同。会话卡上有「话头」下拉，
想给某个群换一种口气就给它单挑一套；没挑的跟着带 ★ 的默认那套走。
老的「只有一份话头」的配置会自动包成一套叫「默认」的，模板内容一个字不丢。

模板里能用的占位符（面板「话头」页也有圆片可以点）：

| 占位符 | 内容 |
| --- | --- |
| `{{mode}}` | 这套方案的名字（日常 / 主动） |
| `{{period}}` | 现在是什么时段（深夜 / 早上…） |
| `{{count}}` | 今天第几次开口 |
| `{{ago}}` | 上次开口多久前 |
| `{{who}}` | 会话名字 |
| `{{w}}` | 当前权重 |
| `{{line}}` | 抽到的事件名 |
| `{{hint}}` | 这条事件的补充提示（可空） |
| `{{candidates}}` | 准备好的候选（目前只有视频用得上，可空） |
| `{{note}}` | 备注（可空） |

插件还会在末尾固定加两句（不可编辑）：

```
这一条是插件定时塞给你的，不是他发来的。
说完了另起一行写 [SCORE 0-10]，给这一轮打个分（0=完全不想理，10=聊得很开心）。
```

## 标记

- `[HOLD]` —— 这轮不算她开口：不扣权重、不计窗口、不补记录。
  **「吞掉这句话」不归抽卡机管**，要通道插件支持（泡泡在的话，它就真的发不出去）。
- `[SCORE 0-10]` —— 给这轮打分，不写按 5 分算；写成 0–100 也认。
  扣多少 = 这套方案的 `releaseBase + (1 - 分数/100) × releaseSpan`。

## 接口

都挂在宿主自己的 webServer 上，前缀 `/api/poke`：

| 方法 | 路径 | 干什么 |
| --- | --- | --- |
| GET | `/state` | 总开关、方案、事件池、每个会话的权重/上次开口/今天几次/在不在跑 |
| POST | `/tick` | 立刻抽一发；`{"sessionId":"…"}` 只跑一个 |
| GET/POST | `/config` | 读整份配置 / patch 顶层键 |
| GET/POST | `/profiles` | 读全部方案 / upsert 一套（`{"profile":{…}}`，id 空就自动给） |
| POST | `/profiles/remove` | `{id}` 删一套（至少要留一套；删了把会话改指默认） |
| GET/POST | `/pools` | 读全部事件池 / upsert 一池 |
| POST | `/pools/remove` | `{id}` 删一池（同上） |
| GET/POST | `/events` | `?poolId=` 读某池 / 写回某池（`{poolId, events}`） |
| POST | `/events/reset` | `{poolId}` 恢复默认池 |
| GET | `/cue` | 读默认话头 + 全部话头 + 占位符 |
| POST | `/cues` | `{cue}` 新建（不带 id）或改一套（带 id） |
| POST | `/cues/remove` | `{id}` 删一套；绑着它的会话退回跟默认 |
| POST | `/cues/default` | `{id}` 指定哪套是默认 |
| POST | `/cue/preview` | `{cue, poolId?}` 拿三个事件的渲染样例 |
| POST | `/session` | `{sessionId, patch}` 加或改一个会话（认 `profileId`/`poolId`/`cueId`） |
| POST | `/session/remove` | `{sessionId}` 删登记（不删会话本身） |
| POST | `/reset` | `{sessionId?}` 权重归零 |
| GET | `/runs` | 抽到的卡：`?limit=60`，每条带抽到什么、多少分、权重前后 |
| GET | `/ledger` | 权重流水：`?limit=200`，每条带 kind（rise/spend/settle/bonus）、delta、w0→w1 |
| GET | `/running` | 宿主现在开着的会话 id |
| GET | `/history` | 最近几次开口记录 |

`POST /tick` + `dryRun: true` 是最好用的调试组合：只渲染话头、不碰会话，返回的 `text`
就是她要看到的那段。

## 数据

| 文件 | 内容 |
| --- | --- |
| `poke/config.json` | 方案 / 事件池 / 会话 / 话头（多套 + 默认那套） |
| `poke/state.json` | 每个会话的权重与窗口 |
| `poke/history.jsonl` | 每次开口（4MB 滚动，留最近 4000 行） |
| `poke/ledger.jsonl` | 权重流水（涨/加分/结算，8MB 滚动，留 60 天） |
| `poke/runs.json` | 抽到的卡：抽到什么、多少分（最多 400 条） |

## 面板（设置页 → 抽卡机）

六个页签，改完立刻生效（下一拍就用新参数）：

| 页签 | 能干什么 |
| --- | --- |
| 总览 | 总开关、干跑开关、立刻抽一发；每个会话的权重条 / 今天说了几次 / 上次打分；最近开口 |
| 会话 | 每张卡选「权重方案」「事件池」「话头」三个下拉；开关、名字、归零、抽一发、删；底部「现在开着的会话」点一下直接加 |
| 方案 | 新建 / 复制 / 删除权重方案，改九项数字与免打扰时段 |
| 事件 | 顶部选事件池（可新建 / 删除 / 恢复默认），整表改名字、份数、加分、补充提示 |
| 话头 | 多套话头：切换 / 新建 / 改名 / 删 / 设为默认，改模板、点占位符、预览；固定那两句只读展示 |
| 抽到的卡 | 最近 60 条：时间、会话、抽到什么、几分、权重怎么变 |
| 权重流水 | 最近 200 条：时间、会话、怎么变的、变了多少、权重区间，可按类型过滤 |

## 已知限制

- **只喊得醒已经在跑的会话**：用 `agents.get()` 拿活着的 agent，不用 `resume()`（会话是独占写句柄，
  resume 别人挂着的会话必撞 `already owned by an active write handle`）。没跑起来的会话记
  `skipped: inject-not-running`，等它开起来自然会轮到。
- **`[HOLD]` 的「吞掉」不归它管**：抽卡机只把它当成「这轮不算」，真正不发出去靠通道插件。
- **不做「来料」**：谁给它发了什么、B 站有没有动静，那是通道插件的事；抽卡机只管抽。
- **听不到「人说了什么」**：只订阅 `assistant/message` 与 `turn/end`。所以泡泡那套
  「他刚说过话就先别抽」与「他主动搭话那轮少扣」搬不过来，要通道把用户消息也发到事件总线才行。
- **一拍只抽一次**：没有追聊、没有「过十分钟再提一次」。
