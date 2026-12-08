const path = require("node:path");
const { spawnSync } = require("node:child_process");

// DPAPI protects the shared encryption key for the current Windows user.
// Only stdin/stdout carry data; arguments, logs and temporary files never do.
function windowsProtect(data, mode) {
	if (process.platform !== "win32" || !["protect", "unprotect"].includes(mode))
		throw Error("Защищённое хранилище Windows недоступно");
	const script = `$ErrorActionPreference='Stop'; try {
		Add-Type -AssemblyName System.Security;
		$request = [Console]::In.ReadToEnd() | ConvertFrom-Json;
		$data = [Convert]::FromBase64String($request.data);
		$scope = [System.Security.Cryptography.DataProtectionScope]::CurrentUser;
		if ($request.mode -eq 'protect') {
			$result = [System.Security.Cryptography.ProtectedData]::Protect($data, $null, $scope);
		} elseif ($request.mode -eq 'unprotect') {
			$result = [System.Security.Cryptography.ProtectedData]::Unprotect($data, $null, $scope);
		} else { exit 1 }
		[Console]::Out.Write([Convert]::ToBase64String($result));
	} catch { exit 1 }`;
	const result = spawnSync(path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
		["-NoProfile", "-NonInteractive", "-Command", script], {
			input: JSON.stringify({ mode, data: data.toString("base64") }), encoding: "utf8",
			windowsHide: true, timeout: 15000, maxBuffer: 16 * 1024 * 1024,
		});
	if (result.error || result.status !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(result.stdout || ""))
		throw Error("Не удалось открыть защищённый ключ Windows. Сохранённые данные не изменены");
	return Buffer.from(result.stdout, "base64");
}

module.exports = { windowsProtect };
