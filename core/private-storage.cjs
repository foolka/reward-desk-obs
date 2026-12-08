const fs = require("node:fs");
const path = require("node:path");
const { randomBytes, randomUUID, createCipheriv, createDecipheriv } = require("node:crypto");
const { windowsProtect } = require("./windows-protect.cjs");

const keyFile = "private-key.json";
const privateFiles = ["auth.bin", "auth-pending.bin", "obs-control.bin"];
const prefix = Buffer.from("v10");
const wrappedPrefix = Buffer.from("DPAPI");

// Keep the Chromium Windows v10 envelope: AES-256-GCM, 12-byte nonce, 16-byte tag.
function encrypt(value, key) {
	const nonce = randomBytes(12);
	const cipher = createCipheriv("aes-256-gcm", key, nonce);
	const body = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
	return Buffer.concat([prefix, nonce, body, cipher.getAuthTag()]);
}

// Authentication failure must never fall back to an empty login.
function decrypt(data, key, protect) {
	let plain;
	if (data.subarray(0, 3).equals(prefix)) {
		if (data.length < 31) throw Error("Invalid private file");
		const cipher = createDecipheriv("aes-256-gcm", key, data.subarray(3, 15));
		cipher.setAuthTag(data.subarray(-16));
		plain = Buffer.concat([cipher.update(data.subarray(15, -16)), cipher.final()]);
	} else {
		plain = protect(data, "unprotect");
	}
	try {
		const value = JSON.parse(plain.toString("utf8"));
		if (value !== null && (typeof value !== "object" || Array.isArray(value))) throw Error("Invalid private value");
		return value;
	} finally { plain.fill(0); }
}

// Only the already DPAPI-protected key is copied, not browser cookies/settings.
function readLegacyKey(root) {
	const file = path.join(root, "Local State");
	if (!fs.existsSync(file)) return null;
	const value = JSON.parse(fs.readFileSync(file, "utf8"))?.os_crypt?.encrypted_key;
	if (!value) return null;
	const data = Buffer.from(value, "base64");
	if (!data.subarray(0, 5).equals(wrappedPrefix) || data.length <= 5) throw Error("Invalid protected key");
	return value;
}

// Publish a complete key record; a crash cannot leave a truncated active key.
function writeKey(file, encryptedKey) {
	const temp = file + ".tmp-" + randomUUID();
	try {
		fs.writeFileSync(temp, JSON.stringify({ version: 1, encryptedKey }), { flag: "wx", flush: true });
		if (fs.existsSync(file)) throw Error("Защищённый ключ уже существует. Замена запрещена");
		fs.renameSync(temp, file);
	} finally { if (fs.existsSync(temp)) fs.unlinkSync(temp); }
}

// Copy the matching key together with ciphertext while the old profile is intact.
function capturePrivateKey(source, destination) {
	const encryptedKey = readLegacyKey(source);
	if (encryptedKey) {
		writeKey(path.join(destination, keyFile), encryptedKey);
	} else if (privateFiles.some(name => {
		const file = path.join(source, name);
		return fs.existsSync(file) && fs.readFileSync(file).subarray(0, 3).equals(prefix);
	})) {
		throw Error("Не найден ключ сохранённого входа. Исходный профиль не изменён: " + source);
	}
}

class PrivateStorage {
	constructor(root, { protect = windowsProtect, legacyRoots = [] } = {}) {
		this.root = root;
		this.protect = protect;
		this.legacyRoots = legacyRoots;
	}

	// Validate every private file before publishing a recovered/generated key.
	initialize() {
		const file = path.join(this.root, keyFile);
		const entries = privateFiles.filter(name => fs.existsSync(path.join(this.root, name)))
			.map(name => [name, fs.readFileSync(path.join(this.root, name))]);
		const existing = fs.existsSync(file);
		let candidates;
		if (existing) {
			const record = JSON.parse(fs.readFileSync(file, "utf8"));
			if (record.version !== 1 || typeof record.encryptedKey !== "string") throw Error("Неизвестный формат ключа входа. Обновите обе версии Reward Desk");
			candidates = [record.encryptedKey];
		} else {
			const manifestFile = path.join(this.root, "shared.json");
			const manifest = fs.existsSync(manifestFile) ? JSON.parse(fs.readFileSync(manifestFile, "utf8")) : null;
			const original = manifest?.originals?.find(item => item.scope === manifest.primary);
			const roots = [...new Set([original?.root, ...this.legacyRoots].filter(Boolean))];
			candidates = roots.flatMap(root => {
				try { const key = readLegacyKey(root); return key ? [key] : []; }
				catch { return []; }
			});
			if (!entries.some(([, data]) => data.subarray(0, 3).equals(prefix))) {
				const key = randomBytes(32);
				try { candidates.unshift(Buffer.concat([wrappedPrefix, this.protect(key, "protect")]).toString("base64")); }
				finally { key.fill(0); }
			}
		}
		for (const encryptedKey of new Set(candidates)) {
			let key;
			try {
				const wrapped = Buffer.from(encryptedKey, "base64");
				if (!wrapped.subarray(0, 5).equals(wrappedPrefix)) continue;
				key = this.protect(wrapped.subarray(5), "unprotect");
				if (key.length !== 32) throw Error("Invalid encryption key");
				for (const [, data] of entries) decrypt(data, key, this.protect);
				this.key = Buffer.from(key);
			} catch { continue; }
			finally { key?.fill(0); }
			if (!existing) {
				for (const [name, before] of entries) {
					if (!before.equals(fs.readFileSync(path.join(this.root, name)))) throw Error("Сохранённый вход изменился. Закройте обе версии Reward Desk и повторите запуск");
				}
				writeKey(file, encryptedKey);
			}
			return;
		}
		throw Error("Не удалось открыть сохранённый вход. База и файлы входа не изменены. Не удаляйте старую папку данных программы или плагина.");
	}

	// Restrict callers to known private files and OBS setup snapshots.
	file(name) {
		if (!privateFiles.includes(name) && !/^obs-before-setup-\d+\.bin$/.test(name)) throw Error("Invalid private filename");
		if (!this.key) throw Error("Private storage is not initialized");
		return path.join(this.root, name);
	}

	load(name) {
		const file = this.file(name);
		if (!fs.existsSync(file)) return null;
		try { return decrypt(fs.readFileSync(file), this.key, this.protect); }
		catch { throw Error("Не удалось открыть сохранённые данные. Файл не изменён: " + name); }
	}

	// One runtime owns writes; a flushed sibling file makes replacement atomic.
	save(name, value) {
		const file = this.file(name), temp = file + ".tmp-" + randomUUID();
		const data = encrypt(value, this.key);
		decrypt(data, this.key, this.protect);
		try {
			fs.writeFileSync(temp, data, { flag: "wx", flush: true });
			fs.renameSync(temp, file);
		} finally { if (fs.existsSync(temp)) fs.unlinkSync(temp); }
	}
}

module.exports = { PrivateStorage, capturePrivateKey };
