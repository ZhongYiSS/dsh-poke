# 变更记录

## 0.2.7 — 2026-11-30

### 修

- **「抽一发」点了没反应**：`force` 之前只放过时间 / 免打扰 / 限流 / 掷骰四关，权重没到门槛仍然被 `below` 挡回去——按钮写着「不管权重」，实际管着。现在 `force` 也绕过门槛。
- **点了没有任何反馈**：会话卡上的「抽一发」原来只 `reload()`；现在走统一入口，结果用页面正中的浮层报出来——抽到了什么、注入没注入、没开口是哪一关挡的（`skipText()` 翻成人话）。

### 加

- `scripts/guard-publish.mjs` + `npm run guard`：发布前扫私人称呼、本机绝对路径、QQ 号、token、备份引用。
- `files` 补上 `cordis.patch.yml`——不然装包之后 bundle 补丁会丢。

## 0.2.0 — 2026-11-29

配置从「一个会话一套内联数字」改成三层：**权重方案 / 事件池 / 会话**。
会话卡片上只选方案，数字统一去「方案」页改；同一个群想换节奏，换方案就行，不用重填十二个数。

### 加

- `profiles`：多套权重方案，字段 `tickMinutes / threshold / risePerTick / triggerPmax / releaseBase / releaseSpan / wFloor / limitHours / limitMax / quiet*`；默认给「p1 日常」「p2 主动」两套。
- `pools`：多套事件池，会话可以指向不同池；默认一套 `e1 默认`（十槽，九槽开）。
- `lib/runs.mjs`：`runs.json` 记「做过的事」——抽到哪个事件、多少分、权重前后各是多少，最多 400 条。
  `scoreRun()` 只补给该会话最近一条没打分的记录，补不上就不编。
- 接口：`/profiles`（GET/POST）、`/profiles/remove`、`/pools`、`/pools/remove`、`/runs`；
  `/events` 与 `/events/reset` 接受 `poolId`；`/state` 多回 `profiles`/`pools`/`defaultProfileId`/`defaultPoolId`。
- 面板六个页签：总览 / 会话 / 方案 / 事件 / 话头 / 记录。

### 改

- 节拍器改成**固定跳**，每套方案用 `tickMinutes` 决定自己「多久一拍」，不同会话可以不同节奏。
- 结算改读会话指向的那套方案（`profileOf`），不再读会话自己的数字。
- 抽事件改读会话指向的那套池（`poolOf`）。
- 老配置（全局 `tickMinutes` + 每会话内联数字 + 单个 `events`）自动迁移成 p1/p2 + e1，不需要手工改。

### 修

- `defaultProfiles()` / `migrateLegacy()` 里对象展开顺序写反，方案名被 `PROFILE_DEFAULTS.name`（空串）覆盖。
- `Config` 里那个 `tickMinutes` 只当「节拍器跳多勤」（默认 1 分钟），不再代表「多久拍一次」。

## 0.1.1 — 2026-11-29

设置页里那台「抽卡机」从只能看变成能改；后端补了改事件池、改话头、加删会话、权重归零的接口。

### 加

- `lib/client.js` 重写成五个页签：总览 / 会话 / 事件 / 话头 / 账本（原来是只看状态的单页）。
- `GET /api/poke/events`、`POST /api/poke/events`、`POST /api/poke/events/reset`。
- `GET /api/poke/cue`、`POST /api/poke/cue`、`POST /api/poke/cue/preview`。
- `POST /api/poke/session`（加或改一个会话）、`POST /api/poke/session/remove`、`POST /api/poke/reset`。
- `GET /api/poke/running`（列出宿主现在开着的会话 id，面板里点一下就能填）。
- `GET /api/poke/state` 多回一个 `history`（最近 8 条开口），总览页直接用。

### 改

- 事件池、话头、会话参数全走 `config.json`，面板改完立刻生效，不用重启。

### 修

- 面板里 `Switch` 的返回值写坏过（点开关会崩），已修。
- 「加会话」「加事件」两个输入框提交后不清空，改成受控输入。
- 权重条的百分比在「地板为 0」时算错，已修。

### 注意

- `lib/index.js` 是静态 import，**改它要重启宿主或重启插件 fiber**；`lib/client.js` 只要刷新页面。
