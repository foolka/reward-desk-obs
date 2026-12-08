const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), os = require("node:os");
const { randomBytes, createCipheriv } = require("node:crypto");
const { PrivateStorage, capturePrivateKey } = require("../core/private-storage.cjs");

// Unit fixtures exercise GCM with different profile keys; the integration test uses real DPAPI/Electron.
function fixture(t) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "reward-private-test-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const protect = (data, mode) => {
		if (mode === "protect") return Buffer.concat([Buffer.from("test:"), data]);
		assert.equal(data.subarray(0, 5).toString(), "test:");
		return Buffer.from(data.subarray(5));
	};
	const legacy = (scope, value = { accessToken: "synthetic-" + scope }) => {
		const dir = path.join(root, scope); fs.mkdirSync(dir);
		const key = randomBytes(32), nonce = randomBytes(12);
		const wrapped = Buffer.concat([Buffer.from("DPAPI"), protect(key, "protect")]).toString("base64");
		fs.writeFileSync(path.join(dir, "Local State"), JSON.stringify({ os_crypt: { encrypted_key: wrapped }, unrelated: "do-not-copy" }));
		const cipher = createCipheriv("aes-256-gcm", key, nonce);
		const data = Buffer.concat([Buffer.from("v10"), nonce, cipher.update(JSON.stringify(value)), cipher.final(), cipher.getAuthTag()]);
		fs.writeFileSync(path.join(dir, "auth.bin"), data);
		return { dir, value, data };
	};
	const shared = path.join(root, "common"); fs.mkdirSync(shared);
	return { root, shared, protect, legacy, storage: opts => new PrivateStorage(shared, { protect, ...opts }) };
}

test("new shared storage persists a protected key, round-trips values and uses fresh nonces", t => {
	const f = fixture(t), a = f.storage(); a.initialize();
	assert.equal(a.load("auth.bin"), null);
	a.save("auth.bin", { accessToken: "synthetic" });
	const first = fs.readFileSync(path.join(f.shared, "auth.bin"));
	a.save("auth.bin", { accessToken: "synthetic" });
	assert.notDeepEqual(first, fs.readFileSync(path.join(f.shared, "auth.bin")));
	const b = f.storage(); b.initialize();
	assert.deepEqual(b.load("auth.bin"), { accessToken: "synthetic" });
	b.save("auth-pending.bin", null); assert.equal(a.load("auth-pending.bin"), null);
	b.save("obs-before-setup-123.bin", { raw: "config" });
	assert.deepEqual(a.load("obs-before-setup-123.bin"), { raw: "config" });
});

for (const scope of ["app", "obs"]) test(`existing 0.15.0 ${scope} ciphertext recovers using its source key, not the opening product`, t => {
	const f = fixture(t), source = f.legacy(scope), other = f.legacy("other");
	fs.copyFileSync(path.join(source.dir, "auth.bin"), path.join(f.shared, "auth.bin"));
	fs.writeFileSync(path.join(f.shared, "shared.json"), JSON.stringify({ primary: scope, originals: [{ scope, root: source.dir }] }));
	const storage = f.storage({ legacyRoots: [other.dir] }); storage.initialize();
	assert.deepEqual(storage.load("auth.bin"), source.value);
	assert.deepEqual(fs.readFileSync(path.join(f.shared, "auth.bin")), source.data);
	assert.deepEqual(fs.readFileSync(path.join(source.dir, "auth.bin")), source.data);
	fs.renameSync(source.dir, source.dir + "-archived");
	const reopened = f.storage(); reopened.initialize();
	assert.deepEqual(reopened.load("auth.bin"), source.value);
});

test("new profile migration copies only the protected key and works without old Local State", t => {
	const f = fixture(t), source = f.legacy("obs");
	capturePrivateKey(source.dir, f.shared);
	fs.copyFileSync(path.join(source.dir, "auth.bin"), path.join(f.shared, "auth.bin"));
	assert.equal(fs.existsSync(path.join(f.shared, "Local State")), false);
	assert.equal(fs.readFileSync(path.join(f.shared, "private-key.json"), "utf8").includes("do-not-copy"), false);
	fs.unlinkSync(path.join(source.dir, "Local State"));
	const storage = f.storage(); storage.initialize();
	assert.deepEqual(storage.load("auth.bin"), source.value);
	assert.throws(() => capturePrivateKey(source.dir, path.join(f.root, "missing")), /Не найден ключ/);
});

test("missing legacy key does not replace ciphertext or create a new key", t => {
	const f = fixture(t), source = f.legacy("obs");
	fs.writeFileSync(path.join(f.shared, "auth.bin"), source.data);
	assert.throws(() => f.storage().initialize(), /Не удалось открыть/);
	assert.equal(fs.existsSync(path.join(f.shared, "private-key.json")), false);
	assert.deepEqual(fs.readFileSync(path.join(f.shared, "auth.bin")), source.data);
});

test("all private files must authenticate before recovering the key", t => {
	const f = fixture(t), source = f.legacy("obs"), other = f.legacy("app");
	fs.writeFileSync(path.join(f.shared, "auth.bin"), source.data);
	fs.writeFileSync(path.join(f.shared, "obs-control.bin"), other.data);
	assert.throws(() => f.storage({ legacyRoots: [source.dir, other.dir] }).initialize(), /Не удалось открыть/);
	assert.equal(fs.existsSync(path.join(f.shared, "private-key.json")), false);
	assert.deepEqual(fs.readFileSync(path.join(f.shared, "auth.bin")), source.data);
	assert.deepEqual(fs.readFileSync(path.join(f.shared, "obs-control.bin")), other.data);
});

test("damaged ciphertext fails closed even when a valid original profile exists", t => {
	const f = fixture(t), source = f.legacy("obs"), data = Buffer.from(source.data);
	data[data.length - 1] ^= 1;
	fs.writeFileSync(path.join(f.shared, "auth.bin"), data);
	assert.throws(() => f.storage({ legacyRoots: [source.dir] }).initialize(), /Не удалось открыть/);
	assert.deepEqual(fs.readFileSync(path.join(f.shared, "auth.bin")), data);
	assert.equal(fs.existsSync(path.join(f.shared, "private-key.json")), false);
});

test("existing common key is authoritative and never overwritten on error", t => {
	const f = fixture(t), source = f.legacy("obs"), other = f.legacy("app");
	capturePrivateKey(source.dir, f.shared);
	const before = fs.readFileSync(path.join(f.shared, "private-key.json"));
	fs.writeFileSync(path.join(f.shared, "auth.bin"), other.data);
	assert.throws(() => f.storage({ legacyRoots: [other.dir] }).initialize(), /Не удалось открыть/);
	assert.deepEqual(fs.readFileSync(path.join(f.shared, "private-key.json")), before);
});

test("unknown key versions and broken key JSON are not silently reset", t => {
	const f = fixture(t), file = path.join(f.shared, "private-key.json");
	for (const content of ['{"version":99}', '{']) {
		fs.writeFileSync(file, content);
		assert.throws(() => f.storage().initialize());
		assert.equal(fs.readFileSync(file, "utf8"), content);
	}
});

test("Windows protection failure leaves a fresh profile untouched", t => {
	const f = fixture(t);
	assert.throws(() => new PrivateStorage(f.shared, { protect: () => { throw Error("unavailable"); } }).initialize(), /unavailable/);
	assert.deepEqual(fs.readdirSync(f.shared), []);
});

test("private file allowlist prevents path traversal and use before initialization", t => {
	const f = fixture(t), storage = f.storage();
	assert.throws(() => storage.save("auth.bin", {}), /not initialized/);
	storage.initialize();
	for (const name of ["../auth.bin", "Local State", "private-key.json", "obs-before-setup-x.bin"]) {
		assert.throws(() => storage.save(name, {}), /Invalid private filename/);
		assert.throws(() => storage.load(name), /Invalid private filename/);
	}
});

test("load reports later corruption without replacing the file", t => {
	const f = fixture(t), storage = f.storage(); storage.initialize();
	fs.writeFileSync(path.join(f.shared, "auth.bin"), "broken");
	assert.throws(() => storage.load("auth.bin"), /Файл не изменён/);
	assert.equal(fs.readFileSync(path.join(f.shared, "auth.bin"), "utf8"), "broken");
});
