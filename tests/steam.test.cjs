const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { EventEmitter } = require("node:events");
const { Store } = require("../core/store.cjs");
const { Engine } = require("../core/engine.cjs");
const { Twitch } = require("../core/twitch.cjs");
const { profileUrl, SteamSignatures, PROMPT } = require("../core/steam-signatures.cjs");

// Exercise the real Twitch transport and SQLite queue against a deterministic Helix fixture.
function fixture(t) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "steam-signatures-"));
	const store = new Store(root), auth = new EventEmitter(), engine = new Engine(store);
	auth.saved = { user: { id: "owner" }, clientId: "client" };
	auth.getProvider = async () => ({ getAccessTokenForUser: async () => ({ accessToken: "test" }) });
	auth.validate = async () => {};
	const rewards = [], redemptions = [], calls = [];
	const fail = { create: false, patch: false, offline: false };
	const twitch = new Twitch({ store, engine, auth, fetchImpl: async (url, options) => {
		const u = new URL(url), body = options.body && JSON.parse(options.body);
		calls.push({ u, body, method: options.method });
		if (fail.offline) throw Error("offline");
		if (u.pathname.endsWith("/redemptions")) {
			const ids = u.searchParams.getAll("id");
			if (options.method === "PATCH") {
				redemptions.find(item => item.id === ids[0]).status = body.status;
				if (fail.patch) { fail.patch = false; throw Error("lost patch response"); }
			}
			const rows = redemptions.filter(item => item.reward_id === u.searchParams.get("reward_id") &&
				(!ids.length || ids.includes(item.id)) && (!u.searchParams.has("status") || item.status === u.searchParams.get("status")));
			const offset = Number(u.searchParams.get("after") || 0), count = Number(u.searchParams.get("first") || 50);
			return Response.json({ data: rows.slice(offset, offset + count), pagination: offset + count < rows.length ? { cursor: String(offset + count) } : {} });
		}
		if (options.method === "POST") {
			rewards.push({ ...body, id: "steam-" + (rewards.length + 1), is_paused: false, is_in_stock: true });
			if (fail.create) { fail.create = false; throw Error("lost creation response"); }
			return Response.json({ data: [rewards.at(-1)] });
		}
		if (options.method === "PATCH") Object.assign(rewards.find(item => item.id === u.searchParams.get("id")), body);
		return Response.json({ data: rewards });
	} });
	t.after(() => { twitch.close(); store.close(); fs.rmSync(root, { recursive: true, force: true }); });
	const redeem = (id = "purchase", input = "https://steamcommunity.com/id/viewer") => {
		const row = { id, reward_id: twitch.steam.config().remoteId, user_id: "viewer-id", user_name: "Viewer",
			user_input: input, redeemed_at: "2026-12-03T12:00:00Z", status: "UNFULFILLED" };
		redemptions.push(row);
		twitch.receive({ account: "owner", id, rewardId: row.reward_id, userId: row.user_id, user: row.user_name,
			input, status: "unfulfilled", redeemedAt: row.redeemed_at });
		return twitch.steam.requests().find(item => item.redemptionId === id);
	};
	return { root, store, auth, engine, twitch, rewards, redemptions, calls, fail, redeem };
}

test("Steam profile links normalize safely without querying or opening remote pages", () => {
	assert.equal(profileUrl(" steamcommunity.com/id/Viewer_1/ "), "https://steamcommunity.com/id/Viewer_1");
	assert.equal(profileUrl("http://www.steamcommunity.com/profiles/76561198000000000?utm=chat#commentthread"), "https://steamcommunity.com/profiles/76561198000000000");
	for (const url of ["https://steamcommunity.com.evil.test/id/me", "https://evil.test/steamcommunity.com/id/me",
		"https://steamcommunity.com@evil.test/id/me", "https://name@steamcommunity.com/id/me", "file:///C:/test",
		"javascript:alert(1)", "steam://openurl/https://evil.test", "https://steamcommunity.com:8888/id/me",
		"https://steamcommunity.com/id/me\\evil", "https://steamcommunity.com/groups/me", "https://store.steampowered.com/id/me",
		"https://steamcommunity.com/profiles/123", "https://steamcommunity.com/id/me <script>", "", null])
		assert.throws(() => profileUrl(url), undefined, String(url));
});

test("a viewer's leading dot is removed only for validated Steam profile links", async t => {
	const f = fixture(t);
	await f.twitch.steam.publish();
	assert.equal(f.rewards[0].prompt, PROMPT);
	assert.ok(PROMPT.includes(".https://"));
	const input = ".https://steamcommunity.com/id/Viewer_1/?ref=chat";
	const row = f.redeem("dotted", input);
	assert.equal(row.input, input);
	assert.equal(f.twitch.steam.openUrl(row.id), "https://steamcommunity.com/id/Viewer_1");
	assert.equal(profileUrl(" .steamcommunity.com/profiles/76561198000000000 "), "https://steamcommunity.com/profiles/76561198000000000");
	for (const link of ["..https://steamcommunity.com/id/me", ".https://steamcommunity.com.evil.test/id/me",
		".https://steamcommunity.com@evil.test/id/me", ".текст"]) {
		assert.throws(() => profileUrl(link));
	}
	assert.equal(f.redeem("text", ".текст").url, "");
});

test("default prompt warns about open comments and public Twitch text", t => {
	const f = fixture(t);
	assert.match(PROMPT, /комментарии для всех/);
	assert.match(PROMPT, /видна в чате/);
	assert.ok(PROMPT.length <= 200);
	assert.equal(f.twitch.steam.view().pending, 0);
	assert.equal(f.calls.length, 0);
});

test("reward creates with text input and a refundable queue, all zero limits stay disabled", async t => {
	const f = fixture(t);
	await f.twitch.steam.publish();
	const r = f.rewards[0];
	assert.equal(r.is_user_input_required, true);
	assert.equal(r.should_redemptions_skip_request_queue, false);
	for (const field of ["max_per_stream", "max_per_user_per_stream", "global_cooldown_seconds"]) assert.equal(r[field], undefined);
	assert.equal(r.is_max_per_stream_enabled, false);
	assert.equal(r.is_enabled, true);
	assert.equal(f.store.rewards().length, 0);
	assert.equal(f.store.jobs().length, 0);
});

test("lost create response is recovered without creating a second reward", async t => {
	const f = fixture(t);
	f.fail.create = true;
	await assert.rejects(f.twitch.steam.publish(), /lost creation/);
	assert.equal(f.twitch.steam.config().sync, "creating");
	assert.throws(() => f.twitch.steam.save(f.twitch.steam.config()), /восстановите/);
	await f.twitch.steam.publish();
	assert.equal(f.rewards.length, 1);
	assert.equal(f.twitch.steam.config().sync, "synced");
});

test("failed update preserves editable settings and does not overwrite other rewards", async t => {
	const f = fixture(t);
	f.rewards.push({ id: "other", title: "Other" });
	await f.twitch.steam.publish();
	f.twitch.steam.save({ ...f.twitch.steam.config(), cost: 3500, paused: true, userLimit: 2 });
	f.fail.offline = true;
	await assert.rejects(f.twitch.steam.publish());
	assert.equal(f.twitch.steam.config().cost, 3500);
	assert.equal(f.twitch.steam.config().sync, "pending");
	f.fail.offline = false;
	await f.twitch.steam.publish();
	assert.equal(f.rewards[1].is_paused, true);
	assert.equal(f.rewards[1].max_per_user_per_stream, 2);
	assert.deepEqual(f.rewards[0], { id: "other", title: "Other" });
});

test("EventSub and backfill share persistent deduplication and never trigger OBS playback", async t => {
	const f = fixture(t);
	await f.twitch.steam.publish();
	const row = f.redeem();
	await f.twitch.tick();
	await f.twitch.steam.tick();
	assert.equal(f.twitch.steam.requests().length, 1);
	assert.equal(row.userId, "viewer-id");
	assert.equal(row.createdAt, Date.parse("2026-12-03T12:00:00Z"));
	assert.equal(row.url, "https://steamcommunity.com/id/viewer");
	assert.equal(f.engine.next("owner"), undefined);
	assert.equal(f.engine.playing(), undefined);
	assert.equal(f.redemptions[0].status, "UNFULFILLED");
	assert.equal(f.twitch.steam.openUrl(row.id), row.url);
	assert.equal(f.twitch.steam.request(row.id).state, "pending");
	f.twitch.steam = new SteamSignatures(f.twitch);
	await f.twitch.steam.tick();
	assert.equal(f.twitch.steam.requests().length, 1);
});

test("completion settles on Twitch once and duplicate decisions are rejected", async t => {
	const f = fixture(t);
	await f.twitch.steam.publish();
	const row = f.redeem();
	f.twitch.steam.decide(row.id, "FULFILLED");
	assert.throws(() => f.twitch.steam.decide(row.id, "CANCELED"), /обработан/);
	await f.twitch.steam.tick();
	assert.equal(f.redemptions[0].status, "FULFILLED");
	assert.equal(f.twitch.steam.request(row.id).state, "done");
	assert.equal(f.twitch.steam.request(row.id).refundable, false);
	await f.twitch.steam.tick();
	assert.equal(f.calls.filter(item => item.u.pathname.endsWith("/redemptions") && item.method === "PATCH").length, 1);
});

test("lost refund response and restart reconcile without a second refund", async t => {
	const f = fixture(t);
	await f.twitch.steam.publish();
	const row = f.redeem();
	f.twitch.steam.decide(row.id, "CANCELED");
	f.fail.patch = true;
	await f.twitch.steam.tick();
	assert.equal(f.twitch.steam.request(row.id).state, "settling");
	f.twitch.steam = new SteamSignatures(f.twitch);
	await f.twitch.steam.tick();
	assert.equal(f.twitch.steam.request(row.id).state, "refunded");
	assert.equal(f.calls.filter(item => item.u.pathname.endsWith("/redemptions") && item.method === "PATCH").length, 1);
});

test("missing or unsafe links remain in queue and can be corrected or refunded", async t => {
	const f = fixture(t);
	await f.twitch.steam.publish();
	const row = f.redeem("bad", "https://example.test/id/foo");
	assert.equal(row.state, "pending");
	assert.equal(row.url, "");
	assert.throws(() => f.twitch.steam.openUrl(row.id));
	f.twitch.steam.editUrl(row.id, "steamcommunity.com/id/correct");
	assert.equal(f.twitch.steam.request(row.id).url, "https://steamcommunity.com/id/correct");
	f.twitch.steam.decide(row.id, "CANCELED");
	await f.twitch.steam.tick();
	assert.equal(f.twitch.steam.request(row.id).state, "refunded");
});

test("text-only requests survive reopening and can be completed without editing the input", async t => {
	const f = fixture(t);
	await f.twitch.steam.publish();
	const input = "Профиль отправлю лично <&>";
	const row = f.redeem("text-only", input);
	assert.equal(row.url, "");
	assert.ok(row.detail);
	const reopened = new Store(f.root);
	try {
		const saved = JSON.parse(reopened.db.prepare("SELECT body FROM steam_requests WHERE id=?").get(row.id).body);
		assert.equal(saved.input, input);
		assert.equal(saved.state, "pending");
	} finally { reopened.close(); }
	f.twitch.steam = new SteamSignatures(f.twitch);
	assert.throws(() => f.twitch.steam.openUrl(row.id));
	f.twitch.steam.decide(row.id, "FULFILLED");
	assert.equal(f.twitch.steam.request(row.id).state, "settling");
	assert.throws(() => f.twitch.steam.decide(row.id, "FULFILLED"), /обработан/);
	await f.twitch.steam.tick();
	await f.twitch.steam.tick();
	assert.equal(f.redemptions[0].status, "FULFILLED");
	assert.equal(f.twitch.steam.request(row.id).state, "done");
	assert.equal(f.twitch.steam.request(row.id).input, input);
	assert.equal(f.twitch.steam.request(row.id).url, "");
	assert.throws(() => f.twitch.steam.openUrl(row.id));
	assert.equal(f.calls.filter(item => item.u.pathname.endsWith("/redemptions") && item.method === "PATCH").length, 1);
});

test("lost completion response for plain text is reconciled after restart without a second PATCH", async t => {
	const f = fixture(t);
	await f.twitch.steam.publish();
	const row = f.redeem("text-retry", "Ты уже знаешь мой профиль");
	f.twitch.steam.decide(row.id, "FULFILLED");
	f.fail.patch = true;
	await f.twitch.steam.tick();
	assert.equal(f.twitch.steam.request(row.id).state, "settling");
	f.twitch.steam = new SteamSignatures(f.twitch);
	await f.twitch.steam.tick();
	assert.equal(f.twitch.steam.request(row.id).state, "done");
	assert.equal(f.calls.filter(item => item.u.pathname.endsWith("/redemptions") && item.method === "PATCH").length, 1);
});

test("empty or unsafe input can be manually completed but never opened as a profile", async t => {
	const f = fixture(t);
	await f.twitch.steam.publish();
	for (const [index, input] of ["", "javascript:alert(1)", "https://example.test/id/foo"].entries()) {
		const row = f.redeem("unsafe-" + index, input);
		assert.throws(() => f.twitch.steam.openUrl(row.id));
		f.twitch.steam.decide(row.id, "FULFILLED");
		await f.twitch.steam.tick();
		assert.equal(f.twitch.steam.request(row.id).state, "done");
		assert.equal(f.twitch.steam.request(row.id).input, input);
		assert.throws(() => f.twitch.steam.openUrl(row.id));
	}
});

test("text input does not bypass account ownership and can still be refunded", async t => {
	const f = fixture(t);
	await f.twitch.steam.publish();
	const row = f.redeem("text-owner", "Без ссылки");
	f.auth.saved.user.id = "another";
	assert.throws(() => f.twitch.steam.decide(row.id, "FULFILLED"), /аккаунт/);
	assert.throws(() => f.twitch.steam.decide(row.id, "CANCELED"), /аккаунт/);
	f.auth.saved.user.id = "owner";
	f.auth.saved.clientId = "another-client";
	assert.throws(() => f.twitch.steam.decide(row.id, "FULFILLED"), /аккаунт/);
	f.auth.saved.clientId = "client";
	f.twitch.steam.decide(row.id, "CANCELED");
	await f.twitch.steam.tick();
	assert.equal(f.twitch.steam.request(row.id).state, "refunded");
	assert.equal(f.twitch.steam.request(row.id).input, "Без ссылки");
});

test("one missing Twitch purchase does not prevent refunds for other viewers", async t => {
	const f = fixture(t);
	await f.twitch.steam.publish();
	const a = f.redeem("missing"), b = f.redeem("exists");
	f.twitch.steam.decide(a.id, "CANCELED");
	f.twitch.steam.decide(b.id, "CANCELED");
	f.redemptions.shift();
	await f.twitch.steam.tick();
	assert.equal(f.twitch.steam.request(a.id).state, "settling");
	assert.equal(f.twitch.steam.request(b.id).state, "refunded");
	assert.match(f.twitch.steam.status, /Покупка не найдена/);
});

test("additive database upgrade preserves existing rewards, media, drafts and unfinished WAL", async t => {
	const f = fixture(t);
	const { initialReward } = require("../core/model.cjs");
	const reward = { ...initialReward(), createdAt: 123 };
	f.store.putReward(reward);
	f.store.stashDraft({ ...reward, title: "Старый черновик" });
	f.store.setMeta("customSetting", { value: "unchanged" });
	f.store.db.exec("DROP TABLE steam_requests");
	const migrated = new Store(f.root);
	try {
		assert.deepEqual(migrated.reward(reward.id), reward);
		assert.equal(migrated.drafts()[reward.id].value.title, "Старый черновик");
		assert.deepEqual(migrated.meta("customSetting"), { value: "unchanged" });
		f.twitch.steam.addDemo();
		const backupFile = path.join(f.root, "snapshot.sqlite");
		await require("node:sqlite").backup(migrated.db, backupFile);
		const copy = new (require("node:sqlite").DatabaseSync)(backupFile, { readOnly: true });
		try { assert.equal(copy.prepare("SELECT count(*) AS n FROM steam_requests").get().n, 1); }
		finally { copy.close(); }
	} finally { migrated.close(); }
});

test("owner or client change cannot modify or settle another account's queue", async t => {
	const f = fixture(t);
	await f.twitch.steam.publish();
	const row = f.redeem();
	f.auth.saved.user.id = "another";
	assert.throws(() => f.twitch.steam.decide(row.id, "FULFILLED"), /аккаунт/);
	assert.throws(() => f.twitch.steam.editUrl(row.id, row.url), /аккаунт/);
	assert.throws(() => f.twitch.steam.save(f.twitch.steam.config()), /аккаунт/);
	const before = f.calls.length;
	await f.twitch.steam.tick();
	assert.equal(f.calls.length, before);
	assert.equal(f.twitch.steam.view().canManage, false);
	f.auth.saved.user.id = "owner";
	f.auth.saved.clientId = "another-client";
	await assert.rejects(f.twitch.steam.publish(), /аккаунт/);
});

test("moderator decisions missed offline are reconciled using repeated redemption IDs", async t => {
	const f = fixture(t);
	await f.twitch.steam.publish();
	const a = f.redeem("a"), b = f.redeem("b");
	f.redemptions[0].status = "CANCELED";
	f.redemptions[1].status = "FULFILLED";
	await f.twitch.steam.tick();
	assert.equal(f.twitch.steam.request(a.id).state, "refunded");
	assert.equal(f.twitch.steam.request(b.id).state, "done");
	assert.deepEqual(f.calls.find(item => item.u.searchParams.getAll("id").length === 2).u.searchParams.getAll("id"), ["a", "b"]);
});

test("backfill pagination handles more than 500 unfulfilled requests without dropping new ones", async t => {
	const f = fixture(t);
	await f.twitch.steam.publish();
	for (let i = 0; i < 551; i++) f.redemptions.push({ id: String(i), reward_id: f.twitch.steam.config().remoteId,
		status: "UNFULFILLED", user_name: "Viewer", user_input: "steamcommunity.com/id/me" });
	await f.twitch.steam.tick();
	assert.equal(f.twitch.steam.requests().length, 500);
	await f.twitch.steam.tick();
	assert.equal(f.twitch.steam.requests().length, 551);
});

test("external pause is observed without resuming it; unsafe queue settings are repaired", async t => {
	const f = fixture(t);
	await f.twitch.steam.publish();
	Object.assign(f.rewards[0], { is_paused: true, should_redemptions_skip_request_queue: true, is_user_input_required: false });
	f.twitch.steam.lastAvailability = 0;
	await f.twitch.steam.tick();
	assert.equal(f.rewards[0].is_paused, true);
	assert.equal(f.rewards[0].is_user_input_required, true);
	assert.equal(f.rewards[0].should_redemptions_skip_request_queue, false);
	assert.equal(f.twitch.steam.view().availability.paused, true);
});

test("demo requests are isolated from live points and cleanup never deletes real requests", async t => {
	const f = fixture(t);
	await f.twitch.steam.publish();
	f.redeem();
	f.twitch.steam.addDemo();
	const demo = f.twitch.steam.requests().find(item => item.demo);
	const before = f.calls.length;
	f.twitch.steam.decide(demo.id, "FULFILLED");
	assert.equal(f.calls.length, before);
	f.twitch.steam.clearDemo();
	assert.equal(f.twitch.steam.requests().length, 1);
	assert.equal(f.twitch.steam.requests()[0].demo, false);
});

test("draft does not publish, survives reopening and clears only after validated save", t => {
	const f = fixture(t), value = { ...f.twitch.steam.config(), title: "" };
	f.twitch.steam.stash(value);
	f.twitch.steam = new SteamSignatures(f.twitch);
	assert.equal(f.twitch.steam.view().draft.title, "");
	assert.throws(() => f.twitch.steam.save(value));
	assert.ok(f.twitch.steam.view().draft);
	f.twitch.steam.save({ ...value, title: "Роспись для зрителей" });
	assert.equal(f.twitch.steam.view().draft, null);
	assert.equal(f.calls.length, 0);
});
