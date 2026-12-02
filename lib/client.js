/**
 * dsh-poke — client 面板（设置页左边的「抽卡机」）
 *
 * 干什么：把抽卡机整台机器摆进 DSH 设置页——总览 / 会话 / 方案 / 事件 / 话头 / 记录。
 *         会话卡上只选「用哪套权重方案、用哪套事件池」，数字统一去「方案」页改。
 * 什么时候用：调权重、改事件、写话头、看今天说了几次、看抽到了什么、看权重为什么没涨。
 * 什么时候别用：不要在这里改 `$DSH_HOME/poke/config.json` 兜底字段（它会被面板覆盖）；也不要用它发消息——它只管注入话头。
 * 常见坑：
 *   - 数据全走同源 `/api/poke/*`；宿主换端口也跟着走，别写死。
 *   - 数字输入框必须有本地草稿：轮询 5 秒一次，直接绑服务端值会把正在输入的字吞掉。
 *   - 这个文件是浏览器侧 bundle，外壳必须是 `window.__ModuleLoader__.load`（id = 包名）。
 *   - 改完这个文件要重启 `include:dsh-poke` 那条 fiber（关再开），再刷新页面，否则还是旧 bundle。
 */

window.__ModuleLoader__.load({
	id: "dsh-poke",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;

		var reactModule = require("react");
		var React = reactModule != null && typeof reactModule.createElement === "function"
			? reactModule
			: reactModule.default;
		if (React == null || typeof React.createElement !== "function") {
			throw new Error("dsh-poke client: react 不可用");
		}
		var h = React.createElement;
		var useState = React.useState;
		var useEffect = React.useEffect;
		var useRef = React.useRef;

		var API = "/api/poke";

		function api(path, body) {
			var opt = body === undefined
				? { headers: { accept: "application/json" } }
				: {
					method: "POST",
					headers: { "content-type": "application/json", accept: "application/json" },
					body: JSON.stringify(body),
				};
			return fetch(API + path, opt)
				.then(function (r) {
					return r.json().catch(function () { return { ok: false, error: "HTTP " + r.status }; });
				})
				.then(function (j) {
					if (j && j.ok === false) {
						var notify = globalThis.__pokeErr;
						if (typeof notify === "function") notify((path || "") + " → " + String(j.error || "失败"));
					} else if (body !== undefined && path !== "/hello" && path !== "/client-error") {
						var done = globalThis.__pokeSaved;
						if (typeof done === "function") done();
					}
					return j;
				}, function (e) {
					var notify = globalThis.__pokeErr;
					if (typeof notify === "function") notify((path || "") + " → " + String((e && e.message) || e));
					return { ok: false, error: String((e && e.message) || e) };
				});
		}
		var jget = function (p) { return api(p); };
		var jpost = function (p, b) { return api(p, b || {}); };

		function timeText(ts) {
			if (!ts) return "—";
			return new Date(Number(ts)).toLocaleString("zh-CN", { hour12: false });
		}
		/** 账本只存 sessionId，拿来换成人看得懂的名字 */
		function sessionLabels(st) {
			var m = {};
			((st && st.sessions) || []).forEach(function (s) {
				if (s && s.sessionId) m[s.sessionId] = s.label || s.title || s.sessionId;
			});
			return m;
		}
		// 没开口的原因 → 人话（卡片、浮层共用这一份）
		var SKIP_TEXT = {
			below: "权重还没到门槛", notyet: "还没到点", quiet: "免打扰时段",
			limit: "限流（窗口内条数满了）", roll: "掷骰没中",
			"session-off": "这个会话已停", "no-profile": "没绑权重方案",
			"timer-pool-missing": "定时卡指的池子没了",
			noevent: "事件池里没有开着的事件", "render-failed": "话头没渲染出来",
			disabled: "总开关关着", off: "QQ 通道关着",
		};
		function skipText(code) {
			var k = String(code || "");
			if (SKIP_TEXT[k]) return SKIP_TEXT[k];
			if (k.indexOf("inject-") === 0) return "注进会话失败（" + k.slice(7) + "）";
			return k || "未知原因";
		}

		function agoText(ts) {
			if (!ts) return "还没开过口";
			var d = Math.max(0, Date.now() - Number(ts));
			var m = Math.floor(d / 60000);
			if (m < 1) return "刚刚";
			if (m < 60) return m + " 分钟前";
			var hh = Math.floor(m / 60);
			if (hh < 24) return hh + " 小时前";
			return Math.floor(hh / 24) + " 天前";
		}

		var C = {
			card: {
				border: "1px solid rgba(127,127,127,0.26)", borderRadius: 12,
				padding: "14px 16px", marginBottom: 14,
			},
			title: { fontSize: 19, fontWeight: 700, margin: "0 0 4px" },
			h2: { fontSize: 15, fontWeight: 700, margin: "0 0 10px" },
			h3: { fontSize: 13.5, fontWeight: 700, margin: "0 0 6px", opacity: 0.85 },
			sub: { fontSize: 13, opacity: 0.7, margin: "0 0 12px", lineHeight: 1.7 },
			row: { display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" },
			btn: {
				fontSize: 14, padding: "6px 13px", borderRadius: 8, cursor: "pointer",
				border: "1px solid rgba(127,127,127,0.4)", background: "transparent", color: "inherit",
			},
			small: { fontSize: 12.5, padding: "4px 10px", borderRadius: 8, cursor: "pointer", border: "1px solid rgba(127,127,127,0.4)", background: "transparent", color: "inherit" },
			on: { background: "#34d399", borderColor: "#34d399", color: "#06281c", fontWeight: 700 },
			off: { background: "rgba(127,127,127,0.16)" },
			th: { fontSize: 12, opacity: 0.62, textAlign: "left", padding: "4px 6px", fontWeight: 600, whiteSpace: "nowrap" },
			td: { fontSize: 14, padding: "6px", borderTop: "1px solid rgba(127,127,127,0.14)", verticalAlign: "middle" },
			input: {
				fontSize: 14, padding: "5px 8px", borderRadius: 8, color: "inherit", width: 78,
				border: "1px solid rgba(127,127,127,0.4)", background: "transparent",
			},
			wide: {
				fontSize: 14, padding: "6px 9px", borderRadius: 8, color: "inherit", width: "100%",
				border: "1px solid rgba(127,127,127,0.4)", background: "transparent", boxSizing: "border-box",
			},
			area: {
				fontSize: 14, lineHeight: 1.65, padding: "10px 12px", borderRadius: 10, color: "inherit",
				width: "100%", minHeight: 190, boxSizing: "border-box", fontFamily: "inherit",
				border: "1px solid rgba(127,127,127,0.4)", background: "transparent", resize: "vertical",
			},
			err: { color: "#f87171", fontSize: 13 },
			ok: { color: "#34d399", fontSize: 13 },
			tag: { fontSize: 12, padding: "1px 8px", borderRadius: 999, border: "1px solid rgba(127,127,127,0.4)" },
			tabs: { display: "flex", gap: 6, marginBottom: 14, flexWrap: "wrap" },
			tab: {
				fontSize: 14, padding: "6px 14px", borderRadius: 999, cursor: "pointer",
				border: "1px solid rgba(127,127,127,0.35)", background: "transparent", color: "inherit",
			},
			tabOn: { background: "rgba(96,165,250,0.22)", borderColor: "#60a5fa", fontWeight: 700 },
			pre: {
				fontSize: 13, lineHeight: 1.7, whiteSpace: "pre-wrap", margin: 0, padding: "10px 12px",
				borderRadius: 10, background: "rgba(127,127,127,0.10)", fontFamily: "inherit",
			},
			mono: { fontSize: 12.5, opacity: 0.6, fontVariantNumeric: "tabular-nums" },
			grid: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(230px, 1fr))", gap: "8px 16px" },
			lab: { fontSize: 12.5, opacity: 0.68, marginBottom: 2 },
			numBox: {
				fontSize: 14, padding: "5px 8px", borderRadius: 8, color: "inherit", width: "100%",
				boxSizing: "border-box", border: "1px solid rgba(127,127,127,0.4)", background: "transparent",
			},
		};

		/** 草稿：用户动过就用草稿，没动就跟着服务端走（轮询不会吞字） */
		function useDraft(server, sig) {
			var [draft, setDraft] = useState(null);
			var [base, setBase] = useState(sig);
			if (base !== sig && draft === null) setBase(sig);
			var value = draft === null ? server : draft;
			return [value, setDraft, draft !== null, function () { setDraft(null); }];
		}

		/** 数字输入框：自己存草稿，失焦或回车时提交 */
		function Num(props) {
			var [v, setV] = useState("");
			var cur = v !== "" ? v : String(props.value ?? "");
			function commit() {
				if (v === "") return;
				var n = Number(v);
				setV("");
				if (!Number.isFinite(n)) return;
				if (props.min !== undefined) n = Math.max(props.min, n);
				if (props.max !== undefined) n = Math.min(props.max, n);
				props.onCommit(n);
			}
			return h("input", {
				style: Object.assign({}, props.box ? C.numBox : C.input, props.style || {}),
				value: cur,
				title: props.title || "",
				type: "number",
				onChange: function (e) { setV(e.target.value); },
				onKeyDown: function (e) { if (e.key === "Enter") { commit(); e.currentTarget.blur(); } },
				onBlur: commit,
			});
		}

		/** 文本输入框：同上 */
		function Text(props) {
			var [v, setV] = useState(null);
			var val = v === null ? String(props.value ?? "") : v;
			return h("input", {
				style: Object.assign({}, C.wide, props.style || {}),
				value: val,
				placeholder: props.placeholder || "",
				onChange: function (e) { setV(e.target.value); },
				onBlur: function () {
					if (v === null) return;
					var raw = v;
					setV(null);
					if (raw !== String(props.value ?? "")) props.onCommit(raw);
				},
			});
		}

		function Switch(props) {
			var on = props.value === true;
			return h("button", {
				style: Object.assign({}, C.btn, on ? C.on : C.off, { fontSize: 13, padding: "4px 11px" }),
				onClick: function () { props.onCommit(!on); },
			}, on ? (props.onText || "开") : (props.offText || "关"));
		}

		function Select(props) {
			return h("select", {
				style: Object.assign({}, C.input, { width: props.width || 150, padding: "5px 6px" }),
				value: props.value || "",
				onChange: function (e) { props.onCommit(e.target.value); },
			}, (props.options || []).map(function (o) {
				return h("option", { key: o.value, value: o.value }, o.label);
			}));
		}

		function bar(w, floor) {
			var lo = Math.min(0, Number(floor) || 0);
			var span = 100 - lo;
			var pct = Math.max(0, Math.min(100, ((Number(w) || 0) - lo) / span * 100));
			return h("div", {
				style: { position: "relative", height: 9, borderRadius: 6, background: "rgba(127,127,127,0.20)", overflow: "hidden", flex: "1 1 auto", minWidth: 60 },
			}, h("div", {
				style: {
					position: "absolute", left: 0, top: 0, bottom: 0, width: pct + "%",
					background: pct < 30 ? "#9ca3af" : pct < 70 ? "#60a5fa" : "#34d399",
					borderRadius: 6,
				},
			}));
		}

		// ———————————————————————— 会话卡片 ————————————————————————
		function SessionCard(props) {
			var s = props.s;
			var allTimers = props.allTimers || [];
			var mine = s.timers || [];
			function toggleTimer(id) {
				var next = mine.indexOf(id) >= 0 ? mine.filter(function (x) { return x !== id; }) : mine.concat([id]);
				props.patch(s.sessionId, { timers: next });
			}
			var p = props.p || {};
			var [editing, setEditing] = useState(false);
			var [name, setName] = useState(s.label || "");
			useEffect(function () { setName(s.label || ""); }, [s.label, s.sessionId]);
			function commitName() {
				var v = name.trim();
				setEditing(false);
				if (v === (s.label || "")) return;
				props.patch(s.sessionId, { label: v });
			}
			var running = s.agent === "running";
			return h("div", { style: { border: "1px solid rgba(127,127,127,0.18)", borderRadius: 10, padding: "12px 14px", marginBottom: 10 } },
				h("div", { style: Object.assign({}, C.row, { justifyContent: "space-between", flexWrap: "wrap", gap: 8 }) },
					h("div", { style: Object.assign({}, C.row, { gap: 8 }) },
						editing
							? h("input", {
								style: Object.assign({}, C.wide, { width: 160, fontSize: 15 }),
								autoFocus: true,
								value: name,
								onChange: function (e) { setName(e.target.value); },
								onBlur: commitName,
								onKeyDown: function (e) {
									if (e.key === "Enter") e.currentTarget.blur();
									else if (e.key === "Escape") { setName(s.label || ""); setEditing(false); }
								},
							})
							: h("b", {
								style: { fontSize: 15, cursor: "text", borderBottom: "1px dashed rgba(127,127,127,0.5)" },
								title: "点一下改名",
								onClick: function () { setEditing(true); },
							}, s.label || "（没名字）"),
						running ? h("span", { style: Object.assign({}, C.tag, C.ok) }, "在跑") : h("span", { style: C.tag }, "没开"),
						s.enabled === false ? h("span", { style: C.tag }, "已停") : null),
					h("div", { style: Object.assign({}, C.row, { gap: 6 }) },
						h("span", { style: Object.assign({}, C.mono, { fontSize: 12, opacity: 0.75 }) }, "w " + Math.round(s.w || 0)),
						h(Switch, { value: s.enabled !== false, onCommit: function (v) { props.patch(s.sessionId, { enabled: v }); } }),
						h("button", { style: C.small, title: "权重清零、今天的计数也清零", onClick: function () { jpost("/reset", { sessionId: s.sessionId }).then(props.reload); } }, "归零"),
						h("button", { style: C.small, title: "不管权重，立刻抽一次", onClick: function () { if (props.fire) props.fire(s.sessionId); } }, "抽一发"),
						h("button", {
							style: C.small,
							title: "只从抽卡机里删掉，会话本身不动",
							onClick: function () {
								if (window.confirm("把「" + (s.label || s.sessionId) + "」从抽卡机里删掉？会话本身不动。")) {
									jpost("/session/remove", { sessionId: s.sessionId }).then(props.reload);
								}
							},
						}, "删"))),
				h("div", { style: { margin: "10px 0 6px" } }, bar(s.w, p.wFloor)),
				h("div", { style: { fontSize: 12, opacity: 0.8, marginBottom: 8 } },
					"门槛 " + (p.threshold === undefined ? "?" : p.threshold)
					+ " · 今天 " + (s.todayCount || 0) + " 次 · 上次开口 " + agoText(s.lastTriggerAt)
					+ (s.lastScore === null || s.lastScore === undefined ? " · 还没打过分" : " · 上次打分 " + s.lastScore + "/100")),
				h("div", { style: Object.assign({}, C.grid, { gap: 10 }) },
					h("div", null, h("div", { style: C.lab }, "权重方案"),
						h(Select, { value: s.profileId, options: props.profOpts, width: "100%", onCommit: function (v) { props.patch(s.sessionId, { profileId: v }); } })),
					h("div", null, h("div", { style: C.lab }, "事件池"),
						h(Select, { value: s.poolId, options: props.poolOpts, width: "100%", onCommit: function (v) { props.patch(s.sessionId, { poolId: v }); } })),
					h("div", null, h("div", { style: C.lab }, "话头"),
						h(Select, { value: s.cueId || "", options: props.cueOpts, width: "100%", onCommit: function (v) { props.patch(s.sessionId, { cueId: v }); } }))),
						allTimers.length > 0
							? h("div", { style: { marginTop: 10 } },
								h("div", { style: C.lab }, "定时卡（可多选，到点硬抽）"),
								h("div", { style: Object.assign({}, C.row, { gap: 8, flexWrap: "wrap" }) }, allTimers.map(function (t) {
									var on = mine.indexOf(t.id) >= 0;
									return h("button", {
										key: t.id,
										style: Object.assign({}, C.small, on ? C.on : {}),
										title: (t.enabled === false ? "（这张卡自己关着）" : "") + "点一下" + (on ? "取消绑定" : "绑上"),
										onClick: function () { toggleTimer(t.id); },
									}, (on ? "✓ " : "") + (t.name || t.time) + " · " + t.time);
								})))
							: h("div", { style: { fontSize: 12, opacity: 0.55, marginTop: 8 } }, "还没有定时卡（去「定时」页建一张）"),
				h("div", { style: Object.assign({}, C.mono, { marginTop: 8, fontSize: 11, opacity: 0.55 }) }, s.sessionId));
		}

		// ———————————————————————— 总览（会话也在这儿） ————————————————————————
		function Overview(props) {
			var st = props.st || {};
			var cfg = st.config || {};
			var sessions = st.sessions || [];
			var profiles = st.profiles || [];
			var pools = st.pools || [];
			var cues = props.cues || [];
			var running = st.runningIds || [];
			var [newId, setNewId] = useState("");
			var [addOpen, setAddOpen] = useState(false);

			var profOpts = profiles.map(function (p) { return { value: p.id, label: (p.name || p.id) + (p.id === cfg.defaultProfileId ? "（默认）" : "") }; });
			var poolOpts = pools.map(function (p) { return { value: p.id, label: (p.name || p.id) + (p.id === cfg.defaultPoolId ? "（默认）" : "") }; });
			var defCueName = (cues.filter(function (c) { return c.id === props.defaultCueId; })[0] || {}).name || "默认";
			var cueOpts = [{ value: "", label: "跟默认（" + defCueName + "）" }].concat(cues.map(function (c) { return { value: c.id, label: c.name || c.id }; }));

			function patch(sid, p) {
				jpost("/session", { sessionId: sid, patch: p }).then(props.reload);
			}

			return h("div", null,
				h("div", { style: C.card },
					h("div", { style: C.title }, "抽卡机 v" + BUILD),
					h("div", { style: C.sub },
						"按权重定时往会话里塞一句「该起来看看了」，做什么由会话自己决定。它不接 QQ、不发消息、不带人格。"),
					h("div", { style: C.row },
						h("button", {
							style: Object.assign({}, C.btn, cfg.enabled !== false ? C.on : C.off),
							onClick: function () { props.setCfg({ enabled: cfg.enabled === false }); },
						}, cfg.enabled !== false ? "总开关：开" : "总开关：关"),
						h("button", {
							style: Object.assign({}, C.btn, cfg.dryRun === true ? C.off : C.on),
							onClick: function () { props.setCfg({ dryRun: cfg.dryRun !== true }); },
						}, cfg.dryRun === true ? "干跑：是（只渲染不注入）" : "干跑：否（会真的注入）"),
						h("button", { style: C.btn, disabled: !!props.busy, onClick: function () { props.fire(""); } },
							props.busy ? "抽卡中…" : "立刻抽一发")),
					props.note ? h("div", { style: { fontSize: 13, marginTop: 10 } }, props.note) : null,
					h("div", { style: { fontSize: 12, opacity: 0.5, marginTop: 10 } },
						"数据：" + (st.home || "") + " · " + sessions.length + " 个会话 · "
						+ profiles.length + " 套方案 · " + pools.length + " 套事件池")),

				h("div", { style: C.card },
					h("div", { style: Object.assign({}, C.row, { justifyContent: "space-between" }) },
						h("div", { style: C.h2 }, "会话（" + sessions.length + "）"),
						h("button", { style: C.small, onClick: function () { setAddOpen(!addOpen); } }, addOpen ? "算了" : "＋ 加一个")),
					h("div", { style: C.sub }, "点名字就能改；数字在「方案」页——改一处，用它的会话全跟着变。"),
					addOpen
						? h("div", { style: Object.assign({}, C.card, { padding: "10px 12px", margin: "10px 0" }) },
							h("div", { style: C.row },
								h("input", {
									style: Object.assign({}, C.wide, { width: 320 }),
									value: newId,
									placeholder: "session-xxxxxxxx-… 或 onebot-group-…",
									onChange: function (e) { setNewId(e.target.value); },
								}),
								h("button", {
									style: C.btn,
									onClick: function () {
										var id = newId.trim();
										if (id === "") return;
										jpost("/session", { sessionId: id, patch: { enabled: true } }).then(function () { setNewId(""); setAddOpen(false); props.reload(); });
									},
								}, "加")),
							running.length > 0
								? h("div", { style: { marginTop: 8 } },
									h("div", { style: C.lab }, "现在开着的会话（点一下就加进去）"),
									h("div", { style: C.row }, running.map(function (id) {
										var has = sessions.some(function (s) { return s.sessionId === id; });
										return h("button", {
											key: id,
											style: Object.assign({}, C.small, has ? { opacity: 0.45 } : {}),
											disabled: has,
											onClick: function () { jpost("/session", { sessionId: id, patch: { enabled: true } }).then(props.reload); },
										}, id.slice(-14));
									})))
								: h("div", { style: Object.assign({}, C.mono, { marginTop: 8 }) }, "（这会儿没有开着的会话）"))
						: null,
					sessions.length === 0
						? h("div", { style: C.sub }, "还没有会话。点右上角「＋ 加一个」。")
						: sessions.map(function (s) {
							var p = profiles.filter(function (x) { return x.id === s.profileId; })[0] || {};
							return h(SessionCard, {
								key: s.sessionId, s: s, p: p,
								profOpts: profOpts, poolOpts: poolOpts, cueOpts: cueOpts, allTimers: props.timers || [],
								patch: patch, reload: props.reload, fire: props.fire,
							});
						})));
		}

		// ———————————————————————— 权重方案 ————————————————————————
		var PROFILE_FIELDS = [
			["tickMinutes", "节拍（分钟）", 1, 240, "多久算一拍，这一套单独算"],
			["threshold", "门槛", 0, 100, "权重低于它绝不开口"],
			["risePerTick", "每拍涨", 0, 100, "每一拍涨多少；涨到门槛以上才开始掷骰"],
			["triggerPmax", "最高概率", 0, 1, "权重 100 时开口的概率（0–1）"],
			["releaseBase", "扣分底", 0, 100, "开口后先扣这么多，跟打分无关"],
			["wFloor", "地板", -100, 0, "权重最低掉到这儿"],
			["limitHours", "限流时窗", 0, 168, "几小时内最多开口几次；0 = 不限"],
			["limitMax", "限流条数", 0, 999, "这个时窗里最多几次；0 = 不限"],
		];

		function splitTimes(text) {
			return String(text || "").split(/[,，;；\s]+/).map(function (t) {
				var m = /^([01]?\d|2[0-3])\s*[:：]\s*([0-5]\d)$/.exec(t.trim());
				if (!m) return "";
				return (m[1].length === 1 ? "0" + m[1] : m[1]) + ":" + m[2];
			}).filter(Boolean).filter(function (t, i, a) { return a.indexOf(t) === i; }).sort();
		}

		function ProfileCard(props) {
			var p = props.p;
			var used = props.usedBy || [];
			var [draft, setDraft, dirty, reset] = useDraft(p, p.id + "|" + JSON.stringify(p));
			var latest = useRef(draft);
			latest.current = draft;
			function set(k, v) { var n = Object.assign({}, latest.current); n[k] = v; setDraft(n); }

			return h("div", { style: { border: "1px solid rgba(127,127,127,0.2)", borderRadius: 10, padding: "12px 14px", marginBottom: 12 } },
				h("div", { style: Object.assign({}, C.row, { justifyContent: "space-between" }) },
					h("div", { style: C.row },
						h("b", { style: { fontSize: 15 } }, p.name || p.id),
						h("span", { style: C.mono }, p.id),
						used.length > 0 ? h("span", { style: C.tag }, used.length + " 个会话在用") : h("span", { style: C.tag }, "没人用")),
					h("div", { style: C.row },
						h("button", {
							style: Object.assign({}, C.small, dirty ? C.on : {}),
							onClick: function () { props.onSave(latest.current); },
						}, dirty ? "保存" : "已保存"),
						h("button", { style: C.small, onClick: reset }, "撤销"),
						h("button", { style: C.small, onClick: function () { props.onDuplicate(p); } }, "复制"),
						h("button", { style: C.small, onClick: function () { props.onRemove(p); } }, "删"))),
				h("div", { style: Object.assign({}, C.grid, { marginTop: 10 }) },
					h("div", null, h("div", { style: C.lab }, "方案名"),
						h(Text, { value: draft.name, placeholder: "日常 / 主动 / 深夜", onCommit: function (v) { set("name", v); } })),
					PROFILE_FIELDS.map(function (f) {
						return h("div", { key: f[0] },
							h("div", { style: C.lab, title: f[4] }, f[1]),
							h(Num, { value: draft[f[0]], min: f[2], max: f[3], box: true, title: f[4], onCommit: function (n) { set(f[0], n); } }));
					}),
					h("div", null, h("div", { style: C.lab }, "免打扰"),
						h("div", { style: C.row },
							h(Switch, { value: draft.quietEnabled === true, onCommit: function (v) { set("quietEnabled", v); } }),
							h(Text, { value: draft.quietFrom, placeholder: "00:00", style: { width: 70 }, onCommit: function (v) { set("quietFrom", v); } }),
							h("span", { style: { opacity: 0.6 } }, "→"),
							h(Text, { value: draft.quietTo, placeholder: "09:00", style: { width: 70 }, onCommit: function (v) { set("quietTo", v); } }))),
				h("div", { style: { gridColumn: "1 / -1" } },
					h("div", { style: C.lab, title: "到点就硬抽：权重门槛、免打扰、限流、掷骰都不管；错过超过 30 分钟不补抽" }, "定时抽卡（到点硬抽）"),
					h("div", { style: C.row },
						h(Switch, { value: draft.scheduleEnabled === true, onCommit: function (v) { set("scheduleEnabled", v); } }),
						h(Text, {
							value: (draft.scheduleTimes || []).join(" "),
							placeholder: "09:00 13:00 21:30",
							style: { width: 190 },
							onCommit: function (v) { set("scheduleTimes", splitTimes(v)); },
						}),
						h("span", { style: { opacity: 0.6, fontSize: 12 } }, "24 小时制，空格或逗号隔开"),
						h("button", {
							style: Object.assign({}, C.small, draft.scheduleScope === "each" ? C.on : {}),
							onClick: function () { set("scheduleScope", "each"); },
						}, "每个会话各抽"),
						h("button", {
							style: Object.assign({}, C.small, draft.scheduleScope === "first" ? C.on : {}),
							onClick: function () { set("scheduleScope", "first"); },
						}, "同方案只抽一次")))
));
		}

		function Profiles(props) {
			var profiles = props.profiles || [];
			var sessions = (props.cfg || {}).sessions || [];
			function save(p) { jpost("/profiles", { profile: p }).then(props.reload); }
			function remove(p) {
				if (!window.confirm("删掉方案「" + (p.name || p.id) + "」？用它的会话会改成默认方案。")) return;
				jpost("/profiles/remove", { id: p.id }).then(props.reload);
			}
			function dup(p) {
				var copy = Object.assign({}, p, { id: "", name: (p.name || p.id) + " 副本" });
				jpost("/profiles", { profile: copy }).then(props.reload);
			}
			return h("div", null,
				h("div", { style: C.card },
					h("div", { style: C.h2 }, "权重方案"),
					h("div", { style: C.sub },
						"一套方案 = 一组涨/扣/门槛/节拍。会话在「会话」页挑用哪一套；改这里，用它的会话立刻跟着变。"),
					h("div", { style: C.row },
						h("button", {
							style: C.btn,
							onClick: function () {
								jpost("/profiles", { profile: { name: "新方案" } }).then(props.reload);
							},
						}, "＋ 新建方案"))),
				profiles.map(function (p) {
					return h(ProfileCard, {
						key: p.id, p: p,
						usedBy: sessions.filter(function (s) { return s.profileId === p.id; }),
						onSave: save, onRemove: remove, onDuplicate: dup,
					});
				}));
		}

		// ———————————————————————— 事件池 ————————————————————————
		function Events(props) {
			var pools = props.pools || [];
			var poolId = props.poolId || "";
			var events = props.events || [];
			var [draft, setDraft, dirty, reset] = useDraft(events, poolId + "|" + JSON.stringify(events));
			var latest = useRef(draft);
			latest.current = draft;

			function save() { jpost("/events", { poolId: poolId, events: latest.current }).then(props.reload); }
			function setAt(i, k, v) {
				var list = draft.slice();
				list[i] = Object.assign({}, list[i]);
				list[i][k] = v;
				setDraft(list);
			}
			function addRow() {
				setDraft(draft.concat([{ id: "", label: "", weight: 5, cost: 40, afterMin: 0, enabled: true, hint: "" }]));
			}

			return h("div", null,
				h("div", { style: C.card },
					h("div", { style: C.h2 }, "事件池"),
					h("div", { style: C.sub },
						"一套池 = 一张抽卡表（抽到哪件事、各占几份）。会话在「会话」页挑用哪一套；不同池可以差别很大，比如白天一套、深夜一套。"),
					h("div", { style: C.row },
						h(Select, {
							value: poolId, width: 190,
							options: pools.map(function (p) {
								return { value: p.id, label: (p.name || p.id) + "（" + (p.events || []).filter(function (e) { return e.enabled !== false; }).length + " 项在用）" };
							}),
							onCommit: function (v) { props.onPool(v); },
						}),
						h("button", {
							style: C.btn,
							onClick: function () {
								var name = window.prompt("新事件池叫什么？", "新池");
								if (name === null) return;
								jpost("/pools", { pool: { name: name || "新池" } }).then(props.reload);
							},
						}, "＋ 新建池"),
						h("button", {
							style: C.btn,
							onClick: function () {
								if (!window.confirm("把这一池恢复成默认十件事？")) return;
								jpost("/events/reset", { poolId: poolId }).then(props.reload);
							},
						}, "恢复默认"),
						h("button", {
							style: C.small,
							onClick: function () {
								if (!window.confirm("删掉这个池？用它的会话会改成默认池。")) return;
								jpost("/pools/remove", { id: poolId }).then(props.reload);
							},
						}, "删掉这个池"))),

				h("div", { style: C.card },
					h("div", { style: Object.assign({}, C.row, { justifyContent: "space-between" }) },
						h("div", { style: C.h2 }, "抽什么（份数越大越容易抽到）"),
						h("button", { style: Object.assign({}, C.btn, dirty ? C.on : {}), onClick: save }, dirty ? "保存这一池" : "已保存")),
										h("div", null, draft.map(function (e, i) {
						return h("div", { key: i, style: { border: "1px solid rgba(127,127,127,0.16)", borderRadius: 8, padding: "10px 12px", marginBottom: 8 } },
							h("div", { style: Object.assign({}, C.row, { gap: 8, flexWrap: "wrap" }) },
								h(Switch, { value: e.enabled !== false, onText: "开", offText: "关", onCommit: function (v) { setAt(i, "enabled", v); } }),
								h(Text, { value: e.label, placeholder: (e.id || "新事件"), style: { width: 170 }, onCommit: function (v) { setAt(i, "label", v); } }),
								h("span", { style: C.lab }, "份数"),
								h(Num, { value: e.weight, min: 0, max: 100, onCommit: function (n) { setAt(i, "weight", n); } }),
								h("span", { style: C.lab }, "扣分"),
								h(Num, { value: e.cost === null || e.cost === undefined ? 40 : e.cost, min: -100, max: 500, title: "抽中这件事扣多少权重；填负数就是加分；留空 = 用方案的默认扣分", onCommit: function (n) { setAt(i, "cost", n); } }),
								h("span", { style: C.lab }, "分钟后再说"),
								h(Num, { value: e.afterMin || 0, min: 0, max: 1440, title: "抽中这件事后，多少分钟再补一句（0 = 不补）；到点全硬，跟定时抽卡一样", onCommit: function (n) { setAt(i, "afterMin", n); } }),
								h("button", {
									style: Object.assign({}, C.small, { marginLeft: "auto" }),
									title: "从这一池里删掉",
									onClick: function () { setDraft(draft.filter(function (_x, j) { return j !== i; })); },
								}, "删")),
							h("textarea", {
								style: Object.assign({}, C.wide, {
									width: "100%", minHeight: 46, marginTop: 8, fontSize: 13,
									fontFamily: "inherit", resize: "vertical",
								}),
								placeholder: "补充提示（可选）：抽到这件事时，多告诉会话一句话。只递话头，不替它做",
								value: e.hint || "",
								onChange: function (ev) { setAt(i, "hint", ev.target.value); },
								onBlur: function (ev) { setAt(i, "hint", ev.target.value); },
							}),
							h("textarea", {
								style: Object.assign({}, C.wide, {
									width: "100%", minHeight: 40, marginTop: 8, fontSize: 13,
									fontFamily: "inherit", resize: "vertical",
								}),
								placeholder: "回访那句（可选）：到点说这句；留空就再说一遍同一件事",
								value: e.afterText || "",
								onChange: function (ev) { setAt(i, "afterText", ev.target.value); },
								onBlur: function (ev) { setAt(i, "afterText", ev.target.value); },
							}));
					})),
					h("div", { style: Object.assign({}, C.row, { marginTop: 10 }) },
						h("button", { style: C.btn, onClick: addRow }, "＋ 加一条"),
						dirty ? h("button", { style: Object.assign({}, C.btn, C.on), onClick: save }, "保存这一池") : null,
						dirty ? h("button", { style: C.btn, onClick: reset }, "撤销改动") : null),
					h("div", { style: Object.assign({}, C.mono, { marginTop: 8 }) },
						"份数是相对权重，不用凑够 100。名字就是话头里 {{line}} 显示的那句。扣分填负数就是加分（-7 = 加 7），留空 = 用方案默认；分钟后再说 0 = 不补。")));
		}

		// ———————————————————————— 话头（多套） ————————————————————————
		function Cue(props) {
			var cues = props.cues || [];
			var defId = props.defaultCueId || (cues[0] && cues[0].id) || "";
			var [sel, setSel] = useState("");
			var [draft, setDraft] = useState(null);
			var [samples, setSamples] = useState([]);
			var cur = sel === "__new" ? null : (cues.filter(function (c) { return c.id === (sel || defId); })[0] || null);
			var DFLT = props.defaults || {};
			var base = cur || { id: "", name: "话头 " + (cues.length + 1), template: String(DFLT.template || ""), candidatesTitle: String(DFLT.candidatesTitle || ""), empty: String(DFLT.empty || "") };
			var w = draft || { id: base.id || "", name: base.name || "", template: String(base.template || ""), candidatesTitle: String(base.candidatesTitle || ""), empty: String(base.empty || "") };
			var isNew = !w.id;
			var dirty = isNew || JSON.stringify([w.name, w.template, w.candidatesTitle, w.empty])
				!== JSON.stringify([base.name || "", String(base.template || ""), String(base.candidatesTitle || ""), String(base.empty || "")]);

			function set(p) { setDraft(Object.assign({}, w, p)); }
			function pick(id) { setSel(id); setDraft(null); setSamples([]); }
			function blank() {
				setSel("__new");
				setDraft({ id: "", name: "话头 " + (cues.length + 1), template: String(DFLT.template || ""), candidatesTitle: String(DFLT.candidatesTitle || ""), empty: String(DFLT.empty || "") });
				setSamples([]);
			}
			function save() {
		jpost("/cues", { cue: w }).then(function (j) {
			if (j && j.ok === false) { if (props.toast) props.toast(String(j.error || "保存失败"), false); return; }
			setDraft(null); setSamples([]);
			if (j && j.cue && j.cue.id) setSel(j.cue.id);
			if (props.toast) props.toast("话头已保存", true);
			props.reload();
		}).catch(function (e) { if (props.toast) props.toast(String((e && e.message) || e), false); });
			}
			function remove() {
		if (cues.length <= 1) return;
		if (!window.confirm("删掉话头「" + (w.name || w.id) + "」？绑着它的会话会退回跟默认。")) return;
		jpost("/cues/remove", { id: w.id }).then(function () { setSel(""); setDraft(null); props.reload(); });
			}
			function makeDefault() {
		jpost("/cues/default", { id: w.id }).then(function () { if (props.toast) props.toast("已设为默认", true); props.reload(); });
			}
			function preview() {
		jpost("/cue/preview", { cue: w }).then(function (j) { setSamples((j && j.samples) || []); });
			}

			return h("div", null,
		h("div", { style: C.card },
			h("div", { style: C.h2 }, "话头（" + cues.length + " 套）"),
			h("div", { style: C.sub },
				"一套话头就是一段喊话词。会话卡上能给某个会话单独指定一套，没指定的就用带 ★ 的默认那套。"),
			h("div", { style: Object.assign({}, C.row, { marginBottom: 12 }) },
				cues.map(function (c) {
					var on = sel !== "__new" && cur && c.id === cur.id;
					return h("button", { key: c.id, style: Object.assign({}, C.btn, on ? C.on : null), onClick: function () { pick(c.id); } },
						(c.id === defId ? "★ " : "") + (c.name || c.id));
				}),
				h("button", { style: Object.assign({}, C.btn, sel === "__new" ? C.on : null), onClick: blank }, "＋ 新建一套")),
			h("div", { style: Object.assign({}, C.row, { marginBottom: 10 }) },
				h("span", { style: Object.assign({}, C.mono, { fontSize: 12, opacity: 0.7 }) }, "名字"),
				h("input", {
					style: Object.assign({}, C.input, { width: 180 }), value: w.name, placeholder: "日常 / 深夜 / 群里",
					onChange: function (e) { set({ name: e.target.value }); },
				}),
				w.id && w.id === defId
					? h("span", { style: C.tag }, "默认这套")
					: (isNew ? h("span", { style: Object.assign({}, C.mono, { fontSize: 12, opacity: 0.5 }) }, "还没存，存完才生效")
						: h("button", { style: C.small, onClick: makeDefault }, "设为默认")),
				w.id && cues.length > 1 ? h("button", { style: C.small, onClick: remove }, "删这套") : null),
			h("textarea", {
				style: C.area, value: w.template,
				onChange: function (e) { set({ template: e.target.value }); },
			}),
			h("div", { style: Object.assign({}, C.grid, { marginTop: 10, gap: 10 }) },
				h("div", null, h("div", { style: C.lab }, "候选列表上面那行标题（空 = 不加）"),
					h("input", { style: C.wide, value: w.candidatesTitle, placeholder: "例如：手上这些", onChange: function (e) { set({ candidatesTitle: e.target.value }); } })),
				h("div", null, h("div", { style: C.lab }, "这次没备到料时，{{candidates}} 显示这句"),
					h("input", { style: C.wide, value: w.empty, onChange: function (e) { set({ empty: e.target.value }); } }))),
			h("div", { style: Object.assign({}, C.row, { marginTop: 10 }) },
				h("button", { style: Object.assign({}, C.btn, C.on), onClick: save }, isNew ? "保存这套" : (dirty ? "保存改动" : "保存")),
				h("button", { style: C.btn, onClick: function () { set({ template: String(DFLT.template || ""), candidatesTitle: String(DFLT.candidatesTitle || ""), empty: String(DFLT.empty || "") }); } }, "填回官方默认模板"),
				h("button", { style: C.btn, onClick: preview }, "预览三段")),
			h("div", { style: Object.assign({}, C.row, { marginTop: 10 }) },
				(props.placeholders || []).map(function (p) {
					var key = String(p.key || p);
					var chip = key.indexOf("{{") === 0 ? key : "{{" + key + "}}";
					return h("span", { key: chip, style: C.tag, title: p.desc || "" }, chip);
				})),
			h("div", { style: { marginTop: 10 } },
				(props.placeholders || []).map(function (p) {
					var key = String(p.key || p);
					var chip = key.indexOf("{{") === 0 ? key : "{{" + key + "}}";
					return h("div", {
						key: "d" + chip,
						style: { display: "flex", gap: 10, alignItems: "baseline", padding: "5px 0", borderTop: "1px solid rgba(127,127,127,0.12)" },
					},
						h("code", { style: { minWidth: 118, fontSize: 12, opacity: 0.8 } }, chip),
						h("span", { style: { fontSize: 12.5, opacity: 0.85, flex: 1 } }, p.desc || ""),
						p.example ? h("span", { style: { fontSize: 11.5, opacity: 0.45 } }, "例：" + String(p.example).replace(/\n/g, " ⏎ ")) : null);
				}))),
		(props.fixed && props.fixed.length) > 0
			? h("div", { style: C.card },
				h("div", { style: C.h2 }, "插件固定加在末尾的几句"),
				h("pre", { style: C.pre }, props.fixed.join("\n")))
			: null,
		samples.length > 0
			? h("div", { style: C.card },
				h("div", { style: C.h2 }, "预览"),
				samples.map(function (s, idx) {
					return h("pre", { key: idx, style: Object.assign({}, C.pre, { marginBottom: 10 }) }, s.text);
				}))
			: null);
		}

		// ———————————————————————— 抽到的卡 ————————————————————————
		// ———————————————————————— 定时卡 ————————————————————————
		function Timers(props) {
			var timers = props.timers || [];
			var poolOpts = props.poolOpts || [];

			function save(t, patch) {
				var next = Object.assign({}, t, patch);
				jpost("/timers", { timer: next }).then(function (j) {
					if (j && j.ok === false) { props.toast("存不上：" + (j.error || ""), false); return; }
					props.toast("已保存「" + (next.name || next.time) + "」", true);
					props.reload();
				}).catch(function (e) { props.toast(String((e && e.message) || e), false); });
			}

			function create() {
				var nm = "定时 " + (timers.length + 1);
				jpost("/timers", { timer: { name: nm, time: "09:00", mode: "pool", poolId: (poolOpts[0] || {}).value || "", enabled: true } })
					.then(function (j) {
						if (j && j.ok === false) { props.toast("建不上：" + (j.error || ""), false); return; }
						props.toast("新建了一张「" + nm + "」，改时刻吧", true);
						props.reload();
					})
					.catch(function (e) { props.toast(String((e && e.message) || e), false); });
			}

			return h("div", { style: C.card },
				h("div", { style: C.title }, "定时卡"),
				h("div", { style: C.sub }, "一张卡 = 一个时刻 + 一件事。到点就硬抽：不看权重门槛、不看免打扰、不看限流、不掷骰。要几个时刻就建几张卡，然后去「总览」给会话勾上。"),
				h("div", { style: Object.assign({}, C.row, { marginBottom: 10 }) },
					h("button", { style: C.btn, onClick: create }, "＋ 新建一张")),
				timers.length === 0
					? h("div", { style: { fontSize: 13, opacity: 0.7 } }, "还没有。建一张试试。")
					: timers.map(function (t) {
						var bound = t.bound || [];
						var isEvent = t.mode === "event";
						return h("div", {
							key: t.id,
							style: { border: "1px solid rgba(127,127,127,0.18)", borderRadius: 10, padding: "12px 14px", marginBottom: 10 },
						},
							h("div", { style: Object.assign({}, C.row, { justifyContent: "space-between", flexWrap: "wrap", gap: 8 }) },
								h("div", { style: Object.assign({}, C.row, { gap: 8 }) },
									h(Text, {
										value: t.name, width: 140, placeholder: "卡的名字",
										onCommit: function (v) { save(t, { name: String(v || "").trim() }); },
									}),
									h(Text, {
										value: t.time, width: 80, placeholder: "09:00",
										onCommit: function (v) {
											var nv = String(v || "").trim();
											if (!/^([01]?\d|2[0-3])\s*[:：]\s*([0-5]\d)$/.test(nv)) { props.toast("时刻写成 09:00 这样", false); return; }
											save(t, { time: nv });
										},
									}),
									h("span", { style: { fontSize: 12, opacity: 0.6 } }, "每天"),
									t.enabled === false ? h("span", { style: C.tag }, "已停") : null),
								h("div", { style: Object.assign({}, C.row, { gap: 6 }) },
									h(Switch, { value: t.enabled !== false, onCommit: function (v) { save(t, { enabled: v }); } }),
									h("button", {
										style: C.small, title: "删掉这张卡（会话上的绑定一起摘）",
										onClick: function () {
											if (window.confirm("删掉「" + (t.name || t.time) + "」这张定时卡？")) {
												jpost("/timers/remove", { id: t.id }).then(function () { props.toast("已删", true); props.reload(); });
											}
										},
									}, "删"))),
							h("div", { style: Object.assign({}, C.row, { gap: 6, marginTop: 8, flexWrap: "wrap" }) },
								h("span", { style: C.lab }, "到点什么"),
								h("button", {
									style: Object.assign({}, C.small, isEvent ? {} : C.on),
									onClick: function () { save(t, { mode: "pool" }); },
								}, "抽事件池"),
								h("button", {
									style: Object.assign({}, C.small, isEvent ? C.on : {}),
									onClick: function () { save(t, { mode: "event", cost: t.cost === null || t.cost === undefined ? 40 : t.cost }); },
								}, "固定一件事")),
							isEvent
								? h("div", { style: { marginTop: 8 } },
									h("div", { style: C.lab }, "这件事叫什么（话头里显示）"),
									h(Text, { value: t.label || "", width: "100%", placeholder: "比如：叫他喝口水", onCommit: function (v) { save(t, { label: String(v || "").trim() }); } }),
									h("div", { style: Object.assign({}, C.grid, { gap: 10, marginTop: 8 }) },
										h("div", null, h("div", { style: C.lab }, "扣分（负数 = 加分）"),
											h(Num, { value: t.cost === null || t.cost === undefined ? 40 : t.cost, min: -100, max: 500, title: "扣多少；填负数就是加分", onCommit: function (v) { save(t, { cost: v }); } })),
										h("div", null, h("div", { style: C.lab }, "分钟后再说（0 = 不补）"),
											h(Num, { value: t.afterMin || 0, min: 0, max: 1440, onCommit: function (v) { save(t, { afterMin: v }); } }))),
									h("div", { style: { marginTop: 8 } }, h("div", { style: C.lab }, "回访那句（留空就说同一件事）"),
										h(Text, { value: t.afterText || "", width: "100%", placeholder: "可选", onCommit: function (v) { save(t, { afterText: String(v || "") }); } })))
								: h("div", { style: { marginTop: 8 } }, h("div", { style: C.lab }, "事件池"),
									h(Select, { value: t.poolId || "", options: poolOpts, width: "100%", onCommit: function (v) { save(t, { poolId: v }); } })),
							h("div", { style: { fontSize: 12, opacity: 0.7, marginTop: 8 } },
								"绑在：" + (bound.length === 0 ? "还没有会话用它" : bound.length + " 个会话")));
					}));
		}

		function Runs(props) {
			var rows = props.rows || [];
			return h("div", { style: C.card },
				h("div", { style: C.h2 }, "抽到的卡"),
				h("div", { style: C.sub }, "每一拍抽到了什么、那一轮她给自己打了几分。具体说了什么不归抽卡机管。"),
				rows.length === 0
					? h("div", { style: C.sub }, "还没有记录。")
					: h("table", { style: { width: "100%", borderCollapse: "collapse" } },
						h("thead", null, h("tr", null,
							h("th", { style: C.th }, "时间"),
							h("th", { style: C.th }, "会话"),
							h("th", { style: C.th }, "抽到"),
							h("th", { style: C.th }, "分数"),
							h("th", { style: C.th }, "权重"))),
						h("tbody", null, rows.map(function (r, i) {
							return h("tr", { key: i },
								h("td", { style: Object.assign({}, C.td, C.mono) }, timeText(r.at)),
								h("td", { style: C.td }, r.label || ""),
								h("td", { style: C.td }, h("b", null, r.eventLabel || r.event || "")),
								h("td", { style: C.td }, r.score === null || r.score === undefined ? "—" : (Math.round(r.score) / 10) + " 分"),
								h("td", { style: Object.assign({}, C.td, C.mono) }, Math.round(r.w0 || 0) + "→" + Math.round(r.w1 || 0)));
						}))));
		}

		// ———————————————————————— 权重流水 ————————————————————————
		var KIND_TEXT = { rise: "随时间涨", spend: "开口扣", settle: "按分数结算", bonus: "事件加分", reset: "归零" };

		function Ledger(props) {
			var rows = props.rows || [];
			var labels = props.labels || {};
			var [sess, setSess] = useState("");
			var [only, setOnly] = useState("");
			function nameOf(id) { return labels[id] || (id ? String(id).slice(0, 14) : "未登记"); }
			// 按会话分组计数（只用来画按钮，顺序按出现先后 = 新的在前）
			var perSess = [];
			rows.forEach(function (r) {
				var id = r.chatId || "";
				var hit = null;
				perSess.forEach(function (x) { if (x.id === id) hit = x; });
				if (!hit) { hit = { id: id, n: 0 }; perSess.push(hit); }
				hit.n += 1;
			});
			var bySess = sess ? rows.filter(function (r) { return (r.chatId || "") === sess; }) : rows;
			var kinds = [];
			bySess.forEach(function (r) { if (kinds.indexOf(r.kind) < 0) kinds.push(r.kind); });
			var list = only ? bySess.filter(function (r) { return r.kind === only; }) : bySess;
			var net = 0;
			bySess.forEach(function (r) { net += Number(r.delta || 0); });
			return h("div", { style: C.card },
				h("div", { style: C.h2 }, "权重流水"),
				h("div", { style: C.sub }, "权重每一次变化都在这里：时间涨多少、开口扣多少、事件加多少。先按会话筛，再按类型筛；最近 200 条。"),
				h("div", { style: Object.assign({}, C.row, { flexWrap: "wrap", marginBottom: 6 }) },
					h("span", { style: { fontSize: 12, opacity: 0.55, alignSelf: "center", minWidth: 34 } }, "会话"),
					h("button", { style: Object.assign({}, C.btn, sess === "" ? C.on : {}), onClick: function () { setSess(""); setOnly(""); } }, "全部 " + rows.length),
					perSess.map(function (x) {
						return h("button", {
							key: "s" + x.id,
							style: Object.assign({}, C.btn, sess === x.id ? C.on : {}),
							title: x.id,
							onClick: function () { setSess(sess === x.id ? "" : x.id); setOnly(""); },
						}, nameOf(x.id) + " " + x.n);
					})),
				h("div", { style: Object.assign({}, C.row, { flexWrap: "wrap", marginBottom: 8 }) },
					h("span", { style: { fontSize: 12, opacity: 0.55, alignSelf: "center", minWidth: 34 } }, "类型"),
					h("button", { style: Object.assign({}, C.btn, only === "" ? C.on : {}), onClick: function () { setOnly(""); } }, "全部 " + bySess.length),
					kinds.map(function (k) {
						var n = bySess.filter(function (r) { return r.kind === k; }).length;
						return h("button", {
							key: k, style: Object.assign({}, C.btn, only === k ? C.on : {}),
							onClick: function () { setOnly(only === k ? "" : k); },
						}, (KIND_TEXT[k] || k) + " " + n);
					}),
					h("span", { style: { fontSize: 12, alignSelf: "center", marginLeft: 6, opacity: 0.85 } },
						"这段净变化 " + (net > 0 ? "+" : "") + (Math.round(net * 10) / 10) + " · " + bySess.length + " 条")),
				list.length === 0
					? h("div", { style: C.sub }, "这个筛选下没有流水。")
					: h("table", { style: { width: "100%", borderCollapse: "collapse" } },
						h("thead", null, h("tr", null,
							h("th", { style: C.th }, "时间"),
							h("th", { style: C.th }, "会话"),
							h("th", { style: C.th }, "怎么变的"),
							h("th", { style: C.th }, "变化"),
							h("th", { style: C.th }, "权重"))),
						h("tbody", null, list.slice(0, 200).map(function (r, i) {
							var d = Number(r.delta || 0);
							return h("tr", { key: i },
								h("td", { style: Object.assign({}, C.td, C.mono) }, timeText(r.at)),
								h("td", { style: C.td }, nameOf(r.chatId)),
								h("td", { style: C.td }, KIND_TEXT[r.kind] || r.kind || ""),
								h("td", { style: Object.assign({}, C.td, C.mono, { color: d > 0 ? "#34d399" : d < 0 ? "#f87171" : "inherit" }) }, (d > 0 ? "+" : "") + (Math.round(d * 10) / 10)),
								h("td", { style: Object.assign({}, C.td, C.mono) }, Math.round(r.w0 || 0) + "→" + Math.round(r.w1 || 0)));
						}))));
		}
		// ———————————————————————— 外壳 ————————————————————————
		var TABS = [["overview", "总览"], ["profiles", "方案"], ["timers", "定时"], ["events", "事件"], ["cue", "话头"], ["runs", "抽到的卡"], ["ledger", "权重流水"]];
		/** 前端构建标记：升级后没生效（浏览器还吃旧缓存）时，靠它一眼认出来 */
		var BUILD = "0.5.1";

		function PokePanel() {
			var [tab, setTab] = useState("overview");
			var [st, setSt] = useState(null);
			var [cfg, setCfg] = useState(null);
			var [poolId, setPoolId] = useState("");
			var [events, setEvents] = useState([]);
			var [cues, setCues] = useState([]);
			var [defaultCueId, setDefaultCueId] = useState("");
			var [cueDefaults, setCueDefaults] = useState(null);
			var [placeholders, setPlaceholders] = useState([]);
			var [fixed, setFixed] = useState([]);
			var [runs, setRuns] = useState([]);
			var [ledger, setLedger] = useState([]);
			var [err, setErr] = useState("");
			var [saved, setSaved] = useState(0);
			var [busy, setBusy] = useState(false);
			var [note, setNote] = useState("");
			var [toast, setToast] = useState(null);

			function reload() {
				return Promise.all([jget("/state"), jget("/config")])
					.then(function (r) {
						var s = r[0] || {};
						if (s.ok === false) setErr(String(s.error || "读不到状态"));
						else setErr("");
						setSt(s);
						setCfg((r[1] || {}).config || null);
						var pid = poolId || (s.pools && s.pools[0] && s.pools[0].id) || "";
						if (pid !== poolId) setPoolId(pid);
						return Promise.all([
							jget("/events?poolId=" + encodeURIComponent(pid)),
							jget("/cue"),
							jget("/runs?limit=60"),
							jget("/ledger?limit=200"),
						]);
					})
					.then(function (r) {
						var ev = r[0] || {};
						setEvents(ev.events || []);
						var c = r[1] || {};
						setCues(c.cues || []); setDefaultCueId(c.defaultCueId || "");
						setCueDefaults(c.defaults || null);
						setPlaceholders(c.placeholders || []);
						setFixed(c.fixed || []);
						setRuns((r[2] || {}).rows || []);
						setLedger((r[3] || {}).rows || []);
					})
					.catch(function (e) { setErr(String((e && e.message) || e)); });
			}

			useEffect(function () {
				globalThis.__pokeErr = setErr;
				globalThis.__pokeSaved = function () {
					setSaved(Date.now());
					setTimeout(function () { setSaved(0); }, 1800);
				};
				void jpost("/hello", { build: BUILD, tabs: TABS.length });
				return function () {
					if (globalThis.__pokeErr === setErr) globalThis.__pokeErr = null;
					globalThis.__pokeSaved = null;
				};
			}, []);

			useEffect(function () {
				void reload();
				var t = setInterval(function () { void reload(); }, 5000);
				return function () { clearInterval(t); };
			}, [poolId]);

			function setCfgPatch(patch) {
				if (!cfg) return;
				jpost("/config", { config: patch }).then(reload);
			}

			function flash(text, ok) {
				var at = Date.now();
				setToast({ text: String(text || ""), ok: ok !== false, at: at });
				setTimeout(function () {
					setToast(function (cur) { return cur && cur.at === at ? null : cur; });
				}, 2400);
			}

			function fire(sid) {
				setBusy(true);
				setNote("");
				jpost("/tick", sid ? { sessionId: sid } : {}).then(function (j) {
					setBusy(false);
					var one = (j && j.results && j.results[0]) || null;
					if (j && j.ok === false && j.error === "busy") flash("上一拍还没跑完", false);
					else if (j && j.ok === false) flash("失败：" + (j.error || ""), false);
					else if (!one) flash("没有会话可跑", false);
					else if (one.ok) flash("抽到了「" + (one.event || "?") + "」" + (one.dryRun ? " · 干跑没注入" : " · 已注入") + " · w " + Math.round(one.w || 0), true);
					else flash("没开口：" + skipText(one.skipped), false);
					void reload();
				}).catch(function (e) { setBusy(false); flash(String((e && e.message) || e), false); });
			}

			if (!st || !cfg) {
				return h("div", { style: C.card },
					h("div", { style: C.title }, "抽卡机"),
					err ? h("div", { style: C.err }, "读不到：" + err) : h("div", { style: C.sub }, "正在读状态…"));
			}

			var body = tab === "overview"
				? h(Overview, { st: st, busy: busy, note: note, fire: fire, setCfg: setCfgPatch, reload: reload, rows: st.history || [], cues: cues, defaultCueId: defaultCueId, timers: st.timers || [] })
				: tab === "profiles"
						? h(Profiles, { profiles: st.profiles || [], cfg: cfg, reload: reload })
						    : tab === "timers"
						        ? h(Timers, { timers: st.timers || [], poolOpts: (st.pools || []).map(function (x) { return { value: x.id, label: (x.name || x.id) + (x.id === (st.config || {}).defaultPoolId ? "（默认）" : "") }; }), reload: reload, toast: flash })
						: tab === "events"
							? h(Events, { pools: st.pools || [], poolId: poolId, events: events, onPool: setPoolId, reload: reload })
							: tab === "cue"
								? h(Cue, { cues: cues, defaultCueId: defaultCueId, defaults: cueDefaults, placeholders: placeholders, fixed: fixed, reload: reload, toast: flash })
								: tab === "runs"
									? h(Runs, { rows: runs })
									: h(Ledger, { rows: ledger, labels: sessionLabels(st) });

			return h("div", null,
				h("div", { style: Object.assign({}, C.tabs, { alignItems: "center" }) }, TABS.map(function (t) {
					return h("button", {
						key: t[0], style: Object.assign({}, C.tab, tab === t[0] ? C.tabOn : {}),
						onClick: function () { setTab(t[0]); },
					}, t[1]);
				})),
				saved
					? h("div", {
						style: {
							position: "fixed", left: "50%", top: "45%", transform: "translate(-50%, -50%)",
							zIndex: 9999, background: "rgba(16, 185, 129, 0.96)", color: "#fff",
							padding: "10px 22px", borderRadius: 10, fontSize: 14, fontWeight: 600,
							boxShadow: "0 8px 28px rgba(0,0,0,0.45)", pointerEvents: "none",
						},
					}, "已保存 ✓")
					: null,
				toast
					? h("div", {
						style: {
							position: "fixed", left: "50%", top: "45%", transform: "translate(-50%, -50%)",
							zIndex: 9999, background: toast.ok ? "rgba(16, 185, 129, 0.96)" : "rgba(239, 68, 68, 0.96)",
							color: "#fff", padding: "10px 22px", borderRadius: 10, fontSize: 14, fontWeight: 600,
							boxShadow: "0 8px 28px rgba(0,0,0,0.45)", pointerEvents: "none",
							maxWidth: "70vw", textAlign: "center", lineHeight: 1.5,
						},
					}, toast.text)
					: null,
				err ? h("div", { style: Object.assign({}, C.card, { borderColor: "#f87171" }) }, h("div", { style: C.err }, err)) : null,
				body);
		}

		var inject = ["slots"];

		function apply(ctx) {
			try {
				if (!ctx || !ctx.slots || typeof ctx.slots.inject !== "function") {
					console.error("[dsh-poke] client: 拿不到 slots 服务，面板不会出现");
					return;
				}
				ctx.slots.inject("settings.section", function () {
					return ctx.slots.register(
						{ name: "settings.section", id: "poke", order: 33, label: "抽卡机" },
						function () { return h(PokePanel); },
					);
				});
				ctx.slots.inject("plugins.bundle.config", function () {
					return ctx.slots.register(
						{ name: "plugins.bundle.config", key: "dsh-poke" },
						function (props) {
							if (props && props.view === "summary") {
								return h("div", { style: { fontSize: 13, opacity: 0.8 } }, "定时往会话里注入话头，让会话自己决定干什么。");
							}
							return h(PokePanel);
						},
					);
				});
			} catch (e) {
				console.error("[dsh-poke] client 挂槽失败：" + ((e && e.message) || e));
				// 兜底：哪怕主面板崩了，也要在设置页留一条能看见的错误，别静默消失。
				try {
					var msg = String((e && e.message) || e || "未知错误");
					jpost("/client-error", { where: "apply", message: msg, build: BUILD });
					ctx.slots.inject("settings.section", function () {
						return ctx.slots.register(
							{ name: "settings.section", id: "poke", order: 33, label: "抽卡机（出错）" },
							function () {
								return h("div", { style: { fontSize: 13, color: "#c00", whiteSpace: "pre-wrap" } },
									"抽卡机面板载入失败：\n" + msg);
							},
						);
					});
				} catch (_) { /* 兜底也失败就算了 */ }
			}
		}

		exports.inject = inject;
		exports.apply = apply;
		exports.PokePanel = PokePanel;
		return module.exports;
	},
});
