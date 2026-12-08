const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync, backup } = require("node:sqlite");
const { createHash, randomUUID } = require("node:crypto");
const { assertProfileDatabase, assertProfileLocation } = require("./profile.cjs");
const { capturePrivateKey } = require("./private-storage.cjs");

const filename = "rewards.sqlite";
const tables = ["meta", "rewards", "media", "jobs", "log", "reward_versions", "steam_requests"];
const privateFiles = ["auth.bin", "auth-pending.bin", "obs-control.bin", "profile-identity.json"];
const sharedRoot = (local = process.env.LOCALAPPDATA) => path.join(local, "FermionaPlay", "RewardDesk");
const digest = (data) => createHash("sha256").update(data).digest("hex");
// Large imported videos must not be loaded into memory twice during migration.
function fileHash(file) {
	const hash = createHash("sha256"), buffer = Buffer.allocUnsafe(1024 * 1024);
	const fd = fs.openSync(file, "r");
	try {
		let size;
		while ((size = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) hash.update(buffer.subarray(0, size));
		return hash.digest("hex");
	} finally { fs.closeSync(fd); }
}
const alive = (pid) => {
	try { process.kill(pid, 0); return true; }
	catch (error) { return error.code !== "ESRCH"; }
};

// Read old profiles without starting playback or rewriting their jobs.
function inspectProfile(root, scope) {
	if (!fs.existsSync(root)) return { root, scope, populated: false, counts: {} };
	assertProfileLocation(root);
	assertProfileDatabase(root);
	if (!fs.existsSync(path.join(root, filename))) {
		if (fs.readdirSync(root).some(name => /\.(sqlite|db)(-|$)/i.test(name)))
			throw Error(`В папке найдена переименованная база. Сначала восстановите её: ${root}`);
		return { root, scope, populated: false, counts: {} };
	}
	const db = new DatabaseSync(path.join(root, filename), { readOnly: true });
	try {
		if (db.prepare("PRAGMA user_version").get().user_version > 1) throw Error("Обновите обе версии Reward Desk: база новее приложения");
		const names = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name));
		const counts = Object.fromEntries(tables.filter(name => names.has(name)).map(name => [name, db.prepare(`SELECT COUNT(*) AS count FROM ${name}`).get().count]));
		return { root, scope, counts, populated: (counts.rewards || counts.media || counts.jobs || counts.steam_requests || counts.reward_versions || counts.meta > 1 || fs.existsSync(path.join(root, "auth.bin"))) ? true : false };
	} finally { db.close(); }
}

// The manifest is a commitment: never silently fall back to an older database.
function existingShared(root) {
	if (!fs.existsSync(root)) return null;
	const manifest = JSON.parse(fs.readFileSync(path.join(root, "shared.json"), "utf8"));
	if (manifest.version !== 1 || !fs.existsSync(path.join(root, filename))) throw Error(`Общая база недоступна. Старые базы не заменены: ${root}`);
	inspectProfile(root, "shared");
	return root;
}

// Stable logical hash includes WAL-backed rows and every user table.
function databaseHash(db) {
	const content = db.prepare("SELECT name, sql FROM sqlite_master WHERE type='table' ORDER BY name").all().map(({ name, sql }) => {
		const quoted = '"' + name.replaceAll('"', '""') + '"';
		return [sql, db.prepare(`SELECT * FROM ${quoted}`).all().map(row => JSON.stringify(row)).sort()];
	});
	return digest(JSON.stringify(content));
}

// Media are immutable imports. Reject links and verify every copied byte.
function copyVerified(source, target) {
	const info = fs.lstatSync(source);
	if (info.isSymbolicLink()) throw Error(`Перенаправленный файл: ${source}`);
	if (info.isDirectory()) {
		fs.mkdirSync(target);
		for (const name of fs.readdirSync(source)) copyVerified(path.join(source, name), path.join(target, name));
	} else if (info.isFile()) {
		fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
		if (fileHash(source) !== fileHash(target)) throw Error(`Ошибка копирования: ${source}`);
	} else throw Error(`Неподдерживаемый файл: ${source}`);
}

// Build beside the destination, then publish atomically. Originals stay untouched.
async function createShared({ destination, primary, candidates = [] }) {
	if (fs.existsSync(destination)) throw Error("Общая папка уже существует, замена запрещена");
	fs.mkdirSync(path.dirname(destination), { recursive: true });
	const stage = destination + ".pending-" + randomUUID();
	fs.mkdirSync(stage);
	let source, target;
	try {
		if (primary) {
			inspectProfile(primary.root, primary.scope);
			source = new DatabaseSync(path.join(primary.root, filename), { readOnly: true });
			const before = databaseHash(source);
			await backup(source, path.join(stage, filename));
			target = new DatabaseSync(path.join(stage, filename));
			if (databaseHash(target) !== before || databaseHash(source) !== before) throw Error("Исходная база меняется. Закройте обе версии Reward Desk и повторите запуск");
			for (const name of ["media", ...privateFiles]) {
				const file = path.join(primary.root, name);
				if (fs.existsSync(file)) copyVerified(file, path.join(stage, name));
			}
			capturePrivateKey(primary.root, stage);
			for (const { body } of target.prepare("SELECT body FROM media").all()) {
				const media = JSON.parse(body);
				const name = media.id + media.ext;
				if (path.basename(name) !== name || !fs.existsSync(path.join(stage, "media", name))) throw Error(`Отсутствует медиафайл: ${name}`);
			}
			if (databaseHash(source) !== before) throw Error("Исходная база изменилась во время переноса. Повторите после закрытия приложения");
			if (!target.prepare("SELECT value FROM meta WHERE key='port'").get())
				target.prepare("INSERT INTO meta VALUES('port', ?)").run(JSON.stringify(primary.scope === "obs" ? 18875 : 18874));
		} else {
			const { Store } = require("./store.cjs");
			const store = new Store(stage);
			store.setMeta("port", 18874);
			store.close();
		}
		target?.close(); target = null;
		source?.close(); source = null;
		assertProfileDatabase(stage);
		fs.writeFileSync(path.join(stage, "shared.json"), JSON.stringify({ version: 1, created: new Date().toISOString(), primary: primary?.scope || "new", originals: candidates.map(({ scope, root, counts }) => ({ scope, root, counts })) }, null, 2), { flag: "wx", flush: true });
		if (fs.existsSync(destination)) throw Error("Общая база уже создана другим процессом. Перезапустите приложение");
		fs.renameSync(stage, destination);
		return destination;
	} finally {
		target?.close(); source?.close();
		// A failed staging directory is retained for recovery, never used as a profile.
	}
}

// Two populated sources require an explicit decision; timestamps cannot decide it.
async function prepareShared({ destination, candidates, choose }) {
	if (existingShared(destination)) return destination;
	const inspected = candidates.map(item => inspectProfile(item.root, item.scope));
	const populated = inspected.filter(item => item.populated);
	let primary = populated[0];
	if (populated.length > 1) {
		const scope = await choose(populated);
		primary = populated.find(item => item.scope === scope);
		if (!primary) throw Error("Выбор общей базы отменён. Исходные данные не изменены");
	}
	if (!primary) primary = inspected.find(item => fs.existsSync(path.join(item.root, filename)));
	return createShared({ destination, primary, candidates: inspected });
}

// The only runtime owner may recover jobs, connect Twitch and play/refund rewards.
class SharedRuntime {
	constructor(root, { pid = process.pid, isAlive = alive } = {}) {
		this.file = path.join(root, filename);
		this.pid = pid; this.isAlive = isAlive; this.id = randomUUID();
	}
	claim() {
		const db = new DatabaseSync(this.file);
		try {
			db.exec("PRAGMA busy_timeout=5000; BEGIN IMMEDIATE");
			const owner = JSON.parse(db.prepare("SELECT value FROM meta WHERE key='shared:runtime'").get()?.value || "null");
			if (owner && this.isAlive(owner.pid)) { db.exec("ROLLBACK"); return false; }
			db.prepare("INSERT OR REPLACE INTO meta VALUES('shared:runtime', ?)").run(JSON.stringify({ id: this.id, pid: this.pid }));
			db.exec("COMMIT"); this.owned = true; return true;
		} finally { db.close(); }
	}
	release() {
		if (!this.owned) return;
		const db = new DatabaseSync(this.file);
		try {
			db.prepare("DELETE FROM meta WHERE key='shared:runtime' AND value=?").run(JSON.stringify({ id: this.id, pid: this.pid }));
			this.owned = false;
		} finally { db.close(); }
	}
}

// Only accept a local endpoint owned by the runtime recorded in the shared DB.
function readEndpoint(root) {
	const endpoint = JSON.parse(fs.readFileSync(path.join(root, "obs-control-endpoint.json"), "utf8"));
	const origin = new URL(endpoint.origin);
	const db = new DatabaseSync(path.join(root, filename), { readOnly: true });
	try {
		const owner = JSON.parse(db.prepare("SELECT value FROM meta WHERE key='shared:runtime'").get()?.value || "null");
		if (endpoint.protocol !== 1 || !owner || owner.pid !== endpoint.pid || !alive(owner.pid) || origin.protocol !== "http:" || origin.hostname !== "127.0.0.1" || !origin.port || origin.origin !== endpoint.origin || !/^[a-f0-9]{64}$/.test(endpoint.token)) throw Error("Общий обработчик ещё не готов. Повторите запуск через несколько секунд");
		return endpoint;
	} finally { db.close(); }
}

module.exports = { sharedRoot, inspectProfile, existingShared, createShared, prepareShared, SharedRuntime, readEndpoint, databaseHash };
