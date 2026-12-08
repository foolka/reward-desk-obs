const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("sharedDesktop", {
	command: command => ipcRenderer.invoke("shared-window", command),
	taskbarStatus: () => ipcRenderer.invoke("shared-window", "taskbar-status"),
	taskbarPin: () => ipcRenderer.invoke("shared-window", "taskbar-pin"),
});
