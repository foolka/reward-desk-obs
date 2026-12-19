const { randomUUID } = require("node:crypto");
const { initialReward, normalizeSettings, twitchFields } = require("./model.cjs");

const CONFIG = "steamSignatures:reward";
const ENDPOINT = "channel_points/custom_rewards";
const PROMPT = "Пришли ссылку на свой профиль Steam и открой комментарии для всех. Чтобы чат был чище, можно поставить точку перед ссылкой: .https://… Ссылка всё равно может быть видна в чате Twitch.";

// Accept profile pages only; never open arbitrary viewer-supplied destinations.
function profileUrl(value) {
	if (typeof value !== "string" || value.length > 500 || /[\s\\\x00-\x1f]/u.test(value.trim()))
		throw Error("Нужна ссылка steamcommunity.com/id/имя или steamcommunity.com/profiles/SteamID64");
	const raw = value.trim().replace(/^\.(?=https?:\/\/|(?:www\.)?steamcommunity\.com\/)/i, "");
	let url;
	try { url = new URL(/^https?:\/\//i.test(raw) ? raw : "https://" + raw); }
	catch { throw Error("Неверная ссылка на профиль Steam"); }
	if (!["https:", "http:"].includes(url.protocol) ||
		!["steamcommunity.com", "www.steamcommunity.com"].includes(url.hostname) ||
		url.username || url.password || url.port ||
		!/^\/(id\/[a-zA-Z0-9_-]{1,100}|profiles\/[0-9]{17})\/?$/.test(url.pathname))
		throw Error("Нужна ссылка именно на профиль steamcommunity.com, не на магазин, группу или другой сайт");
	return "https://steamcommunity.com" + url.pathname.replace(/\/$/, "");
}

// A separate queue never enters audio/video playback or requires an OBS client.
class SteamSignatures {
	constructor(twitch) {
		this.twitch = twitch;
		this.store = twitch.store;
		this.status = "";
		this.lastAvailability = 0;
		this.after = "";
		this.reconcileOffset = 0;
	}
	config() {
		return this.store.meta(CONFIG) || {
			...normalizeSettings({ ...initialReward(), title: "Роспись в Steam", prompt: PROMPT,
				cost: 1000, input: true, skipQueue: false }),
			remoteId: "", account: "", clientId: "", sync: "draft",
		};
	}
	requests() {
		return this.store.db.prepare("SELECT body FROM steam_requests ORDER BY created, rowid")
			.all().map(row => JSON.parse(row.body));
	}
	request(id) {
		const row = this.store.db.prepare("SELECT body FROM steam_requests WHERE id=?").get(String(id));
		if (!row) throw Error("Запрос на роспись не найден");
		return JSON.parse(row.body);
	}
	put(row) {
		this.store.db.prepare("INSERT OR REPLACE INTO steam_requests VALUES(?,?,?)")
			.run(row.id, JSON.stringify(row), row.createdAt);
	}
	view() {
		const requests = this.requests();
		const config = this.config();
		const draft = this.store.meta("steamSignatures:draft");
		return { config, requests, status: this.status,
			draft: draft?.account === config.account && draft?.clientId === config.clientId ? draft.value : null,
			availability: this.store.meta("steamSignatures:availability"),
			canManage: !config.account || (config.account === this.twitch.account() && config.clientId === this.twitch.auth.saved?.clientId),
			pending: requests.filter(row => row.state === "pending" || row.state === "settling").length };
	}
	stash(value) {
		if (value !== null && (!value || typeof value !== "object" || Array.isArray(value) || JSON.stringify(value).length > 4000))
			throw Error("Черновик награды слишком большой");
		const config = this.config();
		this.store.setMeta("steamSignatures:draft", value === null ? null : { account: config.account, clientId: config.clientId, value });
	}
	save(value) {
		const prior = this.config();
		if (prior.account) this.twitch.assertOwner(prior);
		if (prior.sync === "creating") throw Error("Сначала восстановите создание награды кнопкой «Создать в Twitch»");
		const settings = normalizeSettings({ ...value, input: true, skipQueue: false });
		this.store.setMeta(CONFIG, { ...prior, ...settings, sync: prior.remoteId ? "pending" : "draft" });
		this.stash(null);
		this.twitch.changed();
	}
	async publish() {
		if (this.publishing) throw Error("Награда уже сохраняется");
		this.publishing = true;
		try {
			let config = this.config();
			if (config.account) this.twitch.assertOwner(config);
			if (!this.twitch.account()) throw Error("Сначала войдите через Twitch");
			if (!config.remoteId) {
				const list = await this.twitch.list();
				if (config.sync === "creating") {
					const recovered = list.filter(item => item.title === config.createTitle && !config.knownRemoteIds.includes(item.id));
					if (recovered.length > 1) throw Error("Найдены несколько наград. Проверьте их в Twitch перед восстановлением");
					if (recovered.length) config.remoteId = recovered[0].id;
				} else {
					if (list.some(item => item.title.toLowerCase() === config.title.toLowerCase()))
						throw Error("В Twitch уже есть награда с таким названием");
					config = { ...config, account: this.twitch.account(), clientId: this.twitch.auth.saved.clientId,
						sync: "creating", createTitle: config.title, knownRemoteIds: list.map(item => item.id) };
					this.store.setMeta(CONFIG, config);
				}
				if (!config.remoteId) {
					try {
						const result = await this.twitch.request("POST", ENDPOINT, {}, twitchFields(config, true));
						if (!result.data?.[0]?.id) throw Error("Twitch не подтвердил создание награды");
						config.remoteId = result.data[0].id;
					} catch (error) {
						if (error.status && error.status < 500) this.store.setMeta(CONFIG, { ...config, sync: "draft" });
						throw error;
					}
				}
				this.store.setMeta(CONFIG, { ...config, sync: "pending" });
			}
			this.twitch.assertOwner(config);
			const result = await this.twitch.request("PATCH", ENDPOINT, { id: config.remoteId }, twitchFields(config));
			const remote = result.data?.find(item => item.id === config.remoteId);
			if (!remote || remote.is_user_input_required !== true || remote.should_redemptions_skip_request_queue !== false)
				throw Error("Twitch не подтвердил настройки награды для росписей");
			this.store.setMeta(CONFIG, { ...config, sync: "synced" });
			this.observe(remote);
			this.status = "";
		} finally {
			this.publishing = false;
			this.twitch.changed();
		}
	}
	observe(remote) {
		this.store.setMeta("steamSignatures:availability", { enabled: remote.is_enabled,
			paused: remote.is_paused, inStock: remote.is_in_stock, checkedAt: Date.now() });
		this.lastAvailability = Date.now();
	}
	receive(event) {
		const config = this.config();
		if (!config.remoteId || event.rewardId !== config.remoteId || event.account !== config.account ||
			config.account !== this.twitch.account() || config.clientId !== this.twitch.auth.saved?.clientId) return false;
		const id = `${config.account}:${config.clientId}:${event.id}`;
		let url = "", detail = "";
		try { url = profileUrl(event.input); } catch (error) { detail = error.message; }
		const stamp = Date.parse(event.redeemedAt);
		const row = { id, account: config.account, clientId: config.clientId, remoteId: config.remoteId,
			redemptionId: event.id, user: String(event.user || "Зритель"), userId: event.userId || "",
			input: String(event.input || "").slice(0, 500), url, detail,
			createdAt: Number.isFinite(stamp) ? stamp : Date.now(),
			state: event.status === "canceled" ? "refunded" : "pending",
			refundable: event.status === "unfulfilled", desired: "", demo: false };
		const inserted = this.store.db.prepare("INSERT OR IGNORE INTO steam_requests VALUES(?,?,?)")
			.run(id, JSON.stringify(row), row.createdAt).changes;
		if (inserted) this.twitch.changed();
		return true;
	}
	external(account, redemptionId, status) {
		if (!["fulfilled", "canceled"].includes(status)) return;
		const row = this.requests().find(item => item.account === account && item.redemptionId === redemptionId &&
			item.clientId === this.twitch.auth.saved?.clientId);
		if (!row || row.demo) return;
		this.put({ ...row, state: status === "fulfilled" ? "done" : "refunded", refundable: false,
			desired: "", finishedAt: row.finishedAt || Date.now(), detail: "" });
		this.twitch.changed();
	}
	// Persist the decision before contacting Twitch so a restart cannot lose a refund.
	decide(id, desired) {
		if (!["FULFILLED", "CANCELED"].includes(desired)) throw Error("Неверное действие");
		const row = this.request(id);
		if (!row.demo) this.twitch.assertOwner(row);
		if (row.state !== "pending") throw Error("Запрос уже обработан или ожидает подтверждения Twitch");
		if (desired === "CANCELED" && !row.refundable && !row.demo) throw Error("Twitch уже списал баллы, вернуть их нельзя");
		this.put({ ...row, state: row.demo || !row.refundable ? (desired === "FULFILLED" ? "done" : "refunded") : "settling",
			desired, finishedAt: Date.now(), detail: "" });
		this.twitch.changed();
	}
	editUrl(id, value) {
		const row = this.request(id);
		if (!row.demo) this.twitch.assertOwner(row);
		if (row.state !== "pending") throw Error("Можно изменить только ожидающую заявку");
		this.put({ ...row, url: profileUrl(value), detail: "" });
		this.twitch.changed();
	}
	openUrl(id) { return profileUrl(this.request(id).url); }
	addDemo() {
		const row = { id: "demo:" + randomUUID(), user: "Тестовый зритель", userId: "", account: "", clientId: "",
			remoteId: "", redemptionId: "", url: "https://steamcommunity.com/id/Valve", input: "https://steamcommunity.com/id/Valve",
			createdAt: Date.now(), state: "pending", detail: "", desired: "", refundable: false, demo: true };
		this.put(row);
		this.twitch.changed();
	}
	clearDemo() {
		for (const row of this.requests().filter(item => item.demo))
			this.store.db.prepare("DELETE FROM steam_requests WHERE id=?").run(row.id);
		this.twitch.changed();
	}
	async tick() {
		const config = this.config();
		if (!config.remoteId || this.publishing || this.busy) return;
		if (config.account !== this.twitch.account() || config.clientId !== this.twitch.auth.saved?.clientId) return;
		const epoch = this.twitch.epoch;
		const problems = [];
		const current = () => {
			if (this.twitch.closed || epoch !== this.twitch.epoch) throw Error("Подключение изменилось");
			this.twitch.assertOwner(config);
		};
		this.busy = true;
		try {
			if (Date.now() - this.lastAvailability >= 60000) {
				const remote = (await this.twitch.list()).find(item => item.id === config.remoteId);
				current();
				if (!remote) throw Error("Награда росписей не найдена в Twitch. Очередь сохранена");
				if (!remote.is_user_input_required || remote.should_redemptions_skip_request_queue) {
					await this.twitch.request("PATCH", ENDPOINT, { id: config.remoteId },
						{ is_user_input_required: true, should_redemptions_skip_request_queue: false });
					current();
				}
				this.observe(remote);
			}
			for (let page = 0; page < 10; page++) {
				const result = await this.twitch.request("GET", ENDPOINT + "/redemptions", {
					reward_id: config.remoteId, status: "UNFULFILLED", sort: "OLDEST", first: "50",
					...(this.after ? { after: this.after } : {}),
				});
				current();
				for (const row of result.data) this.receive({ account: config.account, rewardId: config.remoteId,
					id: row.id, user: row.user_name, userId: row.user_id, input: row.user_input,
					status: row.status.toLowerCase(), redeemedAt: row.redeemed_at });
				this.after = result.pagination?.cursor || "";
				if (!this.after) break;
			}
			const owned = () => this.requests().filter(row => !row.demo && row.account === config.account && row.clientId === config.clientId);
			for (const row of owned().filter(item => item.state === "settling").slice(0, 20)) {
				try {
					const result = await this.twitch.request("GET", ENDPOINT + "/redemptions", { reward_id: row.remoteId, id: row.redemptionId });
					current();
					const status = result.data?.find(item => item.id === row.redemptionId)?.status;
					if (!status) throw Error("Покупка не найдена в Twitch; решение сохранено для повторной проверки");
					if (status !== "UNFULFILLED") {
						this.external(row.account, row.redemptionId, status.toLowerCase());
						continue;
					}
					const latest = this.request(row.id);
					if (latest.state !== "settling") continue;
					const patched = await this.twitch.request("PATCH", ENDPOINT + "/redemptions",
						{ reward_id: row.remoteId, id: row.redemptionId }, { status: latest.desired });
					current();
					if (patched.data?.find(item => item.id === row.redemptionId)?.status !== latest.desired)
						throw Error("Twitch ещё не подтвердил выполнение или возврат. Запрос сохранён");
					this.external(row.account, row.redemptionId, latest.desired.toLowerCase());
				} catch (error) {
					current();
					problems.push(error.message);
				}
			}
			// Reconcile moderator actions missed while the app was offline, in rotating batches.
			const pending = owned().filter(row => row.state === "pending" && row.refundable);
			if (pending.length) {
				this.reconcileOffset %= pending.length;
				const batch = pending.slice(this.reconcileOffset, this.reconcileOffset + 50);
				const params = new URLSearchParams({ reward_id: config.remoteId });
				for (const row of batch) params.append("id", row.redemptionId);
				const result = await this.twitch.request("GET", ENDPOINT + "/redemptions", params);
				current();
				for (const row of result.data) this.external(config.account, row.id, row.status.toLowerCase());
				this.reconcileOffset += batch.length;
			}
			this.status = [...new Set(problems)].join(" · ");
		} catch (error) {
			this.after = "";
			this.status = error.message || "Не удалось обновить очередь росписей";
		} finally {
			this.busy = false;
			this.twitch.changed();
		}
	}
}

module.exports = { SteamSignatures, profileUrl, PROMPT };
