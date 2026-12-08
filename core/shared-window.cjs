const { app, BrowserWindow, ipcMain, Tray, Menu, nativeImage, shell, dialog } = require("electron");
const path = require("node:path");

// Reuse the single-owner editor, retaining the standalone window and taskbar identity.
async function openSharedWindow({ endpoint, test, trayStartup }) {
	const response = await fetch(endpoint.origin + "/dock/command", {
		method: "POST", signal: AbortSignal.timeout(10000),
		headers: { Authorization: `Bearer ${endpoint.token}`, "Content-Type": "application/json" },
		body: JSON.stringify({ command: "attach-editor" }),
	});
	const result = await response.json();
	if (!response.ok) throw Error(result.error || "Общий редактор недоступен");
	const url = new URL(result.url);
	if (url.origin !== endpoint.origin || url.pathname !== "/editor/") throw Error("Недопустимый адрес редактора");
	const icon = path.join(__dirname, "../assets/icon.png");
	const win = new BrowserWindow({ width: 1240, height: 860, minWidth: 760, minHeight: 560,
		show: !trayStartup, frame: false, title: "Reward Desk", icon, backgroundColor: "#191c1c",
		webPreferences: { preload: path.join(__dirname, "shared-preload.cjs"), sandbox: true, contextIsolation: true, nodeIntegration: false } });
	win.setMenu(null);
	win.webContents.setWindowOpenHandler(({ url: target }) => {
		const preview = new URL(target);
		if (preview.protocol === "http:" && preview.hostname === "127.0.0.1") void shell.openExternal(target);
		return { action: "deny" };
	});
	win.webContents.on("will-navigate", event => event.preventDefault());
	const tray = new Tray(nativeImage.createFromPath(icon).resize({ width: 24, height: 24 }));
	const show = () => { win.show(); if (win.isMinimized()) win.restore(); win.focus(); };
	tray.setToolTip("Reward Desk");
	tray.setContextMenu(Menu.buildFromTemplate([{ label: "Открыть Reward Desk", click: show }, { label: "Выход", click: () => app.quit() }]));
	tray.on("double-click", show);
	app.on("second-instance", show);
	const taskbar = require("./taskbar.cjs").createTaskbar({ app, shell, window: () => win, test, name: "Reward Desk", appId: "com.fermionaplay.rewarddesk" });
	ipcMain.handle("shared-window", (event, command) => {
		if (event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame || event.senderFrame.url.split("#")[0] !== endpoint.origin + "/editor/") throw Error("Недопустимый источник команды");
		switch (command) {
			case "minimize": return win.minimize();
			case "maximize": return win.isMaximized() ? win.unmaximize() : win.maximize();
			case "tray": return win.hide();
			case "quit": return app.quit();
			case "taskbar-status": return taskbar.status();
			case "taskbar-pin": return taskbar.pin();
			default: throw Error("Недопустимая команда окна");
		}
	});
	let closing = false, flushing = false;
	win.on("close", event => { if (!closing) { event.preventDefault(); app.quit(); } });
	app.on("before-quit", event => {
		if (closing) return;
		event.preventDefault();
		if (flushing) return;
		flushing = true;
		win.webContents.executeJavaScript("window.prepareExit?.();").then(async () => {
			await win.webContents.executeJavaScript("window.leaveSharedEditor?.()");
			closing = true; tray.destroy(); app.quit();
		}).catch(() => {
			flushing = false;
			const answer = dialog.showMessageBoxSync(win, { type: "warning", message: "Не удалось сохранить черновик", detail: "Общий обработчик остановлен. Последняя сохранённая версия осталась в базе. Можно оставить окно открытым или закрыть без последних изменений.", buttons: ["Оставить открытым", "Закрыть без сохранения"], defaultId: 0, cancelId: 0 });
			if (answer === 1) { closing = true; tray.destroy(); app.quit(); }
		});
	});
	await win.loadURL(result.url);
	return win;
}
module.exports = { openSharedWindow };
