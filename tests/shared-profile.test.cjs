const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { randomUUID } = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");
const { Store } = require("../core/store.cjs");
const { initialReward } = require("../core/model.cjs");
const { prepareShared, createShared, existingShared, SharedRuntime, inspectProfile, databaseHash, readEndpoint } = require("../core/shared-profile.cjs");

function fixture(t) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "reward-shared-test-"));
	const stores = [];
	t.after(() => { for (const store of stores) { try { store.close(); } catch {} } fs.rmSync(root, { recursive: true, force: true }); });
	const candidates = ["app", "obs"].map(scope => ({ root: path.join(root, scope), scope }));
	const seed = (scope) => {
		const item = candidates.find(item => item.scope === scope);
		const store = new Store(item.root); stores.push(store);
		const reward = { ...initialReward("audio"), title: scope, remoteId: "remote-" + scope, clientId: "client", accountId: "account" };
		store.putReward(reward);
		store.stashDraft({ ...reward, title: "draft-" + scope });
		store.setMeta("roulette:" + reward.id, { last: "saved" });
		store.setMeta("steam", { remoteId: "steam-" + scope });
		store.setMeta("clientId", "client-" + scope);
		const media = { id: randomUUID(), ext: ".wav", name: "voice.wav", kind: "audio", size: 4 };
		store.db.prepare("INSERT INTO media VALUES(?,?)").run(media.id, JSON.stringify(media));
		fs.writeFileSync(path.join(item.root, "media", media.id + media.ext), "RIFF");
		store.db.prepare("INSERT INTO jobs VALUES(?,?,?,?,?)").run("job", reward.id, "playing", JSON.stringify({ id: "job", rewardId: reward.id, state: "playing", refundable: true, createdAt: 123 }), 123);
		store.db.prepare("INSERT INTO steam_requests VALUES(?,?,?)").run("steam-request", JSON.stringify({ id: "steam-request", status: "pending", input: "private profile" }), 456);
		fs.writeFileSync(path.join(item.root, "auth.bin"), "encrypted-auth-" + scope);
		fs.writeFileSync(path.join(item.root, "obs-control.bin"), "encrypted-obs-" + scope);
		return { ...item, store, reward, media };
	};
	return { root, destination: path.join(root, "common"), candidates, seed };
}

for (const scope of ["app", "obs"]) test(`single populated ${scope} profile becomes common with media, auth, drafts, history and pending requests`, async t => {
	const f = fixture(t), source = f.seed(scope), before = databaseHash(source.store.db);
	await prepareShared({ ...f, choose: () => { throw Error("Must not ask"); } });
	const db = new DatabaseSync(path.join(f.destination, "rewards.sqlite"), { readOnly: true });
	assert.equal(databaseHash(source.store.db), before);
	assert.equal(db.prepare("SELECT state FROM jobs").get().state, "playing");
	assert.equal(db.prepare("SELECT COUNT(*) AS n FROM steam_requests").get().n, 1);
	assert.equal(JSON.parse(db.prepare("SELECT value FROM meta WHERE key='port'").get().value), scope === "obs" ? 18875 : 18874);
	assert.equal(JSON.parse(db.prepare("SELECT value FROM meta WHERE key='clientId'").get().value), "client-" + scope);
	assert.equal(fs.readFileSync(path.join(f.destination, "auth.bin"), "utf8"), "encrypted-auth-" + scope);
	assert.equal(fs.readFileSync(path.join(f.destination, "media", source.media.id + source.media.ext), "utf8"), "RIFF");
	assert.equal(db.prepare("SELECT COUNT(*) AS n FROM meta WHERE key LIKE 'editor:%'").get().n, 1);
	db.close();
});

test("two populated databases require explicit authority and never merge or replace originals", async t => {
	const f = fixture(t), app = f.seed("app"), obs = f.seed("obs");
	const before = [app, obs].map(item => databaseHash(item.store.db));
	let asked = false;
	await prepareShared({ ...f, choose: choices => { asked = true; assert.equal(choices.length, 2); return "obs"; } });
	assert.equal(asked, true);
	const store = new Store(f.destination);
	assert.equal(store.rewards()[0].title, "obs"); store.close();
	assert.deepEqual([app, obs].map(item => databaseHash(item.store.db)), before);
	await prepareShared({ ...f, choose: () => { throw Error("Must use existing common profile"); } });
	await assert.rejects(createShared({ destination: f.destination, primary: app }), /замена запрещена/);
});

test("cancelled choice does not initialize an empty common profile", async t => {
	const f = fixture(t); f.seed("app"); f.seed("obs");
	await assert.rejects(prepareShared({ ...f, choose: () => undefined }), /отменён/);
	assert.equal(fs.existsSync(f.destination), false);
});

test("WAL rows are copied while source stays untouched", async t => {
	const f = fixture(t), source = f.seed("obs");
	source.store.db.exec("PRAGMA wal_autocheckpoint=0");
	source.store.setMeta("wal-sentinel", "latest");
	assert.ok(fs.statSync(path.join(source.root, "rewards.sqlite-wal")).size > 0);
	await createShared({ destination: f.destination, primary: source });
	const store = new Store(f.destination);
	assert.equal(store.meta("wal-sentinel"), "latest"); store.close();
});

test("renamed, missing, or corrupted old databases fail closed", async t => {
	const f = fixture(t), source = f.seed("obs"); source.store.close();
	fs.renameSync(path.join(source.root, "rewards.sqlite"), path.join(source.root, "renamed.sqlite"));
	await assert.rejects(prepareShared({ ...f, choose: () => "obs" }));
	assert.equal(fs.existsSync(f.destination), false);
	fs.writeFileSync(path.join(source.root, "rewards.sqlite"), "broken");
	assert.throws(() => inspectProfile(source.root, "obs"));
});

test("a renamed bare database is not mistaken for a fresh installation", async t => {
	const f = fixture(t); fs.mkdirSync(f.candidates[0].root);
	fs.writeFileSync(path.join(f.candidates[0].root, "my-profile.db"), "data");
	await assert.rejects(prepareShared({ ...f, choose: () => "app" }), /переименованная/);
});

test("missing media aborts before publishing the common folder", async t => {
	const f = fixture(t), source = f.seed("app");
	fs.unlinkSync(path.join(source.root, "media", source.media.id + source.media.ext));
	await assert.rejects(createShared({ destination: f.destination, primary: source }), /Отсутствует медиафайл/);
	assert.equal(fs.existsSync(f.destination), false);
});

test("missing or unsupported opted-in common database never falls back to legacy", async t => {
	const f = fixture(t), source = f.seed("obs");
	await createShared({ destination: f.destination, primary: source });
	const db = new DatabaseSync(path.join(f.destination, "rewards.sqlite"));
	db.exec("PRAGMA user_version=99"); db.close();
	assert.throws(() => existingShared(f.destination), /новее/);
	fs.renameSync(path.join(f.destination, "rewards.sqlite"), path.join(f.destination, "lost.sqlite"));
	await assert.rejects(prepareShared({ ...f, choose: () => "obs" }), /недоступна/);
});

test("only one runtime can recover jobs, and the second cannot release its lease", async t => {
	const f = fixture(t), source = f.seed("obs");
	await createShared({ destination: f.destination, primary: source });
	const first = new SharedRuntime(f.destination), second = new SharedRuntime(f.destination);
	assert.equal(first.claim(), true); assert.equal(second.claim(), false);
	second.release(); assert.equal(second.claim(), false);
	const db = new DatabaseSync(path.join(f.destination, "rewards.sqlite"), { readOnly: true });
	assert.equal(db.prepare("SELECT state FROM jobs").get().state, "playing"); db.close();
	first.release(); assert.equal(second.claim(), true); second.release();
});

test("dead runtime can be replaced without stealing a live owner", async t => {
	const f = fixture(t); f.seed("app"); await prepareShared({ ...f });
	const old = new SharedRuntime(f.destination, { pid: 99999999 }); assert.equal(old.claim(), true);
	const next = new SharedRuntime(f.destination, { isAlive: () => false }); assert.equal(next.claim(), true);
	old.release(); const other = new SharedRuntime(f.destination); assert.equal(other.claim(), false); next.release();
});

test("common profile is independent of installation path and preserves overlay identity", async t => {
	const f = fixture(t), source = f.seed("obs");
	source.store.setMeta("port", 19875);
	await prepareShared({ ...f });
	for (const scope of ["setup", "portable", "obs"]) {
		assert.equal(await prepareShared({ destination: f.destination, candidates: [{ root: path.join(f.root, scope), scope }] }), f.destination);
		const store = new Store(f.destination);
		assert.equal(store.meta("overlayToken"), source.store.meta("overlayToken")); assert.equal(store.meta("port"), 19875); store.close();
	}
});

test("fresh profile and endpoint identity checks", async t => {
	const f = fixture(t); await prepareShared({ ...f });
	const owner = new SharedRuntime(f.destination); owner.claim();
	const file = path.join(f.destination, "obs-control-endpoint.json");
	const endpoint = { protocol: 1, pid: process.pid, origin: "http://127.0.0.1:12345", token: "a".repeat(64) };
	fs.writeFileSync(file, JSON.stringify(endpoint)); assert.equal(readEndpoint(f.destination).origin, endpoint.origin);
	fs.writeFileSync(file, JSON.stringify({ ...endpoint, origin: "https://example.com" })); assert.throws(() => readEndpoint(f.destination));
	fs.writeFileSync(file, JSON.stringify({ ...endpoint, pid: 99999999 })); assert.throws(() => readEndpoint(f.destination));
	owner.release();
});
