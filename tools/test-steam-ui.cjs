const { _electron: electron, chromium } = require("playwright");
const assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path");
const root = path.resolve(__dirname, "..");
const out = path.join(root, "test-results");
fs.mkdirSync(out, { recursive: true });
const profile = fs.mkdtempSync(path.join(out, "steam-ui-"));
const packaged = process.argv[2];
let app, browser, page;
const errors = [];

async function launch() {
	const env = { ...process.env, REWARD_DESK_TEST_DATA: profile };
	delete env.ELECTRON_RUN_AS_NODE;
	app = await electron.launch({ ...(packaged ? { executablePath: path.resolve(packaged) } : {}),
		args: [...(packaged ? [] : [root]), "--test-mode", "--mute-audio"], env, timeout: 30000 });
	await app.firstWindow();
	assert.equal(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isVisible()), false);
	let descriptor;
	for (let attempt = 0; attempt < 100; attempt++) {
		try { descriptor = JSON.parse(fs.readFileSync(path.join(profile, "obs-control-endpoint.json"))); break; } catch {}
		await new Promise(resolve => setTimeout(resolve, 100));
	}
	assert.ok(descriptor?.token);
	const response = await fetch(descriptor.origin + "/dock/command", {
		method: "POST", headers: { Authorization: "Bearer " + descriptor.token, "Content-Type": "application/json" },
		body: JSON.stringify({ command: "open-editor" })
	});
	assert.equal(response.status, 200);
	const editor = await response.json();
	browser ||= await chromium.launch({ channel: "chrome", headless: true });
	page = await browser.newPage({ viewport: { width: 1360, height: 860 } });
	page.on("pageerror", error => errors.push(error.message));
	await page.goto(editor.url);
	await page.waitForFunction(() => typeof state !== "undefined" && !!state?.steam);
	assert.equal(await page.locator(".window-titlebar").isVisible(), false);
	await page.locator("[data-tab=steam]").click();
	await page.locator("#steam-settings").waitFor();
	return page;
}

(async () => {
	await launch();
	assert.equal(await page.locator("#steam-empty").isVisible(), true);
	await page.locator("#steam-settings").click();
	assert.match(await page.locator("[data-steam-field=prompt]").inputValue(), /комментарии для всех/);
	assert.match(await page.locator("[data-steam-field=prompt]").inputValue(), /видна в чате/);
	await page.locator("[data-steam-field=title]").fill("Роспись тест <&>");
	await page.locator("[data-steam-field=cost]").fill("2500");
	await page.locator("#steam-save").click();
	await page.waitForFunction(() => !document.querySelector("#steam-settings-dialog").open);
	let snapshot = await page.evaluate(() => desk.command("state"));
	assert.equal(snapshot.steam.config.cost, 2500);
	assert.equal(snapshot.steam.config.remoteId, "");
	assert.equal(snapshot.rewards.length, 0);
	await page.locator("#steam-demo").click();
	await page.locator("[data-steam-action=open]").waitFor();
	snapshot = await page.evaluate(() => desk.command("state"));
	const id = snapshot.steam.requests[0].id;
	assert.equal(await page.evaluate(id => desk.command("steam-open", id), id), "https://steamcommunity.com/id/Valve");
	assert.equal((await page.evaluate(() => desk.command("state"))).steam.requests[0].state, "pending");
	await page.locator("[data-steam-action=edit]").click();
	await page.locator("#steam-url-input").fill("https://example.test/id/unsafe");
	await page.locator("#steam-url-form button[type=submit]").click();
	await page.waitForFunction(() => document.querySelector("#steam-url-error").textContent.length > 0);
	assert.equal(await page.locator("#steam-url-dialog").isVisible(), true);
	await page.locator("#steam-url-input").fill("https://steamcommunity.com/id/" + "a".repeat(90));
	await page.locator("#steam-url-form button[type=submit]").click();
	await page.waitForFunction(() => !document.querySelector("#steam-url-dialog").open);
	for (const width of [1360, 1050, 760]) {
		await page.setViewportSize({ width, height: 860 });
		await page.waitForTimeout(150);
		assert.equal(await page.locator("#tab-steam").evaluate(el => el.scrollWidth <= el.clientWidth + 1), true, `No overflow at ${width}`);
		assert.equal(await page.locator("[data-steam-action=complete]").isVisible(), true);
		await page.screenshot({ path: path.join(out, `steam-${width}.png`) });
	}
	await page.locator("#theme-toggle").click();
	await page.screenshot({ path: path.join(out, "steam-dark.png") });
	await page.locator("[data-steam-action=complete]").click();
	await page.locator("#confirm-dialog button[value=cancel]").click();
	assert.equal((await page.evaluate(() => desk.command("state"))).steam.requests[0].state, "pending");
	await page.locator("[data-steam-action=complete]").click();
	await page.locator("#confirm-dialog button[value=accept]").click();
	await page.waitForFunction(() => document.querySelector("#steam-count").textContent === "0");
	await page.locator("[data-steam-view=history]").click();
	assert.match(await page.locator("#steam-list").innerText(), /Расписался/);
	await page.locator("#steam-settings").click();
	await page.locator("[data-steam-field=title]").fill("Незаконченный черновик");
	await page.locator("[data-steam-field=cost]").fill("");
	await page.evaluate(() => steamDraftWrites);
	await page.reload();
	await page.waitForFunction(() => typeof state !== "undefined" && !!state?.steam);
	assert.equal(await page.locator("#browser-disconnected").count(), 0);
	await page.locator("[data-tab=steam]").click();
	await page.locator("#steam-settings").click();
	assert.equal(await page.locator("[data-steam-field=title]").inputValue(), "Незаконченный черновик");
	await page.close();
	await app.close();
	app = null;
	await launch();
	await page.locator("[data-steam-view=history]").click();
	assert.equal(await page.locator(".b-steam__item").count(), 1);
	await page.locator("#steam-settings").click();
	assert.equal(await page.locator("[data-steam-field=title]").inputValue(), "Незаконченный черновик");
	assert.equal(await page.locator("[data-steam-field=cost]").inputValue(), "");
	await page.locator("#steam-settings-close").click();
	await page.locator("#confirm-dialog button[value=accept]").click();
	await page.locator("#steam-demo").click();
	await page.locator("[data-steam-view=pending]").click();
	await page.locator("[data-steam-action=refund]").click();
	await page.locator("#confirm-dialog button[value=accept]").click();
	await page.waitForFunction(() => document.querySelector("#steam-count").textContent === "0");
	await page.locator("[data-steam-view=history]").click();
	assert.match(await page.locator("#steam-list").innerText(), /Баллы возвращены/);
	await page.locator("#steam-clear-demo").click();
	await page.waitForFunction(() => document.querySelector("#steam-list").children.length === 0);
	await page.close();
	await app.close();
	app = null;
	const { Store } = require("../core/store.cjs");
	const store = new Store(profile);
	const textRequest = { id: "demo:text-only", user: "Зритель без ссылки", userId: "", account: "", clientId: "",
		remoteId: "", redemptionId: "", url: "", input: "Профиль отправлю лично <&>",
		createdAt: Date.now(), state: "pending", detail: "Ссылка не распознана", desired: "", refundable: false, demo: true };
	try {
		store.db.prepare("INSERT INTO steam_requests VALUES(?,?,?)").run(textRequest.id, JSON.stringify(textRequest), textRequest.createdAt);
	} finally { store.close(); }
	await launch();
	const textRow = page.locator('[data-steam-id="demo:text-only"]');
	await textRow.waitFor();
	assert.equal(await textRow.locator("[data-steam-action=open]").isDisabled(), true);
	assert.equal(await textRow.locator("[data-steam-action=complete]").isEnabled(), true);
	assert.match(await textRow.innerText(), /Без ссылки на профиль/);
	assert.equal(await textRow.locator(".b-steam__url").textContent(), textRequest.input);
	await page.screenshot({ path: path.join(out, "steam-text-only.png") });
	await textRow.locator("[data-steam-action=complete]").click();
	await page.locator("#confirm-dialog button[value=cancel]").click();
	assert.equal((await page.evaluate(() => desk.command("state"))).steam.requests[0].state, "pending");
	await textRow.locator("[data-steam-action=complete]").click();
	await page.locator("#confirm-dialog button[value=accept]").click();
	await page.waitForFunction(() => document.querySelector("#steam-count").textContent === "0");
	await page.locator("[data-steam-view=history]").click();
	assert.match(await textRow.innerText(), /Расписался/);
	assert.equal(await textRow.locator(".b-steam__url").textContent(), textRequest.input);
	assert.equal(await textRow.locator("[data-steam-action=open]").isDisabled(), true);
	await page.close();
	await app.close();
	app = null;
	await launch();
	await page.locator("[data-steam-view=history]").click();
	assert.equal((await page.evaluate(() => desk.command("state"))).steam.requests[0].state, "done");
	assert.equal(await page.locator(".b-steam__url").textContent(), textRequest.input);
	assert.deepEqual(errors, []);
	console.log("PASS Text-only Steam request: existing row, safe links, cancel/confirm completion, preserved input and history after restart");
	console.log("PASS OBS Steam queue: authenticated browser editor, settings, safe links, confirmations, completion, refunds, reload/restart, drafts and 3 widths");
})().catch(async error => {
	console.error(error);
	if (page && !page.isClosed()) await page.screenshot({ path: path.join(out, "steam-failure.png") }).catch(() => {});
	process.exitCode = 1;
}).finally(async () => { await browser?.close(); await app?.close(); });
