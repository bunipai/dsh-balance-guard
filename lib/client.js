window.__ModuleLoader__.load({
	id: "dsh-balance-guard",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		let React = require("react");
		let react_jsx_runtime = require("react/jsx-runtime");
		//#region locale + constants
		const NS = "plugin-balance";
		const ENDPOINT = "/api/dsh-plugin-balance";
		const MIN_POLL_MS = 5000;
		const DEFAULT_POLL_MS = 30000;
		const CURRENCY_SYMBOLS = { CNY: "¥", USD: "$", EUR: "€", GBP: "£", JPY: "JP¥", HKD: "HK$" };
		const DEFAULT_LOW_BALANCE_THRESHOLD = 5;
		const DEFAULT_LOW_BALANCE_CURRENCY = "CNY";
		//#endregion
		//#region visibility store (shared with the "My Plugins" settings page)
		const BALANCE_ENABLED_KEY = "dsh-plugin-balance.enabled";
		function loadBalanceEnabled() {
			try {
				if (typeof localStorage === "undefined") return true;
				const raw = localStorage.getItem(BALANCE_ENABLED_KEY);
				return raw === null || raw === "1";
			} catch {
				return true;
			}
		}
		const BalanceStore = {
			value: loadBalanceEnabled(),
			listeners: new Set(),
			get() {
				return BalanceStore.value;
			},
			set(next) {
				if (next === BalanceStore.value) return;
				BalanceStore.value = next;
				try {
					localStorage.setItem(BALANCE_ENABLED_KEY, next ? "1" : "0");
				} catch {}
				for (const listener of BalanceStore.listeners) try {
					listener();
				} catch {}
			},
			subscribe(listener) {
				BalanceStore.listeners.add(listener);
				return () => {
					BalanceStore.listeners.delete(listener);
				};
			}
		};
		if (typeof window !== "undefined") {
			try {
				window.__dshBalanceStore = BalanceStore;
			} catch {}
		}
		//#endregion
		//#region styles
		const css = ".pbal_pill{display:inline-flex;align-items:center;gap:6px;height:28px;box-sizing:border-box;padding:0 10px;border:1px solid var(--dsw-alias-border-l2);border-radius:999px;background:var(--dsw-alias-button-elevated-fill,transparent);color:var(--dsw-alias-label-secondary);font-size:12px;line-height:1;cursor:pointer;max-width:220px;overflow:hidden;flex:none}.pbal_pill:hover{background:var(--dsw-alias-button-floating-hover);color:var(--dsw-alias-label-primary)}.pbal_dot{width:7px;height:7px;border-radius:50%;flex:none}.pbal_dot[data-state=ok]{background:#22c55e}.pbal_dot[data-state=loading]{background:var(--dsw-alias-label-tertiary,#9ca3af)}.pbal_dot[data-state=error]{background:#ef4444}.pbal_value{font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-primary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.pbal_low{border-color:rgba(245,158,11,.45);color:#f59e0b}.pbal_low:hover{color:#f59e0b}.pbal_low .pbal_value{color:#f59e0b}";
		const tagId = "dsh-plugin-balance/pill.css";
		if (typeof document !== "undefined" && document.querySelector("style[data-plugin-css=" + JSON.stringify(tagId) + "]") === null) {
			const tag = document.createElement("style");
			tag.dataset.plugin = "dsh-plugin-balance";
			tag.dataset.pluginCss = tagId;
			tag.textContent = css;
			document.head.appendChild(tag);
		}
		//#endregion
		//#region balance controller
		/** Shared poller + store; the pill subscribes through useSyncExternalStore. */
		class BalanceController {
			state = { status: "loading", value: null, error: null, pollIntervalMs: DEFAULT_POLL_MS };
			#listeners = new Set();
			#timer = null;
			#stopped = false;
			#inflight = null;
			#t;
			#lowNotified = false;
			#lowActive = false;
			constructor(copy) {
				this.#t = copy;
			}
			subscribe = (listener) => {
				this.#listeners.add(listener);
				return () => {
					this.#listeners.delete(listener);
				};
			};
			getSnapshot = () => this.state;
			#publish(next) {
				this.state = next;
				for (const listener of this.#listeners) try {
					listener();
				} catch {}
			}
			#pollMs() {
				const value = this.state.pollIntervalMs;
				return Math.max(MIN_POLL_MS, Number.isFinite(value) ? value : DEFAULT_POLL_MS);
			}
			#schedule() {
				if (this.#timer !== null || this.#stopped) return;
				this.#timer = setInterval(() => {
					void this.refresh();
				}, this.#pollMs());
			}
			#reschedule() {
				if (this.#timer !== null) {
					clearInterval(this.#timer);
					this.#timer = null;
					this.#schedule();
				}
			}
			#onVisible = () => {
				if (document.visibilityState === "visible") void this.refresh();
			};
			start() {
				if (this.#timer !== null || this.#stopped) return;
				this.#schedule();
				void this.refresh();
				document.addEventListener("visibilitychange", this.#onVisible);
			}
			dispose() {
				this.#stopped = true;
				if (this.#timer !== null) {
					clearInterval(this.#timer);
					this.#timer = null;
				}
				document.removeEventListener("visibilitychange", this.#onVisible);
				this.#listeners.clear();
				this.#setTitleMark(false);
			}
			/** Mark/unmark the document title so a low balance is visible at a glance. */
			#setTitleMark(on) {
				if (typeof document === "undefined") return;
				const prefix = `${this.#t("lowBalance")} `;
				if (on) {
					if (!document.title.startsWith(prefix)) document.title = prefix + document.title;
				} else if (document.title.startsWith(prefix)) {
					document.title = document.title.slice(prefix.length);
				}
			}
			/** Evaluate the low-balance marker; fires the alert exactly once per episode. */
			#evaluateLow(value) {
				const low = lowBalanceOf(value);
				const active = low?.active === true;
				this.#lowActive = active;
				if (active && !this.#lowNotified) {
					this.#lowNotified = true;
					this.#notifyLow(value);
				} else if (!active && this.#lowNotified) {
					this.#lowNotified = false;
					this.#setTitleMark(false);
				}
			}
			/** Drop every low-balance alert side effect (used on error/absence). */
			#clearAlertState() {
				this.#lowActive = false;
				this.#lowNotified = false;
				this.#setTitleMark(false);
			}
			/** One low-balance alert: title mark + browser notification (if granted). */
			#notifyLow(value) {
				this.#setTitleMark(true);
				const low = lowBalanceOf(value);
				const amount = `${symbolOf(low.currency)}${formatAmount(low.amount)}`;
				const threshold = `${symbolOf(low.currency)}${formatAmount(low.threshold)}`;
				const Notifications = typeof window !== "undefined" ? window.Notification : void 0;
				if (Notifications === void 0 || Notifications.permission !== "granted") return;
				try {
					new Notifications(this.#t("notifyLowTitle"), {
						body: `${this.#t("balance")} ${amount},${this.#t("below")} ${threshold}`,
						tag: "dsh-plugin-balance-low",
						renotify: false
					});
				} catch {}
			}
			/**
			* Ask for the notification permission inside a user gesture (click).
			* On a fresh grant, immediately re-fires the alert if balance is still low.
			* @returns the resulting permission string.
			*/
			async requestNotifyPermission() {
				const Notifications = typeof window !== "undefined" ? window.Notification : void 0;
				if (Notifications === void 0) return "unsupported";
				if (Notifications.permission !== "default") return Notifications.permission;
				try {
					const permission = await Notifications.requestPermission();
					if (permission === "granted" && this.#lowActive) this.#notifyLow(this.state.value);
					return permission;
				} catch {
					return "denied";
				}
			}
			async refresh() {
				if (this.#inflight !== null || this.#stopped) return this.#inflight;
				this.#inflight = (async () => {
					try {
						const response = await fetch(ENDPOINT, { headers: { accept: "application/json" }, cache: "no-store" });
						if (!response.ok) throw new Error(`HTTP ${response.status}`);
						const body = await response.json();
						const pollIntervalMs = Number.isFinite(body?.pollIntervalMs) ? body.pollIntervalMs : this.state.pollIntervalMs;
						if (pollIntervalMs !== this.state.pollIntervalMs) {
							this.state = { ...this.state, pollIntervalMs };
							this.#reschedule();
						}
						if (body?.ok === true) {
							const value = body.value ?? null;
							this.#evaluateLow(value);
							this.#publish({ status: "ok", value, error: null, pollIntervalMs });
						} else {
							this.#clearAlertState();
							this.#publish({ status: "error", value: null, error: body?.error ?? { code: "bad-response" }, pollIntervalMs });
						}
					} catch (error) {
						this.#clearAlertState();
						this.#publish({ status: "error", value: null, error: { code: "transport-error", message: error instanceof Error ? error.message : String(error) }, pollIntervalMs: this.state.pollIntervalMs });
					} finally {
						this.#inflight = null;
					}
				})();
				return this.#inflight;
			}
		}
		//#endregion
		//#region pill component
		function formatAmount(text) {
			const value = Number(text);
			if (!Number.isFinite(value)) return String(text ?? "0.00");
			return value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
		}
		function symbolOf(currency) {
			return CURRENCY_SYMBOLS[currency] ?? `${currency ?? ""} `;
		}
		/**
		* Resolve the low-balance marker for a value envelope. Prefers the host
		* computed marker (present after the next DSH restart); falls back to a
		* client-side comparison so the alert works even against a host that has
		* not picked up the new code yet.
		* @param value - the ok-envelope value.
		* @returns a JSON-safe {active, currency, threshold, amount} marker.
		*/
		function lowBalanceOf(value) {
			const low = value?.lowBalance;
			if (low !== void 0 && typeof low.active === "boolean") return low;
			const infos = value?.balanceInfos ?? [];
			const row = infos.find((info) => info.currency === DEFAULT_LOW_BALANCE_CURRENCY);
			if (row === void 0) {
				return { active: false, currency: DEFAULT_LOW_BALANCE_CURRENCY, threshold: DEFAULT_LOW_BALANCE_THRESHOLD, amount: null };
			}
			const amount = Number(row.totalBalance);
			return {
				active: Number.isFinite(amount) && amount <= DEFAULT_LOW_BALANCE_THRESHOLD,
				currency: DEFAULT_LOW_BALANCE_CURRENCY,
				threshold: DEFAULT_LOW_BALANCE_THRESHOLD,
				amount: row.totalBalance
			};
		}
		/**
		* Compact balance pill: status dot + amount, tooltip with the
		* granted/topped-up breakdown; click forces an immediate refresh and,
		* on first use, asks for the notification permission. Turns orange and
		* prefixes a ⚠ when the balance is below the configured threshold.
		* Rendered into the session header utilities row.
		* @param props - controller and t seats from the registration inject hook.
		*/
		function BalancePill(props) {
			const { controller, t } = props;
			const snapshot = React.useSyncExternalStore(controller.subscribe, controller.getSnapshot);
			const enabled = React.useSyncExternalStore(BalanceStore.subscribe, BalanceStore.get);
			if (!enabled) return null;
			const info = snapshot.status === "ok" && snapshot.value !== null ? snapshot.value : null;
			const infos = info?.isAvailable === false ? [] : info?.balanceInfos ?? [];
			const low = lowBalanceOf(info);
			const lowActive = low?.active === true;
			let text;
			let title;
			let dotState = snapshot.status;
			if (snapshot.status === "loading") {
				text = "…";
				title = t("loading");
			} else if (snapshot.status === "ok" && info !== null && info.isAvailable === false) {
				text = "—";
				title = `${t("unavailable")}\n${t("refresh")}`;
				dotState = "error";
			} else if (snapshot.status === "ok" && infos.length > 0) {
				text = infos.map((row) => `${symbolOf(row.currency)}${formatAmount(row.totalBalance)}`).join(" / ");
				title = [
					...infos.map((row) => `${row.currency}  ${t("total")} ${formatAmount(row.totalBalance)}  ${t("granted")} ${formatAmount(row.grantedBalance)}  ${t("toppedUp")} ${formatAmount(row.toppedUpBalance)}`),
					typeof info?.updatedAt === "number" ? `${t("updatedAt")} ${new Date(info.updatedAt).toLocaleTimeString()}` : "",
					t("refresh")
				].filter(Boolean).join("\n");
				if (lowActive) {
					text = `⚠ ${text}`;
					title = `${t("lowBalance")} ${symbolOf(low.currency)}${formatAmount(low.amount)} ${t("below")} ${symbolOf(low.currency)}${formatAmount(low.threshold)}\n${title}`;
					dotState = "error";
				}
			} else if (snapshot.status === "ok") {
				text = "—";
				title = `${t("empty")}\n${t("refresh")}`;
				dotState = "error";
			} else {
				text = "—";
				const detail = snapshot.error?.message ?? snapshot.error?.code ?? "";
				title = `${t("error")}${detail !== "" ? `\n${detail}` : ""}\n${t("refresh")}`;
			}
			return react_jsx_runtime.jsx("button", {
				type: "button",
				className: lowActive ? "pbal_pill pbal_low" : "pbal_pill",
				title,
				"aria-label": t("balance"),
				onClick: () => {
					void controller.requestNotifyPermission().finally(() => {
						void controller.refresh();
					});
				},
				children: [
					react_jsx_runtime.jsx("span", { className: "pbal_dot", "data-state": dotState === "ok" ? "ok" : dotState === "loading" ? "loading" : "error" }),
					react_jsx_runtime.jsx("span", { className: "pbal_value", children: text })
				]
			});
		}
		//#endregion
		//#region client plugin
		/** Required services (cordis fiber inject): slots + locale, both in-box. */
		const inject = ["slots", "locale"];
		/**
		* Client plugin body: install copy dictionaries, run one shared balance
		* poller, and register the pill into the session-header utilities slot
		* (deferred through slots.inject so registration order against the
		* declaring plugin does not matter).
		* @param ctx - client root context.
		*/
		function apply(ctx) {
			ctx.effect(() => ctx.locale.register(NS, {
				zh: {
					balance: "余额",
					loading: "正在获取余额…",
					unavailable: "余额不可用",
					empty: "暂无余额数据",
					total: "总额",
					granted: "赠送",
					toppedUp: "充值",
					error: "无法获取余额",
					refresh: "点击立即刷新",
					updatedAt: "更新时间",
					lowBalance: "⚠ 余额不足",
					below: "低于",
					notifyLowTitle: "DeepSeek 余额不足",
					notifyHint: "点击授权余额不足的系统通知"
				},
				en: {
					balance: "Balance",
					loading: "Fetching balance…",
					unavailable: "Balance unavailable",
					empty: "No balance data",
					total: "Total",
					granted: "Granted",
					toppedUp: "Topped up",
					error: "Could not fetch balance",
					refresh: "Click to refresh",
					updatedAt: "Updated",
					lowBalance: "⚠ Low balance",
					below: "below",
					notifyLowTitle: "DeepSeek balance is running low",
					notifyHint: "Click to allow low-balance notifications"
				}
			}), "plugin-balance: locale dictionaries");
			const t = ctx.locale.bind(NS);
			const controller = new BalanceController(t);
			ctx.effect(() => {
				controller.start();
				return () => {
					controller.dispose();
				};
			}, "plugin-balance: balance polling");
			ctx.slots.inject("conversation.session.header.utilities", () => ctx.slots.register({
				name: "conversation.session.header.utilities",
				id: "plugin-balance",
				order: 500,
				inject: () => ({ controller, t })
			}, BalancePill));
		}
		//#endregion
		exports.BalanceController = BalanceController;
		exports.BalanceStore = BalanceStore;
		exports.apply = apply;
		exports.inject = inject;
		return module.exports;
	}
});
